# PincerX — Qwen TTS Migration

## Phase 0: Architecture Audit & Baseline Inventory

### 1. Current Architecture Map

#### **Core Backend (Node.js/Express)**
- **Server:** `api/server.js` manages all routing, story state, and orchestration.
- **AI Orchestration:** `lib/ai.js` handles LLM communication (Ollama/OpenAI).
- **Story Engine:** `story/story.js` manages chapter generation, localization, and reader experience.
- **Knowledge/RAG:** `story/story-rag.js` manages character, lore, and experience data.
- **TTS Integration (Zonos):**
    - **Endpoints:** `POST /tts`, `POST /tts/cached`, `GET /tts/voices`, `GET /tts/voice-presets`, `POST /tts/voice`, `DELETE /tts/voice/:id`.
    - **Logic:** `api/server.js` implements a chunking/tag-extraction pipeline (`splitIntoTTSChunksWithEmotion`) to handle speaker/emotion tags and manages a background prebake job system.
    - **Caching:** Uses SHA-256 hashes of request parameters to store `.wav` files in `data/tts-cache/`.
    - **Character Mapping:** `GET /story/:id/character-voices` maps character names to `voice_id`s stored in RAG.

#### **TTS Sidecar (Python/FastAPI/Zonos)**
- **Service:** `zonos/server.py` running a Zonos transformer model.
- **Capabilities:**
    - Multi-voice synthesis via speaker embeddings (`.pt` files).
    - Emotion presets (neutral, happy, sad, calm, energetic, angry).
    - Voice cloning via `/voices/upload`.
    - Built-in voice presets (young girl, adult male, etc.).
- **Deployment:** Dockerized sidecar.

#### **Frontend (HTML/JS)**
- **UI:** `public/index.html` provides a single-page interface.
- **Audio Player:** Uses `apiFetch` to retrieve audio chunks and plays them.
- **Voice Management:** UI for assigning voices to characters and managing presets.

---

### 2. Current vs. Planned Architecture Comparison

| Feature | Current (Zonos) | Planned (Qwen3-TTS) |
| :--- | :--- | :--- |
| **Primary Engine** | Zonos (Transformer) | Qwen3-TTS (VoiceDesign/Base/Custom) |
| **Integration** | Tight coupling in `api/server.js` | **Provider Abstraction Layer** |
| **Voice Creation** | Upload $\rightarrow$ Embedding | VoiceDesign $\rightarrow$ Reference WAV/Transcript |
| **Voice Cloning** | Speaker Embedding (.pt) | Base Model + Reference Audio |
| **Emotion Control** | Fixed 8-dim presets | Expressive evaluation via CustomVoice |
| **Resource Mgmt** | Manual Docker management | **Explicit Model Load/Unload & GPU Guard** |
| **Deployment** | Zonos Sidecar | Independent Qwen Service |

---

### 3. TTS Coupling Analysis

**High Coupling Points:**
1.  **`api/server.js` Logic:** The server contains heavy logic for splitting text into chunks, extracting `[speaker:X]` and `[emotion:X]` tags, and managing the `_prebakeJobs` Map. This logic is currently hardcoded for the Zonos request/response pattern.
2.  **Voice Mapping:** The `characterVoiceMap` is built by querying `storyRag` and passed directly to the Zonos-specific prebake function.
3.  **Caching:** The cache key generation (`ttsCacheKey`) is tightly bound to Zonos parameters (`speaking_rate`, `pitch_std`, `emotion_preset`).
4.  **Frontend:** The frontend expects specific Zonos-style voice presets and emotion labels.

**Migration Risk:**
- **Refactoring Risk:** Moving to a provider abstraction requires decoupling the "Story $\rightarrow$ Voice Director" logic from the "Voice Director $\rightarrow$ Zonos" implementation.
- **Data Integrity:** Existing `voice_id`s in character profiles and `data/tts-cache/` must remain valid or be gracefully handled.
- **VRAM Contention:** Qwen3-TTS models are large. The migration must ensure the LLM (BigMoeOnEdge) and TTS do not attempt simultaneous GPU occupancy.

---

### 4. Proposed Provider Interface (Draft)

To achieve engine-agnosticism, a `TTSProvider` interface is required:

```typescript
interface TTSProvider {
  id: string;
  capabilities: {
    supportsEmotions: boolean;
    supportsCloning: boolean;
    supportsVoiceDesign: boolean;
  };
  getVoices(): Promise<Voice[]>;
  getPresets(): Promise<VoicePreset[]>;
  synthesize(request: SynthesisRequest): Promise<AudioBuffer>;
  // For prebaking/batching
  prebake(chapter: Chapter, config: VoiceConfig): Promise<void>;
}
```

---

### 5. Phase 1: Standalone Qwen Benchmark Plan

**Objective:** Validate Qwen3-TTS performance and identity stability in isolation.

**Environment:** Ubuntu, RTX 3060 12GB (Isolated from PincerX).

**Test Cases:**
1.  **Latency:** Cold start vs. Warm start (Time to first audio byte).
2.  **Real-Time Factor (RTF):** $\frac{\text{Generation Time}}{\text{Audio Duration}}$.
3.  **Voice Identity:** Use `VoiceDesign` to create a character, then `Base` to clone it. Measure "identity drift" via subjective listening.
4.  **Emotion Accuracy:** Test `CustomVoice` against standard emotional descriptors.
5.  **VRAM Footprint:** Peak VRAM usage during synthesis.

---

### 6. Phase 1 Micro-Task Breakdown

- [ ] **Task 1.1: Qwen Environment Setup.** Install Python dependencies, PyTorch, and Qwen3-TTS in a virtual environment.
- [ ] **Task 1.2: Basic Synthesis Script.** Create a CLI tool to run `VoiceDesign`, `Base`, and `CustomVoice` models.
- [ ] **Task 1.3: Benchmark Execution.** Run the protocol defined in Section 5 and record results in `docs/QWEN-BENCHMARK.md`.
- [ ] **Task 1.4: Report & Gate.** Present benchmark results for review.

---

### 7. Updated HANDOFF.md

*(To be created/updated upon completion of this audit)*
