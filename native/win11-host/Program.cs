using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Ammu.WinHost;

internal static class Program
{
    private static readonly DateTime StartedUtc = DateTime.UtcNow;
    private static IntPtr _jobHandle = IntPtr.Zero;
    private static readonly ConcurrentDictionary<string, UiaRef> UiaCache = new();
    private static long _nextUiaRef = 0;
    private static NamedPipeServerStream? _activePipe;
    private static readonly SemaphoreSlim PipeWriteLock = new(1, 1);

    private static string? GetArgValue(string[] args, string key)
    {
        var prefix = $"--{key}=";
        for (var i = 0; i < args.Length; i++)
        {
            if (args[i].StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            {
                return args[i].Substring(prefix.Length);
            }
            if (string.Equals(args[i], $"--{key}", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
            {
                return args[i + 1];
            }
        }
        return null;
    }

    private static IntPtr ParseHwnd(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return IntPtr.Zero;
        var clean = raw.Trim();
        if (clean.StartsWith("0x", StringComparison.OrdinalIgnoreCase)) clean = clean.Substring(2);
        return long.TryParse(clean, System.Globalization.NumberStyles.HexNumber, null, out var v)
            ? new IntPtr(v)
            : IntPtr.Zero;
    }

    public static async Task<int> Main(string[] args)
    {
        var pipeName = GetArgValue(args, "pipe") ?? $"ammu-win11-{Environment.ProcessId}";
        var parentPidArg = GetArgValue(args, "parent-pid");

        _jobHandle = Win32.CreateKillOnCloseJob();
        if (int.TryParse(parentPidArg, out var parentPid) && parentPid > 0)
        {
            Win32.TryAssignPidToJob(_jobHandle, parentPid);
        }

        UiaEngine.Initialize();
        var winEvents = new WinEventMonitor(OnFocusChanged);
        winEvents.Start();

        Console.WriteLine($"[WinHost] Ready on \\\\.\\pipe\\{pipeName} (pid={Environment.ProcessId}, job={_jobHandle != IntPtr.Zero})");

        using var cts = new CancellationTokenSource();
        Console.CancelKeyPress += (_, e) => { e.Cancel = true; cts.Cancel(); };

        while (!cts.IsCancellationRequested)
        {
            using var pipe = new NamedPipeServerStream(
                pipeName,
                PipeDirection.InOut,
                1,
                PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous);
            try
            {
                await pipe.WaitForConnectionAsync(cts.Token);
                _activePipe = pipe;
                await ServePipeAsync(pipe, cts.Token);
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[WinHost] Pipe loop error: {ex.Message}");
                await Task.Delay(250, cts.Token).ConfigureAwait(false);
            }
            finally
            {
                _activePipe = null;
            }
        }

        winEvents.Dispose();
        if (_jobHandle != IntPtr.Zero) Win32.CloseHandle(_jobHandle);
        return 0;
    }

    private static void OnFocusChanged(WindowSnapshot snap)
    {
        var pipe = _activePipe;
        if (pipe == null || !pipe.IsConnected) return;
        var note = new JsonObject
        {
            ["jsonrpc"] = "2.0",
            ["event"] = "os:focus_changed",
            ["params"] = snap.ToJson()
        };
        _ = SendFrameSafeAsync(pipe, note.ToJsonString());
    }

    private static async Task SendFrameSafeAsync(NamedPipeServerStream pipe, string json)
    {
        try
        {
            await SendFrameAsync(pipe, json).ConfigureAwait(false);
        }
        catch { /* pipe closed between event dispatch and write */ }
    }

    private static async Task ServePipeAsync(NamedPipeServerStream pipe, CancellationToken ct)
    {
        var lenBuf = new byte[4];
        while (pipe.IsConnected && !ct.IsCancellationRequested)
        {
            var read = await ReadExactAsync(pipe, lenBuf, ct);
            if (!read) break;
            var msgLen = BinaryPrimitives.ReadInt32LittleEndian(lenBuf);
            if (msgLen <= 0 || msgLen > 16 * 1024 * 1024) break;

            var body = new byte[msgLen];
            if (!await ReadExactAsync(pipe, body, ct)) break;

            JsonNode? reqNode = null;
            try
            {
                reqNode = JsonNode.Parse(Encoding.UTF8.GetString(body));
            }
            catch
            {
                continue;
            }
            if (reqNode is not JsonObject req) continue;

            var id = req["id"]?.DeepClone();
            var method = req["method"]?.GetValue<string>() ?? "";
            var paramObj = req["params"] as JsonObject ?? new JsonObject();

            var resp = new JsonObject { ["jsonrpc"] = "2.0", ["id"] = id };
            try
            {
                resp["result"] = Dispatch(method, paramObj);
            }
            catch (Exception ex)
            {
                resp["error"] = new JsonObject { ["code"] = -32000, ["message"] = ex.Message };
            }
            await SendFrameAsync(pipe, resp.ToJsonString());
        }
    }

    private static JsonNode Dispatch(string method, JsonObject p)
    {
        switch (method)
        {
            case "host.ping":
                return new JsonObject
                {
                    ["ok"] = true,
                    ["pid"] = Environment.ProcessId,
                    ["uptimeSec"] = Math.Round((DateTime.UtcNow - StartedUtc).TotalSeconds, 1),
                    ["jobBound"] = _jobHandle != IntPtr.Zero
                };

            case "host.bindJob":
            {
                var pid = p["pid"]?.GetValue<int>() ?? 0;
                var ok = pid > 0 && Win32.TryAssignPidToJob(_jobHandle, pid);
                return new JsonObject { ["ok"] = ok };
            }

            case "window.list":
            {
                var includeCloaked = p["includeCloaked"]?.GetValue<bool>() ?? false;
                var (active, windows) = Win32.ListWindows(includeCloaked);
                var arr = new JsonArray();
                foreach (var w in windows) arr.Add(w.ToJson());
                return new JsonObject
                {
                    ["active"] = active?.ToJson(),
                    ["windows"] = arr
                };
            }

            case "window.focus":
            {
                var hwndStr = p["hwnd"]?.GetValue<string>();
                var query = p["query"]?.GetValue<string>();
                var focused = Win32.FocusWindow(hwndStr, query);
                return new JsonObject
                {
                    ["ok"] = focused != null,
                    ["window"] = focused?.ToJson()
                };
            }

            case "uia.tree":
            {
                var hwndStr = p["hwnd"]?.GetValue<string>();
                var maxDepth = Math.Clamp(p["maxDepth"]?.GetValue<int>() ?? 6, 1, 12);
                var maxNodes = Math.Clamp(p["maxNodes"]?.GetValue<int>() ?? 250, 10, 800);
                var filterText = p["filterText"]?.GetValue<string>();
                var hwnd = string.IsNullOrWhiteSpace(hwndStr)
                    ? Win32.GetForegroundWindow()
                    : ParseHwnd(hwndStr);
                if (UiaCache.Count > 4000) UiaCache.Clear();
                var root = UiaEngine.InspectTree(hwnd, maxDepth, maxNodes, filterText, UiaCache, () => $"uia_{Interlocked.Increment(ref _nextUiaRef)}");
                return new JsonObject
                {
                    ["hwnd"] = $"0x{hwnd.ToInt64():X}",
                    ["root"] = root
                };
            }

            case "uia.act":
            {
                var refId = p["refId"]?.GetValue<string>() ?? "";
                var action = p["action"]?.GetValue<string>() ?? "invoke";
                var value = p["value"]?.GetValue<string>();
                if (!UiaCache.TryGetValue(refId, out var uiaRef))
                {
                    return new JsonObject { ["ok"] = false, ["error"] = $"Stale or unknown UIA refId: {refId}" };
                }
                var (ok, err) = UiaEngine.Act(uiaRef, action, value);
                return new JsonObject { ["ok"] = ok, ["error"] = err };
            }

            case "input.unicode":
            {
                var text = p["text"]?.GetValue<string>() ?? "";
                var pressEnter = p["pressEnter"]?.GetValue<bool>() ?? false;
                Win32.SendUnicodeText(text, pressEnter);
                return new JsonObject { ["ok"] = true };
            }

            case "search.everything":
            {
                var query = p["query"]?.GetValue<string>() ?? "";
                var limit = Math.Clamp(p["limit"]?.GetValue<int>() ?? 40, 1, 200);
                var roots = new List<string>();
                if (p["roots"] is JsonArray arr)
                {
                    foreach (var n in arr)
                    {
                        var r = n?.GetValue<string>();
                        if (!string.IsNullOrWhiteSpace(r)) roots.Add(r);
                    }
                }
                var (backend, hits) = EverythingBridge.Search(query, roots, limit);
                var hitArr = new JsonArray();
                foreach (var h in hits) hitArr.Add(h.ToJson());
                return new JsonObject { ["backend"] = backend, ["hits"] = hitArr };
            }

            default:
                throw new InvalidOperationException($"Unknown RPC method: {method}");
        }
    }

    private static async Task<bool> ReadExactAsync(Stream s, byte[] buf, CancellationToken ct)
    {
        var off = 0;
        while (off < buf.Length)
        {
            var n = await s.ReadAsync(buf.AsMemory(off, buf.Length - off), ct);
            if (n == 0) return false;
            off += n;
        }
        return true;
    }

    private static async Task SendFrameAsync(NamedPipeServerStream pipe, string json)
    {
        var payload = Encoding.UTF8.GetBytes(json);
        var frame = new byte[4 + payload.Length];
        BinaryPrimitives.WriteInt32LittleEndian(frame.AsSpan(0, 4), payload.Length);
        Buffer.BlockCopy(payload, 0, frame, 4, payload.Length);
        await PipeWriteLock.WaitAsync();
        try
        {
            if (!pipe.IsConnected) return;
            await pipe.WriteAsync(frame);
            await pipe.FlushAsync();
        }
        finally
        {
            PipeWriteLock.Release();
        }
    }
}

internal sealed record WindowSnapshot(
    string Hwnd,
    int Pid,
    string ProcessName,
    string ExePath,
    string Title,
    string ClassName,
    bool Active,
    uint Dpi,
    int X,
    int Y,
    int W,
    int H)
{
    public JsonObject ToJson() => new()
    {
        ["hwnd"] = Hwnd,
        ["pid"] = Pid,
        ["processName"] = ProcessName,
        ["exePath"] = ExePath,
        ["title"] = Title,
        ["className"] = ClassName,
        ["active"] = Active,
        ["dpi"] = Dpi,
        ["rect"] = new JsonObject { ["x"] = X, ["y"] = Y, ["w"] = W, ["h"] = H }
    };
}

internal sealed record EverythingHit(string Path, string Name, long Size, long MtimeMs, bool IsDir)
{
    public JsonObject ToJson() => new()
    {
        ["path"] = Path,
        ["name"] = Name,
        ["size"] = Size,
        ["mtimeMs"] = MtimeMs,
        ["isDir"] = IsDir
    };
}

internal sealed class WinEventMonitor : IDisposable
{
    private readonly Action<WindowSnapshot> _onFocus;
    private Thread? _thread;
    private uint _threadId;
    private IntPtr _hookFg = IntPtr.Zero;
    private IntPtr _hookName = IntPtr.Zero;
    private Win32.WinEventDelegate? _proc;

    public WinEventMonitor(Action<WindowSnapshot> onFocus) => _onFocus = onFocus;

    public void Start()
    {
        _thread = new Thread(RunPump) { IsBackground = true, Name = "WinEventPump" };
        _thread.SetApartmentState(ApartmentState.STA);
        _thread.Start();
    }

    private void RunPump()
    {
        _threadId = Win32.GetCurrentThreadId();
        _proc = Callback;
        _hookFg = Win32.SetWinEventHook(0x0003, 0x0003, IntPtr.Zero, _proc, 0, 0, 0); // EVENT_SYSTEM_FOREGROUND
        _hookName = Win32.SetWinEventHook(0x800C, 0x800C, IntPtr.Zero, _proc, 0, 0, 0); // EVENT_OBJECT_NAMECHANGE
        while (Win32.GetMessage(out var msg, IntPtr.Zero, 0, 0) > 0)
        {
            Win32.TranslateMessage(ref msg);
            Win32.DispatchMessage(ref msg);
        }
    }

    private void Callback(IntPtr hHook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint thread, uint time)
    {
        if (hwnd == IntPtr.Zero || idObject != 0) return;
        if (eventType == 0x800C && hwnd != Win32.GetForegroundWindow()) return;
        var snap = Win32.SnapshotWindow(hwnd, true);
        if (snap != null) _onFocus(snap);
    }

    public void Dispose()
    {
        if (_hookFg != IntPtr.Zero) Win32.UnhookWinEvent(_hookFg);
        if (_hookName != IntPtr.Zero) Win32.UnhookWinEvent(_hookName);
        if (_threadId != 0) Win32.PostThreadMessage(_threadId, 0x0012, IntPtr.Zero, IntPtr.Zero); // WM_QUIT
    }
}

internal static class Win32
{
    public delegate void WinEventDelegate(IntPtr hWinEventHook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint dwEventThread, uint dwmsEventTime);
    private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public int ptX; public int ptY; }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint type;
        public InputUnion U;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }

    public static IntPtr CreateKillOnCloseJob()
    {
        var job = CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return IntPtr.Zero;
        var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        var size = Marshal.SizeOf<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>();
        var ptr = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.StructureToPtr(info, ptr, false);
            SetInformationJobObject(job, 9 /* JobObjectExtendedLimitInformation */, ptr, (uint)size);
        }
        finally
        {
            Marshal.FreeHGlobal(ptr);
        }
        return job;
    }

    public static bool TryAssignPidToJob(IntPtr job, int pid)
    {
        if (job == IntPtr.Zero) return false;
        // Minimal rights required by AssignProcessToJobObject (works better without elevation)
        var hProc = OpenProcess(0x0101 /* PROCESS_SET_QUOTA | PROCESS_TERMINATE */, false, (uint)pid);
        if (hProc == IntPtr.Zero) return false;
        try { return AssignProcessToJobObject(job, hProc); }
        finally { CloseHandle(hProc); }
    }

    public static (WindowSnapshot? Active, List<WindowSnapshot> Windows) ListWindows(bool includeCloaked)
    {
        var fg = GetForegroundWindow();
        var list = new List<WindowSnapshot>();
        EnumWindows((hwnd, _) =>
        {
            if (!IsWindowVisible(hwnd)) return true;
            if (!includeCloaked && IsCloaked(hwnd)) return true;
            var snap = SnapshotWindow(hwnd, hwnd == fg);
            if (snap != null && !string.IsNullOrWhiteSpace(snap.Title)) list.Add(snap);
            return true;
        }, IntPtr.Zero);
        return (list.FirstOrDefault(w => w.Active), list);
    }

    public static WindowSnapshot? FocusWindow(string? hwndHex, string? query)
    {
        IntPtr target = IntPtr.Zero;
        if (!string.IsNullOrWhiteSpace(hwndHex))
        {
            target = new IntPtr(Convert.ToInt64(hwndHex, 16));
        }
        else if (!string.IsNullOrWhiteSpace(query))
        {
            var q = query.Trim().ToLowerInvariant();
            var (_, wins) = ListWindows(false);
            var hit = wins.FirstOrDefault(w => w.Title.ToLowerInvariant().Contains(q) || w.ProcessName.ToLowerInvariant().Contains(q));
            if (hit != null) target = new IntPtr(Convert.ToInt64(hit.Hwnd, 16));
        }
        if (target == IntPtr.Zero) return null;
        if (IsIconic(target)) ShowWindowAsync(target, 9 /* SW_RESTORE */);
        SetForegroundWindow(target);
        return SnapshotWindow(target, true);
    }

    public static WindowSnapshot? SnapshotWindow(IntPtr hwnd, bool isActive)
    {
        var len = GetWindowTextLengthW(hwnd);
        if (len <= 0) return null;
        var sb = new StringBuilder(len + 1);
        GetWindowTextW(hwnd, sb, sb.Capacity);
        var title = sb.ToString().Trim();
        if (string.IsNullOrEmpty(title)) return null;

        var clsSb = new StringBuilder(256);
        GetClassNameW(hwnd, clsSb, clsSb.Capacity);
        GetWindowThreadProcessId(hwnd, out var pid);
        var procName = "";
        var exePath = "";
        try
        {
            using var p = Process.GetProcessById((int)pid);
            procName = p.ProcessName;
            exePath = TryQueryExePath((int)pid);
        }
        catch { /* process may exit concurrently */ }

        GetWindowRect(hwnd, out var r);
        var dpi = GetDpiForWindow(hwnd);
        if (dpi == 0) dpi = 96;
        return new WindowSnapshot(
            $"0x{hwnd.ToInt64():X}",
            (int)pid,
            procName,
            exePath,
            title,
            clsSb.ToString(),
            isActive,
            dpi,
            r.Left,
            r.Top,
            Math.Max(0, r.Right - r.Left),
            Math.Max(0, r.Bottom - r.Top));
    }

    public static void SendUnicodeText(string text, bool pressEnter)
    {
        var inputs = new List<INPUT>(text.Length * 2 + 2);
        foreach (var ch in text)
        {
            inputs.Add(new INPUT { type = 1, U = new InputUnion { ki = new KEYBDINPUT { wVk = 0, wScan = ch, dwFlags = 0x0004 /* KEYEVENTF_UNICODE */ } } });
            inputs.Add(new INPUT { type = 1, U = new InputUnion { ki = new KEYBDINPUT { wVk = 0, wScan = ch, dwFlags = 0x0004 | 0x0002 } } });
        }
        if (pressEnter)
        {
            inputs.Add(new INPUT { type = 1, U = new InputUnion { ki = new KEYBDINPUT { wVk = 0x0D /* VK_RETURN */, dwFlags = 0 } } });
            inputs.Add(new INPUT { type = 1, U = new InputUnion { ki = new KEYBDINPUT { wVk = 0x0D, dwFlags = 0x0002 } } });
        }
        if (inputs.Count > 0)
        {
            SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf<INPUT>());
        }
    }

    public static void ClickScreenPoint(int x, int y)
    {
        SetCursorPos(x, y);
        var arr = new INPUT[2];
        arr[0] = new INPUT { type = 0, U = new InputUnion { mi = new MOUSEINPUT { dwFlags = 0x0002 /* LEFTDOWN */ } } };
        arr[1] = new INPUT { type = 0, U = new InputUnion { mi = new MOUSEINPUT { dwFlags = 0x0004 /* LEFTUP */ } } };
        SendInput(2, arr, Marshal.SizeOf<INPUT>());
    }

    private static bool IsCloaked(IntPtr hwnd)
    {
        return DwmGetWindowAttribute(hwnd, 14 /* DWMWA_CLOAKED */, out var cloaked, sizeof(int)) == 0 && cloaked != 0;
    }

    private static string TryQueryExePath(int pid)
    {
        var h = OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, (uint)pid);
        if (h == IntPtr.Zero) return "";
        try
        {
            var sb = new StringBuilder(1024);
            var sz = (uint)sb.Capacity;
            return QueryFullProcessImageNameW(h, 0, sb, ref sz) ? sb.ToString() : "";
        }
        finally { CloseHandle(h); }
    }

    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextLengthW(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string? lpName);
    [DllImport("kernel32.dll")] private static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpInfo, uint cbInfoSize);
    [DllImport("kernel32.dll")] private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);
    [DllImport("kernel32.dll")] private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);
    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr hObject);
    [DllImport("user32.dll")] public static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr hmodWinEventProc, WinEventDelegate lpfnWinEventProc, uint idProcess, uint idThread, uint dwFlags);
    [DllImport("user32.dll")] public static extern bool UnhookWinEvent(IntPtr hWinEventHook);
    [DllImport("user32.dll")] public static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);
    [DllImport("user32.dll")] public static extern bool TranslateMessage(ref MSG lpMsg);
    [DllImport("user32.dll")] public static extern IntPtr DispatchMessage(ref MSG lpMsg);
    [DllImport("user32.dll")] public static extern bool PostThreadMessage(uint idThread, uint msg, IntPtr wParam, IntPtr lParam);
}

internal sealed record UiaRef(IUIAutomationElement Element, int CenterX, int CenterY);

internal static class UiaEngine
{
    private static IUIAutomation? _uia;

    public static void Initialize()
    {
        try
        {
            var type = Type.GetTypeFromCLSID(new Guid("FF48DBA4-60EF-4201-AA87-54103EEF594E"), throwOnError: false); // CUIAutomation
            if (type != null) _uia = Activator.CreateInstance(type) as IUIAutomation;
        }
        catch { _uia = null; }
    }

    public static JsonObject InspectTree(
        IntPtr hwnd,
        int maxDepth,
        int maxNodes,
        string? filterText,
        ConcurrentDictionary<string, UiaRef> cache,
        Func<string> nextId)
    {
        if (_uia == null || hwnd == IntPtr.Zero)
        {
            return new JsonObject { ["refId"] = "none", ["name"] = "UIA unavailable", ["controlType"] = "Window" };
        }
        var rootEl = _uia.ElementFromHandle(hwnd);
        var walker = _uia.ControlViewWalker;
        var count = 0;
        var dpi = Win32.GetDpiForWindow(hwnd);
        if (dpi == 0) dpi = 96;
        return Walk(rootEl, walker, 0, maxDepth, maxNodes, ref count, filterText?.Trim().ToLowerInvariant(), dpi, cache, nextId);
    }

    private static JsonObject Walk(
        IUIAutomationElement el,
        IUIAutomationTreeWalker walker,
        int depth,
        int maxDepth,
        int maxNodes,
        ref int count,
        string? filter,
        uint dpi,
        ConcurrentDictionary<string, UiaRef> cache,
        Func<string> nextId)
    {
        count++;
        var name = Safe(() => el.CurrentName) ?? "";
        var autoId = Safe(() => el.CurrentAutomationId) ?? "";
        var cls = Safe(() => el.CurrentClassName) ?? "";
        var ctrlId = Safe(() => el.CurrentControlType);
        var rect = Safe(() => el.CurrentBoundingRectangle);
        var enabled = Safe(() => el.CurrentIsEnabled) != 0;
        var offscreen = Safe(() => el.CurrentIsOffscreen) != 0;

        var cx = (int)((rect.left + rect.right) / 2.0);
        var cy = (int)((rect.top + rect.bottom) / 2.0);
        var refId = nextId();
        cache[refId] = new UiaRef(el, cx, cy);

        var patterns = new JsonArray();
        string? valuePreview = null;
        if (TryPattern(el, 10000, out _)) patterns.Add("Invoke");
        if (TryPattern(el, 10002, out var valPtr))
        {
            patterns.Add("Value");
            var vp = Marshal.GetObjectForIUnknown(valPtr) as IUIAutomationValuePattern;
            var rawVal = vp != null ? Safe(() => vp.CurrentValue) : null;
            valuePreview = rawVal != null ? rawVal.Substring(0, Math.Min(120, rawVal.Length)) : null;
            Marshal.Release(valPtr);
        }
        if (TryPattern(el, 10015, out var togPtr)) { patterns.Add("Toggle"); Marshal.Release(togPtr); }
        if (TryPattern(el, 10004, out var scrPtr)) { patterns.Add("Scroll"); Marshal.Release(scrPtr); }
        if (TryPattern(el, 10010, out var selPtr)) { patterns.Add("SelectionItem"); Marshal.Release(selPtr); }

        var node = new JsonObject
        {
            ["refId"] = refId,
            ["automationId"] = autoId,
            ["name"] = name.Length > 140 ? name[..140] : name,
            ["controlType"] = ControlTypeName(ctrlId),
            ["className"] = cls,
            ["rect"] = new JsonObject
            {
                ["x"] = (int)rect.left,
                ["y"] = (int)rect.top,
                ["w"] = Math.Max(0, (int)(rect.right - rect.left)),
                ["h"] = Math.Max(0, (int)(rect.bottom - rect.top)),
                ["dpi"] = dpi
            },
            ["patterns"] = patterns,
            ["valuePreview"] = valuePreview,
            ["enabled"] = enabled,
            ["offscreen"] = offscreen
        };

        if (depth < maxDepth && count < maxNodes)
        {
            var children = new JsonArray();
            var child = Safe(() => walker.GetFirstChildElement(el));
            while (child != null && count < maxNodes)
            {
                var childNode = Walk(child, walker, depth + 1, maxDepth, maxNodes, ref count, filter, dpi, cache, nextId);
                if (string.IsNullOrEmpty(filter) || MatchesFilter(childNode, filter))
                {
                    children.Add(childNode);
                }
                child = Safe(() => walker.GetNextSiblingElement(child));
            }
            if (children.Count > 0) node["children"] = children;
        }
        return node;
    }

    private static bool MatchesFilter(JsonObject n, string filter)
    {
        var name = n["name"]?.GetValue<string>()?.ToLowerInvariant() ?? "";
        var aid = n["automationId"]?.GetValue<string>()?.ToLowerInvariant() ?? "";
        if (name.Contains(filter) || aid.Contains(filter)) return true;
        return n["children"] is JsonArray c && c.Count > 0;
    }

    public static (bool Ok, string? Error) Act(UiaRef target, string action, string? value)
    {
        try
        {
            switch (action)
            {
                case "focus":
                    target.Element.SetFocus();
                    return (true, null);
                case "invoke":
                    if (TryPattern(target.Element, 10000, out var invPtr))
                    {
                        var p = (IUIAutomationInvokePattern)Marshal.GetObjectForIUnknown(invPtr);
                        p.Invoke();
                        Marshal.Release(invPtr);
                        return (true, null);
                    }
                    Win32.ClickScreenPoint(target.CenterX, target.CenterY);
                    return (true, null);
                case "set_value":
                    if (TryPattern(target.Element, 10002, out var valPtr))
                    {
                        var p = (IUIAutomationValuePattern)Marshal.GetObjectForIUnknown(valPtr);
                        p.SetValue(value ?? "");
                        Marshal.Release(valPtr);
                        return (true, null);
                    }
                    target.Element.SetFocus();
                    Win32.SendUnicodeText(value ?? "", false);
                    return (true, null);
                case "toggle":
                    if (TryPattern(target.Element, 10015, out var togPtr))
                    {
                        var p = (IUIAutomationTogglePattern)Marshal.GetObjectForIUnknown(togPtr);
                        p.Toggle();
                        Marshal.Release(togPtr);
                        return (true, null);
                    }
                    return (false, "Element does not support TogglePattern.");
                case "scroll_up":
                case "scroll_down":
                    if (TryPattern(target.Element, 10004, out var scrPtr))
                    {
                        var p = (IUIAutomationScrollPattern)Marshal.GetObjectForIUnknown(scrPtr);
                        p.Scroll(ScrollAmount.NoAmount, action == "scroll_up" ? ScrollAmount.LargeDecrement : ScrollAmount.LargeIncrement);
                        Marshal.Release(scrPtr);
                        return (true, null);
                    }
                    return (false, "Element does not support ScrollPattern.");
                case "click_center":
                    Win32.ClickScreenPoint(target.CenterX, target.CenterY);
                    return (true, null);
                default:
                    return (false, $"Unsupported UIA action: {action}");
            }
        }
        catch (Exception ex) { return (false, ex.Message); }
    }

    private static bool TryPattern(IUIAutomationElement el, int patternId, out IntPtr ptr)
    {
        ptr = IntPtr.Zero;
        try
        {
            ptr = el.GetCurrentPattern(patternId);
            return ptr != IntPtr.Zero;
        }
        catch { return false; }
    }

    private static T? Safe<T>(Func<T> fn) { try { return fn(); } catch { return default; } }

    private static string ControlTypeName(int id) => id switch
    {
        50000 => "Button", 50002 => "CheckBox", 50003 => "ComboBox", 50004 => "Edit",
        50005 => "Hyperlink", 50007 => "ListItem", 50008 => "List", 50009 => "Menu",
        50011 => "MenuItem", 50019 => "TabItem", 50020 => "Text", 50030 => "Document",
        50032 => "Window", 50033 => "Pane", _ => $"Control({id})"
    };
}

internal static class EverythingBridge
{
    [DllImport("Everything64.dll", CharSet = CharSet.Unicode)] private static extern void Everything_SetSearchW(string lpSearchString);
    [DllImport("Everything64.dll")] private static extern void Everything_SetMax(uint dwMax);
    [DllImport("Everything64.dll")] private static extern void Everything_SetRequestFlags(uint dwRequestFlags);
    [DllImport("Everything64.dll")] private static extern bool Everything_QueryW(bool bWait);
    [DllImport("Everything64.dll")] private static extern uint Everything_GetNumResults();
    [DllImport("Everything64.dll", CharSet = CharSet.Unicode)] private static extern void Everything_GetResultFullPathNameW(uint nIndex, StringBuilder lpString, uint nMaxCount);
    [DllImport("Everything64.dll")] private static extern bool Everything_GetResultSize(uint nIndex, out long lpFileSize);
    [DllImport("Everything64.dll")] private static extern bool Everything_GetResultDateModified(uint nIndex, out long lpFileTime);
    [DllImport("Everything64.dll")] private static extern bool Everything_IsFolderResult(uint nIndex);

    public static (string Backend, List<EverythingHit> Hits) Search(string query, List<string> roots, int limit)
    {
        try
        {
            var rootFilter = roots.Count > 0
                ? "(" + string.Join(" | ", roots.Select(r => $"\"{r}\"")) + ") "
                : "";
            Everything_SetSearchW(rootFilter + query);
            Everything_SetMax((uint)limit);
            Everything_SetRequestFlags(0x00000001 | 0x00000002 | 0x00000010 | 0x00000040); // NAME|PATH|SIZE|DATE_MODIFIED
            if (Everything_QueryW(true))
            {
                var n = Math.Min(Everything_GetNumResults(), (uint)limit);
                var hits = new List<EverythingHit>((int)n);
                var sb = new StringBuilder(1024);
                for (uint i = 0; i < n; i++)
                {
                    sb.Clear();
                    Everything_GetResultFullPathNameW(i, sb, (uint)sb.Capacity);
                    var p = sb.ToString();
                    Everything_GetResultSize(i, out var sz);
                    Everything_GetResultDateModified(i, out var ft);
                    var mtimeMs = ft > 0 ? DateTimeOffset.FromFileTime(ft).ToUnixTimeMilliseconds() : 0;
                    hits.Add(new EverythingHit(p, Path.GetFileName(p), sz, mtimeMs, Everything_IsFolderResult(i)));
                }
                return ("everything", hits);
            }
        }
        catch (DllNotFoundException) { /* fallback below */ }
        catch { /* Everything service not running -> fallback below */ }

        var fallback = new List<EverythingHit>();
        var needle = query.Trim().ToLowerInvariant();
        foreach (var root in roots)
        {
            if (!Directory.Exists(root)) continue;
            try
            {
                foreach (var entry in Directory.EnumerateFileSystemEntries(root, "*", new EnumerationOptions
                {
                    RecurseSubdirectories = true,
                    IgnoreInaccessible = true,
                    AttributesToSkip = FileAttributes.ReparsePoint | FileAttributes.System
                }))
                {
                    if (fallback.Count >= limit) break;
                    var name = Path.GetFileName(entry);
                    if (!name.ToLowerInvariant().Contains(needle)) continue;
                    var fi = new FileInfo(entry);
                    fallback.Add(new EverythingHit(
                        entry,
                        name,
                        fi.Exists ? fi.Length : 0,
                        fi.Exists ? new DateTimeOffset(fi.LastWriteTimeUtc).ToUnixTimeMilliseconds() : 0,
                        Directory.Exists(entry)));
                }
            }
            catch { /* continue across roots */ }
        }
        return ("fs_walk", fallback);
    }
}

public enum ScrollAmount { LargeDecrement, SmallDecrement, NoAmount, LargeIncrement, SmallIncrement }
[StructLayout(LayoutKind.Sequential)] public struct TagRect { public int left, top, right, bottom; }

[ComImport, Guid("30cbe57d-d9d0-452a-ab13-7ac5ac4825ee"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IUIAutomation
{
    int CompareElements(IUIAutomationElement el1, IUIAutomationElement el2);
    int CompareRuntimeIds(int[] runtimeId1, int[] runtimeId2);
    IUIAutomationElement GetRootElement();
    IUIAutomationElement ElementFromHandle(IntPtr hwnd);
    IUIAutomationElement ElementFromPoint(long pt);
    IUIAutomationElement GetFocusedElement();
    IUIAutomationElement GetRootElementBuildCache(IntPtr cacheRequest);
    IUIAutomationElement ElementFromHandleBuildCache(IntPtr hwnd, IntPtr cacheRequest);
    IUIAutomationElement ElementFromPointBuildCache(long pt, IntPtr cacheRequest);
    IUIAutomationElement GetFocusedElementBuildCache(IntPtr cacheRequest);
    IUIAutomationTreeWalker CreateTreeWalker(IntPtr pCondition);
    IUIAutomationTreeWalker ControlViewWalker { get; }
}

[ComImport, Guid("4042c624-389c-4afc-a630-91854c8fd5ef"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IUIAutomationTreeWalker
{
    IUIAutomationElement GetParentElement(IUIAutomationElement element);
    IUIAutomationElement GetFirstChildElement(IUIAutomationElement element);
    IUIAutomationElement GetLastChildElement(IUIAutomationElement element);
    IUIAutomationElement GetNextSiblingElement(IUIAutomationElement element);
    IUIAutomationElement GetPreviousSiblingElement(IUIAutomationElement element);
}

[ComImport, Guid("d22108aa-8850-49a5-9d22-406d93d6d1a4"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IUIAutomationElement
{
    void SetFocus();
    int[] GetRuntimeId();
    IUIAutomationElement FindFirst(int scope, IntPtr condition);
    IntPtr FindAll(int scope, IntPtr condition);
    IUIAutomationElement FindFirstBuildCache(int scope, IntPtr condition, IntPtr cacheRequest);
    IntPtr FindAllBuildCache(int scope, IntPtr condition, IntPtr cacheRequest);
    IUIAutomationElement BuildUpdatedCache(IntPtr cacheRequest);
    object GetCurrentPropertyValue(int propertyId);
    object GetCurrentPropertyValueEx(int propertyId, int ignoreDefaultValue);
    object GetCachedPropertyValue(int propertyId);
    object GetCachedPropertyValueEx(int propertyId, int ignoreDefaultValue);
    IntPtr GetCurrentPatternAs(int patternId, ref Guid riid);
    IntPtr GetCachedPatternAs(int patternId, ref Guid riid);
    IntPtr GetCurrentPattern(int patternId);
    IntPtr GetCachedPattern(int patternId);
    IUIAutomationElement GetCachedParent();
    IntPtr GetCachedChildren();
    int CurrentProcessId { get; }
    int CurrentControlType { get; }
    string CurrentLocalizedControlType { get; }
    string CurrentName { [return: MarshalAs(UnmanagedType.BStr)] get; }
    string CurrentAcceleratorKey { [return: MarshalAs(UnmanagedType.BStr)] get; }
    string CurrentAccessKey { [return: MarshalAs(UnmanagedType.BStr)] get; }
    int CurrentHasKeyboardFocus { get; }
    int CurrentIsKeyboardFocusable { get; }
    int CurrentIsEnabled { get; }
    string CurrentAutomationId { [return: MarshalAs(UnmanagedType.BStr)] get; }
    string CurrentClassName { [return: MarshalAs(UnmanagedType.BStr)] get; }
    string CurrentHelpText { [return: MarshalAs(UnmanagedType.BStr)] get; }
    int CurrentCulture { get; }
    int CurrentIsControlElement { get; }
    int CurrentIsContentElement { get; }
    int CurrentIsPassword { get; }
    IntPtr CurrentNativeWindowHandle { get; }
    string CurrentItemType { [return: MarshalAs(UnmanagedType.BStr)] get; }
    int CurrentIsOffscreen { get; }
    int CurrentOrientation { get; }
    string CurrentFrameworkId { [return: MarshalAs(UnmanagedType.BStr)] get; }
    int CurrentIsRequiredForForm { get; }
    string CurrentItemStatus { [return: MarshalAs(UnmanagedType.BStr)] get; }
    TagRect CurrentBoundingRectangle { get; }
}

[ComImport, Guid("fb377fbe-8ea6-46d5-9c73-6499642d3059"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IUIAutomationInvokePattern { void Invoke(); }

[ComImport, Guid("a94cd8b1-0844-4cd6-9d2d-640537ab39e9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IUIAutomationValuePattern
{
    void SetValue([MarshalAs(UnmanagedType.BStr)] string val);
    string CurrentValue { [return: MarshalAs(UnmanagedType.BStr)] get; }
}

[ComImport, Guid("56d00bd0-c4f4-433c-a836-1a52a57e0892"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IUIAutomationTogglePattern { void Toggle(); }

[ComImport, Guid("88f4d42a-e881-459d-a77c-73bbbb7e02dc"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IUIAutomationScrollPattern
{
    void Scroll(ScrollAmount horizontalAmount, ScrollAmount verticalAmount);
}
