#!/usr/bin/env python3
"""Minimal Qwen3-TTS sidecar for PincerX.

Endpoints:
  GET  /health
  GET  /voices
  POST /voices/design   {name,instruct,text,language} -> WAV preview + preview_id
  POST /voices/save     {preview_id,name} -> persist reference voice
  DELETE /voices/{voice_id}
  POST /synthesize      {text,voice_id,language} -> WAV (Base clone)

Policy:
- One TTS model loaded at a time.
- Checks free VRAM before load; refuses if insufficient (does NOT touch other processes).
- Preserves reference WAVs (persistent cloning inputs).
- Temp preview WAVs are cleaned up on save/discard.
"""
from __future__ import annotations

import gc
import io
import json
import os
import time
import uuid
from pathlib import Path
from typing import Optional

import numpy as np
import soundfile as sf
import torch
from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field

# Offline/local cache only
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")

from qwen_tts import Qwen3TTSModel
from transformers import AutoConfig, AutoModel, AutoProcessor
from qwen_tts.core.models import Qwen3TTSConfig, Qwen3TTSForConditionalGeneration, Qwen3TTSProcessor

ROOT = Path(__file__).resolve().parent
VOICES_DIR = ROOT / "voices"
PREVIEWS_DIR = ROOT / "previews"
VOICES_DIR.mkdir(parents=True, exist_ok=True)
PREVIEWS_DIR.mkdir(parents=True, exist_ok=True)

BASE_MODEL_ID = "Qwen/Qwen3-TTS-12Hz-1.7B-Base"
VD_MODEL_ID = "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign"
MIN_FREE_GIB_FOR_LOAD = float(os.environ.get("QWEN_TTS_MIN_FREE_GIB", "4.5"))
DEFAULT_LANGUAGE = "English"

app = FastAPI(title="PincerX Qwen TTS Sidecar")


def _gpu_info():
    if not torch.cuda.is_available():
        return {"cuda": False}
    free, total = torch.cuda.mem_get_info()
    return {
        "cuda": True,
        "device": torch.cuda.get_device_name(0),
        "free_gib": round(free / (1024**3), 3),
        "total_gib": round(total / (1024**3), 3),
        "allocated_gib": round(torch.cuda.memory_allocated() / (1024**3), 3),
        "reserved_gib": round(torch.cuda.memory_reserved() / (1024**3), 3),
    }


def _resolve_local_snapshot(repo_id: str) -> str:
    p = Path(repo_id)
    if p.exists():
        return str(p)
    cache = Path(os.environ.get("HF_HOME", Path.home() / ".cache" / "huggingface")) / "hub"
    model_dir = cache / ("models--" + repo_id.replace("/", "--"))
    snaps = sorted((model_dir / "snapshots").glob("*"))
    if not snaps:
        raise FileNotFoundError(f"No local snapshot for {repo_id} in {model_dir}")
    snaps.sort(key=lambda x: x.stat().st_mtime, reverse=True)
    return str(snaps[0])


class ModelManager:
    def __init__(self):
        self.model: Optional[Qwen3TTSModel] = None
        self.kind: Optional[str] = None  # "voicedesign" | "base"
        self.model_id: Optional[str] = None

    def unload(self):
        if self.model is None:
            return
        try:
            if hasattr(self.model, 'model'):
                self.model.model = None
            if hasattr(self.model, 'processor'):
                self.model.processor = None
        except Exception:
            pass
        self.model = None
        self.kind = None
        self.model_id = None
        gc.collect(); gc.collect()
        if torch.cuda.is_available():
            torch.cuda.synchronize()
            torch.cuda.empty_cache()
            try:
                torch.cuda.ipc_collect()
            except Exception:
                pass
            torch.cuda.synchronize()

    def ensure(self, kind: str):
        want_id = VD_MODEL_ID if kind == 'voicedesign' else BASE_MODEL_ID
        if self.model is not None and self.kind == kind:
            return self.model
        # unload other model first (one-model-at-a-time)
        if self.model is not None:
            self.unload()
        gpu = _gpu_info()
        if gpu.get('cuda'):
            free = gpu['free_gib']
            if free < MIN_FREE_GIB_FOR_LOAD:
                raise HTTPException(
                    status_code=503,
                    detail=(
                        f"Insufficient free VRAM to load {kind} model ({free:.2f} GiB free, "
                        f"need >= {MIN_FREE_GIB_FOR_LOAD:.2f} GiB). "
                        f"Stop other GPU workloads (e.g. BigMoeOnEdge) or use sequential mode, then retry. "
                        f"No automatic process termination was attempted."
                    ),
                )
        model_path = _resolve_local_snapshot(want_id)
        AutoConfig.register("qwen3_tts", Qwen3TTSConfig)
        AutoModel.register(Qwen3TTSConfig, Qwen3TTSForConditionalGeneration)
        AutoProcessor.register(Qwen3TTSConfig, Qwen3TTSProcessor)
        hf_model = AutoModel.from_pretrained(
            model_path,
            device_map="cuda:0" if torch.cuda.is_available() else "cpu",
            dtype=torch.bfloat16 if torch.cuda.is_available() else torch.float32,
            local_files_only=True,
        )
        processor = AutoProcessor.from_pretrained(model_path, fix_mistral_regex=False, local_files_only=True)
        self.model = Qwen3TTSModel(model=hf_model, processor=processor, generate_defaults=hf_model.generate_config)
        self.kind = kind
        self.model_id = want_id
        return self.model


manager = ModelManager()

class DesignRequest(BaseModel):
    name: str = Field("", description="Display name (optional for preview)")
    instruct: str = Field(..., min_length=1, description="Voice design instruction")
    text: str = Field(..., min_length=1, description="Preview text")
    language: str = Field(DEFAULT_LANGUAGE)
    max_new_tokens: int = Field(2048, ge=256, le=4096)


class SaveVoiceRequest(BaseModel):
    preview_id: str
    name: str = Field(..., min_length=1)
    # optional override; otherwise preview metadata is used
    instruct: Optional[str] = None
    ref_text: Optional[str] = None
    language: Optional[str] = None


class SynthesizeRequest(BaseModel):
    text: str = Field(..., min_length=1)
    voice_id: str = Field(..., min_length=1)
    language: str = Field(DEFAULT_LANGUAGE)
    max_new_tokens: int = Field(2048, ge=256, le=4096)


def _voice_meta_path(voice_id: str) -> Path:
    return VOICES_DIR / voice_id / "meta.json"


def _voice_wav_path(voice_id: str) -> Path:
    return VOICES_DIR / voice_id / "reference.wav"


def _load_voice(voice_id: str) -> dict:
    p = _voice_meta_path(voice_id)
    if not p.exists():
        raise HTTPException(status_code=404, detail=f"Voice not found: {voice_id}")
    meta = json.loads(p.read_text())
    meta["voice_id"] = voice_id
    meta["reference_wav"] = str(_voice_wav_path(voice_id))
    return meta


def _list_voices() -> list[dict]:
    out = []
    if not VOICES_DIR.exists():
        return out
    for d in sorted(VOICES_DIR.iterdir()):
        if not d.is_dir():
            continue
        meta_p = d / "meta.json"
        wav_p = d / "reference.wav"
        if not meta_p.exists() or not wav_p.exists():
            continue
        try:
            meta = json.loads(meta_p.read_text())
            meta["voice_id"] = d.name
            meta["reference_wav"] = str(wav_p)
            out.append(meta)
        except Exception:
            continue
    return out


def _wav_bytes(wav: np.ndarray, sr: int) -> bytes:
    buf = io.BytesIO()
    sf.write(buf, np.asarray(wav, dtype=np.float32).flatten(), sr, format='WAV')
    return buf.getvalue()


@app.get("/health")
def health():
    return {
        "status": "ok",
        "engine": "qwen3-tts",
        "loaded_model": manager.kind,
        "loaded_model_id": manager.model_id,
        "gpu": _gpu_info(),
        "min_free_gib_for_load": MIN_FREE_GIB_FOR_LOAD,
        "voices_count": len(_list_voices()),
    }


@app.get("/voices")
def voices():
    return {"voices": _list_voices()}


@app.post("/voices/design")
def design_voice(req: DesignRequest):
    model = manager.ensure("voicedesign")
    t0 = time.perf_counter()
    wavs, sr = model.generate_voice_design(
        text=req.text,
        instruct=req.instruct,
        language=req.language,
        non_streaming_mode=True,
        max_new_tokens=req.max_new_tokens,
    )
    gen_s = time.perf_counter() - t0
    wav = wavs[0]
    duration_s = len(wav) / float(sr)
    preview_id = uuid.uuid4().hex[:12]
    preview_wav = PREVIEWS_DIR / f"{preview_id}.wav"
    preview_meta = PREVIEWS_DIR / f"{preview_id}.json"
    sf.write(str(preview_wav), np.asarray(wav, dtype=np.float32).flatten(), sr)
    meta = {
        "preview_id": preview_id,
        "name": req.name.strip() or f"voice-{preview_id}",
        "instruct": req.instruct,
        "ref_text": req.text,
        "language": req.language,
        "sample_rate": sr,
        "duration_s": round(duration_s, 4),
        "generation_s": round(gen_s, 3),
        "created_at": time.time(),
        "preview_wav": str(preview_wav),
    }
    preview_meta.write_text(json.dumps(meta, indent=2))
    # Return metadata; client fetches audio via /voices/preview/{id}.wav
    return {"ok": True, "preview": meta, "audio_url": f"/voices/preview/{preview_id}.wav"}


@app.get("/voices/preview/{preview_id}.wav")
def preview_audio(preview_id: str):
    p = PREVIEWS_DIR / f"{preview_id}.wav"
    if not p.exists():
        raise HTTPException(status_code=404, detail="Preview not found")
    return Response(content=p.read_bytes(), media_type="audio/wav")


@app.post("/voices/save")
def save_voice(req: SaveVoiceRequest):
    preview_wav = PREVIEWS_DIR / f"{req.preview_id}.wav"
    preview_meta = PREVIEWS_DIR / f"{req.preview_id}.json"
    if not preview_wav.exists() or not preview_meta.exists():
        raise HTTPException(status_code=404, detail="Preview not found or expired")
    meta = json.loads(preview_meta.read_text())
    voice_id = (req.name or meta.get("name") or "voice").strip().lower()
    # sanitize voice_id
    import re
    voice_id = re.sub(r"[^a-z0-9_-]+", "-", voice_id).strip("-") or f"voice-{req.preview_id}"
    # avoid overwrite by appending suffix if exists
    base = voice_id
    n = 2
    while _voice_meta_path(voice_id).exists():
        voice_id = f"{base}-{n}"; n += 1

    vdir = VOICES_DIR / voice_id
    vdir.mkdir(parents=True, exist_ok=False)
    # Move/copy preview WAV as persistent reference WAV (lossless).
    ref_path = vdir / "reference.wav"
    ref_path.write_bytes(preview_wav.read_bytes())
    saved = {
        "voice_id": voice_id,
        "name": req.name.strip(),
        "instruct": req.instruct or meta.get("instruct"),
        "ref_text": req.ref_text or meta.get("ref_text"),
        "language": req.language or meta.get("language", DEFAULT_LANGUAGE),
        "sample_rate": meta.get("sample_rate"),
        "duration_s": meta.get("duration_s"),
        "source_preview_id": req.preview_id,
        "created_at": time.time(),
        "engine": "qwen-voicedesign",
    }
    (vdir / "meta.json").write_text(json.dumps(saved, indent=2))
    # Clean up preview temp files (they were temp; reference.wav is now the persistent copy)
    try: preview_wav.unlink()
    except Exception: pass
    try: preview_meta.unlink()
    except Exception: pass
    saved["reference_wav"] = str(ref_path)
    return {"ok": True, "voice": saved}


@app.delete("/voices/{voice_id}")
def delete_voice(voice_id: str):
    vdir = VOICES_DIR / voice_id
    if not vdir.exists():
        raise HTTPException(status_code=404, detail="Voice not found")
    for p in vdir.glob("*"):
        try: p.unlink()
        except Exception: pass
    try: vdir.rmdir()
    except Exception: pass
    return {"ok": True, "deleted": voice_id}


@app.post("/synthesize")
def synthesize(req: SynthesizeRequest):
    voice = _load_voice(req.voice_id)
    ref_wav = voice.get("reference_wav")
    ref_text = voice.get("ref_text")
    if not ref_wav or not Path(ref_wav).exists():
        raise HTTPException(status_code=404, detail="Reference WAV missing for voice")
    if not ref_text:
        raise HTTPException(status_code=400, detail="Voice is missing ref_text; cannot clone")

    model = manager.ensure("base")
    t0 = time.perf_counter()
    wavs, sr = model.generate_voice_clone(
        text=req.text,
        language=req.language or voice.get("language") or DEFAULT_LANGUAGE,
        ref_audio=ref_wav,
        ref_text=ref_text,
        x_vector_only_mode=False,
        max_new_tokens=req.max_new_tokens,
    )
    gen_s = time.perf_counter() - t0
    audio = _wav_bytes(wavs[0], sr)
    return Response(
        content=audio,
        media_type="audio/wav",
        headers={
            "X-Qwen-Voice-Id": req.voice_id,
            "X-Qwen-Generation-S": f"{gen_s:.3f}",
            "X-Qwen-Sample-Rate": str(sr),
        },
    )


@app.post("/unload")
def unload():
    manager.unload()
    return {"ok": True, "gpu": _gpu_info()}


if __name__ == "__main__":
    import uvicorn
    port = int(os.environ.get("QWEN_TTS_PORT", "5051"))
    uvicorn.run(app, host=os.environ.get("QWEN_TTS_HOST", "127.0.0.1"), port=port)
