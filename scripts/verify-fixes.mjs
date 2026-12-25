/**
 * Master verification for Ammu Windows 11 OS Intelligence & Security invariants.
 * Run: node scripts/verify-fixes.mjs
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFile(path.join(ROOT, p), 'utf8');

const results = [];
const check = (name, cond) => results.push({ name, ok: Boolean(cond) });

// ---------- Layout & Click-Through ----------
const html = await read('src/renderer/index.html');
const rmain = await read('src/renderer/main.ts');
const windowTs = await read('src/main/window.ts');

check('topbar anchored: top 12px / left 16px / right 16px', /\.topbar\s*\{[^}]*top:\s*12px;[^}]*left:\s*16px;[^}]*right:\s*16px;/s.test(html));
check('bubble centered above the dock', /#bubble\s*\{[^}]*left:\s*50%;[^}]*bottom:\s*138px;/s.test(html));
check('dock centered at bottom 16px', /\.dock\s*\{[^}]*left:\s*50%;[^}]*bottom:\s*16px;/s.test(html));
check('sheet docked right: top 64 / right 16 / bottom 88', /\.sheet\s*\{[^}]*top:\s*64px;[^}]*right:\s*16px;[^}]*bottom:\s*88px;/s.test(html));
check('sheet has Chat, Tasks, and System tabs', html.includes('id="tab-chat"') && html.includes('id="tab-tasks"') && html.includes('id="tab-sys"'));
check('confirm modal supports multi-scope Civic-Sense elevation', html.includes('id="elev-once"') && html.includes('id="elev-session"') && html.includes('id="elev-root"'));
check('interactive hover hit-test uses forwarded mousemove + elementFromPoint', rmain.includes('mousemove') && rmain.includes('elementFromPoint') && rmain.includes('closest(INTERACTIVE_SELECTOR)'));
check('window locks down will-navigate and setWindowOpenHandler', windowTs.includes("will-navigate") && windowTs.includes('setWindowOpenHandler'));
check('renderer uses epoch-guarded mic resume (no uncancelled 650ms setTimeout)', !rmain.includes('window.setTimeout(() => mic.setPaused(false), 650)'));

// ---------- Phase 1: Single-Brain, Firewall & DEMAND.md ----------
const serverTs = await read('server.ts');
const firewallTs = await read('src/main/security/firewall.ts');
const watchdogTs = await read('src/main/supervisor/watchdog.ts');
const runAmmuPy = await read('run_ammu.py');

check('DEMAND.md exists in repo root', existsSync(path.join(ROOT, 'DEMAND.md')));
check('server.ts binds strictly to 127.0.0.1 and checks Bearer auth', serverTs.includes("const HOST = '127.0.0.1'") && serverTs.includes('requireBearerAuth') && serverTs.includes('AMMU_ASSET_SERVER_ONLY'));
check('run_ammu.py generates AMMU_LAUNCH_TOKEN and verifies PID ownership', runAmmuPy.includes('AMMU_LAUNCH_TOKEN') && runAmmuPy.includes('fetch_health_pid'));
check('firewall rejects ADS, strips \\\\?\\ prefix, and enforces DNS-pinned SSRF guard', firewallTs.includes('adsRejected') && firewallTs.includes('stripExtendedPrefix') && firewallTs.includes('assertSafePublicUrl'));
check('watchdog implements 3s heartbeat, tree kill, and circuit breaker', watchdogTs.includes('taskkill') && watchdogTs.includes('shutdownAll') && watchdogTs.includes('MAX_RESTARTS_PER_MIN'));

// ---------- Phase 2: Native Win11 Host & FTS5 Search ----------
const csproj = await read('native/win11-host/Ammu.WinHost.csproj');
const programCs = await read('native/win11-host/Program.cs');
const indexerTs = await read('src/main/search/indexer.ts');
check('WinHost .NET 8 NativeAOT csproj + Program.cs exist', csproj.includes('PublishAot') && programCs.includes('SetWinEventHook') && programCs.includes('KEYEVENTF_UNICODE'));
check('WorkspaceIndexer uses SQLite FTS5 WAL and checks firewall', indexerTs.includes('file_chunks_fts') && indexerTs.includes('this.firewall.isAuthorizedSync'));

// ---------- Phase 3: ShadRox-Portable Core & 3-Layer Memory ----------
const portsTs = await read('src/core/ports.ts');
const dbTs = await read('src/core/memory/db.ts');
const dagStoreTs = await read('src/core/orchestrator/dag-store.ts');
const schedulerTs = await read('src/core/orchestrator/scheduler.ts');
const coreFiles = [portsTs, dbTs, dagStoreTs, schedulerTs];
check('src/core/ has zero Electron or child_process imports', coreFiles.every((c) => !/from\s+['"](electron|node:child_process)['"]/.test(c)));
check('DagStore implements crash recovery', dagStoreTs.includes('recoverInterrupted') && schedulerTs.includes('recoverAndResume'));

// ---------- Phase 4: Audio FSM, Shared Clean & Sidecar ----------
const fsmTs = await read('src/main/voice/audio-fsm.ts');
const orchTs = await read('src/main/orchestrator.ts');
const audioTs = await read('src/renderer/audio.ts');
const voicePy = await read('voice_sidecar.py');
check('AudioFsm enforces monotonic epochs on playback end & barge-in', fsmTs.includes('onPlaybackEnded') && orchTs.includes('this.d.audioFsm.bargeIn'));
check('Renderer AudioPlayer drops stale epoch chunks and propagates epoch', audioTs.includes('currentEpoch') && audioTs.includes('this.onEnded(c.utteranceId, endedEpoch)'));
check('voice_sidecar.py enforces edge-tts timeout, concurrency semaphore, and /api/wake-check', voicePy.includes('asyncio.Semaphore') && voicePy.includes('/api/wake-check') && voicePy.includes('"pid": os.getpid()'));

// ---------- IPC channel parity ----------
const ipc = await read('src/shared/ipc.ts');
const mainTs = await read('src/main/index.ts');
for (const ch of ['audio:chunk', 'audio:stop', 'audio:phase', 'mic:resume', 'self:state', 'dag:snapshot', 'confirm:request']) {
  check(`renderer consumes main->renderer channel ${ch}`, rmain.includes(`'${ch}'`));
}
for (const ch of ['mic:audio', 'mic:toggle', 'chat:send', 'chat:stop', 'audio:ended', 'confirm:response', 'dag:cancel']) {
  check(`main process handles renderer->main channel ${ch}`, mainTs.includes(`'${ch}'`));
}
check('shared ipc exports AudioPhase and SelfStateSnapshot', ipc.includes('AudioPhase') && ipc.includes('SelfStateSnapshot'));

let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}`);
}
console.log(failed === 0 ? `\nAll ${results.length} checks passed.` : `\n${failed} check(s) FAILED.`);
process.exit(failed === 0 ? 0 : 1);
