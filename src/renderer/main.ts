import { AvatarStage } from './avatar';
import { AudioPlayer } from './audio';
import { MicRecorder } from './mic';
import type { AssistantState } from '../shared/ipc';

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

const stage = new AvatarStage($<HTMLCanvasElement>('stage'));
const mic = new MicRecorder();
const player = new AudioPlayer(
  (mood) => stage.setMood(mood),
  (utteranceId) => {
    stage.setMood('neutral');
    stage.resetMouth();
    setTimeout(() => mic.setPaused(false), 350); // echo guard cooldown before resuming VAD
    window.mira.send('audio:ended', { utteranceId });
  },
  () => stage.resetMouth(),
);
stage.attachAnalyser(player.analyser);

const viz = $<HTMLCanvasElement>('viz');
const vctx = viz.getContext('2d');
const vbuf = new Uint8Array(64);
const drawViz = (): void => {
  if (!vctx) return;
  vctx.clearRect(0, 0, viz.width, viz.height);
  if (document.body.dataset.state !== 'speaking') return;
  player.analyser.getByteFrequencyData(vbuf);
  const bars = 24;
  const gap = 3;
  const bw = (viz.width - gap * (bars - 1)) / bars;
  for (let i = 0; i < bars; i++) {
    const val = (vbuf[i + 2] ?? 0) / 255;
    const h = Math.max(3, val * viz.height);
    vctx.fillStyle = i % 2 === 0 ? '#38bdf8' : '#f472b6';
    vctx.fillRect(i * (bw + gap), (viz.height - h) / 2, bw, h);
  }
};

stage.onFrame = (): void => {
  player.tick();
  drawViz();
};

const bubble = $('bubble');
const card = $('confirm');
const cardText = $('confirm-text');
const chatLog = $('chat-log');
const actionLog = $('action-log');
const statePill = $('state-pill');
const wakeBtn = $('wake-btn');
const clockEl = $('clock');

let bubbleTimer = 0;
let pending: string | null = null;
let wakeEnabled = true;

const appendLog = (text: string, ok?: boolean): void => {
  const line = document.createElement('div');
  line.className = `log-line${ok === true ? ' ok' : ok === false ? ' err' : ''}`;
  line.textContent = `[${new Date().toLocaleTimeString()}] ${text}`;
  actionLog.appendChild(line);
  while (actionLog.childElementCount > 40) actionLog.firstElementChild?.remove();
  actionLog.scrollTop = actionLog.scrollHeight;
};

const appendChat = (role: 'user' | 'assistant', text: string): void => {
  const div = document.createElement('div');
  div.className = `msg ${role}`;
  const meta = document.createElement('div');
  meta.className = 'meta';
  const who = document.createElement('span');
  who.textContent = role === 'user' ? 'SOURAV' : 'MIRA';
  const time = document.createElement('span');
  time.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  meta.append(who, time);
  const body = document.createElement('span');
  body.textContent = text;
  div.append(meta, body);
  chatLog.appendChild(div);
  while (chatLog.childElementCount > 50) chatLog.firstElementChild?.remove();
  chatLog.scrollTop = chatLog.scrollHeight;
};

const notice = (message: string): void => {
  bubble.textContent = message;
  bubble.classList.add('show');
  clearTimeout(bubbleTimer);
  bubbleTimer = window.setTimeout(() => bubble.classList.remove('show'), 6000);
  appendLog(message);
};

const STATE_LABELS: Record<AssistantState, string> = {
  idle: 'READY · SAY "MIRA" OR TYPE',
  listening: 'LISTENING...',
  transcribing: 'UNDERSTANDING...',
  thinking: 'THINKING...',
  acting: 'EXECUTING ON SCREEN...',
  speaking: 'SPEAKING...',
};

void stage
  .load('avatar.vrm')
  .then(() => appendLog('Avatar loaded: Mira.vrm', true))
  .catch((e: unknown) => notice(`Avatar error: ${String(e)}`));

void mic
  .init()
  .then(() => {
    mic.setHandsFree(wakeEnabled, (result) => window.mira.send('mic:audio', result));
    appendLog('Microphone ready (Wake word "Mira" active)', true);
  })
  .catch((e: unknown) => window.mira.send('mic:error', { message: `Microphone: ${String(e)}` }));

window.mira.on('mic:start', () => mic.start());
window.mira.on('mic:stop', ({ turnId }) => {
  void mic.stop(turnId).then((r) => {
    if (r) window.mira.send('mic:audio', r);
  });
});
window.mira.on('audio:chunk', (c) => {
  mic.setPaused(true);
  player.enqueue(c);
});
window.mira.on('audio:stop', () => {
  player.stop();
  mic.setPaused(false);
  stage.setMood('neutral');
});
window.mira.on('avatar:mood', ({ mood }) => stage.setMood(mood));
window.mira.on('state:change', ({ state }) => {
  document.body.dataset.state = state;
  statePill.textContent = STATE_LABELS[state];
  if (state === 'idle') mic.setPaused(false);
});
window.mira.on('notice', (n) => notice(n.message));
window.mira.on('action:log', (e) => appendLog(e.text, e.ok));
window.mira.on('transcript', ({ role, text }) => {
  appendChat(role, text);
  if (role === 'assistant') {
    bubble.textContent = text;
    bubble.classList.add('show');
    clearTimeout(bubbleTimer);
    bubbleTimer = window.setTimeout(() => bubble.classList.remove('show'), 7000);
  }
});
window.mira.on('sys:stats', (s) => {
  $('cpu-val').textContent = `${s.cpuPct}%`;
  $('cpu-bar').style.width = `${s.cpuPct}%`;
  $('ram-val').textContent = `${s.ramPct}%`;
  $('ram-bar').style.width = `${s.ramPct}%`;
  $('ram-gb').textContent = `${s.ramUsedGb} / ${s.ramTotalGb} GB`;
  $('uptime-val').textContent = `${s.uptimeMin} min`;
});
window.mira.on('confirm:request', (r) => {
  pending = r.id;
  cardText.textContent =
    r.summary + (r.reason === 'untrusted_context' ? '\n(Screen/web content was involved, so I need your OK.)' : '');
  card.hidden = false;
});
window.mira.on('confirm:dismiss', ({ id }) => {
  if (pending === id) {
    card.hidden = true;
    pending = null;
  }
});

const answer = (approved: boolean): void => {
  if (pending) window.mira.send('confirm:response', { id: pending, approved });
};
$('allow').onclick = (): void => answer(true);
$('deny').onclick = (): void => answer(false);
$('min-btn').onclick = (): void => window.mira.send('ui:minimize', {});
$('max-btn').onclick = (): void => window.mira.send('ui:maximize', {});
$('close-btn').onclick = (): void => window.mira.send('ui:quit', {});
$('mic-btn').onclick = (): void => window.mira.send('mic:toggle', {});
$('clear-chat').onclick = (): void => {
  chatLog.replaceChildren();
};
appendChat('assistant', 'Arey Sourav! Main aa gayi, batao kaise ho aur kya kar rahe ho?');

wakeBtn.onclick = (): void => {
  wakeEnabled = !wakeEnabled;
  mic.setHandsFree(wakeEnabled);
  wakeBtn.classList.toggle('active', wakeEnabled);
  wakeBtn.textContent = wakeEnabled ? 'WAKE "MIRA": ON' : 'WAKE "MIRA": OFF';
  appendLog(wakeEnabled ? 'Hands-free wake word "Mira" enabled' : 'Hands-free wake word disabled (use Ctrl+Space or Mic)');
};

document.querySelectorAll<HTMLButtonElement>('.quick-btn').forEach((btn) => {
  btn.onclick = (): void => {
    const cmd = btn.dataset.cmd;
    if (cmd) window.mira.send('chat:send', { text: cmd });
  };
});

const chatForm = $<HTMLFormElement>('bar');
const chatInput = $<HTMLInputElement>('chat-input');
chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = chatInput.value.trim();
  if (!text) return;
  chatInput.value = '';
  window.mira.send('chat:send', { text });
});

const updateClock = (): void => {
  clockEl.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
};
updateClock();
setInterval(updateClock, 1000);
setInterval(() => window.mira.send('audio:level', { rms: 0 }), 1000 * 60);
window.mira.send('ui:ready', {});
