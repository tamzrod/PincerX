# Qwen TTS migration roadmap

Status: Phase 0 audit + Phase 1 standalone benchmark completed (pending user listening acceptance gate). Production integration not implemented. Approved direction: Qwen3-TTS as primary candidate; retain Zonos until acceptance.
Baseline: main 056945840bfe865269ae7bb52e647519e416b88b.
Upstream: https://github.com/QwenLM/Qwen3-TTS

## Goals and constraints
PincerX remains a local story and audiobook system. Separate speech inference from the Node.js application through a provider interface and independent local service. Target workstation: Ubuntu, RTX 3060 12 GiB. Existing BigMoeOnEdge LLM configuration must not be changed; its observed free VRAM (~0.6 GiB) is insufficient to assume simultaneous GPU inference. Prefer explicit user-controlled scheduling, isolated environments, and one TTS model resident at a time. No cloud dependency, automatic fallback to cloud, or destructive migration. Preserve existing stories, Zonos presets and audio.

## Model strategy
- Qwen3-TTS 1.7B VoiceDesign: create and audition fictional character voices; persist approved reference WAV and exact transcript.
- Qwen3-TTS 1.7B Base: clone approved reference voice across chapters; cache reusable conditioning where supported.
- Qwen3-TTS 1.7B CustomVoice: evaluate preset expressive voices separately.
- Do not assume Base accepts the same emotion instructions as VoiceDesign/CustomVoice. Expose provider capabilities and report unsupported delivery controls rather than silently claiming support.
- Pin upstream revisions, dependencies, model IDs and licenses after verification. Evaluate smaller models or CPU execution only if useful; no automatic quality downgrade.

## Architecture
Story engine -> voice director (speaker, text, emotion, delivery) -> provider registry / bounded queue -> independent Qwen service or existing Zonos adapter -> audio assembly and storage.
Persist engine-neutral voice profiles (stable character ID, description, reference audio and transcript, provenance, provider-specific metadata). Preserve segment IDs and allow individual regeneration. Keep output format explicit and normalize audio for assembly. Local service binds loopback by default; remote access requires explicit configuration and authentication. Validate input and paths, bound requests and queues, avoid logging story contents or secrets.

## Audio output and storage policy
- **Default final format:** MP3 (`libmp3lame`), default bitrate **128 kbps** (configurable). Preserve original sample rate where supported.
- **Temp WAVs:** generate temporary WAV files only when required by the TTS engine. Convert completed audio to MP3, then verify MP3 integrity, duration, and successful decoding **before** deleting the source WAV. Auto-delete temp WAV after successful verified conversion. If conversion fails, **retain the source WAV** for recovery.
- **No repeated transcodes:** do not repeatedly transcode MP3 files.
- **Assembly order:** perform chapter/segment assembly before final MP3 encoding to avoid cumulative quality loss.
- **Exception — character voice references:** preserve original lossless WAV reference audio used for character voice cloning. These are persistent model inputs, not temporary generated audio; do not delete them during audio cleanup.
- **Benchmark application:** Phase 1 standalone benchmark applies this policy (dialogue outputs -> verified MP3, temp WAV deleted; VoiceDesign reference WAVs preserved as cloning inputs). Future production integration must follow the same policy.

## Phases and gates
| Phase | Deliverables | Acceptance gate |
|---|---|---|
| 0 Audit | Inventory existing Zonos endpoints, presets, character data, transcript editor, audio pipeline, tests and deployment; map compatibility risks. | Document actual interfaces and baseline; no production changes. |
| 1 Standalone benchmark | Isolated Qwen environment, configurable model cache, VoiceDesign/Base/CustomVoice smoke tests and repeatable benchmark against Zonos. | Real audio, measured RAM/VRAM/latency/real-time factor, repeatable voice identity, documented emotion limitations; no disruption to LLM. |
| 2 Provider abstraction | Capability discovery, health, synthesis, voice management, settings selector, cancellation and errors; wrap existing Zonos first. | Existing Zonos workflows and story files remain compatible; regression tests pass. |
| 3 Qwen integration | Local service, provider adapter, voice design/preview, reference storage, cloning and segment regeneration. | Multiple characters remain distinguishable across chapters; restart persistence and failure recovery tested. |
| 4 Resource management | Explicit model load/unload, GPU headroom checks, bounded queue, progress, cancellation, idle cleanup, optional CPU mode if measured viable. | No OOM during supported schedules; conflicting GPU occupancy rejected cleanly; no automatic stopping of unrelated services. |
| 5 Audiobook acceptance | Dialogue and narration assembly, loudness/pause handling, chapter playback, quality comparison and deployment docs. | User listening approval, regression tests, reproducible measurements and rollback verified. Only then consider changing default from Zonos. |

## Benchmark protocol
Use identical original passages and reference voices where supported: narrator, at least three characters, neutral, anger, sadness, fear, excitement, whisper, names/numbers and long chapter excerpts. Compare cold/warm latency, real-time factor (generation seconds / audio seconds), peak GPU and host RAM, audio duration, failure rate, pronunciation, identity drift, emotional accuracy and seams. Record hardware, model revision, precision, batch size and LLM occupancy. Distinguish subjective listening scores from measured results; never invent metrics. Establish numerical performance thresholds after baseline measurement and before final acceptance.

## Operation CWAL v2 execution
Bootstrap from repository AGENTS.md. Audit current state and planned state, build/update map, zoom into relevant modules, compose bounded micro-tasks with evidence and acceptance criteria. Respect existing governance; do not assume CWAL files are already installed. Document any bootstrap gap before implementation. Update HANDOFF.md at every significant milestone, recording completed work, test evidence, unresolved issues, next task and rollback. Use configurable failure counter to split repeatedly failing tasks. Keep each phase separately reviewable; do not merge to main or remove Zonos without user approval.

## Immediate next task
Phase 1 acceptance gate: user listening evaluation of `benchmark_results/phase1/` samples (VoiceDesign refs + Base clones). After approval, proceed to Phase 2 provider abstraction (wrap existing Zonos first; no Qwen production integration). Do not merge to main or change default TTS without approval.
