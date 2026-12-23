using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json.Nodes;

// Windows Guide Mode capture helper (protocol v1, JSONL over stdin/stdout).
// Implements Per-Monitor-V2 DPI awareness, thread-safe stdio, non-blocking
// WH_MOUSE_LL / WH_KEYBOARD_LL hooks, UIAutomation inspection, elevation
// warnings, 3 fps pre-click ring buffer, 700 ms settle frame with frameDiff,
// Windows.Media.Ocr with graceful fallback, and headless CI safety.

internal static class Program
{
    private static readonly object StdoutLock = new();

    internal static void Emit(JsonObject obj)
    {
        var line = obj.ToJsonString();
        lock (StdoutLock)
        {
            Console.Out.WriteLine(line);
            Console.Out.Flush();
        }
    }

    internal static long NowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    internal static void EnableDpiAwareness()
    {
        try
        {
            // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (IntPtr)(-4)
            if (!NativeMethods.SetProcessDpiAwarenessContext(NativeMethods.DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2))
            {
                // Fallback for older Windows 10 builds
                NativeMethods.SetProcessDPIAware();
            }
        }
        catch (EntryPointNotFoundException)
        {
            try
            {
                NativeMethods.SetProcessDPIAware();
            }
            catch
            {
                // Ignore if DPI API is unavailable.
            }
        }
        catch
        {
            // Ignore if DPI awareness was already set by the host.
        }
    }

    private static bool TryGetBool(JsonObject? obj, string key, out bool value)
    {
        value = false;
        return obj?[key] is JsonValue v && v.TryGetValue<bool>(out value);
    }

    private static string? GetString(JsonObject? obj, string key)
    {
        return obj?[key] is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;
    }

    private static List<string> GetStringArray(JsonObject? obj, string key)
    {
        var list = new List<string>();
        if (obj?[key] is JsonArray arr)
        {
            foreach (var item in arr)
            {
                if (item is JsonValue v && v.TryGetValue<string>(out var s) && !string.IsNullOrWhiteSpace(s))
                {
                    list.Add(s);
                }
            }
        }
        return list;
    }

    private static int Main()
    {
        EnableDpiAwareness();

        var ocrHelper = new OcrHelper();
        var helperElevated = NativeMethods.IsCurrentProcessElevated();

        Emit(new JsonObject
        {
            ["type"] = "ready",
            ["protocolVersion"] = 1,
            ["platform"] = "win32",
            ["ocrAvailable"] = ocrHelper.IsAvailable
        });

        CaptureSession? session = null;

        try
        {
            string? line;
            while ((line = Console.In.ReadLine()) != null)
            {
                var trimmed = line.Trim();
                if (trimmed.Length == 0) continue;

                JsonObject? msg;
                try
                {
                    msg = JsonNode.Parse(trimmed)?.AsObject();
                }
                catch
                {
                    Emit(new JsonObject
                    {
                        ["type"] = "warning",
                        ["code"] = "bad_command",
                        ["message"] = "Ignored malformed JSON command."
                    });
                    continue;
                }

                var type = GetString(msg, "type") ?? "";
                switch (type)
                {
                    case "permissions.check":
                        Emit(new JsonObject
                        {
                            ["type"] = "permissions.status",
                            ["screen"] = "granted",
                            ["accessibility"] = "granted",
                            ["inputMonitoring"] = "granted",
                            ["elevatedWarning"] = session?.ElevatedWarningSeen ?? false
                        });
                        break;

                    case "permissions.open":
                        // Windows ordinary apps require no accessibility/screen permission grant.
                        break;

                    case "capture.start":
                    {
                        session?.Stop(emitStopped: false);
                        session = null;

                        var sessionId = GetString(msg, "sessionId");
                        if (string.IsNullOrWhiteSpace(sessionId))
                        {
                            Emit(new JsonObject
                            {
                                ["type"] = "warning",
                                ["code"] = "bad_command",
                                ["message"] = "capture.start requires a non-empty sessionId."
                            });
                            break;
                        }

                        var mode = GetString(msg, "mode") ?? "display";
                        var excludedApps = GetStringArray(msg, "excludedApps");

                        // Protocol sends "redactPatterns" (fallback "autoRedact", default true).
                        bool redactPatterns = true;
                        if (TryGetBool(msg, "redactPatterns", out var rp))
                        {
                            redactPatterns = rp;
                        }
                        else if (TryGetBool(msg, "autoRedact", out var ar))
                        {
                            redactPatterns = ar;
                        }

                        var callerOutputDir = GetString(msg, "outputDir");
                        session = new CaptureSession(
                            sessionId: sessionId,
                            mode: mode,
                            excludedApps: excludedApps,
                            redactPatterns: redactPatterns,
                            callerOutputDir: callerOutputDir,
                            ocrHelper: ocrHelper,
                            helperElevated: helperElevated);
                        session.Start();
                        break;
                    }

                    case "capture.pause":
                        session?.Pause();
                        break;

                    case "capture.resume":
                        session?.Resume();
                        break;

                    case "capture.addManualStep":
                        session?.AddManualStep();
                        break;

                    case "capture.stop":
                        if (session is not null)
                        {
                            session.Stop(emitStopped: true);
                            session = null;
                        }
                        break;

                    default:
                        Emit(new JsonObject
                        {
                            ["type"] = "warning",
                            ["code"] = "unknown_command",
                            ["message"] = $"Unknown command: {type}"
                        });
                        break;
                }
            }
        }
        finally
        {
            session?.Stop(emitStopped: false);
        }

        return 0;
    }
}

internal static class NativeMethods
{
    internal const int WH_KEYBOARD_LL = 13;
    internal const int WH_MOUSE_LL = 14;

    internal const uint WM_QUIT = 0x0012;
    internal const uint WM_KEYDOWN = 0x0100;
    internal const uint WM_SYSKEYDOWN = 0x0104;
    internal const uint WM_LBUTTONDOWN = 0x0201;
    internal const uint WM_RBUTTONDOWN = 0x0204;

    internal const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    internal const uint TOKEN_QUERY = 0x0008;
    internal const int TokenElevation = 20;
    internal const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
    internal const int ERROR_ACCESS_DENIED = 5;

    internal const int VK_BACK = 0x08;
    internal const int VK_TAB = 0x09;
    internal const int VK_RETURN = 0x0D;
    internal const int VK_SHIFT = 0x10;
    internal const int VK_CONTROL = 0x11;
    internal const int VK_MENU = 0x12;
    internal const int VK_CAPITAL = 0x14;
    internal const int VK_ESCAPE = 0x1B;
    internal const int VK_SPACE = 0x20;
    internal const int VK_PRIOR = 0x21;
    internal const int VK_NEXT = 0x22;
    internal const int VK_END = 0x23;
    internal const int VK_HOME = 0x24;
    internal const int VK_LEFT = 0x25;
    internal const int VK_UP = 0x26;
    internal const int VK_RIGHT = 0x27;
    internal const int VK_DOWN = 0x28;
    internal const int VK_INSERT = 0x2D;
    internal const int VK_DELETE = 0x2E;
    internal const int VK_LWIN = 0x5B;
    internal const int VK_RWIN = 0x5C;
    internal const int VK_NUMLOCK = 0x90;
    internal const int VK_SCROLL = 0x91;
    internal const int VK_LSHIFT = 0xA0;
    internal const int VK_RSHIFT = 0xA1;
    internal const int VK_LCONTROL = 0xA2;
    internal const int VK_RCONTROL = 0xA3;
    internal const int VK_LMENU = 0xA4;
    internal const int VK_RMENU = 0xA5;

    internal static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (IntPtr)(-4);

    internal delegate IntPtr LowLevelHookProc(int nCode, IntPtr wParam, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    internal struct POINT
    {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct MSG
    {
        public IntPtr hWnd;
        public uint message;
        public IntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public POINT pt;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct MSLLHOOKSTRUCT
    {
        public POINT pt;
        public uint mouseData;
        public uint flags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct KBDLLHOOKSTRUCT
    {
        public uint vkCode;
        public uint scanCode;
        public uint flags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct TOKEN_ELEVATION
    {
        public uint TokenIsElevated;
    }

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool SetProcessDPIAware();

    [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    internal static extern IntPtr SetWindowsHookEx(int idHook, LowLevelHookProc lpfn, IntPtr hMod, uint dwThreadId);

    [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool UnhookWindowsHookEx(IntPtr hhk);

    [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    internal static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    internal static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool TranslateMessage(ref MSG lpMsg);

    [DllImport("user32.dll")]
    internal static extern IntPtr DispatchMessage(ref MSG lpMsg);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool PostThreadMessage(uint idThread, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("kernel32.dll")]
    internal static extern uint GetCurrentThreadId();

    [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    internal static extern IntPtr GetModuleHandle(string? lpModuleName);

    [DllImport("user32.dll")]
    internal static extern short GetAsyncKeyState(int vKey);

    [DllImport("user32.dll")]
    internal static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    internal static extern IntPtr WindowFromPoint(POINT point);

    [DllImport("user32.dll", SetLastError = true)]
    internal static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    internal static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("dwmapi.dll")]
    internal static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern IntPtr OpenProcess(uint dwDesiredAccess, [MarshalAs(UnmanagedType.Bool)] bool bInheritHandle, uint dwProcessId);

    [DllImport("kernel32.dll")]
    internal static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool CloseHandle(IntPtr hObject);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool OpenProcessToken(IntPtr processHandle, uint desiredAccess, out IntPtr tokenHandle);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool GetTokenInformation(
        IntPtr tokenHandle,
        int tokenInformationClass,
        out TOKEN_ELEVATION tokenInformation,
        int tokenInformationLength,
        out int returnLength);

    internal static bool IsInteractiveDesktop()
    {
        try
        {
            return GetForegroundWindow() != IntPtr.Zero;
        }
        catch
        {
            return false;
        }
    }

    internal static string ReadWindowTitle(IntPtr hWnd)
    {
        if (hWnd == IntPtr.Zero) return "";
        try
        {
            var sb = new StringBuilder(512);
            int len = GetWindowText(hWnd, sb, sb.Capacity);
            return len > 0 ? sb.ToString() : "";
        }
        catch
        {
            return "";
        }
    }

    internal static bool IsKeyDown(int vk) => (GetAsyncKeyState(vk) & 0x8000) != 0;

    internal static bool IsCurrentProcessElevated()
    {
        try
        {
            if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, out var tokenHandle))
                return false;
            try
            {
                if (GetTokenInformation(
                    tokenHandle,
                    TokenElevation,
                    out var elevation,
                    Marshal.SizeOf<TOKEN_ELEVATION>(),
                    out _))
                {
                    return elevation.TokenIsElevated != 0;
                }
            }
            finally
            {
                CloseHandle(tokenHandle);
            }
        }
        catch
        {
            // Ignore elevation probe errors.
        }
        return false;
    }

    internal static bool IsProcessElevated(int pid)
    {
        if (pid <= 0) return false;
        IntPtr hProcess = IntPtr.Zero;
        try
        {
            hProcess = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, (uint)pid);
            if (hProcess == IntPtr.Zero)
            {
                int err = Marshal.GetLastWin32Error();
                return err == ERROR_ACCESS_DENIED;
            }

            if (!OpenProcessToken(hProcess, TOKEN_QUERY, out var tokenHandle))
            {
                int err = Marshal.GetLastWin32Error();
                return err == ERROR_ACCESS_DENIED;
            }

            try
            {
                if (GetTokenInformation(
                    tokenHandle,
                    TokenElevation,
                    out var elevation,
                    Marshal.SizeOf<TOKEN_ELEVATION>(),
                    out _))
                {
                    return elevation.TokenIsElevated != 0;
                }
            }
            finally
            {
                CloseHandle(tokenHandle);
            }
        }
        catch
        {
            return false;
        }
        finally
        {
            if (hProcess != IntPtr.Zero)
            {
                CloseHandle(hProcess);
            }
        }

        return false;
    }
}

internal enum RawEventKind : byte
{
    LeftClick = 1,
    RightClick = 2,
    KeyDown = 3
}

internal readonly record struct RawInputEvent(
    RawEventKind Kind,
    int X,
    int Y,
    long TimestampMs,
    uint VkCode,
    bool Ctrl,
    bool Alt,
    bool Shift,
    bool Win);

internal sealed class BufferedFrame
{
    public required byte[] JpegBytes { get; init; }
    public required byte[] Signature { get; init; }
    public required System.Drawing.Rectangle Bounds { get; init; }
    public required int Width { get; init; }
    public required int Height { get; init; }
    public required long TimestampMs { get; init; }
}

internal sealed class OcrHelper
{
    private readonly Windows.Media.Ocr.OcrEngine? _engine;

    public bool IsAvailable => _engine is not null;

    public OcrHelper()
    {
        try
        {
            _engine = Windows.Media.Ocr.OcrEngine.TryCreateFromUserProfileLanguages();
        }
        catch
        {
            _engine = null;
        }
    }

    public JsonArray? RecognizeFile(string imagePath, int frameWidth, int frameHeight)
    {
        if (_engine is null || string.IsNullOrWhiteSpace(imagePath)) return null;

        try
        {
            var fullPath = Path.GetFullPath(imagePath);
            if (!File.Exists(fullPath)) return null;

            var file = Windows.Storage.StorageFile.GetFileFromPathAsync(fullPath)
                .AsTask().GetAwaiter().GetResult();
            using var stream = file.OpenAsync(Windows.Storage.FileAccessMode.Read)
                .AsTask().GetAwaiter().GetResult();
            var decoder = Windows.Graphics.Imaging.BitmapDecoder.CreateAsync(stream)
                .AsTask().GetAwaiter().GetResult();
            using var softwareBitmap = decoder.GetSoftwareBitmapAsync(
                    Windows.Graphics.Imaging.BitmapPixelFormat.Bgra8,
                    Windows.Graphics.Imaging.BitmapAlphaMode.Premultiplied)
                .AsTask().GetAwaiter().GetResult();

            if (softwareBitmap.PixelWidth > Windows.Media.Ocr.OcrEngine.MaxImageDimension ||
                softwareBitmap.PixelHeight > Windows.Media.Ocr.OcrEngine.MaxImageDimension)
            {
                return null;
            }

            var result = _engine.RecognizeAsync(softwareBitmap)
                .AsTask().GetAwaiter().GetResult();

            double denomW = frameWidth > 0 ? frameWidth : Math.Max(1, softwareBitmap.PixelWidth);
            double denomH = frameHeight > 0 ? frameHeight : Math.Max(1, softwareBitmap.PixelHeight);

            var blocks = new JsonArray();
            foreach (var line in result.Lines)
            {
                var text = line.Text?.Trim();
                if (string.IsNullOrEmpty(text) || line.Words.Count == 0) continue;

                double minX = double.MaxValue;
                double minY = double.MaxValue;
                double maxX = double.MinValue;
                double maxY = double.MinValue;

                foreach (var word in line.Words)
                {
                    var r = word.BoundingRect;
                    if (r.Width <= 0 || r.Height <= 0) continue;
                    if (r.X < minX) minX = r.X;
                    if (r.Y < minY) minY = r.Y;
                    if (r.X + r.Width > maxX) maxX = r.X + r.Width;
                    if (r.Y + r.Height > maxY) maxY = r.Y + r.Height;
                }

                if (maxX <= minX || maxY <= minY) continue;

                double nx = Math.Clamp(minX / denomW, 0.0, 1.0);
                double ny = Math.Clamp(minY / denomH, 0.0, 1.0);
                double nw = Math.Clamp((maxX - minX) / denomW, 0.0, 1.0 - nx);
                double nh = Math.Clamp((maxY - minY) / denomH, 0.0, 1.0 - ny);

                blocks.Add(new JsonObject
                {
                    ["text"] = text,
                    ["box"] = new JsonObject
                    {
                        ["x"] = nx,
                        ["y"] = ny,
                        ["w"] = nw,
                        ["h"] = nh
                    }
                });
            }

            return blocks;
        }
        catch
        {
            return null;
        }
    }
}

internal sealed class FrameRingBuffer
{
    private const int MaxFrames = 12;
    private const int CaptureIntervalMs = 333;
    private const int MaxDimension = 1600;
    private const int SigWidth = 64;
    private const int SigHeight = 36;
    private const long JpegQuality = 82L;

    private readonly string _mode;
    private readonly object _lock = new();
    private readonly Queue<BufferedFrame> _frames = new(MaxFrames);
    private readonly CancellationTokenSource _cts = new();
    private readonly System.Drawing.Imaging.ImageCodecInfo? _jpegCodec;
    private volatile bool _paused;
    private Thread? _thread;

    public FrameRingBuffer(string mode)
    {
        _mode = mode;
        _jpegCodec = FindJpegCodec();
    }

    public void Start()
    {
        if (_thread is not null) return;
        _thread = new Thread(RunLoop)
        {
            IsBackground = true,
            Name = "yarn-frame-ring-buffer"
        };
        _thread.Start();
    }

    public void Pause() => _paused = true;

    public void Resume() => _paused = false;

    public void Stop()
    {
        _cts.Cancel();
        if (_thread is not null && _thread.IsAlive)
        {
            _thread.Join(TimeSpan.FromSeconds(2));
        }
        _thread = null;
        _cts.Dispose();
    }

    public BufferedFrame? GetLatest()
    {
        lock (_lock)
        {
            BufferedFrame? last = null;
            foreach (var f in _frames)
            {
                last = f;
            }
            return last;
        }
    }

    public BufferedFrame? CaptureNow(System.Drawing.Rectangle? explicitBounds = null)
    {
        if (!NativeMethods.IsInteractiveDesktop()) return null;

        try
        {
            var bounds = explicitBounds ?? GetCaptureBounds(_mode);
            if (bounds.Width < 16 || bounds.Height < 16) return null;

            using var raw = new System.Drawing.Bitmap(
                bounds.Width,
                bounds.Height,
                System.Drawing.Imaging.PixelFormat.Format24bppRgb);
            using (var g = System.Drawing.Graphics.FromImage(raw))
            {
                g.CopyFromScreen(
                    bounds.Left,
                    bounds.Top,
                    0,
                    0,
                    bounds.Size,
                    System.Drawing.CopyPixelOperation.SourceCopy);
            }

            var signature = ComputeSignature(raw);
            System.Drawing.Bitmap? scaled = null;
            try
            {
                var target = raw;
                if (Math.Max(raw.Width, raw.Height) > MaxDimension)
                {
                    double scale = (double)MaxDimension / Math.Max(raw.Width, raw.Height);
                    int targetW = Math.Max(1, (int)Math.Round(raw.Width * scale));
                    int targetH = Math.Max(1, (int)Math.Round(raw.Height * scale));
                    scaled = new System.Drawing.Bitmap(
                        targetW,
                        targetH,
                        System.Drawing.Imaging.PixelFormat.Format24bppRgb);
                    using (var gScaled = System.Drawing.Graphics.FromImage(scaled))
                    {
                        gScaled.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBilinear;
                        gScaled.CompositingQuality = System.Drawing.Drawing2D.CompositingQuality.HighSpeed;
                        gScaled.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.HighSpeed;
                        gScaled.DrawImage(raw, 0, 0, targetW, targetH);
                    }
                    target = scaled;
                }

                var jpegBytes = EncodeJpeg(target, _jpegCodec);
                return new BufferedFrame
                {
                    JpegBytes = jpegBytes,
                    Signature = signature,
                    Bounds = bounds,
                    Width = target.Width,
                    Height = target.Height,
                    TimestampMs = Program.NowMs()
                };
            }
            finally
            {
                scaled?.Dispose();
            }
        }
        catch
        {
            return null;
        }
    }

    public static System.Drawing.Rectangle GetCaptureBounds(string mode)
    {
        var virtualScreen = System.Windows.Forms.SystemInformation.VirtualScreen;

        if (string.Equals(mode, "window", StringComparison.OrdinalIgnoreCase))
        {
            IntPtr hwnd = NativeMethods.GetForegroundWindow();
            if (hwnd != IntPtr.Zero)
            {
                NativeMethods.RECT r;
                int hr = -1;
                try
                {
                    hr = NativeMethods.DwmGetWindowAttribute(
                        hwnd,
                        NativeMethods.DWMWA_EXTENDED_FRAME_BOUNDS,
                        out r,
                        Marshal.SizeOf<NativeMethods.RECT>());
                }
                catch
                {
                    r = default;
                }

                bool gotRect = hr == 0;
                if (!gotRect)
                {
                    gotRect = NativeMethods.GetWindowRect(hwnd, out r);
                }

                if (gotRect)
                {
                    var winRect = System.Drawing.Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom);
                    winRect.Intersect(virtualScreen);
                    if (winRect.Width >= 16 && winRect.Height >= 16)
                    {
                        return winRect;
                    }
                }
            }
        }

        try
        {
            return System.Windows.Forms.Screen.FromPoint(System.Windows.Forms.Cursor.Position).Bounds;
        }
        catch
        {
            return virtualScreen;
        }
    }

    public static double ComputeDiff(byte[]? a, byte[]? b)
    {
        if (a is null || b is null || a.Length == 0 || b.Length == 0 || a.Length != b.Length)
        {
            return 1.0;
        }

        long sum = 0;
        for (int i = 0; i < a.Length; i++)
        {
            sum += Math.Abs(a[i] - b[i]);
        }

        double diff = (double)sum / (a.Length * 255.0);
        return Math.Clamp(diff, 0.0, 1.0);
    }

    private void RunLoop()
    {
        var token = _cts.Token;
        while (!token.IsCancellationRequested)
        {
            if (!_paused)
            {
                var frame = CaptureNow();
                if (frame is not null)
                {
                    lock (_lock)
                    {
                        if (_frames.Count >= MaxFrames)
                        {
                            _frames.Dequeue();
                        }
                        _frames.Enqueue(frame);
                    }
                }
            }

            if (token.WaitHandle.WaitOne(CaptureIntervalMs))
            {
                break;
            }
        }
    }

    private static byte[] ComputeSignature(System.Drawing.Bitmap source)
    {
        var sig = new byte[SigWidth * SigHeight];
        using var thumb = new System.Drawing.Bitmap(
            SigWidth,
            SigHeight,
            System.Drawing.Imaging.PixelFormat.Format24bppRgb);
        using (var g = System.Drawing.Graphics.FromImage(thumb))
        {
            g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.Bilinear;
            g.DrawImage(source, 0, 0, SigWidth, SigHeight);
        }

        var rect = new System.Drawing.Rectangle(0, 0, SigWidth, SigHeight);
        var data = thumb.LockBits(
            rect,
            System.Drawing.Imaging.ImageLockMode.ReadOnly,
            System.Drawing.Imaging.PixelFormat.Format24bppRgb);
        try
        {
            int stride = data.Stride;
            var raw = new byte[Math.Abs(stride) * SigHeight];
            Marshal.Copy(data.Scan0, raw, 0, raw.Length);

            int idx = 0;
            for (int y = 0; y < SigHeight; y++)
            {
                int rowOffset = y * stride;
                for (int x = 0; x < SigWidth; x++)
                {
                    int px = rowOffset + x * 3;
                    byte b = raw[px];
                    byte g = raw[px + 1];
                    byte r = raw[px + 2];
                    sig[idx++] = (byte)Math.Clamp((int)(0.299 * r + 0.587 * g + 0.114 * b), 0, 255);
                }
            }
        }
        finally
        {
            thumb.UnlockBits(data);
        }

        return sig;
    }

    private static System.Drawing.Imaging.ImageCodecInfo? FindJpegCodec()
    {
        try
        {
            foreach (var codec in System.Drawing.Imaging.ImageCodecInfo.GetImageEncoders())
            {
                if (string.Equals(codec.MimeType, "image/jpeg", StringComparison.OrdinalIgnoreCase))
                {
                    return codec;
                }
            }
        }
        catch
        {
            // Ignore codec lookup errors.
        }
        return null;
    }

    private static byte[] EncodeJpeg(System.Drawing.Bitmap bmp, System.Drawing.Imaging.ImageCodecInfo? codec)
    {
        using var ms = new MemoryStream();
        if (codec is not null)
        {
            using var encParams = new System.Drawing.Imaging.EncoderParameters(1);
            encParams.Param[0] = new System.Drawing.Imaging.EncoderParameter(
                System.Drawing.Imaging.Encoder.Quality,
                JpegQuality);
            bmp.Save(ms, codec, encParams);
        }
        else
        {
            bmp.Save(ms, System.Drawing.Imaging.ImageFormat.Jpeg);
        }
        return ms.ToArray();
    }
}

internal sealed class InputHookThread
{
    private readonly BlockingCollection<RawInputEvent> _queue;
    private readonly Func<bool> _isPaused;
    private readonly ManualResetEventSlim _ready = new(false);

    // Rooted delegate fields prevent GC collection while native hooks are installed.
    private readonly NativeMethods.LowLevelHookProc _mouseProc;
    private readonly NativeMethods.LowLevelHookProc _keyboardProc;

    private IntPtr _mouseHook = IntPtr.Zero;
    private IntPtr _keyboardHook = IntPtr.Zero;
    private uint _threadId;
    private Thread? _thread;

    public InputHookThread(BlockingCollection<RawInputEvent> queue, Func<bool> isPaused)
    {
        _queue = queue;
        _isPaused = isPaused;
        _mouseProc = MouseHookCallback;
        _keyboardProc = KeyboardHookCallback;
    }

    public void Start()
    {
        if (_thread is not null) return;
        _thread = new Thread(RunMessagePump)
        {
            IsBackground = true,
            Name = "yarn-input-hook-thread"
        };
        _thread.Start();
        _ready.Wait(TimeSpan.FromSeconds(2));
    }

    public void Stop()
    {
        var tid = Volatile.Read(ref _threadId);
        if (tid != 0)
        {
            NativeMethods.PostThreadMessage(tid, NativeMethods.WM_QUIT, IntPtr.Zero, IntPtr.Zero);
        }
        if (_thread is not null && _thread.IsAlive)
        {
            _thread.Join(TimeSpan.FromSeconds(2));
        }
        _thread = null;
        _ready.Dispose();
    }

    private void RunMessagePump()
    {
        Volatile.Write(ref _threadId, NativeMethods.GetCurrentThreadId());

        try
        {
            var hMod = NativeMethods.GetModuleHandle(null);
            _mouseHook = NativeMethods.SetWindowsHookEx(NativeMethods.WH_MOUSE_LL, _mouseProc, hMod, 0);
            _keyboardHook = NativeMethods.SetWindowsHookEx(NativeMethods.WH_KEYBOARD_LL, _keyboardProc, hMod, 0);
            _ready.Set();

            while (NativeMethods.GetMessage(out var msg, IntPtr.Zero, 0, 0) > 0)
            {
                NativeMethods.TranslateMessage(ref msg);
                NativeMethods.DispatchMessage(ref msg);
            }
        }
        catch
        {
            _ready.Set();
        }
        finally
        {
            if (_mouseHook != IntPtr.Zero)
            {
                NativeMethods.UnhookWindowsHookEx(_mouseHook);
                _mouseHook = IntPtr.Zero;
            }
            if (_keyboardHook != IntPtr.Zero)
            {
                NativeMethods.UnhookWindowsHookEx(_keyboardHook);
                _keyboardHook = IntPtr.Zero;
            }
            Volatile.Write(ref _threadId, 0);
        }
    }

    private IntPtr MouseHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0 && !_isPaused())
        {
            uint msg = (uint)wParam.ToInt64();
            if (msg == NativeMethods.WM_LBUTTONDOWN || msg == NativeMethods.WM_RBUTTONDOWN)
            {
                var hookStruct = Marshal.PtrToStructure<NativeMethods.MSLLHOOKSTRUCT>(lParam);
                var ev = new RawInputEvent(
                    Kind: msg == NativeMethods.WM_LBUTTONDOWN ? RawEventKind.LeftClick : RawEventKind.RightClick,
                    X: hookStruct.pt.X,
                    Y: hookStruct.pt.Y,
                    TimestampMs: Program.NowMs(),
                    VkCode: 0,
                    Ctrl: false,
                    Alt: false,
                    Shift: false,
                    Win: false);
                try
                {
                    if (!_queue.IsAddingCompleted)
                    {
                        _queue.TryAdd(ev);
                    }
                }
                catch
                {
                    // Never block or throw inside hook callback.
                }
            }
        }

        return NativeMethods.CallNextHookEx(_mouseHook, nCode, wParam, lParam);
    }

    private IntPtr KeyboardHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0 && !_isPaused())
        {
            uint msg = (uint)wParam.ToInt64();
            if (msg == NativeMethods.WM_KEYDOWN || msg == NativeMethods.WM_SYSKEYDOWN)
            {
                var hookStruct = Marshal.PtrToStructure<NativeMethods.KBDLLHOOKSTRUCT>(lParam);
                bool ctrl = NativeMethods.IsKeyDown(NativeMethods.VK_CONTROL);
                bool alt = NativeMethods.IsKeyDown(NativeMethods.VK_MENU);
                bool shift = NativeMethods.IsKeyDown(NativeMethods.VK_SHIFT);
                bool win = NativeMethods.IsKeyDown(NativeMethods.VK_LWIN) || NativeMethods.IsKeyDown(NativeMethods.VK_RWIN);

                // Never call ToUnicode or capture typed characters.
                var ev = new RawInputEvent(
                    Kind: RawEventKind.KeyDown,
                    X: 0,
                    Y: 0,
                    TimestampMs: Program.NowMs(),
                    VkCode: hookStruct.vkCode,
                    Ctrl: ctrl,
                    Alt: alt,
                    Shift: shift,
                    Win: win);
                try
                {
                    if (!_queue.IsAddingCompleted)
                    {
                        _queue.TryAdd(ev);
                    }
                }
                catch
                {
                    // Never block or throw inside hook callback.
                }
            }
        }

        return NativeMethods.CallNextHookEx(_keyboardHook, nCode, wParam, lParam);
    }
}

internal sealed class PendingTypingState
{
    public required int TargetPid { get; init; }
    public required string AppName { get; init; }
    public required string WindowTitle { get; init; }
    public required string FieldLabel { get; init; }
    public required bool IsSecureField { get; init; }
    public required JsonObject? Frame { get; init; }
    public required long FirstKeyTimeMs { get; init; }
    public long LastKeyTimeMs { get; set; }
}

internal sealed class CaptureSession
{
    private const int QueueCapacity = 512;
    private const int WorkerPollMs = 250;
    private const long TypingIdleFlushMs = 900;
    private const int SettleDelayMs = 700;
    private const int MaxLabelLength = 240;

    private readonly string _sessionId;
    private readonly string _mode;
    private readonly HashSet<string> _excludedApps;
    private readonly bool _redactPatterns;
    private readonly string _outputDir;
    private readonly bool _tempDirOwned;
    private readonly OcrHelper _ocrHelper;
    private readonly bool _helperElevated;
    private readonly long _sessionStartMs;
    private readonly int _ownPid;

    private readonly BlockingCollection<RawInputEvent> _queue = new(QueueCapacity);
    private readonly CancellationTokenSource _sessionCts = new();
    private readonly HashSet<int> _checkedPids = new();
    private readonly object _settleLock = new();
    private readonly List<Task> _settleTasks = new();

    private FrameRingBuffer? _ringBuffer;
    private InputHookThread? _hookThread;
    private Thread? _workerThread;
    private PendingTypingState? _pendingTyping;
    private int _seq;
    private int _stopped;
    private volatile bool _paused;
    private volatile bool _elevatedWarningSeen;

    public bool ElevatedWarningSeen => _elevatedWarningSeen;

    public CaptureSession(
        string sessionId,
        string mode,
        IEnumerable<string> excludedApps,
        bool redactPatterns,
        string? callerOutputDir,
        OcrHelper ocrHelper,
        bool helperElevated)
    {
        _sessionId = sessionId;
        _mode = mode;
        _redactPatterns = redactPatterns;
        _ocrHelper = ocrHelper;
        _helperElevated = helperElevated;
        _sessionStartMs = Program.NowMs();
        _ownPid = Environment.ProcessId;

        _excludedApps = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "app.yarn.desktop"
        };
        foreach (var entry in excludedApps)
        {
            var normalized = NormalizeAppName(entry);
            if (!string.IsNullOrEmpty(normalized))
            {
                _excludedApps.Add(normalized);
            }
        }

        if (!string.IsNullOrWhiteSpace(callerOutputDir))
        {
            _outputDir = Path.GetFullPath(callerOutputDir);
            _tempDirOwned = false;
        }
        else
        {
            var safeId = SanitizePathSegment(sessionId);
            _outputDir = Path.Combine(Path.GetTempPath(), $"yarn-guide-{safeId}");
            _tempDirOwned = true;
        }
    }

    public void Start()
    {
        // Headless CI safety: only install hooks, start ring buffer, or emit unsolicited
        // warnings when an interactive desktop session exists.
        if (!NativeMethods.IsInteractiveDesktop())
        {
            return;
        }

        if (_redactPatterns && !_ocrHelper.IsAvailable)
        {
            Program.Emit(new JsonObject
            {
                ["type"] = "warning",
                ["code"] = "ocr_unavailable",
                ["message"] = "Windows OCR language pack is unavailable; continuing capture without local OCR."
            });
        }

        _ringBuffer = new FrameRingBuffer(_mode);
        _ringBuffer.Start();

        _workerThread = new Thread(RunWorker)
        {
            IsBackground = true,
            Name = "yarn-capture-worker"
        };
        _workerThread.Start();

        _hookThread = new InputHookThread(_queue, () => _paused);
        _hookThread.Start();
    }

    public void Pause()
    {
        _paused = true;
        _ringBuffer?.Pause();
        // Signal worker indirectly by letting idle check flush; direct flush happens on stop or resume boundary.
    }

    public void Resume()
    {
        _paused = false;
        _ringBuffer?.Resume();
    }

    public void AddManualStep()
    {
        if (Volatile.Read(ref _stopped) != 0 || _paused) return;
        int seq = Interlocked.Increment(ref _seq);
        Program.Emit(new JsonObject
        {
            ["type"] = "step.captured",
            ["sessionId"] = _sessionId,
            ["seq"] = seq,
            ["timestampMs"] = Math.Max(0, Program.NowMs() - _sessionStartMs),
            ["kind"] = "manual",
            ["appName"] = "Manual Step",
            ["elementRole"] = "manual",
            ["elementLabel"] = $"Step {seq}",
            ["isSecureField"] = false,
            ["confidence"] = 1.0,
            ["frameDiff"] = 1.0
        });
    }

    public void Stop(bool emitStopped)
    {
        if (Interlocked.Exchange(ref _stopped, 1) != 0) return;

        // 1. Cancel settle tasks and ring buffer.
        _sessionCts.Cancel();
        _ringBuffer?.Stop();
        _ringBuffer = null;

        // 2. Stop input hooks before completing queue.
        _hookThread?.Stop();
        _hookThread = null;

        // 3. Complete queue and wait for worker thread to flush any pending typing event.
        _queue.CompleteAdding();
        if (_workerThread is not null && _workerThread.IsAlive)
        {
            _workerThread.Join(TimeSpan.FromSeconds(2));
        }
        _workerThread = null;

        // 4. Wait briefly for any in-flight settle tasks so no orphan step.afterFrame follows stopped.
        Task[] pending;
        lock (_settleLock)
        {
            pending = _settleTasks.ToArray();
            _settleTasks.Clear();
        }
        if (pending.Length > 0)
        {
            try
            {
                Task.WaitAll(pending, TimeSpan.FromSeconds(2));
            }
            catch
            {
                // Ignore cancellation / aggregate exceptions during teardown.
            }
        }

        // 5. Emit stopped event.
        if (emitStopped)
        {
            Program.Emit(new JsonObject
            {
                ["type"] = "stopped",
                ["sessionId"] = _sessionId,
                ["totalEvents"] = Volatile.Read(ref _seq)
            });
        }

        // 6. CRITICAL: Only delete outputDir if we created the temp dir ourselves.
        if (_tempDirOwned)
        {
            try
            {
                if (Directory.Exists(_outputDir))
                {
                    Directory.Delete(_outputDir, recursive: true);
                }
            }
            catch
            {
                // Ignore cleanup errors.
            }
        }

        _queue.Dispose();
        _sessionCts.Dispose();
    }

    private void RunWorker()
    {
        try
        {
            while (!_queue.IsCompleted)
            {
                if (_queue.TryTake(out var ev, WorkerPollMs))
                {
                    ProcessEvent(ev);
                }

                if (_pendingTyping is not null &&
                    (_paused || Program.NowMs() - _pendingTyping.LastKeyTimeMs >= TypingIdleFlushMs))
                {
                    FlushPendingTyping();
                }
            }
        }
        catch
        {
            // Swallow worker exit errors during shutdown.
        }
        finally
        {
            FlushPendingTyping();
        }
    }

    private void ProcessEvent(RawInputEvent ev)
    {
        if (ev.Kind == RawEventKind.LeftClick || ev.Kind == RawEventKind.RightClick)
        {
            FlushPendingTyping();
            HandleClick(ev);
        }
        else if (ev.Kind == RawEventKind.KeyDown)
        {
            HandleKeyDown(ev);
        }
    }

    private void HandleClick(RawInputEvent ev)
    {
        // Fast PID check via WindowFromPoint before touching UIAutomation.
        int targetPid = ResolvePidAtPoint(ev.X, ev.Y);
        if (IsExcludedPid(targetPid)) return;

        IntPtr fgHwnd = NativeMethods.GetForegroundWindow();
        string windowTitle = NativeMethods.ReadWindowTitle(fgHwnd);

        // Grab latest pre-click frame from ring buffer (or fallback bounds).
        var beforeFrame = _ringBuffer?.GetLatest();
        var bounds = beforeFrame?.Bounds ?? FrameRingBuffer.GetCaptureBounds(_mode);

        // Inspect UIAutomation element at click coordinates.
        string elementRole = "";
        string elementLabel = "";
        bool isSecureField = false;
        JsonObject? normFrame = null;
        int uiaPid = targetPid;

        try
        {
            var element = System.Windows.Automation.AutomationElement.FromPoint(
                new System.Windows.Point(ev.X, ev.Y));
            if (element is not null)
            {
                var current = element.Current;
                if (current.ProcessId > 0)
                {
                    uiaPid = current.ProcessId;
                    if (IsExcludedPid(uiaPid)) return;
                }

                isSecureField = current.IsPassword;
                if (!isSecureField)
                {
                    elementLabel = Truncate(current.Name ?? "", MaxLabelLength);
                }
                var ct = current.ControlType?.ProgrammaticName ?? "";
                if (ct.StartsWith("ControlType.", StringComparison.Ordinal))
                {
                    ct = ct.Substring("ControlType.".Length);
                }
                elementRole = ct.ToLowerInvariant();
                normFrame = NormalizeRect(current.BoundingRectangle, bounds);
            }
        }
        catch
        {
            // UIA lookup may fail on elevated, minimized, or transient elements.
        }

        CheckAndWarnElevation(uiaPid);

        string appName = GetAppName(uiaPid);
        var clickPoint = NormalizePoint(ev.X, ev.Y, bounds);
        double confidence = ComputeConfidence(elementRole, elementLabel, normFrame);

        int seq = Interlocked.Increment(ref _seq);
        string? beforeFramePath = null;
        JsonArray? ocrBlocks = null;

        if (beforeFrame is not null)
        {
            beforeFramePath = WriteFrameFile($"before-{seq}.jpg", beforeFrame.JpegBytes);
            if (_redactPatterns && _ocrHelper.IsAvailable && beforeFramePath is not null)
            {
                ocrBlocks = _ocrHelper.RecognizeFile(beforeFramePath, beforeFrame.Width, beforeFrame.Height);
            }
        }

        var step = new JsonObject
        {
            ["type"] = "step.captured",
            ["sessionId"] = _sessionId,
            ["seq"] = seq,
            ["timestampMs"] = Math.Max(0, ev.TimestampMs - _sessionStartMs),
            ["kind"] = "click",
            ["isSecureField"] = isSecureField,
            ["confidence"] = confidence
        };

        if (!string.IsNullOrEmpty(appName)) step["appName"] = appName;
        if (!string.IsNullOrEmpty(windowTitle)) step["windowTitle"] = windowTitle;
        if (!string.IsNullOrEmpty(elementRole)) step["elementRole"] = elementRole;
        if (!isSecureField && !string.IsNullOrEmpty(elementLabel)) step["elementLabel"] = elementLabel;
        if (normFrame is not null) step["frame"] = normFrame;
        if (clickPoint is not null) step["clickPoint"] = clickPoint;
        if (beforeFramePath is not null)
        {
            step["beforeFramePath"] = beforeFramePath;
            step["frameWidth"] = beforeFrame!.Width;
            step["frameHeight"] = beforeFrame.Height;
        }
        if (ocrBlocks is not null && ocrBlocks.Count > 0)
        {
            step["ocrBlocks"] = ocrBlocks;
        }

        Program.Emit(step);

        // Schedule cancellable 700 ms post-click settle frame.
        if (beforeFrame is not null && _ringBuffer is not null && !_sessionCts.IsCancellationRequested)
        {
            ScheduleSettleFrame(seq, bounds, beforeFrame.Signature);
        }
    }

    private void ScheduleSettleFrame(int seq, System.Drawing.Rectangle bounds, byte[] beforeSignature)
    {
        var token = _sessionCts.Token;
        var ring = _ringBuffer;
        if (ring is null) return;

        Task? task = null;
        task = Task.Run(async () =>
        {
            try
            {
                await Task.Delay(SettleDelayMs, token).ConfigureAwait(false);
                if (token.IsCancellationRequested || Volatile.Read(ref _stopped) != 0) return;

                var afterFrame = ring.CaptureNow(bounds);
                if (afterFrame is null || token.IsCancellationRequested || Volatile.Read(ref _stopped) != 0) return;

                var afterPath = WriteFrameFile($"after-{seq}.jpg", afterFrame.JpegBytes);
                if (afterPath is null || token.IsCancellationRequested || Volatile.Read(ref _stopped) != 0) return;

                double diff = FrameRingBuffer.ComputeDiff(beforeSignature, afterFrame.Signature);
                Program.Emit(new JsonObject
                {
                    ["type"] = "step.afterFrame",
                    ["sessionId"] = _sessionId,
                    ["seq"] = seq,
                    ["afterFramePath"] = afterPath,
                    ["frameDiff"] = diff
                });
            }
            catch (OperationCanceledException)
            {
                // Expected during capture.stop.
            }
            catch
            {
                // Ignore settle frame capture errors.
            }
            finally
            {
                if (task is not null)
                {
                    lock (_settleLock)
                    {
                        _settleTasks.Remove(task);
                    }
                }
            }
        });

        lock (_settleLock)
        {
            _settleTasks.Add(task);
        }
    }

    private void HandleKeyDown(RawInputEvent ev)
    {
        if (IsStandaloneModifier(ev.VkCode)) return;

        IntPtr fgHwnd = NativeMethods.GetForegroundWindow();
        int fgPid = ResolvePidFromHwnd(fgHwnd);
        if (IsExcludedPid(fgPid)) return;

        bool isShortcut = ev.Ctrl || ev.Alt || ev.Win;
        bool isSpecialKey = ev.VkCode == NativeMethods.VK_RETURN ||
                            ev.VkCode == NativeMethods.VK_TAB ||
                            ev.VkCode == NativeMethods.VK_ESCAPE;

        if (isShortcut || isSpecialKey)
        {
            FlushPendingTyping();
            CheckAndWarnElevation(fgPid);

            string keyLabel = FormatKeyCombo(ev);
            string appName = GetAppName(fgPid);
            string windowTitle = NativeMethods.ReadWindowTitle(fgHwnd);

            int seq = Interlocked.Increment(ref _seq);
            var step = new JsonObject
            {
                ["type"] = "step.captured",
                ["sessionId"] = _sessionId,
                ["seq"] = seq,
                ["timestampMs"] = Math.Max(0, ev.TimestampMs - _sessionStartMs),
                ["kind"] = "key",
                ["keyLabel"] = keyLabel,
                ["isSecureField"] = false,
                ["confidence"] = 0.9
            };
            if (!string.IsNullOrEmpty(appName)) step["appName"] = appName;
            if (!string.IsNullOrEmpty(windowTitle)) step["windowTitle"] = windowTitle;

            Program.Emit(step);
            return;
        }

        // Non-shortcut typing key: NEVER record the key code or text.
        // Inspect focused element metadata only and debounce for 900 ms idle.
        int targetPid = fgPid;
        string fieldLabel = "";
        bool isSecureField = false;
        JsonObject? frame = null;

        try
        {
            var focused = System.Windows.Automation.AutomationElement.FocusedElement;
            if (focused is not null)
            {
                var current = focused.Current;
                if (current.ProcessId > 0)
                {
                    targetPid = current.ProcessId;
                    if (IsExcludedPid(targetPid)) return;
                }
                isSecureField = current.IsPassword;
                if (!isSecureField)
                {
                    fieldLabel = Truncate(current.Name ?? "", MaxLabelLength);
                }
                var bounds = _ringBuffer?.GetLatest()?.Bounds ?? FrameRingBuffer.GetCaptureBounds(_mode);
                frame = NormalizeRect(current.BoundingRectangle, bounds);
            }
        }
        catch
        {
            // Ignore UIA errors when reading focused element.
        }

        CheckAndWarnElevation(targetPid);

        if (_pendingTyping is not null &&
            (_pendingTyping.TargetPid != targetPid ||
             _pendingTyping.IsSecureField != isSecureField ||
             !string.Equals(_pendingTyping.FieldLabel, fieldLabel, StringComparison.Ordinal)))
        {
            FlushPendingTyping();
        }

        if (_pendingTyping is null)
        {
            _pendingTyping = new PendingTypingState
            {
                TargetPid = targetPid,
                AppName = GetAppName(targetPid),
                WindowTitle = NativeMethods.ReadWindowTitle(fgHwnd),
                FieldLabel = fieldLabel,
                IsSecureField = isSecureField,
                Frame = frame,
                FirstKeyTimeMs = ev.TimestampMs,
                LastKeyTimeMs = ev.TimestampMs
            };
        }
        else
        {
            _pendingTyping.LastKeyTimeMs = ev.TimestampMs;
        }
    }

    private void FlushPendingTyping()
    {
        var state = _pendingTyping;
        if (state is null) return;
        _pendingTyping = null;

        int seq = Interlocked.Increment(ref _seq);
        var step = new JsonObject
        {
            ["type"] = "step.captured",
            ["sessionId"] = _sessionId,
            ["seq"] = seq,
            ["timestampMs"] = Math.Max(0, state.FirstKeyTimeMs - _sessionStartMs),
            ["kind"] = "type",
            ["isSecureField"] = state.IsSecureField,
            ["confidence"] = state.IsSecureField ? 0.9 : (string.IsNullOrEmpty(state.FieldLabel) ? 0.65 : 0.85)
        };

        if (!string.IsNullOrEmpty(state.AppName)) step["appName"] = state.AppName;
        if (!string.IsNullOrEmpty(state.WindowTitle)) step["windowTitle"] = state.WindowTitle;
        if (!state.IsSecureField && !string.IsNullOrEmpty(state.FieldLabel))
        {
            step["fieldLabel"] = state.FieldLabel;
        }
        if (state.Frame is not null) step["frame"] = state.Frame;

        Program.Emit(step);
    }

    private void CheckAndWarnElevation(int pid)
    {
        if (_helperElevated || pid <= 0 || pid == _ownPid) return;
        if (!_checkedPids.Add(pid)) return;

        if (NativeMethods.IsProcessElevated(pid))
        {
            _elevatedWarningSeen = true;
            Program.Emit(new JsonObject
            {
                ["type"] = "warning",
                ["code"] = "elevated_window",
                ["message"] = "Capturing admin apps requires running Yarn as administrator."
            });
        }
    }

    private string? WriteFrameFile(string fileName, byte[] jpegBytes)
    {
        try
        {
            Directory.CreateDirectory(_outputDir);
            var fullPath = Path.Combine(_outputDir, fileName);
            File.WriteAllBytes(fullPath, jpegBytes);
            return fullPath;
        }
        catch
        {
            return null;
        }
    }

    private bool IsExcludedPid(int pid)
    {
        if (pid <= 0) return false;
        if (pid == _ownPid) return true;

        var appName = GetAppName(pid);
        if (string.IsNullOrEmpty(appName)) return false;

        var normalized = NormalizeAppName(appName);
        return _excludedApps.Contains(normalized);
    }

    private static int ResolvePidAtPoint(int x, int y)
    {
        try
        {
            var hwnd = NativeMethods.WindowFromPoint(new NativeMethods.POINT { X = x, Y = y });
            return ResolvePidFromHwnd(hwnd);
        }
        catch
        {
            return 0;
        }
    }

    private static int ResolvePidFromHwnd(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return 0;
        try
        {
            NativeMethods.GetWindowThreadProcessId(hwnd, out uint pid);
            return (int)pid;
        }
        catch
        {
            return 0;
        }
    }

    private static string GetAppName(int pid)
    {
        if (pid <= 0) return "";
        try
        {
            using var proc = Process.GetProcessById(pid);
            return proc.ProcessName ?? "";
        }
        catch
        {
            return "";
        }
    }

    private static string NormalizeAppName(string name)
    {
        var trimmed = name.Trim().ToLowerInvariant();
        if (trimmed.EndsWith(".exe", StringComparison.Ordinal))
        {
            trimmed = trimmed.Substring(0, trimmed.Length - 4);
        }
        return trimmed;
    }

    private static string SanitizePathSegment(string input)
    {
        var invalid = Path.GetInvalidFileNameChars();
        var sb = new StringBuilder(input.Length);
        foreach (var ch in input)
        {
            sb.Append(Array.IndexOf(invalid, ch) >= 0 ? '_' : ch);
        }
        return sb.Length > 0 ? sb.ToString() : "session";
    }

    private static string Truncate(string value, int maxLen)
    {
        var trimmed = value.Trim();
        return trimmed.Length <= maxLen ? trimmed : trimmed.Substring(0, maxLen);
    }

    private static double ComputeConfidence(string role, string label, JsonObject? normFrame)
    {
        bool hasLabel = !string.IsNullOrEmpty(label);
        bool hasRole = !string.IsNullOrEmpty(role);
        bool isInteractive = role is "button" or "hyperlink" or "menuitem" or "tabitem" or
            "checkbox" or "radiobutton" or "combobox" or "edit" or "listitem" or "treeitem";

        if (hasLabel && isInteractive) return 0.92;
        if (hasLabel || (hasRole && normFrame is not null)) return 0.7;
        return 0.4;
    }

    private static JsonObject? NormalizeRect(System.Windows.Rect rect, System.Drawing.Rectangle bounds)
    {
        if (rect.IsEmpty || bounds.Width <= 0 || bounds.Height <= 0) return null;
        if (!double.IsFinite(rect.Left) || !double.IsFinite(rect.Top) ||
            !double.IsFinite(rect.Width) || !double.IsFinite(rect.Height))
        {
            return null;
        }
        if (rect.Width <= 0 || rect.Height <= 0) return null;

        double nx = Math.Clamp((rect.Left - bounds.Left) / bounds.Width, 0.0, 1.0);
        double ny = Math.Clamp((rect.Top - bounds.Top) / bounds.Height, 0.0, 1.0);
        double nw = Math.Clamp(rect.Width / bounds.Width, 0.0, 1.0 - nx);
        double nh = Math.Clamp(rect.Height / bounds.Height, 0.0, 1.0 - ny);

        return new JsonObject
        {
            ["x"] = nx,
            ["y"] = ny,
            ["w"] = nw,
            ["h"] = nh
        };
    }

    private static JsonObject? NormalizePoint(int x, int y, System.Drawing.Rectangle bounds)
    {
        if (bounds.Width <= 0 || bounds.Height <= 0) return null;
        double nx = Math.Clamp((double)(x - bounds.Left) / bounds.Width, 0.0, 1.0);
        double ny = Math.Clamp((double)(y - bounds.Top) / bounds.Height, 0.0, 1.0);
        return new JsonObject
        {
            ["x"] = nx,
            ["y"] = ny
        };
    }

    private static bool IsStandaloneModifier(uint vk)
    {
        return vk is NativeMethods.VK_SHIFT
            or NativeMethods.VK_LSHIFT
            or NativeMethods.VK_RSHIFT
            or NativeMethods.VK_CONTROL
            or NativeMethods.VK_LCONTROL
            or NativeMethods.VK_RCONTROL
            or NativeMethods.VK_MENU
            or NativeMethods.VK_LMENU
            or NativeMethods.VK_RMENU
            or NativeMethods.VK_LWIN
            or NativeMethods.VK_RWIN
            or NativeMethods.VK_CAPITAL
            or NativeMethods.VK_NUMLOCK
            or NativeMethods.VK_SCROLL;
    }

    private static string FormatKeyCombo(RawInputEvent ev)
    {
        var parts = new List<string>(4);
        if (ev.Ctrl) parts.Add("Ctrl");
        if (ev.Alt) parts.Add("Alt");
        if (ev.Shift && (ev.Ctrl || ev.Alt || ev.Win)) parts.Add("Shift");
        if (ev.Win) parts.Add("Win");
        parts.Add(FormatVkName(ev.VkCode));
        return string.Join("+", parts);
    }

    private static string FormatVkName(uint vk)
    {
        if (vk >= 'A' && vk <= 'Z') return ((char)vk).ToString();
        if (vk >= '0' && vk <= '9') return ((char)vk).ToString();
        if (vk >= 0x70 && vk <= 0x87) return $"F{vk - 0x6F}";

        return vk switch
        {
            NativeMethods.VK_RETURN => "Enter",
            NativeMethods.VK_TAB => "Tab",
            NativeMethods.VK_ESCAPE => "Escape",
            NativeMethods.VK_SPACE => "Space",
            NativeMethods.VK_BACK => "Backspace",
            NativeMethods.VK_DELETE => "Delete",
            NativeMethods.VK_INSERT => "Insert",
            NativeMethods.VK_HOME => "Home",
            NativeMethods.VK_END => "End",
            NativeMethods.VK_PRIOR => "PageUp",
            NativeMethods.VK_NEXT => "PageDown",
            NativeMethods.VK_LEFT => "Left",
            NativeMethods.VK_UP => "Up",
            NativeMethods.VK_RIGHT => "Right",
            NativeMethods.VK_DOWN => "Down",
            _ => $"Key{vk}"
        };
    }
}
