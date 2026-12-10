using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.Windows.AppLifecycle;

namespace Thyra.App;

internal static class Program
{
    private static readonly ConcurrentQueue<string[]> Activations = new();
    private static Action? _wakeApplication;

    [STAThread]
    private static void Main(string[] args)
    {
        WinRT.ComWrappersSupport.InitializeComWrappers();

        if (!args.Contains("--new-window", StringComparer.OrdinalIgnoreCase))
        {
            var current = AppInstance.GetCurrent();
            current.Activated += Redirected;
            var instance = AppInstance.FindOrRegisterForKey("ThyraWindows");
            if (!instance.IsCurrent)
            {
                AllowSetForegroundWindow((uint)instance.ProcessId);
                var activation = current.GetActivatedEventArgs();
                Task.Run(async () => await instance.RedirectActivationToAsync(activation))
                    .GetAwaiter().GetResult();
                return;
            }
        }

        Application.Start(_ =>
        {
            var queue = DispatcherQueue.GetForCurrentThread();
            SynchronizationContext.SetSynchronizationContext(new DispatcherQueueSynchronizationContext(queue));
            new App(args);
        });
    }

    private static void Redirected(object? sender, AppActivationArguments activation)
    {
        var args = activation.Data is Windows.ApplicationModel.Activation.ILaunchActivatedEventArgs launch
            ? SplitArguments(launch.Arguments)
            : [];
        Activations.Enqueue(args);
        Volatile.Read(ref _wakeApplication)?.Invoke();
    }

    internal static void ReceiveActivations(DispatcherQueue queue, Action<string[]> activate)
    {
        void Drain()
        {
            while (Activations.TryDequeue(out var args))
                activate(args);
        }

        Volatile.Write(ref _wakeApplication, () => queue.TryEnqueue(Drain));
        Drain();
    }

    internal static string? ReadUrl(string[] args)
    {
        var index = Array.FindIndex(args, arg => arg.Equals("--url", StringComparison.OrdinalIgnoreCase));
        return index >= 0 && index + 1 < args.Length ? args[index + 1] : null;
    }

    private static string[] SplitArguments(string commandLine)
    {
        if (string.IsNullOrWhiteSpace(commandLine))
            return [];

        // The dummy executable gives the first real argument normal quoting rules.
        var argv = CommandLineToArgvW("Thyra.exe " + commandLine, out int count);
        if (argv == IntPtr.Zero)
            return [];

        try
        {
            var args = new string[count - 1];
            for (int i = 1; i < count; i++)
                args[i - 1] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, i * IntPtr.Size)) ?? "";
            return args;
        }
        finally
        {
            LocalFree(argv);
        }
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern IntPtr CommandLineToArgvW(string commandLine, out int argumentCount);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern IntPtr LocalFree(IntPtr memory);

    [DllImport("user32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AllowSetForegroundWindow(uint processId);
}
