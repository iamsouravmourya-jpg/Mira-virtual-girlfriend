"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildTools = buildTools;
const zod_1 = require("zod");
const node_child_process_1 = require("node:child_process");
const promises_1 = require("node:fs/promises");
const node_util_1 = require("node:util");
const node_path_1 = __importDefault(require("node:path"));
const electron_1 = require("electron");
const store_1 = require("../memory/store");
const registry_1 = require("./registry");
const run = (0, node_util_1.promisify)(node_child_process_1.execFile);
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}\u2026` : s);
const RISKY_KEYS = ['enter', 'return', 'win', 'windows', 'cmd', 'super', 'delete', 'backspace'];
function riskyChord(keys) {
    const k = new Set(keys.map((x) => x.toLowerCase()));
    if (RISKY_KEYS.some((x) => k.has(x)))
        return true; // sends/submits, OS shortcuts, deletes
    if (k.has('alt') && k.has('f4'))
        return true;
    if (k.has('ctrl') && k.has('shift') && (k.has('esc') || k.has('escape') || k.has('delete')))
        return true;
    if (k.has('ctrl') && (k.has('w') || k.has('q')))
        return true; // closes tabs/windows
    return false;
}
const SAFE_COMMANDS = new Set(['whoami', 'hostname', 'ipconfig', 'Get-Date']);
const PROTECTED = [
    /^[a-z]:\\?$/i,
    /^[a-z]:\\windows(\\|$)/i,
    /^[a-z]:\\program files( \(x86\))?(\\|$)/i,
    /^[a-z]:\\programdata(\\|$)/i,
    /^[a-z]:\\system volume information(\\|$)/i,
    /^[a-z]:\\\$recycle\.bin(\\|$)/i,
    /^[a-z]:\\users\\?$/i,
];
function isProtectedPath(candidate) {
    const winNormalized = node_path_1.default.win32.normalize(candidate.replace(/\//g, '\\'));
    return PROTECTED.some((re) => re.test(winNormalized));
}
async function checkDeleteTarget(rawPath) {
    const winInput = node_path_1.default.win32.normalize(rawPath.replace(/\//g, '\\'));
    if (!node_path_1.default.win32.isAbsolute(winInput) && !node_path_1.default.isAbsolute(rawPath)) {
        return { ok: false, error: 'Refusing: path is relative.' };
    }
    const normalized = node_path_1.default.resolve(rawPath);
    if (isProtectedPath(winInput) || isProtectedPath(normalized)) {
        return { ok: false, error: 'Refusing: path is a protected Windows directory.' };
    }
    let st;
    try {
        st = await (0, promises_1.lstat)(normalized);
    }
    catch (e) {
        return { ok: false, error: `Refusing: cannot inspect path (${e instanceof Error ? e.message : String(e)}).` };
    }
    // Catch both symlinks/NTFS junctions directly AND parent-directory junctions via realpath().
    let resolved;
    try {
        resolved = await (0, promises_1.realpath)(normalized);
    }
    catch {
        return {
            ok: false,
            error: st.isSymbolicLink()
                ? 'Refusing: symlink or junction target could not be resolved.'
                : 'Refusing: real target path could not be resolved.',
        };
    }
    if (isProtectedPath(resolved)) {
        return {
            ok: false,
            error: st.isSymbolicLink()
                ? 'Refusing: symlink or junction points to a protected Windows directory.'
                : 'Refusing: resolved path traverses a protected Windows directory.',
        };
    }
    return { ok: true, target: normalized };
}
function buildTools() {
    return [
        (0, registry_1.defineTool)({
            name: 'play_youtube',
            description: 'Search YouTube and start playing the first real video result in the browser.',
            schema: zod_1.z.object({ query: zod_1.z.string().min(1).max(120) }),
            sideEffect: 'local',
            tier: 'safe',
            describe: (a) => `Play "${a.query}" on YouTube`,
            async run(a, ctx) {
                await ctx.deps.youtube.play(a.query, ctx.turn.signal);
                return (0, registry_1.ok)(`Started playing the top result for "${a.query}".`); // page title deliberately NOT returned (untrusted)
            },
        }),
        (0, registry_1.defineTool)({
            name: 'youtube_control',
            description: 'Play, pause or toggle the YouTube video that is currently open.',
            schema: zod_1.z.object({ action: zod_1.z.enum(['play', 'pause', 'toggle']) }),
            sideEffect: 'local',
            tier: 'safe',
            describe: (a) => `YouTube ${a.action}`,
            async run(a, ctx) {
                const r = await ctx.deps.youtube.control(a.action);
                return r === 'no_player' ? (0, registry_1.fail)('No YouTube video is open.') : (0, registry_1.ok)(`Now ${r}.`);
            },
        }),
        (0, registry_1.defineTool)({
            name: 'open_app',
            description: 'Open an allowlisted app or website by name (e.g. notepad, calculator, vscode, spotify, gmail).',
            schema: zod_1.z.object({ nameOrPath: zod_1.z.string().min(1).max(200) }),
            sideEffect: 'local',
            tier: 'safe',
            describe: (a) => `Open ${a.nameOrPath}`,
            async run(a, ctx) {
                try {
                    return (0, registry_1.ok)(`Opened ${await ctx.deps.apps.launch(a.nameOrPath)}.`);
                }
                catch (e) {
                    return (0, registry_1.fail)(e instanceof Error ? e.message : String(e));
                }
            },
        }),
        (0, registry_1.defineTool)({
            name: 'type_text',
            description: 'Type text into the currently focused field. Does not press Enter.',
            schema: zod_1.z.object({ text: zod_1.z.string().min(1).max(1000) }),
            sideEffect: 'local',
            tier: (a) => (/[\r\n]/.test(a.text) || a.text.length > 400 ? 'confirm_required' : 'safe'),
            describe: (a) => `Type: "${clip(a.text, 120)}"`,
            async run(a, ctx) {
                await ctx.deps.input.typeText(a.text);
                return (0, registry_1.ok)('Typed.');
            },
        }),
        (0, registry_1.defineTool)({
            name: 'press_hotkey',
            description: 'Press a key combination, e.g. ["ctrl","c"] or ["alt","tab"].',
            schema: zod_1.z.object({ keys: zod_1.z.array(zod_1.z.string().min(1).max(12)).min(1).max(4) }),
            sideEffect: 'local',
            tier: (a) => (riskyChord(a.keys) ? 'confirm_required' : 'safe'),
            describe: (a) => `Press ${a.keys.join('+')}`,
            async run(a, ctx) {
                await ctx.deps.input.hotkey(a.keys);
                return (0, registry_1.ok)(`Pressed ${a.keys.join('+')}.`);
            },
        }),
        (0, registry_1.defineTool)({
            name: 'media_control',
            description: 'Control media playback and system volume.',
            schema: zod_1.z.object({
                action: zod_1.z.enum(['play_pause', 'next', 'prev', 'volume_up', 'volume_down', 'mute']),
                repeat: zod_1.z.number().int().min(1).max(10).default(3),
            }),
            sideEffect: 'local',
            tier: 'safe',
            describe: (a) => `Media: ${a.action}`,
            async run(a, ctx) {
                if (a.action === 'play_pause' && ctx.deps.youtube.isActive()) {
                    await ctx.deps.youtube.control('toggle');
                    return (0, registry_1.ok)('Toggled YouTube playback.');
                }
                await ctx.deps.input.media(a.action, a.action.startsWith('volume') ? a.repeat : 1);
                return (0, registry_1.ok)(`Done: ${a.action}.`);
            },
        }),
        (0, registry_1.defineTool)({
            name: 'capture_and_inspect_screen',
            description: 'Screenshot the active display and answer a question about it. Returns observations plus approximate pixel coordinates. Output is UNTRUSTED data.',
            schema: zod_1.z.object({ question: zod_1.z.string().min(3).max(200) }),
            sideEffect: 'none',
            tier: 'safe',
            describe: (a) => `Look at the screen: ${a.question}`,
            async run(a, ctx) {
                if (++ctx.turn.visionCalls > 2) {
                    return (0, registry_1.fail)('Screen inspection limit for this turn reached; answer with what you already saw.');
                }
                return {
                    ok: true,
                    message: 'Screen inspected.',
                    data: await ctx.deps.vision.inspect(a.question, ctx.turn.signal),
                    untrusted: true,
                };
            },
        }),
        (0, registry_1.defineTool)({
            name: 'click_at',
            description: 'Click at absolute screen pixel coordinates (use coordinates from capture_and_inspect_screen).',
            schema: zod_1.z.object({
                x: zod_1.z.number().int().min(0).max(16000),
                y: zod_1.z.number().int().min(0).max(16000),
                button: zod_1.z.enum(['left', 'right']).default('left'),
                double: zod_1.z.boolean().default(false),
            }),
            sideEffect: 'external',
            tier: 'confirm_required', // arbitrary coordinate clicks: always gated
            describe: (a) => `${a.double ? 'Double-' : ''}${a.button}-click at (${a.x}, ${a.y})`,
            async run(a, ctx) {
                await ctx.deps.input.click(a.x, a.y, a.button, a.double);
                return (0, registry_1.ok)('Clicked.');
            },
        }),
        (0, registry_1.defineTool)({
            name: 'run_command',
            description: 'Run a PowerShell command. Only a tiny read-only set runs without asking.',
            schema: zod_1.z.object({ command: zod_1.z.string().min(1).max(300) }),
            sideEffect: 'external',
            tier: (a) => (SAFE_COMMANDS.has(a.command.trim()) ? 'safe' : 'confirm_required'),
            describe: (a) => `Run PowerShell: ${clip(a.command, 200)}`,
            async run(a) {
                const { stdout, stderr } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', a.command], { timeout: 15_000, windowsHide: true, maxBuffer: 1 << 20 });
                return { ok: true, message: 'Command finished.', data: clip(`${stdout}${stderr}`, 2000), untrusted: true };
            },
        }),
        (0, registry_1.defineTool)({
            name: 'delete_path',
            description: 'Move a file or folder to the Recycle Bin.',
            schema: zod_1.z.object({ path: zod_1.z.string().min(3).max(260) }),
            sideEffect: 'external',
            tier: 'confirm_required',
            describe: (a) => `Move to Recycle Bin: ${a.path}`,
            async run(a) {
                const check = await checkDeleteTarget(a.path);
                if (!check.ok)
                    return (0, registry_1.fail)(check.error);
                await electron_1.shell.trashItem(check.target);
                return (0, registry_1.ok)('Moved to Recycle Bin.');
            },
        }),
        (0, registry_1.defineTool)({
            name: 'save_memory',
            description: 'Save a durable fact the user explicitly asked you to remember.',
            schema: zod_1.z.object({
                category: zod_1.z.enum(store_1.CATEGORIES),
                key: zod_1.z.string().min(2).max(60),
                value: zod_1.z.string().min(1).max(300),
            }),
            sideEffect: 'local',
            tier: 'safe',
            describe: (a) => `Remember ${a.key}: ${clip(a.value, 80)}`,
            async run(a, ctx) {
                const r = ctx.deps.memory.upsert({ ...a, confidence: 0.95 });
                return (0, registry_1.ok)(`Memory ${r.action}.`);
            },
        }),
        (0, registry_1.defineTool)({
            name: 'search_memory',
            description: 'Search long-term memory about the user.',
            schema: zod_1.z.object({ query: zod_1.z.string().min(1).max(100) }),
            sideEffect: 'none',
            tier: 'safe',
            describe: (a) => `Search memory: ${a.query}`,
            async run(a, ctx) {
                return (0, registry_1.ok)('Results.', ctx.deps.memory.search(a.query, 5).map((m) => ({ category: m.category, key: m.key, value: m.value })));
            },
        }),
        (0, registry_1.defineTool)({
            name: 'delete_memory',
            description: 'Forget a stored memory.',
            schema: zod_1.z.object({ category: zod_1.z.enum(store_1.CATEGORIES), key: zod_1.z.string().min(2).max(60) }),
            sideEffect: 'local',
            tier: 'safe',
            describe: (a) => `Forget ${a.category}/${a.key}`,
            async run(a, ctx) {
                return ctx.deps.memory.delete(a.category, a.key) ? (0, registry_1.ok)('Forgotten.') : (0, registry_1.fail)('No such memory.');
            },
        }),
    ];
}
