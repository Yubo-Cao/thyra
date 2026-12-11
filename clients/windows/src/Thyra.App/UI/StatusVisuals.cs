using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Animation;
using Microsoft.UI.Xaml.Shapes;
using Thyra.Core.Protocol;
using Windows.UI;
using Windows.UI.ViewManagement;

namespace Thyra.App.UI;

public enum AgentStatusKind
{
    Unknown = 0,
    Done = 1,
    Idle = 2,
    Working = 3,
    Blocked = 4,
}

public sealed record StatusVisualProfile(
    AgentStatusKind Kind,
    string Label,
    Color DotColor,
    Color BadgeBackground,
    Color BadgeBorder,
    Color BadgeTextColor);

public sealed record NetworkQualityVisualProfile(
    Color DotColor,
    Color BadgeBackground,
    Color BadgeBorder,
    Color TextColor,
    string TierLabel);

/// <summary>
/// Semantic status classification, workspace rollup helpers, calibrated light/dark palettes,
/// and reusable incrementally-updatable avatar and pill visuals.
/// </summary>
public static class StatusVisuals
{
    private static readonly UISettings UiSettings = new();

    public static bool AnimationsEnabled => UiSettings.AnimationsEnabled;

    public static AgentStatusKind Classify(string? status)
    {
        if (string.IsNullOrWhiteSpace(status))
            return AgentStatusKind.Unknown;

        var normalized = status.Trim().ToLowerInvariant().Replace('-', '_').Replace(' ', '_');
        return normalized switch
        {
            "working" or "running" or "busy" or "thinking" or "in_progress" or "active" => AgentStatusKind.Working,
            "blocked" or "waiting" or "needs_input" or "needs_approval" or "permission"
                or "awaiting_input" or "awaiting_approval" or "error" or "failed" or "crashed" => AgentStatusKind.Blocked,
            "done" or "completed" or "finished" or "complete" or "success" => AgentStatusKind.Done,
            "idle" or "ready" or "standby" => AgentStatusKind.Idle,
            _ when normalized.Contains("error", StringComparison.Ordinal)
                || normalized.Contains("fail", StringComparison.Ordinal) => AgentStatusKind.Blocked,
            _ => AgentStatusKind.Unknown,
        };
    }

    public static int Priority(AgentStatusKind kind) => kind switch
    {
        AgentStatusKind.Blocked => 5,
        AgentStatusKind.Working => 4,
        AgentStatusKind.Idle => 3,
        AgentStatusKind.Done => 2,
        _ => 1,
    };

    public static AgentStatusKind Rollup(IEnumerable<string?> statuses)
    {
        var best = AgentStatusKind.Unknown;
        int bestPriority = Priority(best);
        foreach (var status in statuses)
        {
            var candidate = Classify(status);
            int candidatePriority = Priority(candidate);
            if (candidatePriority > bestPriority)
            {
                best = candidate;
                bestPriority = candidatePriority;
                if (best == AgentStatusKind.Blocked)
                    break;
            }
        }
        return best;
    }

    public static AgentStatusKind Rollup(IEnumerable<AgentStatusKind> statuses)
    {
        var best = AgentStatusKind.Unknown;
        int bestPriority = Priority(best);
        foreach (var candidate in statuses)
        {
            int candidatePriority = Priority(candidate);
            if (candidatePriority > bestPriority)
            {
                best = candidate;
                bestPriority = candidatePriority;
                if (best == AgentStatusKind.Blocked)
                    break;
            }
        }
        return best;
    }

    public static StatusVisualProfile GetProfile(AgentStatusKind kind, bool isDark, string? rawStatus = null) => kind switch
    {
        AgentStatusKind.Working => isDark
            ? new(kind, "Working", Color.FromArgb(255, 0xF5, 0x9E, 0x0B), Color.FromArgb(0x29, 0xF5, 0x9E, 0x0B),
                Color.FromArgb(0x52, 0xF5, 0x9E, 0x0B), Color.FromArgb(255, 0xFC, 0xD3, 0x4D))
            : new(kind, "Working", Color.FromArgb(255, 0xD9, 0x77, 0x06), Color.FromArgb(0x22, 0xD9, 0x77, 0x06),
                Color.FromArgb(0x48, 0xD9, 0x77, 0x06), Color.FromArgb(255, 0xB4, 0x53, 0x09)),

        AgentStatusKind.Blocked => isDark
            ? new(kind, BlockedLabel(rawStatus), Color.FromArgb(255, 0xF8, 0x71, 0x71), Color.FromArgb(0x30, 0xEF, 0x44, 0x44),
                Color.FromArgb(0x60, 0xF8, 0x71, 0x71), Color.FromArgb(255, 0xFC, 0xA5, 0xA5))
            : new(kind, BlockedLabel(rawStatus), Color.FromArgb(255, 0xDC, 0x26, 0x26), Color.FromArgb(0x22, 0xDC, 0x26, 0x26),
                Color.FromArgb(0x4C, 0xDC, 0x26, 0x26), Color.FromArgb(255, 0xB9, 0x1C, 0x1C)),

        AgentStatusKind.Done => isDark
            ? new(kind, "Done", Color.FromArgb(255, 0x60, 0xA5, 0xFA), Color.FromArgb(0x29, 0x3B, 0x82, 0xF6),
                Color.FromArgb(0x52, 0x60, 0xA5, 0xFA), Color.FromArgb(255, 0x93, 0xC5, 0xFD))
            : new(kind, "Done", Color.FromArgb(255, 0x25, 0x63, 0xEB), Color.FromArgb(0x20, 0x25, 0x63, 0xEB),
                Color.FromArgb(0x44, 0x25, 0x63, 0xEB), Color.FromArgb(255, 0x1D, 0x4E, 0xD8)),

        AgentStatusKind.Idle => isDark
            ? new(kind, "Idle", Color.FromArgb(255, 0x34, 0xD3, 0x99), Color.FromArgb(0x24, 0x10, 0xB9, 0x81),
                Color.FromArgb(0x48, 0x34, 0xD3, 0x99), Color.FromArgb(255, 0x6E, 0xE7, 0xB7))
            : new(kind, "Idle", Color.FromArgb(255, 0x16, 0xA3, 0x4A), Color.FromArgb(0x1C, 0x16, 0xA3, 0x4A),
                Color.FromArgb(0x3E, 0x16, 0xA3, 0x4A), Color.FromArgb(255, 0x15, 0x80, 0x3D)),

        _ => isDark
            ? new(kind, "Unknown", Color.FromArgb(255, 0x71, 0x71, 0x7A), Color.FromArgb(0x1C, 0x71, 0x71, 0x7A),
                Color.FromArgb(0x36, 0x71, 0x71, 0x7A), Color.FromArgb(255, 0xA1, 0xA1, 0xAA))
            : new(kind, "Unknown", Color.FromArgb(255, 0x71, 0x71, 0x7A), Color.FromArgb(0x16, 0x71, 0x71, 0x7A),
                Color.FromArgb(0x30, 0x71, 0x71, 0x7A), Color.FromArgb(255, 0x52, 0x52, 0x5B)),
    };

    public static Color GetConnectionStateColor(BridgeConnectionState state, bool switching, bool isDark)
    {
        if (switching || state is BridgeConnectionState.Connecting or BridgeConnectionState.Reconnecting)
            return isDark ? Color.FromArgb(255, 0xF5, 0x9E, 0x0B) : Color.FromArgb(255, 0xD9, 0x77, 0x06);

        return state switch
        {
            BridgeConnectionState.Connected => isDark ? Color.FromArgb(255, 0x34, 0xD3, 0x99) : Color.FromArgb(255, 0x16, 0xA3, 0x4A),
            BridgeConnectionState.Error => isDark ? Color.FromArgb(255, 0xF8, 0x71, 0x71) : Color.FromArgb(255, 0xDC, 0x26, 0x26),
            _ => Color.FromArgb(255, 0x71, 0x71, 0x7A),
        };
    }

    public static Color GetHerdrStateColor(string? state, bool isDark) => (state ?? "").Trim().ToLowerInvariant() switch
    {
        "ready" or "connected" => isDark ? Color.FromArgb(255, 0x34, 0xD3, 0x99) : Color.FromArgb(255, 0x16, 0xA3, 0x4A),
        "connecting" or "reconnecting" or "degraded" or "starting" => isDark ? Color.FromArgb(255, 0xF5, 0x9E, 0x0B) : Color.FromArgb(255, 0xD9, 0x77, 0x06),
        "error" or "offline" or "failed" => isDark ? Color.FromArgb(255, 0xF8, 0x71, 0x71) : Color.FromArgb(255, 0xDC, 0x26, 0x26),
        _ => Color.FromArgb(255, 0x71, 0x71, 0x7A),
    };

    public static NetworkQualityVisualProfile GetNetworkQualityProfile(NetworkQualitySnapshot snapshot, int? rttMs, bool isDark)
    {
        bool weak = snapshot.Tier == NetworkQualityTier.Weak || rttMs is >= 180;
        bool good = !weak && (snapshot.Tier == NetworkQualityTier.Good || rttMs is >= 60);

        if (weak)
        {
            return isDark
                ? new(Color.FromArgb(255, 0xFB, 0x71, 0x55), Color.FromArgb(0x2E, 0xF9, 0x73, 0x16),
                    Color.FromArgb(0x5E, 0xFB, 0x71, 0x55), Color.FromArgb(255, 0xFD, 0xBA, 0x74), "Weak")
                : new(Color.FromArgb(255, 0xEA, 0x58, 0x0C), Color.FromArgb(0x22, 0xEA, 0x58, 0x0C),
                    Color.FromArgb(0x4C, 0xEA, 0x58, 0x0C), Color.FromArgb(255, 0xC2, 0x41, 0x0C), "Weak");
        }

        if (good)
        {
            return isDark
                ? new(Color.FromArgb(255, 0xF5, 0x9E, 0x0B), Color.FromArgb(0x28, 0xF5, 0x9E, 0x0B),
                    Color.FromArgb(0x52, 0xF5, 0x9E, 0x0B), Color.FromArgb(255, 0xFC, 0xD3, 0x4D), "Good")
                : new(Color.FromArgb(255, 0xD9, 0x77, 0x06), Color.FromArgb(0x20, 0xD9, 0x77, 0x06),
                    Color.FromArgb(0x48, 0xD9, 0x77, 0x06), Color.FromArgb(255, 0xB4, 0x53, 0x09), "Good");
        }

        return isDark
            ? new(Color.FromArgb(255, 0x34, 0xD3, 0x99), Color.FromArgb(0x24, 0x10, 0xB9, 0x81),
                Color.FromArgb(0x48, 0x34, 0xD3, 0x99), Color.FromArgb(255, 0x6E, 0xE7, 0xB7), "Excellent")
            : new(Color.FromArgb(255, 0x16, 0xA3, 0x4A), Color.FromArgb(0x1C, 0x16, 0xA3, 0x4A),
                Color.FromArgb(0x3E, 0x16, 0xA3, 0x4A), Color.FromArgb(255, 0x15, 0x80, 0x3D), "Excellent");
    }

    public static Color SurfaceCutoutColor(bool isDark) =>
        isDark ? Color.FromArgb(255, 0x20, 0x20, 0x20) : Color.FromArgb(255, 0xF3, 0xF3, 0xF3);

    /// <summary>Elevated card behind the selected sidebar row; opaque enough to lift cleanly off Mica.</summary>
    public static (Color Background, Color Border) SelectedRowSurface(bool isDark) => isDark
        ? (Color.FromArgb(0xD8, 0x16, 0x18, 0x1D), Color.FromArgb(0x28, 0xFF, 0xFF, 0xFF))
        : (Color.FromArgb(0xE8, 0xFF, 0xFF, 0xFF), Color.FromArgb(0x1E, 0x00, 0x00, 0x00));

    public static (Color Background, Color Border) SelectedTabSurface(bool isDark) => isDark
        ? (Color.FromArgb(0x1A, 0xFF, 0xFF, 0xFF), Color.FromArgb(0x1C, 0xFF, 0xFF, 0xFF))
        : (Color.FromArgb(0xC8, 0xFF, 0xFF, 0xFF), Color.FromArgb(0x16, 0x00, 0x00, 0x00));

    /// <summary>Frosted surface for controls floating over terminal output.</summary>
    public static (Color Background, Color Border, Color Text, Color Accent) FloatingSurface(bool isDark) => isDark
        ? (Color.FromArgb(0xE6, 0x1E, 0x20, 0x26), Color.FromArgb(0x30, 0xFF, 0xFF, 0xFF),
            Color.FromArgb(0xFF, 0xC4, 0xC7, 0xCE), Color.FromArgb(0xFF, 0x93, 0xC5, 0xFD))
        : (Color.FromArgb(0xF2, 0xFF, 0xFF, 0xFF), Color.FromArgb(0x22, 0x00, 0x00, 0x00),
            Color.FromArgb(0xFF, 0x4B, 0x50, 0x5A), Color.FromArgb(0xFF, 0x1D, 0x4E, 0xD8));

    private static string BlockedLabel(string? rawStatus)
    {
        if (string.IsNullOrWhiteSpace(rawStatus))
            return "Needs input";
        var lowered = rawStatus.Trim().ToLowerInvariant();
        if (lowered.Contains("error", StringComparison.Ordinal) || lowered.Contains("fail", StringComparison.Ordinal))
            return "Error";
        if (lowered == "blocked")
            return "Blocked";
        return "Needs input";
    }
}

/// <summary>
/// Brand-tinted rounded-square agent avatar hosting the official vector SVG logo
/// plus an overlaid bottom-right live status dot with gentle breathing pulse for active states.
/// </summary>
public sealed class AgentAvatarBadge
{
    private readonly Border _container;
    private readonly Image _svgImage;
    private readonly FontIcon _fallbackIcon;
    private readonly Ellipse _statusDot;
    private readonly bool _showStatusDot;
    private Storyboard? _pulseStoryboard;
    private bool _shouldPulse;
    private bool _isPulsing;
    private bool _isLoaded;
    private (AgentKind Kind, AgentStatusKind Status, bool IsDark, bool ShowDot)? _lastState;

    public Grid Root { get; }

    public AgentAvatarBadge(bool compact = false, bool showStatusDot = true)
    {
        _showStatusDot = showStatusDot;
        double boxSize = compact ? 20 : 26;
        double corner = compact ? 5 : 6;
        double iconSize = compact ? 13 : 16;
        double glyphSize = compact ? 11 : 13;
        double dotSize = compact ? 7 : 8;
        double dotOffset = compact ? -1 : -1.5;

        _svgImage = new Image
        {
            Width = iconSize,
            Height = iconSize,
            Stretch = Stretch.Uniform,
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Center,
            Visibility = Visibility.Collapsed,
        };

        _fallbackIcon = new FontIcon
        {
            FontSize = glyphSize,
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Center,
            Visibility = Visibility.Collapsed,
        };

        var iconHost = new Grid();
        iconHost.Children.Add(_svgImage);
        iconHost.Children.Add(_fallbackIcon);

        _container = new Border
        {
            Width = boxSize,
            Height = boxSize,
            CornerRadius = new CornerRadius(corner),
            BorderThickness = new Thickness(1),
            Child = iconHost,
        };

        _statusDot = new Ellipse
        {
            Width = dotSize,
            Height = dotSize,
            StrokeThickness = 1.5,
            HorizontalAlignment = HorizontalAlignment.Right,
            VerticalAlignment = VerticalAlignment.Bottom,
            Margin = new Thickness(0, 0, dotOffset, dotOffset),
            Visibility = Visibility.Collapsed,
            IsHitTestVisible = false,
        };

        Root = new Grid
        {
            Width = boxSize,
            Height = boxSize,
            VerticalAlignment = VerticalAlignment.Center,
        };
        Root.Children.Add(_container);
        Root.Children.Add(_statusDot);
        Root.Loaded += OnLoaded;
        Root.Unloaded += OnUnloaded;
    }

    public void Update(AgentKind kind, AgentStatusKind status, bool isDark)
    {
        bool showDot = _showStatusDot && status != AgentStatusKind.Unknown;
        var next = (kind, status, isDark, showDot);
        if (_lastState == next)
            return;
        _lastState = next;

        var profile = AgentVisuals.GetProfile(kind, isDark);
        _container.Background = AgentVisuals.GetBrush(profile.BadgeBackground);
        _container.BorderBrush = AgentVisuals.GetBrush(profile.BadgeBorder);

        var svg = AgentVisuals.GetSvgSource(kind, isDark);
        if (svg is not null)
        {
            if (!ReferenceEquals(_svgImage.Source, svg))
                _svgImage.Source = svg;
            _svgImage.Visibility = Visibility.Visible;
            _fallbackIcon.Visibility = Visibility.Collapsed;
        }
        else
        {
            _fallbackIcon.Glyph = profile.FallbackGlyph;
            _fallbackIcon.Foreground = AgentVisuals.GetBrush(profile.AccentColor);
            _fallbackIcon.Visibility = Visibility.Visible;
            _svgImage.Visibility = Visibility.Collapsed;
        }

        if (showDot)
        {
            var statusProfile = StatusVisuals.GetProfile(status, isDark);
            _statusDot.Fill = AgentVisuals.GetBrush(statusProfile.DotColor);
            _statusDot.Stroke = AgentVisuals.GetBrush(StatusVisuals.SurfaceCutoutColor(isDark));
            _statusDot.Visibility = Visibility.Visible;
        }
        else
        {
            _statusDot.Visibility = Visibility.Collapsed;
        }

        _shouldPulse = showDot && status is AgentStatusKind.Working or AgentStatusKind.Blocked;
        UpdatePulse();
    }

    private void OnLoaded(object sender, RoutedEventArgs e)
    {
        _isLoaded = true;
        UpdatePulse();
    }

    private void OnUnloaded(object sender, RoutedEventArgs e)
    {
        _isLoaded = false;
        StopPulse();
    }

    private void UpdatePulse()
    {
        if (_shouldPulse && _isLoaded && StatusVisuals.AnimationsEnabled)
            StartPulse();
        else
            StopPulse();
    }

    private void StartPulse()
    {
        if (_isPulsing)
            return;
        if (_pulseStoryboard is null)
        {
            var animation = new DoubleAnimation
            {
                From = 1.0,
                To = 0.42,
                Duration = new Duration(TimeSpan.FromMilliseconds(1400)),
                AutoReverse = true,
                RepeatBehavior = RepeatBehavior.Forever,
                EasingFunction = new SineEase { EasingMode = EasingMode.EaseInOut },
            };
            Storyboard.SetTarget(animation, _statusDot);
            Storyboard.SetTargetProperty(animation, "Opacity");
            _pulseStoryboard = new Storyboard();
            _pulseStoryboard.Children.Add(animation);
        }

        _isPulsing = true;
        _pulseStoryboard.Begin();
    }

    private void StopPulse()
    {
        if (!_isPulsing)
            return;
        _isPulsing = false;
        _pulseStoryboard?.Stop();
        _statusDot.Opacity = 1.0;
    }
}

/// <summary>
/// Compact rounded pill badge displaying a color-coded dot and semantic agent status label.
/// </summary>
public sealed class StatusPillBadge
{
    private readonly Ellipse _dot;
    private readonly CompositionSpinner _spinner;
    private readonly TextBlock _label;
    private (AgentStatusKind Kind, string Text, bool Visible, bool IsDark, bool Subtle)? _lastState;

    public Border Root { get; }

    public StatusPillBadge()
    {
        _dot = new Ellipse
        {
            Width = 6,
            Height = 6,
            VerticalAlignment = VerticalAlignment.Center,
        };

        _spinner = new CompositionSpinner
        {
            RingSize = 11,
            StrokeThickness = 1.6f,
            VerticalAlignment = VerticalAlignment.Center,
            Visibility = Visibility.Collapsed,
        };

        _label = new TextBlock
        {
            FontSize = 10.5,
            FontWeight = FontWeights.SemiBold,
            VerticalAlignment = VerticalAlignment.Center,
        };

        var stack = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            Spacing = 4,
            VerticalAlignment = VerticalAlignment.Center,
        };
        stack.Children.Add(_dot);
        stack.Children.Add(_spinner);
        stack.Children.Add(_label);

        Root = new Border
        {
            CornerRadius = new CornerRadius(4),
            Padding = new Thickness(6, 2, 7, 2),
            BorderThickness = new Thickness(1),
            VerticalAlignment = VerticalAlignment.Center,
            Child = stack,
            Visibility = Visibility.Collapsed,
        };
    }

    public void Update(AgentStatusKind kind, string? rawStatus, bool isDark, bool isAgentPane)
    {
        bool visible = kind is AgentStatusKind.Working or AgentStatusKind.Blocked or AgentStatusKind.Done
            || (kind == AgentStatusKind.Idle && isAgentPane);
        bool subtle = kind == AgentStatusKind.Idle;
        var profile = StatusVisuals.GetProfile(kind, isDark, rawStatus);

        var next = (kind, profile.Label, visible, isDark, subtle);
        if (_lastState == next)
            return;
        _lastState = next;

        if (!visible)
        {
            _spinner.SetState(false, profile.DotColor);
            _spinner.Visibility = Visibility.Collapsed;
            Root.Visibility = Visibility.Collapsed;
            return;
        }

        Root.Visibility = Visibility.Visible;
        bool useSpinner = kind == AgentStatusKind.Working && StatusVisuals.AnimationsEnabled;
        if (useSpinner)
        {
            _dot.Visibility = Visibility.Collapsed;
            _spinner.Visibility = Visibility.Visible;
            _spinner.SetState(true, profile.DotColor);
        }
        else
        {
            _spinner.SetState(false, profile.DotColor);
            _spinner.Visibility = Visibility.Collapsed;
            _dot.Visibility = Visibility.Visible;
            _dot.Fill = AgentVisuals.GetBrush(profile.DotColor);
        }

        if (_label.Text != profile.Label)
            _label.Text = profile.Label;
        _label.Foreground = AgentVisuals.GetBrush(profile.BadgeTextColor);

        var bg = subtle
            ? AgentVisuals.WithAlpha(profile.BadgeBackground, (byte)(profile.BadgeBackground.A * 3 / 4))
            : profile.BadgeBackground;
        var border = subtle
            ? AgentVisuals.WithAlpha(profile.BadgeBorder, (byte)(profile.BadgeBorder.A / 2))
            : profile.BadgeBorder;
        Root.Background = AgentVisuals.GetBrush(bg);
        Root.BorderBrush = AgentVisuals.GetBrush(border);
    }
}

/// <summary>
/// Inline secondary line for sidebar pane rows: an optional spinner or dot with the status label,
/// then the agent name and compact path. Idle and unknown panes show only the agent and path.
/// </summary>
public sealed class PaneStatusLine
{
    private readonly CompositionSpinner _spinner;
    private readonly Ellipse _dot;
    private readonly TextBlock _status;
    private readonly TextBlock _statusSeparator;
    private readonly TextBlock _agent;
    private readonly TextBlock _pathSeparator;
    private readonly TextBlock _path;
    private (AgentStatusKind Kind, string Label, string Agent, Color Accent, string? Path, bool IsDark, Brush Separator, Brush Muted)? _lastState;

    public Grid Root { get; }

    public PaneStatusLine()
    {
        // Margins rather than StackPanel spacing so collapsed pieces leave no gaps.
        _spinner = new CompositionSpinner
        {
            RingSize = 11,
            StrokeThickness = 1.6f,
            Margin = new Thickness(0, 0, 5, 0),
            VerticalAlignment = VerticalAlignment.Center,
            Visibility = Visibility.Collapsed,
        };
        _dot = new Ellipse
        {
            Width = 6,
            Height = 6,
            Margin = new Thickness(2, 0, 5, 0),
            VerticalAlignment = VerticalAlignment.Center,
            Visibility = Visibility.Collapsed,
        };
        _status = Piece(FontWeights.SemiBold);
        _statusSeparator = Piece(FontWeights.Normal, "\u00b7");
        _agent = Piece(FontWeights.Medium);
        _agent.MaxWidth = 116;
        _pathSeparator = Piece(FontWeights.Normal, "\u00b7");
        _path = Piece(FontWeights.Normal);
        _path.Margin = new Thickness(0);

        var lead = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
        lead.Children.Add(_spinner);
        lead.Children.Add(_dot);
        lead.Children.Add(_status);
        lead.Children.Add(_statusSeparator);
        lead.Children.Add(_agent);
        lead.Children.Add(_pathSeparator);

        Root = new Grid { VerticalAlignment = VerticalAlignment.Center };
        Root.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        Root.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        Root.Children.Add(lead);
        Grid.SetColumn(_path, 1);
        Root.Children.Add(_path);
    }

    public void Update(
        AgentStatusKind kind,
        string? rawStatus,
        string agentLabel,
        Color agentAccent,
        string? path,
        bool isDark,
        Brush separatorBrush,
        Brush mutedBrush)
    {
        var profile = StatusVisuals.GetProfile(kind, isDark, rawStatus);
        var next = (kind, profile.Label, agentLabel, agentAccent, path, isDark, separatorBrush, mutedBrush);
        if (_lastState is { } last && last.Equals(next))
            return;
        _lastState = next;

        bool loud = kind is AgentStatusKind.Working or AgentStatusKind.Blocked or AgentStatusKind.Done;
        bool spinner = kind == AgentStatusKind.Working && StatusVisuals.AnimationsEnabled;
        _spinner.SetState(spinner, profile.DotColor);
        _spinner.Visibility = spinner ? Visibility.Visible : Visibility.Collapsed;

        bool dot = loud && !spinner;
        _dot.Visibility = dot ? Visibility.Visible : Visibility.Collapsed;
        if (dot)
            _dot.Fill = AgentVisuals.GetBrush(profile.DotColor);

        var loudVisibility = loud ? Visibility.Visible : Visibility.Collapsed;
        _status.Visibility = loudVisibility;
        _statusSeparator.Visibility = loudVisibility;
        if (loud)
        {
            if (_status.Text != profile.Label)
                _status.Text = profile.Label;
            _status.Foreground = AgentVisuals.GetBrush(profile.BadgeTextColor);
            _status.FontWeight = kind == AgentStatusKind.Done ? FontWeights.Medium : FontWeights.SemiBold;
        }

        if (_agent.Text != agentLabel)
            _agent.Text = agentLabel;
        _agent.Foreground = AgentVisuals.GetBrush(loud
            ? agentAccent
            : AgentVisuals.WithAlpha(agentAccent, isDark ? (byte)0xC4 : (byte)0xD4));

        bool hasPath = !string.IsNullOrWhiteSpace(path);
        var pathVisibility = hasPath ? Visibility.Visible : Visibility.Collapsed;
        _pathSeparator.Visibility = pathVisibility;
        _path.Visibility = pathVisibility;
        if (_path.Text != (path ?? ""))
            _path.Text = path ?? "";

        _statusSeparator.Foreground = separatorBrush;
        _pathSeparator.Foreground = separatorBrush;
        _path.Foreground = mutedBrush;
    }

    private static TextBlock Piece(Windows.UI.Text.FontWeight weight, string text = "") => new()
    {
        Text = text,
        FontSize = 11,
        FontWeight = weight,
        Margin = new Thickness(0, 0, 4, 0),
        TextTrimming = TextTrimming.CharacterEllipsis,
        TextWrapping = TextWrapping.NoWrap,
        VerticalAlignment = VerticalAlignment.Center,
    };
}

/// <summary>
/// Compact live status dot for workspace rollup headers with optional subtle breathing pulse.
/// </summary>
public sealed class LiveStatusDot
{
    private Storyboard? _pulseStoryboard;
    private bool _shouldPulse;
    private bool _isPulsing;
    private bool _isLoaded;
    private (AgentStatusKind Status, bool IsDark)? _lastState;

    public Ellipse Root { get; }

    public LiveStatusDot(double size = 8)
    {
        Root = new Ellipse
        {
            Width = size,
            Height = size,
            VerticalAlignment = VerticalAlignment.Center,
            Visibility = Visibility.Collapsed,
        };
        Root.Loaded += (_, _) =>
        {
            _isLoaded = true;
            UpdatePulse();
        };
        Root.Unloaded += (_, _) =>
        {
            _isLoaded = false;
            StopPulse();
        };
    }

    public void Update(AgentStatusKind status, bool isDark)
    {
        var next = (status, isDark);
        if (_lastState == next)
            return;
        _lastState = next;

        if (status == AgentStatusKind.Unknown)
        {
            Root.Visibility = Visibility.Collapsed;
            _shouldPulse = false;
            StopPulse();
            return;
        }

        var profile = StatusVisuals.GetProfile(status, isDark);
        Root.Fill = AgentVisuals.GetBrush(profile.DotColor);
        Root.Visibility = Visibility.Visible;
        ToolTipService.SetToolTip(Root, $"Workspace status: {profile.Label}");
        _shouldPulse = status is AgentStatusKind.Working or AgentStatusKind.Blocked;
        UpdatePulse();
    }

    private void UpdatePulse()
    {
        if (_shouldPulse && _isLoaded && StatusVisuals.AnimationsEnabled)
            StartPulse();
        else
            StopPulse();
    }

    private void StartPulse()
    {
        if (_isPulsing)
            return;
        if (_pulseStoryboard is null)
        {
            var animation = new DoubleAnimation
            {
                From = 1.0,
                To = 0.42,
                Duration = new Duration(TimeSpan.FromMilliseconds(1400)),
                AutoReverse = true,
                RepeatBehavior = RepeatBehavior.Forever,
                EasingFunction = new SineEase { EasingMode = EasingMode.EaseInOut },
            };
            Storyboard.SetTarget(animation, Root);
            Storyboard.SetTargetProperty(animation, "Opacity");
            _pulseStoryboard = new Storyboard();
            _pulseStoryboard.Children.Add(animation);
        }

        _isPulsing = true;
        _pulseStoryboard.Begin();
    }

    private void StopPulse()
    {
        if (!_isPulsing)
            return;
        _isPulsing = false;
        _pulseStoryboard?.Stop();
        Root.Opacity = 1.0;
    }
}
