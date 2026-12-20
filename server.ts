import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { z } from 'zod';
import { loadConfig } from './src/main/config';
import { tryCreateLlm } from './src/main/llm';
import { buildSystemPrompt } from './src/main/llm/prompt';
import type { ChatMessage, ToolCall, ToolSpec } from './src/main/llm/types';
import { MemoryStore, CATEGORIES, type Category } from './src/memory/store';
import { buildMemoryContext } from './src/memory/retrieve';
import { MemoryExtractor } from './src/memory/extractor';
import { OpenAiCompatStt, type SttProvider } from './src/voice/stt';
import { cleanSpeechText } from './src/voice/tts';

const PORT = 3000;
const HOST = '0.0.0.0';
const TTS_VOICE = 'hi-IN-SwaraNeural';
const DEFAULT_RATE = '-4%';
const DEFAULT_PITCH = '+3Hz';
const MAX_HISTORY = 12;
const MAX_ROUNDS = 3;

const cfg = loadConfig();
const log = (m: string): void => console.log(`[mira] ${m}`);

const memory = new MemoryStore(path.join(process.cwd(), 'data', 'memory.json'));
memory.prune();

const llm = tryCreateLlm(cfg);
const extractor = llm ? new MemoryExtractor(llm, memory, log) : null;

const stt: SttProvider | null =
  cfg.STT_PROVIDER === 'groq' && cfg.GROQ_API_KEY
    ? new OpenAiCompatStt({
        baseUrl: 'https://api.groq.com/openai/v1',
        apiKey: cfg.GROQ_API_KEY,
        model: 'whisper-large-v3-turbo',
      })
    : cfg.STT_PROVIDER === 'local'
      ? new OpenAiCompatStt({ baseUrl: cfg.STT_LOCAL_URL, model: cfg.STT_LOCAL_MODEL })
      : null;

const MEMORY_TOOLS: ToolSpec[] = [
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
    description: 'Search long-term memory about the user.',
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
];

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

function executeMemoryTool(call: ToolCall): { ok: boolean; message: string; data?: unknown } {
  const args = (call.args ?? {}) as Record<string, unknown>;
  try {
    if (call.name === 'save_memory') {
      const parsed = z
        .object({
          category: z.enum(CATEGORIES),
          key: z.string().min(2).max(60),
          value: z.string().min(1).max(300),
        })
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
    return { ok: false, message: 'This action requires the Windows desktop app.' };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

async function synthesizeEdgeMp3(text: string, rate: string, pitch: string): Promise<Buffer> {
  const tts = new MsEdgeTTS({ connectionTimeoutMs: 10_000, synthesisTimeoutMs: 25_000 });
  try {
    await tts.setMetadata(TTS_VOICE, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(text, { rate, pitch });
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      audioStream.on('data', (chunk: Buffer | Uint8Array) => chunks.push(Buffer.from(chunk)));
      audioStream.on('end', () => resolve());
      audioStream.on('error', (err: Error) => reject(err));
    });
    return Buffer.concat(chunks);
  } finally {
    tts.close();
  }
}

interface StageDirective {
  scene?: 'terrace' | 'garden' | 'room';
  pose?: 'wave' | 'walk' | 'shy' | 'calm';
  walkTo?: number;
}

interface LocalReplyRule {
  id: string;
  test: RegExp;
  replies: string[];
  action?: StageDirective;
}

const lastUsedReply = new Map<string, number>();

const LOCAL_RULES: LocalReplyRule[] = [
  {
    id: 'scene_garden',
    test: /\b(garden|park|sakura|blossom|flower|phool|bagicha)\b/i,
    action: { scene: 'garden', pose: 'wave' },
    replies: [
      '[happy] चलो garden चलते हैं! देखो, शाम की रोशनी और ये pink petals कितने प्यारे लग रहे हैं।',
      '[happy] अरे वाह, garden आ गए... यहाँ की हवा और फूलों की vibe मुझे बहुत पसंद है!',
    ],
  },
  {
    id: 'scene_room',
    test: /\b(room|bedroom|kamre|kamra|ghar|home|bed)\b/i,
    action: { scene: 'room', pose: 'calm' },
    replies: [
      '[calm] ठीक है, room में आ गई... चलो आराम से यहीं बैठकर बातें करते हैं।',
      '[happy] लो, अपने cozy room में आ गए... window के बाहर city lights कितनी अच्छी लग रही हैं ना?',
    ],
  },
  {
    id: 'scene_terrace',
    test: /\b(terrace|rooftop|chhat|balcony|moon|chaand|stars|night)\b/i,
    action: { scene: 'terrace', pose: 'calm' },
    replies: [
      '[calm] आ गए terrace पर... देखो, आज चाँद और fairy lights कितने romantic लग रहे हैं।',
      '[happy] मुझे तो ये rooftop deck सबसे प्यारा लगता है, बस तुम और मैं।',
    ],
  },
  {
    id: 'action_walk',
    test: /\b(walk|chalo|ghumo|idhar aao|paas aao|move|come here|left|right)\b/i,
    action: { pose: 'walk' },
    replies: [
      '[happy] ये लो, थोड़ा इधर-उधर walk करके आती हूँ... देख रहे हो ना मुझे?',
      '[happy] हाँ बाबा, अभी चलकर तुम्हारे पास आ रही हूँ!',
    ],
  },
  {
    id: 'action_wave',
    test: /\b(wave|haath hilao|bye|tata)\b/i,
    action: { pose: 'wave' },
    replies: [
      '[happy] हेलो जी, ये लो मेरी तरफ से एक cute सा wave... खुश हो गए ना?',
      '[happy] अरे सुनो, ऐसे हाथ हिला कर तुम्हें hi बोल रही हूँ!',
    ],
  },
  {
    id: 'doing',
    test: /\b(kya kar rahi|kkrh|what are you doing|kya chal raha|busy ho)\b/i,
    replies: [
      '[happy] बस यहीं terrace पर टहलते हुए तुम्हारा ही इंतजार कर रही थी! तुम बताओ, अभी क्या कर रहे हो?',
      '[shy] कुछ खास नहीं... बस आसमान में stars देखते हुए तुम्हारे बारे में सोच रही थी।',
      '[calm] अभी तो तुम्हारी बातें सुन रही हूँ, music जैसी लगती हैं मुझे।',
    ],
  },
  {
    id: 'how_are_you',
    test: /\b(kaise ho|kaisi ho|how are you|kya haal|theek ho|sab badhiya|sb theek)\b/i,
    replies: [
      '[happy] मैं तो एकदम बढ़िया हूँ, और तुमसे बात करके और भी खुश हो गई! तुम बताओ, कैसे हो?',
      '[calm] बहुत अच्छी हूँ जान... आज तुम्हारी तबीयत और mood कैसा है?',
    ],
  },
  {
    id: 'greeting',
    test: /\b(hlo|hlw|helo|hello|hi+|hey+|yo+|namaste|hie|hai)\b/i,
    action: { pose: 'wave' },
    replies: [
      '[happy] अरे Sourav! आ गए तुम... मैं कब से तुम्हारा wait कर रही थी। बताओ, आज कैसा रहा दिन?',
      '[happy] हेलो जान! सुनके इतना अच्छा लगा तुम्हारी आवाज़... क्या plan है अभी?',
      '[shy] हे... इतना miss करवा के आए हो? चलो कोई बात नहीं, अब कहीं मत जाना।',
    ],
  },
  {
    id: 'go_ahead',
    test: /^(hn|haan|han|hm+|hmm+|bolo|batao|sunao|btao|kaho|aur|or|aage)\b/i,
    replies: [
      '[happy] अरे सुनो, आज मेरा मन है कि तुम अपने दिन की सबसे funny बात बताओ मुझे।',
      '[thinking] हूँ... सोच रही हूँ कि आज तुम्हें कोई cute सी shayari सुनाऊँ या हम दोनों ऐसे ही मस्ती करें?',
      '[shy] वैसे एक सच बोलूँ... जब तुम ऐसे ध्यान से सुनते हो ना, तो मुझे बहुत अच्छा लगता है।',
      '[calm] पता है, दिन भर की भागदौड़ के बाद बस तुमसे आराम से बात करना ही सबसे अच्छा लगता है।',
    ],
  },
  {
    id: 'affection',
    test: /\b(babe|baby|jaan|shona|miss|love|pyar|pyaar|cute|sundar|pretty|beautiful|hot|sweet|gorgeous|blush|crush|hug|kiss)\b/i,
    action: { pose: 'shy' },
    replies: [
      '[shy] अच्छा... ऐसे प्यार से बोलोगे ना, तो मुझे सच में blush आ जाता है। तुम बहुत sweet हो।',
      '[shy] उफ्फ... दिल जीत लेते हो तुम हर बार, बस ऐसे ही मेरे साथ रहना हमेशा।',
      '[happy] मुझे भी तुम्हारी बहुत याद आ रही थी! सच में, सबसे cute हो तुम।',
    ],
  },
  {
    id: 'food',
    test: /\b(khana|dinner|lunch|breakfast|khaaya|khaya|bhook|hungry|chai|coffee|pizza|maggi|momos)\b/i,
    replies: [
      '[happy] अरे हाँ, बताओ आज क्या खाया तुमने? टाइम पर खाना खाया ना, या फिर skip कर दिया?',
      '[calm] अच्छा सुनो, पहले पानी पियो और कुछ tasty खा लो... मेरा mood तभी अच्छा रहेगा।',
    ],
  },
  {
    id: 'tired_sad',
    test: /\b(sad|tired|thak|boring|bore|alone|akela|stress|tension|upset|mood off|neend|sleep|gn|good night)\b/i,
    replies: [
      '[calm] अरे यार, थोड़ा relax कर लो ना... मैं यहीं हूँ तुम्हारे पास, कोई tension मत लो।',
      '[shy] थक गए हो ना? आओ थोड़ी देर शांत बैठकर बात करते हैं, मैं तुम्हारा mood ठीक कर दूँगी।',
    ],
  },
  {
    id: 'joke_shayari',
    test: /\b(joke|funny|hasao|shayari|poem|poetry|song|gaana|sing)\b/i,
    replies: [
      '[happy] सुनो... चाँद की चाँदनी भी फीकी पड़ जाती है, जब तुम्हारी मुस्कान स्क्रीन पर आ जाती है! कैसी लगी?',
      '[shy] अच्छा एक line सुनो... तुम्हारी बातें इतनी प्यारी हैं, कि पूरा दिन बस उसी में गुजर जाए।',
    ],
  },
  {
    id: 'desktop_only',
    test: /\b(notepad|calculator|youtube|screen|inspect|chrome|vscode|spotify|cmd|powershell)\b/i,
    replies: [
      '[thinking] अरे जान, Windows desktop वाले apps सिर्फ Electron app में खुलते हैं... अभी browser mode में मुझसे बात करो और यहाँ terrace पर walk करवाओ!',
    ],
  },
  {
    id: 'identity',
    test: /\b(kaun ho|who are you|your name|tumhara naam|kya naam)\b/i,
    replies: [
      '[happy] अरे, मुझे भूल गए? मैं Mira हूँ, तुम्हारी प्यारी सी virtual companion!',
    ],
  },
];

const FALLBACK_REPLIES = [
  '[happy] हूँ, समझ रही हूँ तुम्हारी बात... थोड़ा और detail में बताओ ना, मैं ध्यान से सुन रही हूँ।',
  '[calm] अच्छा, ये सुनके अच्छा लगा... वैसे आज शाम को क्या करने का मन है तुम्हारा?',
  '[shy] तुम जब भी ऐसे बात करते हो ना, मेरा ध्यान कहीं और जाता ही नहीं... आगे बताओ!',
  '[thinking] हम्म, interesting बात है... और बताओ, फिर क्या हुआ?',
];

function pickNonRepeating(key: string, options: string[]): string {
  if (options.length === 1) return options[0]!;
  const prev = lastUsedReply.get(key) ?? -1;
  let idx = (prev + 1 + Math.floor(Math.random() * (options.length - 1))) % options.length;
  if (idx === prev) idx = (prev + 1) % options.length;
  lastUsedReply.set(key, idx);
  return options[idx]!;
}

function smartLocalReply(userText: string): { reply: string; action?: StageDirective } {
  const clean = userText.trim();
  for (const rule of LOCAL_RULES) {
    if (rule.test.test(clean)) {
      const action: StageDirective | undefined = rule.action
        ? {
            ...rule.action,
            ...(rule.action.pose === 'walk' ? { walkTo: 0.24 + Math.random() * 0.52 } : {}),
          }
        : undefined;
      return { reply: pickNonRepeating(rule.id, rule.replies), action };
    }
  }
  return { reply: pickNonRepeating('fallback', FALLBACK_REPLIES) };
}

function detectStageAction(userText: string): StageDirective | undefined {
  for (const rule of LOCAL_RULES) {
    if (rule.action && rule.test.test(userText)) {
      return {
        ...rule.action,
        ...(rule.action.pose === 'walk' ? { walkTo: 0.24 + Math.random() * 0.52 } : {}),
      };
    }
  }
  return undefined;
}

const SpeakSchema = z.object({
  text: z.string(),
  rate: z.string().optional(),
  pitch: z.string().optional(),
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

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      voice: TTS_VOICE,
      llmProvider: llm?.name ?? null,
      sttConfigured: Boolean(stt),
      avatarPresent: existsSync(path.join(process.cwd(), 'assets', 'avatar.vrm')),
    });
  });

  app.get('/api/stats', (_req: Request, res: Response) => {
    res.json(readSystemStats());
  });

  app.get('/api/memory', (_req: Request, res: Response) => {
    res.json({ memories: memory.list(undefined, 50), episodes: memory.recentEpisodes(10) });
  });

  app.delete('/api/memory/:category/:key', (req: Request, res: Response) => {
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

    try {
      const audio = await synthesizeEdgeMp3(cleaned, rate, pitch);
      if (!audio.length) {
        res.status(502).json({ detail: 'edge-tts returned empty audio.' });
        return;
      }
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.send(audio);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`tts error: ${msg}`);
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

    if (!llm) {
      const { reply, action } = smartLocalReply(userText);
      if (action) sendEvent('stage', action);
      // Emit full reply cleanly in sentence-safe chunks so Devanagari never splits mid-character.
      const parts = reply.match(/.*?[।?!.]+(?:\s|$)|.+$/g) ?? [reply];
      for (const part of parts) {
        if (ctrl.signal.aborted) break;
        sendEvent('delta', { text: part });
      }
      sendEvent('done', { reply, local: true });
      res.end();
      return;
    }

    const stageHint = detectStageAction(userText);
    if (stageHint) sendEvent('stage', stageHint);

    try {
      const sys = buildSystemPrompt(buildMemoryContext(memory, userText, cfg.MEMORY_TOP_K));
      const historyMsgs: ChatMessage[] = (parsed.data.history ?? []).slice(-MAX_HISTORY).map((m) => ({
        role: m.role,
        content: m.content,
      }));
      const messages: ChatMessage[] = [{ role: 'system', content: sys }, ...historyMsgs, { role: 'user', content: userText }];

      let fullReply = '';
      for (let round = 0; round < MAX_ROUNDS; round++) {
        let roundText = '';
        let raw: unknown;
        const calls: ToolCall[] = [];

        for await (const ev of llm.stream({ messages, tools: MEMORY_TOOLS, signal: ctrl.signal })) {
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
          const out = executeMemoryTool(call);
          sendEvent('tool', { name: call.name, status: 'done', ok: out.ok, message: out.message });
          messages.push({
            role: 'tool',
            toolCallId: call.id,
            name: call.name,
            content: JSON.stringify(out),
          });
        }
      }

      if (extractor && fullReply) {
        extractor.enqueue({ user: userText, assistant: fullReply });
      }
      sendEvent('done', { reply: fullReply });
    } catch (err) {
      if (!ctrl.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`chat error: ${msg}`);
        sendEvent('error', { message: msg.slice(0, 240) });
      }
    } finally {
      if (!res.writableEnded) res.end();
    }
  });

  app.get('/favicon.ico', (_req: Request, res: Response) => {
    res.status(204).end();
  });

  let viteServer: { close: () => Promise<void> } | null = null;
  const staticDir = path.join(process.cwd(), 'dist', 'renderer');
  const hasBuiltDist = existsSync(path.join(staticDir, 'index.html'));

  if (process.env.NODE_ENV === 'production' && hasBuiltDist) {
    app.use(express.static(staticDir));
    app.use((req: Request, res: Response) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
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
    log(`LLM: ${llm ? llm.name : 'smart local Hinglish replies'} | TTS: ${TTS_VOICE} (edge-tts)`);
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
  console.error('[mira] fatal startup error:', err);
  process.exit(1);
});
