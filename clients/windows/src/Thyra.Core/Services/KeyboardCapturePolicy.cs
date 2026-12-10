namespace Thyra.Core.Services;

public enum ShortcutAction
{
    PassToWeb,
    NativeNewTab,
    NativeCloseTab,
    NativeNextTab,
    NativePrevTab,
    NativeReload,
    NativeOpenSettings,
    NativeToggleFullscreen,
    NativeToggleDevTools,
    NativeFocusAddress,
    NativeQuit,
}

public sealed record KeyGesture(int VirtualKey, bool Ctrl, bool Shift, bool Alt);

public static class KeyboardCapturePolicy
{
    public static ShortcutAction Decide(KeyGesture gesture, bool fullKeyboardCapture) => gesture switch
    {
        { VirtualKey: 0x7A, Ctrl: false, Alt: false } => ShortcutAction.NativeToggleFullscreen,
        { VirtualKey: 0x73, Alt: true, Ctrl: false, Shift: false } => ShortcutAction.NativeQuit,
        { VirtualKey: 0x7B, Ctrl: false, Shift: false, Alt: false }
            or { VirtualKey: 'I', Ctrl: true, Shift: true, Alt: false } => ShortcutAction.NativeToggleDevTools,
        { VirtualKey: 0x09, Ctrl: true, Alt: true, Shift: true } => ShortcutAction.NativePrevTab,
        { Ctrl: true, Alt: true, Shift: false } => gesture.VirtualKey switch
        {
            0xBC => ShortcutAction.NativeOpenSettings,
            'T' => ShortcutAction.NativeNewTab,
            'W' => ShortcutAction.NativeCloseTab,
            'R' => ShortcutAction.NativeReload,
            0x09 => ShortcutAction.NativeNextTab,
            _ => ShortcutAction.PassToWeb,
        },
        _ when fullKeyboardCapture => ShortcutAction.PassToWeb,
        { VirtualKey: 0x74, Ctrl: false, Alt: false, Shift: false } => ShortcutAction.NativeReload,
        { VirtualKey: 0x09, Ctrl: true, Alt: false, Shift: true } => ShortcutAction.NativePrevTab,
        { Ctrl: true, Alt: false, Shift: false } => gesture.VirtualKey switch
        {
            'T' => ShortcutAction.NativeNewTab,
            'W' => ShortcutAction.NativeCloseTab,
            'R' => ShortcutAction.NativeReload,
            0x09 => ShortcutAction.NativeNextTab,
            'L' => ShortcutAction.NativeFocusAddress,
            0xBC => ShortcutAction.NativeOpenSettings,
            _ => ShortcutAction.PassToWeb,
        },
        _ => ShortcutAction.PassToWeb,
    };
}
