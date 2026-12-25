import { SentenceSplitter, stripMoodTags } from '../voice/sentence';
import { VoiceQueue } from './voice-queue';
import type {
  AssistantState,
  AudioPhase,
  DagSummary,
  MainToRendererEvents,
  MicWire,
  MiraApi,
  Mood,
  RendererToMainEvents,
  SelfStateSnapshot,
  SystemStats,
} from '../shared/ipc';

type Listener<K extends keyof MainToRendererEvents> = (payload: MainToRendererEvents[K]) => void;

const TTS_ENDPOINT =
  ((import.meta as { env?: Record<string, string> }).env?.VITE_TTS_ENDPOINT as string | undefined) || '/api/speak';

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Installs window.mira in standard browser environments so the renderer works
 * identically with either Electron IPC or the Express/Vite web server.
 */
export function installWebBridge(): void {
  if (typeof window !== 'undefined' && window.mira) return;

  const listeners = new Map<string, Set<Listener<keyof MainToRendererEvents>>>();
  const emit = <K extends keyof MainToRendererEvents>(ch: K, payload: MainToRendererEvents[K]): void => {
    const set = listeners.get(ch);
    if (!set) return;
    for (const cb of set) (cb as Listener<K>)(payload);
  };

  let bearerToken = '';
  const authHeaders = (): Record<string, string> =>
    bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {};

  let state: AssistantState = 'idle';
  let phase: AudioPhase = 'IDLE';
  let epoch = 1;
  let activeChatCtrl: AbortController | null = null;
  let activeTurnId = '';
  let history: { role: 'user' | 'assistant'; content: string }[] = [];
  let pttTurnId: string | null = null;
  let sttConfigured = false;
  let speechRecognition: {
    lang: string;
    interimResults: boolean;
    onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
    onerror: ((ev: { error: string }) => void) | null;
    onend: (() => void) | null;
    start(): void;
    stop(): void;
  } | null = null;
  let browserListening = false;

  const PHASE_MAP: Record<AssistantState, AudioPhase> = {
    idle: 'IDLE',
    listening: 'LISTENING',
    transcribing: 'TRANSCRIBING',
    thinking: 'THINKING',
    acting: 'THINKING',
    speaking: 'SPEAKING',
  };

  const setState = (next: AssistantState): void => {
    state = next;
    phase = PHASE_MAP[next];
    emit('audio:phase', { phase, epoch });
    emit('state:change', { state: next });
    if (next === 'thinking' || next === 'acting') emit('avatar:mood', { mood: 'thinking' });
  };

  const voiceQueue = new VoiceQueue({
    endpoint: TTS_ENDPOINT,
    getHeaders: authHeaders,
    onChunk: (chunk) => emit('audio:chunk', chunk),
    onSpeakingStart: () => setState('speaking'),
    onMoodChange: (mood: Mood) => emit('avatar:mood', { mood }),
    onError: (msg) => {
      emit('action:log', { text: msg, ok: false });
      emit('notice', { level: 'error', message: `Voice (TTS): ${msg}` });
    },
  });

  const cancelTurn = (reason: 'barge_in' | 'cancel'): void => {
    activeChatCtrl?.abort();
    activeChatCtrl = null;
    voiceQueue.cancel();
    if (browserListening && speechRecognition) {
      browserListening = false;
      try {
        speechRecognition.stop();
      } catch {
        /* ignore */
      }
    }
    if (pttTurnId) {
      emit('mic:stop', { turnId: pttTurnId });
      pttTurnId = null;
    }
    epoch++;
    emit('audio:stop', { reason, epoch });
    emit('avatar:mood', { mood: 'calm' });
    setState('idle');
    emit('mic:resume', { epoch });
  };

  const ensureAuth = async (): Promise<void> => {
    if (bearerToken) return;
    try {
      const res = await fetch('/api/auth/bootstrap');
      if (res.ok) {
        const data = (await res.json()) as { mode?: string; token?: string };
        if (data.token) bearerToken = data.token;
      }
    } catch {
      /* ignore transient bootstrap errors */
    }
  };

  const runChat = async (rawText: string): Promise<void> => {
    const text = rawText.trim();
    if (!text) return;

    cancelTurn('barge_in');
    await ensureAuth();
    const turnId = crypto.randomUUID();
    activeTurnId = turnId;
    epoch++;
    const turnEpoch = epoch;
    const ctrl = new AbortController();
    activeChatCtrl = ctrl;

    emit('transcript', { role: 'user', text });
    const isTaskPrompt =
      /\b(screen|whatsapp|chrome|window|windows|website|site|tab|tabs|clipboard|memory|scroll|youtube|gmail|open|check|read|reply|send|kholo|dekho|padho|bhejo|likho|band|batao)\b/i.test(
        text,
      );
    setState(isTaskPrompt ? 'acting' : 'thinking');
    voiceQueue.begin(turnId, 'calm', turnEpoch);

    const splitter = new SentenceSplitter();
    let rawReply = '';

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ text, history: history.slice(-12) }),
        signal: ctrl.signal,
      });

      if (!res.ok || !res.body) {
        throw new Error(`Chat server error (${res.status})`);
      }

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let eventName = 'message';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });

        let idx = buf.indexOf('\n');
        while (idx >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, '');
          buf = buf.slice(idx + 1);
          if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            const dataStr = line.slice(5).trim();
            if (dataStr) {
              let data: Record<string, unknown> | null = null;
              try {
                data = JSON.parse(dataStr) as Record<string, unknown>;
              } catch {
                data = null;
              }
              if (data) {
                if (eventName === 'delta' && typeof data.text === 'string') {
                  rawReply += data.text;
                  for (const utt of splitter.push(data.text)) {
                    voiceQueue.enqueue(utt);
                  }
                } else if (eventName === 'stage') {
                  emit('stage:action', {
                    scene: data.scene as 'terrace' | 'garden' | 'room' | undefined,
                    pose: data.pose as 'wave' | 'walk' | 'shy' | 'calm' | undefined,
                    walkTo: typeof data.walkTo === 'number' ? data.walkTo : undefined,
                  });
                } else if (eventName === 'tool') {
                  const name = String(data.name ?? 'tool');
                  if (data.status === 'start') {
                    emit('action:log', { text: `▶ ${name}()` });
                  } else {
                    emit('action:log', {
                      text: `${data.ok ? '✓' : '✗'} ${name}: ${String(data.message ?? '')}`,
                      ok: Boolean(data.ok),
                    });
                  }
                } else if (eventName === 'error') {
                  emit('notice', { level: 'error', message: String(data.message ?? 'LLM stream error') });
                }
              }
            }
          } else if (line === '') {
            eventName = 'message';
          }
          idx = buf.indexOf('\n');
        }
      }

      for (const utt of splitter.flush()) {
        voiceQueue.enqueue(utt);
      }

      const cleanTranscript = stripMoodTags(rawReply);
      if (cleanTranscript) {
        emit('transcript', { role: 'assistant', text: cleanTranscript });
        history = [...history, { role: 'user' as const, content: text }, { role: 'assistant' as const, content: rawReply }].slice(-12);
      }

      const queuedAudio = await voiceQueue.finish();
      if (!queuedAudio && activeChatCtrl === ctrl) {
        activeChatCtrl = null;
        emit('avatar:mood', { mood: 'calm' });
        setState('idle');
        emit('mic:resume', { epoch: turnEpoch });
      }
    } catch (err) {
      if (!ctrl.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        emit('notice', { level: 'error', message: msg });
        emit('avatar:mood', { mood: 'calm' });
        setState('idle');
        emit('mic:resume', { epoch: turnEpoch });
      }
    } finally {
      if (activeChatCtrl === ctrl && state !== 'speaking') {
        activeChatCtrl = null;
      }
    }
  };

  const toggleBrowserSpeech = (): void => {
    const win = window as unknown as {
      SpeechRecognition?: new () => NonNullable<typeof speechRecognition>;
      webkitSpeechRecognition?: new () => NonNullable<typeof speechRecognition>;
    };
    const Ctor = win.SpeechRecognition ?? win.webkitSpeechRecognition;
    if (!Ctor) {
      emit('notice', { level: 'info', message: 'Voice input needs microphone + Chromium SpeechRecognition or GROQ_API_KEY.' });
      return;
    }

    if (browserListening && speechRecognition) {
      browserListening = false;
      try {
        speechRecognition.stop();
      } catch {
        /* ignore stop errors */
      }
      setState('idle');
      return;
    }

    cancelTurn('barge_in');
    const rec = new Ctor();
    rec.lang = 'en-IN';
    rec.interimResults = false;
    speechRecognition = rec;
    browserListening = true;
    setState('listening');

    rec.onresult = (ev) => {
      const phrase = ev.results[0]?.[0]?.transcript?.trim();
      browserListening = false;
      if (phrase) void runChat(phrase);
      else setState('idle');
    };
    rec.onerror = (ev) => {
      browserListening = false;
      emit('action:log', { text: `Mic error: ${ev.error}`, ok: false });
      setState('idle');
    };
    rec.onend = () => {
      browserListening = false;
      if (state === 'listening') setState('idle');
    };
    try {
      rec.start();
    } catch (err) {
      browserListening = false;
      emit('action:log', {
        text: `Mic start failed: ${err instanceof Error ? err.message : String(err)}`,
        ok: false,
      });
      setState('idle');
    }
  };

  const micWireBytes = (m: MicWire): Uint8Array => {
    if (m.data instanceof Uint8Array && m.data.byteLength > 0) return m.data;
    if (typeof m.data === 'string' && m.data.length > 0) {
      const bin = atob(m.data);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    if (m.dataB64) {
      const bin = atob(m.dataB64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    return new Uint8Array(0);
  };

  const transcribeViaServer = async (m: MicWire): Promise<void> => {
    if (!sttConfigured) return;
    if (m.auto && state !== 'idle') return;
    const bytes = micWireBytes(m);
    if (bytes.byteLength === 0) {
      if (!m.auto) {
        emit('notice', { level: 'error', message: 'Mic: recording was empty — check the input device.' });
        setState('idle');
      }
      return;
    }
    if (m.durationMs < 400 || m.peakRms < (m.auto ? 0.025 : 0.012)) {
      if (!m.auto) setState('idle');
      return;
    }
    setState('transcribing');
    await ensureAuth();
    try {
      const res = await fetch('/api/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ audioBase64: bytesToBase64(bytes), mime: m.mime }),
      });
      if (!res.ok) throw new Error(`STT ${res.status}`);
      const { text } = (await res.json()) as { text?: string };
      const cleaned = text?.trim() ?? '';
      if (!cleaned) {
        emit('notice', { level: 'error', message: 'Sir, आवाज़ साफ़ नहीं आई… कृपया एक बार फिर बोलिए (empty transcript)' });
        setState('idle');
        return;
      }
      if (m.auto && !/\b(ammu|amu|amoo|ammo)\b|अम्मू|अमु/i.test(cleaned)) {
        emit('action:log', { text: `Heard (ignored, say "Ammu"): "${cleaned.slice(0, 60)}"` });
        setState('idle');
        return;
      }
      void runChat(cleaned);
    } catch (err) {
      emit('notice', {
        level: 'error',
        message: `Voice (STT): ${err instanceof Error ? err.message : String(err)}`,
      });
      setState('idle');
    }
  };

  const pollStats = async (): Promise<void> => {
    await ensureAuth();
    try {
      const headers = authHeaders();
      const [statsRes, selfRes, dagsRes] = await Promise.all([
        fetch('/api/stats', { headers }),
        fetch('/api/self-state', { headers }),
        fetch('/api/dags', { headers }),
      ]);
      if (statsRes.ok) emit('sys:stats', (await statsRes.json()) as SystemStats);
      if (selfRes.ok) emit('self:state', (await selfRes.json()) as SelfStateSnapshot);
      if (dagsRes.ok) {
        const d = (await dagsRes.json()) as { dags?: DagSummary[] };
        if (Array.isArray(d.dags)) emit('dag:snapshot', { dags: d.dags });
      }
    } catch {
      /* ignore transient fetch errors */
    }
  };

  const pollHealth = async (): Promise<void> => {
    await ensureAuth();
    try {
      const res = await fetch('/api/health');
      if (!res.ok) return;
      const data = (await res.json()) as {
        llmProvider?: string | null;
        sttConfigured?: boolean;
        llmChain?: string[];
      };
      sttConfigured = Boolean(data.sttConfigured);
      const raw = String(data.llmProvider ?? 'local').toLowerCase();
      const chainList = Array.isArray(data.llmChain) ? data.llmChain : raw.split('+');
      const hasGemini = raw.includes('gemini') || chainList.includes('gemini');
      const hasGroq = raw.includes('groq') || chainList.includes('groq');
      const label = hasGemini && hasGroq ? 'Groq + Gemini' : hasGemini ? 'Gemini' : hasGroq ? 'Groq' : 'Local';
      emit('llm:provider', { label, chain: chainList.length ? chainList : ['local'] });
      emit('action:log', {
        text: `Ammu ready · Voice: hi-IN-SwaraNeural (edge-tts) · Brain: ${label === 'Local' ? 'local assistant replies' : label}`,
        ok: true,
      });
    } catch {
      /* ignore */
    }
  };

  const api: MiraApi = {
    on(ch, cb) {
      let set = listeners.get(ch);
      if (!set) {
        set = new Set();
        listeners.set(ch, set);
      }
      set.add(cb as Listener<keyof MainToRendererEvents>);
      return () => set?.delete(cb as Listener<keyof MainToRendererEvents>);
    },
    send<K extends keyof RendererToMainEvents>(ch: K, p: RendererToMainEvents[K]) {
      if (ch === 'ui:ready') {
        void pollHealth().then(() => pollStats());
        window.setInterval(() => void pollStats(), 2500);
      } else if (ch === 'chat:send') {
        void runChat((p as RendererToMainEvents['chat:send']).text);
      } else if (ch === 'chat:stop') {
        cancelTurn('cancel');
        emit('action:log', { text: 'Playback stopped.' });
      } else if (ch === 'mic:toggle') {
        if (sttConfigured) {
          if (state === 'listening' && pttTurnId) {
            emit('mic:stop', { turnId: pttTurnId });
            pttTurnId = null;
          } else {
            cancelTurn('barge_in');
            pttTurnId = crypto.randomUUID();
            setState('listening');
            emit('mic:start', { turnId: pttTurnId });
          }
        } else {
          toggleBrowserSpeech();
        }
      } else if (ch === 'mic:audio') {
        void transcribeViaServer(p as RendererToMainEvents['mic:audio']);
      } else if (ch === 'mic:error') {
        emit('action:log', { text: (p as RendererToMainEvents['mic:error']).message, ok: false });
      } else if (ch === 'audio:ended') {
        const ended = p as RendererToMainEvents['audio:ended'];
        if (ended.utteranceId === activeTurnId && ended.epoch === epoch) {
          activeChatCtrl = null;
          emit('avatar:mood', { mood: 'calm' });
          setState('idle');
          window.setTimeout(() => emit('mic:resume', { epoch }), 220);
        }
      } else if (ch === 'ui:maximize') {
        if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
        else void document.documentElement.requestFullscreen?.().catch(() => undefined);
      } else if (ch === 'ui:minimize') {
        emit('action:log', { text: 'Window minimize is desktop-only.' });
      } else if (ch === 'ui:quit') {
        cancelTurn('cancel');
        emit('action:log', { text: 'Session stopped (close the browser tab to exit).' });
      }
    },
  };

  window.mira = api;
}

installWebBridge();
