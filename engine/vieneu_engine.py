import argparse
import inspect
import json
import os
import re
import shutil
import sys
import subprocess
from pathlib import Path

# Configure isolated caches
CACHE_DIR = os.environ.get("VIENEU_CACHE_DIR", str(Path.home() / "ai" / "vieneu" / "cache"))
os.environ["HF_HOME"] = CACHE_DIR
os.environ["TORCH_HOME"] = os.path.join(CACHE_DIR, "torch")

try:
    import numpy as np
except ImportError:
    np = None

try:
    import torch
except ImportError:
    torch = None

ALLOWED_BACKENDS = ("auto", "cuda", "onnx")


def emit_structured_error(
    code: str,
    message: str,
    *,
    missing_package: str = None,
    install_cmd: str = None,
    env_var: str = "VIENEU_PYTHON",
    fallback_suggestion: str = 'Pass --backend onnx (or --backend auto) for CPU ONNX synthesis, or set "tts": false',
):
    payload = {
        "ok": False,
        "code": code,
        "provider": "vieneu",
        "missing_package": missing_package,
        "install_cmd": install_cmd,
        "env_var": env_var,
        "fallback_suggestion": fallback_suggestion,
        "message": message,
    }
    print(f"VIDEOGEN_TTS_ERROR_JSON:{json.dumps(payload)}", file=sys.stderr)
    print(f"ERROR: {message}", file=sys.stderr)


def has_cuda() -> bool:
    return bool(torch is not None and getattr(torch, "cuda", None) and torch.cuda.is_available())


def resolve_backend(requested_backend: str = "auto"):
    """Resolve requested --backend (auto|cuda|onnx) into (effective_backend, device, vieneu_backend)."""
    req = (requested_backend or "auto").strip().lower()
    if req not in ALLOWED_BACKENDS:
        emit_structured_error(
            "TTS_INVALID_ARGUMENT",
            f"Unsupported VieNeu --backend '{requested_backend}'. Expected one of: {', '.join(ALLOWED_BACKENDS)}.",
        )
        sys.exit(1)

    cuda_ok = has_cuda()
    if req == "cuda":
        if not cuda_ok:
            emit_structured_error(
                "TTS_BACKEND_UNAVAILABLE",
                "VieNeu CUDA backend was explicitly requested (--backend cuda), but no CUDA GPU / PyTorch CUDA runtime is available.",
                fallback_suggestion="Pass --backend onnx (or --backend auto) for 48 kHz CPU ONNX synthesis.",
            )
            sys.exit(1)
        return ("cuda", "cuda", "pytorch")

    if req == "onnx":
        return ("onnx", "cpu", "onnx")

    # auto: prefer CUDA PyTorch when GPU is available, otherwise torch-free ONNX on CPU
    if cuda_ok:
        return ("cuda", "cuda", "pytorch")
    return ("onnx", "cpu", "onnx")


def build_regional_clone_voice(engine, ref_audio_path: str, region: str = None, gender: str = "female"):
    """Enroll reference audio and optionally project speaker embedding + hybrid acoustic prompt into target regional dialect subspace."""
    emb_raw, codes_raw = engine._enroll_reference(ref_audio_path, denoise=True, use_ref_codes=True)
    if not region:
        return {"speaker_emb": emb_raw.tolist(), "codes": codes_raw.tolist() if codes_raw is not None else None}

    import vieneu
    presets_path = Path(vieneu.__file__).parent / "assets" / "voices_v3_turbo.json"
    if not presets_path.exists():
        return {"speaker_emb": emb_raw.tolist(), "codes": codes_raw.tolist() if codes_raw is not None else None}

    with open(presets_path, "r", encoding="utf-8") as f:
        raw_data = json.load(f)
    presets = raw_data.get("presets", raw_data) if isinstance(raw_data, dict) else {}

    norm_gender = (gender or "female").lower()
    if region.lower() in ("nam", "miền nam", "southern", "south"):
        nam_g_list = [np.array(v["speaker_emb"], dtype=np.float32) for v in presets.values() if isinstance(v, dict) and v.get("region") == "Nam" and v.get("gender") == norm_gender]
        bac_g_list = [np.array(v["speaker_emb"], dtype=np.float32) for v in presets.values() if isinstance(v, dict) and v.get("region") == "Bắc" and v.get("gender") == norm_gender]

        if nam_g_list and bac_g_list:
            nam_g = np.mean(nam_g_list, axis=0)
            bac_g = np.mean(bac_g_list, axis=0)
            u1 = nam_g - bac_g
            u1 = u1 / (np.linalg.norm(u1) + 1e-8)

            emb_raw_f = np.asarray(emb_raw, dtype=np.float32)
            emb_id = emb_raw_f - np.dot(emb_raw_f, u1) * u1
            emb_reg = emb_id + 4.2 * u1
            emb_reg = emb_reg * (np.linalg.norm(emb_raw_f) / (np.linalg.norm(emb_reg) + 1e-8))

            if codes_raw is not None and len(codes_raw) >= 90:
                own_codes = codes_raw[15:90]
            elif codes_raw is not None and len(codes_raw) > 20:
                own_codes = codes_raw[15:]
            else:
                own_codes = codes_raw

            return {
                "speaker_emb": emb_reg.tolist(),
                "codes": own_codes.tolist() if own_codes is not None else None
            }

    return {"speaker_emb": emb_raw.tolist(), "codes": codes_raw.tolist() if codes_raw is not None else None}


def _is_ffmpeg_elf() -> bool:
    ff = shutil.which("ffmpeg")
    if not ff:
        return False
    try:
        with open(os.path.realpath(ff), "rb") as f:
            return f.read(4) == b"\x7fELF"
    except Exception:
        return False


def _parse_positive_int_env(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        val = int(raw)
        return val if val > 0 else default
    except ValueError:
        return default


_FFMPEG_ELF = _is_ffmpeg_elf()
SUBPROCESS_FFMPEG_TIMEOUT_SEC = _parse_positive_int_env("VIDEOGEN_FFMPEG_TIMEOUT_SEC", 300)
SUBPROCESS_WSLPATH_TIMEOUT_SEC = 10


def to_win_path(p: Path) -> str:
    """Convert WSL / Linux Path to Windows path ONLY if ffmpeg is a Windows binary (.exe), or return direct path on native OS/Linux."""
    resolved = str(p.resolve())
    if _FFMPEG_ELF or sys.platform == "win32" or sys.platform == "darwin" or not shutil.which("wslpath"):
        return os.path.normpath(resolved)

    ffmpeg_bin = shutil.which("ffmpeg")
    is_win_ffmpeg = False
    if ffmpeg_bin:
        try:
            with open(ffmpeg_bin, "rb") as f:
                if f.read(2) == b"MZ":
                    is_win_ffmpeg = True
        except Exception:
            pass
    if not is_win_ffmpeg:
        return resolved

    try:
        res = subprocess.run(
            ["wslpath", "-w", resolved],
            capture_output=True,
            text=True,
            check=True,
            timeout=SUBPROCESS_WSLPATH_TIMEOUT_SEC
        )
        return res.stdout.strip()
    except Exception:
        return resolved


def _materialize_flat_onnx_dir(src_dir: Path, repo: str, subfolder: str = None) -> Path:
    """Materialize HF symlinked ONNX/external-data files into a flat dir using hardlinks (0 extra disk)
    so ONNX Runtime >= 1.21 does not reject cross-blob symlink targets as escaping model directory."""
    if not src_dir.is_dir():
        return src_dir
    entries = list(src_dir.iterdir())
    has_onnx_symlink = any(p.is_symlink() and p.suffix.lower() in (".onnx", ".data") for p in entries)
    if not has_onnx_symlink:
        return src_dir

    safe_key = f"{repo}_{subfolder or 'root'}".replace("/", "__").replace("\\", "__").replace(":", "_")
    flat_dir = Path(CACHE_DIR) / "onnx_flat" / safe_key
    flat_dir.mkdir(parents=True, exist_ok=True)
    for entry in entries:
        if not (entry.is_file() or entry.is_symlink()):
            continue
        real_src = entry.resolve()
        if not real_src.is_file():
            continue
        dst = flat_dir / entry.name
        try:
            if dst.exists() and not dst.is_symlink():
                if os.path.samefile(real_src, dst) or dst.stat().st_size == real_src.stat().st_size:
                    continue
                dst.unlink()
            elif dst.is_symlink():
                dst.unlink()
            try:
                os.link(str(real_src), str(dst))
            except OSError:
                shutil.copy2(str(real_src), str(dst))
        except OSError:
            return src_dir
    return flat_dir


def _ensure_onnx_symlink_compat():
    """Patch VieNeu OnnxV3LiteEngine._fetch once so symlinked HF caches work with ONNX Runtime >= 1.21."""
    try:
        from vieneu._v3_turbo_engine import onnx_runtime_lite as ort_lite
        cls = getattr(ort_lite, "OnnxV3LiteEngine", None)
        if cls is None or getattr(cls, "_vg_flat_fetch_patched", False):
            return
        orig_fetch = cls._fetch

        @staticmethod
        def _flat_fetch(repo, files, subfolder):
            fetched_dir = orig_fetch(repo, files, subfolder)
            return _materialize_flat_onnx_dir(Path(fetched_dir), repo, subfolder)

        cls._fetch = _flat_fetch
        cls._vg_flat_fetch_patched = True
    except Exception:
        pass


def get_engine(backend: str = "auto"):
    effective_backend, device, vieneu_backend = resolve_backend(backend)
    backend_install_cmd = (
        "pip install -r requirements/vieneu-onnx.txt"
        if effective_backend == "onnx"
        else "pip install -r requirements/vieneu.txt"
    )
    try:
        from vieneu import Vieneu
    except ModuleNotFoundError as exc:
        missing_pkg = getattr(exc, "name", None) or "vieneu"
        emit_structured_error(
            "TTS_MISSING_DEP",
            f"Missing required Python package '{missing_pkg}' for VieNeu-TTS v3 Turbo.",
            missing_package=missing_pkg,
            install_cmd=backend_install_cmd,
            fallback_suggestion='Set "tts": false (silent-cinema) or switch voice.provider.',
        )
        sys.exit(2)

    if effective_backend == "onnx":
        _ensure_onnx_symlink_compat()

    print(f"[VieNeu-TTS] Loading v3turbo (backend={effective_backend}, device={device})")
    try:
        return Vieneu(mode="v3turbo", device=device, backend=vieneu_backend)
    except TypeError:
        return Vieneu(mode="v3turbo", device=device)
    except ModuleNotFoundError as exc:
        missing_pkg = getattr(exc, "name", None) or ("onnxruntime" if effective_backend == "onnx" else "torch")
        install_cmd = (
            "pip install -r requirements/vieneu-onnx.txt"
            if (effective_backend == "onnx" or missing_pkg == "onnxruntime")
            else "pip install -r requirements/vieneu.txt"
        )
        emit_structured_error(
            "TTS_MISSING_DEP",
            f"VieNeu-TTS ({effective_backend} backend) requires missing Python package '{missing_pkg}'.",
            missing_package=missing_pkg,
            install_cmd=install_cmd,
            fallback_suggestion="Install onnxruntime for CPU ONNX synthesis or switch --backend.",
        )
        sys.exit(2)


def main():
    env_backend = os.environ.get("VIENEU_BACKEND", "").strip().lower()
    if env_backend not in ALLOWED_BACKENDS:
        env_backend = None

    parser = argparse.ArgumentParser(description="VieNeu-TTS CLI runner for VideoGen")
    parser.add_argument("--text", default=None, help="Text to synthesize")
    parser.add_argument("--output", default=None, help="Output audio file path (.wav or .mp3)")
    parser.add_argument("--batch-json", default=None, help="JSON file containing list of {text, output} items for batch processing")
    parser.add_argument("--profile", default=None, help="Profile name from assets/voice_profiles.json")
    parser.add_argument("--voice", default="Hải Đăng", help="Preset voice name")
    parser.add_argument("--ref-audio", default=None, help="Reference audio for voice cloning")
    parser.add_argument("--region", default=None, help="Target dialect region for voice cloning (Nam/Bắc/Trung)")
    parser.add_argument("--gender", default=None, help="Speaker gender for dialect subspace projection (female/male)")
    parser.add_argument("--temperature", type=float, default=None, help="Sampling temperature (default 0.4 for crisp diction)")
    parser.add_argument("--apply-watermark", action="store_true", default=None, help="Apply watermark (default True)")
    parser.add_argument(
        "--backend",
        choices=list(ALLOWED_BACKENDS),
        default=None,
        help="Execution backend: auto (CUDA if available else CPU ONNX), cuda (GPU PyTorch), or onnx (torch-free CPU ONNX)",
    )

    args = parser.parse_args()

    items = []
    if args.batch_json:
        with open(args.batch_json, "r", encoding="utf-8") as f:
            items = json.load(f)
    elif args.text and args.output:
        items = [{"text": args.text, "output": args.output}]
    else:
        print("ERROR: Either --batch-json OR both --text and --output must be provided.", file=sys.stderr)
        sys.exit(1)

    # Resolve voice profile if specified
    # Priority: assets/voice_profiles.json (private/gitignored) -> engine/voice_profiles.json -> engine/voice_profiles.example.json
    project_dir = Path(__file__).parent.parent
    candidate_paths = [
        project_dir / "assets" / "voice_profiles.json",
        Path(__file__).parent / "voice_profiles.json",
        Path(__file__).parent / "voice_profiles.example.json"
    ]

    profiles = {}
    for p_path in candidate_paths:
        if p_path.exists():
            try:
                with open(p_path, "r", encoding="utf-8") as f:
                    profiles = json.load(f)
                if profiles:
                    break
            except Exception:
                pass

    profile_name = args.profile or "default"
    explicit_ref_audio = bool(args.ref_audio)
    temperature = args.temperature
    apply_watermark = args.apply_watermark
    region = args.region
    gender = args.gender
    backend = args.backend or env_backend

    if profile_name in profiles:
        resolved = profiles[profile_name]
        if resolved.get("mode") == "preset":
            args.voice = resolved.get("voice", args.voice)
            if not explicit_ref_audio:
                args.ref_audio = None
        elif resolved.get("mode") == "clone" and resolved.get("ref_audio"):
            if not explicit_ref_audio:
                args.ref_audio = resolved.get("ref_audio")
        if region is None and "region" in resolved:
            region = resolved["region"]
        if gender is None and "gender" in resolved:
            gender = resolved["gender"]
        if temperature is None and "temperature" in resolved:
            temperature = float(resolved["temperature"])
        if apply_watermark is None and "apply_watermark" in resolved:
            apply_watermark = bool(resolved["apply_watermark"])
        if backend is None and isinstance(resolved.get("backend"), str) and resolved["backend"].strip().lower() in ALLOWED_BACKENDS:
            backend = resolved["backend"].strip().lower()
    elif "default" in profiles and not args.profile:
        resolved = profiles["default"]
        if resolved.get("mode") == "preset":
            args.voice = resolved.get("voice", args.voice)
            if not explicit_ref_audio:
                args.ref_audio = None
        elif resolved.get("mode") == "clone" and resolved.get("ref_audio"):
            if not explicit_ref_audio:
                args.ref_audio = resolved.get("ref_audio")
        if temperature is None and "temperature" in resolved:
            temperature = float(resolved["temperature"])
        if apply_watermark is None and "apply_watermark" in resolved:
            apply_watermark = bool(resolved["apply_watermark"])
        if backend is None and isinstance(resolved.get("backend"), str) and resolved["backend"].strip().lower() in ALLOWED_BACKENDS:
            backend = resolved["backend"].strip().lower()

    if temperature is None:
        temperature = 0.4
    if apply_watermark is None:
        apply_watermark = True
    if backend is None:
        backend = "auto"

    # Always validate backend upfront (fail-closed if --backend cuda without GPU)
    resolve_backend(backend)

    if args.ref_audio:
        if "\x00" in args.ref_audio or re.search(r"(?:^|[\\/])\.\.(?:$|[\\/])", args.ref_audio):
            emit_structured_error(
                "TTS_INVALID_ARGUMENT",
                f"Unsafe reference audio path rejected (path traversal detected): {args.ref_audio}",
            )
            sys.exit(1)
        ref_p = Path(args.ref_audio)
        if not ref_p.is_absolute() and not ref_p.exists():
            candidate_ref = project_dir / args.ref_audio
            if candidate_ref.exists():
                ref_p = candidate_ref
        resolved_ref = str(ref_p.resolve())
        if not os.path.isfile(resolved_ref):
            emit_structured_error(
                "TTS_REF_AUDIO_NOT_FOUND",
                f"Reference audio file not found: {resolved_ref}",
                fallback_suggestion="Provide an existing WAV file via --ref-audio or omit --ref-audio / use a preset voice profile.",
            )
            sys.exit(1)
        args.ref_audio = resolved_ref

    # Preserve compatibility with unit tests that monkeypatch get_engine = lambda: FakeEngine()
    try:
        engine_params = inspect.signature(get_engine).parameters
    except (ValueError, TypeError):
        engine_params = {}
    if len(engine_params) > 0:
        engine = get_engine(backend=backend)
    else:
        engine = get_engine()

    cloned_voice_payload = None
    if args.ref_audio and region:
        cloned_voice_payload = build_regional_clone_voice(engine, args.ref_audio, region=region, gender=gender or "female")

    for idx, item in enumerate(items):
        item_text = item["text"]
        out_path = Path(item["output"])
        out_path.parent.mkdir(parents=True, exist_ok=True)
        item_voice = item.get("voice") or args.voice
        item_temp = float(item["temperature"]) if "temperature" in item and item["temperature"] is not None else temperature

        infer_kwargs = {
            "text": item_text,
            "temperature": item_temp,
            "apply_watermark": apply_watermark
        }
        if cloned_voice_payload is not None:
            infer_kwargs["voice"] = cloned_voice_payload
            infer_kwargs["use_ref_codes"] = True
        elif args.ref_audio:
            infer_kwargs["ref_audio"] = args.ref_audio
        else:
            infer_kwargs["voice"] = item_voice

        audio = engine.infer(**infer_kwargs)

        # Save audio atomically (48kHz) via temp file -> os.replace
        pid = os.getpid()
        temp_wav = out_path.with_name(f"{out_path.stem}.raw.tmp.{pid}.wav")
        temp_out = out_path.with_name(f"{out_path.stem}.out.tmp.{pid}{out_path.suffix or '.mp3'}")
        try:
            if out_path.suffix.lower() == ".mp3":
                engine.save(audio, str(temp_wav))
                win_temp_wav = to_win_path(temp_wav)
                win_temp_out = to_win_path(temp_out)
                subprocess.run(
                    ["ffmpeg", "-y", "-i", win_temp_wav, "-b:a", "192k", win_temp_out],
                    check=True,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=SUBPROCESS_FFMPEG_TIMEOUT_SEC
                )
                os.replace(str(temp_out), str(out_path))
            else:
                engine.save(audio, str(temp_out))
                os.replace(str(temp_out), str(out_path))
        finally:
            if temp_wav.exists():
                try:
                    temp_wav.unlink()
                except OSError:
                    pass
            if temp_out.exists():
                try:
                    temp_out.unlink()
                except OSError:
                    pass

        duration = len(audio) / 48000.0
        print(f"OK [{idx+1}/{len(items)}]: generated {duration:.2f}s audio at {out_path}")


if __name__ == "__main__":
    main()
