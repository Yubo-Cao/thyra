using Thyra.Core.Services;

namespace Thyra.Tests;

public sealed class KeyboardCapturePolicyTests
{
    [Theory]
    [InlineData((int)'W', true, false, false, ShortcutAction.NativeCloseTab)]
    [InlineData((int)'T', true, false, false, ShortcutAction.NativeNewTab)]
    [InlineData((int)'N', true, false, false, ShortcutAction.PassToWeb)]
    [InlineData((int)'R', true, false, false, ShortcutAction.NativeReload)]
    [InlineData((int)'L', true, false, false, ShortcutAction.NativeFocusAddress)]
    [InlineData(0x09, true, false, false, ShortcutAction.NativeNextTab)]
    [InlineData(0x09, true, true, false, ShortcutAction.NativePrevTab)]
    [InlineData((int)'P', true, false, false, ShortcutAction.PassToWeb)]
    [InlineData((int)'F', true, false, false, ShortcutAction.PassToWeb)]
    [InlineData(0x25, false, false, true, ShortcutAction.PassToWeb)]
    [InlineData(0x27, false, false, true, ShortcutAction.PassToWeb)]
    [InlineData(0xBC, true, false, false, ShortcutAction.NativeOpenSettings)]
    [InlineData(0x74, false, false, false, ShortcutAction.NativeReload)]
    public void BrowserShortcutsFollowCaptureMode(int key, bool ctrl, bool shift, bool alt, ShortcutAction browserAction)
    {
        var gesture = new KeyGesture(key, ctrl, shift, alt);

        Assert.Equal(ShortcutAction.PassToWeb, KeyboardCapturePolicy.Decide(gesture, fullKeyboardCapture: true));
        Assert.Equal(browserAction, KeyboardCapturePolicy.Decide(gesture, fullKeyboardCapture: false));
    }

    [Theory]
    [InlineData(0x7A, false, false, false, ShortcutAction.NativeToggleFullscreen)]
    [InlineData(0x7A, false, true, false, ShortcutAction.NativeToggleFullscreen)]
    [InlineData(0x73, false, false, true, ShortcutAction.NativeQuit)]
    [InlineData(0x7B, false, false, false, ShortcutAction.NativeToggleDevTools)]
    [InlineData((int)'I', true, true, false, ShortcutAction.NativeToggleDevTools)]
    [InlineData(0xBC, true, false, true, ShortcutAction.NativeOpenSettings)]
    [InlineData((int)'T', true, false, true, ShortcutAction.NativeNewTab)]
    [InlineData((int)'W', true, false, true, ShortcutAction.NativeCloseTab)]
    [InlineData((int)'R', true, false, true, ShortcutAction.NativeReload)]
    [InlineData(0x09, true, false, true, ShortcutAction.NativeNextTab)]
    [InlineData(0x09, true, true, true, ShortcutAction.NativePrevTab)]
    [InlineData(0x7A, true, false, false, ShortcutAction.PassToWeb)]
    [InlineData((int)'T', true, true, true, ShortcutAction.PassToWeb)]
    [InlineData((int)'I', true, true, true, ShortcutAction.PassToWeb)]
    [InlineData((int)'W', false, false, false, ShortcutAction.PassToWeb)]
    public void NativeShortcutsUseExactModifiersInBothModes(int key, bool ctrl, bool shift, bool alt, ShortcutAction expected)
    {
        var gesture = new KeyGesture(key, ctrl, shift, alt);

        Assert.Equal(expected, KeyboardCapturePolicy.Decide(gesture, fullKeyboardCapture: true));
        Assert.Equal(expected, KeyboardCapturePolicy.Decide(gesture, fullKeyboardCapture: false));
    }
}
