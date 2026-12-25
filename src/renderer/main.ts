import './web-bridge';
import { AvatarStage, type SceneName } from './avatar';
import { AudioPlayer } from './audio';
import { MicRecorder } from './mic';
import type { AssistantState, DagSummary, ElevationScope, SelfStateSnapshot } from '../shared/ipc';

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

const stage = new AvatarStage($<HTMLCanvasElement>('stage'));
const mic = new MicRecorder();
const player = new AudioPlayer(
  (mood) => stage.setMood(mood),
  (utteranceId, epoch) => {
    stage.setMood('calm');
    stage.resetMouth();
    window.mira.send('audio:ended', { utteranceId, epoch });
  },
  () => stage.resetMouth(),
);
player.setAnalyserListener((analyser) => stage.attachAnalyser(analyser));

const viz = $<HTMLCanvasElement>('viz');
const vctx = viz.getContext('2d');
const vbuf = new Uint8Array(64);
const drawViz = (): void => {
  if (!vctx) return;
  vctx.clearRect(0, 0, viz.width, viz.height);
  if (document.body.dataset.state !== 'speaking' || !player.analyser) return;
  player.analyser.getByteFrequencyData(vbuf);
  const bars = 10;
  const gap = 3;
  const bw = (viz.width - gap * (bars - 1)) / bars;
  for (let i = 0; i < bars; i++) {
    const val = (vbuf[i + 2] ?? 0) / 255;
    const h = Math.max(3, val * viz.height);
    vctx.fillStyle = i % 2 === 0 ? '#38bdf8' : '#818cf8';
    vctx.fillRect(i * (bw + gap), (viz.height - h) / 2, bw, h);
  }
};

stage.onFrame = (): void => {
  player.tick();
  drawViz();
};

const bubble = $('bubble');
const card = $('confirm');
const cardTitle = $('confirm-title');
const cardText = $('confirm-text');
const cardMeta = $('confirm-meta');
const basicActions = $('confirm-basic-actions');
const elevActions = $('confirm-elevation-actions');
const chatLog = $('chat-log');
const actionLog = $('action-log');
const stateText = $('state-text');
const statePill = $('state-pill');
const wakeBtn = $('wake-btn');
const panelBtn = $('panel-btn');
const sheet = $('sheet');
const minBtn = $('min-btn');
const maxBtn = $('max-btn');
const clockEl = $('clock');
const stopBtn = $<HTMLButtonElement>('stop-btn');
const stageWrap = $('stage-wrap');
const vrmInput = $<HTMLInputElement>('vrm-file');
const llmBadge = $('llm-badge');
const ctInd = $('ct-ind');
const selfBox = $('self-awareness-box');
const dagList = $('dag-list');

const tabChat = $('tab-chat');
const tabTasks = $('tab-tasks');
const tabSys = $('tab-sys');
const paneChat = $('pane-chat');
const paneTasks = $('pane-tasks');
const paneSys = $('pane-sys');
const clearBtn = $('clear-chat');

let bubbleTimer = 0;
let pending: string | null = null;
let wakeEnabled = true;
let micInitError: string | null = null;

const setTab = (tab: 'chat' | 'tasks' | 'sys'): void => {
  tabChat.classList.toggle('active', tab === 'chat');
  tabTasks.classList.toggle('active', tab === 'tasks');
  tabSys.classList.toggle('active', tab === 'sys');
  tabChat.setAttribute('aria-selected', String(tab === 'chat'));
  tabTasks.setAttribute('aria-selected', String(tab === 'tasks'));
  tabSys.setAttribute('aria-selected', String(tab === 'sys'));
  paneChat.hidden = tab !== 'chat';
  paneTasks.hidden = tab !== 'tasks';
  paneSys.hidden = tab !== 'sys';
  clearBtn.hidden = tab !== 'chat';
};
tabChat.onclick = (): void => setTab('chat');
tabTasks.onclick = (): void => setTab('tasks');
tabSys.onclick = (): void => setTab('sys');

const syncSceneButtons = (scene: SceneName): void => {
  document.querySelectorAll<HTMLButtonElement>('.scene-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.scene === scene);
  });
};
stage.onSceneChange = syncSceneButtons;

document.querySelectorAll<HTMLButtonElement>('.scene-btn').forEach((btn) => {
  btn.onclick = (): void => {
    const s = btn.dataset.scene as SceneName | undefined;
    if (s) stage.setScene(s);
  };
});

const appendLog = (text: string, ok?: boolean): void => {
  const line = document.createElement('div');
  line.className = `log-line${ok === true ? ' ok' : ok === false ? ' err' : ''}`;
  line.textContent = `[${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}] ${text}`;
  actionLog.appendChild(line);
  while (actionLog.childElementCount > 60) actionLog.firstElementChild?.remove();
  actionLog.scrollTop = actionLog.scrollHeight;
};

const appendChat = (role: 'user' | 'assistant', text: string): void => {
  const div = document.createElement('div');
  div.className = `msg ${role}`;
  const meta = document.createElement('div');
  meta.className = 'meta';
  const who = document.createElement('strong');
  who.textContent = role === 'user' ? 'Sourav Sir' : 'Ammu';
  const time = document.createElement('span');
  time.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  meta.append(who, time);
  const body = document.createElement('div');
  body.textContent = text;
  div.append(meta, body);
  chatLog.appendChild(div);
  while (chatLog.childElementCount > 60) chatLog.firstElementChild?.remove();
  chatLog.scrollTop = chatLog.scrollHeight;
};

const renderSelfState = (s: SelfStateSnapshot): void => {
  const procs = Object.values(s.processes)
    .map((p) => `${p.name}:${p.status}${p.pid ? `(${p.pid})` : ''}`)
    .join(', ') || 'in-process';
  const providers = Object.entries(s.llm.providers)
    .map(([k, v]) => `${k}:${v.healthy ? 'ok' : `cool ${v.cooldownRemainingSec}s`}`)
    .join(', ');
  const roots = s.sandbox.authorizedRoots.join(' | ') || 'none';
  selfBox.textContent = [
    `Audio: ${s.audio.phase} (epoch=${s.audio.epoch}, mic=${s.audio.micPaused ? 'paused' : 'live'})`,
    `LLM: ${providers}`,
    `Procs: ${procs}`,
    `DAGs: ${s.tasks.activeDagCount} active (${s.tasks.runningNodes.length} running)`,
    `Roots: ${roots}`,
  ].join('\n');
};

const renderDags = (dags: DagSummary[]): void => {
  dagList.replaceChildren();
  if (!dags.length) {
    dagList.textContent = 'No background workflows queued yet.';
    return;
  }
  for (const d of dags) {
    const cardEl = document.createElement('div');
    cardEl.className = 'dag-card';

    const head = document.createElement('div');
    head.className = 'dag-head';
    const title = document.createElement('div');
    title.className = 'dag-title';
    title.textContent = d.title;
    const status = document.createElement('span');
    status.className = 'dag-status';
    status.textContent = d.status.toUpperCase();
    head.append(title, status);

    const nodes = document.createElement('div');
    nodes.className = 'dag-nodes';
    for (const n of d.nodes) {
      const row = document.createElement('div');
      row.className = 'dag-node';
      const label = document.createElement('span');
      label.textContent = `[${n.workerRole}] ${n.title}`;
      const nState = document.createElement('span');
      nState.className = 'n-state';
      nState.textContent = n.status;
      row.append(label, nState);
      nodes.appendChild(row);
    }

    cardEl.append(head, nodes);
    if (d.status === 'queued' || d.status === 'running' || d.status === 'waiting_approval') {
      const cancelBtn = document.createElement('button');
      cancelBtn.className = 'dag-cancel';
      cancelBtn.type = 'button';
      cancelBtn.textContent = 'Cancel Workflow';
      cancelBtn.onclick = (): void => window.mira.send('dag:cancel', { dagId: d.id });
      cardEl.appendChild(cancelBtn);
    }
    dagList.appendChild(cardEl);
  }
};

const notice = (message: string): void => {
  bubble.textContent = message;
  bubble.classList.add('show');
  clearTimeout(bubbleTimer);
  bubbleTimer = window.setTimeout(() => bubble.classList.remove('show'), 6000);
  appendLog(message);
};

const STATE_LABELS: Record<AssistantState, string> = {
  idle: 'Idle',
  listening: 'Listening',
  transcribing: 'Understanding',
  thinking: 'Thinking',
  acting: 'Acting',
  speaking: 'Speaking',
};

const unlockAudioOnce = (): void => {
  player.unlock();
};
window.addEventListener('pointerdown', unlockAudioOnce, { once: true, passive: true });
window.addEventListener('keydown', unlockAudioOnce, { once: true, passive: true });

void stage
  .load('avatar.vrm')
  .then((mode) => {
    document.body.dataset.vrm = mode === 'vrm' ? 'on' : 'off';
    if (mode === 'vrm') appendLog('Loaded 3D avatar: avatar.vrm', true);
    else appendLog('Full-body scenic stage active (click ground to walk, or load any .vrm file)', true);
  })
  .catch((e: unknown) => notice(`Avatar error: ${String(e)}`));

const loadVrmFile = (file: File): void => {
  if (!file.name.toLowerCase().endsWith('.vrm')) {
    notice('Please choose a valid .vrm VRoid avatar file.');
    return;
  }
  void stage
    .loadFile(file)
    .then(() => {
      document.body.dataset.vrm = 'on';
      appendLog(`Loaded custom VRM: ${file.name}`, true);
    })
    .catch((err: unknown) => notice(`VRM load error: ${String(err)}`));
};

stageWrap.addEventListener('dragover', (e) => e.preventDefault());
stageWrap.addEventListener('drop', (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files?.[0];
  if (file) loadVrmFile(file);
});

$('act-task').onclick = (): void => {
  stage.triggerTaskDemo('Scanning Screen...');
  appendLog('Previewing holographic task HUD');
};
$('act-wave').onclick = (): void => {
  stage.triggerWave();
  appendLog('Ammu waved');
};
$('act-walk').onclick = (): void => {
  stage.walkTo();
  appendLog('Ammu walked across the stage');
};
$('act-shy').onclick = (): void => {
  stage.triggerShy();
  appendLog('Ammu greeted politely');
};
$('act-vrm').onclick = (): void => vrmInput.click();
vrmInput.onchange = (): void => {
  const file = vrmInput.files?.[0];
  if (file) loadVrmFile(file);
  vrmInput.value = '';
};

void mic
  .init()
  .then(() => {
    micInitError = null;
    mic.setHandsFree(wakeEnabled, (result) => window.mira.send('mic:audio', result));
    appendLog('Microphone ready (wake word "Ammu")', true);
  })
  .catch((e: unknown) => {
    micInitError = `Microphone: ${String(e)}`;
    window.mira.send('mic:error', { message: micInitError });
    notice(micInitError);
  });

window.mira.on('mic:start', () => {
  player.unlock();
  const err = mic.start();
  if (err) {
    const msg = micInitError ?? err;
    window.mira.send('mic:error', { message: msg });
    notice(msg);
  }
});
window.mira.on('mic:stop', ({ turnId }) => {
  void mic.stop(turnId).then((r) => {
    if (r) window.mira.send('mic:audio', r);
    else {
      const msg = mic.initError ?? 'Mic: recording stopped without audio — try again.';
      window.mira.send('mic:error', { message: msg });
      notice(msg);
    }
  });
});
window.mira.on('mic:resume', ({ epoch }) => {
  mic.setPaused(false, epoch);
});
window.mira.on('audio:phase', ({ phase, epoch }) => {
  if (phase === 'SPEAKING') {
    mic.setPaused(true, epoch);
  } else if (phase === 'IDLE' || phase === 'LISTENING') {
    mic.setPaused(false, epoch);
  }
});
window.mira.on('audio:chunk', (c) => {
  player.unlock();
  mic.setPaused(true, c.epoch);
  stage.setSpeaking(true);
  player.enqueue(c);
});
window.mira.on('audio:stop', ({ epoch }) => {
  player.stop(epoch);
  mic.setPaused(false, epoch);
  stage.resetMouth();
  stage.setMood('calm');
});
window.mira.on('avatar:mood', ({ mood }) => stage.setMood(mood));
window.mira.on('stage:action', (act) => {
  if (act.scene) stage.setScene(act.scene);
  if (act.pose === 'wave') stage.triggerWave();
  else if (act.pose === 'shy') stage.triggerShy();
  else if (act.pose === 'walk') stage.walkTo(act.walkTo);
});

const TOOL_HUD_LABELS: Record<string, string> = {
  inspect_screen: 'Reading Screen...',
  capture_and_inspect_screen: 'Scanning Screen...',
  uia_inspect: 'Inspecting Win11 UIA...',
  uia_act: 'Acting via UIA...',
  search_workspace: 'Searching Workspace...',
  read_workspace_file: 'Reading File...',
  self_diagnose: 'Self-Diagnosing...',
  start_background_task: 'Queuing DAG Task...',
  browser_list_tabs: 'Checking Tabs...',
  browser_read_tab: 'Reading Tab...',
  browser_read_site: 'Reading Website...',
  open_website: 'Opening Website...',
  whatsapp_send_reply: 'WhatsApp Reply...',
  type_and_send: 'Typing Reply...',
  type_text: 'Typing Text...',
  scroll_screen: 'Scrolling Screen...',
  list_open_windows: 'Scanning Windows...',
  focus_window: 'Focusing Window...',
  read_clipboard: 'Reading Clipboard...',
  write_clipboard: 'Copying Text...',
  search_memory: 'Checking Memory...',
  save_memory: 'Saving Memory...',
  open_app: 'Opening App...',
  click_at: 'Clicking Element...',
  press_hotkey: 'Pressing Key...',
};

const friendlyToolLabel = (logText: string): string | null => {
  const m = logText.match(/^▶\s*([a-z0-9_]+)/i);
  if (!m) return null;
  const raw = m[1]!.toLowerCase();
  return TOOL_HUD_LABELS[raw] ?? raw.replace(/_/g, ' ');
};

window.mira.on('state:change', ({ state }) => {
  document.body.dataset.state = state;
  stateText.textContent = STATE_LABELS[state];
  statePill.title = STATE_LABELS[state];
  stage.setAssistantState(state);
  const busy = state === 'thinking' || state === 'speaking' || state === 'acting' || state === 'transcribing';
  stopBtn.disabled = !busy;
  if (state === 'idle') {
    stage.resetMouth();
    mic.setPaused(false);
  }
});
window.mira.on('llm:provider', (p) => {
  llmBadge.textContent = p.label;
  if (p.chain && p.chain.length > 1) llmBadge.title = `Fallback chain: ${p.chain.join(' -> ')}`;
});
window.mira.on('overlay:mode', ({ clickThrough }) => {
  document.body.dataset.ct = clickThrough ? 'on' : 'off';
  ctInd.textContent = clickThrough ? 'Click-Through: ON (Ctrl+Alt+M)' : 'Click-Through: OFF (Ctrl+Alt+M)';
});
window.mira.on('notice', (n) => notice(n.message));
window.mira.on('action:log', (e) => {
  appendLog(e.text, e.ok);
  const label = friendlyToolLabel(e.text);
  if (label) {
    stage.setAssistantState('acting', label);
  } else if ((e.text.startsWith('✓') || e.text.startsWith('✗')) && typeof e.ok === 'boolean') {
    stage.triggerTaskBurst(e.ok);
  }
});
window.mira.on('transcript', ({ role, text }) => {
  appendChat(role, text);
  if (role === 'assistant') {
    bubble.textContent = text;
    bubble.classList.add('show');
    bubble.scrollTop = bubble.scrollHeight;
    clearTimeout(bubbleTimer);
    bubbleTimer = window.setTimeout(() => bubble.classList.remove('show'), 7500);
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
window.mira.on('self:state', (s) => renderSelfState(s));
window.mira.on('dag:snapshot', ({ dags }) => renderDags(dags));

window.mira.on('confirm:request', (r) => {
  pending = r.id;
  cardText.textContent = r.summary;
  if (r.elevation) {
    cardTitle.textContent = 'Civic-Sense Sandbox Elevation Request';
    cardMeta.textContent = `Path: ${r.elevation.targetPath}\nOperation: ${r.elevation.operation} | Agent: ${r.elevation.requestingAgent}`;
    cardMeta.hidden = false;
    basicActions.hidden = true;
    elevActions.hidden = false;
  } else {
    cardTitle.textContent = 'Confirmation Required';
    cardMeta.hidden = true;
    basicActions.hidden = false;
    elevActions.hidden = true;
  }
  card.hidden = false;
  stage.setAssistantState('acting', 'Awaiting Approval');
});
window.mira.on('confirm:dismiss', ({ id }) => {
  if (pending === id) {
    card.hidden = true;
    pending = null;
  }
});

const answer = (approved: boolean, scope?: ElevationScope): void => {
  if (pending) window.mira.send('confirm:response', { id: pending, approved, scope });
};
$('allow').onclick = (): void => answer(true);
$('deny').onclick = (): void => answer(false);
$('elev-once').onclick = (): void => answer(true, 'once');
$('elev-session').onclick = (): void => answer(true, 'session');
$('elev-root').onclick = (): void => answer(true, 'add_authorized_root');
$('elev-deny').onclick = (): void => answer(false);

$('mic-btn').onclick = (): void => {
  player.unlock();
  window.mira.send('mic:toggle', {});
};
stopBtn.onclick = (): void => {
  player.stop();
  stage.resetMouth();
  stage.setMood('calm');
  window.mira.send('chat:stop', {});
};
clearBtn.onclick = (): void => {
  chatLog.replaceChildren();
};

appendChat('assistant', 'जी Sourav Sir! मैं Ammu हूँ, आपकी Windows 11 OS Intelligence और personal AI assistant। बताइए आज क्या काम करना है?');

wakeBtn.onclick = (): void => {
  wakeEnabled = !wakeEnabled;
  mic.setHandsFree(wakeEnabled);
  wakeBtn.classList.toggle('active', wakeEnabled);
  wakeBtn.textContent = wakeEnabled ? 'Wake On' : 'Wake Off';
  appendLog(wakeEnabled ? 'Wake word "Ammu" enabled' : 'Wake word disabled');
};

panelBtn.onclick = (): void => {
  sheet.hidden = !sheet.hidden;
  panelBtn.classList.toggle('active', !sheet.hidden);
};

minBtn.onclick = (): void => {
  window.mira.send('ui:minimize', {});
};

maxBtn.onclick = (): void => {
  window.mira.send('ui:maximize', {});
};

let lastSend = { text: '', at: 0 };
const sendUserText = (raw: string): void => {
  const text = raw.trim();
  if (!text) return;
  const now = Date.now();
  if (text.toLowerCase() === lastSend.text && now - lastSend.at < 700) return;
  lastSend = { text: text.toLowerCase(), at: now };
  window.mira.send('chat:send', { text });
};

document.querySelectorAll<HTMLButtonElement>('.starter-btn').forEach((btn) => {
  btn.onclick = (): void => {
    player.unlock();
    const cmd = btn.dataset.cmd;
    if (cmd) sendUserText(cmd);
  };
});

const chatForm = $<HTMLFormElement>('bar');
const chatInput = $<HTMLInputElement>('chat-input');
chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  player.unlock();
  const text = chatInput.value.trim();
  if (!text) return;
  chatInput.value = '';
  sendUserText(text);
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    window.mira.send('chat:stop', {});
  }
});

const INTERACTIVE_SELECTOR = '[data-interactive], button, input, textarea, select, a[href], #topbar, #bar, #sheet, #bubble, #confirm';
let hoverInteractive = false;
let interactiveLeaveTimer = 0;

window.addEventListener(
  'mousemove',
  (e) => {
    const el = document.elementFromPoint(e.clientX, e.clientY);
    const hit = Boolean(el?.closest(INTERACTIVE_SELECTOR));
    if (hit) {
      clearTimeout(interactiveLeaveTimer);
      if (!hoverInteractive) {
        hoverInteractive = true;
        window.mira.send('ui:interactive', { interactive: true });
      }
    } else if (hoverInteractive) {
      clearTimeout(interactiveLeaveTimer);
      interactiveLeaveTimer = window.setTimeout(() => {
        hoverInteractive = false;
        window.mira.send('ui:interactive', { interactive: false });
      }, 120);
    }
  },
  { passive: true },
);
window.addEventListener('pointerdown', (): void => clearTimeout(interactiveLeaveTimer), { passive: true });

const updateClock = (): void => {
  clockEl.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};
updateClock();
window.setInterval(updateClock, 1000 * 15);
window.mira.send('ui:ready', {});
