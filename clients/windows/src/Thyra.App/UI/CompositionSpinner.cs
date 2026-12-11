using System.Numerics;
using Microsoft.UI.Composition;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Hosting;
using Microsoft.UI.Xaml.Media;
using Windows.UI;

namespace Thyra.App.UI;

/// <summary>
/// Indeterminate progress ring rendered entirely by the compositor. The rotation runs on the
/// composition thread, so an active spinner costs no UI-thread work per frame. The animation is
/// stopped whenever the element is unloaded, inactive, or hidden by itself or any ancestor.
/// </summary>
public sealed partial class CompositionSpinner : Grid
{
    private const string RotationProperty = "RotationAngleInDegrees";
    private const float ArcTrimEnd = 0.74f;
    private const float TrackOpacity = 0.16f;
    private static readonly TimeSpan RotationDuration = TimeSpan.FromMilliseconds(950);

    private readonly Compositor _compositor;
    private readonly ShapeVisual _visual;
    private readonly CompositionEllipseGeometry _trackGeometry;
    private readonly CompositionEllipseGeometry _arcGeometry;
    private readonly CompositionSpriteShape _trackShape;
    private readonly CompositionSpriteShape _arcShape;
    private readonly CompositionColorBrush _trackBrush;
    private readonly CompositionColorBrush _arcBrush;
    private readonly DependencyPropertyChangedCallback _visibilityCallback;
    private readonly List<(UIElement Element, long Token)> _visibilityRegistrations = new();
    private ScalarKeyFrameAnimation? _rotation;

    private bool _isActive;
    private bool _isAnimating;
    private bool _showTrack = true;
    private Color _strokeColor = Microsoft.UI.ColorHelper.FromArgb(0xFF, 0x8A, 0x8A, 0x8A);
    private double _ringSize = 16.0;
    private float _strokeThickness = 1.75f;

    public CompositionSpinner()
    {
        IsHitTestVisible = false;
        AutomationProperties.SetAccessibilityView(this, AccessibilityView.Raw);
        Width = _ringSize;
        Height = _ringSize;

        _compositor = ElementCompositionPreview.GetElementVisual(this).Compositor;

        _trackBrush = _compositor.CreateColorBrush(TrackColor(_strokeColor, _showTrack));
        _arcBrush = _compositor.CreateColorBrush(_strokeColor);

        _trackGeometry = _compositor.CreateEllipseGeometry();
        _trackShape = _compositor.CreateSpriteShape(_trackGeometry);
        _trackShape.StrokeBrush = _trackBrush;

        _arcGeometry = _compositor.CreateEllipseGeometry();
        _arcGeometry.TrimEnd = ArcTrimEnd;
        _arcShape = _compositor.CreateSpriteShape(_arcGeometry);
        _arcShape.StrokeBrush = _arcBrush;
        _arcShape.StrokeStartCap = CompositionStrokeCap.Round;
        _arcShape.StrokeEndCap = CompositionStrokeCap.Round;

        _visual = _compositor.CreateShapeVisual();
        _visual.Shapes.Add(_trackShape);
        _visual.Shapes.Add(_arcShape);
        _visual.IsVisible = false;

        ApplyGeometry();
        ElementCompositionPreview.SetElementChildVisual(this, _visual);

        _visibilityCallback = OnVisibilityChanged;
        Loaded += OnLoaded;
        Unloaded += OnUnloaded;
        SizeChanged += OnSizeChanged;
    }

    /// <summary>When false the ring is hidden and the rotation is stopped.</summary>
    public bool IsActive
    {
        get => _isActive;
        set
        {
            if (_isActive == value)
            {
                return;
            }

            _isActive = value;
            UpdateAnimationState();
        }
    }

    public Color StrokeColor
    {
        get => _strokeColor;
        set
        {
            if (SameColor(_strokeColor, value))
            {
                return;
            }

            _strokeColor = value;
            _arcBrush.Color = value;
            _trackBrush.Color = TrackColor(value, _showTrack);
        }
    }

    /// <summary>Diameter of the ring in DIPs. Also sets the element's Width and Height.</summary>
    public double RingSize
    {
        get => _ringSize;
        set
        {
            if (!double.IsFinite(value) || value <= 0)
            {
                throw new ArgumentOutOfRangeException(nameof(value), value, "Ring size must be a positive finite number.");
            }

            if (_ringSize == value)
            {
                return;
            }

            _ringSize = value;
            Width = value;
            Height = value;
            ApplyGeometry();
        }
    }

    public float StrokeThickness
    {
        get => _strokeThickness;
        set
        {
            if (!float.IsFinite(value) || value < 0f)
            {
                throw new ArgumentOutOfRangeException(nameof(value), value, "Stroke thickness must be a non-negative finite number.");
            }

            if (_strokeThickness == value)
            {
                return;
            }

            _strokeThickness = value;
            ApplyGeometry();
        }
    }

    /// <summary>Draws a faint full circle behind the arc at 16% of the stroke color's alpha.</summary>
    public bool ShowTrack
    {
        get => _showTrack;
        set
        {
            if (_showTrack == value)
            {
                return;
            }

            _showTrack = value;
            _trackBrush.Color = TrackColor(_strokeColor, value);
        }
    }

    public bool IsAnimating => _isAnimating;

    public void SetState(bool active, Color color)
    {
        StrokeColor = color;
        IsActive = active;
    }

    private void OnLoaded(object sender, RoutedEventArgs e)
    {
        RegisterVisibilityWatchers();
        UpdateOffset();
        UpdateAnimationState();
    }

    private void OnUnloaded(object sender, RoutedEventArgs e)
    {
        UnregisterVisibilityWatchers();

        // Reparenting can raise the new Loaded before the stale Unloaded.
        if (IsLoaded)
        {
            RegisterVisibilityWatchers();
        }

        UpdateAnimationState();
    }

    private void OnSizeChanged(object sender, SizeChangedEventArgs e) => UpdateOffset();

    private void OnVisibilityChanged(DependencyObject sender, DependencyProperty property) => UpdateAnimationState();

    private void RegisterVisibilityWatchers()
    {
        UnregisterVisibilityWatchers();

        DependencyObject? current = this;
        while (current is not null)
        {
            if (current is UIElement element)
            {
                long token = element.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, _visibilityCallback);
                _visibilityRegistrations.Add((element, token));
            }

            current = VisualTreeHelper.GetParent(current);
        }
    }

    private void UnregisterVisibilityWatchers()
    {
        foreach (var (element, token) in _visibilityRegistrations)
        {
            element.UnregisterPropertyChangedCallback(UIElement.VisibilityProperty, token);
        }

        _visibilityRegistrations.Clear();
    }

    private bool IsEffectivelyVisible()
    {
        DependencyObject? current = this;
        while (current is not null)
        {
            if (current is UIElement element && element.Visibility != Visibility.Visible)
            {
                return false;
            }

            current = VisualTreeHelper.GetParent(current);
        }

        return true;
    }

    private void UpdateAnimationState()
    {
        _visual.IsVisible = _isActive;

        bool shouldAnimate = _isActive && IsLoaded && IsEffectivelyVisible();
        if (shouldAnimate == _isAnimating)
        {
            return;
        }

        if (shouldAnimate)
        {
            _rotation ??= CreateRotationAnimation();
            _visual.StartAnimation(RotationProperty, _rotation);
        }
        else
        {
            _visual.StopAnimation(RotationProperty);
            _visual.RotationAngleInDegrees = 0f;
        }

        _isAnimating = shouldAnimate;
    }

    private ScalarKeyFrameAnimation CreateRotationAnimation()
    {
        var linear = _compositor.CreateLinearEasingFunction();
        var animation = _compositor.CreateScalarKeyFrameAnimation();
        animation.InsertKeyFrame(0f, 0f, linear);
        animation.InsertKeyFrame(1f, 360f, linear);
        animation.Duration = RotationDuration;
        animation.IterationBehavior = AnimationIterationBehavior.Forever;
        return animation;
    }

    private void ApplyGeometry()
    {
        float size = (float)_ringSize;
        float half = size / 2f;
        float radius = MathF.Max(0f, half - _strokeThickness);
        var center = new Vector2(half, half);
        var radii = new Vector2(radius, radius);

        _trackGeometry.Center = center;
        _trackGeometry.Radius = radii;
        _arcGeometry.Center = center;
        _arcGeometry.Radius = radii;

        _trackShape.StrokeThickness = _strokeThickness;
        _arcShape.StrokeThickness = _strokeThickness;

        _visual.Size = new Vector2(size, size);
        _visual.CenterPoint = new Vector3(half, half, 0f);
        UpdateOffset();
    }

    private void UpdateOffset()
    {
        float size = (float)_ringSize;
        float x = MathF.Max(0f, ((float)ActualWidth - size) / 2f);
        float y = MathF.Max(0f, ((float)ActualHeight - size) / 2f);
        _visual.Offset = new Vector3(x, y, 0f);
    }

    private static Color TrackColor(Color color, bool visible)
    {
        byte alpha = visible ? (byte)MathF.Round(color.A * TrackOpacity) : (byte)0;
        return Microsoft.UI.ColorHelper.FromArgb(alpha, color.R, color.G, color.B);
    }

    private static bool SameColor(Color a, Color b) =>
        a.A == b.A && a.R == b.R && a.G == b.G && a.B == b.B;
}
