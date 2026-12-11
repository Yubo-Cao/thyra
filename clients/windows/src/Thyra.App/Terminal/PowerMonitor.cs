using System.Runtime.InteropServices;
using Microsoft.UI.Dispatching;
using Windows.System.Power;

namespace Thyra.App.Terminal;

internal sealed class PowerMonitor : IDisposable
{
    private readonly DispatcherQueue _dispatcher;
    private readonly DispatcherQueueTimer _poll;
    private readonly Action _refresh;
    private bool _subscribed;
    private bool _disposed;

    public PowerMonitor(DispatcherQueue dispatcher, Action refresh)
    {
        _dispatcher = dispatcher;
        _refresh = refresh;
        EnergySaver = ReadEnergySaver();
        _poll = dispatcher.CreateTimer();
        _poll.Interval = TimeSpan.FromSeconds(5);
        _poll.Tick += OnPoll;
        try
        {
            PowerManager.EnergySaverStatusChanged += OnEnergySaverChanged;
            _subscribed = true;
        }
        catch (Exception error) when (IsPowerApiUnavailable(error))
        {
            System.Diagnostics.Debug.WriteLine(error);
        }
        _poll.Start();
    }

    public bool EnergySaver { get; private set; }

    private void OnEnergySaverChanged(object? sender, object args) =>
        _dispatcher.TryEnqueue(Check);

    private void OnPoll(DispatcherQueueTimer sender, object args) => Check();

    private void Check()
    {
        if (_disposed)
            return;
        EnergySaver = ReadEnergySaver();
        // Periodic checks also wake the backend policy when a recovery cooldown expires.
        _refresh();
    }

    private static bool ReadEnergySaver()
    {
        if (GetSystemPowerStatus(out var status) && status.SystemStatusFlag != 0)
            return true;
        try
        {
            return PowerManager.EnergySaverStatus == EnergySaverStatus.On;
        }
        catch (Exception error) when (IsPowerApiUnavailable(error))
        {
            return false;
        }
    }

    private static bool IsPowerApiUnavailable(Exception error) =>
        error is COMException or PlatformNotSupportedException or UnauthorizedAccessException or InvalidOperationException;

    public void Dispose()
    {
        _disposed = true;
        _poll.Stop();
        _poll.Tick -= OnPoll;
        if (_subscribed)
            PowerManager.EnergySaverStatusChanged -= OnEnergySaverChanged;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SystemPowerStatus
    {
        public byte AcLineStatus;
        public byte BatteryFlag;
        public byte BatteryLifePercent;
        public byte SystemStatusFlag;
        public uint BatteryLifeTime;
        public uint BatteryFullLifeTime;
    }

    [DllImport("kernel32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetSystemPowerStatus(out SystemPowerStatus status);
}
