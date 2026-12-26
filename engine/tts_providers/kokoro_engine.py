"""
Kokoro-82M (Apache-2.0) headless lightweight 0-VRAM CPU/GPU TTS adapter for VideoGenEngine.

Features:
  - 82M-parameter fast CPU synthesis (default --device cpu, 0 VRAM; optional CUDA)
  - Single-shot (--text + --output) and single-load batch (--batch-json) CLI modes
  - Built-in voice presets (default: af_heart) and lang_code selection (a=US EN, b=UK EN, etc.)
  - Isolated model cache via KOKORO_CACHE_DIR
  - Deterministic atomic WAV / MP3 output with bounded-timeout FFmpeg conversion
  - Exact ffprobe duration reporting and structured JSON missing-dependency diagnostics
"""

import argparse
import inspect
import json
import math
import os
import re
import shutil
import subprocess
import sys
import warnings
from pathlib import Path

warnings.filterwarnings("ignore", message=".*unauthenticated requests to the HF Hub.*")
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

DEFAULT_KOKORO_VOICE = "af_heart"
DEFAULT_KOKORO_LANG_CODE = "a"
KOKORO_SAMPLE_RATE = 24000

# Configure isolated model cache directory
CACHE_DIR = os.environ.get("KOKORO_CACHE_DIR", str(Path.home() / "ai" / "kokoro" / "cache"))
os.environ.setdefault("HF_HOME", CACHE_DIR)
os.environ.setdefault("TORCH_HOME", os.path.join(CACHE_DIR, "torch"))

LANG_CODE_MAP = {
    "a": "a",
    "en": "a",
    "en-us": "a",
    "english": "a",
    "b": "b",
    "en-gb": "b",
    "en-uk": "b",
    "british": "b",
    "e": "e",
    "es": "e",
    "spanish": "e",
    "f": "f",
    "fr": "f",
    "fr-fr": "f",
    "french": "f",
    "h": "h",
    "hi": "h",
    "hindi": "h",
    "i": "i",
    "it": "i",
    "italian": "i",
    "p": "p",
    "pt": "p",
    "pt-br": "p",
    "portuguese": "p",
    "j": "j",
    "ja": "j",
    "japanese": "j",
    "z": "z",
    "zh": "z",
    "zh-cn": "z",
    "chinese": "z",
}


def _parse_positive_int_env(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        val = int(raw)
        return val if val > 0 else default
    except ValueError:
        return default


def _parse_positive_float_env(name: str, default: float, max_val: float = 4.0) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        val = float(raw)
        return val if (math.isfinite(val) and 0 < val <= max_val) else default
    except ValueError:
        return default


def validate_speed(raw_speed, label: str = "--speed") -> float:
    if isinstance(raw_speed, bool):
        emit_structured_error("TTS_INVALID_ARGUMENT", f"Invalid {label} {raw_speed!r}. Must be a finite number > 0 and <= 4.0.")
        sys.exit(1)
    try:
        val = float(raw_speed)
    except (TypeError, ValueError):
        emit_structured_error("TTS_INVALID_ARGUMENT", f"Invalid {label} {raw_speed!r}. Must be a finite number > 0 and <= 4.0.")
        sys.exit(1)
    if not math.isfinite(val) or val <= 0 or val > 4.0:
        emit_structured_error("TTS_INVALID_ARGUMENT", f"Invalid {label} {raw_speed!r}. Must be a finite number > 0 and <= 4.0.")
        sys.exit(1)
    return val


SUBPROCESS_FFMPEG_TIMEOUT_SEC = _parse_positive_int_env("VIDEOGEN_FFMPEG_TIMEOUT_SEC", 300)
SUBPROCESS_FFPROBE_TIMEOUT_SEC = _parse_positive_int_env("VIDEOGEN_FFPROBE_TIMEOUT_SEC", 30)
SUBPROCESS_WSLPATH_TIMEOUT_SEC = 10


def emit_structured_error(
    code: str,
    message: str,
    *,
    missing_package: str = None,
    install_cmd: str = None,
    env_var: str = "KOKORO_PYTHON",
    fallback_suggestion: str = "--tts vieneu (ONNX CPU), --tts chatterbox, or --tts none",
):
    payload = {
        "ok": False,
        "code": code,
        "provider": "kokoro",
        "missing_package": missing_package,
        "install_cmd": install_cmd,
        "env_var": env_var,
        "fallback_suggestion": fallback_suggestion,
        "message": message,
    }
    print(f"VIDEOGEN_TTS_ERROR_JSON:{json.dumps(payload)}", file=sys.stderr)
    print(f"ERROR: {message}", file=sys.stderr)


def normalize_text(text: str) -> str:
    """Clean ASS formatting tags and collapse whitespace."""
    if not text:
        return ""
    cleaned = re.sub(r"\{\\[^}]+\}", "", str(text))
    cleaned = cleaned.replace("\\N", " ")
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


def resolve_lang_code(raw_lang: str) -> str:
    norm = str(raw_lang or DEFAULT_KOKORO_LANG_CODE).strip().lower().replace("_", "-")
    if not norm:
        return DEFAULT_KOKORO_LANG_CODE
    if norm in LANG_CODE_MAP:
        return LANG_CODE_MAP[norm]
    prefix = norm.split("-")[0]
    return LANG_CODE_MAP.get(prefix, DEFAULT_KOKORO_LANG_CODE)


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


def resolve_device(requested_device: str) -> str:
    req = (requested_device or "cpu").strip().lower()
    if req not in ("cpu", "cuda", "auto"):
        emit_structured_error(
            "TTS_INVALID_ARGUMENT",
            f"Unsupported --device '{requested_device}'. Expected one of: cpu, cuda, auto.",
        )
        sys.exit(1)
    if req == "cpu":
        return "cpu"
    has_cuda = False
    try:
        import torch
        has_cuda = bool(getattr(torch, "cuda", None) and torch.cuda.is_available())
    except ModuleNotFoundError:
        has_cuda = False
    if req == "cuda":
        if not has_cuda:
            emit_structured_error(
                "TTS_DEVICE_UNAVAILABLE",
                "CUDA device was explicitly requested (--device cuda), but no CUDA GPU is available.",
                fallback_suggestion="Pass --device cpu (default 0-VRAM Kokoro mode) or --device auto.",
            )
            sys.exit(1)
        return "cuda"
    return "cuda" if has_cuda else "cpu"


def load_kokoro_pipeline(lang_code: str, device: str = "cpu"):
    """Lazy-load Kokoro KPipeline with structured missing-dep reporting."""
    resolved_device = resolve_device(device)
    if resolved_device == "cpu":
        os.environ.setdefault("CUDA_VISIBLE_DEVICES", "")

    try:
        from kokoro import KPipeline
    except ModuleNotFoundError as exc:
        missing_pkg = getattr(exc, "name", None) or "kokoro"
        if missing_pkg == "kokoro" or missing_pkg.startswith("kokoro."):
            missing_pkg = "kokoro"
        emit_structured_error(
            "TTS_MISSING_DEP",
            f"Missing required Python package '{missing_pkg}' for Kokoro-82M TTS.",
            missing_package=missing_pkg,
            install_cmd="pip install -r requirements/kokoro.txt",
        )
        sys.exit(2)

    init_kwargs = {"lang_code": lang_code}
    try:
        sig = inspect.signature(KPipeline.__init__)
        params = sig.parameters
        accepts_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
    except (ValueError, TypeError):
        params = {}
        accepts_var_kw = False

    if accepts_var_kw or "device" in params:
        init_kwargs["device"] = resolved_device

    pipeline = KPipeline(**init_kwargs)
    return pipeline, resolved_device


def concatenate_chunks(chunks):
    """Concatenate Kokoro generator audio chunks into a single 1D float32 numpy array."""
    try:
        import numpy as np
    except ModuleNotFoundError:
        emit_structured_error(
            "TTS_MISSING_DEP",
            "Missing required Python package 'numpy' for Kokoro-82M TTS.",
            missing_package="numpy",
            install_cmd="pip install -r requirements/kokoro.txt",
        )
        sys.exit(2)

    arrays = []
    for chunk in chunks:
        if chunk is None:
            continue
        arr = chunk
        if hasattr(arr, "detach"):
            arr = arr.detach().cpu().numpy()
        arr = np.asarray(arr, dtype=np.float32).reshape(-1)
        if arr.size > 0:
            arrays.append(arr)

    if not arrays:
        return np.zeros(0, dtype=np.float32)
    return np.concatenate(arrays)


def save_wav_audio(wav, sample_rate: int, temp_wav: Path):
    try:
        import soundfile as sf
    except ModuleNotFoundError:
        emit_structured_error(
            "TTS_MISSING_DEP",
            "Missing required Python package 'soundfile' for Kokoro-82M TTS.",
            missing_package="soundfile",
            install_cmd="pip install -r requirements/kokoro.txt",
        )
        sys.exit(2)

    sf.write(str(temp_wav), wav, int(sample_rate))


def main():
    parser = argparse.ArgumentParser(
        description="Kokoro-82M (Apache-2.0) headless lightweight CPU/GPU TTS runner for VideoGenEngine"
    )
    parser.add_argument("--text", default=None, help="Text to synthesize")
    parser.add_argument("--output", default=None, help="Output audio file path (.wav or .mp3)")
    parser.add_argument(
        "--batch-json",
        default=None,
        help="JSON file containing list of {text, output, voice?, lang_code?, speed?, seed?} items",
    )
    parser.add_argument(
        "--voice",
        default=os.environ.get("KOKORO_VOICE", DEFAULT_KOKORO_VOICE).strip() or DEFAULT_KOKORO_VOICE,
        help="Kokoro voice preset ID (default: af_heart)",
    )
    parser.add_argument(
        "--lang-code",
        default=DEFAULT_KOKORO_LANG_CODE,
        help="Kokoro G2P lang_code (a=US EN, b=UK EN, e=ES, f=FR, h=HI, i=IT, p=PT, j=JA, z=ZH; default: a)",
    )
    parser.add_argument(
        "--speed",
        type=float,
        default=_parse_positive_float_env("KOKORO_SPEED", 1.0),
        help="Speech pacing multiplier (default: 1.0)",
    )
    parser.add_argument(
        "--device",
        choices=["cpu", "cuda", "auto"],
        default=os.environ.get("KOKORO_DEVICE", "cpu").strip().lower() or "cpu",
        help="Inference device: cpu (default, 0 VRAM), cuda, or auto",
    )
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

    if args.speed is not None:
        args.speed = validate_speed(args.speed, "--speed")

    for item in items:
        if not isinstance(item, dict) or not item.get("text") or not item.get("output"):
            emit_structured_error("TTS_INVALID_ARGUMENT", "Each TTS item must specify non-empty 'text' and 'output'.")
            sys.exit(1)
        if item.get("speed") is not None:
            validate_speed(item["speed"], "item speed")

    default_lang_code = resolve_lang_code(args.lang_code)
    pipelines = {}

    def get_pipeline(lc: str):
        if lc not in pipelines:
            pipe, dev = load_kokoro_pipeline(lc, device=args.device)
            pipelines[lc] = (pipe, dev)
            print(f"[Kokoro-82M] Ready (lang_code={lc}, voice={args.voice}, device={dev}, sr={KOKORO_SAMPLE_RATE})")
        return pipelines[lc]

    get_pipeline(default_lang_code)

    for idx, item in enumerate(items):
        norm_text = normalize_text(item["text"])
        if not norm_text:
            continue

        out_path = Path(item["output"])
        out_path.parent.mkdir(parents=True, exist_ok=True)

        if not args.force and not item.get("force") and out_path.exists() and out_path.stat().st_size > 2000:
            dur = probe_duration_ffprobe(out_path, 0.0)
            print(f"OK [{idx + 1}/{len(items)}]: skipped cached {dur:.2f}s audio at {out_path}")
            continue

        item_lang_code = resolve_lang_code(item.get("lang_code") or default_lang_code)
        item_voice = str(item.get("voice") or args.voice).strip() or DEFAULT_KOKORO_VOICE
        item_speed = validate_speed(item["speed"], "item speed") if item.get("speed") is not None else float(args.speed)
        item_seed = item["seed"] if item.get("seed") is not None else args.seed

        if item_seed is not None:
            try:
                import torch
                if hasattr(torch, "manual_seed"):
                    torch.manual_seed(int(item_seed))
            except ModuleNotFoundError:
                pass

        pipe, _ = get_pipeline(item_lang_code)
        chunks = []
        for entry in pipe(norm_text, voice=item_voice, speed=item_speed):
            if hasattr(entry, "audio"):
                chunks.append(entry.audio)
            elif isinstance(entry, (tuple, list)) and len(entry) >= 3:
                chunks.append(entry[2])
            else:
                chunks.append(entry)

        wav = concatenate_chunks(chunks)
        if getattr(wav, "size", 0) == 0:
            emit_structured_error("TTS_EMPTY_OUTPUT", f"Kokoro-82M returned empty audio for shot {idx + 1}.")
            sys.exit(1)

        pid = os.getpid()
        temp_wav = out_path.with_name(f"{out_path.stem}.raw.tmp.{pid}.wav")
        temp_out = out_path.with_name(f"{out_path.stem}.out.tmp.{pid}{out_path.suffix or '.wav'}")
        try:
            save_wav_audio(wav, KOKORO_SAMPLE_RATE, temp_wav)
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

        est_dur = float(wav.shape[-1]) / float(KOKORO_SAMPLE_RATE) if hasattr(wav, "shape") else 0.0
        duration = probe_duration_ffprobe(out_path, fallback_sec=est_dur)
        print(f"OK [{idx + 1}/{len(items)}]: generated {duration:.2f}s audio at {out_path}")


if __name__ == "__main__":
    main()
