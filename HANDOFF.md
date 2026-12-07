# HANDOFF — PincerX Operation CWAL

## Current milestone
**Phase 1: Standalone Qwen3-TTS benchmark (inference validation) — COMPLETE, pending acceptance gate.**

Status: stopped at **Phase 1 acceptance gate for user listening evaluation** (per roadmap). No Phase 2 work started. No production PincerX TTS integration modified. Zonos remains the production baseline.

---

## What was completed (this session)

### 1) Environment / cache verification (read-only)
- **Python/torch/CUDA:** Python 3.14.4, `torch 2.15.0+cu132`, CUDA 13.2, CUDA available = True, device `NVIDIA GeForce RTX 3060` (sm_86, 11.63 GiB). (`benchmark/qwen_env/venv`)
- **qwen-tts stack:** `qwen-tts 0.1.1`, `transformers 4.57.3`, `accelerate 1.12.0`, `soundfile 0.14.0`, `librosa 1.0.1`. (`benchmark/qwen_env/venv/bin/pip list`)
- **Model cache (local, no downloads):** both models fully present and safetensors-header-verified OK:
  - `Qwen/Qwen3-TTS-12Hz-1.7B-Base` snapshot `fd4b254389122332181a7c3db7f27e918eec64e3` (3.86 GB `model.safetensors`, 480 tensors)
  - `Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign` snapshot `5ecdb67327fd37bb2e042aab12ff7391903235d3` (3.83 GB `model.safetensors`, 404 tensors)
- **Zonos baseline:** `http://localhost:8000/health` → `OK` (untouched). PincerX API healthy.

### 2) GPU occupancy check (before any TTS model load)
- `nvidia-smi` before benchmark: **11617 MiB used / 295 MiB free / 12288 MiB total** (GPU util ~1% at check time).
- Occupants: BigMoeOnEdge `bmoe-server` (PID 1369980, `io.bigmoeonedge.server.service`, ~11084 MiB) + second bmoe-server (PID 992983, ~214 MiB) + desktop.
- **No TTS model loaded while BigMoeOnEdge held the GPU.**

### 3) Explicit user approval / controlled GPU scheduling
- User explicitly approved: **"Temporarily stop BigMoeOnEdge (Recommended)"**.
- Action taken (bounded, no polling): `systemctl --user stop io.bigmoeonedge.server.service` → confirmed `505 MiB used / 11407 MiB free`. Ran benchmark. Then `systemctl --user start io.bigmoeonedge.server.service` → confirmed `active`, GPU returned to BMOE (~615 MiB during reload). 
- BigMoeOnEdge was **not reconfigured**; only temporarily stopped/started with approval. The smaller bmoe-server (PID 992983, 214 MiB) was not touched.

### 4) Standalone inference validation (one model at a time)
Script: `benchmark/run_qwen_benchmark.py` (reproducible; forces offline HF cache, resolves local snapshot path, uses `qwen_tts.Qwen3TTSModel`).
Run command (bounded): `timeout 1500 env HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 PYTORCH_ALLOC_CONF=expandable_segments:True qwen_env/venv/bin/python run_qwen_benchmark.py` (from `benchmark/`).

Evidence (corrected final run, `benchmark_results/phase1/benchmark_report.{json,md}`):
- **VoiceDesign load:** 2.61 s; allocated 3.888 GiB / reserved 4.016 GiB (post-load).
- **VoiceDesign generation (3 reference voices, English, `max_new_tokens=2048`):**
  - `narrator_calm_male` (calm middle-aged male narrator) — 8.72 s audio / 9.09 s gen / RTF 1.042
  - `elara_young_female` (bright young adult female) — 6.40 s / 5.76 s / RTF 0.900
  - `grimwald_gruff_male` (deep gruff older male) — 7.76 s / 6.92 s / RTF 0.892
- **VoiceDesign unload (verified):** allocated 0.0 GiB, reserved 0.0 GiB, nvidia-smi 653 MiB, free 10.996 GiB (0.464 s). **GPU memory reclaimed before Base load.**
- **Base load:** 1.29 s; allocated 3.91 GiB / reserved 4.039 GiB.
- **Base cloning (ICL, `x_vector_only_mode=False`, ref_audio + ref_text):** built clone prompt per reference (0.03 s each), generated 2 dialogue samples per character (6 total):
  - `narrator_calm_male` #1 7.20s/6.50s RTF 0.903, #2 6.00s/5.37s RTF 0.894
  - `elara_young_female` #1 7.28s/6.57s RTF 0.902, #2 7.60s/6.82s RTF 0.897
  - `grimwald_gruff_male` #1 6.24s/5.64s RTF 0.904, #2 6.24s/5.59s RTF 0.896
- **Base unload (verified):** allocated 0.0 GiB, reserved 0.0 GiB, nvidia-smi 657 MiB, free 10.992 GiB (0.476 s). **GPU memory reclaimed.**
- **Aggregate:** VoiceDesign mean RTF 0.9448 (n=3, first includes warmup); Base clone mean RTF 0.8995 (n=6). Peak process RSS 5.685 GiB. Peak VRAM allocated during single-model generation ~4.34 GiB (Base) / ~4.14 GiB (VoiceDesign).

### 5) Artifacts saved (existing benchmark dirs)
- `benchmark_results/phase1/benchmark_report.json` (full machine-readable metrics + exact transcripts/instructions + audio policy/manifest refs)
- `benchmark_results/phase1/benchmark_report.md` (human summary)
- `benchmark/phase1_benchmark_report.{json,md}` (copies)
- `benchmark/run_qwen_benchmark.py` (reproducible benchmark script; now applies audio storage policy)
- `benchmark/audio_utils.py` (MP3 conversion/verification helper; enforces policy)
- `benchmark_results/phase1/audio_conversion_manifest.json` (conversion/verification record for existing outputs)
- VoiceDesign reference WAVs + transcripts (**persistent lossless cloning inputs — kept as WAV**):
  - `benchmark_results/phase1/samples/voicedesign_refs/narrator_calm_male_ref.wav`
  - `benchmark_results/phase1/samples/voicedesign_refs/elara_young_female_ref.wav`
  - `benchmark_results/phase1/samples/voicedesign_refs/grimwald_gruff_male_ref.wav`
- Base clone dialogue outputs (**final MP3, 128kbps libmp3lame, sample rate preserved; temp WAVs verified then deleted**):
  - `benchmark_results/phase1/samples/base_clones/<character>_dialogue_{1,2}.mp3` (6 files)

---

## Measured benchmark (summary)

| Metric | Result |
|---|---|
| Model loading time | VoiceDesign 2.61 s; Base 1.29 s (local cache, warm FS) |
| Peak VRAM (allocated, single model) | ~4.14 GiB VoiceDesign; ~4.34–4.40 GiB Base clone |
| Peak VRAM reserved (post-load) | ~4.02–4.04 GiB |
| Peak process RSS | 5.685 GiB |
| Generation latency (per sample) | 5.37–9.09 s (see report) |
| Audio duration | 6.00–8.72 s (see report) |
| Real-time factor (gen_s/audio_s) | VD mean 0.9448 (n=3); Base mean 0.8995 (n=6) — **< 1.0 realtime** |
| GPU memory reclamation after unload | **PASS** — allocated/reserved returned to 0.0 GiB; nvidia-smi back to ~653–657 MiB after each unload |
| Voice consistency | **Requires human listening** (2 samples/character generated from same cloned prompt) |
| Audio quality | **Requires human listening** |

---

## Notes / issues / caveats
- **First run had a ref-holding bug** (wrapper object not dropped from `main()` scope) so both models ended up resident simultaneously; it was detected from unload metrics (allocated stayed ~7.8 GiB). The script was fixed (explicit ref drop + gc + empty_cache + sync) and the benchmark was re-run cleanly. The corrected run is the authoritative result; both runs restarted BigMoeOnEdge afterward.
- **Offline loading workaround:** `qwen_tts.Qwen3TTSModel.from_pretrained` hardcodes `fix_mistral_regex=True` in `AutoProcessor.from_pretrained`, which triggers a HuggingFace `model_info()` network call in transformers 4.57 even for local models; with `HF_HUB_OFFLINE=1` this fails. The benchmark script loads via local snapshot path and passes `fix_mistral_regex=False, local_files_only=True` (no model download, no network). This is a benchmark-only workaround; Phase 2/3 integration should handle this explicitly.
- **BigMoeOnEdge VRAM contention (real):** Qwen 1.7B needs ~4 GiB VRAM; BigMoeOnEdge occupied ~11.1 GiB. Concurrent GPU use is not feasible on this 12 GiB RTX 3060 without explicit scheduling. This confirms roadmap constraint.
- **Emotion control limitation (known):** VoiceDesign takes natural-language voice instructions; Base cloning reproduces the reference voice but does not take the same emotion/style instruction channel. Emotion/delivery control for cloned voices remains a Phase 1/2 design question (per roadmap).
- **No automated listening score.** Voice identity/consistency/quality are subjective; samples are saved for human evaluation.

## Audio output/storage policy (applied to benchmark + documented for roadmap)
- **Applied to existing benchmark outputs:** 6 dialogue WAVs converted to MP3 (`libmp3lame`, 128 kbps, sample rate 24000 preserved). Each MP3 was verified (ffprobe duration/metadata + full decode `ffmpeg -v error -f null`) before deleting its source WAV. Manifest: `benchmark_results/phase1/audio_conversion_manifest.json`.
- **Reference WAVs preserved (exception):** the 3 VoiceDesign reference WAVs remain as lossless WAV because they are persistent character-voice cloning inputs (used as Base `ref_audio`).
- **Benchmark script updated:** `benchmark/run_qwen_benchmark.py` now writes temp WAV only for TTS output, converts final dialogue audio to MP3, verifies, then deletes temp WAV; it keeps reference WAVs. Configurable via `QWEN_BENCH_MP3_BITRATE` (default `128k`).
- **Roadmap updated:** `docs/QWEN-TTS-ROADMAP.md` now documents the full policy (MP3 default, ffmpeg/libmp3lame 128kbps configurable, preserve sample rate, temp-WAV-only, verify-before-delete, retain WAV on failure, no repeated MP3 transcode, chapter assembly before final MP3 encoding, reference-WAV exception).

---

## Acceptance gate (Phase 1) — USER ACTION REQUIRED
Stop here for listening evaluation. Please review:
- [ ] Voice identity/distinctiveness (lossless reference WAVs): `benchmark_results/phase1/samples/voicedesign_refs/*.wav`
- [ ] Clone consistency across dialogue samples (final MP3 outputs): `benchmark_results/phase1/samples/base_clones/*.mp3`
- [ ] Audio quality / artifacts / pronunciation (note: dialogue finals are MP3 128kbps for storage policy validation)
- [ ] Decision: proceed to Phase 2 (provider abstraction, wrapping Zonos first) / adjust model or approach

**Do not merge to main or change production TTS default without approval. Zonos remains baseline.**

---

## Next task (after acceptance)
Phase 2 per `docs/QWEN-TTS-ROADMAP.md`: define provider abstraction (capability discovery/health/synthesis/voice management/settings/cancellation/errors), wrap existing Zonos first, keep Zonos workflows/story files compatible, add regression tests. Do not start Phase 3 Qwen integration until Phase 2 gate passes.

## Rollback
- No production code/config changed. Rollback = nothing to revert.
- Benchmark artifacts are additive under `benchmark/` and `benchmark_results/phase1/`.
- BigMoeOnEdge was restarted to its prior systemd-managed state (`io.bigmoeonedge.server.service` active).

## Milestone: Local deployment + Qwen TTS integration (2026-12-07)

### What was done
- Added OpenAI-compatible local provider preset in UI (`OpenAI-Compatible (Local, e.g. BigMoeOnEdge)`, default `http://127.0.0.1:8765/v1`) and confirmed PincerX `lib/ai.js` model listing works against BMOE (`Qwen4-35B-A3B-UD-IQ3_S-00001-of-00002.gguf`).
- Added TTS engine config (`data/tts-config.json`, default engine `qwen`, localhost sidecar URL) and server endpoints: `GET/POST /tts/config`, Qwen proxy (`/tts/qwen/health|voices|voices/design|voices/save|voices/:id|voices/preview/:id.wav|unload`), and engine-aware `/tts` + `/tts/cached`.
- Qwen path enforces sequential model mode in sidecar (one model at a time, explicit unload) and refuses load when free VRAM is below threshold (no automatic process termination). Final Qwen audio is converted to MP3 (libmp3lame, default 128kbps), verified by ffprobe, cached as `.mp3`; temp WAVs are transient and cleaned on success (preserved on failure).
- Added chapter audio assembly download endpoint: `GET /story/:id/chapter/:num/tts-download` (assembles cached chunks; MP3 for Qwen, WAV concat via ffmpeg for Zonos path).
- Added minimal UI TTS Engine selector + Qwen VoiceDesign controls (design/preview/save/select/delete/unload) in the Voice Settings modal; Zonos controls preserved.
- Bound PincerX to localhost by default (`HOST` env, default `127.0.0.1`) with configurable port.
- Added deployment control script `scripts/ctl.sh` (start/stop/restart/status/logs) for PincerX (3100) + Qwen sidecar (5051).

### E2E smoke test evidence (actual)
- BMOE: `http://127.0.0.1:8765/health` => `{"status":"ok"}`; models => `Qwen4-35B-A3B-UD-IQ3_S-00001-of-00002.gguf`.
- PincerX running on `http://127.0.0.1:3100` with config pointing to BMOE. Created story `1796605023726-the-lantern-keeper` via BMOE; generated chapter 1 (7677 chars, status complete).
- GPU sequential mode (RTX 3060 12GB): BMOE was using ~11712 MiB before TTS test. Stopped BMOE (controlled sequential mode; no BMOE unload API) -> free VRAM ~11298 MiB. Qwen VoiceDesign preview generated (3.76s audio, 4.72s gen). Voice saved (`qwen/voices/mira/reference.wav` preserved). Qwen Base clone via PincerX `/tts` produced MP3: 6.32s, 128kbps, 24kHz mono, `X-TTS-Engine: qwen`, `X-TTS-Cache: miss` then `hit` (identical md5). Temp `/tmp/pincerx-tts-*` cleaned; cached MP3 stored in `data/tts-cache/`.
- VRAM reclamation verified: after `/tts/qwen/unload` GPU returned to ~666 MiB used / 11247 MiB free. BMOE restarted and healthy (`{"status":"ok"}`).
- Zonos: code/UI path preserved (engine selector still includes Zonos). Zonos sidecar not running; port 8000 is occupied by Portainer on this workstation, so Zonos was NOT started/verified end-to-end here (port conflict). PincerX reports Zonos reachability based on `/health` response.

### Known limitations / manual notes
- BMOE and Qwen 1.7B cannot coexist on RTX 3060 12GB; sequential mode required (stop BMOE before Qwen load, unload Qwen, restart BMOE). BMOE has no model unload API.
- Zonos default port 8000 is occupied by Portainer on this machine; to use Zonos, run it on a free port and set `ZONOS_URL`.
- Chapter audio "download" is available via `GET /story/:id/chapter/:num/tts-download` after prebake/generation; UI playback uses existing chunk playback.
- Qwen emotion control is prompt/instruction-driven (VoiceDesign instruct / text), not Zonos-style preset sliders; UI labels this.

## Milestone: Qwen TTS VRAM contention fix + sequential GPU mode (2026-12-07)

### Root cause
- Qwen TTS voice generation failed because BigMoeOnEdge occupied ~11.6 GiB on the 12 GiB RTX 3060, leaving ~0.27 GiB free. Qwen sidecar correctly refused model load (needs >=4.5 GiB). No BMOE model-unload HTTP API exists (`/health`, `/v1/models` only); lifecycle control available is systemd user service stop/start.

### Fix
- Cleaned nested error detail in PincerX TTS error responses (clear VRAM/conflict message reaches UI).
- Added GPU orchestration endpoints: `GET /gpu/status`, `POST /gpu/prepare-tts {confirm:true}` (stops BMOE, waits for VRAM), `POST /gpu/restore-llm {confirm:true}` (unloads Qwen, restarts BMOE, waits for health). Simple in-process lock + TTS pause flag to prevent concurrent generation during restore.
- Added UI controls in Voice Settings (Qwen panel): "Prepare GPU (stop BMOE)" / "Restore BMOE" with status messages; status bar shows GPU free/BMOE state.

### Verified E2E evidence
- Failure while BMOE active: `/tts` returned clear error `Insufficient free VRAM to load base model (0.32 GiB free, need >= 4.50 GiB)...`.
- Prepare: stopped BMOE, GPU free 11.03 GiB.
- Design & Preview: ok (preview 3.84s). Save Voice: ok (`e2e-voice`).
- Existing saved voice `mira` Test/synthesis: MP3 returned (`audio/mpeg`, `X-TTS-Engine: qwen`, miss), 61484 bytes, ffprobe 128kbps/24kHz/3.76s.
- Restore: Qwen unloaded, BMOE restarted, healthy=true. BMOE after: `{"status":"ok"}`, model `Qwen4-35B-A3B-UD-IQ3_S-00001-of-00002.gguf`.
- Zonos remains available as selectable engine (code/UI preserved); live Zonos sidecar still blocked by port 8000 conflict on this host.

### Caveat
- Sequential mode stops BMOE service (disruptive but explicit/confirmed). A running chapter prebake can contend for GPU; restore now pauses TTS generation and unloads Qwen, but avoid starting long prebake right before restore.

## Milestone: Operation CWAL v2 installed and verified (2026-12-07)

### Installation source
- Official repository: `https://github.com/tamzrod/operation_cwal.git`
- Upstream commit: `fec30965294a969cceb301ba2b75a7cddade196d` (branch `main`, MIT).
- Prior state: no CWAL installation existed in PincerX (no `versions/`, `workflow/`, or `ICC/`); this was a clean V2 install, not a migration.

### What was installed
- Root bootstrap in `AGENTS.md`: upstream Operation CWAL version selector (V2 default, V1 explicit) followed by the existing PincerX notes, which remain binding.
- Both official bundles copied unmodified: `versions/v1/**` (V1 compatibility) and `versions/v2/**` (default methodology); `versions/LICENSE` preserves upstream attribution.
- V2 runtime initialized from official templates: `workflow/v2/state.md`, `workflow/v2/handoff.md`, `workflow/v2/tasks/`, `workflow/v2/archive/`.
- Target ICC entry point: `ICC/INDEX.md` with `STATUS: NO VERIFIED BASELINE` (no map bootstrap was performed; that requires separate authorization).
- Installation package `CWAL-V2-INSTALL-2026-12-07` recorded at checkpoint 1 with status `WORK_PACKAGE_READY`; task `install-v2` archived after attempt `install-v2-a1` passed.

### Verified mechanisms
- **Default version:** V2 routes from `AGENTS.md` → `versions/v2/ROUTER.md`.
- **V1 compatibility:** `versions/v1/**` is byte-identical to upstream; V1 is selected only with `use CWAL v1`; no V1 runtime state was created.
- **Configurable failure counter:** per-task threshold recorded as `3` (upstream default) in `workflow/v2/state.md`; owner-configurable by ordinary prompt (e.g. `set CWAL failure threshold to 2`), with persistent counters and no retroactive reset.
- **Task decomposition / micro-task execution:** `versions/v2/PLAN.md` (progressive intent-to-task planning + failure-triggered decomposition, max depth 3) and `versions/v2/EXECUTE.md` (bounded attempts, attempt IDs, retry-or-split accounting) plus `templates/microtask.md`.
- **Persistent project mapping / knowledge navigation:** `versions/v2/MAP.md` (BLACK SHEEP WALL navigation/maintenance) + `ICC/FORMAT.md` and target `ICC/INDEX.md`; map is a cache, Git remains authoritative.
- **Active work tracking:** single authoritative `workflow/v2/state.md` with statuses IDLE/PLANNING/AWAITING_AUTHORITY/REPLANNING/TASK_IN_PROGRESS/BLOCKED/WORK_PACKAGE_READY; CURRENT/queued objectives and task/archive records.
- **Handoff requirements:** `workflow/v2/STATE.md` requires handoff updates at every significant milestone, before meaningful units and before context exhaustion; this project's `HANDOFF.md` is also updated per existing PincerX governance.

### Verification evidence
- `diff -r` confirmed both installed bundles match upstream `versions/v1` and `versions/v2` exactly.
- Bootstrap chain, templates, failure-threshold field, state/handoff files, task archive and ICC entry point all present and consistent.
- No PincerX product source, TTS implementation, GPU configuration or running service was modified. The pre-existing untracked `benchmark/**` artifacts were intentionally excluded.
- Product test suite was not run; this installation is documentation/configuration only.

### Current state / next action
- CWAL V2 is the default execution methodology; V1 remains available for explicit selection.
- Owner acceptance of package `CWAL-V2-INSTALL-2026-12-07` is the next gate. A verified ICC map remains optional and separately authorized.
- Local installation commit is on `feature/qwen-tts`; no push was performed.
