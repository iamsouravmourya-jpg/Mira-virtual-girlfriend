import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { z } from 'zod';
import { DagStore } from './src/core/orchestrator/dag-store';
import { loadConfig, REPO_ROOT } from './src/main/config';
import { createLlm } from './src/main/llm';
import { localReply, type StageDirective } from './src/main/llm/local';
import { buildSystemPrompt } from './src/main/llm/prompt';
import type { ChatMessage, ToolCall, ToolSpec } from './src/main/llm/types';
import { PolicyStore } from './src/main/security/policy-store';
import { CivicFirewall } from './src/main/security/firewall';
import { WorkspaceIndexer } from './src/main/search/indexer';
import { ProcessSupervisor } from './src/main/supervisor/watchdog';
import { AudioFsm } from './src/main/voice/audio-fsm';
import { SelfAwarenessService } from './src/main/self/awareness';
import { MemoryStore, CATEGORIES, type Category } from './src/memory/store';
import { buildMemoryContext } from './src/memory/retrieve';
import { MemoryExtractor } from './src/memory/extractor';
import { OpenAiCompatStt, type SttProvider } from './src/voice/stt';
import { ALLOWED_EDGE_VOICES, cleanSpeechText } from './src/voice/clean';
import { WebKnowledgeService } from './src/tools/web';

const PORT = Number(process.env.PORT || 3000);
const HOST = '127.0.0.1';
const ASSET_ONLY = process.env.AMMU_ASSET_SERVER_ONLY === '1';
const LAUNCH_TOKEN = process.env.AMMU_LAUNCH_TOKEN?.trim() || '';
const RUNTIME_TOKEN = LAUNCH_TOKEN || randomBytes(32).toString('base64url');
const TTS_VOICE = 'hi-IN-SwaraNeural';
const DEFAULT_RATE = '-2%';
const DEFAULT_PITCH = '+1Hz';
const MAX_HISTORY = 12;
const MAX_ROUNDS = 3;

const cfg = loadConfig();
const log = (m: string): void => console.log(`[ammu] ${m}`);
log(`repo root resolved: ${REPO_ROOT} (mode=${ASSET_ONLY ? 'asset_only' : 'web_preview'}, host=${HOST}:${PORT})`);

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function safeTokenMatch(candidate: string, expected: string): boolean {
  const a = Buffer.from(candidate);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function requireBearerAuth(req: Request, res: Response, next: NextFunction): void {
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    res.status(403).json({ error: 'Forbidden: loopback only.' });
    return;
  }
  const authHeader = req.headers.authorization ?? '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token || !safeTokenMatch(token, RUNTIME_TOKEN)) {
    res.status(401).json({ error: 'Unauthorized: missing or invalid Bearer token.' });
    return;
  }
  next();
}

let prevCpu = os.cpus().map((c) => c.times);
function readSystemStats() {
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
  return {
    cpuPct,
    ramPct: Math.round((usedMem / totalMem) * 100),
    ramUsedGb: Math.round((usedMem / 1024 ** 3) * 10) / 10,
    ramTotalGb: Math.round((totalMem / 1024 ** 3) * 10) / 10,
    uptimeMin: Math.floor(os.uptime() / 60),
  };
}

async function synthesizeEdgeMp3(text: string, rate: string, pitch: string, voice: string): Promise<Buffer> {
  const tts = new MsEdgeTTS({ connectionTimeoutMs: 10_000, synthesisTimeoutMs: 25_000 });
  try {
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(text, { rate, pitch });
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      audioStream.on('data', (chunk: Buffer | Uint8Array) => chunks.push(Buffer.from(chunk)));
      audioStream.on('end', () => resolve());
      audioStream.on('error', (err: Error) => reject(err));
    });
    return Buffer.concat(chunks);
  } finally {
    try {
      tts.close();
    } catch {
      /* ignore websocket teardown errors */
    }
  }
}

const SpeakSchema = z.object({
  text: z.string(),
  rate: z.string().optional(),
  pitch: z.string().optional(),
  voice: z.string().optional(),
});

const ChatSchema = z.object({
  text: z.string().min(1).max(2000),
  history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string(),
      }),
    )
    .max(20)
    .optional(),
});

async function startServer(): Promise<void> {
  const app = express();
  app.use(express.json({ limit: '10mb' }));

  // In Electron managed mode (AMMU_ASSET_SERVER_ONLY=1), server.ts NEVER creates a second MemoryStore/Orchestrator.
  const dataDir = path.join(REPO_ROOT, 'data');
  const memory = ASSET_ONLY
    ? null
    : new MemoryStore(path.join(dataDir, 'ammu_brain.db'), [path.join(dataDir, 'memory.json')]);
  memory?.prune();

  const policy = ASSET_ONLY ? null : new PolicyStore(path.join(dataDir, 'security-policy.json'), [REPO_ROOT]);
  const firewall = policy ? new CivicFirewall(policy) : null;
  const indexer = firewall ? new WorkspaceIndexer(path.join(dataDir, 'ammu_search.db'), firewall) : null;
  if (indexer && policy) {
    void Promise.resolve().then(() => indexer.indexAuthorizedRoots(policy.listAuthorizedRoots(), 1500));
  }
  const webKnowledge = memory
    ? new WebKnowledgeService({
        tavilyApiKey: cfg.TAVILY_API_KEY,
        braveApiKey: cfg.BRAVE_SEARCH_API_KEY,
        googleCseApiKey: cfg.GOOGLE_CSE_API_KEY,
        googleCseCx: cfg.GOOGLE_CSE_CX,
        searxngUrl: cfg.SEARXNG_URL,
        kg: memory.kg,
        log,
      })
    : null;

  const stack = ASSET_ONLY ? null : createLlm(cfg, log);
  const llm = stack?.provider ?? null;
  const extractor = memory && llm ? new MemoryExtractor(llm, memory, log) : null;
  const dagStore = memory ? new DagStore(memory.brain) : null;
  const webSupervisor = ASSET_ONLY ? null : new ProcessSupervisor(log);
  const webAudioFsm = ASSET_ONLY
    ? null
    : new AudioFsm({
        onPhaseChange: () => undefined,
        onStopAudio: () => undefined,
        onResumeMic: () => undefined,
      });
  const awareness =
    !ASSET_ONLY && webSupervisor && policy && webAudioFsm && stack && dagStore
      ? new SelfAwarenessService({
          supervisor: webSupervisor,
          policy,
          audioFsm: webAudioFsm,
          llm: stack.provider,
          dagStore,
          wakeEngine: () => 'vad_cloud',
        })
      : null;

  const stt: SttProvider | null =
    ASSET_ONLY
      ? null
      : cfg.STT_PROVIDER === 'groq' && cfg.GROQ_API_KEY
        ? new OpenAiCompatStt({
            baseUrl: 'https://api.groq.com/openai/v1',
            apiKey: cfg.GROQ_API_KEY,
            model: 'whisper-large-v3-turbo',
            fallbackModel: 'whisper-large-v3',
            log,
          })
        : cfg.STT_PROVIDER === 'local'
          ? new OpenAiCompatStt({ baseUrl: cfg.STT_LOCAL_URL, model: cfg.STT_LOCAL_MODEL, log })
          : null;

  const WEB_TOOLS: ToolSpec[] = [
    {
      name: 'save_memory',
      description: 'Save a durable fact the user explicitly asked you to remember.',
      parameters: {
        type: 'object',
        properties: {
          category: { type: 'string', enum: [...CATEGORIES] },
          key: { type: 'string' },
          value: { type: 'string' },
        },
        required: ['category', 'key', 'value'],
      },
    },
    {
      name: 'search_memory',
      description: 'Search long-term SQLite FTS5 memory about Sourav Sir.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
    },
    {
      name: 'delete_memory',
      description: 'Forget a stored memory fact.',
      parameters: {
        type: 'object',
        properties: {
          category: { type: 'string', enum: [...CATEGORIES] },
          key: { type: 'string' },
        },
        required: ['category', 'key'],
      },
    },
    {
      name: 'search_workspace',
      description: 'Sub-50ms FTS5 search across authorized workspace folders.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
    },
    {
      name: 'web_search_knowledge',
      description: 'Headless multi-source internet search with KG TTL caching and untrusted data fencing.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          limit: { type: 'number' },
          forceRefresh: { type: 'boolean' },
        },
        required: ['query'],
      },
    },
    {
      name: 'fetch_clean_markdown',
      description: 'Fetch a public http/https webpage headlessly via DNS-pinned HTTP and convert it to clean Markdown.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          maxChars: { type: 'number' },
          forceRefresh: { type: 'boolean' },
        },
        required: ['url'],
      },
    },
  ];

  async function executeWebTool(call: ToolCall): Promise<{ ok: boolean; message: string; data?: unknown }> {
    if (!memory) return { ok: false, message: 'Single-brain managed by Electron Main.' };
    const args = (call.args ?? {}) as Record<string, unknown>;
    try {
      if (call.name === 'save_memory') {
        const parsed = z
          .object({ category: z.enum(CATEGORIES), key: z.string().min(2).max(60), value: z.string().min(1).max(300) })
          .parse(args);
        const r = memory.upsert({ ...parsed, confidence: 0.95 });
        return { ok: true, message: `Memory ${r.action}.`, data: r.memory };
      }
      if (call.name === 'search_memory') {
        const parsed = z.object({ query: z.string().min(1).max(100) }).parse(args);
        const hits = memory.search(parsed.query, 5).map((m) => ({ category: m.category, key: m.key, value: m.value }));
        return { ok: true, message: 'Results.', data: hits };
      }
      if (call.name === 'delete_memory') {
        const parsed = z.object({ category: z.enum(CATEGORIES), key: z.string().min(2).max(60) }).parse(args);
        const deleted = memory.delete(parsed.category, parsed.key);
        return deleted ? { ok: true, message: 'Forgotten.' } : { ok: false, message: 'No such memory.' };
      }
      if (call.name === 'search_workspace' && indexer && policy) {
        const parsed = z.object({ query: z.string().min(1).max(120) }).parse(args);
        const res = await indexer.search(parsed.query, policy.listAuthorizedRoots(), 10);
        return { ok: true, message: `Found ${res.hits.length} match(es) in ${res.durationMs}ms.`, data: res };
      }
      if (call.name === 'web_search_knowledge' && webKnowledge) {
        const parsed = z
          .object({
            query: z.string().min(2).max(240),
            limit: z.number().int().min(1).max(8).optional(),
            forceRefresh: z.boolean().optional(),
          })
          .parse(args);
        const res = await webKnowledge.searchKnowledge(parsed.query, {
          limit: parsed.limit,
          forceRefresh: parsed.forceRefresh,
        });
        return {
          ok: true,
          message: `Searched via ${res.adapter} (${res.volatility}, ${res.hits.length} result(s)).`,
          data: res.fencedMarkdown,
        };
      }
      if (call.name === 'fetch_clean_markdown' && webKnowledge) {
        const parsed = z
          .object({
            url: z.string().min(8).max(500),
            maxChars: z.number().int().min(400).max(12000).optional(),
            forceRefresh: z.boolean().optional(),
          })
          .parse(args);
        const page = await webKnowledge.fetchCleanMarkdown(parsed.url, {
          maxChars: parsed.maxChars,
          forceRefresh: parsed.forceRefresh,
        });
        return { ok: true, message: `Fetched "${page.title}".`, data: page.fencedMarkdown };
      }
      return { ok: false, message: 'This action requires the Windows desktop app.' };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  }

  // Loopback-only health & web-preview token bootstrap (never exposes AMMU_LAUNCH_TOKEN in managed mode)
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      pid: process.pid,
      mode: ASSET_ONLY ? 'asset_only' : 'web_preview',
      voice: TTS_VOICE,
      llmProvider: stack?.label ?? 'Electron Main',
      llmChain: stack?.chain ?? ['electron-main'],
      sttConfigured: Boolean(stt),
      avatarPresent: existsSync(path.join(REPO_ROOT, 'assets', 'avatar.vrm')),
    });
  });

  app.get('/api/auth/bootstrap', (req: Request, res: Response) => {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      res.status(403).json({ error: 'Loopback only.' });
      return;
    }
    if (LAUNCH_TOKEN) {
      res.json({ mode: 'managed' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ mode: 'web_preview', token: RUNTIME_TOKEN });
  });

  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    if (req.path === '/health' || req.path === '/auth/bootstrap') {
      next();
      return;
    }
    requireBearerAuth(req, res, next);
  });

  app.get('/api/stats', (_req: Request, res: Response) => {
    res.json(readSystemStats());
  });

  app.get('/api/self-state', (_req: Request, res: Response) => {
    if (!awareness) {
      res.status(409).json({ error: 'Electron Main owns self-awareness telemetry.' });
      return;
    }
    res.json(awareness.capture());
  });

  app.get('/api/dags', (_req: Request, res: Response) => {
    if (!dagStore) {
      res.json({ dags: [] });
      return;
    }
    res.json({ dags: dagStore.listDags(12) });
  });

  app.get('/api/memory', (_req: Request, res: Response) => {
    if (!memory) {
      res.status(409).json({ error: 'Electron Main owns memory in asset_only mode.' });
      return;
    }
    res.json({ memories: memory.list(undefined, 50), episodes: memory.recentEpisodes(10) });
  });

  app.delete('/api/memory/:category/:key', (req: Request, res: Response) => {
    if (!memory) {
      res.status(409).json({ error: 'Electron Main owns memory in asset_only mode.' });
      return;
    }
    const cat = req.params.category as Category;
    if (!CATEGORIES.includes(cat)) {
      res.status(400).json({ error: 'Invalid category.' });
      return;
    }
    res.json({ ok: memory.delete(cat, String(req.params.key)) });
  });

  app.post('/api/speak', async (req: Request, res: Response) => {
    const parsed = SpeakSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ detail: 'Invalid request body.' });
      return;
    }
    const cleaned = cleanSpeechText(parsed.data.text);
    if (!cleaned) {
      res.status(400).json({ detail: 'Text is empty after speech cleanup.' });
      return;
    }
    const rate = parsed.data.rate?.trim() || DEFAULT_RATE;
    const pitch = parsed.data.pitch?.trim() || DEFAULT_PITCH;
    const reqVoice = parsed.data.voice?.trim() ?? '';
    const voice = (ALLOWED_EDGE_VOICES as readonly string[]).includes(reqVoice) ? reqVoice : TTS_VOICE;

    try {
      const audio = await synthesizeEdgeMp3(cleaned, rate, pitch, voice);
      if (!audio.length) {
        log('[TTS] error: edge-tts returned 0 bytes');
        res.status(502).json({ detail: 'edge-tts returned empty audio.' });
        return;
      }
      log(`[TTS] synthesized ${audio.length} bytes (${cleaned.length} chars, voice=${voice})`);
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.send(audio);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`[TTS] error: ${msg}`);
      res.status(502).json({ detail: `edge-tts synthesis failed: ${msg}` });
    }
  });

  app.post('/api/transcribe', async (req: Request, res: Response) => {
    if (!stt) {
      res.status(501).json({ error: 'No STT backend configured (set GROQ_API_KEY or STT_LOCAL_URL).' });
      return;
    }
    const body = req.body as { audioBase64?: string; mime?: string };
    if (!body?.audioBase64) {
      res.status(400).json({ error: 'Missing audioBase64.' });
      return;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20_000);
    try {
      const bytes = new Uint8Array(Buffer.from(body.audioBase64, 'base64'));
      const text = await stt.transcribe({ data: bytes, mime: body.mime || 'audio/webm' }, ctrl.signal);
      res.json({ text });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      clearTimeout(timer);
    }
  });

  app.post('/api/chat', async (req: Request, res: Response) => {
    if (ASSET_ONLY || !llm || !memory) {
      res.status(409).json({ error: 'Chat brain runs in Electron Main IPC.' });
      return;
    }
    const parsed = ChatSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid chat payload.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const sendEvent = (event: string, data: unknown): void => {
      if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const ctrl = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ctrl.abort();
    });

    const userText = parsed.data.text.trim();
    const stageHint: StageDirective | undefined = localReply(userText).action;
    if (stageHint) sendEvent('stage', stageHint);

    try {
      const selfBlock = awareness ? awareness.formatPromptBlock() : '';
      const sys = buildSystemPrompt(buildMemoryContext(memory, userText, cfg.MEMORY_TOP_K), selfBlock);
      const historyMsgs: ChatMessage[] = (parsed.data.history ?? []).slice(-MAX_HISTORY).map((m) => ({
        role: m.role,
        content: m.content,
      }));
      const messages: ChatMessage[] = [{ role: 'system', content: sys }, ...historyMsgs, { role: 'user', content: userText }];

      let fullReply = '';
      let localFallback: { reply: string } | null = null;
      for (let round = 0; round < MAX_ROUNDS; round++) {
        let roundText = '';
        let raw: unknown;
        const calls: ToolCall[] = [];

        for await (const ev of llm.stream({ messages, tools: WEB_TOOLS, signal: ctrl.signal })) {
          if (ev.type === 'text') {
            roundText += ev.delta;
            sendEvent('delta', { text: ev.delta });
          } else if (ev.type === 'tool_call') {
            calls.push(ev.call);
          } else {
            raw = ev.providerRaw;
          }
        }
        fullReply += roundText;
        if (calls.length === 0) break;

        messages.push({ role: 'assistant', content: roundText, toolCalls: calls, providerRaw: raw });
        for (const call of calls) {
          sendEvent('tool', { name: call.name, status: 'start' });
          const out = await executeWebTool(call);
          sendEvent('tool', { name: call.name, status: 'done', ok: out.ok, message: out.message });
          messages.push({
            role: 'tool',
            toolCallId: call.id,
            name: call.name,
            content: JSON.stringify(out),
          });
        }
      }

      if (!fullReply.trim()) {
        localFallback = localReply(userText);
        fullReply = localFallback.reply;
        const parts = fullReply.match(/.*?[।?!.]+(?:\s|$)|.+$/g) ?? [fullReply];
        for (const part of parts) sendEvent('delta', { text: part });
      }

      if (extractor && fullReply) {
        extractor.enqueue({ user: userText, assistant: fullReply });
      }
      sendEvent('done', { reply: fullReply, local: Boolean(localFallback) });
    } catch (err) {
      if (!ctrl.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`chat error: ${msg}`);
        sendEvent('error', { message: msg.slice(0, 240) });
        const { reply } = localReply(userText);
        const parts = reply.match(/.*?[।?!.]+(?:\s|$)|.+$/g) ?? [reply];
        for (const part of parts) sendEvent('delta', { text: part });
        sendEvent('done', { reply, local: true });
      }
    } finally {
      if (!res.writableEnded) res.end();
    }
  });

  app.get('/favicon.ico', (_req: Request, res: Response) => {
    res.status(204).end();
  });

  let viteServer: { close: () => Promise<void> } | null = null;
  const staticDir = path.join(REPO_ROOT, 'dist', 'renderer');
  const hasBuiltDist = existsSync(path.join(staticDir, 'index.html'));

  if (process.env.NODE_ENV === 'production' && hasBuiltDist) {
    app.use(express.static(staticDir, { extensions: ['html'], index: false }));
    app.use((req: Request, res: Response) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.sendFile(path.join(staticDir, 'index.html'));
    });
  } else {
    if (process.env.NODE_ENV === 'production' && !hasBuiltDist) {
      log('dist/renderer not found; falling back to Vite dev middleware.');
    }
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, allowedHosts: true, hmr: false },
      appType: 'spa',
    });
    viteServer = vite;
    app.use(vite.middlewares);
  }

  const httpServer = app.listen(PORT, HOST, () => {
    log(`Server listening on http://${HOST}:${PORT}`);
  });

  httpServer.on('error', (err) => {
    log(`server listen error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`received ${signal}, shutting down`);
    const forceTimer = setTimeout(() => process.exit(0), 2000);
    forceTimer.unref();
    webAudioFsm?.dispose();
    indexer?.close();
    memory?.close();
    httpServer.close(() => {
      Promise.resolve(viteServer?.close())
        .catch(() => {})
        .finally(() => process.exit(0));
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('[ammu] fatal startup error:', err);
  process.exit(1);
});
