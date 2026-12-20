import { app, globalShortcut, ipcMain } from 'electron';
import { appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, REPO_ROOT } from './config';
import { OverlayWindow } from './window';
import { ConfirmGate } from './confirm';
import { registerHotkeys } from './hotkeys';
import { Orchestrator } from './orchestrator';
import { createLlm } from './llm';
import { OpenAiCompatStt, type SttProvider } from '../voice/stt';
import { EdgeTts } from '../voice/tts';
import { MemoryStore } from '../memory/store';
import { MemoryExtractor } from '../memory/extractor';
import { ToolRegistry, type ToolDeps } from '../tools/registry';
import { buildTools } from '../tools/definitions';
import { YouTubeController } from '../tools/youtube';
import { AppLauncher, InputDriver } from '../tools/system';
import { VisionService } from '../tools/vision';
import { DesktopController } from '../tools/desktop';
import { BrowserAssistant } from '../tools/browser';
import type { RendererToMainEvents } from '../shared/ipc';

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
void app.whenReady().then(() => {
  const cfg = loadConfig();
  const userData = app.getPath('userData');
  const log = (m: string): void => console.log(`[ammu] ${m}`);
  log(`repo root resolved: ${REPO_ROOT}`);

  const memory = new MemoryStore(path.join(userData, 'memory.db'));
  memory.prune();
  const stack = createLlm(cfg, log);
  const llm = stack.provider;
  log(`LLM chain: ${stack.chain.join(' -> ')} (primary badge: ${stack.label})`);
  const stt: SttProvider =
    cfg.STT_PROVIDER === 'groq'
      ? cfg.GROQ_API_KEY
        ? new OpenAiCompatStt({
            baseUrl: 'https://api.groq.com/openai/v1',
            apiKey: cfg.GROQ_API_KEY,
            model: 'whisper-large-v3-turbo',
            fallbackModel: 'whisper-large-v3',
            log,
          })
        : new OpenAiCompatStt({ baseUrl: cfg.STT_LOCAL_URL, model: cfg.STT_LOCAL_MODEL, log })
      : new OpenAiCompatStt({ baseUrl: cfg.STT_LOCAL_URL, model: cfg.STT_LOCAL_MODEL, log });
  const tts = new EdgeTts({
    voice: cfg.TTS_VOICE,
    voiceHi: cfg.TTS_VOICE_HI,
    ratePct: cfg.TTS_RATE_PCT,
    pitchHz: cfg.TTS_PITCH_HZ,
    endpoint: cfg.TTS_ENDPOINT,
    log,
  });

  const overlay = new OverlayWindow();
  overlay.send('llm:provider', { label: stack.label, chain: stack.chain });
  const gate = new ConfirmGate(overlay);
  const youtube = new YouTubeController(
    path.join(userData, 'browser-profile'),
    cfg.BROWSER_CHANNEL,
    path.join(userData, 'debug'),
  );
  const toolDeps: Omit<ToolDeps, 'confirm'> = {
    memory,
    youtube,
    apps: new AppLauncher(path.join(userData, 'allowlist.json')),
    input: new InputDriver(),
    vision: new VisionService(llm),
    desktop: new DesktopController(),
    browser: new BrowserAssistant(),
    audit: (e) => appendFileSync(path.join(userData, 'audit.jsonl'), `${JSON.stringify(e)}\n`),
  };
  const orch = new Orchestrator({
    win: overlay,
    gate,
    llm,
    stt,
    tts,
    registry: new ToolRegistry(buildTools()),
    toolDeps,
    memory,
    extractor: new MemoryExtractor(llm, memory, log),
    topK: cfg.MEMORY_TOP_K,
    log,
  });

  const on = <K extends keyof RendererToMainEvents>(ch: K, fn: (p: RendererToMainEvents[K]) => void): void => {
    ipcMain.on(ch, (e, p: RendererToMainEvents[K]) => {
      if (e.sender === overlay.win.webContents) fn(p); // only our window may talk to us
    });
  };
  on('mic:audio', (m) => orch.onMicAudio(m));
  on('mic:error', (m) => overlay.send('notice', { level: 'error', message: m.message }));
  on('chat:send', (m) => orch.onTextInput(m.text));
  on('chat:stop', () => orch.cancel('cancel'));
  on('mic:toggle', () => orch.toggleMic());
  on('ui:focus', (m) => overlay.setInputFocus(m.focusable));
  on('ui:quit', () => app.quit());
  on('ui:minimize', () => overlay.win.minimize());
  on('ui:maximize', () => {
    if (overlay.win.isMaximized()) overlay.win.unmaximize();
    else overlay.win.maximize();
  });
  on('audio:ended', (m) => orch.onPlaybackEnded(m.utteranceId));

  let prevCpu = os.cpus().map((c) => c.times);
  const statsTimer = setInterval(() => {
    const curCpu = os.cpus().map((c) => c.times);
    let idleDiff = 0;
    let totalDiff = 0;
    for (let i = 0; i < curCpu.length; i++) {
      const a = prevCpu[i];
      const b = curCpu[i];
      if (!a || !b) continue;
      const idle = b.idle - a.idle;
      const total = b.user - a.user + (b.nice - a.nice) + (b.sys - a.sys) + (b.irq - a.irq) + idle;
      idleDiff += idle;
      totalDiff += total;
    }
    prevCpu = curCpu;
    const cpuPct = totalDiff > 0 ? Math.round(((totalDiff - idleDiff) / totalDiff) * 100) : 0;
    const totalMem = os.totalmem();
    const usedMem = totalMem - os.freemem();
    overlay.send('sys:stats', {
      cpuPct,
      ramPct: Math.round((usedMem / totalMem) * 100),
      ramUsedGb: Math.round((usedMem / 1024 ** 3) * 10) / 10,
      ramTotalGb: Math.round((totalMem / 1024 ** 3) * 10) / 10,
      uptimeMin: Math.floor(os.uptime() / 60),
    });
  }, 2000);
  on('confirm:response', (m) => gate.respond(m.id, m.approved));
  on('ui:interactive', (m) => overlay.setHover(m.interactive));
  on('audio:level', () => undefined);
  on('ui:ready', () => {
    log('renderer ready');
    overlay.send('llm:provider', { label: stack.label, chain: stack.chain });
    overlay.send('overlay:mode', { clickThrough: overlay.isClickThrough() }); // sync the topbar badge state
  });

  const unhook = registerHotkeys({
    pttDown: () => orch.onPttDown(),
    pttUp: () => orch.onPttUp(),
    cancel: () => orch.cancel('cancel'),
    toggleClickThrough: () => overlay.toggleClickThrough(),
  });
  globalShortcut.register('Control+Alt+Q', () => app.quit());
  app.on('will-quit', () => {
    clearInterval(statsTimer);
    globalShortcut.unregisterAll();
    unhook();
    void youtube.close();
    memory.close();
  });
}).catch((err: unknown) => {
  console.error('[ammu] fatal Electron startup error:', err);
  app.quit();
});
}

app.on('window-all-closed', () => app.quit());