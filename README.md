# Mira — Virtual Girlfriend Desktop Companion

A free, fully local TTS (text-to-speech) powered VRoid (`.vrm`) avatar desktop companion built with Electron + TypeScript + Three.js + `@pixiv/three-vrm`, with an `edge-tts` FastAPI sidecar for Hindi/Hinglish female voice synthesis (`hi-IN-SwaraNeural`).

## Tech Stack

| Layer | Tech |
|-------|------|
| Shell | Electron 34 |
| Language | TypeScript |
| Build | Vite + `tsc` |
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

## Project Structure

```
mira/
├── tts_server.py          # FastAPI edge-tts sidecar (127.0.0.1:8765, POST /api/speak)
├── run_mira.py            # Launcher: builds, starts sidecar, launches Electron
├── package.json           # Node deps & scripts
├── .env                   # API keys (NOT committed — create from .env.example)
├── .env.example           # Example env template
├── .gitignore             # excludes .env, node_modules, dist, *.vrm
├── assets/avatar.vrm      # VRoid avatar (runtime copy of Mira.vrm)
├── Mira.vrm               # Source VRM file
├── src/
│   ├── main/              # Electron main process
│   │   ├── index.ts       # App wiring (llm/stt/tts/memory/tools/orchestrator)
│   │   ├── config.ts      # Zod config schema (.env)
│   │   ├── orchestrator.ts# Turn state machine (listen -> transcribe -> think -> speak)
│   │   └── llm/           # Providers + system prompt
│   ├── renderer/          # Electron renderer (UI + avatar + audio)
│   │   ├── main.ts        # Renderer entry; wires IPC -> AudioPlayer/AvatarStage/MicRecorder
│   │   ├── audio.ts       # AudioPlayer: AudioContext/AnalyserNode playback
│   │   ├── avatar.ts      # AvatarStage: Three.js + VRM lip-sync
│   │   ├── index.html     # UI + inline CSS
│   │   └── mic.ts         # MicRecorder: MediaRecorder + VAD
│   ├── voice/
│   │   ├── tts.ts         # EdgeTts: proxies to FastAPI sidecar POST /api/speak
│   │   ├── speech.ts      # SpeechPipeline: ordered synthesis + playback
│   │   ├── sentence.ts    # SentenceSplitter: splits LLM stream into utterances
│   │   └── stt.ts         # STT provider
│   ├── shared/ipc.ts      # IPC event types
│   ├── memory/            # better-sqlite3 store
│   └── tools/             # Tool registry (youtube, vision, system)
├── dist/                  # Build output (not committed)
├── node_modules/          # npm deps (not committed)
└── dist/                  # Vite build output (not committed)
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
npm run dev   # Vite + Electron
```

### Build only
```powershell
npm run build
```

## Controls

- Hold **Ctrl+Space** (or click Mic / type in chat bar) to speak to Mira
- **Ctrl+Alt+M**: toggle click-through
- **Ctrl+Alt+Q**: quit

## Key Files Changed (this TTS replacement)

| File | Change |
|------|--------|
| `tts_server.py` | FastAPI sidecar, `POST /api/speak`, `edge_tts.Communicate(voice="hi-IN-SwaraNeural")` |
| `src/voice/tts.ts` | Proxies renderer to sidecar |
| `src/main/config.ts` | `TTS_VOICE` default → `hi-IN-SwaraNeural` |
| `src/main/llm/prompt.ts` | Short Hinglish replies, Devanagari + Latin, natural pauses |
| `src/renderer/audio.ts` | Stop overlapping audio before new reply |
| `src/renderer/avatar.ts` | `AnalyserNode` → VRM `aa`/`oh`/`ih`, reset to `0` on end/error |
| `.gitignore` | Exclude `.env`, `node_modules`, `dist`, `*.vrm` |

## Verification

Tested `POST /api/speak` with `"अरे सुनो, आज dinner में क्या खाया तुमने?"`:
- Status `200`, `content-type: audio/mpeg`, 24768 bytes, valid MP3 header (`fff364c4`)
- Markdown/emoji-only input → `400 {"detail":"Text is empty after speech cleanup."}`

## License

MIT
