#!/usr/bin/env python3
"""
Phase 1 standalone Qwen3-TTS benchmark for PincerX Operation CWAL.
- Loads one model at a time (VoiceDesign -> unload -> Base).
- Uses local Hugging Face cache only (no downloads).
- Saves WAV samples + JSON/MD benchmark report.
Run from benchmark/ dir: HF_HUB_OFFLINE=1 ../benchmark/qwen_env/venv/bin/python run_qwen_benchmark.py
(or use the venv python directly; script sets offline env itself)
"""
from __future__ import annotations

import gc
import json
import os
import platform
import resource
import subprocess
import sys
import time
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path

# Force offline / local cache use. Must be set before HF imports.
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")

import numpy as np
import soundfile as sf
import torch

# qwen_tts registers qwen3_tts config/model with transformers on import
from qwen_tts import Qwen3TTSModel

# Audio storage policy: MP3 final output (libmp3lame 128kbps), preserve sample rate.
# Temp WAVs are created only as TTS-engine output and deleted after verified MP3 conversion.
# Exception: character voice reference WAVs are persistent cloning inputs and are NEVER deleted.
from audio_utils import convert_wav_to_mp3, DEFAULT_MP3_BITRATE
MP3_BITRATE = os.environ.get("QWEN_BENCH_MP3_BITRATE", DEFAULT_MP3_BITRATE)


ROOT = Path(__file__).resolve().parent
OUT_DIR = ROOT.parent / "benchmark_results" / "phase1"
SAMPLES_DIR = OUT_DIR / "samples"
SAMPLES_DIR.mkdir(parents=True, exist_ok=True)

BASE_MODEL_ID = "Qwen/Qwen3-TTS-12Hz-1.7B-Base"
VD_MODEL_ID = "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign"


def resolve_local_snapshot(repo_id: str) -> str:
    "Resolve a HF repo id to a local snapshot path (offline-safe)."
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


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def rss_gib() -> float:
    # ru_maxrss is KiB on Linux
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / (1024 ** 2)


def gpu_mem():
    if not torch.cuda.is_available():
        return None
    free, total = torch.cuda.mem_get_info()
    allocated = torch.cuda.memory_allocated()
    reserved = torch.cuda.memory_reserved()
    max_alloc = torch.cuda.max_memory_allocated()
    max_reserved = torch.cuda.max_memory_reserved()
    return {
        "free_gib": round(free / (1024 ** 3), 3),
        "total_gib": round(total / (1024 ** 3), 3),
        "allocated_gib": round(allocated / (1024 ** 3), 3),
        "reserved_gib": round(reserved / (1024 ** 3), 3),
        "max_allocated_gib": round(max_alloc / (1024 ** 3), 3),
        "max_reserved_gib": round(max_reserved / (1024 ** 3), 3),
    }


def nvidia_smi_used_mib() -> int | None:
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
            text=True, timeout=10,
        ).strip().splitlines()[0].strip()
        return int(out)
    except Exception:
        return None


def reset_peak():
    if torch.cuda.is_available():
        torch.cuda.reset_peak_memory_stats()
        torch.cuda.synchronize()


def measure_snapshot(label: str) -> dict:
    snap = {
        "label": label,
        "ts": now_iso(),
        "rss_gib": round(rss_gib(), 3),
        "nvidia_smi_used_mib": nvidia_smi_used_mib(),
    }
    gm = gpu_mem()
    if gm:
        snap.update({f"gpu_{k}": v for k, v in gm.items()})
    return snap


def save_wav(path: Path, wav: np.ndarray, sr: int) -> dict:
    path.parent.mkdir(parents=True, exist_ok=True)
    # ensure float32 in [-1,1]
    audio = np.asarray(wav, dtype=np.float32).flatten()
    sf.write(str(path), audio, sr)
    duration = len(audio) / float(sr) if sr else 0.0
    return {
        "path": str(path.relative_to(ROOT.parent)),
        "sample_rate": sr,
        "samples": int(len(audio)),
        "duration_s": round(duration, 4),
        "size_bytes": path.stat().st_size,
    }


def rtf(gen_s: float, audio_s: float) -> float | None:
    if not audio_s or audio_s <= 0:
        return None
    return round(gen_s / audio_s, 4)


def unload_model(label: str, *refs) -> dict:
    """GC + empty CUDA cache, and report reclaimed memory. Caller must drop refs first."""
    t0 = time.perf_counter()
    for r in refs:
        try:
            if hasattr(r, 'model'):
                r.model = None
            if hasattr(r, 'processor'):
                r.processor = None
        except Exception:
            pass
    del refs
    gc.collect()
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.synchronize()
        torch.cuda.empty_cache()
        try:
            torch.cuda.ipc_collect()
        except Exception:
            pass
        torch.cuda.synchronize()
    dt = time.perf_counter() - t0
    # reset peak so post-unload snapshot reflects current, not previous generation peak
    if torch.cuda.is_available():
        torch.cuda.reset_peak_memory_stats()
    snap = measure_snapshot(f"after_unload_{label}")
    snap["unload_s"] = round(dt, 3)
    return snap


def load_model(model_id: str, label: str) -> tuple[Qwen3TTSModel, dict]:
    print(f"\n[LOAD] {label}: {model_id}", flush=True)
    reset_peak()
    before = measure_snapshot(f"before_load_{label}")
    t0 = time.perf_counter()
    # Resolve to local snapshot path to avoid any HF network calls.
    model_path = resolve_local_snapshot(model_id)
    print(f"[LOAD] resolved local path: {model_path}", flush=True)
    # Replicate Qwen3TTSModel.from_pretrained but avoid hardcoded fix_mistral_regex=True
    # which triggers a network call (model_info) incompatible with offline mode.
    from transformers import AutoConfig, AutoModel, AutoProcessor
    from qwen_tts.core.models import Qwen3TTSConfig, Qwen3TTSForConditionalGeneration, Qwen3TTSProcessor
    AutoConfig.register("qwen3_tts", Qwen3TTSConfig)
    AutoModel.register(Qwen3TTSConfig, Qwen3TTSForConditionalGeneration)
    AutoProcessor.register(Qwen3TTSConfig, Qwen3TTSProcessor)
    hf_model = AutoModel.from_pretrained(
        model_path,
        device_map="cuda:0",
        dtype=torch.bfloat16,
        local_files_only=True,
    )
    if not isinstance(hf_model, Qwen3TTSForConditionalGeneration):
        raise TypeError(f"Unexpected model type: {type(hf_model)}")
    processor = AutoProcessor.from_pretrained(
        model_path,
        fix_mistral_regex=False,
        local_files_only=True,
    )
    model = Qwen3TTSModel(model=hf_model, processor=processor, generate_defaults=hf_model.generate_config)
    if torch.cuda.is_available():
        torch.cuda.synchronize()
    load_s = time.perf_counter() - t0
    after = measure_snapshot(f"after_load_{label}")
    result = {
        "label": label,
        "model_id": model_id,
        "load_s": round(load_s, 3),
        "before": before,
        "after": after,
    }
    print(f"[LOAD] {label} done in {load_s:.2f}s; VRAM allocated={after.get('gpu_allocated_gib')} GiB, reserved={after.get('gpu_reserved_gib')} GiB", flush=True)
    return model, result

def generate_voice_design_samples(model: Qwen3TTSModel) -> dict:
    """Create 3 reference character voices with VoiceDesign. Returns metadata."""
    characters = [
        {
            "id": "narrator_calm_male",
            "name": "Narrator (calm male)",
            "instruct": "A calm, warm middle-aged male narrator with clear diction, neutral American accent, steady pacing, and a reassuring storytelling tone.",
            "ref_text": "The old map lay spread across the table, its edges worn soft by years of hopeful hands. Tonight, at last, the journey would begin.",
            "language": "English",
        },
        {
            "id": "elara_young_female",
            "name": "Elara (young female)",
            "instruct": "A bright young adult female voice, energetic and expressive, slight smile in the tone, clear American accent, lively but natural.",
            "ref_text": "I knew it! The signal came from the eastern tower. If we hurry, we can catch them before the gate closes.",
            "language": "English",
        },
        {
            "id": "grimwald_gruff_male",
            "name": "Grimwald (gruff male)",
            "instruct": "A deep, gruff older male voice with a rough texture, low pitch, slow deliberate delivery, and a skeptical weary tone.",
            "ref_text": "Hmph. I've heard promises like that before. Show me the proof, then maybe I'll believe your story.",
            "language": "English",
        },
    ]

    results = []
    for ch in characters:
        print(f"\n[VD] Generating reference voice: {ch['id']}", flush=True)
        reset_peak()
        t0 = time.perf_counter()
        wavs, sr = model.generate_voice_design(
            text=ch["ref_text"],
            instruct=ch["instruct"],
            language=ch["language"],
            non_streaming_mode=True,
            max_new_tokens=2048,
        )
        if torch.cuda.is_available():
            torch.cuda.synchronize()
        gen_s = time.perf_counter() - t0
        peak = measure_snapshot(f"vd_peak_{ch['id']}")
        wav = wavs[0]
        # Persistent character voice reference: keep lossless WAV (never deleted).
        out_path = SAMPLES_DIR / "voicedesign_refs" / f"{ch['id']}_ref.wav"
        audio_info = save_wav(out_path, wav, sr)
        audio_info["persistent_reference_wav"] = True
        audio_info["note"] = "Lossless WAV preserved as character voice cloning reference input."
        audio_s = audio_info["duration_s"]
        entry = {
            **ch,
            "audio": audio_info,
            "generation_s": round(gen_s, 3),
            "rtf": rtf(gen_s, audio_s),
            "peak_snapshot": peak,
        }
        results.append(entry)
        print(f"[VD] {ch['id']}: {audio_s:.2f}s audio in {gen_s:.2f}s (RTF={entry['rtf']}) peak_alloc={peak.get('gpu_max_allocated_gib')} GiB", flush=True)
    return {"characters": results}


def generate_base_clone_samples(model: Qwen3TTSModel, vd_refs: dict) -> dict:
    """Clone each VoiceDesign reference with Base and generate multiple dialogue samples."""
    # Dialogue samples per character (2 each = 6 total) to evaluate consistency.
    dialogue_scripts = {
        "narrator_calm_male": [
            "Morning mist curled through the valley as the travelers found their courage again. Every step forward felt like a promise kept.",
            "He paused at the doorway, listening to the rain, and understood that some answers arrive only when we stop running.",
        ],
        "elara_young_female": [
            "Wait, look at this! The symbols match the drawing in my notebook. We were right about the hidden passage all along.",
            "Okay, okay, maybe it was a little dangerous. But admit it, that was amazing, and we actually made it through.",
        ],
        "grimwald_gruff_male": [
            "Keep your voice down and your eyes open. Trouble has a habit of finding fools who celebrate too early.",
            "I said I would come, didn't I? Doesn't mean I have to like it. Now move, before I change my mind.",
        ],
    }

    clone_results = []
    dialogue_results = []

    for ch in vd_refs["characters"]:
        char_id = ch["id"]
        ref_audio_path = ROOT.parent / ch["audio"]["path"]
        ref_text = ch["ref_text"]
        print(f"\n[BASE] Building clone prompt for {char_id} from {ref_audio_path}", flush=True)
        reset_peak()
        t0 = time.perf_counter()
        prompt_items = model.create_voice_clone_prompt(
            ref_audio=str(ref_audio_path),
            ref_text=ref_text,
            x_vector_only_mode=False,
        )
        if torch.cuda.is_available():
            torch.cuda.synchronize()
        prompt_s = time.perf_counter() - t0
        prompt_peak = measure_snapshot(f"base_prompt_peak_{char_id}")
        clone_results.append({
            "character_id": char_id,
            "ref_audio": ch["audio"]["path"],
            "ref_text": ref_text,
            "x_vector_only_mode": False,
            "prompt_build_s": round(prompt_s, 3),
            "prompt_peak_snapshot": prompt_peak,
        })
        print(f"[BASE] Prompt for {char_id} built in {prompt_s:.2f}s", flush=True)

        for i, line in enumerate(dialogue_scripts[char_id], start=1):
            print(f"[BASE] Generating {char_id} sample {i}/2", flush=True)
            reset_peak()
            t0 = time.perf_counter()
            wavs, sr = model.generate_voice_clone(
                text=line,
                language="English",
                voice_clone_prompt=prompt_items,
                non_streaming_mode=False,
                max_new_tokens=2048,
            )
            if torch.cuda.is_available():
                torch.cuda.synchronize()
            gen_s = time.perf_counter() - t0
            peak = measure_snapshot(f"base_peak_{char_id}_{i}")
            # Temp WAV required by TTS engine output -> convert to MP3, verify, delete WAV.
            tmp_wav = SAMPLES_DIR / "base_clones" / f"{char_id}_dialogue_{i}.wav"
            wav_info = save_wav(tmp_wav, wavs[0], sr)
            conv = convert_wav_to_mp3(
                tmp_wav,
                bitrate=MP3_BITRATE,
                preserve_sample_rate=True,
                delete_wav_on_success=True,
                keep_wav=False,
            )
            audio_info = conv["mp3"]
            audio_info["source_wav_deleted"] = conv["wav_deleted"]
            audio_info["source_wav_kept"] = conv["wav_kept"]
            audio_info["bitrate"] = conv.get("bitrate")
            audio_info["sample_rate_preserved"] = conv.get("sample_rate_preserved")
            audio_s = audio_info["duration_s"]
            entry = {
                "character_id": char_id,
                "sample_index": i,
                "text": line,
                "language": "English",
                "ref_audio": ch["audio"]["path"],
                "audio": audio_info,
                "temp_wav": wav_info,
                "generation_s": round(gen_s, 3),
                "rtf": rtf(gen_s, audio_s),
                "peak_snapshot": peak,
            }
            dialogue_results.append(entry)
            print(f"[BASE] {char_id}#{i}: {audio_s:.2f}s audio in {gen_s:.2f}s (RTF={entry['rtf']}) peak_alloc={peak.get('gpu_max_allocated_gib')} GiB", flush=True)

    return {
        "clone_prompts": clone_results,
        "dialogue_samples": dialogue_results,
    }

def build_report(meta: dict) -> str:
    lines = []
    lines.append("# Phase 1 Qwen3-TTS Standalone Benchmark Report")
    lines.append("")
    lines.append(f"- Generated: {meta['generated_at']}")
    lines.append(f"- Host: {meta['host']}")
    lines.append(f"- GPU: {meta['gpu_name']} ({meta['gpu_total_gib']} GiB)")
    lines.append(f"- Torch: {meta['torch_version']} (CUDA {meta['torch_cuda']})")
    lines.append(f"- Python: {meta['python_version']}")
    lines.append(f"- qwen-tts: {meta['qwen_tts_version']}")
    lines.append(f"- HF offline mode: {meta['hf_offline']}")
    lines.append("")
    lines.append("## GPU occupancy before benchmark")
    lines.append("")
    lines.append(f"- nvidia-smi used before stop/load context captured in snapshots")
    lines.append(f"- Pre-run snapshot: {json.dumps(meta['pre_run_snapshot'], ensure_ascii=False)}")
    lines.append("")
    lines.append("## Model load / unload")
    lines.append("")
    for m in meta["model_events"]:
        lines.append(f"### {m.get('label', m.get('event'))}")
        for k, v in m.items():
            if k == "label":
                continue
            if isinstance(v, dict):
                lines.append(f"- {k}: `{json.dumps(v, ensure_ascii=False)}`")
            else:
                lines.append(f"- {k}: {v}")
        lines.append("")

    lines.append("## VoiceDesign reference samples")
    lines.append("")
    lines.append("| Character | Audio (s) | Gen (s) | RTF | Peak VRAM alloc (GiB) | File |")
    lines.append("|---|---:|---:|---:|---:|---|")
    for ch in meta["voicedesign"]["characters"]:
        lines.append(
            f"| {ch['name']} | {ch['audio']['duration_s']:.2f} | {ch['generation_s']:.2f} | {ch['rtf']:.3f} | {ch['peak_snapshot'].get('gpu_max_allocated_gib')} | `{ch['audio']['path']}` |"
        )
    lines.append("")
    lines.append("Reference transcripts and instructions are recorded in the JSON report.")
    lines.append("")

    lines.append("## Base clone dialogue samples")
    lines.append("")
    lines.append("| Character | # | Audio (s) | Gen (s) | RTF | Peak VRAM alloc (GiB) | File |")
    lines.append("|---|---:|---:|---:|---:|---:|---|")
    for s in meta["base_clone"]["dialogue_samples"]:
        lines.append(
            f"| {s['character_id']} | {s['sample_index']} | {s['audio']['duration_s']:.2f} | {s['generation_s']:.2f} | {s['rtf']:.3f} | {s['peak_snapshot'].get('gpu_max_allocated_gib')} | `{s['audio']['path']}` |"
        )
    lines.append("")

    # Aggregate
    vd_rtfs = [c['rtf'] for c in meta['voicedesign']['characters'] if c.get('rtf')]
    base_rtfs = [s['rtf'] for s in meta['base_clone']['dialogue_samples'] if s.get('rtf')]
    lines.append("## Aggregate metrics")
    lines.append("")
    lines.append(f"- VoiceDesign mean RTF: {round(sum(vd_rtfs)/len(vd_rtfs), 4) if vd_rtfs else 'n/a'} (n={len(vd_rtfs)})")
    lines.append(f"- Base clone mean RTF: {round(sum(base_rtfs)/len(base_rtfs), 4) if base_rtfs else 'n/a'} (n={len(base_rtfs)})")
    vd_load = next((m for m in meta['model_events'] if m.get('label')=='voicedesign_load'), None)
    base_load = next((m for m in meta['model_events'] if m.get('label')=='base_load'), None)
    vd_unload = next((m for m in meta['model_events'] if m.get('label')=='voicedesign_unload'), None)
    base_unload = next((m for m in meta['model_events'] if m.get('label')=='base_unload'), None)
    if vd_load: lines.append(f"- VoiceDesign load time: {vd_load['load_s']} s; peak reserved after load: {vd_load['after'].get('gpu_reserved_gib')} GiB")
    if base_load: lines.append(f"- Base load time: {base_load['load_s']} s; peak reserved after load: {base_load['after'].get('gpu_reserved_gib')} GiB")
    if vd_unload: lines.append(f"- VRAM after VoiceDesign unload: allocated={vd_unload.get('gpu_allocated_gib')} GiB, reserved={vd_unload.get('gpu_reserved_gib')} GiB, nvidia-smi={vd_unload.get('nvidia_smi_used_mib')} MiB")
    if base_unload: lines.append(f"- VRAM after Base unload: allocated={base_unload.get('gpu_allocated_gib')} GiB, reserved={base_unload.get('gpu_reserved_gib')} GiB, nvidia-smi={base_unload.get('nvidia_smi_used_mib')} MiB")
    lines.append(f"- Peak process RSS: {meta['peak_rss_gib']} GiB")
    lines.append("")
    lines.append("## Observations")
    lines.append("")
    for o in meta.get("observations", []):
        lines.append(f"- {o}")
    lines.append("")
    lines.append("## Acceptance gate (Phase 1)")
    lines.append("")
    lines.append("- [ ] User listening evaluation: voice identity/distinctiveness")
    lines.append("- [ ] User listening evaluation: audio quality / artifacts")
    lines.append("- [ ] User listening evaluation: clone consistency across dialogue samples")
    lines.append("- [ ] Decision: proceed to Phase 2 provider abstraction / Qwen integration planning")
    lines.append("")
    lines.append("## Audio storage policy (applied)")
    lines.append("")
    lines.append("- Final generated audio: MP3 (`libmp3lame`, 128 kbps default, sample rate preserved).")
    lines.append("- Temp WAV created only for TTS engine output; converted to MP3, MP3 integrity/duration/decoding verified, then temp WAV deleted.")
    lines.append("- If conversion fails, source WAV is retained for recovery (no deletion).")
    lines.append("- Character voice reference WAVs are **persistent cloning inputs** and are NOT deleted.")
    lines.append("- No repeated MP3 transcodes; chapter assembly-before-final-encode is the documented pipeline rule.")
    lines.append("")
    lines.append("Zonos remains the production baseline. No production PincerX TTS integration was modified.")
    return "\n".join(lines) + "\n"


def main() -> int:
    t_start = time.perf_counter()
    print(f"[BENCH] start {now_iso()}", flush=True)
    print(f"[BENCH] torch={torch.__version__} cuda={torch.version.cuda} cuda_available={torch.cuda.is_available()}", flush=True)
    if torch.cuda.is_available():
        print(f"[BENCH] gpu={torch.cuda.get_device_name(0)} total={torch.cuda.get_device_properties(0).total_memory/1024**3:.2f}GiB", flush=True)
    pre = measure_snapshot("pre_run")
    print(f"[BENCH] pre_run snapshot: {json.dumps(pre)}", flush=True)

    meta = {
        "generated_at": now_iso(),
        "host": platform.node(),
        "platform": platform.platform(),
        "python_version": sys.version,
        "torch_version": torch.__version__,
        "torch_cuda": torch.version.cuda,
        "gpu_name": torch.cuda.get_device_name(0) if torch.cuda.is_available() else None,
        "gpu_total_gib": round(torch.cuda.get_device_properties(0).total_memory / (1024**3), 3) if torch.cuda.is_available() else None,
        "qwen_tts_version": getattr(__import__('qwen_tts'), '__version__', 'unknown'),
        "hf_offline": os.environ.get('HF_HUB_OFFLINE'),
        "base_model_id": BASE_MODEL_ID,
        "voicedesign_model_id": VD_MODEL_ID,
        "pre_run_snapshot": pre,
        "model_events": [],
        "observations": [],
    }

    # ---- VoiceDesign ----
    vd_model, vd_load = load_model(VD_MODEL_ID, "voicedesign_load")
    meta["model_events"].append(vd_load)
    meta["voicedesign"] = generate_voice_design_samples(vd_model)
    # Drop all references so VRAM can actually be reclaimed (one-model-at-a-time constraint).
    m = vd_model
    vd_model = None
    del m
    vd_unload = unload_model("voicedesign")
    vd_unload["label"] = "voicedesign_unload"
    meta["model_events"].append(vd_unload)
    print(f"[BENCH] after VoiceDesign unload: {json.dumps(vd_unload)}", flush=True)

    # ---- Base ----
    base_model, base_load = load_model(BASE_MODEL_ID, "base_load")
    meta["model_events"].append(base_load)
    meta["base_clone"] = generate_base_clone_samples(base_model, meta["voicedesign"])
    m = base_model
    base_model = None
    del m
    base_unload = unload_model("base")
    base_unload["label"] = "base_unload"
    meta["model_events"].append(base_unload)
    print(f"[BENCH] after Base unload: {json.dumps(base_unload)}", flush=True)

    meta["peak_rss_gib"] = round(rss_gib(), 3)
    meta["total_benchmark_s"] = round(time.perf_counter() - t_start, 3)
    meta["completed_at"] = now_iso()

    # Observations (factual, no invented scores)
    meta["observations"] = [
        "VoiceDesign produced 3 reference voices from natural-language instructions; references saved as lossless WAV (persistent cloning inputs) + exact transcript/instruction.",
        "Base cloned each reference using ICL mode (x_vector_only_mode=False) with ref_audio + ref_text; 2 dialogue samples per character generated.",
        "Dialogue outputs were converted to MP3 (libmp3lame, 128kbps, sample rate preserved); MP3 integrity/duration/decoding verified before deleting temp WAVs.",
        "Voice identity/quality consistency requires human listening (acceptance gate).",
        "Only one model was loaded at a time; VoiceDesign was fully unloaded before Base load.",
        "No production PincerX/Zonos code was modified.",
    ]
    meta["audio_policy"] = {
        "final_format": "mp3",
        "codec": "libmp3lame",
        "bitrate": MP3_BITRATE,
        "preserve_sample_rate": True,
        "temp_wav_deleted_after_verified_conversion": True,
        "reference_voice_wav_persistent": True,
        "no_repeated_mp3_transcode": True,
        "chapter_assembly_before_final_encode": True,
    }

    # Save report
    json_path = OUT_DIR / "benchmark_report.json"
    md_path = OUT_DIR / "benchmark_report.md"
    json_path.write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")
    md_path.write_text(build_report(meta), encoding="utf-8")
    print(f"\n[BENCH] JSON report: {json_path}", flush=True)
    print(f"[BENCH] MD report:   {md_path}", flush=True)
    print(f"[BENCH] total_s={meta['total_benchmark_s']} peak_rss_gib={meta['peak_rss_gib']}", flush=True)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as e:
        # Best-effort failure report
        err = {
            "error": str(e),
            "type": type(e).__name__,
            "ts": now_iso(),
        }
        try:
            OUT_DIR.mkdir(parents=True, exist_ok=True)
            (OUT_DIR / "benchmark_error.json").write_text(json.dumps(err, indent=2), encoding="utf-8")
        except Exception:
            pass
        print(f"[BENCH][ERROR] {type(e).__name__}: {e}", file=sys.stderr, flush=True)
        raise
