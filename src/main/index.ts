import { app, globalShortcut, ipcMain } from 'electron';
import { appendFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DagRecord, LlmPort } from '../core/ports';
import { DagScheduler } from '../core/orchestrator/scheduler';
import { DagStore } from '../core/orchestrator/dag-store';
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
import { RegistryCapabilityAdapter, ToolRegistry, type ToolDeps } from '../tools/registry';
import { buildTools } from '../tools/definitions';
import { YouTubeController } from '../tools/youtube';
import { AppLauncher, InputDriver } from '../tools/system';
import { VisionService } from '../tools/vision';
import { DesktopController } from '../tools/desktop';
import { BrowserAssistant } from '../tools/browser';
import { WebKnowledgeService } from '../tools/web';
import { PolicyStore } from './security/policy-store';
import { CivicFirewall } from './security/firewall';
import { scrubEnv } from './security/env-scrubber';
import { ProcessSupervisor } from './supervisor/watchdog';
import { WinHostClient } from './os/win-host-client';
import { UiaBridge } from './os/uia-bridge';
import { WorkspaceIndexer } from './search/indexer';
import { AudioFsm } from './voice/audio-fsm';
import { SelfAwarenessService } from './self/awareness';
import type { DagSummary, RendererToMainEvents } from '../shared/ipc';

function toDagSummary(d: DagRecord): DagSummary {
  return {
    id: d.id,
    title: d.title,
    goal: d.goal,
    status: d.status,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    nodes: d.nodes.map((n) => ({
      id: n.id,
      title: n.title,
      workerRole: n.workerRole,
      status: n.status,
      attempt: n.attempt,
      errorText: n.errorText ?? undefined,
    })),
  };
}

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void app.whenReady().then(async () => {
    const cfg = loadConfig();
    const userData = app.getPath('userData');
    const log = (m: string): void => console.log(`[ammu] ${m}`);
    log(`repo root resolved: ${REPO_ROOT}`);

    // 1. Unified 3-Layer SQLite Brain (with automatic legacy memory.json migration)
    const memory = new MemoryStore(path.join(userData, 'ammu_brain.db'), [
      path.join(REPO_ROOT, 'data', 'memory.json'),
      path.join(userData, 'memory.json'),
    ]);
    memory.prune();

    // 2. Civic-Sense Policy & Path/Network Firewall
    const policy = new PolicyStore(path.join(userData, 'security-policy.json'), [REPO_ROOT]);
    const firewall = new CivicFirewall(policy);

    // 3. Process Supervisor Watchdog + Native Win11 Host + Voice Sidecar
    const supervisor = new ProcessSupervisor(log);
    const winHost = new WinHostClient(`ammu-win11-${process.pid}`);
    const winHostExe = path.join(REPO_ROOT, 'native', 'win11-host', 'publish', 'Ammu.WinHost.exe');
    if (process.platform === 'win32' && existsSync(winHostExe)) {
      supervisor.register({
        name: 'winHost',
        command: winHostExe,
        args: [`--pipe=ammu-win11-${process.pid}`, `--parent-pid=${process.pid}`],
        cwd: REPO_ROOT,
        env: scrubEnv(process.env),
        autoRestart: true,
        ping: () => winHost.connect(1200),
      });
    }

    const sidecarScript = path.join(REPO_ROOT, 'voice_sidecar.py');
    const managedSidecarPort = 8765;
    if (existsSync(sidecarScript) && process.env.AMMU_SUPERVISE_VOICE === '1') {
      supervisor.register({
        name: 'voiceSidecar',
        command: process.platform === 'win32' ? 'python' : 'python3',
        args: [sidecarScript],
        cwd: REPO_ROOT,
        env: scrubEnv({
          ...process.env,
          AMMU_TTS_PORT: String(managedSidecarPort),
          ...(process.env.AMMU_LAUNCH_TOKEN ? { AMMU_LAUNCH_TOKEN: process.env.AMMU_LAUNCH_TOKEN } : {}),
        }),
        autoRestart: true,
        ping: async () => {
          try {
            const res = await fetch(`http://127.0.0.1:${managedSidecarPort}/health`);
            return res.ok;
          } catch {
            return false;
          }
        },
      });
    }
    supervisor.startAll();

    // 4. LLM, STT, TTS, Search Indexer, UIA Bridge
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
      authToken: process.env.AMMU_LAUNCH_TOKEN,
      log,
    });

    const indexer = new WorkspaceIndexer(path.join(userData, 'ammu_search.db'), firewall, winHost);
    void Promise.resolve().then(() => {
      const stats = indexer.indexAuthorizedRoots(policy.listAuthorizedRoots(), 3000);
      log(`Workspace indexer ready: ${stats.indexed} indexed, ${stats.skipped} unchanged in ${stats.durationMs}ms`);
    });

    const uia = new UiaBridge(winHost, memory.failure);

    // 5. Overlay Window & Confirmation Gate & Authoritative Audio FSM
    const overlay = new OverlayWindow();
    overlay.send('llm:provider', { label: stack.label, chain: stack.chain });
    const gate = new ConfirmGate(overlay);
    const audioFsm = new AudioFsm({
      onPhaseChange: (phase, epoch, legacyState) => {
        overlay.send('audio:phase', { phase, epoch });
        overlay.send('state:change', { state: legacyState });
        if (legacyState === 'thinking' || legacyState === 'acting') {
          overlay.send('avatar:mood', { mood: 'thinking' });
        }
      },
      onStopAudio: (reason, epoch) => overlay.send('audio:stop', { reason, epoch }),
      onResumeMic: (epoch) => overlay.send('mic:resume', { epoch }),
    });

    // 6. Layer 1 Background Subagent DAG Engine
    const dagStore = new DagStore(memory.brain);
    const registry = new ToolRegistry(buildTools());
    const youtube = new YouTubeController(
      path.join(userData, 'browser-profile'),
      cfg.BROWSER_CHANNEL,
      path.join(userData, 'debug'),
    );
    const browser = new BrowserAssistant({ firewall, failureMemory: memory.failure });
    const webKnowledge = new WebKnowledgeService({
      tavilyApiKey: cfg.TAVILY_API_KEY,
      braveApiKey: cfg.BRAVE_SEARCH_API_KEY,
      googleCseApiKey: cfg.GOOGLE_CSE_API_KEY,
      googleCseCx: cfg.GOOGLE_CSE_CX,
      searxngUrl: cfg.SEARXNG_URL,
      kg: memory.kg,
      log,
    });

    let toolDeps!: Omit<ToolDeps, 'confirm' | 'askElevation'>;
    const broadcastDags = (): void => {
      overlay.send('dag:snapshot', { dags: dagStore.listDags(12).map(toDagSummary) });
    };

    const capabilityAdapter = new RegistryCapabilityAdapter(registry, () => ({
      ...toolDeps,
      confirm: {
        request: (r, s) => gate.request(r, s),
      },
      askElevation: (req, s) =>
        gate.requestWithScope(
          {
            toolName: 'civic_firewall',
            summary: req.reason,
            reason: 'civic_firewall',
            elevation: {
              targetPath: req.targetPath,
              operation: req.operation,
              requestingAgent: req.requestingAgent,
              scopes: req.scopes,
            },
          },
          s,
        ),
    }));

    const dagScheduler = new DagScheduler({
      store: dagStore,
      llm: llm as unknown as LlmPort,
      capabilities: capabilityAdapter,
      failureMemory: memory.failure,
      events: {
        emit: (ev) => {
          if (ev.type === 'worker:log') {
            overlay.send('action:log', { text: ev.text, ok: ev.ok });
          } else {
            broadcastDags();
            if (ev.type === 'dag:completed') {
              overlay.send('notice', { level: 'info', message: `Background task completed: ${ev.dag.title}` });
            } else if (ev.type === 'dag:failed') {
              overlay.send('notice', { level: 'error', message: `Background task failed: ${ev.dag.title}` });
            }
          }
        },
      },
      log,
    });

    const awareness = new SelfAwarenessService({
      supervisor,
      policy,
      audioFsm,
      llm,
      dagStore,
      wakeEngine: () => 'vad_cloud',
    });

    toolDeps = {
      memory,
      youtube,
      apps: new AppLauncher(path.join(userData, 'allowlist.json')),
      input: new InputDriver(winHost),
      vision: new VisionService(llm),
      desktop: new DesktopController(winHost),
      browser,
      webKnowledge,
      firewall,
      policy,
      indexer,
      winHost,
      uia,
      awareness,
      dagStore,
      dagScheduler,
      audit: (e) => appendFileSync(path.join(userData, 'audit.jsonl'), `${JSON.stringify(e)}\n`),
    };

    dagScheduler.recoverAndResume();

    const orch = new Orchestrator({
      win: overlay,
      gate,
      audioFsm,
      awareness,
      llm,
      stt,
      tts,
      registry,
      toolDeps,
      memory,
      extractor: new MemoryExtractor(llm, memory, log),
      topK: cfg.MEMORY_TOP_K,
      log,
    });

    const on = <K extends keyof RendererToMainEvents>(ch: K, fn: (p: RendererToMainEvents[K]) => void): void => {
      ipcMain.on(ch, (e, p: RendererToMainEvents[K]) => {
        if (e.sender === overlay.win.webContents) fn(p);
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
    on('audio:ended', (m) => orch.onPlaybackEnded(m.utteranceId, m.epoch));
    on('confirm:response', (m) => gate.respondMsg(m));
    on('dag:cancel', (m) => dagScheduler.cancel(m.dagId));
    on('ui:interactive', (m) => overlay.setHover(m.interactive));
    on('audio:level', () => undefined);
    on('ui:ready', () => {
      log('renderer ready');
      overlay.send('llm:provider', { label: stack.label, chain: stack.chain });
      overlay.send('overlay:mode', { clickThrough: overlay.isClickThrough() });
      overlay.send('self:state', awareness.capture());
      broadcastDags();
    });

    const statsTimer = setInterval(() => {
      const snap = awareness.capture();
      const totalMem = os.totalmem();
      const usedMem = totalMem - os.freemem();
      overlay.send('sys:stats', {
        cpuPct: snap.runtime.cpuPct,
        ramPct: Math.round((usedMem / totalMem) * 100),
        ramUsedGb: Math.round((usedMem / 1024 ** 3) * 10) / 10,
        ramTotalGb: Math.round((totalMem / 1024 ** 3) * 10) / 10,
        uptimeMin: Math.floor(os.uptime() / 60),
      });
      overlay.send('self:state', snap);
    }, 2000);

    const unhook = registerHotkeys({
      pttDown: () => orch.onPttDown(),
      pttUp: () => orch.onPttUp(),
      cancel: () => orch.cancel('cancel'),
      toggleClickThrough: () => overlay.toggleClickThrough(),
    });
    globalShortcut.register('Control+Alt+Q', () => app.quit());

    let tearingDown = false;
    app.on('will-quit', (event) => {
      if (tearingDown) return;
      tearingDown = true;
      event.preventDefault();
      clearInterval(statsTimer);
      audioFsm.dispose();
      globalShortcut.unregisterAll();
      unhook();
      void Promise.allSettled([
        supervisor.shutdownAll(),
        youtube.close(),
        browser.close(),
      ]).finally(() => {
        indexer.close();
        winHost.disconnect();
        memory.close();
        app.exit(0);
      });
    });
  }).catch((err: unknown) => {
    console.error('[ammu] fatal Electron startup error:', err);
    app.quit();
  });
}

app.on('window-all-closed', () => app.quit());