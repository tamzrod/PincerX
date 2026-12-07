"""Audio output/storage helpers for Qwen TTS benchmark.

Policy (Operation CWAL / Phase 1 benchmark):
- Default final audio output: MP3 (libmp3lame), 128 kbps configurable.
- Preserve original sample rate where supported.
- Generate temporary WAV only when required by the TTS engine.
- Convert completed audio to MP3, verify integrity/duration/decoding before deleting source WAV.
- Auto-delete temporary WAV after successful conversion.
- If conversion fails, retain the source WAV for recovery.
- Do not repeatedly transcode MP3 files.
- Chapter assembly must happen before final MP3 encoding (no cumulative quality loss).

Exception: original lossless WAV reference audio used for character voice cloning is a
persistent model input and MUST NOT be deleted by cleanup.
"""
from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Optional

DEFAULT_MP3_BITRATE = "128k"
DEFAULT_MP3_CODEC = "libmp3lame"
DURATION_TOLERANCE_S = 0.25  # allow small container/encoder rounding


class AudioConversionError(RuntimeError):
    pass


def ffprobe_duration(path: Path) -> float:
    cmd = [
        "ffprobe", "-v", "error",
        "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
        str(path),
    ]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    if p.returncode != 0:
        raise AudioConversionError(f"ffprobe failed for {path}: {p.stderr.strip()}")
    try:
        return float(p.stdout.strip())
    except Exception as e:
        raise AudioConversionError(f"ffprobe duration parse failed for {path}: {p.stdout!r} ({e})") from e


def ffprobe_info(path: Path) -> dict:
    cmd = [
        "ffprobe", "-v", "error",
        "-show_entries", "format=duration,size,format_name,bit_rate:stream=codec_name,sample_rate,channels",
        "-of", "json",
        str(path),
    ]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    if p.returncode != 0:
        raise AudioConversionError(f"ffprobe info failed for {path}: {p.stderr.strip()}")
    return json.loads(p.stdout)


def verify_mp3(mp3_path: Path, expected_duration_s: Optional[float] = None,
               tolerance_s: float = DURATION_TOLERANCE_S) -> dict:
    """Verify MP3 exists, decodes, and has plausible duration. Raises on failure."""
    if not mp3_path.exists():
        raise AudioConversionError(f"MP3 missing: {mp3_path}")
    size = mp3_path.stat().st_size
    if size <= 0:
        raise AudioConversionError(f"MP3 empty: {mp3_path}")

    info = ffprobe_info(mp3_path)
    fmt = info.get("format", {})
    duration = float(fmt.get("duration", 0.0) or 0.0)
    if duration <= 0:
        raise AudioConversionError(f"MP3 has invalid duration {duration}: {mp3_path}")

    # Full decode check (no output) to confirm integrity.
    decode = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(mp3_path), "-f", "null", "-"],
        capture_output=True, text=True, timeout=120,
    )
    if decode.returncode != 0:
        raise AudioConversionError(
            f"MP3 decode failed for {mp3_path}: {decode.stderr.strip()}"
        )
    # ffmpeg may return 0 but still emit errors; treat stderr error lines as failure.
    err = (decode.stderr or "").strip()
    if err:
        raise AudioConversionError(f"MP3 decode reported errors for {mp3_path}: {err}")

    if expected_duration_s is not None:
        delta = abs(duration - expected_duration_s)
        if delta > tolerance_s:
            raise AudioConversionError(
                f"MP3 duration mismatch for {mp3_path}: expected {expected_duration_s:.3f}s, got {duration:.3f}s (delta {delta:.3f}s > {tolerance_s}s)"
            )

    streams = info.get("streams", [])
    audio = next((s for s in streams if s.get("codec_name") == "mp3"), (streams[0] if streams else {}))
    return {
        "path": str(mp3_path),
        "size_bytes": size,
        "duration_s": round(duration, 4),
        "sample_rate": int(audio.get("sample_rate", 0) or 0),
        "channels": int(audio.get("channels", 0) or 0),
        "codec": audio.get("codec_name"),
        "bit_rate": int(fmt.get("bit_rate", 0) or 0),
    }


def convert_wav_to_mp3(
    wav_path: Path,
    mp3_path: Optional[Path] = None,
    *,
    bitrate: str = DEFAULT_MP3_BITRATE,
    preserve_sample_rate: bool = True,
    delete_wav_on_success: bool = True,
    keep_wav: bool = False,
) -> dict:
    """Convert a WAV to MP3, verify, then (optionally) delete the WAV.

    - If keep_wav is True, the WAV is preserved regardless of delete_wav_on_success.
    - If conversion/verification fails, the WAV is retained.
    - If mp3_path already exists, this refuses to overwrite/retranscode (no repeated transcode).
    """
    wav_path = Path(wav_path)
    if not wav_path.exists():
        raise AudioConversionError(f"Source WAV missing: {wav_path}")
    if mp3_path is None:
        mp3_path = wav_path.with_suffix(".mp3")
    mp3_path = Path(mp3_path)

    if mp3_path.exists():
        # Do not repeatedly transcode MP3 files.
        info = verify_mp3(mp3_path)
        return {"status": "exists", "mp3": info, "wav_deleted": False, "wav_kept": wav_path.exists()}

    src_duration = ffprobe_duration(wav_path)
    src_info = ffprobe_info(wav_path)
    src_streams = src_info.get("streams", [])
    src_audio = next((s for s in src_streams if (s.get("codec_type") == "audio")), (src_streams[0] if src_streams else {}))
    src_sr = int(src_audio.get("sample_rate", 0) or 0)

    cmd = ["ffmpeg", "-v", "error", "-y", "-i", str(wav_path)]
    if preserve_sample_rate and src_sr > 0:
        cmd += ["-ar", str(src_sr)]
    cmd += [
        "-ac", "1",  # benchmark output is mono
        "-codec:a", DEFAULT_MP3_CODEC,
        "-b:a", bitrate,
        str(mp3_path),
    ]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
    if p.returncode != 0:
        # retain WAV for recovery
        if mp3_path.exists():
            try: mp3_path.unlink()
            except Exception: pass
        raise AudioConversionError(f"ffmpeg convert failed for {wav_path}: {p.stderr.strip()}")
    err = (p.stderr or "").strip()
    if err:
        # ffmpeg reported errors but exited 0; treat as failure to be safe
        if mp3_path.exists():
            try: mp3_path.unlink()
            except Exception: pass
        raise AudioConversionError(f"ffmpeg reported errors for {wav_path}: {err}")

    # Verify before deleting source WAV.
    mp3_info = verify_mp3(mp3_path, expected_duration_s=src_duration)

    wav_deleted = False
    wav_kept = True
    if delete_wav_on_success and not keep_wav:
        wav_path.unlink()
        wav_deleted = True
        wav_kept = False

    return {
        "status": "converted",
        "source_wav": str(wav_path),
        "wav_deleted": wav_deleted,
        "wav_kept": wav_kept,
        "source_duration_s": round(src_duration, 4),
        "mp3": mp3_info,
        "bitrate": bitrate,
        "sample_rate_preserved": (mp3_info.get("sample_rate") == src_sr) if src_sr else None,
    }
