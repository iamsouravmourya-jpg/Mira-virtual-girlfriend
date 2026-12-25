# Ammu — Local-First Windows 11 Autonomous OS Intelligence

**Ammu** is a self-aware, local-first **Windows 11 Autonomous OS Intelligence** built for **Sourav Sir**. Designed as a unified single-brain desktop runtime, Ammu combines native Windows UI Automation, sub-50ms local SQLite FTS5 search, a Civic-Sense zero-trust path & network firewall, a three-layer checkpointed SQLite brain with background subagent DAG execution (cleanly portable to **ShadRox IDE** via `src/core/`), a headless WWW knowledge engine, and an epoch-safe Hinglish voice pipeline.

---

## Architecture

```
┌──────────────────────────────────────────────────────────────────────────────┐
│                                 run_ammu.py                                  │
│         Ephemeral AMMU_LAUNCH_TOKEN  •  PID-Verified Health Handshakes       │
└───────────────────┬───────────────────────────────────────┬──────────────────┘
                    │                                       │
                    ▼                                       ▼
┌───────────────────────────────────────┐   ┌──────────────────────────────────┐
│        Electron Main (Single Brain)   │   │   voice_sidecar.py (127.0.0.1)   │
│  • Overlay Window & Lockdown          │◄──┤  • Port 8765 (AMMU_TTS_PORT)     │
│  • Civic-Sense Firewall & Env Scrub   │   │  • edge-tts (12s timeout, sem=4) │
│  • ProcessSupervisor Watchdog (3s)    │   │  • Piper ONNX / Win SAPI fallback│
│  • AudioFsm (Monotonic Epoch Guard)   │   │  • /api/wake-check (OWW + VAD)   │
│  • Self-Awareness Telemetry           │   └──────────────────────────────────┘
│  • ToolRegistry + Pooled Browser/CDP  │
└───────┬───────────────────┬───────────┘   ┌──────────────────────────────────┐
        │                   │               │    server.ts (127.0.0.1:3000)    │
        │ Named Pipe        │ Port Calls    │  • Asset-only in Electron mode   │
        │ JSON-RPC 2.0      │               │  • Full web_preview fallback     │
        ▼                   ▼               │  • Bearer AMMU_LAUNCH_TOKEN auth │
┌──────────────────┐ ┌─────────────────────────────────────────────────────────┐
│ Ammu.WinHost.exe │ │         src/core/  (Zero Electron — ShadRox Ready)      │
│  (.NET 8 Self-   │ │  • ports.ts (Storage/Llm/Capability/Approval/EventSink) │
│   Contained EXE) │ │  • BrainDb (WAL SQLite, busy_timeout=5000, FTS5)        │
│  • Job Object    │ │    ├─ Layer 1: Working Task DAG (checkpoint + recovery) │
│    KILL_ON_CLOSE │ │    ├─ Layer 2: FailureMemory & UIA/DOM selector_memory  │
│  • WinEventHook  │ │    └─ Layer 3: KnowledgeGraph + kg_fts + TTL web cache  │
│  • IUIAutomation │ │  • DagStore & DagScheduler (6 scoped worker roles)      │
│  • SendInput     │ │  • Headless WWW Knowledge Engine (src/core/www/)        │
│    Unicode       │ │    ├─ net-guard.ts (DNS-pinned HTTP, hop-by-hop SSRF)   │
│  • Everything64  │ │    ├─ markdown.ts (HTML → Markdown + untrusted fences)  │
│    + fs fallback │ │    └─ knowledge-engine.ts (Tavily/Brave/CSE/SearXNG/DDG)│
└──────────────────┘ └─────────────────────────────────────────────────────────┘
```

---

## Core Capabilities

- **True Windows 11 OS Control (`Ammu.WinHost.exe`)**:
  - Persistent length-prefixed JSON-RPC 2.0 Named Pipe (`\\.\pipe\ammu-win11-<pid>`).
  - Windows Job Object (`KILL_ON_JOB_CLOSE`) so zero orphaned sidecars survive exit.
  - Real-time `SetWinEventHook` focus tracking (`os:focus_changed`), DPI-aware `IUIAutomation` tree walking & pattern invocation (`Invoke`, `Value`, `Toggle`, `Scroll`, `click_center`), zero-clipboard `SendInput` Unicode typing (Hindi/Devanagari/emojis), and `Everything64.dll` P/Invoke with graceful directory-walk fallback.
- **Sub-50ms Authorized Workspace Search (`WorkspaceIndexer`)**:
  - `better-sqlite3` WAL-mode FTS5 index (`unicode61 tokenchars '_-.'`) watching only `authorizedRoots` and strictly skipping hard-denied secrets.
- **3-Layer SQLite Brain & Subagent DAG Engine (`src/core/`)**:
  - **ShadRox IDE Portability**: `src/core/` contains zero `electron` or `node:child_process` imports (enforced by `tsconfig.core.json`).
  - **Layer 1 (Working Task DAG)**: Checkpointed multi-step background workflows with crash recovery (`recoverInterrupted()`).
  - **Layer 2 (Episodic Failure & Selector Memory)**: Tracks failure lessons and ranks reliable UIA/DOM selectors (`selector_memory`).
  - **Layer 3 (Knowledge Graph + TTL Web Cache)**: Entities, relations, FTS5 recall, legacy `memory.json` auto-migration, and TTL-aware caching for external web facts (`static` = 30 days, `live` = 20 minutes).
- **Headless WWW Knowledge Engine (`src/core/www/` & `src/tools/web.ts`)**:
  - Instant background access to past, current, and ongoing real-world knowledge (`web_search_knowledge`, `fetch_clean_markdown`) without launching visible browsers.
  - Multi-adapter fallback chain: **Tavily → Brave Search → Google CSE → SearXNG → DuckDuckGo HTML** (zero-key default).
  - Clean HTML-to-Markdown extraction wrapped strictly inside `[[UNTRUSTED_WEB_DATA_BEGIN]] ... [[UNTRUSTED_WEB_DATA_END]]` fences.
- **Epoch-Safe Voice Pipeline (`AudioFsm` + `voice_sidecar.py`)**:
  - Monotonic `epoch` prevents stale playback-ended events or uncancelled timers from reopening the mic during barge-in or new utterances.
  - `edge-tts` (`hi-IN-SwaraNeural`) with 12s timeout & concurrency semaphore, falling back to local Piper ONNX or Windows SAPI OneCore.
  - Optional OpenWakeWord (`assets/wake/ammu.onnx`) and opt-in Silero VAD (`AMMU_ENABLE_SILERO=1`) with instant acoustic energy fallback when models aren't installed yet.
- **Single-Brain HUD**:
  - Top bar with live state pill, active LLM badge (`Groq + Gemini`), click-through indicator, and scene selector (`Terrace`, `Garden`, `Room`, `Desk`).
  - Side sheet with **Chat**, **Tasks** (live background DAG nodes & cancel button), and **System** (CPU/RAM, self-awareness telemetry, authorized roots, avatar actions, and activity log).
  - Multi-scope **Civic-Sense Elevation Modal** (`Allow Once`, `This Session`, `Add Permanent Root`, `Deny`).

---

## Civic-Sense Firewall & Security Guarantees

1. **Loopback-Only Ephemeral Auth**: `server.ts` binds strictly to `127.0.0.1`. `run_ammu.py` generates a per-launch `AMMU_LAUNCH_TOKEN` verified with constant-time comparison and PID handshakes on `/api/health` and `/health`.
2. **Canonical Path Confinement**: Strips `\\?\` extended prefixes, rejects NTFS Alternate Data Streams (`file.txt:stream`), resolves the deepest existing ancestor via `fs.realpathSync.native()` to defeat symlinks/junctions/TOCTOU races, and passes only the resolved canonical path to `shell.trashItem`.
3. **Immutable Hard-Denylist**: Blocks `.env*`, `.pem`, `.key`, `.pfx`, `.p12`, `.kdbx`, `.ppk`, `.ssh`, `.aws`, `.gnupg`, `.kube`, Chrome/Edge `User Data`, Firefox profiles, `NTUSER.DAT`, and `C:\Windows` even inside authorized folders.
4. **DNS-Pinned SSRF Protection**: Every outbound HTTP request validates scheme (`http:`/`https:` only), blocks trailing-dot/hex/octal/integer obfuscated hosts and private/loopback/link-local/CGNAT/metadata IPs, pins the socket directly to the verified IP, and re-validates every manual redirect hop (max 5).
5. **Prompt-Injection Fencing & Child Env Scrubbing**: Untrusted web content is sanitized and fenced inside `[[UNTRUSTED_WEB_DATA_BEGIN]] ... [[UNTRUSTED_WEB_DATA_END]]`. Child processes receive `scrubEnv()` stripping API keys and `*_SECRET`/`*_TOKEN` variables.
6. **Electron Lockdown**: `will-navigate` and `setWindowOpenHandler` block unintended navigation and popups.

---

## RepoMap (Project Structure & How Everything Connects)

```text
.
├── run_ammu.py                    # One-command launcher (builds, starts voice + server + Electron)
├── voice_sidecar.py               # FastAPI local voice server (:8765 — edge-tts / Piper / SAPI / wake check)
├── server.ts                      # Express server (:3000 — asset-only in Electron mode, full web preview)
├── vite.config.ts                 # Vite config for src/renderer/ (publicDir = assets/, outDir = dist/renderer/)
├── tsconfig.{core,node,renderer}.json  # Split TS configs (core proves zero Electron/child_process imports)
├── package.json                   # Scripts & dependencies
├── .env.example                   # Environment template (copy to .env)
├── DEMAND.md                      # Historical architecture audit & engineering requirements
├── README.md                      # This manual & RepoMap
├── native/
│   └── win11-host/
│       ├── Ammu.WinHost.csproj    # .NET 8 self-contained single-file EXE config (CoreCLR COM enabled)
│       └── Program.cs             # Named-pipe JSON-RPC host: Job Object, WinEventHook, UIA, SendInput, Everything
├── src/
│   ├── core/                      # ★ Portable brain (zero Electron/child_process — ShadRox IDE ready)
│   │   ├── ports.ts               # Dependency-injected interfaces (LLM, Storage, Capability, Approval, Events)
│   │   ├── memory/
│   │   │   ├── db.ts              # WAL SQLite connection (busy_timeout=5000), schema, migrations, checkpointing
│   │   │   ├── failure-memory.ts  # Layer 2: episodic turns, failure lessons & UIA/DOM selector ranking
│   │   │   └── knowledge-graph.ts # Layer 3: facts, FTS5 BM25 recall, entities/relations & TTL web cache
│   │   ├── orchestrator/
│   │   │   ├── dag-store.ts       # Layer 1: persisted task DAGs, nodes & crash recovery (recoverInterrupted)
│   │   │   ├── scheduler.ts       # Background DAG runner with dependency resolution & parallel worker pool
│   │   │   └── workers.ts         # Scoped tool allowlists & system hints for 6 worker roles
│   │   └── www/
│   │       ├── net-guard.ts       # DNS-pinned HTTP/HTTPS GET with hop-by-hop private/loopback IP blocking
│   │       ├── markdown.ts        # HTML → clean Markdown + [[UNTRUSTED_WEB_DATA]] prompt-injection fences
│   │       └── knowledge-engine.ts# Multi-adapter headless search (Tavily/Brave/CSE/SearXNG/DDG) + KG TTL cache
│   ├── main/                      # Electron Main process (single-brain OS authority)
│   │   ├── index.ts               # App bootstrap: wires brain, firewall, watchdog, WinHost, IPC, hotkeys & shutdown
│   │   ├── window.ts              # Transparent overlay BrowserWindow, click-through & navigation lockdown
│   │   ├── preload.ts             # Safe contextBridge exposing window.mira IPC API to renderer
│   │   ├── config.ts              # Loads & validates .env configuration + paths
│   │   ├── confirm.ts             # Pending approval queue for Civic-Sense elevation modal
│   │   ├── hotkeys.ts             # Global shortcuts (Ctrl+Space PTT, Ctrl+Alt+M click-through, Esc, Ctrl+Alt+Q)
│   │   ├── orchestrator.ts        # Foreground chat/tool loop + barge-in & voice streaming coordinator
│   │   ├── llm/
│   │   │   ├── types.ts           # Shared ChatMessage, ToolCall, ToolSpec, LlmEvent, LlmProvider types
│   │   │   ├── index.ts           # Provider stack builder (Groq/Gemini/OpenAI-compat + fallback + key redaction)
│   │   │   ├── gemini.ts          # Gemini API streaming + vision adapter
│   │   │   ├── openai.ts          # OpenAI-compatible (Groq/Ollama/vLLM) streaming adapter
│   │   │   ├── local.ts           # Zero-key offline Hinglish responder & stage commands
│   │   │   ├── prompt.ts          # System prompt builder (persona, tools, untrusted-web rules, memory)
│   │   │   └── sse.ts             # SSE line parser & safe JSON helper
│   │   ├── os/
│   │   │   ├── win-host-client.ts # Named-pipe JSON-RPC client for Ammu.WinHost.exe (auto-reconnect, 24 MB cap)
│   │   │   └── uia-bridge.ts      # High-level UI Automation wrapper (snapshot, walk, invoke, focus)
│   │   ├── search/
│   │   │   └── indexer.ts         # Sub-50ms WAL SQLite FTS5 workspace indexer (firewall-gated, skips secrets)
│   │   ├── security/
│   │   │   ├── firewall.ts        # Canonical path resolution, hard-denylist, ADS reject & DNS-pinned URL guard
│   │   │   ├── policy-store.ts    # Persisted authorized roots & session elevation grants (data/security-policy.json)
│   │   │   └── env-scrubber.ts    # Strips API keys / *_SECRET / *_TOKEN from spawned child processes
│   │   ├── self/
│   │   │   └── awareness.ts       # Live self-diagnostics (CPU/RAM, LLM health, roots, DAGs, audio phase)
│   │   ├── supervisor/
│   │   │   └── watchdog.ts        # 3s heartbeat child supervisor, 5/min circuit breaker & taskkill tree cleanup
│   │   └── voice/
│   │       └── audio-fsm.ts       # Strict Audio FSM (IDLE/LISTENING/THINKING/SPEAKING) with monotonic epoch guard
│   ├── memory/                    # Thin adapter bridging legacy MemoryStore API onto src/core/memory/
│   │   ├── store.ts               # Wraps BrainDb + FailureMemory + KnowledgeGraph + legacy memory.json migration
│   │   ├── retrieve.ts            # Pre-turn context builder pulling Layer 2 & Layer 3 FTS5 matches
│   │   └── extractor.ts           # Post-turn Zod-validated LLM fact extractor writing into Layer 3
│   ├── tools/                     # Action layer executed by Orchestrator & DAG workers
│   │   ├── registry.ts            # Zod-validated ToolRegistry with tiers, side effects & capability gating
│   │   ├── definitions.ts         # Registers all OS, file, search, UIA, browser, YouTube, vision & web tools
│   │   ├── desktop.ts             # Window listing, app/URL launching, clipboard, screenshot & fallback controls
│   │   ├── system.ts              # App resolver, media keys & nut-js/Unicode typing fallback driver
│   │   ├── vision.ts              # Desktop capture + Gemini Vision UI grounding
│   │   ├── browser.ts             # Pooled Playwright/CDP Chrome & WhatsApp automation + fast clean web reader
│   │   ├── youtube.ts             # Dedicated Playwright YouTube search/playback controller
│   │   └── web.ts                 # Thin adapter exposing HeadlessKnowledgeEngine to ToolRegistry
│   ├── voice/                     # Shared voice utilities (used by main & web preview)
│   │   ├── clean.ts               # Speech text sanitizer, allowed Edge voices & mood pitch/rate presets
│   │   ├── sentence.ts            # Streaming sentence splitter & mood-tag parser
│   │   ├── speech.ts              # Sentence → TTS → chunked AudioChunk emitter pipeline
│   │   ├── stt.ts                 # Whisper STT client (Groq or local faster-whisper endpoint)
│   │   └── tts.ts                 # HTTP TTS client targeting local voice_sidecar.py (Bearer-authenticated)
│   ├── shared/                    # Type contracts shared across Electron main, preload & renderer
│   │   ├── ipc.ts                 # IPC event/command types, Mood, AudioPhase, SelfStateSnapshot, ConfirmRequest
│   │   └── win-host-ipc.ts        # Named-pipe RPC schemas for Ammu.WinHost.exe
│   └── renderer/                  # Browser UI (runs in Electron overlay or web preview)
│       ├── index.html             # Stage layout, topbar, dock, side sheet (Chat/Tasks/System) & elevation modal
│       ├── main.ts                # UI controller, IPC bindings, click-through hit-testing & chat/task/sys tabs
│       ├── avatar.ts              # Three.js / VRM 3D avatar renderer + 2D scenic sprite fallback & lip-sync
│       ├── audio.ts               # Epoch-checked Web Audio player streaming TTS chunks to lip-sync analyser
│       ├── mic.ts                 # MediaRecorder + voice-activity / push-to-talk mic capture
│       ├── voice-queue.ts         # Browser-mode speech queue (used by web-bridge.ts)
│       └── web-bridge.ts          # Browser-preview IPC shim talking to server.ts when outside Electron
├── assets/                        # Static stage images (scene_*.jpg, mira_full_*.jpg) — served by Vite publicDir
├── data/                          # Runtime local state (ammu_brain.db, ammu_search.db, security-policy.json, memory.json)
├── scripts/
│   └── verify-fixes.mjs           # 36 static architectural, security, IPC & layout invariant checks
└── tests/
    └── master-suite.test.ts       # Node test suite (firewall, AudioFSM, DAG recovery, memory, headless WWW)
```

### Runtime Flow (Quick Mental Model)

1. **Startup**: `python run_ammu.py` generates an ephemeral `AMMU_LAUNCH_TOKEN` → launches `voice_sidecar.py` (`:8765`, PID-verified) → launches `server.ts` (`:3000`, asset-only mode, PID-verified) → launches Electron `src/main/index.ts`.
2. **Input → Brain**: Renderer (`main.ts` / `mic.ts`) sends text or audio over IPC (`preload.ts`) → `AudioFsm` updates epoch/state → `stt.ts` transcribes if voice → `Orchestrator` pulls Layer 2+3 context (`src/memory/retrieve.ts`) → streams from `src/main/llm/`.
3. **Tool Execution**: Tool calls pass through `ToolRegistry` → `firewall.ts` enforces authorized roots, denylist & SSRF checks (opening `ConfirmGate` modal if outside scope) → dispatches to `WinHostClient` (UIA / Win32 / SendInput), `WorkspaceIndexer` (FTS5), `BrowserAssistant`, `YouTubeController`, `VisionService`, or `WebKnowledgeService`.
4. **Long-Running Tasks**: Multi-step workflows run inside `src/core/orchestrator/scheduler.ts` backed by SQLite checkpoints (`dag-store.ts`) so voice/chat stays responsive and interrupted runs resume after crashes.
5. **Voice Output**: LLM stream → `SentenceSplitter` → `SpeechPipeline` → `EdgeTts` → `voice_sidecar.py` (Bearer auth, 12s timeout) → chunked audio over IPC → `AudioPlayer` plays audio + drives `AvatarStage` lip-sync (dropping stale epochs on barge-in).
6. **Shutdown**: `Ctrl+Alt+Q` or launcher exit triggers `ProcessSupervisor.shutdownAll()` (`taskkill /F /T /PID` on Windows) + Windows Job Object (`KILL_ON_JOB_CLOSE`) + SQLite WAL checkpoint — leaving zero zombie processes.

---

## Setup & Installation (Windows 11)

### 1. Prerequisites
- **Node.js** 18+
- **Python** 3.11+
- **.NET 8 SDK** *(optional — needed only to compile the native `Ammu.WinHost.exe` bridge; Ammu degrades gracefully to fallback controls without it)*

### 2. Install Node & Python Dependencies
```powershell
npm install
pip install edge-tts fastapi uvicorn pydantic
```
*(Optional for local wake word / offline voice: `pip install openwakeword numpy` and place `assets/wake/ammu.onnx` or Piper `.onnx` voices in `assets/voices/`.)*

### 3. Build Native Windows 11 Host (`Ammu.WinHost.exe`)
```powershell
npm run build:winhost
```
This publishes a self-contained single-file `native/win11-host/publish/Ammu.WinHost.exe` (with CoreCLR `[ComImport]` enabled for reliable `IUIAutomation` COM interop and no external .NET runtime required at run time).

*(Optional: drop `Everything64.dll` next to `Ammu.WinHost.exe` with Voidtools Everything running for instant NTFS MFT search.)*

### 4. Configure `.env`
```powershell
copy .env.example .env
```
| Variable | Purpose |
|----------|---------|
| `GROQ_API_KEY` | Fast Groq chat + Whisper voice transcription (`whisper-large-v3-turbo`) |
| `GEMINI_API_KEY` | Gemini chat (`gemini-3.1-flash-lite`) + live screen vision (`gemini-3.5-flash-lite`) |
| `LLM_PROVIDER` | Primary provider (`groq`, `gemini`, or `openai-compat`) |
| `STT_PROVIDER` | `groq` or `local` (faster-whisper server via `STT_LOCAL_URL`) |
| `TTS_VOICE` / `TTS_VOICE_HI` | Default `hi-IN-SwaraNeural` |
| `TAVILY_API_KEY` | *(Optional)* Tavily headless search adapter |
| `BRAVE_SEARCH_API_KEY` | *(Optional)* Brave Search API adapter |
| `GOOGLE_CSE_API_KEY` + `GOOGLE_CSE_CX` | *(Optional)* Google Custom Search adapter |
| `SEARXNG_URL` | *(Optional)* Self-hosted SearXNG JSON endpoint |
| `AMMU_ENABLE_SILERO` | Set to `1` to enable PyTorch Silero VAD on sidecar startup |
| `AMMU_TTS_PORT` | Voice sidecar port (default `8765`) |
| `AMMU_SUPERVISE_VOICE` | Set to `1` when launching Electron directly so the watchdog supervises `voice_sidecar.py` |

*(Zero API keys? Ammu still works offline with built-in Hinglish responses and zero-key DuckDuckGo headless search when online.)*

### 5. Launch Ammu
```powershell
python run_ammu.py
```
*(Pass `--build` to force a rebuild, or `--dev` for browser preview mode.)*

For direct **WhatsApp Web** & live **Chrome tab** control (optional):
```powershell
chrome.exe --remote-debugging-port=9222
```

---

## Controls & Keyboard Shortcuts

| Control | Action |
|---------|--------|
| **Wake word `"Ammu"`** | Hands-free voice activation |
| **Hold `Ctrl+Space`** | Push-to-talk voice input (or click mic button) |
| **`Esc`** | Interrupt/stop active reply & voice playback (background DAGs keep running) |
| **`Ctrl+Alt+M`** | Toggle Click-Through mode across transparent empty stage |
| **`Ctrl+Alt+Q`** | Quit Ammu cleanly (cascades tree kill + Job Object cleanup) |
| **Panel → Chat / Tasks / System** | Chat history, live background DAG monitor, and Self-Awareness telemetry |
| **System → Task FX** | Preview holographic AR goggles & floating task console |

---

## Scripts & Verification

| Command | Description |
|---------|-------------|
| `npm run dev` | Bundle & start `server.ts` on `http://127.0.0.1:3000` (web preview mode) |
| `npm run build` | Production build (Vite renderer + `dist/server.cjs` + Electron main/preload + `tsc`) |
| `npm run typecheck` | Type-check Node (`tsconfig.node.json`) and renderer (`tsconfig.renderer.json`) |
| `npm run typecheck:core` | Verify `src/core/` compiles standalone with zero Electron imports |
| `npm test` | Run unit & integration suite (`tests/master-suite.test.ts` via `tsx --test`) |
| `npm run verify` | Run all 36 architectural, IPC, security, and layout invariant checks |
| `npm run build:winhost` | Publish self-contained `Ammu.WinHost.exe` for Windows 11 |

---

## Troubleshooting

- **`Win11 native host pipe is unavailable`**: Run `npm run build:winhost` on Windows 11. Until compiled, Ammu automatically falls back to PowerShell window listing, `@nut-tree-fork/nut-js` input, and SQLite FTS5 search.
- **`Everything64.dll` missing**: Expected if Voidtools Everything isn't installed; `Ammu.WinHost.exe` automatically falls back to safe directory walking inside authorized roots, and `WorkspaceIndexer` provides sub-50ms FTS5 code search.
- **Port `3000` or `8765` already in use**: Ammu refuses blind reuse of unknown processes for security. Stop the stale process and relaunch `python run_ammu.py`.
- **Voice sidecar exits or no audio**: Run `pip install edge-tts fastapi uvicorn pydantic`. If `edge-tts` is unreachable/rate-limited, Ammu falls back automatically to Piper ONNX (if installed in `assets/voices/`) or Windows SAPI OneCore.
- **`SQLITE_BUSY` on heavy background DAG runs**: Both `BrainDb` and `WorkspaceIndexer` run in WAL mode with `busy_timeout = 5000` and passive checkpointing on close.
- **Headless web search returns empty**: DuckDuckGo HTML may rate-limit shared IPs; configure `TAVILY_API_KEY`, `BRAVE_SEARCH_API_KEY`, `GOOGLE_CSE_API_KEY` + `GOOGLE_CSE_CX`, or a local `SEARXNG_URL` in `.env` for prioritized failover.
- **Screen vision unavailable**: Confirm `GEMINI_API_KEY` is set in `.env` (text-only Groq models cannot analyze screenshots).

---

## License

MIT