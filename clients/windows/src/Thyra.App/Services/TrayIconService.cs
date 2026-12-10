using System.Runtime.InteropServices;
using Microsoft.UI.Dispatching;

namespace Thyra.App.Services;

internal sealed class TrayIconService : IDisposable
{
    private const uint TrayMessage = 0x8001;
    private const uint Add = 0, Modify = 1, Delete = 2;
    private const uint MessageFlag = 1, IconFlag = 2, TipFlag = 4, InfoFlag = 16;
    private const uint LeftButtonUp = 0x0202, RightButtonUp = 0x0205, BalloonClick = 0x0405;
    private readonly WndProc _windowProcedure;
    private readonly string _className = $"ThyraTray.{Environment.ProcessId}";
    private readonly IntPtr _module;
    private readonly DispatcherQueue _dispatcher;
    private readonly uint _taskbarCreated;
    private IntPtr _window;
    private IntPtr _icon;
    private bool _registered;
    private bool _visible;

    public event Action? OpenRequested;
    public event Action? NewWindowRequested;
    public event Action? SettingsRequested;
    public event Action? ExitRequested;

    public TrayIconService(DispatcherQueue dispatcher)
    {
        _dispatcher = dispatcher;
        _windowProcedure = HandleMessage;
        _module = GetModuleHandleW(null);
        _taskbarCreated = RegisterWindowMessageW("TaskbarCreated");

        var windowClass = new WindowClass
        {
            WindowProcedure = Marshal.GetFunctionPointerForDelegate(_windowProcedure),
            Instance = _module,
            ClassName = _className,
        };

        _registered = RegisterClassW(ref windowClass) != 0;
        if (!_registered)
            return;

        // A hidden top-level window receives Explorer's TaskbarCreated broadcast.
        _window = CreateWindowExW(0, _className, "", 0, 0, 0, 0, 0,
            IntPtr.Zero, IntPtr.Zero, _module, IntPtr.Zero);
        _icon = LoadImageW(IntPtr.Zero, Path.Combine(AppContext.BaseDirectory, "Assets", "Thyra.ico"),
            1, 0, 0, 0x50);
        if (_icon == IntPtr.Zero)
            _icon = CopyIcon(LoadIconW(IntPtr.Zero, new IntPtr(32512)));
        EnsureIcon();
    }

    public bool EnsureIcon()
    {
        if (!_visible && _window != IntPtr.Zero && _icon != IntPtr.Zero)
        {
            var data = CreateData(MessageFlag | IconFlag | TipFlag);
            _visible = Shell_NotifyIconW(Add, ref data);
        }
        return _visible;
    }

    public void ShowBalloon(string title, string body)
    {
        if (!EnsureIcon())
            return;

        var data = CreateData(InfoFlag);
        data.InfoTitle = Limit(title, 63);
        data.Info = Limit(string.IsNullOrWhiteSpace(body) ? title : body, 255);
        data.InfoFlags = 1;
        Shell_NotifyIconW(Modify, ref data);
    }

    private NotifyIconData CreateData(uint flags) => new()
    {
        Size = (uint)Marshal.SizeOf<NotifyIconData>(),
        Window = _window,
        Id = 1,
        Flags = flags,
        CallbackMessage = TrayMessage,
        Icon = _icon,
        Tip = "Thyra",
        Info = "",
        InfoTitle = "",
    };

    private IntPtr HandleMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam)
    {
        if (_taskbarCreated != 0 && message == _taskbarCreated)
        {
            _visible = false;
            EnsureIcon();
            return IntPtr.Zero;
        }
        if (message != TrayMessage)
            return DefWindowProcW(hwnd, message, wParam, lParam);

        switch ((uint)lParam.ToInt64())
        {
            case LeftButtonUp:
            case BalloonClick:
                _dispatcher.TryEnqueue(() => OpenRequested?.Invoke());
                break;
            case RightButtonUp:
                _dispatcher.TryEnqueue(ShowMenu);
                break;
        }
        return IntPtr.Zero;
    }

    private void ShowMenu()
    {
        if (_window == IntPtr.Zero || !GetCursorPos(out var position))
            return;

        var menu = CreatePopupMenu();
        if (menu == IntPtr.Zero)
            return;

        uint selected;
        try
        {
            AppendMenuW(menu, 0, 1, "Open Thyra");
            AppendMenuW(menu, 0, 2, "New Window");
            AppendMenuW(menu, 0, 3, "Settings");
            AppendMenuW(menu, 0x800, 0, null);
            AppendMenuW(menu, 0, 4, "Exit");
            SetForegroundWindow(_window);
            selected = TrackPopupMenu(menu, 0x0102, position.X, position.Y, 0, _window, IntPtr.Zero);
            PostMessageW(_window, 0, IntPtr.Zero, IntPtr.Zero);
        }
        finally
        {
            DestroyMenu(menu);
        }

        switch (selected)
        {
            case 1: OpenRequested?.Invoke(); break;
            case 2: NewWindowRequested?.Invoke(); break;
            case 3: SettingsRequested?.Invoke(); break;
            case 4: ExitRequested?.Invoke(); break;
        }
    }

    private static string Limit(string value, int maxLength)
    {
        if (value.Length <= maxLength)
            return value;
        int length = char.IsHighSurrogate(value[maxLength - 1]) ? maxLength - 1 : maxLength;
        return value[..length];
    }

    public void Dispose()
    {
        if (_visible)
        {
            var data = CreateData(0);
            Shell_NotifyIconW(Delete, ref data);
            _visible = false;
        }
        if (_window != IntPtr.Zero)
        {
            DestroyWindow(_window);
            _window = IntPtr.Zero;
        }
        if (_icon != IntPtr.Zero)
        {
            DestroyIcon(_icon);
            _icon = IntPtr.Zero;
        }
        if (_registered)
        {
            UnregisterClassW(_className, _module);
            _registered = false;
        }
    }

    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    private delegate IntPtr WndProc(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WindowClass
    {
        public uint Style;
        public IntPtr WindowProcedure;
        public int ClassExtra, WindowExtra;
        public IntPtr Instance, Icon, Cursor, Background;
        public string? MenuName;
        public string ClassName;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Point
    {
        public int X, Y;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct NotifyIconData
    {
        public uint Size;
        public IntPtr Window;
        public uint Id, Flags, CallbackMessage;
        public IntPtr Icon;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Tip;
        public uint State, StateMask;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string Info;
        public uint TimeoutOrVersion;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string InfoTitle;
        public uint InfoFlags;
        public Guid Guid;
        public IntPtr BalloonIcon;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool Shell_NotifyIconW(uint message, ref NotifyIconData data);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern IntPtr GetModuleHandleW(string? module);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern ushort RegisterClassW(ref WindowClass windowClass);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool UnregisterClassW(string className, IntPtr instance);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint RegisterWindowMessageW(string name);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern IntPtr CreateWindowExW(uint exStyle, string className, string title, uint style,
        int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern IntPtr DefWindowProcW(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern bool DestroyWindow(IntPtr window);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern IntPtr LoadImageW(IntPtr instance, string file, uint type, int cx, int cy, uint flags);
    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern IntPtr LoadIconW(IntPtr instance, IntPtr resource);
    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern IntPtr CopyIcon(IntPtr icon);
    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern bool DestroyIcon(IntPtr icon);
    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern bool GetCursorPos(out Point position);
    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern IntPtr CreatePopupMenu();
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool AppendMenuW(IntPtr menu, uint flags, nuint id, string? text);
    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern uint TrackPopupMenu(IntPtr menu, uint flags, int x, int y,
        int reserved, IntPtr owner, IntPtr rect);
    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern bool DestroyMenu(IntPtr menu);
    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern bool PostMessageW(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
}
