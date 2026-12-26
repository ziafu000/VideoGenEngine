"""
Chatterbox-Turbo (MIT) headless local TTS adapter for VideoGenEngine.

Features:
  - Single-shot (--text + --output) and single-load batch (--batch-json) CLI modes
  - Optional 5s zero-shot voice cloning via --ref-audio
  - Preserves native Chatterbox paralinguistic tags ([laugh], [chuckle], [cough], etc.)
  - Isolated model cache via CHATTERBOX_CACHE_DIR
  - Deterministic atomic WAV / MP3 output with bounded-timeout FFmpeg conversion
  - Exact ffprobe duration reporting and structured JSON missing-dependency diagnostics
"""

import argparse
import inspect
import json
import os
import re
import shutil
import subprocess
import sys
import warnings
from pathlib import Path

warnings.filterwarnings("ignore", message=".*unauthenticated requests to the HF Hub.*")
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

# Configure isolated model cache directory
CACHE_DIR = os.environ.get("CHATTERBOX_CACHE_DIR", str(Path.home() / "ai" / "chatterbox" / "cache"))
os.environ.setdefault("HF_HOME", CACHE_DIR)
os.environ.setdefault("TORCH_HOME", os.path.join(CACHE_DIR, "torch"))

PARALINGUISTIC_TAGS = (
    "[laugh]",
    "[chuckle]",
    "[cough]",
    "[sigh]",
    "[gasp]",
    "[groan]",
    "[snort]",
    "[shush]",
    "[clear throat]",
)

_PARALINGUISTIC_TAG_RE = re.compile(
    r"\[\s*(laugh|chuckle|cough|sigh|gasp|groan|snort|shush|clear\s+throat)\s*\]",
    re.IGNORECASE,
)


def _parse_positive_int_env(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        val = int(raw)
        return val if val > 0 else default
    except ValueError:
        return default


SUBPROCESS_FFMPEG_TIMEOUT_SEC = _parse_positive_int_env("VIDEOGEN_FFMPEG_TIMEOUT_SEC", 300)
SUBPROCESS_FFPROBE_TIMEOUT_SEC = _parse_positive_int_env("VIDEOGEN_FFPROBE_TIMEOUT_SEC", 30)
SUBPROCESS_WSLPATH_TIMEOUT_SEC = 10


def emit_structured_error(
    code: str,
    message: str,
    *,
    missing_package: str = None,
    install_cmd: str = None,
    env_var: str = "CHATTERBOX_PYTHON",
    fallback_suggestion: str = 'Use --tts vieneu (ONNX CPU/GPU), --tts f5-tts, or set "tts": false',
):
    payload = {
        "ok": False,
        "code": code,
        "provider": "chatterbox",
        "missing_package": missing_package,
        "install_cmd": install_cmd,
        "env_var": env_var,
        "fallback_suggestion": fallback_suggestion,
        "message": message,
    }
    print(f"VIDEOGEN_TTS_ERROR_JSON:{json.dumps(payload)}", file=sys.stderr)
    print(f"ERROR: {message}", file=sys.stderr)


def normalize_chatterbox_text(text: str) -> str:
    """Clean ASS markup and whitespace while strictly preserving Chatterbox paralinguistic tags."""
    if not text:
        return ""
    cleaned = re.sub(r"\{\\[^}]+\}", "", str(text))
    cleaned = cleaned.replace("\\N", " ")
    cleaned = _PARALINGUISTIC_TAG_RE.sub(
        lambda m: f"[{re.sub(r'\\s+', ' ', m.group(1).strip().lower())}]",
        cleaned,
    )
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


def _is_ffmpeg_elf() -> bool:
    ff = shutil.which("ffmpeg")
    if not ff:
        return False
    try:
        with open(os.path.realpath(ff), "rb") as f:
            return f.read(4) == b"\x7fELF"
    except Exception:
        return False


_FFMPEG_ELF = _is_ffmpeg_elf()


def to_win_path(p: Path) -> str:
    """Convert WSL/Linux path to Windows path only if ffmpeg is a Windows binary (.exe)."""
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
            timeout=SUBPROCESS_WSLPATH_TIMEOUT_SEC,
        )
        return res.stdout.strip()
    except Exception:
        return resolved


def validate_safe_ref_audio(raw_path: str, project_dir: Path) -> str:
    if not raw_path:
        return None
    if "\x00" in raw_path or re.search(r"(?:^|[\\/])\.\.(?:$|[\\/])", raw_path):
        emit_structured_error(
            "TTS_INVALID_ARGUMENT",
            f"Unsafe reference audio path rejected (path traversal detected): {raw_path}",
        )
        sys.exit(1)

    ref_p = Path(raw_path)
    if not ref_p.is_absolute() and not ref_p.exists():
        alt = project_dir / raw_path
        if alt.exists():
            ref_p = alt
    resolved = str(ref_p.resolve())
    if not os.path.isfile(resolved):
        emit_structured_error(
            "TTS_REF_AUDIO_NOT_FOUND",
            f"Reference audio file not found: {resolved}",
            fallback_suggestion="Provide an existing 5s+ WAV file via --ref-audio or omit --ref-audio to use Chatterbox default voice.",
        )
        sys.exit(1)
    return resolved


def probe_duration_ffprobe(file_path: Path, fallback_sec: float = 0.0) -> float:
    ffprobe_bin = shutil.which("ffprobe")
    if not ffprobe_bin or not file_path.exists():
        return round(fallback_sec, 2)
    try:
        res = subprocess.run(
            [
                ffprobe_bin,
                "-v", "error",
                "-show_entries", "format=duration",
                "-of", "default=noprint_wrappers=1:nokey=1",
                to_win_path(file_path),
            ],
            capture_output=True,
            text=True,
            check=True,
            timeout=SUBPROCESS_FFPROBE_TIMEOUT_SEC,
        )
        val = float(res.stdout.strip())
        if val > 0:
            return round(val, 2)
    except Exception:
        pass
    return round(fallback_sec, 2)


def resolve_device(requested_device: str, torch_mod) -> str:
    req = (requested_device or "auto").strip().lower()
    if req not in ("auto", "cuda", "cpu"):
        emit_structured_error(
            "TTS_INVALID_ARGUMENT",
            f"Unsupported --device '{requested_device}'. Expected one of: auto, cuda, cpu.",
        )
        sys.exit(1)
    has_cuda = bool(getattr(torch_mod, "cuda", None) and torch_mod.cuda.is_available())
    if req == "cuda":
        if not has_cuda:
            emit_structured_error(
                "TTS_DEVICE_UNAVAILABLE",
                "CUDA device was explicitly requested (--device cuda), but no CUDA GPU is available.",
                fallback_suggestion="Pass --device auto or --device cpu, or switch to VieNeu ONNX (--backend onnx).",
            )
            sys.exit(1)
        return "cuda"
    if req == "cpu":
        return "cpu"
    return "cuda" if has_cuda else "cpu"


def load_chatterbox_model(model_name: str = "turbo", device: str = "auto"):
    """Lazy-load torch and Chatterbox-Turbo (or standard ChatterboxTTS) with structured missing-dep reporting."""
    try:
        import torch
    except ModuleNotFoundError:
        emit_structured_error(
            "TTS_MISSING_DEP",
            "Missing required Python package 'torch' for Chatterbox-Turbo TTS.",
            missing_package="torch",
            install_cmd="pip install -r requirements/chatterbox.txt",
        )
        sys.exit(2)

    resolved_device = resolve_device(device, torch)
    norm_model = (model_name or "turbo").strip().lower()

    model_cls = None
    try:
        if norm_model in ("turbo", "chatterbox-turbo", "chatterbox_turbo"):
            try:
                from chatterbox.tts_turbo import ChatterboxTurboTTS
                model_cls = ChatterboxTurboTTS
            except ImportError:
                from chatterbox.tts import ChatterboxTTS
                model_cls = ChatterboxTTS
        elif norm_model in ("standard", "chatterbox", "default"):
            from chatterbox.tts import ChatterboxTTS
            model_cls = ChatterboxTTS
        else:
            try:
                from chatterbox.tts_turbo import ChatterboxTurboTTS
                model_cls = ChatterboxTurboTTS
            except ImportError:
                from chatterbox.tts import ChatterboxTTS
                model_cls = ChatterboxTTS
    except ModuleNotFoundError as exc:
        missing_pkg = getattr(exc, "name", None) or "chatterbox-tts"
        if missing_pkg == "chatterbox":
            missing_pkg = "chatterbox-tts"
        emit_structured_error(
            "TTS_MISSING_DEP",
            f"Missing required Python package '{missing_pkg}' for Chatterbox-Turbo TTS.",
            missing_package=missing_pkg,
            install_cmd="pip install -r requirements/chatterbox.txt",
        )
        sys.exit(2)

    try:
        sig = inspect.signature(model_cls.from_pretrained)
        if "device" in sig.parameters:
            engine = model_cls.from_pretrained(device=resolved_device)
        else:
            engine = model_cls.from_pretrained(resolved_device)
    except TypeError:
        engine = model_cls.from_pretrained(resolved_device)

    return engine, resolved_device, torch


def save_wav_tensor(wav, sample_rate: int, temp_wav: Path):
    """Save waveform tensor/array to WAV using torchaudio or soundfile fallback."""
    try:
        import torchaudio as ta
        ta.save(str(temp_wav), wav, int(sample_rate))
        return
    except ModuleNotFoundError:
        pass
    except Exception:
        # Fall back to soundfile if torchaudio rejects numpy/list input in tests or custom builds
        pass

    try:
        import soundfile as sf
    except ModuleNotFoundError:
        emit_structured_error(
            "TTS_MISSING_DEP",
            "Missing required audio writer package ('torchaudio' or 'soundfile') for Chatterbox-Turbo TTS.",
            missing_package="torchaudio",
            install_cmd="pip install -r requirements/chatterbox.txt",
        )
        sys.exit(2)

    data = wav
    if hasattr(data, "detach"):
        data = data.detach().cpu().numpy()
    if hasattr(data, "ndim") and data.ndim == 2:
        # torchaudio tensors are [channels, samples]; soundfile expects [samples, channels] or 1D
        if data.shape[0] <= 2 and data.shape[1] > data.shape[0]:
            data = data.T
        if data.shape[-1] == 1:
            data = data.reshape(-1)
    sf.write(str(temp_wav), data, int(sample_rate))


def estimate_waveform_samples(wav) -> int:
    if hasattr(wav, "shape") and len(wav.shape) > 0:
        return int(wav.shape[-1])
    try:
        return len(wav)
    except TypeError:
        return 0


def build_generate_kwargs(engine, ref_audio=None, temperature=None, exaggeration=None, cfg_weight=None) -> dict:
    """Forward only supported optional kwargs to model.generate()."""
    kwargs = {}
    try:
        sig = inspect.signature(engine.generate)
        params = sig.parameters
        accepts_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
    except (ValueError, TypeError):
        params = {}
        accepts_var_kw = True

    def allow(name):
        return accepts_var_kw or (name in params)

    if ref_audio and allow("audio_prompt_path"):
        kwargs["audio_prompt_path"] = ref_audio
    if temperature is not None and allow("temperature"):
        kwargs["temperature"] = float(temperature)
    if exaggeration is not None and allow("exaggeration"):
        kwargs["exaggeration"] = float(exaggeration)
    if cfg_weight is not None and allow("cfg_weight"):
        kwargs["cfg_weight"] = float(cfg_weight)
    return kwargs


def main():
    parser = argparse.ArgumentParser(
        description="Chatterbox-Turbo (MIT) headless English TTS runner for VideoGenEngine"
    )
    parser.add_argument("--text", default=None, help="Text to synthesize (supports [laugh], [chuckle], [cough])")
    parser.add_argument("--output", default=None, help="Output audio file path (.wav or .mp3)")
    parser.add_argument(
        "--batch-json",
        default=None,
        help="JSON file containing list of {text, output, ref_audio?, temperature?, exaggeration?, cfg_weight?, seed?} items",
    )
    parser.add_argument("--ref-audio", default=None, help="Optional 5s+ reference WAV/audio for zero-shot voice cloning")
    parser.add_argument(
        "--model",
        default=os.environ.get("CHATTERBOX_MODEL", "turbo"),
        help="Model variant (default: turbo; optional: standard)",
    )
    parser.add_argument(
        "--device",
        choices=["auto", "cuda", "cpu"],
        default=os.environ.get("CHATTERBOX_DEVICE", "auto").strip().lower() or "auto",
        help="Inference device: auto, cuda, or cpu (default: auto)",
    )
    parser.add_argument("--temperature", type=float, default=None, help="Sampling temperature (optional)")
    parser.add_argument("--exaggeration", type=float, default=None, help="Expressiveness exaggeration (standard model)")
    parser.add_argument("--cfg-weight", type=float, default=None, help="CFG weight (standard model)")
    parser.add_argument("--seed", type=int, default=None, help="Optional deterministic RNG seed")
    parser.add_argument("--force", action="store_true", default=False, help="Overwrite existing output audio files")

    args = parser.parse_args()

    items = []
    if args.batch_json:
        with open(args.batch_json, "r", encoding="utf-8") as f:
            items = json.load(f)
        if not isinstance(items, list) or len(items) == 0:
            emit_structured_error("TTS_INVALID_ARGUMENT", "--batch-json must contain a non-empty JSON array.")
            sys.exit(1)
    elif args.text and args.output:
        items = [{"text": args.text, "output": args.output}]
    else:
        print("ERROR: Either --batch-json OR both --text and --output must be provided.", file=sys.stderr)
        sys.exit(1)

    project_dir = Path(__file__).resolve().parent.parent.parent
    global_ref_audio = validate_safe_ref_audio(args.ref_audio, project_dir) if args.ref_audio else None

    for item in items:
        if not isinstance(item, dict) or not item.get("text") or not item.get("output"):
            emit_structured_error("TTS_INVALID_ARGUMENT", "Each TTS item must specify non-empty 'text' and 'output'.")
            sys.exit(1)
        if item.get("ref_audio"):
            validate_safe_ref_audio(item["ref_audio"], project_dir)

    engine, resolved_device, torch_mod = load_chatterbox_model(model_name=args.model, device=args.device)
    sample_rate = int(getattr(engine, "sr", 24000) or 24000)
    print(f"[Chatterbox-Turbo] Ready (model={args.model}, device={resolved_device}, sr={sample_rate})")

    for idx, item in enumerate(items):
        raw_text = item["text"]
        norm_text = normalize_chatterbox_text(raw_text)
        if not norm_text:
            continue

        out_path = Path(item["output"])
        out_path.parent.mkdir(parents=True, exist_ok=True)

        if not args.force and not item.get("force") and out_path.exists() and out_path.stat().st_size > 2000:
            dur = probe_duration_ffprobe(out_path, 0.0)
            print(f"OK [{idx + 1}/{len(items)}]: skipped cached {dur:.2f}s audio at {out_path}")
            continue

        item_ref = validate_safe_ref_audio(item["ref_audio"], project_dir) if item.get("ref_audio") else global_ref_audio
        item_temp = item["temperature"] if item.get("temperature") is not None else args.temperature
        item_exag = item["exaggeration"] if item.get("exaggeration") is not None else args.exaggeration
        item_cfg = item["cfg_weight"] if item.get("cfg_weight") is not None else args.cfg_weight
        item_seed = item["seed"] if item.get("seed") is not None else args.seed

        if item_seed is not None:
            if hasattr(torch_mod, "manual_seed"):
                torch_mod.manual_seed(int(item_seed))
            if getattr(torch_mod, "cuda", None) and hasattr(torch_mod.cuda, "manual_seed_all") and torch_mod.cuda.is_available():
                torch_mod.cuda.manual_seed_all(int(item_seed))

        gen_kwargs = build_generate_kwargs(
            engine,
            ref_audio=item_ref,
            temperature=item_temp,
            exaggeration=item_exag,
            cfg_weight=item_cfg,
        )
        wav = engine.generate(norm_text, **gen_kwargs)

        pid = os.getpid()
        temp_wav = out_path.with_name(f"{out_path.stem}.raw.tmp.{pid}.wav")
        temp_out = out_path.with_name(f"{out_path.stem}.out.tmp.{pid}{out_path.suffix or '.wav'}")
        try:
            save_wav_tensor(wav, sample_rate, temp_wav)
            if out_path.suffix.lower() == ".mp3":
                subprocess.run(
                    ["ffmpeg", "-y", "-i", to_win_path(temp_wav), "-b:a", "192k", to_win_path(temp_out)],
                    check=True,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=SUBPROCESS_FFMPEG_TIMEOUT_SEC,
                )
                os.replace(str(temp_out), str(out_path))
            else:
                os.replace(str(temp_wav), str(out_path))
        finally:
            for tmp in (temp_wav, temp_out):
                if tmp.exists():
                    try:
                        tmp.unlink()
                    except OSError:
                        pass

        est_dur = estimate_waveform_samples(wav) / float(sample_rate) if sample_rate > 0 else 0.0
        duration = probe_duration_ffprobe(out_path, fallback_sec=est_dur)
        print(f"OK [{idx + 1}/{len(items)}]: generated {duration:.2f}s audio at {out_path}")


if __name__ == "__main__":
    main()
