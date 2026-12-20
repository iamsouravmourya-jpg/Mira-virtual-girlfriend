# Mira — Virtual Girlfriend Desktop Companion

A free, fully local TTS-powered VRoid (`.vrm`) avatar desktop companion built with Electron + TypeScript + Three.js + `@pixiv/three-vrm`, with an `edge-tts` FastAPI sidecar for Hindi/Hinglish female voice synthesis (`hi-IN-SwaraNeural`).

## Tech Stack

| Layer | Tech |
|-------|------|
| Shell | Electron |
| Language | TypeScript |
| Build | Vite + `esbuild` + `tsc` |
| 3D Avatar | Three.js + `@pixiv/three-vrm` (VRM 1.0) |
| TTS | `edge-tts` (Python FastAPI sidecar, `hi-IN-SwaraNeural`) |
| STT | Groq Whisper or local faster-whisper |
| LLM | Groq / Gemini (OpenAI-compatible) |
| Memory | better-sqlite3 (SQLite + FTS5) |
| UI | Vanilla JS/TS (no React/Vue) |

## Features

- **Completely free TTS** — `edge-tts` sidecar, no API keys, no paid providers, no fallbacks.
- **Hindi/Hinglish female voice** — `hi-IN-SwaraNeural`, default rate `-4%`, pitch `+3Hz`.
- **VRoid lip-sync** — Web Audio API `AnalyserNode` drives VRM mouth expressions (`aa`/`oh`/`ih`) in real time.
- **No overlapping voices** — playback stops/cleans up before a new reply starts.
- **Speech-text cleanup** — markdown, code blocks, URLs, and emojis stripped before synthesis.
- **Natural Hinglish LLM prompt** — short (1–2 line) replies, Devanagari Hindi + Latin English, natural `,`/`...` pauses.
- **Local-first** — runs entirely on your machine; only LLM calls go to an API.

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
    │   ├── window.ts      # BrowserWindow creation & management
    │   ├── preload.ts     # Preload script (contextBridge IPC)
    │   ├── hotkeys.ts     # Global hotkeys (Ctrl+Space, Ctrl+Alt+M, Ctrl+Alt+Q)
    │   ├── confirm.ts     # Confirmation dialogs
    │   └── llm/           # LLM providers + system prompt
    │       ├── index.ts   # LLM provider factory
    │       ├── prompt.ts  # System prompt (Hinglish)
    │       ├── types.ts   # LLM types
    │       ├── openai.ts  # OpenAI-compatible provider
    │       ├── gemini.ts  # Gemini provider
    │       └── sse.ts     # SSE streaming helper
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
    ├── memory/            # better-sqlite3 store
    │   ├── store.ts       # MemoryStore: CRUD + FTS5 search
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

# Launch (installs npm deps, builds, starts TTS sidecar on 8765, launches Electron)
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

- Hold **Ctrl+Space** (or click Mic / type in chat bar) to speak to Mira
- **Ctrl+Alt+M**: toggle click-through
- **Ctrl+Alt+Q**: quit

## Environment Variables

Copy `.env.example` to `.env` and fill in your LLM API keys. The app works with local Hinglish replies even without API keys.

## License

MIT