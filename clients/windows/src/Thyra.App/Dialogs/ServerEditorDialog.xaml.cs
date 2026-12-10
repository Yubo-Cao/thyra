using System.Diagnostics;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Thyra.App.Services;
using Thyra.Core.Models;
using Thyra.Core.Services;

namespace Thyra.App.Dialogs;

public sealed partial class ServerEditorDialog : ContentDialog
{
    private readonly ServerProfile? _original;
    private CancellationTokenSource? _probe;
    private bool _ready;

    internal ServerProfile? Result { get; private set; }

    public ServerEditorDialog() : this(null, false) { }

    internal ServerEditorDialog(ServerProfile? profile, bool requireDefault)
    {
        _original = profile;
        InitializeComponent();
        Title = profile is null ? "Add server" : "Edit server";
        ProfileName.Text = profile?.Name ?? "";
        ProfileUrl.Text = profile?.Url ?? "";
        AuthCookie.Password = profile?.AuthCookie ?? "";
        DefaultServer.IsOn = requireDefault || profile?.IsDefault == true;
        DefaultServer.IsEnabled = !requireDefault;
        Closing += (_, _) =>
        {
            _ready = false;
            _probe?.Cancel();
        };
        _ready = true;
        Validate();
    }

    private bool Validate()
    {
        bool hasUrl = UrlRouting.TryNormalizeServerUrl(ProfileUrl.Text, out var url, out var error);
        bool hasValidCookie = !hasUrl || ServerCookie.TryValidate(url, AuthCookie.Password, out error);
        ValidationMessage.Text = (!hasUrl && !string.IsNullOrWhiteSpace(ProfileUrl.Text)) || !hasValidCookie
            ? error ?? "" : "";
        ValidationMessage.Visibility = string.IsNullOrEmpty(ValidationMessage.Text) ? Visibility.Collapsed : Visibility.Visible;
        TestButton.IsEnabled = hasUrl && _probe is null;
        IsPrimaryButtonEnabled = hasUrl && hasValidCookie && !string.IsNullOrWhiteSpace(ProfileName.Text);
        return IsPrimaryButtonEnabled;
    }

    private void InputChanged(object sender, TextChangedEventArgs args)
    {
        if (!_ready)
            return;
        if (ReferenceEquals(sender, ProfileUrl))
        {
            _probe?.Cancel();
            TestResult.IsOpen = false;
        }
        Validate();
    }

    private void AuthCookieChanged(object sender, RoutedEventArgs args)
    {
        if (_ready)
            Validate();
    }

    private void SaveClicked(ContentDialog sender, ContentDialogButtonClickEventArgs args)
    {
        if (!Validate() || !UrlRouting.TryNormalizeServerUrl(ProfileUrl.Text, out var url, out _))
        {
            args.Cancel = true;
            return;
        }
        Result = new ServerProfile
        {
            Id = _original?.Id ?? Guid.NewGuid().ToString("N"),
            Name = ProfileName.Text.Trim(),
            Url = url,
            AuthCookie = ServerCookie.Normalize(AuthCookie.Password),
            IsDefault = DefaultServer.IsOn,
        };
    }

    private async void TestClicked(object sender, RoutedEventArgs args)
    {
        if (_probe is not null || !UrlRouting.TryNormalizeServerUrl(ProfileUrl.Text, out var url, out _))
            return;

        using var probe = new CancellationTokenSource();
        _probe = probe;
        Validate();
        TestResult.IsOpen = false;
        TestProgress.Visibility = Visibility.Visible;
        TestProgress.IsActive = true;
        try
        {
            var result = await ServerHealthProbe.ProbeAsync(url, probe.Token);
            if (!probe.IsCancellationRequested)
            {
                TestResult.Message = result.Reachable ? $"Server reached in {result.LatencyMs} ms. {result.Summary}" : result.Summary;
                TestResult.Severity = result.Reachable ? InfoBarSeverity.Success : InfoBarSeverity.Warning;
                TestResult.IsOpen = true;
            }
        }
        catch (OperationCanceledException) { }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
            if (!probe.IsCancellationRequested)
            {
                TestResult.Message = "Could not test this server.";
                TestResult.Severity = InfoBarSeverity.Warning;
                TestResult.IsOpen = true;
            }
        }
        finally
        {
            _probe = null;
            if (_ready)
            {
                TestProgress.IsActive = false;
                TestProgress.Visibility = Visibility.Collapsed;
                Validate();
            }
        }
    }
}
