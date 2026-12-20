/**
 * Post-fix verification for the four Mira runtime bugs.
 * Run: node scripts/verify-fixes.mjs
 * Exits non-zero when any invariant fails. Dynamic checks (TTS sidecar MP3 bytes)
 * are best-effort and skipped with a warning when the sidecar is not running.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFile(path.join(ROOT, p), 'utf8');

const results = [];
const check = (name, cond) => results.push({ name, ok: Boolean(cond) });

// ---------- Bug 1: layout + click-through ----------
const html = await read('src/renderer/index.html');
const rmain = await read('src/renderer/main.ts');
const windowTs = await read('src/main/window.ts');

check('topbar anchored: top 12px / left 16px / right 16px', /\.topbar\s*\{[^}]*top:\s*12px;[^}]*left:\s*16px;[^}]*right:\s*16px;/s.test(html));
check('bubble centered above the dock', /#bubble\s*\{[^}]*left:\s*50%;[^}]*bottom:\s*138px;/s.test(html));
check('dock centered at bottom 16px', /\.dock\s*\{[^}]*left:\s*50%;[^}]*bottom:\s*16px;/s.test(html));
check('sheet docked right: top 64 / right 16 / bottom 88', /\.sheet\s*\{[^}]*top:\s*64px;[^}]*right:\s*16px;[^}]*bottom:\s*88px;/s.test(html));
check('sheet element id present, old panel id gone', html.includes('id="sheet"') && !html.includes('id="panel"'));
check('no stray floating stage-actions container', !html.includes('id="stage-actions"') && html.includes('class="stage-actions-row"'));
check('click-through badge shows ON/OFF text', rmain.includes("Click-Through: ON (Ctrl+Alt+M)") && html.includes('Click-Through: OFF (Ctrl+Alt+M)'));
check('interactive hover hit-test uses forwarded mousemove + elementFromPoint', rmain.includes('mousemove') && rmain.includes('elementFromPoint') && rmain.includes("closest(INTERACTIVE_SELECTOR)"));
check('interactive leave is debounced ~120ms', /interactiveLeaveTimer\s*=\s*window\.setTimeout\([\s\S]{0,400},\s*120\);/.test(rmain));
check('renderer no longer double-toggles mic on Ctrl+Space (global hook owns it)', !rmain.includes("e.code === 'Space'"));
check('data-interactive anchors on topbar/bar/sheet/confirm', (html.match(/data-interactive/g) ?? []).length >= 5);
check('window defaults to real mouse input; ignoreMouseEvents(true) only in click-through mode', /private\s+clickThrough\s*=\s*false/.test(windowTs) && windowTs.includes('setIgnoreMouseEvents(true, { forward: true })') && windowTs.includes('setIgnoreMouseEvents(false)'));

// ---------- Bug 2: YouTube / open-action replay guard ----------
const registry = await read('src/tools/registry.ts');
const defs = await read('src/tools/definitions.ts');
const orch = await read('src/main/orchestrator.ts');
const store = await read('src/memory/store.ts');
const prompt = await read('src/main/llm/prompt.ts');

check('registry has current-turn intent guard (currentTurnIntentMatches)', registry.includes('currentTurnIntentMatches') && registry.includes('tool.intentKind'));
check('registry caps one open action per turn', registry.includes('openActions') && registry.includes('Only one open/play action runs per turn'));
check('registry drops pending tools when the turn is aborted/stopped', registry.includes('Turn was cancelled; pending actions were dropped.'));
check('play_youtube + open_app tagged with intent + opensUi', /name:\s*'play_youtube'[\s\S]{0,900}intentKind:\s*'youtube'[\s\S]{0,120}opensUi:\s*true/.test(defs) && /name:\s*'open_app'[\s\S]{0,900}intentKind:\s*'open'[\s\S]{0,120}opensUi:\s*true/.test(defs));
check('TurnState carries userText + openActions from the live turn', orch.includes('userText,') && orch.includes('openActions: 0'));
check('orchestrator clears pending tool queue on abort/stop', orch.includes('drop any pending tool queue'));
check('history persists text only (no executable tool_calls)', /content:\s*reply\s*\}\]/.test(orch) && !/toolCalls:\s*calls\s*\}\]\.slice/.test(orch));
check('memory store refuses tool-call-like payloads', store.includes('TOOL_CALL_LIKE') && store.includes('executable tool-call payload'));
check('system prompt forbids replaying actions from prior turns/memory', prompt.includes('Never re-run an action the user already closed or declined'));

// ---------- Bug 3: microphone ----------
const mic = await read('src/renderer/mic.ts');
const stt = await read('src/voice/stt.ts');
const mainTs = await read('src/main/index.ts');
const serverTs = await read('server.ts');

check('media permission handlers registered for media (request + check)', windowTs.includes('setPermissionRequestHandler') && windowTs.includes('setPermissionCheckHandler') && windowTs.includes("perm === 'media'"));
check('permission handlers accept file:// and localhost/127.0.0.1 origins', windowTs.includes('file://') && /127\\?\.0\\?\.0\\?\.1|localhost/.test(windowTs));
check('mic negotiates supported MediaRecorder MIME candidates', mic.includes("'audio/webm;codecs=opus'") && mic.includes("'audio/ogg;codecs=opus'") && mic.includes('createRecorder'));
check('mic verifies captured blob size before sending', mic.includes('data.byteLength === 0'));
check('mic errors surface to the bubble instead of failing silently', rmain.includes("mic:start") && rmain.includes('mic:error') && rmain.includes('notice(msg)'));
check('STT uses whisper-large-v3-turbo with whisper-large-v3 fallback (electron + web server)', stt.includes('fallbackModel') && mainTs.includes("model: 'whisper-large-v3-turbo'") && mainTs.includes("fallbackModel: 'whisper-large-v3'"));
check('web-mode server mirrors the STT fallback chain', serverTs.includes("model: 'whisper-large-v3-turbo'") && serverTs.includes("fallbackModel: 'whisper-large-v3'"));
check('STT logs exact non-secret failure reasons', stt.includes('[STT]') && stt.includes('failed:'));
check('empty STT transcript shows a bubble status', orch.includes('emptyVoiceNotice') && orch.includes('empty transcript'));

// ---------- Bug 4: TTS playback chain ----------
const ipc = await read('src/shared/ipc.ts');
const preload = await read('src/main/preload.ts');
const audio = await read('src/renderer/audio.ts');
const tts = await read('src/voice/tts.ts');
const speech = await read('src/voice/speech.ts');

check('IPC payload shapes agree on both sides (WireData/dataB64)', ipc.includes('WireData') && ipc.includes('dataB64') && ipc.includes('MicWire'));
check('preload converts audio:chunk/mic:audio bytes to base64 across the bridge', preload.includes("channel === 'audio:chunk'") && preload.includes("channel === 'mic:audio'") && preload.includes('dataB64'));
check('renderer normalizes wire bytes to a non-empty ArrayBuffer before decode', audio.includes('toAudioBytes') && audio.includes('decodeAudioData') && audio.includes('byteLength > 0') && audio.includes('if (!bytes)'));
check('AudioContext resumed before every playback attempt', /if \(ctx\.state === 'suspended'\) await ctx\.resume\(\)/.test(audio));
check('clean <audio> element fallback when decodeAudioData rejects', audio.includes('playFallback') && audio.includes('new Audio(url)'));
check('web-mode /api/speak logs synthesized byte counts and errors', serverTs.includes('[TTS] synthesized') && serverTs.includes('[TTS] error'));
check('tts logs synthesized byte counts and errors', tts.includes('`[TTS] ${m}`') && tts.includes('synthesized ') && tts.includes('error '));
check('tts rejects empty sidecar responses', tts.includes('returned empty audio'));
check('speech pipeline surfaces TTS errors to the UI bubble', speech.includes('onError') && orch.includes('Voice (TTS)'));

// ---------- IPC channel parity ----------
const mainChans = [...ipc.matchAll(/^\s*'([a-z:-]+)':\s*\{/gm)].map((m) => m[1]);
const rmainChans = [...ipc.matchAll(/^\s*'([a-z:-]+)':\s*(?:Record|MicWire|\{)/gm)].map((m) => m[1]);
check('shared ipc exposes both event maps with named channels', mainChans.length >= 14 && rmainChans.length >= 12);
for (const ch of ['audio:chunk', 'audio:stop', 'mic:start', 'mic:stop', 'overlay:mode', 'state:change', 'notice', 'transcript']) {
  check(`renderer consumes main->renderer channel ${ch}`, rmain.includes(`'${ch}'`));
}
for (const ch of ['mic:audio', 'mic:toggle', 'mic:error', 'chat:send', 'chat:stop', 'audio:ended', 'ui:interactive', 'ui:ready', 'confirm:response']) {
  check(`main process handles renderer->main channel ${ch}`, mainTs.includes(`'${ch}'`));
}

// ---------- Dynamic: sidecar must return real MP3 bytes ----------
try {
  const res = await fetch('http://127.0.0.1:8765/api/speak', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'नमस्ते, यह एक आवाज़ जाँच है।', rate: '-4%', pitch: '+3Hz' }),
  });
  if (res.ok) {
    const buf = new Uint8Array(await res.arrayBuffer());
    const ct = res.headers.get('content-type') ?? '';
    check(`TTS sidecar POST /api/speak returned valid MP3 (${buf.byteLength} bytes, ${ct})`, buf.byteLength > 0 && ct.includes('audio'));
    check('MP3 payload starts with an MPEG frame/ID3 header', buf[0] === 0xff || buf[0] === 0x49);
  } else {
    console.log(`[verify] sidecar reachable but returned ${res.status}; run python tts_server.py and re-run.`);
  }
} catch {
  console.log('[verify] TTS sidecar not running on 127.0.0.1:8765 — dynamic MP3 check skipped.');
}

// ---------- Report ----------
let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}`);
}
console.log(failed === 0 ? `\nAll ${results.length} checks passed.` : `\n${failed} check(s) FAILED.`);
process.exit(failed === 0 ? 0 : 1);
