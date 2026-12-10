using Microsoft.Win32;

namespace Thyra.App.Services;

internal static class StartupRegistryService
{
    private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string ValueName = "ThyraWindows";

    public static bool IsEnabled()
    {
        using var run = Registry.CurrentUser.OpenSubKey(RunKey);
        return run?.GetValue(ValueName) is string command && !string.IsNullOrWhiteSpace(command);
    }

    public static void SetEnabled(bool enabled)
    {
        if (!enabled)
        {
            using var run = Registry.CurrentUser.OpenSubKey(RunKey, writable: true);
            run?.DeleteValue(ValueName, throwOnMissingValue: false);
            return;
        }

        string executable = Environment.ProcessPath ?? throw new InvalidOperationException("Cannot locate Thyra.exe.");
        using var writableRun = Registry.CurrentUser.CreateSubKey(RunKey);
        writableRun.SetValue(ValueName, $"\"{executable}\"", RegistryValueKind.String);
    }
}
