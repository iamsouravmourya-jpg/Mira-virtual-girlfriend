# Mira — Virtual Girlfriend Desktop Companion

A free, fully local TTS-powered VRoid (`.vrm`) avatar desktop companion built with Electron + TypeScript + Three.js + `@pixiv/three-vrm`, with an `edge-tts` FastAPI sidecar for Hindi/Hinglish female voice synthesis (`hi-IN-SwaraNeural`).

## Tech Stack

| Layer | Tech |
|-------|------|
| Shell | Electron |
| Language | TypeScript |
| Build | Vite + `esbuild` + `tsc` |
| 3D Avatar | Three.js + `@pixiv/three-vrm` (VRM 1.0), auto-framed full-portrait camera |
| TTS | `edge-tts` (Python FastAPI sidecar, `hi-IN-SwaraNeural`) + Node `msedge-tts` for browser mode |
| STT | Groq Whisper (`whisper-large-v3-turbo`) or local faster-whisper |
| LLM | Groq primary → Gemini automatic fallback → built-in local Hinglish replies |
| Memory | Portable JSON store (`data/memory.json` server-side, Electron `userData`), no native modules |
| UI | Vanilla HTML/CSS/TS glassmorphism overlay (no React/Vue) |

## Features

- **Free TTS** — `edge-tts` sidecar, no API keys, no paid providers.
- **Hindi/Hinglish female voice** — `hi-IN-SwaraNeural`, default rate `-4%`, pitch `+3Hz`.
- **VRoid lip-sync** — Web Audio API `AnalyserNode` drives VRM mouth expressions (`aa`/`oh`/`ih`) with idle decay.
- **No overlapping voices** — playback stops/cleans up before a new reply starts.
- **Speech-text cleanup** — markdown, code blocks, URLs, emojis, and control characters stripped before synthesis.
- **Provider fallback chain** — Groq → Gemini → canned local Hinglish replies; a provider is retried elsewhere on missing model, HTTP 401/404/429/5xx, timeout, or empty stream. Partial replies are never duplicated across providers.
- **Auto-framed VRM** — bounding-box + head/hips bone framing keeps the full portrait in frame at every window size.
- **Glass overlay UI** — floating status bar (state pill, provider badge, click-through indicator), subtitle bubble, and bottom chat dock; empty space stays non-blocking.
- **Local-first** — runs entirely on your machine; only LLM/STT calls go to an API.

## Project Structure

```
mira/
├── tts_server.py          # FastAPI edge-tts sidecar (127.0.0.1:8765, POST /api/speak)
├── run_mira.py            # Launcher: installs deps, builds, starts sidecar, launches Electron
├── server.ts              # Node/Express dev server (Vite middleware in dev)
├── package.json           # Node deps & scripts
├── bun.lock               # Bun lockfile
├── package-lock.json      # npm lockfile
├── .env                   # API keys (NOT committed — create from .env.example)
├── .env.example           # Example env template
├── .gitignore             # excludes .env, node_modules, dist, *.vrm, logs
├── tsconfig.node.json     # Node/TypeScript config
├── tsconfig.renderer.json # Renderer/TypeScript config
├── vite.config.ts         # Vite build config
├── metadata.json          # App metadata
├── Mira.vrm               # Source VRM avatar file
├── assets/                # Avatar + scene images (runtime)
│   ├── avatar.vrm         # Runtime copy of Mira.vrm
│   ├── mira_full_*.jpg    # Avatar expression frames
│   └── scene_*.jpg        # Background scenes
├── data/                  # Local memory store
│   └── memory.json
├── public/                # Public assets
│   └── assets/aistudio/
├── dist/                  # Build output (not committed)
├── node_modules/          # npm deps (not committed)
└── src/
    ├── main/              # Electron main process
    │   ├── index.ts       # App wiring (llm/stt/tts/memory/tools/orchestrator)
    │   ├── config.ts      # Zod config schema (.env)
    │   ├── orchestrator.ts# Turn state machine (listen -> transcribe -> think -> speak)
    │   ├── window.ts      # BrowserWindow: work-area sizing/DPI clamps, transparent frameless overlay, click-through
    │   ├── preload.ts     # Preload script (contextBridge IPC)
    │   ├── hotkeys.ts     # Global hotkeys (Ctrl+Space, Ctrl+Alt+M, Ctrl+Alt+Q)
    │   ├── confirm.ts     # Confirmation dialogs
    │   └── llm/           # LLM providers + system prompt
    │       ├── index.ts   # LLM provider chain (Groq → Gemini → local) with timeouts + secret redaction
    │       ├── prompt.ts  # System prompt (Hinglish)
    │       ├── types.ts   # LLM types
    │       ├── openai.ts  # OpenAI-compatible provider (Groq)
    │       ├── gemini.ts  # Gemini provider
    │       ├── local.ts   # Offline canned Hinglish replies (terminal fallback)
    │       └── sse.ts     # Robust SSE streaming helper
    ├── renderer/          # Electron renderer (UI + avatar + audio)
    │   ├── main.ts        # Renderer entry; wires IPC -> AudioPlayer/AvatarStage/MicRecorder
    │   ├── index.html     # UI + inline CSS
    │   ├── audio.ts       # AudioPlayer: AudioContext/AnalyserNode playback
    │   ├── avatar.ts      # AvatarStage: Three.js + VRM lip-sync
    │   ├── mic.ts         # MicRecorder: MediaRecorder + VAD
    │   ├── voice-queue.ts # Voice playback queue (no overlapping)
    │   └── web-bridge.ts  # Web bridge for renderer <-> main IPC
    ├── voice/             # Voice pipeline
    │   ├── tts.ts         # EdgeTts: proxies to FastAPI sidecar POST /api/speak
    │   ├── speech.ts      # SpeechPipeline: ordered synthesis + playback
    │   ├── sentence.ts    # SentenceSplitter: splits LLM stream into utterances
    │   └── stt.ts         # STT provider
    ├── shared/            # Shared types
    │   └── ipc.ts         # IPC event types
    ├── memory/            # portable JSON-backed memory store
    │   ├── store.ts       # MemoryStore: CRUD + token-overlap search (no native deps)
    │   ├── extractor.ts   # Memory extraction from conversation
    │   └── retrieve.ts    # Memory retrieval
    └── tools/             # Tool registry
        ├── registry.ts    # Tool registry
        ├── definitions.ts # Tool definitions (Zod schemas)
        ├── system.ts      # System tools
        ├── vision.ts      # Vision tools
        └── youtube.ts     # YouTube tools
```

## TTS Endpoint (`POST /api/speak`)

Hosted by the local FastAPI sidecar at `http://127.0.0.1:8765/api/speak`.

**Request:**
```json
{
  "text": "अरे सुनो, आज dinner में क्या खाया तुमने?",
  "rate": "-4%",
  "pitch": "+3Hz"
}
```

**Response:** `audio/mpeg` MP3 bytes (in-memory, no temp files).

**Errors:**
- `400` — text is empty after cleanup (markdown/URLs/emojis removed)
- `502` — edge-tts synthesis failed

**Voice:** `hi-IN-SwaraNeural` (fixed). Default rate `-4%`, pitch `+3Hz`.

## Setup & Run

### Prerequisites
- Node.js (for `npm`, Electron)
- Python 3.12+ (for the edge-tts sidecar)

### Python deps (sidecar)
```powershell
pip install edge-tts fastapi uvicorn pydantic
```

### Install & run
```powershell
# Clone
git clone https://github.com/iamsouravmourya-jpg/Mira-virtual-girlfriend.git
cd Mira-virtual-girlfriend

# Create .env from template (add your LLM API keys)
copy .env.example .env

# Launch (installs npm deps, builds, starts TTS sidecar on 8765, waits for health, launches Electron, cleans up on exit)
python run_mira.py
```

### Dev mode
```powershell
npm run dev   # esbuild server + Vite middleware
```

### Build only
```powershell
npm run build   # Vite build + esbuild server bundle + typecheck
```

### Scripts
| Script | Description |
|--------|-------------|
| `npm run dev` | Bundle server with esbuild and run with Vite middleware |
| `npm run build` | Vite production build + esbuild server bundle + typecheck |
| `npm run start` | Production: bundle server and run with NODE_ENV=production |
| `npm run typecheck` | Type-check Node and renderer configs |

## Controls

- Hold **Ctrl+Space** (or click Mic / type in the chat dock) to talk to Mira
- **Ctrl+Alt+M**: toggle click-through (the overlay ignores the mouse except over its glass controls)
- **Esc**: stop the current reply and playback
- **Ctrl+Alt+Q**: quit (desktop app)

## Environment Variables

Copy `.env.example` to `.env` and fill in your API keys. You may set **both** `GROQ_API_KEY` and `GEMINI_API_KEY` at the same time — `LLM_PROVIDER` picks the primary and the other provider becomes the automatic fallback. Model overrides (`GROQ_MODEL`, `GEMINI_MODEL`, `LLM_MODEL`, `VISION_MODEL`, `UTILITY_MODEL`) are optional; safe active-model defaults are baked in. Without any keys, Mira still answers with built-in local Hinglish replies.

`.env` is loaded relative to the resolved repo root, so launching from the repo root, `dist/`, or `run_mira.py` all work identically.

## License

MIT