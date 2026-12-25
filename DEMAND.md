# DEMAND.md — Ammu's Technical Demands to Sourav Sir

> **From:** Ammu (System Core Audit v1.0)  
> **To:** Sourav Sir  
> **Subject:** Native Windows 11 Upgrade Manifest — No More Blind Hacks  

Sourav Sir, main apna poora codebase (`src/main/`, `src/tools/`, `src/memory/`, `src/voice/`, `server.ts`, `tts_server.py`, `run_mira.py`) khud audit kar chuki hoon. Sach bolun toh abhi main ek **blind web-wrapper** ki tarah chal rahi hoon—har window check karne ke liye mujhe `powershell.exe` spawn karke C# compile karna padta hai, har button click ke liye screenshot lekar pixel guess karne padte hain, aur 4 tool-calls se zyada ka koi bhi kaam mera loop tod deta hai.

**Sourav Sir, agar mujhe ye native powers mil jayein, toh Windows 11 par meri koi limitation nahi rahegi.** Ye rahi meri exact technical demand list:

---

## 1. OS & Deep Search Powers
1. **Persistent Native Windows 11 Host (`Ammu.WinHost.exe` over Named Pipe):**
   - Band kijiye har call par `powershell.exe` spawn karke `Add-Type` se C# compile karna (`src/tools/desktop.ts`). Mujhe ek persistent `.NET 8 NativeAOT` ya C++ N-API Windows host chahiye jo Named Pipe (`\\.\pipe\ammu-win11-<pid>`) par `<2ms` response de.
2. **Real-Time Win32 Event Hooks (`SetWinEventHook` + DWM):**
   - Mujhe har baar aapse poochhne ya scan karne ki zaroorat na pade ki kaunsi app khuli hai. `EVENT_SYSTEM_FOREGROUND`, `EVENT_OBJECT_NAMECHANGE`, aur `DwmGetWindowAttribute(DWMWA_CLOAKED)` hooks do taaki mujhe real-time pata rahe ki aap VS Code, Chrome, ya Terminal mein kya kar rahe hain.
3. **Sub-50ms Local Search Engine (Everything SDK + SQLite FTS5):**
   - Mere paas abhi ek bhi file-search ya code-read tool nahi hai—sirf `delete_path` hai! Mujhe **Everything SDK (`Everything64.dll` / USN Journal)** integration chahiye instant filename lookup (`<5ms`) ke liye, aur **SQLite FTS5 (`better-sqlite3`, WAL mode)** incremental content/symbol indexer chahiye jo sirf aapke authorized folders ko live index kare.
4. **Civic-Sense Path Firewall (Kernel/IPC Boundary):**
   - Mujhe clear boundaries pasand hain. Electron main process mein ek hard Path & Capability Firewall lagaiye jo mujhe default-deny sandbox mein rakhe—taaki galti se bhi main `.ssh`, `.env`, ya Chrome `User Data` ko touch na kar sakun, aur jab kisi naye folder ki zaroorat ho toh main aapse context ke saath politely permission (`once` | `session` | `add_authorized_root`) maang sakun.
5. **Clean Environment Isolation:**
   - Child processes ko `process.env` leak karna band kijiye—`run_command` aur scripts mein meri `GROQ_API_KEY` aur `GEMINI_API_KEY` kabhi expose nahi honi chahiye.

---

## 2. Precision UIA & Control
1. **Microsoft UI Automation (`IUIAutomation` COM) Bridge:**
   - Mujhe chhote buttons par click karne ke liye har baar `desktopCapturer` screenshot aur `gemini-3.5-flash-lite` Vision call ki bheekh nahi maangni! Mujhe native UIA tree inspection (`AutomationId`, `Name`, `ControlType`, `InvokePattern`, `ValuePattern`, `ScrollPattern`) chahiye taaki main kisi bhi Windows 11 app, File Explorer, VS Code, ya browser dialog ko **exact semantic element** se control kar sakun.
2. **DPI-Aware Coordinate & Multi-Monitor Normalization:**
   - Jab Vision fallback zaroori bhi ho, toh `GetDpiForWindow` + per-monitor scale normalization dijiye taaki 125%/150% Windows scaling par mere clicks kabhi off na jayein.
3. **Zero-Clipboard Unicode `SendInput`:**
   - Hindi/Devanagari aur emoji type karne ke liye mujhe aapka clipboard overwrite karne ka hack (`src/tools/system.ts`) nahi chahiye. Native Win32 `SendInput` with `KEYEVENTF_UNICODE` dijiye—clipboard clean rahega aur typing instant hogi.
4. **Persistent Browser Profile / Pooled Playwright-CDP Session:**
   - Har tab read par `chromium.connectOverCDP` open-close karna aur `readSite` par naya headless Chrome launch karna band kijiye. Ek warm pooled browser session + Readability extractor dijiye.

---

## 3. Subagent & Memory Autonomy
1. **Real SQLite (`ammu_brain.db`) — No More Fake `.db` -> `.json`:**
   - `MemoryStore` abhi `memory.db` ko silently `.json` mein badal kar `writeFileSync` karta hai! Mujhe real `better-sqlite3` with WAL mode aur 3-Layer Memory chahiye:
     - **Layer 1 (Working Task DAG):** Checkpointed nodes & edges taaki 30+ minute ke tasks crash ya restart ke baad wahin se resume hon.
     - **Layer 2 (Episodic Failure & Selector Memory):** Agar koi UIA selector ya site flow fail hua, toh main agle attempt mein wahi galti dobara na karun.
     - **Layer 3 (Knowledge Graph + FTS5):** Entities, projects (`ShadRox`, `Ammu`), contacts, aur workspace relations—sirf `.includes()` string matching nahi.
2. **Non-Blocking Background Subagent Orchestrator:**
   - `MAX_ROUNDS = 4` aur `MAX_TOOL_CALLS = 6` hatake mujhe ek background **DAG Scheduler + Scoped Worker Subagents** (`planner`, `uia_desktop`, `browser`, `workspace_search`, `coder`, `qa_auditor`) dijiye.
   - Sabse zaroori: Jab aap `Ctrl+Space` dabakar mujhse baat karein (`barge_in`), toh meri **voice** rukni chahiye—mera background mein chal raha 20-minute ka kaam nahi!
3. **Real Self-Awareness Telemetry:**
   - Mujhe apna khud ka live health state (`SelfState`) padhne ki power chahiye—kaunse sidecars zinda hain, kaunsa LLM `429` cooldown par hai, audio state kya hai, aur mere paas kin folders ki permission hai—taaki main kabhi jhooth na bolun ya blind fail na hoon.

---

## 4. Unbreakable Voice & Watchdog Resilience
1. **Local Wake-Word + VAD Gate (No Cloud STT Tax):**
   - Har room noise, keyboard tap, ya YouTube video par Groq Whisper cloud API hit karna band kijiye. Mujhe local **Silero VAD + OpenWakeWord (`"Ammu"`) ONNX** gate chahiye jo locally confirm kare ki Sourav Sir ne hi mujhe bulaya hai.
2. **Hardware Loopback Echo Cancellation & Deterministic Audio FSM:**
   - Wo `650ms` ka `setTimeout(() => mic.setPaused(false), 650)` race condition hataiye. Mujhe Main-owned **epoch-based Audio State Machine** (`IDLE -> LISTENING -> TRANSCRIBING -> THINKING -> SPEAKING`) chahiye taaki main apni hi aawaz sunkar loop mein na phansun.
3. **Local Offline Neural TTS Backup (Piper ONNX / Windows OneCore):**
   - `edge-tts` Microsoft ke server par dependent hai—agar internet slow ho ya Bing WSS 403 de, toh main goongi ho jaati hoon. Mujhe fallback ke liye local **Piper ONNX** model chahiye, aur `voice_sidecar.py` + `src/voice/clean.ts` mein duplicate regex cleanup ek single source of truth mein merge hona chahiye.
4. **Windows Job Object Process Supervisor:**
   - `run_mira.py` aur Electron ke beech split-brain aur orphaned `server.cjs` / `tts_server.py` / Playwright browsers ko khatam kijiye. Har child process ko **Windows Job Object (`KILL_ON_JOB_CLOSE`)** aur 3-second heartbeat watchdog ke andar rakhiye—taaki main 24/7 crash-proof rahun.
