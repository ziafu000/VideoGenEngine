"""
Qwen3-TTS (Apache-2.0) headless local Voice Design, CustomVoice & Zero-Shot Cloning
TTS adapter for VideoGenEngine.

Features:
  - Configurable checkpoints via --model / QWEN3_TTS_MODEL:
      * Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice (default; ~2.5-3.5 GB VRAM local)
      * Qwen/Qwen3-TTS-12Hz-0.6B-Base / 1.7B-Base (zero-shot voice cloning)
      * Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign (natural-language Voice Design)
      * Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice (cloud / Colab GPU)
  - Single-shot (--text + --output) and single-load batch (--batch-json) CLI modes
  - Isolated model cache via QWEN3_TTS_CACHE_DIR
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

DEFAULT_QWEN3_MODEL = "Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice"
DEFAULT_QWEN3_SPEAKER = "Vivian"

# Configure isolated model cache directory
CACHE_DIR = os.environ.get("QWEN3_TTS_CACHE_DIR", str(Path.home() / "ai" / "qwen3-tts" / "cache"))
os.environ.setdefault("HF_HOME", CACHE_DIR)
os.environ.setdefault("TORCH_HOME", os.path.join(CACHE_DIR, "torch"))

LANGUAGE_MAP = {
    "auto": "Auto",
    "multi": "Auto",
    "en": "English",
    "en-us": "English",
    "en-gb": "English",
    "english": "English",
    "zh": "Chinese",
    "zh-cn": "Chinese",
    "zh-tw": "Chinese",
    "chinese": "Chinese",
    "ja": "Japanese",
    "ja-jp": "Japanese",
    "japanese": "Japanese",
    "ko": "Korean",
    "ko-kr": "Korean",
    "korean": "Korean",
    "de": "German",
    "de-de": "German",
    "german": "German",
    "fr": "French",
    "fr-fr": "French",
    "french": "French",
    "ru": "Russian",
    "ru-ru": "Russian",
    "russian": "Russian",
    "pt": "Portuguese",
    "pt-br": "Portuguese",
    "portuguese": "Portuguese",
    "es": "Spanish",
    "es-es": "Spanish",
    "spanish": "Spanish",
    "it": "Italian",
    "it-it": "Italian",
    "italian": "Italian",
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


SUBPROCESS_FFMPEG_TIMEOUT_SEC = _parse_positive_int_env("VIDEOGEN_FFMPEG_TIMEOUT_SEC", 300)
SUBPROCESS_FFPROBE_TIMEOUT_SEC = _parse_positive_int_env("VIDEOGEN_FFPROBE_TIMEOUT_SEC", 30)
SUBPROCESS_WSLPATH_TIMEOUT_SEC = 10


def emit_structured_error(
    code: str,
    message: str,
    *,
    missing_package: str = None,
    install_cmd: str = None,
    env_var: str = "QWEN3_TTS_PYTHON",
    fallback_suggestion: str = "--tts kokoro, --tts chatterbox, or --tts omnivoice",
):
    payload = {
        "ok": False,
        "code": code,
        "provider": "qwen3-tts",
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


def normalize_qwen_language(language: str) -> str:
    raw = str(language or "auto").strip()
    if not raw:
        return "Auto"
    mapped = LANGUAGE_MAP.get(raw.lower().replace("_", "-"))
    return mapped if mapped else raw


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
            fallback_suggestion="Provide an existing WAV/audio file via --ref-audio, or use a CustomVoice / VoiceDesign checkpoint.",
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
                fallback_suggestion="Pass --device auto or --device cpu, or switch to --tts kokoro.",
            )
            sys.exit(1)
        return "cuda"
    if req == "cpu":
        return "cpu"
    return "cuda" if has_cuda else "cpu"


def load_qwen3_model(model_id: str = DEFAULT_QWEN3_MODEL, device: str = "auto"):
    """Lazy-load torch and Qwen3TTSModel with structured missing-dep reporting."""
    try:
        import torch
    except ModuleNotFoundError:
        emit_structured_error(
            "TTS_MISSING_DEP",
            "Missing required Python package 'torch' for Qwen3-TTS.",
            missing_package="torch",
            install_cmd="pip install -r requirements/qwen3-tts.txt",
        )
        sys.exit(2)

    resolved_device = resolve_device(device, torch)

    try:
        from qwen_tts import Qwen3TTSModel
    except ModuleNotFoundError as exc:
        missing_pkg = getattr(exc, "name", None) or "qwen-tts"
        if missing_pkg == "qwen_tts" or missing_pkg.startswith("qwen_tts."):
            missing_pkg = "qwen-tts"
        emit_structured_error(
            "TTS_MISSING_DEP",
            f"Missing required Python package '{missing_pkg}' for Qwen3-TTS.",
            missing_package=missing_pkg,
            install_cmd="pip install -r requirements/qwen3-tts.txt",
        )
        sys.exit(2)

    load_kwargs = {}
    try:
        sig = inspect.signature(Qwen3TTSModel.from_pretrained)
        params = sig.parameters
        accepts_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
    except (ValueError, TypeError):
        params = {}
        accepts_var_kw = True

    def allow(name: str) -> bool:
        return accepts_var_kw or (name in params)

    device_map_val = "cuda:0" if resolved_device == "cuda" else "cpu"
    if allow("device_map"):
        load_kwargs["device_map"] = device_map_val
    elif allow("device"):
        load_kwargs["device"] = resolved_device

    if allow("dtype"):
        dtype_val = (
            getattr(torch, "bfloat16", None) or getattr(torch, "float16", None)
            if resolved_device == "cuda"
            else getattr(torch, "float32", None)
        )
        if dtype_val is not None:
            load_kwargs["dtype"] = dtype_val

    engine = Qwen3TTSModel.from_pretrained(model_id, **load_kwargs)
    return engine, resolved_device, torch


def filter_supported_kwargs(fn, candidate_kwargs: dict) -> dict:
    try:
        sig = inspect.signature(fn)
        params = sig.parameters
        accepts_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
    except (ValueError, TypeError):
        return {k: v for k, v in candidate_kwargs.items() if v is not None}

    out = {}
    for key, val in candidate_kwargs.items():
        if val is None:
            continue
        if accepts_var_kw or key in params:
            out[key] = val
    return out


def synthesize_item(
    engine,
    model_id: str,
    text: str,
    *,
    language: str = "Auto",
    speaker: str = None,
    instruct: str = None,
    ref_audio: str = None,
    ref_text: str = None,
):
    """Dispatch to Qwen3TTSModel's clone, voice design, or custom voice method cleanly."""
    model_lower = str(model_id or "").lower()
    has_clone = hasattr(engine, "generate_voice_clone")
    has_design = hasattr(engine, "generate_voice_design")
    has_custom = hasattr(engine, "generate_custom_voice")

    if ref_audio and has_clone:
        kwargs = filter_supported_kwargs(
            engine.generate_voice_clone,
            {
                "text": text,
                "language": language,
                "ref_audio": ref_audio,
                "ref_text": ref_text if ref_text else None,
                "x_vector_only_mode": True if not ref_text else None,
            },
        )
        return engine.generate_voice_clone(**kwargs)

    if ("voicedesign" in model_lower or "voice-design" in model_lower or (instruct and not speaker and not ("customvoice" in model_lower))) and has_design:
        kwargs = filter_supported_kwargs(
            engine.generate_voice_design,
            {
                "text": text,
                "language": language,
                "instruct": instruct or "Clear, natural neutral voice.",
            },
        )
        return engine.generate_voice_design(**kwargs)

    if has_custom:
        kwargs = filter_supported_kwargs(
            engine.generate_custom_voice,
            {
                "text": text,
                "language": language,
                "speaker": speaker or DEFAULT_QWEN3_SPEAKER,
                "instruct": instruct if instruct else None,
            },
        )
        return engine.generate_custom_voice(**kwargs)

    if hasattr(engine, "generate"):
        kwargs = filter_supported_kwargs(
            engine.generate,
            {
                "text": text,
                "language": language,
                "speaker": speaker,
                "instruct": instruct,
                "ref_audio": ref_audio,
                "ref_text": ref_text if ref_text else None,
            },
        )
        return engine.generate(**kwargs)

    raise RuntimeError("Loaded Qwen3TTSModel does not expose generate_custom_voice, generate_voice_design, or generate_voice_clone.")


def extract_waveform_and_sr(result, default_sr: int = 24000):
    sr = default_sr
    wav = result
    if isinstance(result, tuple) and len(result) == 2 and isinstance(result[1], (int, float)):
        wav, sr = result[0], int(result[1])
    if isinstance(wav, list) and len(wav) > 0:
        wav = wav[0]
    return wav, int(sr)


def save_wav_audio(wav, sample_rate: int, temp_wav: Path):
    data = wav
    if hasattr(data, "detach"):
        data = data.detach().cpu().numpy()
    if hasattr(data, "ndim") and data.ndim == 2:
        if data.shape[0] <= 2 and data.shape[1] > data.shape[0]:
            data = data.T
        if data.shape[-1] == 1:
            data = data.reshape(-1)

    try:
        import soundfile as sf
        sf.write(str(temp_wav), data, int(sample_rate))
        return
    except ModuleNotFoundError:
        pass

    try:
        import torchaudio as ta
        ta.save(str(temp_wav), wav, int(sample_rate))
        return
    except ModuleNotFoundError:
        emit_structured_error(
            "TTS_MISSING_DEP",
            "Missing required audio writer package ('soundfile' or 'torchaudio') for Qwen3-TTS.",
            missing_package="soundfile",
            install_cmd="pip install -r requirements/qwen3-tts.txt",
        )
        sys.exit(2)


def estimate_waveform_samples(wav) -> int:
    if hasattr(wav, "shape") and len(wav.shape) > 0:
        return int(wav.shape[-1])
    try:
        return len(wav)
    except TypeError:
        return 0


def main():
    parser = argparse.ArgumentParser(
        description="Qwen3-TTS (Apache-2.0) headless Voice Design, CustomVoice & Cloning runner for VideoGenEngine"
    )
    parser.add_argument("--text", default=None, help="Text to synthesize")
    parser.add_argument("--output", default=None, help="Output audio file path (.wav or .mp3)")
    parser.add_argument(
        "--batch-json",
        default=None,
        help="JSON file containing list of {text, output, speaker?, instruct?, voice_design?, ref_audio?, ref_text?, language?, seed?} items",
    )
    parser.add_argument(
        "--model",
        default=os.environ.get("QWEN3_TTS_MODEL", DEFAULT_QWEN3_MODEL).strip() or DEFAULT_QWEN3_MODEL,
        help="HuggingFace checkpoint ID or local path (default: Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice)",
    )
    parser.add_argument("--speaker", default=None, help="CustomVoice preset speaker name (e.g. Vivian, Ryan)")
    parser.add_argument(
        "--instruct",
        "--voice-design",
        dest="instruct",
        default=None,
        help="Voice Design persona description or style instruction",
    )
    parser.add_argument("--ref-audio", default=None, help="Optional reference WAV/audio for Base checkpoint zero-shot cloning")
    parser.add_argument("--ref-text", default=None, help="Optional reference transcript for zero-shot cloning")
    parser.add_argument("--language", default="auto", help="Language code or name (default: auto)")
    parser.add_argument(
        "--device",
        choices=["auto", "cuda", "cpu"],
        default=os.environ.get("QWEN3_TTS_DEVICE", "auto").strip().lower() or "auto",
        help="Inference device: auto, cuda, or cpu (default: auto)",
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

    project_dir = Path(__file__).resolve().parent.parent.parent
    global_ref_audio = validate_safe_ref_audio(args.ref_audio, project_dir) if args.ref_audio else None

    for item in items:
        if not isinstance(item, dict) or not item.get("text") or not item.get("output"):
            emit_structured_error("TTS_INVALID_ARGUMENT", "Each TTS item must specify non-empty 'text' and 'output'.")
            sys.exit(1)
        if item.get("ref_audio"):
            validate_safe_ref_audio(item["ref_audio"], project_dir)

    engine, resolved_device, torch_mod = load_qwen3_model(model_id=args.model, device=args.device)
    default_sr = int(getattr(engine, "sample_rate", None) or getattr(engine, "sr", None) or 24000)
    print(f"[Qwen3-TTS] Ready (model={args.model}, device={resolved_device}, sr={default_sr})")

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

        item_ref = validate_safe_ref_audio(item["ref_audio"], project_dir) if item.get("ref_audio") else global_ref_audio
        if item.get("ref_text") is not None:
            item_ref_text = item.get("ref_text")
        elif item_ref != global_ref_audio:
            item_ref_text = ""
        else:
            item_ref_text = args.ref_text
        item_speaker = item.get("speaker") or args.speaker
        item_instruct = item.get("instruct") or item.get("voice_design") or args.instruct
        item_lang = normalize_qwen_language(item.get("language") or args.language)
        item_seed = item["seed"] if item.get("seed") is not None else args.seed

        if item_seed is not None:
            if hasattr(torch_mod, "manual_seed"):
                torch_mod.manual_seed(int(item_seed))
            if getattr(torch_mod, "cuda", None) and hasattr(torch_mod.cuda, "manual_seed_all") and torch_mod.cuda.is_available():
                torch_mod.cuda.manual_seed_all(int(item_seed))

        raw_out = synthesize_item(
            engine,
            args.model,
            norm_text,
            language=item_lang,
            speaker=item_speaker,
            instruct=item_instruct,
            ref_audio=item_ref,
            ref_text=item_ref_text,
        )
        wav, sr = extract_waveform_and_sr(raw_out, default_sr=default_sr)

        pid = os.getpid()
        temp_wav = out_path.with_name(f"{out_path.stem}.raw.tmp.{pid}.wav")
        temp_out = out_path.with_name(f"{out_path.stem}.out.tmp.{pid}{out_path.suffix or '.wav'}")
        try:
            save_wav_audio(wav, sr, temp_wav)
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

        est_dur = estimate_waveform_samples(wav) / float(sr) if sr > 0 else 0.0
        duration = probe_duration_ffprobe(out_path, fallback_sec=est_dur)
        print(f"OK [{idx + 1}/{len(items)}]: generated {duration:.2f}s audio at {out_path}")


if __name__ == "__main__":
    main()
