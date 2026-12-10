using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using Microsoft.UI.Dispatching;
using Microsoft.Windows.AppNotifications;
using Microsoft.Windows.AppNotifications.Builder;

namespace Thyra.App.Services;

internal sealed class ToastNotificationService : IDisposable
{
    private readonly DispatcherQueue _dispatcher;
    private readonly TrayIconService _tray;
    private readonly Action _focus;
    private AppNotificationManager? _manager;

    public ToastNotificationService(DispatcherQueue dispatcher, TrayIconService tray, Action focus)
    {
        _dispatcher = dispatcher;
        _tray = tray;
        _focus = focus;
    }

    public void Register()
    {
        AppNotificationManager? manager = null;
        try
        {
            manager = AppNotificationManager.Default;
            manager.NotificationInvoked += NotificationInvoked;
            manager.Register();
            _manager = manager;
        }
        catch (Exception exception)
        {
            if (manager is not null)
                manager.NotificationInvoked -= NotificationInvoked;
            Debug.WriteLine(exception);
        }
    }

    public void Show(string? title, string? body, string? tag)
    {
        string displayTitle = string.IsNullOrWhiteSpace(title) ? "Thyra" : title;
        try
        {
            if (_manager is not null)
            {
                var builder = new AppNotificationBuilder().AddArgument("action", "open").AddText(displayTitle);
                if (!string.IsNullOrWhiteSpace(body))
                    builder.AddText(body);
                var notification = builder.BuildNotification();
                if (!string.IsNullOrWhiteSpace(tag))
                    notification.Tag = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(tag)))[..16];
                _manager.Show(notification);
                if (notification.Id != 0)
                    return;
            }
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
        }

        _tray.ShowBalloon(displayTitle, body ?? "");
    }

    private void NotificationInvoked(AppNotificationManager sender, AppNotificationActivatedEventArgs args) =>
        _dispatcher.TryEnqueue(() => _focus());

    public void Dispose()
    {
        if (_manager is null)
            return;

        _manager.NotificationInvoked -= NotificationInvoked;
        try
        {
            _manager.Unregister();
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
        }
        _manager = null;
    }
}
