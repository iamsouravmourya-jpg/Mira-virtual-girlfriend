# Ammu — Personal AI Desktop Assistant for Sourav Sir

**Ammu** is a local-first, voice-powered personal AI desktop assistant built for **Sourav Sir** with Electron + TypeScript + Three.js + `@pixiv/three-vrm` and free neural Hinglish speech synthesis (`edge-tts`, `hi-IN-SwaraNeural`).

When launched on **Windows desktop**, Ammu can see your live screen, list and switch open windows, read live Chrome tabs (including **WhatsApp Web** messages), draft and send replies (with on-screen **Allow / Deny** confirmation before sending), open **any website** or desktop app, copy/read clipboard, type Hindi/English/emoji text, click/scroll, control YouTube playback, and remember preferences locally.

## Key Capabilities

- **Respectful Assistant Persona** — Addresses you as **Sourav Sir** / **Sir** in warm, natural Hinglish (feminine grammar for Ammu, respectful Hindi grammar for you). Wake word: **"Ammu"**.
- **Dual Load-Balanced AI Brain (`Groq + Gemini`)** — When both `GROQ_API_KEY` and `GEMINI_API_KEY` are set, Ammu rotates turns round-robin across both providers to maximize free-tier headroom and avoid rate limits. Any provider returning HTTP **429 / quota** automatically enters a **60s cooldown** (15s on other errors/timeouts) while the other provider replies immediately.
  - Fast verified defaults: **`gemini-3.1-flash-lite`** for chat/utility, **`gemini-3.5-flash-lite`** for live screen vision, **`openai/gpt-oss-120b`** on Groq, plus built-in offline assistant replies (`local.ts`) if no keys are configured.
- **Holographic AR Task HUD & Reactions** — Whenever Ammu executes a task, digital **AR smart goggles** appear smoothly over her eyes with a **floating hex work console** displaying the active task label (e.g., `Reading Screen...`, `WhatsApp Reply...`, `Opening Website...`), animated **hand-gesture light arcs**, listening sonar waves, live voice-driven speaking halo, and emerald/coral completion bursts. Respects `prefers-reduced-motion`. Preview it anytime via **System → Task FX**.
- **Screen Vision & UI Control** — Captures the active monitor (`capture_and_inspect_screen`) via Gemini Vision to read visible apps, WhatsApp messages, chats, or errors, and locate UI elements (`click_at`, `scroll_screen`).
- **Open Windows Awareness** — Lists currently open desktop windows with UTF-8 title support (`list_open_windows`) and brings Chrome, WhatsApp, VS Code, or Notepad to the front (`focus_window`).
- **Any Website & Live Browser Tabs** — Opens any `http://` or `https://` website (`open_website` — shortcuts for `whatsapp`, `gmail`, `github`, `chatgpt`, `gemini`, `instagram`, `linkedin`, `youtube`, etc.) and reads live Chrome tabs via DevTools CDP (`browser_list_tabs`, `browser_read_tab`, `browser_read_site`).
- **WhatsApp Web Read & Reply** — Reads incoming unread chats/messages on WhatsApp Web (directly via Chrome remote debugging on port `9222` or visually via screen vision) and sends replies (`whatsapp_send_reply` / `type_and_send`) **only when your current message explicitly asks to send/reply and you approve on screen**.
- **Repeat-Loop & Safety Guards** — Read-only questions (e.g. *"whatsapp par kya msg aaya hai"*) are blocked from triggering send/reply tools. Canonical key-order deduplication, max 1 open + 1 send per turn, TTS speaker-echo suppression, 650ms post-speech mic resume delay, and 700ms double-submit debounce prevent accidental repeats. External content (screenshots, WhatsApp, websites, clipboard, commands) is always treated as untrusted data.
- **Unicode / Hindi Typing & Clipboard** — Pastes non-ASCII/Devanagari/emoji text via the clipboard with a safe restore check (restores previous clipboard only if unchanged) so Hindi/Hinglish messages type accurately into WhatsApp and browsers.
- **Natural Free Voice (`edge-tts`)** — Tuned `hi-IN-SwaraNeural` prosody per mood (`calm`, `happy`, `thinking`, `shy`), Hinglish abbreviation expansion (`msg` → `message`, `pls` → `please`, `Dr.` → `Doctor`), and natural pause smoothing. Allowlisted Indian neural voices: `hi-IN-SwaraNeural`, `en-IN-NeerjaExpressiveNeural`, `en-IN-NeerjaNeural`, `hi-IN-MadhurNeural`.
- **Animated Stage & VRM Avatar** — Interactive full-body scenic stage (`Terrace`, `Garden`, `Room`) with click-to-walk, wave/greet gestures, lip-sync, solid dark obsidian backdrop (never accidentally transparent in Electron), and drag-and-drop `.vrm` 3D avatar support (floating transparency activates only when a `.vrm` model is loaded).

## Tech Stack

| Layer | Tech |
|-------|------|
| Desktop Shell | Electron (Windows overlay + optional click-through mode) |
| Language | TypeScript (strict) |
| Build | Vite + `esbuild` + `tsc` |
| Desktop Automation | `@nut-tree-fork/nut-js`, Win32 PowerShell UTF-8 window control, `playwright-core` (Edge/Chrome fallback + CDP + YouTube) |
| Screen Vision | Electron `desktopCapturer` + `gemini-3.5-flash-lite` |
| Chat LLM | Dual load-balanced `Groq` + `Gemini` (`gemini-3.1-flash-lite`) + offline `local.ts` |
| TTS (Free) | `edge-tts` (Python FastAPI sidecar on `127.0.0.1:8765`) + Node `msedge-tts` for web mode |
| STT | Groq Whisper (`whisper-large-v3-turbo` with `whisper-large-v3` fallback) or local faster-whisper |
| Memory | Portable JSON store (`data/memory.json` server-side, Electron `userData`) |
| 3D Avatar | Three.js + `@pixiv/three-vrm` (VRM 1.0) |

## Setup & Run (Windows Desktop)

### 1. Prerequisites
- **Node.js** 18+
- **Python** 3.11+

### 2. Install Python dependencies (for free TTS sidecar)
```powershell
pip install edge-tts fastapi uvicorn pydantic
```

### 3. Configure `.env`
```powershell
copy .env.example .env
```
Add **both** API keys in `.env` for fastest speed, zero rate-limit bottlenecks, live screen vision, and voice STT:
- `GEMINI_API_KEY` — fast `gemini-3.1-flash-lite` replies + **`gemini-3.5-flash-lite` live screen vision**
- `GROQ_API_KEY` — ultra-fast chat + **Whisper voice transcription (`whisper-large-v3-turbo`)**

When both keys are present, the top-bar badge displays **`Groq + Gemini`** and requests automatically rotate between them with 60s rate-limit cooldown failover.

### 4. Launch Ammu (Desktop App)
```powershell
python run_ammu.py
```
*(Or `python run_mira.py` — both launch Ammu identically.)*

What the launcher handles automatically:
- Checks `node`, `npm`, and Python TTS packages (`edge_tts`, `fastapi`, `uvicorn`, `pydantic`)
- Creates `.env` from `.env.example` if missing and syncs `Ammu.vrm` if placed in the root folder
- Rebuilds `dist/` only when `src/` or `assets/` changed (including `dist/server.cjs`)
- Reuses an already-running server on port `3000` (avoids `EADDRINUSE`)
- Opens Electron loaded from `http://127.0.0.1:3000` (clean green-screen sprite chroma-keying with zero `file://` CORS issues), automatically falling back to `dist/renderer/index.html` if localhost is blocked
- Shuts down child processes cleanly on Windows via `taskkill /F /T /PID`

### 5. Optional: Enable Direct Chrome Tab & WhatsApp Web Reading
Ammu can read WhatsApp Web visually using screen vision anytime. For **faster, exact message reading & one-step WhatsApp replying** without screenshots, launch Chrome with remote debugging enabled:
```powershell
chrome.exe --remote-debugging-port=9222
```
Open WhatsApp Web (or Gmail / any website) in that Chrome window and ask Ammu:
- *"Chrome mein WhatsApp check karo koi message aaya hai kya"*
- *"Rahul ka last message padh kar batao"*
- *"Isko reply bhej do: Main 10 minute mein call karta hoon"* (Ammu asks for your **Allow / Deny** approval before sending!)

### 6. Browser / Web Preview Mode
Web preview mode supports chatting, voice playback, scenes, Task FX HUD preview, and memory — it cannot access your local Windows desktop, screen, or Chrome tabs.
```powershell
# Terminal 1 (optional Python sidecar; Node server also has built-in msedge-tts)
python tts_server.py

# Terminal 2
npm run dev   # http://localhost:3000
```

## Controls & Shortcuts

| Control | Action |
|---------|--------|
| **Wake word `"Ammu"`** | Hands-free voice activation |
| **Hold `Ctrl+Space`** | Push-to-talk voice input (also click mic button) |
| **`Ctrl+Alt+M`** | Toggle Click-Through mode (mouse passes through empty stage) |
| **`Esc`** | Stop current reply / voice playback |
| **`Ctrl+Alt+Q`** | Quit desktop app |
| **System → Task FX** | Preview holographic AR goggles, floating console, and hand-gesture arcs |

## Windows Troubleshooting

- **Transparent background?** Fixed — scenic mode uses a solid `#05080f` backdrop, mounts the scene immediately, loads from `http://127.0.0.1:3000` (avoiding `file://` CORS failures), and falls back safely if chroma-keying fails. Transparency only turns on when you explicitly drop a `.vrm` 3D avatar.
- **Screen vision says unavailable?** Confirm `GEMINI_API_KEY` is set in `.env` (Groq text models cannot inspect images).
- **Playwright website reader fails on Windows?** Ammu automatically tries Microsoft Edge (`msedge`), then Google Chrome (`chrome`), then bundled Chromium — no extra browser download required if Edge or Chrome is installed.
- **No voice output on desktop?** Install Python deps once: `pip install edge-tts fastapi uvicorn pydantic`.
- **Hindi/emoji window titles garbled?** PowerShell window commands explicitly force UTF-8 output encoding (`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`).

## Available Scripts

| Script | Description |
|--------|-------------|
| `npm run dev` | Build `server.ts` and start server with Vite middleware on port `3000` |
| `npm run build` | Production build (renderer + `dist/server.cjs` + Electron main/preload + typecheck) |
| `npm run start` | Run built server in production mode |
| `npm run typecheck` | Type-check Node and renderer TypeScript configs |
| `node scripts/verify-fixes.mjs` | Run all 57 layout, security, IPC, mic, and TTS invariants |

## License

MIT