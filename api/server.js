'use strict';

const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const rag = require('../lib/rag');
const feedback = require('../lib/feedback');
const ai = require('../lib/ai');
const { ingest } = require('../ingest');
const story = require('../story/story');
const storyRag = require('../story/story-rag');
const coherence = require('../story/story-coherence');
const experience = require('../story/story-experience');
const localization = require('../story/story-localization');

const app = express();
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';

const PDF_DIR = path.join(__dirname, '..', 'pdfs');
const CONFIG_PATH = path.join(__dirname, '..', 'data', 'ai-config.json');
const STORIES_DIR = path.join(__dirname, '..', 'data', 'stories');
const TTS_CACHE_DIR = path.join(__dirname, '..', 'data', 'tts-cache');
const TTS_CONFIG_PATH = path.join(__dirname, '..', 'data', 'tts-config.json');

// Regex to validate that a TTS cache key is a SHA-256 hex digest (64 lowercase hex chars).
const SHA256_RE = /^[0-9a-f]{64}$/;

const VALID_TTS_ENGINES = ['zonos', 'qwen'];
const DEFAULT_TTS_CONFIG = {
  engine: 'zonos',
  qwenUrl: process.env.QWEN_TTS_URL || 'http://127.0.0.1:5051',
  mp3BitrateKbps: 128,
};

function readTtsConfig() {
  try {
    if (fs.existsSync(TTS_CONFIG_PATH)) {
      const stored = JSON.parse(fs.readFileSync(TTS_CONFIG_PATH, 'utf8'));
      return {
        engine: VALID_TTS_ENGINES.includes(stored.engine) ? stored.engine : DEFAULT_TTS_CONFIG.engine,
        qwenUrl: (typeof stored.qwenUrl === 'string' && stored.qwenUrl.trim()) ? stored.qwenUrl.trim().replace(/\/+$/, '') : DEFAULT_TTS_CONFIG.qwenUrl,
        mp3BitrateKbps: Number.isFinite(Number(stored.mp3BitrateKbps)) ? Math.max(64, Math.min(320, Math.round(Number(stored.mp3BitrateKbps)))) : DEFAULT_TTS_CONFIG.mp3BitrateKbps,
      };
    }
  } catch { /* ignore */ }
  return { ...DEFAULT_TTS_CONFIG };
}

function writeTtsConfig(next) {
  fs.mkdirSync(path.dirname(TTS_CONFIG_PATH), { recursive: true });
  fs.writeFileSync(TTS_CONFIG_PATH, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function getQwenUrl() {
  return readTtsConfig().qwenUrl || DEFAULT_TTS_CONFIG.qwenUrl;
}

function ttsCacheExt(engine) {
  return engine === 'qwen' ? '.mp3' : '.wav';
}

function ttsContentType(engine) {
  return engine === 'qwen' ? 'audio/mpeg' : 'audio/wav';
}

/**
 * Convert a WAV buffer to MP3 using ffmpeg (libmp3lame).
 * Temp files are used only transiently and cleaned up. On failure the temp
 * WAV is preserved for inspection.
 */
async function convertWavBufferToMp3(wavBuf, bitrateKbps = 128) {
  const { execFile } = require('child_process');
  const os = require('os');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pincerx-tts-'));
  const wavPath = path.join(tmpDir, 'input.wav');
  const mp3Path = path.join(tmpDir, 'output.mp3');
  try {
    fs.writeFileSync(wavPath, wavBuf);
    await new Promise((resolve, reject) => {
      execFile('ffmpeg', [
        '-y', '-v', 'error',
        '-i', wavPath,
        '-vn',
        '-codec:a', 'libmp3lame',
        '-b:a', `${bitrateKbps}k`,
        mp3Path,
      ], { timeout: 120000 }, (err, _stdout, stderr) => {
        if (err) return reject(new Error(`ffmpeg failed: ${stderr || err.message}`));
        resolve();
      });
    });
    if (!fs.existsSync(mp3Path) || fs.statSync(mp3Path).size === 0) {
      throw new Error('ffmpeg produced no MP3 output');
    }
    // Verify MP3 is decodable
    await new Promise((resolve, reject) => {
      execFile('ffprobe', ['-v', 'error', '-show_format', '-of', 'json', mp3Path], { timeout: 30000 }, (err, _stdout, stderr) => {
        if (err) return reject(new Error(`MP3 verification failed: ${stderr || err.message}`));
        resolve();
      });
    });
    const mp3 = fs.readFileSync(mp3Path);
    // Cleanup temp files only after verified MP3 read
    try { fs.unlinkSync(wavPath); } catch {}
    try { fs.unlinkSync(mp3Path); } catch {}
    try { fs.rmdirSync(tmpDir); } catch {}
    return mp3;
  } catch (e) {
    // Preserve temp WAV on failure for diagnosis; clean mp3 if partial
    try { if (fs.existsSync(mp3Path)) fs.unlinkSync(mp3Path); } catch {}
    e.preservedWav = wavPath;
    throw e;
  }
}

// Story ID validation regex — must stay in sync with the route-level guard.
const STORY_ID_RE = /^[a-z0-9-]+$/;

// Ensure required directories exist at startup
fs.mkdirSync(PDF_DIR, { recursive: true });
fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
fs.mkdirSync(STORIES_DIR, { recursive: true });
fs.mkdirSync(TTS_CACHE_DIR, { recursive: true });

// Multer storage: save to /pdfs with original filename
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, PDF_DIR),
  filename: (_req, file, cb) => cb(null, file.originalname),
});

const upload = multer({
  storage,
  fileFilter: (_req, file, cb) => {
    if (path.extname(file.originalname).toLowerCase() !== '.pdf') {
      return cb(new Error('Only PDF files are allowed.'));
    }
    cb(null, true);
  },
});

app.use(express.json());
app.use((req, res, next) => {
  if (req.path === '/' || req.path.endsWith('.html')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
  }
  next();
});
app.use(express.static(path.join(__dirname, '..', 'public')));

/**
 * Validate that a request field is a non-empty string.
 *
 * @param {*} value - The value to validate.
 * @param {string} fieldName - Field name used in the error message.
 * @returns {string|null} Error message string, or null if valid.
 */
function validateStringField(value, fieldName) {
  if (typeof value !== 'string' || value.trim() === '') {
    return `Request body must include a non-empty "${fieldName}" string.`;
  }
  return null;
}

/**
 * GET /config
 * Returns the current AI configuration (baseUrl, model, provider, and whether an API key is stored).
 */
app.get('/config', (_req, res) => {
  let stored = {};
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      stored = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    }
  } catch (e) {
    return res.status(500).json({ error: `Could not read config: ${e.message}` });
  }
  return res.json({
    baseUrl: stored.baseUrl || process.env.AI_BASE_URL || 'http://host.docker.internal:11434',
    model: stored.model || process.env.AI_MODEL || 'llama3',
    provider: stored.provider || process.env.AI_PROVIDER || 'ollama',
    hasApiKey: Boolean(stored.apiKey || process.env.AI_API_KEY),
  });
});

/**
 * POST /config
 * Body: { "baseUrl": "http://192.168.1.10:11434", "model": "llama3.2", "apiKey": "sk-...", "provider": "ollama" }
 * Saves AI configuration to data/ai-config.json.
 * Omit apiKey to keep the existing stored key; send an empty string to clear it.
 * provider must be "ollama" or "openai".
 */
app.post('/config', (req, res) => {
  const { baseUrl, model, apiKey, provider } = req.body;

  const urlErr = validateStringField(baseUrl, 'baseUrl');
  if (urlErr) return res.status(400).json({ error: urlErr });

  try {
    // eslint-disable-next-line no-new
    new URL(baseUrl);
  } catch {
    return res.status(400).json({ error: 'baseUrl must be a valid URL (e.g. http://192.168.1.10:11434).' });
  }

  const VALID_PROVIDERS = ['ollama', 'openai', 'groq', 'openrouter'];
  if (provider !== undefined && !VALID_PROVIDERS.includes(provider)) {
    return res.status(400).json({ error: `provider must be one of: ${VALID_PROVIDERS.join(', ')}.` });
  }

  let config = {};
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    }
  } catch { /* start fresh if file is corrupt */ }

  config.baseUrl = baseUrl.trim();

  if (typeof model === 'string' && model.trim()) {
    config.model = model.trim();
  }

  if (typeof provider === 'string') {
    config.provider = provider;
  }

  // Only update apiKey if the caller included it in the request body
  if ('apiKey' in req.body) {
    config.apiKey = typeof apiKey === 'string' ? apiKey : '';
  }

  try {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
    return res.json({ message: 'Configuration saved.' });
  } catch (e) {
    return res.status(500).json({ error: `Could not save config: ${e.message}` });
  }
});

/**
 * GET /models?baseUrl=http://192.168.1.10:11434&provider=ollama
 * Proxies a request to the AI backend to list available models.
 * For "ollama" provider: calls /api/tags (Ollama format).
 * For "openai" provider: calls /models (OpenAI-compatible format).
 */
app.get('/models', async (req, res) => {
  let { baseUrl, provider } = req.query;

  let stored = {};
  if (!baseUrl || !provider) {
    try {
      stored = fs.existsSync(CONFIG_PATH)
        ? JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
        : {};
    } catch { /* use defaults */ }
  }

  if (!baseUrl) {
    baseUrl = stored.baseUrl || process.env.AI_BASE_URL || 'http://host.docker.internal:11434';
  }
  if (!provider) {
    provider = stored.provider || process.env.AI_PROVIDER || 'ollama';
  }

  const isOpenAI = provider === 'openai' || provider === 'groq' || provider === 'openrouter';

  let modelsUrl;
  try {
    // Ensure base ends with "/" so the relative path appends correctly
    // (important for providers like Groq with a path prefix: /openai/v1/).
    const base = baseUrl.endsWith('/') ? baseUrl : baseUrl + '/';
    modelsUrl = new URL(isOpenAI ? 'models' : 'api/tags', base).toString();
  } catch {
    return res.status(400).json({ error: 'Invalid baseUrl.' });
  }

  try {
    const headers = {};
    const apiKey = stored.apiKey || process.env.AI_API_KEY || '';
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

    const response = await fetch(modelsUrl, {
      signal: AbortSignal.timeout(8000),
      headers,
    });
    if (!response.ok) {
      return res.status(502).json({ error: `Backend returned HTTP ${response.status}` });
    }
    const data = await response.json();

    let models;
    if (isOpenAI) {
      models = Array.isArray(data.data)
        ? data.data.map((m) => (typeof m === 'string' ? m : m.id)).filter(Boolean)
        : [];
    } else {
      models = Array.isArray(data.models)
        ? data.models.map((m) => (typeof m === 'string' ? m : m.name)).filter(Boolean)
        : [];
    }
    return res.json({ models });
  } catch (e) {
    return res.status(502).json({ error: `Could not reach AI backend: ${e.message}` });
  }
});

/**
 * GET /pdfs
 * Returns a list of PDF filenames currently stored in /pdfs.
 */
app.get('/pdfs', async (_req, res) => {
  try {
    const entries = await fs.promises.readdir(PDF_DIR);
    const files = entries.filter((f) => f.toLowerCase().endsWith('.pdf'));
    return res.json({ files });
  } catch (e) {
    return res.status(500).json({ error: `Could not list PDFs: ${e.message}` });
  }
});

/**
 * POST /ask
 * Body: { "query": "your question here" }
 * Retrieves relevant context from the knowledge base and queries the AI.
 */
app.post('/ask', async (req, res) => {
  const { query } = req.body;
  const err = validateStringField(query, 'query');
  if (err) return res.status(400).json({ error: err });

  try {
    const result = await rag.ask(query.trim());
    return res.json(result);
  } catch (e) {
    return res.status(502).json({ error: `RAG error: ${e.message}` });
  }
});

/**
 * POST /analyze
 * Body: { "text": "text to analyze" }
 * Analyzes the text and returns structured feedback JSON.
 */
app.post('/analyze', async (req, res) => {
  const { text } = req.body;
  const err = validateStringField(text, 'text');
  if (err) return res.status(400).json({ error: err });

  try {
    const result = await feedback.analyze(text.trim());
    return res.json(result);
  } catch (e) {
    return res.status(502).json({ error: `Analysis error: ${e.message}` });
  }
});

/**
 * POST /upload
 * Accepts a PDF file (multipart/form-data, field name "file"),
 * saves it to /pdfs, and rebuilds the knowledge base.
 */
app.post('/upload', (req, res) => {
  upload.single('file')(req, res, async (err) => {
    if (err) {
      return res.status(400).json({ error: err.message });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'A PDF file must be provided in the "file" field.' });
    }

    try {
      await ingest();
      return res.json({ message: `Uploaded ${req.file.originalname} and rebuilt knowledge base.` });
    } catch (e) {
      if (e.code === 'INGESTION_IN_PROGRESS') {
        return res.status(409).json({ error: e.message });
      }
      return res.status(500).json({ error: `Ingestion failed: ${e.message}` });
    }
  });
});

/**
 * DELETE /pdf
 * Body: { "filename": "example.pdf" }
 * Deletes the specified PDF from /pdfs and rebuilds the knowledge base.
 */
app.delete('/pdf', async (req, res) => {
  const { filename } = req.body;
  const err = validateStringField(filename, 'filename');
  if (err) return res.status(400).json({ error: err });

  // Prevent path traversal: only allow plain filenames with no directory separators
  if (path.basename(filename) !== filename || !filename.toLowerCase().endsWith('.pdf')) {
    return res.status(400).json({ error: 'Invalid filename. Must be a plain .pdf filename.' });
  }

  const filePath = path.join(PDF_DIR, filename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: `File not found: ${filename}` });
  }

  try {
    fs.unlinkSync(filePath);
    await ingest();
    return res.json({ message: `Deleted ${filename} and rebuilt knowledge base.` });
  } catch (e) {
    if (e.code === 'INGESTION_IN_PROGRESS') {
      return res.status(409).json({ error: e.message });
    }
    return res.status(500).json({ error: `Operation failed: ${e.message}` });
  }
});

/**
 * Build an informative error message for a failed fetch to the Zonos sidecar.
 *
 * Node's native fetch surfaces the real network reason in e.cause rather than
 * e.message (which is just "fetch failed"), so we prefer that when available.
 * Common cases are given actionable guidance:
 *   - ECONNREFUSED → Zonos container is not running.
 *   - TimeoutError  → model is still loading; try again shortly.
 *
 * @param {Error} e - The caught error from a failed fetch call.
 * @returns {string} A human-readable error string.
 */
function ttsFetchError(e) {
  if (e.name === 'TimeoutError' || e.name === 'AbortError') {
    return 'TTS service unreachable: request timed out — the Zonos model may still be loading. Wait a moment and try again.';
  }
  const detail = e.cause?.message || e.message;
  const base = `TTS service unreachable: ${detail}`;
  if (detail.includes('ECONNREFUSED')) {
    return `${base}. Is the Zonos container running? See zonos/README.md for setup instructions.`;
  }
  return base;
}

/**
 * POST /tts
 * Body: { "text": "chapter text to synthesize", "voice_id": "myVoice",
 *         "speaking_rate": 15.0, "pitch_std": 45.0, "emotion_preset": "neutral" }
 * Proxies the request to the Zonos TTS sidecar and streams back a WAV file.
 * Returns a 502 with a JSON error body if the sidecar is unreachable.
 *
 * Generated audio is cached to disk (data/tts-cache/) keyed by a SHA-256 hash
 * of the normalised request parameters.  Subsequent requests with identical
 * parameters are served from the cache instantly without calling Zonos.
 */
const TTS_MAX_CHARS = 50_000;  // ~8 000 words – more than enough for one chapter
const TTS_TIMEOUT_MS = 180_000; // 3 min: Zonos on GPU generates ~real-time
const PREBAKE_JOB_RETENTION_MS = 10 * 60 * 1000; // 10 min – then evict from memory
const ZONOS_STARTUP_POLL_MS    =   3_000; // poll interval while waiting for Zonos
const ZONOS_STARTUP_TIMEOUT_MS = 180_000; // give up waiting after 3 min

// Chunk size used by both the frontend player and the server-side prebake —
// must stay in sync so that cache keys computed on both sides match.
const TTS_CHUNK_MAX_CHARS = 300;

// Default Zonos voice parameters used when the caller omits them.
// These must match the defaults in the frontend's voicePrefs object.
const TTS_DEFAULT_SPEAKING_RATE = 15.0;
const TTS_DEFAULT_PITCH_STD = 45.0;

/**
 * Build a deterministic cache key from the normalised TTS request parameters.
 * Includes engine so zonos/qwen caches never collide.
 */
function ttsCacheKey(text, voiceId, speakingRate, pitchStd, emotionPreset, engine = 'zonos') {
  const normalized = JSON.stringify({
    engine: engine || 'zonos',
    text,
    voice_id: voiceId || '',
    speaking_rate: typeof speakingRate === 'number' ? speakingRate : TTS_DEFAULT_SPEAKING_RATE,
    pitch_std: typeof pitchStd === 'number' ? pitchStd : TTS_DEFAULT_PITCH_STD,
    emotion_preset: emotionPreset || 'neutral',
  });
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

/**
 * Regex matching an emotion tag at the start of a chunk (possibly preceded by
 * whitespace), used for tag extraction.  Handles both the canonical square-bracket
 * form ([emotion:preset]) and the quoted form ("emotion:preset") that some LLMs
 * emit.  The anchored ^ means this only matches a leading tag; the global
 * replacement in stripTTSTags() uses the unanchored form.  Unknown presets
 * extracted here are passed through to Zonos, which falls back to "neutral".
 */
const EMOTION_TAG_RE = /^(?:\[emotion:([a-z]+)\]|"emotion:([a-z]+)")\s*/;

/**
 * Regex matching a speaker tag at the start of a chunk, used to identify
 * whether the paragraph is narrator prose or character dialogue.
 * Accepts any alphanumeric identifier so that named character tags such as
 * [speaker:Elena] are recognised alongside the legacy [speaker:male] /
 * [speaker:female] format.
 */
const SPEAKER_TAG_RE = /^\[speaker:([A-Za-z0-9_-]+)\]\s*/;

/**
 * Generic speaker identifiers that fall back to the caller's voice and neutral
 * emotion rather than using a character-specific voice from the profile store.
 * Named character speakers (anything NOT in this list) are resolved via the
 * characterVoiceMap in startPrebakeJob.
 */
const GENERIC_SPEAKERS = new Set(['narrator', 'male', 'female']);

/**
 * Strip all speaker and emotion tags from *text*, returning clean prose suitable
 * for display or for sending directly to Zonos.  Handles the canonical
 * [speaker:X] and [emotion:X] square-bracket formats as well as the "emotion:X"
 * quoted format that some models produce when they misread the example in the prompt.
 *
 * @param {string} text
 * @returns {string}
 */
function stripTTSTags(text) {
  return text
    .replace(/\[speaker:(narrator|male|female)\]\s*/g, '')
    .replace(/\[emotion:[a-z]+\]\s*/g, '')
    .replace(/"emotion:[a-z]+"\s*/g, '');
}

/**
 * Split *text* into sentence-sized chunks of at most *TTS_CHUNK_MAX_CHARS*
 * characters.  Mirrors the frontend splitIntoChunks() function exactly so that
 * both sides produce the same chunk list (and therefore the same cache keys).
 * NOTE: if the split regex below is changed, update the frontend copy too.
 *
 * @param {string} text
 * @returns {string[]}
 */
function splitIntoTTSChunks(text) {
  // Split on blank lines (paragraph boundaries) and sentence-ending punctuation
  // followed by whitespace and an uppercase letter or opening quote.
  // Unicode: \u201C = left double quotation mark, \u2018 = left single quote.
  const sentences = text
    .split(/\n\n+|(?<=[.!?…])\s+(?=[A-Z"'\u201C\u2018])/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!sentences.length) return [text];

  const chunks = [];
  let current = '';
  for (const sentence of sentences) {
    if (sentence.length > TTS_CHUNK_MAX_CHARS) {
      if (current) { chunks.push(current); current = ''; }
      let remaining = sentence;
      while (remaining.length > TTS_CHUNK_MAX_CHARS) {
        const cut = remaining.lastIndexOf(' ', TTS_CHUNK_MAX_CHARS);
        const hasWordBoundary = cut > 0;
        chunks.push(hasWordBoundary ? remaining.slice(0, cut) : remaining.slice(0, TTS_CHUNK_MAX_CHARS));
        remaining = remaining.slice(hasWordBoundary ? cut + 1 : TTS_CHUNK_MAX_CHARS);
      }
      current = remaining;
    } else if (current && current.length + 1 + sentence.length > TTS_CHUNK_MAX_CHARS) {
      chunks.push(current);
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  if (current) chunks.push(current);
  return chunks.length ? chunks : [text];
}

/**
 * Same as splitIntoTTSChunks() but returns objects with the emotion preset
 * and speaker type extracted from each chunk's leading tags.  Both tags are
 * stripped from the returned text so Zonos only receives clean prose.
 *
 * The emotion and speaker "cascade": once a tag is seen, subsequent chunks
 * inherit it until a new tag appears.  This ensures sentences that continue a
 * paragraph (after a mid-paragraph split) get the right settings.
 *
 * Speaker rules enforced here:
 *   - narrator chunks always use emotion "neutral" regardless of the emotion tag,
 *     keeping the narration voice stable and preventing sudden volume changes.
 *   - male/female character chunks use the emotion from their [emotion:X] tag.
 *
 * After tag extraction, each character-voiced chunk is further split at
 * dialogue/attribution boundaries (see splitDialogueFromAttribution) so that
 * quoted speech and its narrative attribution are voiced by the correct speaker.
 *
 * @param {string} text - Chapter content, possibly containing [speaker:X] and [emotion:X] tags.
 * @param {string} [fallbackEmotion='neutral'] - Preset used before the first tag.
 * @returns {Array<{text: string, emotion: string, speaker: string}>}
 */
function splitIntoTTSChunksWithEmotion(text, fallbackEmotion = 'neutral') {
  const rawChunks = splitIntoTTSChunks(text);
  let currentEmotion = fallbackEmotion;
  let currentSpeaker = 'narrator';
  const result = [];
  for (const chunk of rawChunks) {
    let remaining = chunk;
    // Extract speaker tag first (it precedes the emotion tag in the new format)
    const speakerMatch = remaining.match(SPEAKER_TAG_RE);
    if (speakerMatch) {
      currentSpeaker = speakerMatch[1];
      remaining = remaining.slice(speakerMatch[0].length);
    }
    // Extract emotion tag
    const emotionMatch = remaining.match(EMOTION_TAG_RE);
    if (emotionMatch) currentEmotion = emotionMatch[1] || emotionMatch[2]; // group 1 = bracket format, group 2 = quoted format
    // Narrator paragraphs always use neutral emotion to prevent volume fluctuation
    const effectiveEmotion = currentSpeaker === 'narrator' ? 'neutral' : currentEmotion;
    const baseChunk = { text: stripTTSTags(remaining), emotion: effectiveEmotion, speaker: currentSpeaker };
    // Split character chunks at inline dialogue/attribution boundaries so that
    // quoted speech and unquoted attribution are voiced by the correct speaker.
    for (const sub of splitDialogueFromAttribution(baseChunk)) {
      result.push(sub);
    }
  }
  return result;
}

/**
 * Split a single chunk at inline dialogue/attribution boundaries.
 *
 * When an AI-generated paragraph mixes a character's quoted dialogue with a
 * narrative attribution in the same sentence (e.g. "I see," she said softly.)
 * the entire chunk would otherwise be read by the character voice, making the
 * attribution sound wrong.  This function splits such chunks so that:
 *   - quoted spans  → keep the chunk's original (character) speaker
 *   - unquoted spans → switch to narrator/neutral
 *
 * Narrator-tagged chunks are returned unchanged because narration may
 * legitimately contain quoted words without implying a speaker switch.
 *
 * Both straight double-quotes (") and curly double-quotes (" ") are recognised.
 *
 * @param {{text: string, emotion: string, speaker: string}} chunk
 * @returns {Array<{text: string, emotion: string, speaker: string}>}
 */
function splitDialogueFromAttribution(chunk) {
  if (chunk.speaker === 'narrator') return [chunk];

  // Regex that matches a straight-quoted or curly-quoted span.
  // The inner character class deliberately excludes the closing quote type
  // to keep the match tight without needing look-ahead for nested quotes.
  const QUOTE_RE = /"[^"]*"|\u201C[^\u201D]*\u201D/g;

  const parts = [];
  let lastIdx = 0;
  let match;

  while ((match = QUOTE_RE.exec(chunk.text)) !== null) {
    // Any unquoted attribution text before this quote → narrator
    const before = chunk.text.slice(lastIdx, match.index).trim();
    if (before) {
      parts.push({ text: before, emotion: 'neutral', speaker: 'narrator' });
    }
    // The quoted dialogue itself → keep the character voice and emotion
    parts.push({ text: match[0], emotion: chunk.emotion, speaker: chunk.speaker });
    lastIdx = match.index + match[0].length;
  }

  // Any trailing attribution text after the last closing quote → narrator
  const trailing = chunk.text.slice(lastIdx).trim();
  if (trailing) {
    parts.push({ text: trailing, emotion: 'neutral', speaker: 'narrator' });
  }

  // If no split was made (no quotes found) return the chunk unchanged.
  return parts.length > 0 ? parts : [chunk];
}


/**
 * Ensure that synthesized audio for *text* with the given settings is present
 * in the disk cache. Engine-aware:
 *  - zonos: caches WAV (as before)
 *  - qwen:  synthesizes WAV via Qwen sidecar, converts to MP3 (final policy),
 *           caches MP3, deletes temp WAV. On conversion failure temp WAV is preserved.
 */
async function _ensureAudioCached(text, voiceId, speakingRate, pitchStd, emotionPreset, engineOpt) {
  const cfg = readTtsConfig();
  const engine = engineOpt || cfg.engine || 'zonos';
  const ext = ttsCacheExt(engine);
  const contentType = ttsContentType(engine);
  const cacheKey = ttsCacheKey(text, voiceId, speakingRate, pitchStd, emotionPreset, engine);
  const cachePath = path.join(TTS_CACHE_DIR, `${cacheKey}${ext}`);

  if (fs.existsSync(cachePath)) {
    return { buf: fs.readFileSync(cachePath), hit: true, contentType, engine, cachePath };
  }

  if (engine === 'qwen') {
    if (_ttsPausedReason) {
      throw new Error(`TTS service error: TTS paused: ${_ttsPausedReason}`);
    }
    if (!voiceId) {
      const e = new Error('TTS service error: Qwen engine requires a voice_id (design/save a voice first).');
      throw e;
    }
    const qwenUrl = getQwenUrl();
    let response;
    try {
      response = await fetch(`${qwenUrl}/synthesize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, voice_id: voiceId, language: 'English' }),
        signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
      });
    } catch (e) {
      const msg = e.cause?.message || e.message;
      if (msg.includes('ECONNREFUSED')) {
        throw new Error(`TTS service unreachable: ${msg}. Is the Qwen TTS sidecar running on ${qwenUrl}?`);
      }
      throw e;
    }
    if (!response.ok) {
      const raw = await response.text().catch(() => response.statusText);
      let detail = raw;
      try { const j = JSON.parse(raw); detail = j.detail || j.error || raw; if (Array.isArray(detail)) detail = detail.map(x=>x.msg||JSON.stringify(x)).join('; '); } catch {}
      throw new Error(`TTS service error: ${detail}`);
    }
    const wavBuf = Buffer.from(await response.arrayBuffer());
    // Convert to MP3 (final format policy). Temp WAV lives only inside converter.
    let mp3Buf;
    try {
      mp3Buf = await convertWavBufferToMp3(wavBuf, cfg.mp3BitrateKbps || 128);
    } catch (convErr) {
      // On failure, preserve the raw WAV as a fallback artifact for diagnosis.
      const fallbackWav = path.join(TTS_CACHE_DIR, `${cacheKey}.failed.wav`);
      try { fs.writeFileSync(fallbackWav, wavBuf); } catch {}
      throw new Error(`TTS service error: MP3 conversion failed: ${convErr.message}. Source WAV preserved at ${fallbackWav}`);
    }
    try {
      fs.writeFileSync(cachePath, mp3Buf);
    } catch (writeErr) {
      console.warn('[TTS cache] Failed to write cache file:', writeErr.message);
    }
    return { buf: mp3Buf, hit: false, contentType, engine, cachePath };
  }

  // Default: Zonos
  const zonosUrl = process.env.ZONOS_URL || 'http://localhost:8000';
  const zonosBody = { text };
  if (voiceId) zonosBody.voice_id = voiceId;
  if (typeof speakingRate === 'number') zonosBody.speaking_rate = speakingRate;
  if (typeof pitchStd === 'number') zonosBody.pitch_std = pitchStd;
  if (emotionPreset) zonosBody.emotion_preset = emotionPreset;

  const response = await fetch(`${zonosUrl}/synthesize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(zonosBody),
    signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => response.statusText);
    throw new Error(`TTS service error: ${detail}`);
  }

  const audioBuffer = await response.arrayBuffer();
  const buf = Buffer.from(audioBuffer);
  try {
    fs.writeFileSync(cachePath, buf);
  } catch (writeErr) {
    console.warn('[TTS cache] Failed to write cache file:', writeErr.message);
  }
  return { buf, hit: false, contentType, engine, cachePath };
}

app.post('/tts', async (req, res) => {
  const { text, voice_id, speaking_rate, pitch_std, emotion_preset } = req.body;
  const err = validateStringField(text, 'text');
  if (err) return res.status(400).json({ error: err });

  const trimmed = text.trim().slice(0, TTS_MAX_CHARS);
  const voiceId = typeof voice_id === 'string' ? voice_id.trim() : '';
  const emotionPreset = typeof emotion_preset === 'string' ? emotion_preset.trim() : '';

  try {
    const { buf, hit, contentType, engine } = await _ensureAudioCached(trimmed, voiceId, speaking_rate, pitch_std, emotionPreset);
    const ct = contentType || 'audio/wav';
    res.set('Content-Type', ct);
    res.set('Content-Length', String(buf.length));
    res.set('X-TTS-Cache', hit ? 'hit' : 'miss');
    res.set('X-TTS-Engine', engine || readTtsConfig().engine);
    const wantDownload = req.query.download === '1' || req.body.download === true;
    if (wantDownload) {
      const ext = ct === 'audio/mpeg' ? 'mp3' : 'wav';
      res.set('Content-Disposition', `attachment; filename="pincerx-tts.${ext}"`);
    }
    return res.send(buf);
  } catch (e) {
    if (e.message.startsWith('TTS service error:')) {
      return res.status(502).json({ error: e.message });
    }
    return res.status(502).json({ error: ttsFetchError(e) });
  }
});

/**
 * POST /tts/cached
 * Same body as POST /tts but only serves from the on-disk cache.
 * Returns the cached WAV (200) if the audio has already been synthesised,
 * or 204 No Content if it is not yet cached (without calling Zonos).
 * Used by the frontend to play pre-generated audio chunks immediately
 * while an ongoing prebake job is still generating the remaining chunks.
 */
app.post('/tts/cached', (req, res) => {
  const { text, voice_id, speaking_rate, pitch_std, emotion_preset } = req.body;
  const err = validateStringField(text, 'text');
  if (err) return res.status(400).json({ error: err });

  const trimmed = text.trim().slice(0, TTS_MAX_CHARS);
  const voiceId = typeof voice_id === 'string' ? voice_id.trim() : '';
  const emotionPreset = typeof emotion_preset === 'string' ? emotion_preset.trim() : '';
  const engine = readTtsConfig().engine || 'zonos';
  const ext = ttsCacheExt(engine);
  const contentType = ttsContentType(engine);

  const cacheKey = ttsCacheKey(trimmed, voiceId, speaking_rate, pitch_std, emotionPreset, engine);
  const cachePath = path.join(TTS_CACHE_DIR, `${cacheKey}${ext}`);

  if (!fs.existsSync(cachePath)) {
    // Backward compat: check legacy .wav key without engine in key (pre-engine-key cache)
    if (engine === 'zonos') {
      const legacyKey = ttsCacheKey(trimmed, voiceId, speaking_rate, pitch_std, emotionPreset, 'zonos');
      const legacyPath = path.join(TTS_CACHE_DIR, `${legacyKey}.wav`);
      if (!fs.existsSync(legacyPath)) return res.status(204).end();
    } else {
      return res.status(204).end();
    }
  }

  try {
    const finalPath = fs.existsSync(cachePath) ? cachePath : path.join(TTS_CACHE_DIR, `${ttsCacheKey(trimmed, voiceId, speaking_rate, pitch_std, emotionPreset, 'zonos')}.wav`);
    const buf = fs.readFileSync(finalPath);
    res.set('Content-Type', contentType);
    res.set('Content-Length', String(buf.length));
    res.set('X-TTS-Cache', 'hit');
    res.set('X-TTS-Engine', engine);
    return res.send(buf);
  } catch {
    return res.status(204).end();
  }
});

// ── TTS prebake job system ────────────────────────────────────────────────────
// Jobs live in memory (cleared on restart) but the WAV files they produce are
// persisted in TTS_CACHE_DIR, so reloaded stories still get cache hits.

/**
 * Poll the Zonos /health endpoint until it responds with HTTP 200 or
 * ZONOS_STARTUP_TIMEOUT_MS elapses.  Returns silently in either case so the
 * caller can proceed (individual synthesis calls will still fail gracefully if
 * Zonos is genuinely unavailable, but the common startup-race case is handled).
 *
 * Prevents a flood of "chunk failed: fetch failed" log messages when pincerx
 * starts before the Zonos model has finished loading.
 */
async function _waitForZonos() {
  const zonosUrl = process.env.ZONOS_URL || 'http://localhost:8000';
  const deadline = Date.now() + ZONOS_STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`${zonosUrl}/health`, { signal: AbortSignal.timeout(5_000) });
      if (resp.ok) return;
    } catch {
      // Not ready yet; fall through to sleep.
    }
    await new Promise((resolve) => setTimeout(resolve, ZONOS_STARTUP_POLL_MS).unref());
  }
}

/** @type {Map<string, {total: number, done: number, errors: number, status: string}>} */
const _prebakeJobs = new Map();

/**
 * Start a background job that synthesizes every chunk of *chapterText* and
 * writes each result to the TTS cache.  Already-cached chunks are counted as
 * done immediately.  Chunks are processed sequentially to avoid overloading
 * the Zonos sidecar.
 *
 * Emotion tags embedded in *chapterText* (e.g. "[emotion:happy]") are used
 * to select the TTS emotion on a per-chunk basis.  *emotionPreset* acts as
 * the fallback when no tag is present (e.g. for legacy content without tags).
 *
 * When *characterVoiceMap* is provided, named character speakers (e.g.
 * [speaker:Elena]) are synthesized using that character's specific Zonos
 * voice_id rather than the shared narrator *voiceId*.  The narrator voice
 * (and the legacy [speaker:male] / [speaker:female] tags) always use
 * *voiceId* as the fallback.
 *
 * @param {string} chapterText
 * @param {string} voiceId - Default (narrator) voice ID.
 * @param {number|undefined} speakingRate
 * @param {number|undefined} pitchStd
 * @param {string} emotionPreset - Fallback emotion preset.
 * @param {string} storyId
 * @param {object} [characterVoiceMap] - Map of character name → Zonos voice_id.
 * @returns {string} jobId – pass to GET /tts-prebake/:jobId to poll progress.
 */
function startPrebakeJob(chapterText, voiceId, speakingRate, pitchStd, emotionPreset, storyId, characterVoiceMap = {}) {
  const jobId = crypto.randomUUID();
  const chunks = splitIntoTTSChunksWithEmotion(chapterText, emotionPreset || 'neutral');
  const job = { total: chunks.length, done: 0, errors: 0, status: 'running' };
  _prebakeJobs.set(jobId, job);

  (async () => {
    const engine = readTtsConfig().engine || 'zonos';
    // Wait for the Zonos sidecar to be reachable before processing chunks.
    // (Only meaningful for Zonos; Qwen sidecar is local and fast to report health.)
    if (engine === 'zonos') {
      await _waitForZonos();
    }

    const generatedKeys = [];
    for (const chunk of chunks) {
      if (job.status === 'cancelled') break;
      if (_ttsPausedReason) { job.status = 'cancelled'; job.errors++; console.warn(`[TTS prebake ${jobId}] paused: ${_ttsPausedReason}`); break; }

      // Resolve the effective voice for this chunk.  Named character speakers
      // use their profile voice when available; narrator and generic male/female
      // tags fall back to the caller-supplied voiceId.
      const isGenericSpeaker = GENERIC_SPEAKERS.has(chunk.speaker);
      const effectiveVoiceId = (!isGenericSpeaker && characterVoiceMap[chunk.speaker])
        ? characterVoiceMap[chunk.speaker]
        : voiceId;

      const cacheKey = ttsCacheKey(chunk.text, effectiveVoiceId, speakingRate, pitchStd, chunk.emotion, engine);
      try {
        await _ensureAudioCached(chunk.text, effectiveVoiceId, speakingRate, pitchStd, chunk.emotion, engine);
        generatedKeys.push(cacheKey);
      } catch (e) {
        job.errors++;
        console.warn(`[TTS prebake ${jobId}] chunk failed:`, e.message);
      }
      job.done++;
    }
    job.status = 'complete';

    // Persist cache keys for this story so they can be removed when the story is deleted.
    if (storyId && STORY_ID_RE.test(storyId) && generatedKeys.length > 0) {
      try {
        const keysPath = path.join(TTS_CACHE_DIR, `${storyId}.cachekeys`);
        await fs.promises.appendFile(keysPath, generatedKeys.join('\n') + '\n', 'utf8');
      } catch (e) {
        console.warn('[TTS prebake] Failed to write cache keys:', e.message);
      }
    }

    // Evict the job from memory after a while so the Map doesn't grow forever.
    // .unref() ensures this timer does not keep the process alive during testing.
    setTimeout(() => _prebakeJobs.delete(jobId), PREBAKE_JOB_RETENTION_MS).unref();
  })();

  return jobId;
}

/**
 * GET /tts/voices
 * Returns available voice IDs and emotion presets from the Zonos sidecar.
 */
app.get('/tts/voices', async (_req, res) => {
  const zonosUrl = process.env.ZONOS_URL || 'http://localhost:8000';
  try {
    const response = await fetch(`${zonosUrl}/voices`, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) {
      return res.status(502).json({ error: `TTS service error: HTTP ${response.status}` });
    }
    return res.json(await response.json());
  } catch (e) {
    return res.status(502).json({ error: ttsFetchError(e) });
  }
});

/**
 * GET /tts/voice-presets
 * Returns the built-in voice presets (with labels and ready status) from the
 * Zonos sidecar.  These presets are auto-generated at sidecar startup and can
 * be assigned to characters without uploading any audio samples.
 */
app.get('/tts/voice-presets', async (_req, res) => {
  const zonosUrl = process.env.ZONOS_URL || 'http://localhost:8000';
  try {
    const response = await fetch(`${zonosUrl}/voices/presets`, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) {
      return res.status(502).json({ error: `TTS service error: HTTP ${response.status}` });
    }
    return res.json(await response.json());
  } catch (e) {
    return res.status(502).json({ error: ttsFetchError(e) });
  }
});

/**
 * DELETE /tts/cache
 * Removes all cached TTS audio files from data/tts-cache/.
 * Call this after re-uploading a voice embedding so that stale audio generated
 * with the old embedding is not served from the cache.
 */

/**
 * GET /tts/config
 * Returns current TTS engine configuration and a quick availability hint.
 */
app.get('/tts/config', async (_req, res) => {
  const cfg = readTtsConfig();
  // lightweight health hints (non-blocking failures)
  let qwen = { reachable: false };
  let zonos = { reachable: false };
  try {
    const r = await fetch(`${cfg.qwenUrl}/health`, { signal: AbortSignal.timeout(2000) });
    if (r.ok) { qwen = { reachable: true, ...(await r.json().catch(() => ({}))) }; }
  } catch (e) { qwen = { reachable: false, error: e.cause?.message || e.message }; }
  try {
    const zonosUrl = process.env.ZONOS_URL || 'http://localhost:8000';
    const r = await fetch(`${zonosUrl}/health`, { signal: AbortSignal.timeout(2000) });
    zonos = { reachable: r.ok, status: r.status };
  } catch (e) { zonos = { reachable: false, error: e.cause?.message || e.message }; }
  return res.json({ ...cfg, zonos, qwen });
});

/**
 * POST /tts/config
 * Body: { engine: "zonos"|"qwen", qwenUrl?, mp3BitrateKbps? }
 */
app.post('/tts/config', (req, res) => {
  const current = readTtsConfig();
  const next = { ...current };
  if (req.body.engine !== undefined) {
    if (!VALID_TTS_ENGINES.includes(req.body.engine)) {
      return res.status(400).json({ error: `engine must be one of: ${VALID_TTS_ENGINES.join(', ')}` });
    }
    next.engine = req.body.engine;
  }
  if (typeof req.body.qwenUrl === 'string' && req.body.qwenUrl.trim()) {
    next.qwenUrl = req.body.qwenUrl.trim().replace(/\/+$/, '');
  }
  if (req.body.mp3BitrateKbps !== undefined) {
    const br = Number(req.body.mp3BitrateKbps);
    if (!Number.isFinite(br) || br < 64 || br > 320) {
      return res.status(400).json({ error: 'mp3BitrateKbps must be a number between 64 and 320.' });
    }
    next.mp3BitrateKbps = Math.round(br);
  }
  try {
    writeTtsConfig(next);
    return res.json({ message: 'TTS configuration saved.', config: next });
  } catch (e) {
    return res.status(500).json({ error: `Could not save TTS config: ${e.message}` });
  }
});

// ── GPU / sequential-mode orchestration (BMOE <-> Qwen) ─────────────────────
const { execFile: _execFile } = require('child_process');
const BMOE_SERVICE = process.env.BMOE_SERVICE || 'io.bigmoeonedge.server.service';
const BMOE_HEALTH_URL = process.env.BMOE_HEALTH_URL || 'http://127.0.0.1:8765/health';
let _gpuOpLock = null; // {op, startedAt}
let _ttsPausedReason = null; // string when TTS generation should be paused

function _run(cmd, args, timeout = 30000) {
  return new Promise((resolve) => {
    _execFile(cmd, args, { timeout }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err && err.code, stdout: String(stdout||'').trim(), stderr: String(stderr||'').trim(), error: err ? err.message : null });
    });
  });
}

async function _bmoeIsActive() {
  const r = await _run('systemctl', ['--user', 'is-active', BMOE_SERVICE], 10000);
  return r.stdout === 'active';
}

async function _waitForGpuFree(minGib, timeoutMs = 60000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await _run('nvidia-smi', ['--query-gpu=memory.free,memory.used,memory.total', '--format=csv,noheader,nounits'], 10000);
      if (r.ok) {
        const parts = r.stdout.split('\n')[0].split(',').map(x => Number(x.trim()));
        const freeGib = parts[0] / 1024;
        if (freeGib >= minGib) return { ok: true, freeGib: +freeGib.toFixed(3), usedMib: parts[1], totalMib: parts[2] };
      }
    } catch {}
    await new Promise(res => setTimeout(res, 2000));
  }
  // last reading
  try {
    const r = await _run('nvidia-smi', ['--query-gpu=memory.free,memory.used,memory.total', '--format=csv,noheader,nounits'], 10000);
    const parts = r.stdout.split('\n')[0].split(',').map(x => Number(x.trim()));
    return { ok: false, freeGib: +(parts[0]/1024).toFixed(3), usedMib: parts[1], totalMib: parts[2] };
  } catch { return { ok: false, error: 'Could not read GPU status' }; }
}

async function _waitForBmoeHealth(timeoutMs = 120000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(BMOE_HEALTH_URL, { signal: AbortSignal.timeout(3000) });
      if (r.ok) return { ok: true };
    } catch {}
    await new Promise(res => setTimeout(res, 2000));
  }
  return { ok: false, error: `BMOE health not ready after ${Math.round(timeoutMs/1000)}s` };
}

app.get('/gpu/status', async (_req, res) => {
  const gpu = await _run('nvidia-smi', ['--query-gpu=name,memory.used,memory.free,memory.total,utilization.gpu', '--format=csv,noheader,nounits'], 10000);
  let gpuInfo = null;
  if (gpu.ok) {
    const [name, usedMib, freeMib, totalMib, util] = gpu.stdout.split('\n')[0].split(',').map(x => x.trim());
    gpuInfo = { name, usedMib: +usedMib, freeMib: +freeMib, totalMib: +totalMib, utilPct: +util, freeGib: +(freeMib/1024).toFixed(3) };
  }
  const bmoeActive = await _bmoeIsActive();
  let bmoeHealth = false;
  try { const r = await fetch(BMOE_HEALTH_URL, { signal: AbortSignal.timeout(2000) }); bmoeHealth = r.ok; } catch {}
  let qwen = null;
  try { const r = await fetch(`${getQwenUrl()}/health`, { signal: AbortSignal.timeout(2000) }); if (r.ok) qwen = await r.json(); } catch {}
  res.json({ gpu: gpuInfo, bmoe: { service: BMOE_SERVICE, active: bmoeActive, healthy: bmoeHealth }, qwen, lock: _gpuOpLock });
});

app.post('/gpu/prepare-tts', async (req, res) => {
  if (req.body?.confirm !== true) {
    return res.status(400).json({ error: 'Confirmation required. Send {confirm:true} to stop BigMoeOnEdge temporarily for Qwen TTS (sequential GPU mode).', bmoeService: BMOE_SERVICE });
  }
  if (_gpuOpLock) return res.status(409).json({ error: `Another GPU operation is in progress: ${_gpuOpLock.op}`, lock: _gpuOpLock });
  _gpuOpLock = { op: 'prepare-tts', startedAt: new Date().toISOString() };
  try {
    const before = await _bmoeIsActive();
    let stopped = false;
    if (before) {
      const stop = await _run('systemctl', ['--user', 'stop', BMOE_SERVICE], 30000);
      if (!stop.ok) throw new Error(`Failed to stop ${BMOE_SERVICE}: ${stop.stderr || stop.error}`);
      stopped = true;
    }
    const gpu = await _waitForGpuFree(readTtsConfig().minFreeGibForLoad || 4.5, 60000);
    if (!gpu.ok) {
      // restore BMOE if we stopped it but still no VRAM
      if (stopped) { await _run('systemctl', ['--user', 'start', BMOE_SERVICE], 30000); }
      throw new Error(`Insufficient free VRAM after stopping BMOE (${gpu.freeGib ?? '?'} GiB free). BMOE was ${stopped ? 'restarted' : 'not stopped'}.`);
    }
    _ttsPausedReason = null;
    res.json({ ok: true, message: 'GPU prepared for Qwen TTS.', bmoeWasActive: before, bmoeStopped: stopped, gpu, note: 'BMOE stopped temporarily. Call /gpu/restore-llm after TTS to restore it.' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  } finally {
    _gpuOpLock = null;
  }
});

app.post('/gpu/restore-llm', async (req, res) => {
  if (req.body?.confirm !== true) {
    return res.status(400).json({ error: 'Confirmation required. Send {confirm:true} to unload Qwen and restore BigMoeOnEdge.' });
  }
  if (_gpuOpLock) return res.status(409).json({ error: `Another GPU operation is in progress: ${_gpuOpLock.op}`, lock: _gpuOpLock });
  _gpuOpLock = { op: 'restore-llm', startedAt: new Date().toISOString() };
  _ttsPausedReason = 'Restoring BigMoeOnEdge (GPU being reclaimed)';
  try {
    // Unload Qwen model first (best effort)
    let qwenUnloaded = false;
    try {
      const r = await fetch(`${getQwenUrl()}/unload`, { method: 'POST', signal: AbortSignal.timeout(30000) });
      qwenUnloaded = r.ok;
    } catch {}
    // wait a moment for VRAM release
    await new Promise(res2 => setTimeout(res2, 2000));
    const start = await _run('systemctl', ['--user', 'start', BMOE_SERVICE], 30000);
    if (!start.ok) throw new Error(`Failed to start ${BMOE_SERVICE}: ${start.stderr || start.error}`);
    const health = await _waitForBmoeHealth(120000);
    const gpu = await _waitForGpuFree(0, 5000);
    _ttsPausedReason = null;
    res.json({ ok: true, message: health.ok ? 'BMOE restored and healthy.' : 'BMOE start issued but health not confirmed yet.', qwenUnloaded, bmoeStarted: true, bmoeHealthy: health.ok, health, gpu });
  } catch (e) {
    // keep paused if restore failed mid-way? safer to clear so user can retry manually
    _ttsPausedReason = null;
    res.status(500).json({ error: e.message });
  } finally {
    _gpuOpLock = null;
  }
});

// ── Qwen TTS proxy endpoints ─────────────────────────────────────────────────
app.get('/tts/qwen/health', async (_req, res) => {
  try {
    const r = await fetch(`${getQwenUrl()}/health`, { signal: AbortSignal.timeout(5000) });
    const body = await r.text();
    res.status(r.status).type('application/json').send(body);
  } catch (e) {
    return res.status(502).json({ error: `Qwen TTS unreachable: ${e.cause?.message || e.message}` });
  }
});

app.get('/tts/qwen/voices', async (_req, res) => {
  try {
    const r = await fetch(`${getQwenUrl()}/voices`, { signal: AbortSignal.timeout(10000) });
    const body = await r.text();
    res.status(r.status).type('application/json').send(body);
  } catch (e) {
    return res.status(502).json({ error: `Qwen TTS unreachable: ${e.cause?.message || e.message}` });
  }
});

app.post('/tts/qwen/voices/design', async (req, res) => {
  try {
    const r = await fetch(`${getQwenUrl()}/voices/design`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body || {}),
      signal: AbortSignal.timeout(300000),
    });
    const body = await r.text();
    res.status(r.status).type('application/json').send(body);
  } catch (e) {
    return res.status(502).json({ error: `Qwen TTS unreachable: ${e.cause?.message || e.message}` });
  }
});

app.get('/tts/qwen/voices/preview/:id.wav', async (req, res) => {
  try {
    const r = await fetch(`${getQwenUrl()}/voices/preview/${encodeURIComponent(req.params.id)}.wav`, { signal: AbortSignal.timeout(30000) });
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      return res.status(r.status).json({ error: t || `HTTP ${r.status}` });
    }
    const buf = Buffer.from(await r.arrayBuffer());
    res.set('Content-Type', 'audio/wav');
    res.set('Content-Length', String(buf.length));
    return res.send(buf);
  } catch (e) {
    return res.status(502).json({ error: `Qwen TTS unreachable: ${e.cause?.message || e.message}` });
  }
});

app.post('/tts/qwen/voices/save', async (req, res) => {
  try {
    const r = await fetch(`${getQwenUrl()}/voices/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body || {}),
      signal: AbortSignal.timeout(30000),
    });
    const body = await r.text();
    res.status(r.status).type('application/json').send(body);
  } catch (e) {
    return res.status(502).json({ error: `Qwen TTS unreachable: ${e.cause?.message || e.message}` });
  }
});

app.delete('/tts/qwen/voices/:id', async (req, res) => {
  try {
    const r = await fetch(`${getQwenUrl()}/voices/${encodeURIComponent(req.params.id)}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(10000),
    });
    const body = await r.text();
    res.status(r.status).type('application/json').send(body);
  } catch (e) {
    return res.status(502).json({ error: `Qwen TTS unreachable: ${e.cause?.message || e.message}` });
  }
});

app.post('/tts/qwen/unload', async (_req, res) => {
  try {
    const r = await fetch(`${getQwenUrl()}/unload`, { method: 'POST', signal: AbortSignal.timeout(30000) });
    const body = await r.text();
    res.status(r.status).type('application/json').send(body);
  } catch (e) {
    return res.status(502).json({ error: `Qwen TTS unreachable: ${e.cause?.message || e.message}` });
  }
});
app.delete('/tts/cache', (_req, res) => {
  try {
    const files = fs.readdirSync(TTS_CACHE_DIR).filter((f) => f.endsWith('.wav') || f.endsWith('.mp3'));
    for (const f of files) {
      try { fs.unlinkSync(path.join(TTS_CACHE_DIR, f)); } catch {}
    }
    return res.json({ message: `Cleared ${files.length} cached audio file(s).`, count: files.length });
  } catch (e) {
    return res.status(500).json({ error: `Failed to clear TTS cache: ${e.message}` });
  }
});

/**
 * POST /tts/voice
 * Multipart form-data: field "file" (audio), field "name" (voice ID, alphanumeric/underscore/dash).
 * Forwards the audio to the Zonos sidecar which computes and stores a speaker embedding.
 */
const voiceUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }, // 50 MB
});

app.post('/tts/voice', (req, res) => {
  voiceUpload.single('file')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: 'An audio file must be provided in the "file" field.' });

    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    if (!name || !/^[A-Za-z0-9_-]+$/.test(name)) {
      return res.status(400).json({ error: 'A valid "name" (alphanumeric, underscores, dashes) must be provided.' });
    }

    const zonosUrl = process.env.ZONOS_URL || 'http://localhost:8000';

    try {
      const formData = new FormData();
      formData.append(
        'file',
        new Blob([req.file.buffer], { type: req.file.mimetype }),
        req.file.originalname,
      );

      const response = await fetch(
        `${zonosUrl}/voices/upload?name=${encodeURIComponent(name)}`,
        { method: 'POST', body: formData, signal: AbortSignal.timeout(30_000) },
      );

      if (!response.ok) {
        const detail = await response.text().catch(() => response.statusText);
        return res.status(502).json({ error: `TTS service error: ${detail}` });
      }
      return res.json(await response.json());
    } catch (e) {
      return res.status(502).json({ error: ttsFetchError(e) });
    }
  });
});

/**
 * DELETE /tts/voice/:id
 * Removes a saved voice embedding from the Zonos sidecar.
 */
app.delete('/tts/voice/:id', async (req, res) => {
  const { id } = req.params;
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) {
    return res.status(400).json({ error: 'Invalid voice ID format.' });
  }
  const zonosUrl = process.env.ZONOS_URL || 'http://localhost:8000';
  try {
    const response = await fetch(`${zonosUrl}/voices/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => response.statusText);
      return res.status(response.status === 404 ? 404 : 502).json({ error: `TTS service error: ${detail}` });
    }
    return res.json(await response.json());
  } catch (e) {
    return res.status(502).json({ error: ttsFetchError(e) });
  }
});

/**
 * Slugify a string for use as a doc ID fragment.
 * Lowercases, replaces non-alphanumeric characters with dashes, and trims
 * leading/trailing dashes.
 *
 * @param {string} str - Input string, e.g. 'Shadowfall City'.
 * @returns {string} Slug, e.g. 'shadowfall-city'.
 * @throws {Error} When the input produces an empty slug (e.g. whitespace-only input).
 * @example slugify('Shadowfall City') // → 'shadowfall-city'
 */
function slugify(str) {
  const slug = str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  if (!slug) {
    throw new Error('Input produces an empty slug — please provide a non-empty name.');
  }
  return slug;
}

// ── Story character profiles ──────────────────────────────────────────────────

/**
 * POST /story/:id/character
 * Body: { "name": "Elena", "role": "protagonist", "gender": "female",
 *         "personality": "...", "backstory": "...", "speechStyle": "...",
 *         "voiceId": "elena_voice" }
 * Creates or replaces a character profile in the story's RAG store.
 * The character is identified by the slugified form of their name.
 */
app.post('/story/:id/character', (req, res) => {
  const { id } = req.params;
  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }

  const { name, role, gender, personality, backstory, speechStyle, voiceId } = req.body;

  const nameErr = validateStringField(name, 'name');
  if (nameErr) return res.status(400).json({ error: nameErr });

  if (voiceId !== undefined && voiceId !== '' && !/^[A-Za-z0-9_-]+$/.test(voiceId)) {
    return res.status(400).json({ error: 'voiceId must be alphanumeric with underscores or dashes, or omitted.' });
  }

  try {
    // Verify story exists.
    story.get(id);
  } catch (e) {
    return res.status(404).json({ error: e.message });
  }

  const slug = slugify(name.trim());
  const charId = `char-${slug}`;

  // Build a flattened content string for keyword retrieval.
  const contentParts = [
    `Name: ${name.trim()}`,
    role ? `Role: ${role}` : '',
    gender ? `Gender: ${gender}` : '',
    personality ? `Personality: ${personality}` : '',
    backstory ? `Backstory: ${backstory}` : '',
    speechStyle ? `Speech style: ${speechStyle}` : '',
  ].filter(Boolean);

  const doc = {
    id: charId,
    type: 'character',
    name: name.trim(),
    role: role || '',
    gender: gender || '',
    personality: personality || '',
    backstory: backstory || '',
    speechStyle: speechStyle || '',
    voiceId: voiceId || '',
    content: contentParts.join('. '),
  };

  try {
    storyRag.addDoc(id, doc);
    return res.status(201).json(doc);
  } catch (e) {
    return res.status(500).json({ error: `Failed to save character: ${e.message}` });
  }
});

/**
 * GET /story/:id/characters
 * Returns all character profiles stored in the story's RAG store.
 */
app.get('/story/:id/characters', (req, res) => {
  const { id } = req.params;
  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }
  try {
    story.get(id); // verify story exists
    const characters = storyRag.listDocs(id, 'character');
    return res.json({ characters });
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: `Failed to list characters: ${e.message}` });
  }
});

/**
 * DELETE /story/:id/character/:charId
 * Removes a character profile from the story's RAG store.
 * charId is the slugified character identifier (e.g. "char-elena").
 */
app.delete('/story/:id/character/:charId', (req, res) => {
  const { id, charId } = req.params;
  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }
  if (!charId || !/^char-[a-z0-9-]+$/.test(charId)) {
    return res.status(400).json({ error: 'Invalid character ID format.' });
  }
  try {
    story.get(id); // verify story exists
    const removed = storyRag.removeDoc(id, charId);
    if (!removed) {
      return res.status(404).json({ error: `Character not found: ${charId}` });
    }
    return res.json({ charId });
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: `Failed to delete character: ${e.message}` });
  }
});

// ── Story lore / world-building ───────────────────────────────────────────────

/**
 * POST /story/:id/lore
 * Body: { "title": "Shadowfall City", "content": "A crumbling metropolis..." }
 * Creates or replaces a lore entry in the story's RAG store.
 * The entry is identified by the slugified form of its title.
 */
app.post('/story/:id/lore', (req, res) => {
  const { id } = req.params;
  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }

  const { title, content } = req.body;

  const titleErr = validateStringField(title, 'title');
  if (titleErr) return res.status(400).json({ error: titleErr });

  const contentErr = validateStringField(content, 'content');
  if (contentErr) return res.status(400).json({ error: contentErr });

  try {
    story.get(id); // verify story exists
  } catch (e) {
    return res.status(404).json({ error: e.message });
  }

  const slug = slugify(title.trim());
  const loreId = `lore-${slug}`;

  const doc = {
    id: loreId,
    type: 'lore',
    title: title.trim(),
    content: content.trim(),
  };

  try {
    storyRag.addDoc(id, doc);
    return res.status(201).json(doc);
  } catch (e) {
    return res.status(500).json({ error: `Failed to save lore entry: ${e.message}` });
  }
});

/**
 * GET /story/:id/lore
 * Returns all lore entries stored in the story's RAG store.
 */
app.get('/story/:id/lore', (req, res) => {
  const { id } = req.params;
  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }
  try {
    story.get(id); // verify story exists
    const loreEntries = storyRag.listDocs(id, 'lore');
    return res.json({ lore: loreEntries });
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: `Failed to list lore entries: ${e.message}` });
  }
});

/**
 * DELETE /story/:id/lore/:loreId
 * Removes a lore entry from the story's RAG store.
 * loreId is the slugified lore identifier (e.g. "lore-shadowfall-city").
 */
app.delete('/story/:id/lore/:loreId', (req, res) => {
  const { id, loreId } = req.params;
  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }
  if (!loreId || !/^lore-[a-z0-9-]+$/.test(loreId)) {
    return res.status(400).json({ error: 'Invalid lore ID format.' });
  }
  try {
    story.get(id); // verify story exists
    const removed = storyRag.removeDoc(id, loreId);
    if (!removed) {
      return res.status(404).json({ error: `Lore entry not found: ${loreId}` });
    }
    return res.json({ loreId });
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: `Failed to delete lore entry: ${e.message}` });
  }
});

// ── Story Knowledge (expanded knowledge types) ───────────────────────────────────

/**
 * GET /story/:id/knowledge
 * Returns all knowledge documents for a story, optionally filtered by type.
 * Query params:
 *   - type: filter by specific type (optional)
 *   - groupBy: if 'type', returns docs grouped by type (optional)
 */
app.get('/story/:id/knowledge', (req, res) => {
  const { id } = req.params;
  const { type, groupBy } = req.query;

  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }

  try {
    story.get(id); // verify story exists
  } catch (e) {
    return res.status(404).json({ error: e.message });
  }

  try {
    if (type) {
      if (!storyRag.isValidType(type)) {
        return res.status(400).json({
          error: `Invalid type "${type}". Valid types: ${storyRag.VALID_TYPES.join(', ')}`,
        });
      }
      const docs = storyRag.listDocs(id, type);
      return res.json({ type, docs, count: docs.length });
    }

    if (groupBy === 'type') {
      const grouped = storyRag.listDocsByType(id);
      const counts = {};
      let total = 0;
      for (const [t, docs] of Object.entries(grouped)) {
        counts[t] = docs.length;
        total += docs.length;
      }
      return res.json({ grouped, counts, total });
    }

    const docs = storyRag.listDocs(id);
    return res.json({ docs, count: docs.length });
  } catch (e) {
    return res.status(500).json({ error: `Failed to list knowledge: ${e.message}` });
  }
});

/**
 * GET /story/:id/knowledge/:docId
 * Returns a specific knowledge document by ID.
 */
app.get('/story/:id/knowledge/:docId', (req, res) => {
  const { id, docId } = req.params;

  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }

  try {
    story.get(id); // verify story exists
  } catch (e) {
    return res.status(404).json({ error: e.message });
  }

  try {
    const doc = storyRag.getDoc(id, docId);
    if (!doc) {
      return res.status(404).json({ error: `Knowledge document not found: ${docId}` });
    }
    return res.json(doc);
  } catch (e) {
    return res.status(500).json({ error: `Failed to get knowledge doc: ${e.message}` });
  }
});

/**
 * POST /story/:id/knowledge
 * Body: { "id": "...", "type": "place|system|parameter|arc_boundary|...",
 *         "title": "...", "content": "...", "context": "...", "boundary": "..." }
 * Creates or updates a knowledge document in the story's RAG store.
 * Uses upsert logic: if id exists, updates; otherwise creates.
 */
app.post('/story/:id/knowledge', (req, res) => {
  const { id } = req.params;
  const { id: docId, type, title, content, context, boundary, sourceChapter, confidence, ...extra } = req.body;

  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }

  try {
    story.get(id); // verify story exists
  } catch (e) {
    return res.status(404).json({ error: e.message });
  }

  // Validate type
  if (!type || !storyRag.isValidType(type)) {
    return res.status(400).json({
      error: `Invalid or missing "type". Valid types: ${storyRag.VALID_TYPES.join(', ')}`,
    });
  }

  // Generate ID if not provided
  let finalDocId = docId;
  if (!finalDocId) {
    if (title) {
      finalDocId = `${type}-${slugify(title.trim())}`;
    } else if (req.body.name) {
      finalDocId = `${type}-${slugify(req.body.name.trim())}`;
    } else {
      return res.status(400).json({ error: 'Must provide either "id" or "title" (or "name" for characters) to identify the document.' });
    }
  }

  // Build the document
  const doc = {
    id: finalDocId,
    type,
    title: title ? title.trim() : (req.body.name ? req.body.name.trim() : undefined),
    content: content ? content.trim() : '',
    context: context ? context.trim() : undefined,
    boundary: boundary ? boundary.trim() : undefined,
    sourceChapter: typeof sourceChapter === 'number' ? sourceChapter : undefined,
    confidence: typeof confidence === 'number' ? confidence : undefined,
    ...extra, // Allow additional type-specific fields
  };

  try {
    storyRag.upsertKnowledge(id, doc);
    return res.status(201).json(doc);
  } catch (e) {
    return res.status(500).json({ error: `Failed to save knowledge: ${e.message}` });
  }
});

/**
 * DELETE /story/:id/knowledge/:docId
 * Removes a knowledge document from the story's RAG store.
 */
app.delete('/story/:id/knowledge/:docId', (req, res) => {
  const { id, docId } = req.params;

  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }

  try {
    story.get(id); // verify story exists
  } catch (e) {
    return res.status(404).json({ error: e.message });
  }

  try {
    const removed = storyRag.removeDoc(id, docId);
    if (!removed) {
      return res.status(404).json({ error: `Knowledge document not found: ${docId}` });
    }
    return res.json({ docId });
  } catch (e) {
    return res.status(500).json({ error: `Failed to delete knowledge: ${e.message}` });
  }
});

/**
 * GET /story/:id/character-voices
 * Returns a map of character name → Zonos voice_id for characters that have a
 * voice profile assigned.  The frontend can use this to resolve the correct
 * voice_id when calling /tts for a named character speaker.
 */
app.get('/story/:id/character-voices', (req, res) => {
  const { id } = req.params;
  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }
  try {
    story.get(id); // verify story exists
    const characters = storyRag.listDocs(id, 'character');
    const voiceMap = {};
    for (const c of characters) {
      if (c.name && c.voiceId) {
        voiceMap[c.name] = c.voiceId;
      }
    }
    return res.json({ voices: voiceMap });
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: `Failed to load character voices: ${e.message}` });
  }
});

/**
 * GET /story/list
 * Returns summary metadata for all saved stories, newest first.
 */
app.get('/story/list', (_req, res) => {
  try {
    return res.json({ stories: story.list() });
  } catch (e) {
    return res.status(500).json({ error: `Failed to list stories: ${e.message}` });
  }
});

/**
 * GET /story/:id
 * Returns the full story data including all generated chapters.
 */
app.get('/story/:id', (req, res) => {
  const { id } = req.params;
  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }
  try {
    return res.json(story.get(id));
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: `Failed to load story: ${e.message}` });
  }
});

/**
 * POST /story/create
 * Body: { "title": "...", "genre": "...", "tone": "...", "model": "..." }
 * Generates a story outline via AI and saves it to data/stories/.
 * model (optional) overrides the configured AI model for this generation only.
 */
app.post('/story/create', async (req, res) => {
  const { title, genre, tone, model, customPrompt, localizationStyle } = req.body;

  const titleErr = validateStringField(title, 'title');
  if (titleErr) return res.status(400).json({ error: titleErr });

  const genreErr = validateStringField(genre, 'genre');
  if (genreErr) return res.status(400).json({ error: genreErr });

  const toneErr = validateStringField(tone, 'tone');
  if (toneErr) return res.status(400).json({ error: toneErr });

  const aiOptions = {};
  if (typeof model === 'string' && model.trim()) {
    aiOptions.model = model.trim();
  }
  const prompt = typeof customPrompt === 'string' ? customPrompt.trim() : '';
  const locStyle = typeof localizationStyle === 'string' ? localizationStyle.trim() : '';

  try {
    const result = await story.create(title.trim(), genre.trim(), tone.trim(), aiOptions, prompt, locStyle);
    return res.status(201).json(result);
  } catch (e) {
    return res.status(502).json({ error: `Story generation error: ${e.message}` });
  }
});

/**
 * POST /story/:id/chapter
 * Body: { "chapterNumber": 1, "customPrompt": "...", "length": "default", "wordTarget": 2000 }
 * Generates a chapter for an existing story and saves it to data/stories/.
 * length ("short" | "default" | "long") selects the chapter word-count preset.
 * wordTarget (positive int) optionally overrides the preset with an exact word count.
 */
app.post('/story/:id/chapter', async (req, res) => {
  const { id } = req.params;
  const { chapterNumber, customPrompt, length, wordTarget, model, regenerate, resume } = req.body;

  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }

  if (!Number.isInteger(chapterNumber) || chapterNumber < 1) {
    return res.status(400).json({ error: 'Request body must include a positive integer "chapterNumber".' });
  }

  const prompt = typeof customPrompt === 'string' ? customPrompt.trim() : '';
  const aiOptions = {};
  if (length === 'short' || length === 'default' || length === 'long') {
    aiOptions.length = length;
  }
  if (Number.isFinite(wordTarget) && wordTarget > 0) {
    aiOptions.wordTarget = Math.round(wordTarget);
  }
  if (typeof model === 'string' && model.trim()) {
    aiOptions.model = model.trim();
  }
  if (regenerate && typeof regenerate === 'object') {
    aiOptions.regenerate = {
      evidence: typeof regenerate.evidence === 'string' ? regenerate.evidence : '',
      recommendation: typeof regenerate.recommendation === 'string' ? regenerate.recommendation : '',
      customInstruction: typeof regenerate.customInstruction === 'string' ? regenerate.customInstruction.trim() : '',
    };
    // Reader Experience findings/objective are folded into the regeneration
    // prompt as additional constraints (never replacing coherence). Both are
    // optional and only present when Reader Experience is active for the story.
    if (regenerate.experience && typeof regenerate.experience === 'object') {
      aiOptions.regenerate.experience = {
        findings: regenerate.experience.findings || null,
        objective: regenerate.experience.objective || null,
      };
    }
  }
  // Resume a timed-out partial chapter (continue from where it stopped). This
  // is distinct from regenerate (a full rewrite): only the existing partial is
  // continued. Missing params are read from the stored partial chapter.
  if (resume && typeof resume === 'object') {
    aiOptions.resume = {
      content: typeof resume.content === 'string' ? resume.content : '',
      experienceObjective: resume.experienceObjective || null,
      length: resume.length || undefined,
      wordTarget: resume.wordTarget || undefined,
    };
  }

  try {
    const result = await story.generateChapter(id, chapterNumber, aiOptions, prompt);
    // A partial result (timeout with preserved content) is NOT a completed
    // chapter — return 202 (accepted, more work needed) so the client can show
    // the Resume/Regenerate/Discard controls.
    if (result.status === 'partial') {
      return res.status(202).json(result);
    }
    return res.status(201).json(result);
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(502).json({ error: `Chapter generation error: ${e.message}` });
  }
});

/**
 * Write one Server-Sent Events message to the response. SSE messages are
 * newline-terminated; each `data:` line carries one JSON blob. Flushing
 * ensures the client receives partial output immediately (no buffering).
 */
function sseEmit(res, event, payload) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

/**
 * POST /story/:id/chapter/stream
 * Streaming variant of POST /story/:id/chapter. Same body, but returns an
 * SSE stream so the UI can show the AI conversation (phase progress + the
 * chapter text appearing token-by-token) as it is generated.
 *
 * Emits:
 *   event: progress  data: { "phase": "Writing chapter" }
 *   event: token     data: { "text": "Once upon" }       (per token fragment)
 *   event: partial   data: { ...partial result, status:"partial", resumeAvailable:true }
 *                    (emitted instead of `done` when a timeout preserved content)
 *   event: done      data: { ...generateChapter result }
 *   event: error     data: { "error": "..." }
 */
app.post('/story/:id/chapter/stream', async (req, res) => {
  const { id } = req.params;
  const { chapterNumber, customPrompt, length, wordTarget, model, regenerate, resume } = req.body;

  // SSE headers. Disable Nagle + proxy buffering so tokens flush promptly.
  res.set('Content-Type', 'text/event-stream');
  res.set('Cache-Control', 'no-cache, no-transform');
  res.set('Connection', 'keep-alive');
  res.set('X-Accel-Buffering', 'no');
  res.flushHeaders();

  if (!id || !STORY_ID_RE.test(id)) {
    sseEmit(res, 'error', { error: 'Invalid story ID format.' });
    return res.end();
  }

  if (!Number.isInteger(chapterNumber) || chapterNumber < 1) {
    sseEmit(res, 'error', { error: 'Request body must include a positive integer "chapterNumber".' });
    return res.end();
  }

  const prompt = typeof customPrompt === 'string' ? customPrompt.trim() : '';
  const aiOptions = {};
  if (length === 'short' || length === 'default' || length === 'long') {
    aiOptions.length = length;
  }
  if (Number.isFinite(wordTarget) && wordTarget > 0) {
    aiOptions.wordTarget = Math.round(wordTarget);
  }
  if (typeof model === 'string' && model.trim()) {
    aiOptions.model = model.trim();
  }
  // Coherence-guided regeneration context. Forwarded verbatim into the prompt.
  if (regenerate && typeof regenerate === 'object') {
    aiOptions.regenerate = {
      evidence: typeof regenerate.evidence === 'string' ? regenerate.evidence : '',
      recommendation: typeof regenerate.recommendation === 'string' ? regenerate.recommendation : '',
      customInstruction: typeof regenerate.customInstruction === 'string' ? regenerate.customInstruction.trim() : '',
    };
    if (regenerate.experience && typeof regenerate.experience === 'object') {
      aiOptions.regenerate.experience = {
        findings: regenerate.experience.findings || null,
        objective: regenerate.experience.objective || null,
      };
    }
  }
  // Resume a timed-out partial chapter (continue from where it stopped). This
  // is distinct from regenerate: only the existing partial is continued.
  if (resume && typeof resume === 'object') {
    aiOptions.resume = {
      content: typeof resume.content === 'string' ? resume.content : '',
      experienceObjective: resume.experienceObjective || null,
      length: resume.length || undefined,
      wordTarget: resume.wordTarget || undefined,
    };
  }

  // Live-progress hooks → SSE events. onToken streams token fragments so the
  // user sees the chapter appear in real time; onPhase marks each phase.
  aiOptions.onPhase = (phase) => {
    sseEmit(res, 'progress', { phase });
  };
  aiOptions.onToken = (text) => {
    if (text) sseEmit(res, 'token', { text });
  };

  try {
    const result = await story.generateChapter(id, chapterNumber, aiOptions, prompt);
    // A partial result (timeout with preserved content) is NOT a completed
    // chapter. Emit a dedicated `partial` event so the UI shows the
    // Resume/Regenerate/Discard controls instead of treating it as done.
    if (result.status === 'partial') {
      sseEmit(res, 'partial', result);
    } else {
      sseEmit(res, 'done', result);
    }
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      sseEmit(res, 'error', { error: e.message });
    } else {
      sseEmit(res, 'error', { error: `Chapter generation error: ${e.message}` });
    }
  } finally {
    res.end();
  }
});

/**
 * POST /story/create/stream
 * Streaming variant of POST /story/create. Emits progress/token/done/error
 * SSE events while the outline is being generated.
 */
app.post('/story/create/stream', async (req, res) => {
  const { title, genre, tone, model, customPrompt, localizationStyle } = req.body;

  res.set('Content-Type', 'text/event-stream');
  res.set('Cache-Control', 'no-cache, no-transform');
  res.set('Connection', 'keep-alive');
  res.set('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const titleErr = validateStringField(title, 'title');
  if (titleErr) { sseEmit(res, 'error', { error: titleErr }); return res.end(); }
  const genreErr = validateStringField(genre, 'genre');
  if (genreErr) { sseEmit(res, 'error', { error: genreErr }); return res.end(); }
  const toneErr = validateStringField(tone, 'tone');
  if (toneErr) { sseEmit(res, 'error', { error: toneErr }); return res.end(); }

  const aiOptions = {};
  if (typeof model === 'string' && model.trim()) {
    aiOptions.model = model.trim();
  }
  const prompt = typeof customPrompt === 'string' ? customPrompt.trim() : '';
  const locStyle = typeof localizationStyle === 'string' ? localizationStyle.trim() : '';
  aiOptions.onPhase = (phase) => sseEmit(res, 'progress', { phase });
  aiOptions.onToken = (text) => { if (text) sseEmit(res, 'token', { text }); };

  try {
    const result = await story.create(title.trim(), genre.trim(), tone.trim(), aiOptions, prompt, locStyle);
    sseEmit(res, 'done', result);
  } catch (e) {
    sseEmit(res, 'error', { error: `Story generation error: ${e.message}` });
  } finally {
    res.end();
  }
});

/**
 * DELETE /story/:id/chapter/:chapterNumber
 * Deletes a specific chapter from an existing story.
 */
app.delete('/story/:id/chapter/:chapterNumber', async (req, res) => {
  const { id, chapterNumber: chapterStr } = req.params;
  const chapterNumber = parseInt(chapterStr, 10);

  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }

  if (!Number.isInteger(chapterNumber) || chapterNumber < 1) {
    return res.status(400).json({ error: 'Invalid chapter number.' });
  }

  try {
    const result = await story.deleteChapter(id, chapterNumber);
    return res.json(result);
  } catch (e) {
    if (e.message.startsWith('Story not found') || e.message.startsWith('Chapter')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: `Delete chapter error: ${e.message}` });
  }
});

/**
 * PATCH /story/:id/chapter/:num
 * Body: { "content": "updated chapter text with [speaker:X][emotion:X] tags" }
 * Replaces the content of a specific chapter in-place on disk.
 * Used by the Voice Transcript editor to save per-paragraph speaker/emotion changes.
 */
app.patch('/story/:id/chapter/:num', (req, res) => {
  const { id, num } = req.params;
  const chapterNumber = parseInt(num, 10);

  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }
  if (!Number.isInteger(chapterNumber) || chapterNumber < 1) {
    return res.status(400).json({ error: 'Invalid chapter number.' });
  }

  const { content } = req.body;
  const contentErr = validateStringField(content, 'content');
  if (contentErr) return res.status(400).json({ error: contentErr });

  try {
    const result = story.updateChapterContent(id, chapterNumber, content.trim());
    return res.json(result);
  } catch (e) {
    if (e.message.startsWith('Story not found') || e.message.startsWith('Chapter')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: `Update chapter error: ${e.message}` });
  }
});

/**
 * DELETE /story/:id
 * Permanently deletes an entire story and all its chapters from disk.
 * Also removes any TTS cache audio files that were pre-generated for this story.
 */
app.delete('/story/:id', (req, res) => {
  const { id } = req.params;
  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }
  try {
    // Remove TTS cache audio files recorded for this story during prebaking.
    // id is validated above via STORY_ID_RE, so it is safe to use in a path.
    const keysPath = path.join(TTS_CACHE_DIR, `${id}.cachekeys`);
    if (fs.existsSync(keysPath)) {
      const keys = fs.readFileSync(keysPath, 'utf8').split('\n').filter(Boolean);
      // SHA256_RE ensures each key is a safe 64-char hex digest before path use.
      for (const key of keys) {
        if (!SHA256_RE.test(key)) continue;
        const wavPath = path.join(TTS_CACHE_DIR, `${key}.wav`);
        try { if (fs.existsSync(wavPath)) fs.unlinkSync(wavPath); } catch { /* ignore */ }
      }
      try { fs.unlinkSync(keysPath); } catch { /* ignore */ }
    }

    const result = story.deleteStory(id);
    return res.json(result);
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: `Delete story error: ${e.message}` });
  }
});

/**
 * POST /story/:id/chapter/:num/tts-prebake
 * Body: { "voice_id": "", "speaking_rate": 15, "pitch_std": 45, "emotion_preset": "neutral" }
 * Starts a background job that synthesizes every sentence chunk of the chapter
 * and writes each WAV to the TTS cache.  Already-cached chunks are skipped.
 * Returns { jobId, total } immediately; poll GET /tts-prebake/:jobId for progress.
 */
app.post('/story/:id/chapter/:num/tts-prebake', (req, res) => {
  const { id, num } = req.params;
  const chapterNum = parseInt(num, 10);

  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }
  if (!Number.isInteger(chapterNum) || chapterNum < 1) {
    return res.status(400).json({ error: 'Invalid chapter number.' });
  }

  let storyData;
  try {
    storyData = story.get(id);
  } catch (e) {
    return res.status(404).json({ error: e.message });
  }

  const chapter = (storyData.chapters || []).find((c) => c.number === chapterNum);
  if (!chapter) {
    return res.status(404).json({ error: `Chapter ${chapterNum} not found in story ${id}.` });
  }

  const { voice_id, speaking_rate, pitch_std, emotion_preset } = req.body;
  const voiceId = typeof voice_id === 'string' ? voice_id.trim() : '';
  const emotionPreset = typeof emotion_preset === 'string' ? emotion_preset.trim() : '';

  // Build a character name → Zonos voice_id map from the story's RAG profiles
  // so that named character speakers are synthesized with their assigned voice.
  const charDocs = storyRag.listDocs(id, 'character');
  const characterVoiceMap = {};
  for (const c of charDocs) {
    if (c.name && c.voiceId) {
      characterVoiceMap[c.name] = c.voiceId;
    }
  }

  const jobId = startPrebakeJob(chapter.content, voiceId, speaking_rate, pitch_std, emotionPreset, id, characterVoiceMap);
  return res.json({ jobId, total: _prebakeJobs.get(jobId).total });
});

/**
 * GET /tts-prebake/:jobId
 * Poll the progress of a TTS prebake job.
 * Returns { total, done, errors, status } where status is 'running' | 'complete'.
 */
app.get('/tts-prebake/:jobId', (req, res) => {
  const job = _prebakeJobs.get(req.params.jobId);
  if (!job) {
    // Job not found – either completed and evicted, or invalid.  Return a
    // synthetic "complete" so the client stops polling.
    return res.json({ total: 0, done: 0, errors: 0, status: 'complete' });
  }
  return res.json({ total: job.total, done: job.done, errors: job.errors, status: job.status });
});

/**
 * GET /story/:id/chapter/:num/tts-download
 * Assembles cached TTS chunks for a chapter into a single audio file (MP3 for qwen, WAV for zonos).
 * Requires the chapter to have been synthesized/prebaked first (chunks must be in cache).
 */
app.get('/story/:id/chapter/:num/tts-download', async (req, res) => {
  const { id, num } = req.params;
  const chapterNum = parseInt(num, 10);
  if (!id || !STORY_ID_RE.test(id)) return res.status(400).json({ error: 'Invalid story ID format.' });
  if (!Number.isInteger(chapterNum) || chapterNum < 1) return res.status(400).json({ error: 'Invalid chapter number.' });
  let storyData;
  try { storyData = story.get(id); } catch (e) { return res.status(404).json({ error: e.message }); }
  const chapter = (storyData.chapters || []).find((c) => c.number === chapterNum);
  if (!chapter) return res.status(404).json({ error: `Chapter ${chapterNum} not found.` });

  const cfg = readTtsConfig();
  const engine = cfg.engine || 'zonos';
  const ext = ttsCacheExt(engine);
  const contentType = ttsContentType(engine);
  // Voice/emotion params from query (optional) — default to empty like prebake
  const voiceId = typeof req.query.voice_id === 'string' ? req.query.voice_id.trim() : '';
  const emotionPreset = typeof req.query.emotion_preset === 'string' ? req.query.emotion_preset.trim() : '';
  const speakingRate = req.query.speaking_rate !== undefined ? Number(req.query.speaking_rate) : undefined;
  const pitchStd = req.query.pitch_std !== undefined ? Number(req.query.pitch_std) : undefined;

  const charDocs = storyRag.listDocs(id, 'character');
  const characterVoiceMap = {};
  for (const c of charDocs) { if (c.name && c.voiceId) characterVoiceMap[c.name] = c.voiceId; }

  const chunks = splitIntoTTSChunksWithEmotion(chapter.content, emotionPreset || 'neutral');
  const files = [];
  const missing = [];
  for (const chunk of chunks) {
    const isGenericSpeaker = GENERIC_SPEAKERS.has(chunk.speaker);
    const effectiveVoiceId = (!isGenericSpeaker && characterVoiceMap[chunk.speaker]) ? characterVoiceMap[chunk.speaker] : voiceId;
    const key = ttsCacheKey(chunk.text, effectiveVoiceId, speakingRate, pitchStd, chunk.emotion, engine);
    const p = path.join(TTS_CACHE_DIR, `${key}${ext}`);
    if (fs.existsSync(p)) files.push(p);
    else missing.push(key);
  }
  if (!files.length) {
    return res.status(404).json({ error: 'No cached audio chunks found for this chapter. Generate/prebake chapter audio first.', missing: missing.length, total: chunks.length });
  }

  try {
    if (engine === 'qwen') {
      // MP3 frames (same encoding params) can be concatenated.
      const out = Buffer.concat(files.map((f) => fs.readFileSync(f)));
      res.set('Content-Type', 'audio/mpeg');
      res.set('Content-Length', String(out.length));
      res.set('Content-Disposition', `attachment; filename="story-${id}-chapter-${chapterNum}.mp3"`);
      res.set('X-TTS-Missing-Chunks', String(missing.length));
      return res.send(out);
    } else {
      // WAV: use ffmpeg to concatenate properly.
      const os = require('os');
      const { execFile } = require('child_process');
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pincerx-ch-'));
      const listPath = path.join(tmpDir, 'list.txt');
      const outPath = path.join(tmpDir, 'chapter.wav');
      fs.writeFileSync(listPath, files.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'));
      await new Promise((resolve, reject) => {
        execFile('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', outPath], { timeout: 120000 }, (err, _stdout, stderr) => {
          if (err) return reject(new Error(stderr || err.message));
          resolve();
        });
      });
      const out = fs.readFileSync(outPath);
      try { fs.unlinkSync(listPath); } catch {}
      try { fs.unlinkSync(outPath); } catch {}
      try { fs.rmdirSync(tmpDir); } catch {}
      res.set('Content-Type', 'audio/wav');
      res.set('Content-Length', String(out.length));
      res.set('Content-Disposition', `attachment; filename="story-${id}-chapter-${chapterNum}.wav"`);
      res.set('X-TTS-Missing-Chunks', String(missing.length));
      return res.send(out);
    }
  } catch (e) {
    return res.status(500).json({ error: `Failed to assemble chapter audio: ${e.message}`, missing: missing.length, total: chunks.length });
  }
});

// ─── Coherence Endpoints ────────────────────────────────────────────────────

/**
 * GET /story/:id/coherence/health
 * Get a quick health summary of the story's coherence state.
 * Checks character profile consistency and story structure.
 */
app.get('/story/:id/coherence/health', (req, res) => {
  const { id } = req.params;

  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }

  try {
    // Verify story exists
    story.get(id);
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: e.message });
  }

  // This is async but we need to handle it properly
  coherence.getStoryHealth(id)
    .then((health) => res.json(health))
    .catch((e) => res.status(502).json({ error: `Coherence check error: ${e.message}` }));
});

/**
 * POST /story/:id/coherence/check
 * Body: { "chapterContent": "...", "options": { "checkCharacters": true, "checkLore": true, "checkCausality": true } }
 * Check a chapter's coherence with established story elements.
 */
app.post('/story/:id/coherence/check', async (req, res) => {
  const { id } = req.params;
  const { chapterContent, options } = req.body;

  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }

  const contentErr = validateStringField(chapterContent, 'chapterContent');
  if (contentErr) return res.status(400).json({ error: contentErr });

  try {
    // Verify story exists
    story.get(id);
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: e.message });
  }

  try {
    const result = await coherence.checkChapter(id, chapterContent, options || {});
    return res.json(result);
  } catch (e) {
    return res.status(502).json({ error: `Coherence check error: ${e.message}` });
  }
});

/**
 * POST /story/:id/coherence/validate-character
 * Body: { "name": "...", "role": "...", "gender": "...", "personality": "...", "backstory": "..." }
 * Validate a character profile for internal consistency.
 */
app.post('/story/:id/coherence/validate-character', (req, res) => {
  const { id } = req.params;
  const { name, role, gender, personality, backstory } = req.body;

  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }

  try {
    // Verify story exists
    story.get(id);
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: e.message });
  }

  const character = { name, role, gender, personality, backstory };
  const result = coherence.validateCharacterProfile(character);
  return res.json(result);
});

/**
 * POST /story/:id/coherence/whatif
 * Body: { "question": "What if the hero turned evil?" }
 * Explore alternative story directions while staying grounded in established rules.
 */
app.post('/story/:id/coherence/whatif', async (req, res) => {
  const { id } = req.params;
  const { question } = req.body;

  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }

  const err = validateStringField(question, 'question');
  if (err) return res.status(400).json({ error: err });

  try {
    // Verify story exists
    story.get(id);
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: e.message });
  }

  try {
    const result = await coherence.whatIf(id, question.trim());
    return res.json(result);
  } catch (e) {
    return res.status(502).json({ error: `What-if analysis error: ${e.message}` });
  }
});

// ─── Reader Experience Endpoints ────────────────────────────────────────────

/**
 * GET /story/:id/experience/config
 * Returns the story's Reader Experience author-intent config, or the default
 * placeholder config when none has been set yet.
 */
app.get('/story/:id/experience/config', (req, res) => {
  const { id } = req.params;
  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }
  try {
    story.get(id);
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: e.message });
  }

  const config = storyRag.getExperienceConfig(id);
  return res.json({ config: config || experience.DEFAULT_CONFIG, configured: Boolean(config) });
});

/**
 * POST /story/:id/experience/config
 * Body: { "config": { "primary": "...", "secondary": "...", "intensity": "...", "pacing": "..." } }
 * Validates and stores the Reader Experience author-intent config for a story.
 */
app.post('/story/:id/experience/config', (req, res) => {
  const { id } = req.params;
  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }
  try {
    story.get(id);
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: e.message });
  }

  const { config } = req.body;
  const { valid, errors, normalized } = experience.validateConfig(config);
  if (!valid) {
    return res.status(400).json({ error: 'Invalid Reader Experience config: ' + errors.join(' ') });
  }

  storyRag.setExperienceConfig(id, normalized);
  return res.json({ config: normalized, configured: true });
});

/**
 * GET /story/:id/experience/state
 * Returns the full evolving Reader Experience state (currentState, reader
 * questions, knowledge management, trajectory, last objective/findings).
 */
app.get('/story/:id/experience/state', (req, res) => {
  const { id } = req.params;
  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }
  try {
    story.get(id);
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: e.message });
  }

  const state = storyRag.getExperienceState(id);
  return res.json({ state: state || null });
});

/**
 * POST /story/:id/experience/synthesize
 * Body: { "chapterNumber": N, "model": "..." }
 * Synthesise a Reader Experience objective for a chapter without generating
 * the chapter. Soft-fails (200 with synthesized:false) when no config is set
 * or the LLM is unreachable.
 */
app.post('/story/:id/experience/synthesize', async (req, res) => {
  const { id } = req.params;
  const { chapterNumber, model } = req.body;

  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }
  if (!Number.isInteger(chapterNumber) || chapterNumber < 1) {
    return res.status(400).json({ error: 'Request body must include a positive integer "chapterNumber".' });
  }
  try {
    story.get(id);
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: e.message });
  }

  const aiOptions = {};
  if (typeof model === 'string' && model.trim()) aiOptions.model = model.trim();

  try {
    const result = await experience.synthesizeObjective(id, chapterNumber, aiOptions);
    return res.json(result);
  } catch (e) {
    return res.status(502).json({ error: `Reader Experience synthesis error: ${e.message}` });
  }
});

/**
 * POST /story/:id/experience/analyze
 * Body: { "chapterNumber": N, "chapterContent": "...", "objective": {...}, "model": "..." }
 * Analyse an existing chapter against a Reader Experience objective.
 * Soft-fails (200 with analyzed:false) when the LLM is unreachable.
 */
app.post('/story/:id/experience/analyze', async (req, res) => {
  const { id } = req.params;
  const { chapterNumber, chapterContent, objective, model } = req.body;

  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }
  if (!Number.isInteger(chapterNumber) || chapterNumber < 1) {
    return res.status(400).json({ error: 'Request body must include a positive integer "chapterNumber".' });
  }
  const contentErr = validateStringField(chapterContent, 'chapterContent');
  if (contentErr) return res.status(400).json({ error: contentErr });
  if (!objective || typeof objective !== 'object') {
    return res.status(400).json({ error: 'Request body must include an "objective" object.' });
  }
  try {
    story.get(id);
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: e.message });
  }

  const aiOptions = {};
  if (typeof model === 'string' && model.trim()) aiOptions.model = model.trim();

  try {
    const result = await experience.analyzeChapter(id, chapterNumber, chapterContent, objective, aiOptions);
    return res.json(result);
  } catch (e) {
    return res.status(502).json({ error: `Reader Experience analysis error: ${e.message}` });
  }
});

// ─── Name & Place Localization Endpoints ────────────────────────────────────

/**
 * GET /story/:id/localization/config
 * Returns the story's Name & Place Localization config (style), or the default
 * placeholder config when none has been set yet.
 */
app.get('/story/:id/localization/config', (req, res) => {
  const { id } = req.params;
  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }
  try {
    story.get(id);
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: e.message });
  }

  const config = storyRag.getLocalizationConfig(id);
  return res.json({ config: config || localization.DEFAULT_CONFIG, configured: Boolean(config) });
});

/**
 * POST /story/:id/localization/config
 * Body: { "style": "original" | "english" | "english_distinctive" | "custom" }
 * Validates and stores the Name & Place Localization config for a story.
 * Preserves any existing canonical entity mappings.
 */
app.post('/story/:id/localization/config', (req, res) => {
  const { id } = req.params;
  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }
  try {
    story.get(id);
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: e.message });
  }

  const { style } = (req.body && req.body.config) ? req.body.config : (req.body || {});
  const { valid, errors, normalized } = localization.validateConfig({ style });
  if (!valid) {
    return res.status(400).json({ error: 'Invalid localization config: ' + errors.join(' ') });
  }

  storyRag.setLocalizationConfig(id, normalized);
  return res.json({ config: normalized, configured: true });
});

/**
 * GET /story/:id/localization/map
 * Returns the canonical entity mappings array for a story ([] when none).
 */
app.get('/story/:id/localization/map', (req, res) => {
  const { id } = req.params;
  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }
  try {
    story.get(id);
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: e.message });
  }

  const config = storyRag.getLocalizationConfig(id);
  return res.json({
    config: config || localization.DEFAULT_CONFIG,
    entities: storyRag.getEntityMap(id),
    active: localization.isActive(id),
  });
});

/**
 * POST /story/:id/localization/map
 * Body: { "entityType": "...", "sourceName": "...", "canonicalName": "...",
 *         "userApproved"?: boolean, "locked"?: boolean }
 * Add or update a single canonical mapping. Used for author overrides — when
 * userApproved/locked is true the mapping becomes authoritative and the system
 * will not silently change it. Prevents duplicate canonical names.
 */
app.post('/story/:id/localization/map', (req, res) => {
  const { id } = req.params;
  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }
  try {
    story.get(id);
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: e.message });
  }

  const { entityType, sourceName, canonicalName, userApproved, locked } = req.body || {};
  if (typeof sourceName !== 'string' || !sourceName.trim()) {
    return res.status(400).json({ error: 'Request body must include a non-empty "sourceName" string.' });
  }
  if (typeof canonicalName !== 'string' || !canonicalName.trim()) {
    return res.status(400).json({ error: 'Request body must include a non-empty "canonicalName" string.' });
  }

  try {
    const { entity, created } = localization.addOrUpdateMapping(id, {
      entityType: typeof entityType === 'string' ? entityType.trim() : 'character',
      sourceName: sourceName.trim(),
      canonicalName: canonicalName.trim(),
      userApproved: userApproved === true,
      locked: locked === true,
    });
    return res.status(created ? 201 : 200).json({ entity, created });
  } catch (e) {
    return res.status(409).json({ error: e.message });
  }
});

/**
 * DELETE /story/:id/localization/map/:entityId
 * Remove a canonical mapping by entity id.
 */
app.delete('/story/:id/localization/map/:entityId', (req, res) => {
  const { id, entityId } = req.params;
  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }
  try {
    story.get(id);
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: e.message });
  }

  const removed = localization.removeMapping(id, entityId);
  if (!removed) return res.status(404).json({ error: 'Mapping not found.' });
  return res.json({ removed: true });
});

/**
 * POST /story/:id/localize
 * Body: { "model"?: "..." }
 * The explicit "Localize Story Names" operation for an existing story. Scans
 * existing story knowledge, identifies unmapped characters/places/organizations,
 * and assigns canonical names via a single LLM call. Does NOT rewrite
 * historical chapters — only future generation context is updated. Soft-fails
 * (200 with localized:false) when localization is inactive or the LLM is
 * unreachable.
 */
app.post('/story/:id/localize', async (req, res) => {
  const { id } = req.params;
  const { model } = req.body || {};
  if (!id || !STORY_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid story ID format.' });
  }
  try {
    story.get(id);
  } catch (e) {
    if (e.message.startsWith('Story not found')) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: e.message });
  }

  const aiOptions = {};
  if (typeof model === 'string' && model.trim()) aiOptions.model = model.trim();

  try {
    const result = await localization.localizeStory(id, aiOptions);
    return res.json(result);
  } catch (e) {
    return res.status(502).json({ error: `Localization error: ${e.message}` });
  }
});

if (require.main === module) {
  app.listen(PORT, HOST, async () => {
    console.log(`PincerX API running on http://${HOST}:${PORT}`);

    // Validate configured AI model against available models at startup.
    try {
      let stored = {};
      try {
        if (fs.existsSync(CONFIG_PATH)) {
          stored = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
        }
      } catch { /* ignore corrupt config */ }

      const baseUrl = stored.baseUrl || process.env.AI_BASE_URL || 'http://host.docker.internal:11434';
      const configuredModel = stored.model || process.env.AI_MODEL || 'llama3';
      const models = await ai.listModels({ baseUrl });

      if (models.length > 0 && !models.includes(configuredModel)) {
        console.warn(`[AI] Configured model "${configuredModel}" not found in available models list. Available: ${models.join(', ')}`);
      }
    } catch (e) {
      console.error('[AI] Could not validate model on startup:', e.message);
    }
  });
}

module.exports = app;
