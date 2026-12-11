using System.ComponentModel;
using System.Runtime.InteropServices;
using Windows.ApplicationModel.DataTransfer;

namespace Thyra.App.Services;

// Windows clipboard APIs run on the window's STA thread. Using Win32 CF_UNICODETEXT with
// short retries avoids unpackaged WinUI 3 CLIPBRD_E_CANT_OPEN / Flush() races caused by
// Clipboard History, remote desktop clipboard sync, and Snipping Tool briefly locking it.
internal static class NativeClipboardService
{
    private const uint CfUnicodeText = 13;
    private const uint GmemMoveable = 0x0002;
    private const int RetryAttempts = 8;
    private const int RetryDelayMs = 12;

    public static async Task<string?> ReadTextAsync()
    {
        if (TryReadWin32Text(out var win32Text))
            return win32Text;

        var data = Clipboard.GetContent();
        return data.Contains(StandardDataFormats.Text) ? await data.GetTextAsync() : null;
    }

    public static bool TryReadWin32Text(out string? text)
    {
        text = null;
        if (!IsClipboardFormatAvailable(CfUnicodeText))
            return false;

        for (int attempt = 0; attempt < RetryAttempts; attempt++)
        {
            if (OpenClipboard(IntPtr.Zero))
            {
                try
                {
                    IntPtr handle = GetClipboardData(CfUnicodeText);
                    if (handle == IntPtr.Zero)
                        return false;

                    IntPtr locked = GlobalLock(handle);
                    if (locked == IntPtr.Zero)
                        return false;
                    try
                    {
                        text = Marshal.PtrToStringUni(locked);
                        return text is not null;
                    }
                    finally
                    {
                        GlobalUnlock(handle);
                    }
                }
                finally
                {
                    CloseClipboard();
                }
            }

            if (attempt + 1 < RetryAttempts)
                Thread.Sleep(RetryDelayMs);
        }

        return false;
    }

    public static Task WriteTextAsync(string text)
    {
        text ??= string.Empty;
        if (TryWriteWin32Text(text))
            return Task.CompletedTask;

        // Fallback to WinRT DataPackage; ignore Flush() contention once content is set.
        var data = new DataPackage();
        data.SetText(text);
        Clipboard.SetContent(data);
        try
        {
            Clipboard.Flush();
        }
        catch (COMException)
        {
        }
        return Task.CompletedTask;
    }

    private static bool TryWriteWin32Text(string text)
    {
        for (int attempt = 0; attempt < RetryAttempts; attempt++)
        {
            if (OpenClipboard(IntPtr.Zero))
            {
                IntPtr hGlobal = IntPtr.Zero;
                try
                {
                    if (!EmptyClipboard())
                        return false;

                    int charCount = text.Length + 1;
                    UIntPtr byteCount = (UIntPtr)((ulong)charCount * sizeof(char));
                    hGlobal = GlobalAlloc(GmemMoveable, byteCount);
                    if (hGlobal == IntPtr.Zero)
                        throw new Win32Exception(Marshal.GetLastWin32Error());

                    IntPtr target = GlobalLock(hGlobal);
                    if (target == IntPtr.Zero)
                        throw new Win32Exception(Marshal.GetLastWin32Error());
                    try
                    {
                        Marshal.Copy(text.ToCharArray(), 0, target, text.Length);
                        Marshal.WriteInt16(target, text.Length * sizeof(char), 0);
                    }
                    finally
                    {
                        GlobalUnlock(hGlobal);
                    }

                    if (SetClipboardData(CfUnicodeText, hGlobal) == IntPtr.Zero)
                        return false;

                    // Clipboard now owns hGlobal.
                    hGlobal = IntPtr.Zero;
                    return true;
                }
                finally
                {
                    if (hGlobal != IntPtr.Zero)
                        GlobalFree(hGlobal);
                    CloseClipboard();
                }
            }

            if (attempt + 1 < RetryAttempts)
                Thread.Sleep(RetryDelayMs);
        }

        return false;
    }

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool OpenClipboard(IntPtr hWndNewOwner);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseClipboard();

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool EmptyClipboard();

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsClipboardFormatAvailable(uint format);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr GetClipboardData(uint uFormat);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetClipboardData(uint uFormat, IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GlobalLock(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GlobalUnlock(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GlobalFree(IntPtr hMem);
}
