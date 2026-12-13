using Wire = Thyra.Core.Protocol.Generated;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using Microsoft.Web.WebView2.Core;
using Thyra.Core.Protocol;
using Thyra.Core.Services;
using Windows.Storage.Streams;
using Windows.UI;

namespace Thyra.App.UI;

/// <summary>
/// Right-side Files inspector for one workspace: a directory list and a file preview. Text reads
/// through the loaders <see cref="SetLoader"/> supplies; HTML, Markdown, images and PDFs render in a
/// WebView2 created on first use against the server context from <see cref="SetServerContext"/>.
/// </summary>
public sealed partial class WorkspaceInspectorPanel : Grid
{
    private const double DefaultWidth = 340;
    private const int MaxPreviewChars = ThyraWsClient.MaxFilePreviewBytes;
    // TextBlock layout grows with every line; longer files open in an editor.
    private const int MaxPreviewLines = 4000;
    private const double CodeLineHeight = 18;
    private const double CodePaddingTop = 8;

    private static readonly HashSet<string> ImageExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        "svg", "apng", "png", "jpg", "jpeg", "jpe", "jfif", "gif", "webp", "bmp", "ico", "avif",
    };

    private static readonly FontFamily CodeFont = new("Cascadia Mono, Cascadia Code, Consolas");

    private enum PreviewKind { Text, Html, Markdown, Image, Pdf }

    private enum WebDocument { None, Remote, Markdown, Image, HtmlText }

    private readonly SolidColorBrush _surface = new();
    private readonly SolidColorBrush _stroke = new();
    private readonly SolidColorBrush _primaryText = new();
    private readonly SolidColorBrush _secondaryText = new();
    private readonly SolidColorBrush _mutedText = new();
    private readonly SolidColorBrush _folder = new();
    private readonly SolidColorBrush _tagBackground = new();
    private readonly SolidColorBrush _tagText = new();
    private readonly SolidColorBrush _codeSurface = new();
    private readonly SolidColorBrush _error = new();
    private readonly SolidColorBrush _accent = new();
    private readonly SolidColorBrush _lineHighlightFill = new();
    private readonly SolidColorBrush _segmentTrack = new();
    private readonly SolidColorBrush _segmentSelected = new();
    private readonly SolidColorBrush _transparent = new(Microsoft.UI.Colors.Transparent);

    private readonly TextBlock _title;
    private readonly Border _branchTag;
    private readonly TextBlock _branchText;
    private readonly TextBlock _subtitle;
    private readonly Button _upButton;
    private readonly StackPanel _breadcrumb;
    private readonly ScrollViewer _breadcrumbScroller;
    private readonly ToggleButton _showHidden;
    private readonly StackPanel _rows;
    private readonly ScrollViewer _listScroller;
    private readonly Grid _preview;
    private readonly TextBlock _previewName;
    private readonly TextBlock _previewMeta;
    private readonly Border _modeToggle;
    private readonly Button _previewModeButton;
    private readonly Button _sourceModeButton;
    private readonly Button _openInBrowser;
    private readonly Border _lineHighlight;
    private readonly TextBlock _lineNumbers;
    private readonly TextBlock _code;
    private readonly ScrollViewer _codeScroller;
    private readonly ScrollViewer _imageScroller;
    private readonly Image _imagePreview;
    private readonly Border _webHost;
    private readonly StackPanel _notice;
    private readonly FontIcon _noticeIcon;
    private readonly TextBlock _noticeTitle;
    private readonly TextBlock _noticeDetail;
    private readonly TextBlock _status;

    private Func<string, string?, bool, CancellationToken, Task<Wire.FileExplorerList?>>? _listFiles;
    private Func<string, string, CancellationToken, Task<string?>>? _readFileText;
    private Func<string, string, CancellationToken, Task<(byte[] Bytes, string? ContentType)>>? _downloadFile;
    private CancellationTokenSource? _listLoad;
    private CancellationTokenSource? _previewLoad;
    private string? _workspaceId;
    private string? _workspaceLabel;
    private string? _checkoutPath;
    private string? _gitStatus;
    private string _path = "";
    private Wire.FileExplorerList? _listing;
    private Wire.FileExplorerEntry? _previewEntry;

    private string? _serverUrl;
    private string? _authCookie;
    private string? _connectionId;
    private int _generation;
    private Uri? _serverOrigin;

    private PreviewKind _previewKind;
    private bool _sourceMode;
    private int? _highlightLine;
    private long? _previewVersion;
    private string? _previewText;
    private bool _previewTextLoaded;
    private bool _richPreviewActive;

    private WebView2? _webView;
    private Task<WebView2?>? _webViewInit;
    // Bumped on teardown so an in-flight initialization discards its control.
    private int _webViewEpoch;
    private string? _webViewError;
    private string? _seededCookies;
    private WebDocument _webDocument;

    public WorkspaceInspectorPanel()
    {
        Width = DefaultWidth;
        Background = _surface;
        BorderBrush = _stroke;
        BorderThickness = new Thickness(1, 0, 0, 0);
        RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        AutomationProperties.SetName(this, "Workspace files");

        // Header: workspace, branch, refresh, close.
        _title = Text(14, _primaryText, FontWeights.SemiBold);
        _branchText = Text(11, _tagText);
        _branchText.FontFamily = CodeFont;
        _branchTag = new Border
        {
            Background = _tagBackground,
            CornerRadius = new CornerRadius(4),
            Padding = new Thickness(6, 1, 6, 2),
            Margin = new Thickness(8, 0, 0, 0),
            VerticalAlignment = VerticalAlignment.Center,
            Child = _branchText,
            Visibility = Visibility.Collapsed,
        };
        _subtitle = Text(11, _mutedText);
        _subtitle.Margin = new Thickness(0, 2, 0, 0);
        var titleLine = new Grid { ColumnDefinitions = { Star(), Auto() } };
        titleLine.Children.Add(_title);
        Grid.SetColumn(_branchTag, 1);
        titleLine.Children.Add(_branchTag);
        var titles = new StackPanel { VerticalAlignment = VerticalAlignment.Center, Children = { titleLine, _subtitle } };
        var refresh = IconButton("\uE72C", "Refresh", (_, _) => Refresh());
        var close = IconButton("\uE711", "Close files", (_, _) => CloseRequested?.Invoke());
        var header = new Grid
        {
            Padding = new Thickness(14, 10, 6, 8),
            ColumnSpacing = 2,
            ColumnDefinitions = { Star(), Auto(), Auto() },
        };
        header.Children.Add(titles);
        Grid.SetColumn(refresh, 1);
        header.Children.Add(refresh);
        Grid.SetColumn(close, 2);
        header.Children.Add(close);
        Children.Add(header);

        // Path bar: up, breadcrumb, show hidden, copy path.
        _upButton = IconButton("\uE74A", "Up one folder", (_, _) => NavigateUp());
        _breadcrumb = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
        var breadcrumbScroller = _breadcrumbScroller = new ScrollViewer
        {
            Content = _breadcrumb,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Hidden,
            HorizontalScrollMode = ScrollMode.Enabled,
            VerticalScrollBarVisibility = ScrollBarVisibility.Disabled,
            VerticalScrollMode = ScrollMode.Disabled,
            VerticalAlignment = VerticalAlignment.Center,
        };
        // Keep the current folder in view when the trail is wider than the bar.
        _breadcrumb.SizeChanged += (_, _) =>
            breadcrumbScroller.ChangeView(breadcrumbScroller.ScrollableWidth, null, null, disableAnimation: true);
        _showHidden = new ToggleButton
        {
            Content = new FontIcon { Glyph = "\uE7B3", FontSize = 14 },
            Width = 32,
            Height = 32,
            Padding = new Thickness(0),
            Background = _transparent,
            BorderThickness = new Thickness(0),
            CornerRadius = new CornerRadius(4),
        };
        ToolTipService.SetToolTip(_showHidden, "Show hidden");
        AutomationProperties.SetName(_showHidden, "Show hidden");
        _showHidden.Click += (_, _) => Refresh();
        var copyPath = IconButton("\uE8C8", "Copy path", (_, _) => CopyCurrentPath());
        var pathBar = new Grid
        {
            Padding = new Thickness(6, 0, 6, 6),
            ColumnSpacing = 2,
            ColumnDefinitions = { Auto(), Star(), Auto(), Auto() },
        };
        pathBar.Children.Add(_upButton);
        Grid.SetColumn(_breadcrumbScroller, 1);
        pathBar.Children.Add(_breadcrumbScroller);
        Grid.SetColumn(_showHidden, 2);
        pathBar.Children.Add(_showHidden);
        Grid.SetColumn(copyPath, 3);
        pathBar.Children.Add(copyPath);
        Grid.SetRow(pathBar, 1);
        Children.Add(pathBar);

        // Directory list.
        _rows = new StackPanel { Padding = new Thickness(6, 0, 6, 6), Spacing = 1 };
        _listScroller = new ScrollViewer
        {
            Content = _rows,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
        };
        Grid.SetRow(_listScroller, 2);
        Children.Add(_listScroller);

        // File preview: back, name, Preview/Source, open in browser, copy path, paste path.
        _previewName = Text(13, _primaryText, FontWeights.SemiBold);
        _previewMeta = Text(11, _mutedText);
        var back = IconButton("\uE72B", "Back to files", (_, _) => ClosePreview());
        _previewModeButton = SegmentButton("Preview", (_, _) => SetSourceMode(false));
        _sourceModeButton = SegmentButton("Source", (_, _) => SetSourceMode(true));
        _modeToggle = new Border
        {
            Background = _segmentTrack,
            CornerRadius = new CornerRadius(6),
            Padding = new Thickness(2),
            Margin = new Thickness(4, 0, 2, 0),
            VerticalAlignment = VerticalAlignment.Center,
            Child = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                Spacing = 2,
                Children = { _previewModeButton, _sourceModeButton },
            },
            Visibility = Visibility.Collapsed,
        };
        _openInBrowser = IconButton("\uE8A7", "Open in browser", (_, _) => OpenInBrowser());
        _openInBrowser.Visibility = Visibility.Collapsed;
        var copyFilePath = IconButton("\uE8C8", "Copy path", (_, _) =>
        {
            if (_previewEntry is { } entry)
                CopyTextRequested?.Invoke(HostPath(entry.Path));
        });
        var pastePath = IconButton("\uE756", "Paste path to terminal", (_, _) =>
        {
            if (_previewEntry is { } entry)
                PastePathRequested?.Invoke(HostPath(entry.Path));
        });
        var previewHeader = new Grid
        {
            Padding = new Thickness(6, 2, 6, 6),
            ColumnSpacing = 2,
            ColumnDefinitions = { Auto(), Star(), Auto(), Auto(), Auto(), Auto() },
        };
        previewHeader.Children.Add(back);
        var previewTitles = new StackPanel
        {
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(4, 0, 0, 0),
            Children = { _previewName, _previewMeta },
        };
        Grid.SetColumn(previewTitles, 1);
        previewHeader.Children.Add(previewTitles);
        Grid.SetColumn(_modeToggle, 2);
        previewHeader.Children.Add(_modeToggle);
        Grid.SetColumn(_openInBrowser, 3);
        previewHeader.Children.Add(_openInBrowser);
        Grid.SetColumn(copyFilePath, 4);
        previewHeader.Children.Add(copyFilePath);
        Grid.SetColumn(pastePath, 5);
        previewHeader.Children.Add(pastePath);

        _lineNumbers = CodeText(_mutedText);
        _lineNumbers.TextAlignment = TextAlignment.Right;
        _lineNumbers.Margin = new Thickness(0, 0, 12, 0);
        _lineNumbers.IsTextSelectionEnabled = false;
        _code = CodeText(_primaryText);
        var codeGrid = new Grid { Padding = new Thickness(10, CodePaddingTop, 12, 12), ColumnDefinitions = { Auto(), Star() } };
        codeGrid.Children.Add(_lineNumbers);
        Grid.SetColumn(_code, 1);
        codeGrid.Children.Add(_code);
        _lineHighlight = new Border
        {
            Height = CodeLineHeight,
            VerticalAlignment = VerticalAlignment.Top,
            Background = _lineHighlightFill,
            BorderBrush = _accent,
            BorderThickness = new Thickness(2, 0, 0, 0),
            IsHitTestVisible = false,
            Visibility = Visibility.Collapsed,
        };
        _codeScroller = new ScrollViewer
        {
            Content = new Grid { Children = { _lineHighlight, codeGrid } },
            HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
            HorizontalScrollMode = ScrollMode.Auto,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
        };

        _noticeIcon = new FontIcon { FontSize = 28, Foreground = _mutedText, Margin = new Thickness(0, 0, 0, 10) };
        _noticeTitle = Text(13, _secondaryText, FontWeights.SemiBold);
        _noticeTitle.HorizontalAlignment = HorizontalAlignment.Center;
        _noticeDetail = Text(12, _mutedText);
        _noticeDetail.HorizontalAlignment = HorizontalAlignment.Center;
        _noticeDetail.TextAlignment = TextAlignment.Center;
        _noticeDetail.TextWrapping = TextWrapping.Wrap;
        _notice = new StackPanel
        {
            VerticalAlignment = VerticalAlignment.Center,
            HorizontalAlignment = HorizontalAlignment.Center,
            Padding = new Thickness(24),
            Children = { _noticeIcon, _noticeTitle, _noticeDetail },
            Visibility = Visibility.Collapsed,
        };
        _imagePreview = new Image
        {
            Stretch = Stretch.Uniform,
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Center,
        };
        _imageScroller = new ScrollViewer
        {
            Content = new Border
            {
                Padding = new Thickness(12),
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center,
                Child = _imagePreview,
            },
            ZoomMode = ZoomMode.Enabled,
            MinZoomFactor = 0.25f,
            MaxZoomFactor = 6f,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
            HorizontalScrollMode = ScrollMode.Auto,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            VerticalScrollMode = ScrollMode.Auto,
            Visibility = Visibility.Collapsed,
        };
        _imageScroller.SizeChanged += (_, _) => UpdateImageFitBounds();
        _webHost = new Border { Visibility = Visibility.Collapsed };

        var previewBody = new Border
        {
            Background = _codeSurface,
            BorderBrush = _stroke,
            BorderThickness = new Thickness(0, 1, 0, 0),
            Child = new Grid { Children = { _codeScroller, _imageScroller, _notice, _webHost } },
        };
        _preview = new Grid
        {
            Visibility = Visibility.Collapsed,
            RowDefinitions = { new RowDefinition { Height = GridLength.Auto }, new RowDefinition() },
        };
        _preview.Children.Add(previewHeader);
        Grid.SetRow(previewBody, 1);
        _preview.Children.Add(previewBody);
        Grid.SetRow(_preview, 2);
        Children.Add(_preview);

        _status = Text(11, _mutedText);
        _status.Margin = new Thickness(14, 4, 14, 8);
        _status.TextWrapping = TextWrapping.Wrap;
        Grid.SetRow(_status, 3);
        Children.Add(_status);

        ApplyTheme();
        ActualThemeChanged += (_, _) => ApplyTheme();
        RenderHeader();
        RenderBreadcrumb();
        ShowEmpty("No workspace selected");
    }

    public event Action? CloseRequested;
    /// <summary>The host path of the previewed file, for the focused terminal.</summary>
    public event Action<string>? PastePathRequested;
    public event Action<string>? CopyTextRequested;
    /// <summary>An http(s) URL for the user's browser: "Open in browser" or a link clicked in a preview.</summary>
    public event Action<string>? OpenUrlRequested;
    /// <summary>True while an HTML, Markdown, image or PDF preview is open; the host may widen the panel.</summary>
    public event Action<bool>? RichPreviewActiveChanged;

    /// <param name="listFiles">(workspaceId, path or null for the root, showHidden) → listing, or null when unavailable.</param>
    /// <param name="readFileText">(workspaceId, path) → text, or null for a binary file.</param>
    public void SetLoader(
        Func<string, string?, bool, CancellationToken, Task<Wire.FileExplorerList?>> listFiles,
        Func<string, string, CancellationToken, Task<string?>> readFileText)
    {
        _listFiles = listFiles ?? throw new ArgumentNullException(nameof(listFiles));
        _readFileText = readFileText ?? throw new ArgumentNullException(nameof(readFileText));
    }

    /// <summary>Supplies authenticated binary download for native image previews (avoids WebView2 cross-site checks).</summary>
    public void SetBinaryLoader(
        Func<string, string, CancellationToken, Task<(byte[] Bytes, string? ContentType)>> downloadFile)
    {
        _downloadFile = downloadFile ?? throw new ArgumentNullException(nameof(downloadFile));
    }

    /// <summary>
    /// The connection that serves raw and download file URLs. <paramref name="authCookie"/> is a
    /// <c>Cookie</c> header value (<c>name=value; name2=value2</c>) seeded into the preview's WebView2.
    /// </summary>
    public void SetServerContext(string? serverUrl, string? authCookie, string? connectionId, int generation)
    {
        serverUrl = string.IsNullOrWhiteSpace(serverUrl) ? null : serverUrl.Trim();
        authCookie = string.IsNullOrWhiteSpace(authCookie) ? null : authCookie.Trim();
        connectionId = string.IsNullOrWhiteSpace(connectionId) ? null : connectionId;
        if (serverUrl == _serverUrl && authCookie == _authCookie && connectionId == _connectionId
            && generation == _generation)
            return;
        _serverUrl = serverUrl;
        _authCookie = authCookie;
        _connectionId = connectionId;
        _generation = generation;
        _serverOrigin = ServerOrigin(serverUrl);
        _seededCookies = null;
        UpdatePreviewToolbar();
        // Server-backed previews hold URLs for the previous connection.
        if (_previewEntry is { } entry
            && (_previewKind is PreviewKind.Image or PreviewKind.Pdf || (_previewKind == PreviewKind.Html && !_sourceMode)))
            _ = LoadPreviewAsync(entry, refetch: false);
    }

    /// <summary>Shows a workspace; a different workspace opens at its root and loads.</summary>
    public void SetWorkspace(string? workspaceId, string? workspaceLabel, string? gitBranch, string? checkoutPath,
        string? gitStatus = null)
    {
        var changed = workspaceId != _workspaceId;
        _workspaceId = workspaceId;
        _workspaceLabel = workspaceLabel;
        _checkoutPath = checkoutPath;
        _branchText.Text = gitBranch ?? "";
        _branchTag.Visibility = string.IsNullOrEmpty(gitBranch) ? Visibility.Collapsed : Visibility.Visible;
        ToolTipService.SetToolTip(_branchTag, string.IsNullOrEmpty(gitStatus) ? gitBranch : $"{gitBranch} · {gitStatus}");
        _gitStatus = gitStatus;
        RenderHeader();
        if (!changed)
            return;

        _path = "";
        _listing = null;
        ClosePreview();
        RenderBreadcrumb();
        if (workspaceId is null)
        {
            CancelLoads();
            ShowEmpty("No workspace selected");
            return;
        }
        Refresh();
    }

    /// <summary>Reloads the current folder, and the previewed file if one is open.</summary>
    public void Refresh()
    {
        if (_webViewError is not null)
        {
            _webViewError = null;
            _webViewInit = null;
        }
        _ = LoadDirectoryAsync(_path);
        if (_previewEntry is { } entry)
        {
            _previewVersion = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            UpdateRichPreviewActive();
            _ = LoadPreviewAsync(entry);
        }
    }

    /// <summary>
    /// Previews <paramref name="path"/> (checkout-relative or a host path) without browsing to it first.
    /// HTML, Markdown, images and PDFs open rendered; a <paramref name="line"/> opens the source scrolled to
    /// that line and highlighted.
    /// </summary>
    public void OpenFile(string path, int? line = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(path);
        path = WorkspacePath(path.Trim());
        if (path.Length == 0)
            return;
        var name = FileName(path);
        var entry = _listing?.Entries.FirstOrDefault(candidate => !candidate.IsDirectory() && candidate.Path == path)
            ?? new Wire.FileExplorerEntry { Name = name, Path = path, Type = "file", Size = -1, MtimeMs = 0, Hidden = name.StartsWith('.'), Ignored = false };
        var parent = ParentPath(path);
        if (_workspaceId is not null && !ThyraWsClient.IsFilesystemPath(path) && parent != _path)
            _ = LoadDirectoryAsync(parent);
        OpenPreview(entry, line);
        if (_workspaceId is null)
            ShowNotice("\uE8A5", "No workspace selected", "Open a workspace to preview its files.");
    }

    /// <summary>Closes the preview's WebView2; a later rich preview creates a fresh one.</summary>
    public void DisposeWebView()
    {
        if (!DispatcherQueue.HasThreadAccess)
        {
            DispatcherQueue.TryEnqueue(DisposeWebView);
            return;
        }
        var showing = WebShowing();
        TearDownWebView();
        if (showing && _previewEntry is not null)
        {
            _previewLoad?.Cancel();
            ShowNotice("\uE8A5", "Preview closed", "Refresh to open it again.");
        }
    }

    private async Task LoadDirectoryAsync(string path)
    {
        if (_workspaceId is not { } workspaceId || _listFiles is not { } listFiles)
            return;
        _listLoad?.Cancel();
        var load = _listLoad = new CancellationTokenSource();
        SetStatus("Loading…");
        try
        {
            var listing = await listFiles(workspaceId, path.Length == 0 ? null : path, _showHidden.IsChecked == true,
                load.Token);
            if (load != _listLoad || workspaceId != _workspaceId)
                return;
            if (listing is null)
            {
                ShowEmpty("Files are unavailable while Thyra is disconnected.");
                return;
            }
            _listing = listing;
            _path = listing.Path;
            if (string.IsNullOrEmpty(_checkoutPath))
                _checkoutPath = listing.CheckoutPath;
            RenderHeader();
            RenderBreadcrumb();
            RenderRows(listing);
        }
        catch (OperationCanceledException) when (load.IsCancellationRequested)
        {
        }
        catch (Exception ex)
        {
            if (load == _listLoad)
                SetStatus(ex.Message, error: true);
        }
    }

    private void RenderRows(Wire.FileExplorerList listing)
    {
        _rows.Children.Clear();
        foreach (var entry in listing.Entries)
            _rows.Children.Add(Row(entry));
        _listScroller.ChangeView(null, 0, null, disableAnimation: true);
        var count = listing.Entries.Count;
        if (count == 0)
            SetStatus("This folder is empty");
        else if (listing.Truncated)
            SetStatus($"Showing the first {count.ToString("N0", CultureInfo.CurrentCulture)} items");
        else
            SetStatus(count == 1 ? "1 item" : $"{count.ToString("N0", CultureInfo.CurrentCulture)} items");
    }

    private Button Row(Wire.FileExplorerEntry entry)
    {
        var directory = entry.IsDirectory();
        var dimmed = entry.Ignored == true || entry.Hidden;
        var icon = new FontIcon
        {
            Glyph = directory ? "\uE8B7" : entry.Type == "symlink" ? "\uE71B" : FileGlyph(entry.Name),
            FontSize = 15,
            Foreground = directory ? _folder : _secondaryText,
            Opacity = dimmed ? 0.55 : 1,
            Margin = new Thickness(0, 0, 10, 0),
        };
        var name = Text(13, dimmed ? _mutedText : _primaryText);
        name.Text = entry.Name;
        var detail = Text(11, _mutedText);
        detail.Text = directory ? "" : FormatSize(entry.Size);
        detail.Margin = new Thickness(8, 0, 0, 0);
        var content = new Grid { ColumnDefinitions = { Auto(), Star(), Auto() } };
        content.Children.Add(icon);
        Grid.SetColumn(name, 1);
        content.Children.Add(name);
        Grid.SetColumn(detail, 2);
        content.Children.Add(detail);

        var row = new Button
        {
            Content = content,
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Padding = new Thickness(8, 5, 8, 5),
            Background = _transparent,
            BorderThickness = new Thickness(0),
            CornerRadius = new CornerRadius(4),
        };
        var modified = entry.MtimeMs > 0
            ? DateTimeOffset.FromUnixTimeMilliseconds((long)entry.MtimeMs).LocalDateTime.ToString("g", CultureInfo.CurrentCulture)
            : null;
        ToolTipService.SetToolTip(row, modified is null ? entry.Path : $"{entry.Path}\nModified {modified}");
        AutomationProperties.SetName(row, directory ? $"Folder {entry.Name}" : entry.Name);
        row.Click += (_, _) =>
        {
            if (directory)
                _ = LoadDirectoryAsync(entry.Path);
            else
                OpenPreview(entry);
        };
        return row;
    }

    private void OpenPreview(Wire.FileExplorerEntry entry, int? line = null)
    {
        _previewEntry = entry;
        _previewKind = KindOf(entry.Path);
        _highlightLine = line is > 0 ? line : null;
        _sourceMode = _highlightLine is not null && _previewKind is PreviewKind.Html or PreviewKind.Markdown;
        _previewVersion = entry.MtimeMs > 0 ? (long)entry.MtimeMs : null;
        _previewText = null;
        _previewTextLoaded = false;
        _previewName.Text = entry.Name;
        ToolTipService.SetToolTip(_previewName, entry.Path);
        _previewMeta.Text = SizeLabel(entry.Size);
        ToolTipService.SetToolTip(_previewMeta, null);
        _listScroller.Visibility = Visibility.Collapsed;
        _preview.Visibility = Visibility.Visible;
        _ = LoadPreviewAsync(entry);
    }

    private void ClosePreview()
    {
        _previewLoad?.Cancel();
        _previewLoad = null;
        _previewEntry = null;
        _previewKind = PreviewKind.Text;
        _sourceMode = false;
        _highlightLine = null;
        _previewText = null;
        _previewTextLoaded = false;
        _code.Text = "";
        _lineNumbers.Text = "";
        _lineHighlight.Visibility = Visibility.Collapsed;
        HideImage();
        HideWeb();
        _preview.Visibility = Visibility.Collapsed;
        _listScroller.Visibility = Visibility.Visible;
        UpdatePreviewToolbar();
        UpdateRichPreviewActive();
    }

    private async Task LoadPreviewAsync(Wire.FileExplorerEntry entry, bool refetch = true)
    {
        if (_workspaceId is not { } workspaceId || _readFileText is not { } readFileText)
            return;
        _previewLoad?.Cancel();
        var load = _previewLoad = new CancellationTokenSource();
        bool Stale() => load != _previewLoad || workspaceId != _workspaceId || !ReferenceEquals(entry, _previewEntry);
        if (refetch)
        {
            _previewText = null;
            _previewTextLoaded = false;
        }
        var kind = _previewKind;
        UpdatePreviewToolbar();
        UpdateRichPreviewActive();
        try
        {
            if (kind == PreviewKind.Image)
            {
                if (await TryLoadImagePreviewAsync(workspaceId, entry, load.Token, Stale))
                    return;
                var label = $"{(Extension(entry.Name) ?? "").ToUpperInvariant()} image".TrimStart();
                var url = DownloadFileUrl(entry.Path);
                var reason = _downloadFile is null && url is null
                    ? "Connect to a Thyra server to view it here."
                    : WebViewUnavailableDetail();
                ShowNotice("\uE8B9", label,
                    SizeLabel(entry.Size) is { Length: > 0 } size ? $"{size}. {reason}" : reason);
                return;
            }

            if (kind == PreviewKind.Pdf || (kind == PreviewKind.Html && !_sourceMode))
            {
                var url = kind == PreviewKind.Html ? RawFileUrl(entry.Path) : DownloadFileUrl(entry.Path);
                if (url is not null)
                {
                    if (_webView is null)
                        ShowNotice("\uE8A5", "Loading preview…", "");
                    var web = await EnsureWebViewAsync();
                    if (Stale())
                        return;
                    if (web?.CoreWebView2 is { } core)
                    {
                        SeedCookies(core);
                        _webDocument = WebDocument.Remote;
                        core.Navigate(url);
                        ShowWeb();
                        return;
                    }
                }
                if (kind == PreviewKind.Pdf)
                {
                    var reason = url is null
                        ? "Connect to a Thyra server to view it here."
                        : WebViewUnavailableDetail();
                    ShowNotice("\uE8A5", "PDF document",
                        SizeLabel(entry.Size) is { Length: > 0 } size ? $"{size}. {reason}" : reason);
                    return;
                }
            }

            if (!_previewTextLoaded)
            {
                ShowNotice("\uE8A5", "Loading preview…", "");
                var text = await readFileText(workspaceId, entry.Path, load.Token);
                if (Stale())
                    return;
                _previewText = text;
                _previewTextLoaded = true;
            }
            if (_previewText is not { } loaded)
            {
                ShowNotice("\uE7BA", "No text preview",
                    SizeLabel(entry.Size) is { Length: > 0 } size ? $"Binary file, {size}." : "Binary file.");
                return;
            }

            string? fallback = null;
            if (kind is PreviewKind.Html or PreviewKind.Markdown && !_sourceMode)
            {
                var web = await EnsureWebViewAsync();
                if (Stale())
                    return;
                if (web?.CoreWebView2 is { } core)
                {
                    SeedCookies(core);
                    var rendered = kind == PreviewKind.Markdown
                        ? NavigateDocument(core, WebDocument.Markdown, MarkdownDocument(loaded, entry))
                        : NavigateDocument(core, WebDocument.HtmlText, loaded);
                    if (rendered)
                    {
                        ShowWeb();
                        return;
                    }
                    fallback = "Too large to render";
                }
                else
                {
                    fallback = "Preview unavailable";
                }
                _sourceMode = true;
                UpdatePreviewToolbar();
            }
            ShowText(loaded, entry.Size > MaxPreviewChars, fallback);
        }
        catch (OperationCanceledException) when (load.IsCancellationRequested)
        {
        }
        catch (Exception ex)
        {
            if (load == _previewLoad)
                ShowNotice("\uE7BA", "Preview failed", ex.Message);
        }
    }

    private void ShowText(string text, bool truncatedByServer, string? notice = null)
    {
        HideImage();
        HideWeb();
        var truncated = truncatedByServer;
        if (text.Length > MaxPreviewChars)
        {
            text = text[..MaxPreviewChars];
            truncated = true;
        }
        text = text.Replace("\r\n", "\n").Replace('\r', '\n').TrimEnd('\n');
        var lines = text.Split('\n');
        if (lines.Length > MaxPreviewLines)
        {
            lines = lines[..MaxPreviewLines];
            truncated = true;
        }

        var numbers = new StringBuilder(lines.Length * 5);
        for (var line = 1; line <= lines.Length; line++)
        {
            if (line > 1)
                numbers.Append('\n');
            numbers.Append(line.ToString(CultureInfo.InvariantCulture));
        }
        _lineNumbers.Text = numbers.ToString();
        _code.Text = string.Join('\n', lines);
        var highlight = _highlightLine is { } requested ? Math.Min(requested, lines.Length) : (int?)null;
        var lineCount = lines.Length == 1 ? "1 line" : $"{lines.Length.ToString("N0", CultureInfo.CurrentCulture)} lines";
        _previewMeta.Text = JoinParts(
            notice,
            SizeLabel(_previewEntry?.Size ?? -1),
            truncated ? $"first {lineCount}" : lineCount,
            highlight is { } selected ? $"Line {selected.ToString(CultureInfo.InvariantCulture)}" : null);
        ToolTipService.SetToolTip(_previewMeta, notice is null ? null : _previewMeta.Text);
        _notice.Visibility = Visibility.Collapsed;
        _codeScroller.Visibility = Visibility.Visible;
        _codeScroller.ChangeView(0, 0, null, disableAnimation: true);
        if (highlight is { } target)
        {
            _lineHighlight.Margin = new Thickness(0, CodePaddingTop + (target - 1) * CodeLineHeight, 0, 0);
            _lineHighlight.Visibility = Visibility.Visible;
            ScrollToLine(target);
        }
        else
        {
            _lineHighlight.Visibility = Visibility.Collapsed;
        }
    }

    /// <summary>Scrolls once layout has measured the new text, keeping the line in the upper third.</summary>
    private void ScrollToLine(int line)
    {
        var load = _previewLoad;
        DispatcherQueue.TryEnqueue(DispatcherQueuePriority.Low, () =>
        {
            if (load != _previewLoad || _codeScroller.Visibility != Visibility.Visible)
                return;
            _codeScroller.UpdateLayout();
            var viewport = _codeScroller.ViewportHeight > 0 ? _codeScroller.ViewportHeight : _codeScroller.ActualHeight;
            var offset = Math.Max(0, CodePaddingTop + (line - 1) * CodeLineHeight - viewport / 3);
            _codeScroller.ChangeView(0, offset, null, disableAnimation: false);
        });
    }

    private void ShowNotice(string glyph, string title, string detail)
    {
        HideImage();
        HideWeb();
        _noticeIcon.Glyph = glyph;
        _noticeTitle.Text = title;
        _noticeDetail.Text = detail;
        _noticeDetail.Visibility = detail.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        _code.Text = "";
        _lineNumbers.Text = "";
        _lineHighlight.Visibility = Visibility.Collapsed;
        _codeScroller.Visibility = Visibility.Collapsed;
        _notice.Visibility = Visibility.Visible;
    }

    private void ShowEmpty(string message)
    {
        _rows.Children.Clear();
        SetStatus(message);
    }

    private void SetStatus(string message, bool error = false)
    {
        _status.Text = message;
        _status.Foreground = error ? _error : _mutedText;
    }

    private void NavigateUp()
    {
        if (_path.Length == 0)
            return;
        var slash = _path.TrimEnd('/').LastIndexOf('/');
        ClosePreview();
        _ = LoadDirectoryAsync(slash <= 0 ? "" : _path[..slash]);
    }

    private void CopyCurrentPath()
    {
        if (_previewEntry is { } entry)
            CopyTextRequested?.Invoke(HostPath(entry.Path));
        else if (_workspaceId is not null)
            CopyTextRequested?.Invoke(HostPath(_path));
    }

    private void CancelLoads()
    {
        _listLoad?.Cancel();
        _listLoad = null;
        _previewLoad?.Cancel();
        _previewLoad = null;
    }

    private void SetSourceMode(bool source)
    {
        if (_sourceMode == source || _previewEntry is not { } entry)
            return;
        _sourceMode = source;
        UpdatePreviewToolbar();
        _ = LoadPreviewAsync(entry, refetch: false);
    }

    private void OpenInBrowser()
    {
        if (_previewEntry is { } entry && BrowserUrl(entry.Path) is { } url)
            OpenUrlRequested?.Invoke(url);
    }

    private void UpdatePreviewToolbar()
    {
        var open = _previewEntry is not null;
        _modeToggle.Visibility = open && _previewKind is PreviewKind.Html or PreviewKind.Markdown
            ? Visibility.Visible
            : Visibility.Collapsed;
        _previewModeButton.IsEnabled = _webViewError is null;
        ToolTipService.SetToolTip(_previewModeButton, _webViewError is null ? null : WebViewUnavailableDetail());
        PaintSegment(_previewModeButton, !_sourceMode);
        PaintSegment(_sourceModeButton, _sourceMode);
        _openInBrowser.Visibility = _previewEntry is { } entry && BrowserUrl(entry.Path) is not null
            ? Visibility.Visible
            : Visibility.Collapsed;
    }

    private void PaintSegment(Button button, bool selected)
    {
        button.Background = selected ? _segmentSelected : _transparent;
        if (button.Content is TextBlock label)
            label.Foreground = selected ? _primaryText : _secondaryText;
    }

    private void UpdateRichPreviewActive()
    {
        var active = _previewEntry is not null &&
            (_previewKind == PreviewKind.Image && (_downloadFile is not null || _webViewError is null)
                || (_previewKind is PreviewKind.Html or PreviewKind.Markdown or PreviewKind.Pdf && _webViewError is null));
        if (active == _richPreviewActive)
            return;
        _richPreviewActive = active;
        RichPreviewActiveChanged?.Invoke(active);
    }

    private string? BrowserUrl(string path) => _previewKind switch
    {
        PreviewKind.Html => RawFileUrl(path),
        PreviewKind.Image or PreviewKind.Pdf => DownloadFileUrl(path),
        _ => null,
    };

    private string? RawFileUrl(string path)
    {
        if (_serverUrl is not { } serverUrl || _connectionId is not { } connectionId || _workspaceId is not { } workspaceId)
            return null;
        try
        {
            return AbsoluteUrl(WorkspaceUrlBuilder.BuildRawFileUrl(serverUrl, connectionId, _generation, workspaceId,
                path, version: _previewVersion));
        }
        catch (ArgumentException)
        {
            return null;
        }
    }

    private string? DownloadFileUrl(string path)
    {
        if (_serverUrl is not { } serverUrl || _connectionId is not { } connectionId || _workspaceId is not { } workspaceId)
            return null;
        try
        {
            return AbsoluteUrl(WorkspaceUrlBuilder.BuildDownloadFileUrl(serverUrl, connectionId, _generation,
                workspaceId, path, inline: true));
        }
        catch (ArgumentException)
        {
            return null;
        }
    }

    private string? AbsoluteUrl(string? url)
    {
        if (string.IsNullOrEmpty(url))
            return null;
        if (IsWebUrl(url))
            return url;
        return _serverOrigin is { } origin && Uri.TryCreate(origin, url, out var resolved) ? resolved.AbsoluteUri : null;
    }

    private static Uri? ServerOrigin(string? serverUrl)
    {
        if (serverUrl is null || !Uri.TryCreate(serverUrl, UriKind.Absolute, out var uri))
            return null;
        var scheme = uri.Scheme switch
        {
            "ws" or "http" => Uri.UriSchemeHttp,
            "wss" or "https" => Uri.UriSchemeHttps,
            _ => null,
        };
        return scheme is null ? null : new UriBuilder(uri) { Scheme = scheme, Path = "/", Query = "", Fragment = "" }.Uri;
    }

    private static PreviewKind KindOf(string path)
    {
        if (WorkspaceUrlBuilder.IsHtmlPath(path))
            return PreviewKind.Html;
        if (WorkspaceUrlBuilder.IsMarkdownPath(path))
            return PreviewKind.Markdown;
        if (WorkspaceUrlBuilder.IsImagePath(path))
            return PreviewKind.Image;
        if (WorkspaceUrlBuilder.IsPdfPath(path))
            return PreviewKind.Pdf;
        return PreviewKind.Text;
    }

    private Task<WebView2?> EnsureWebViewAsync()
    {
        if (_webView is not null)
            return Task.FromResult<WebView2?>(_webView);
        if (_webViewError is not null)
            return Task.FromResult<WebView2?>(null);
        return _webViewInit ??= CreateWebViewAsync();
    }

    private async Task<WebView2?> CreateWebViewAsync()
    {
        var epoch = _webViewEpoch;
        var web = new WebView2
        {
            DefaultBackgroundColor = WebBackground(),
            HorizontalAlignment = HorizontalAlignment.Stretch,
            VerticalAlignment = VerticalAlignment.Stretch,
        };
        // The control initializes once it is in the live tree, so keep it laid out but invisible.
        _webHost.Child = web;
        _webHost.Opacity = 0;
        _webHost.IsHitTestVisible = false;
        _webHost.Visibility = Visibility.Visible;
        try
        {
            var environment = await CoreWebView2Environment.CreateWithOptionsAsync(
                browserExecutableFolder: null,
                userDataFolder: SettingsStore.DefaultWebViewDataDir,
                options: null);
            if (epoch != _webViewEpoch)
            {
                Detach(web);
                return null;
            }
            await web.EnsureCoreWebView2Async(environment);
            if (epoch != _webViewEpoch)
            {
                Detach(web);
                return null;
            }
            var core = web.CoreWebView2;
            core.Settings.AreHostObjectsAllowed = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsGeneralAutofillEnabled = false;
            core.Settings.IsPasswordAutosaveEnabled = false;
            core.Settings.IsWebMessageEnabled = true;
            core.NavigationStarting += OnWebNavigationStarting;
            core.NewWindowRequested += OnWebNewWindowRequested;
            core.WebMessageReceived += OnWebMessageReceived;
            core.ProcessFailed += OnWebProcessFailed;
            await core.AddScriptToExecuteOnDocumentCreatedAsync(RawDocumentScript);
            if (epoch != _webViewEpoch)
            {
                Detach(web);
                return null;
            }
            _webView = web;
            ApplyWebTheme();
            if (!WebShowing())
                _webHost.Visibility = Visibility.Collapsed;
            return web;
        }
        catch (Exception ex)
        {
            if (epoch == _webViewEpoch)
            {
                _webViewError = ex.Message;
                _webHost.Child = null;
                _webHost.Visibility = Visibility.Collapsed;
                UpdatePreviewToolbar();
                UpdateRichPreviewActive();
            }
            Detach(web);
            return null;
        }
    }

    private void TearDownWebView()
    {
        _webViewEpoch++;
        _webViewInit = null;
        _seededCookies = null;
        _webDocument = WebDocument.None;
        var web = _webView ?? _webHost.Child as WebView2;
        _webView = null;
        _webHost.Child = null;
        _webHost.Visibility = Visibility.Collapsed;
        if (web is not null)
            Detach(web);
    }

    private void Detach(WebView2 web)
    {
        try
        {
            if (web.CoreWebView2 is { } core)
            {
                core.NavigationStarting -= OnWebNavigationStarting;
                core.NewWindowRequested -= OnWebNewWindowRequested;
                core.WebMessageReceived -= OnWebMessageReceived;
                core.ProcessFailed -= OnWebProcessFailed;
            }
            web.Close();
        }
        catch (Exception ex) when (ex is COMException or ObjectDisposedException or InvalidOperationException)
        {
            // A browser process that already exited can fail teardown; the control is gone either way.
        }
    }

    private bool WebShowing() => _webHost.Visibility == Visibility.Visible && _webHost.Opacity > 0;

    private async Task<bool> TryLoadImagePreviewAsync(
        string workspaceId, Wire.FileExplorerEntry entry, CancellationToken cancellationToken, Func<bool> stale)
    {
        var ext = Extension(entry.Name)?.ToLowerInvariant();
        byte[]? bytes = null;
        string? contentType = null;

        if (_downloadFile is { } download)
        {
            ShowNotice("\uE8B9", "Loading image…", "");
            (bytes, contentType) = await download(workspaceId, entry.Path, cancellationToken);
            if (stale())
                return true;

            if (bytes.Length == 0)
            {
                ShowNotice("\uE8B9", "Empty image", "This file is 0 bytes.");
                return true;
            }

            // Native WinUI BitmapImage handles PNG/JPEG/GIF/BMP/ICO/WebP immediately without WebView2.
            if (ext != "svg")
            {
                try
                {
                    var bitmap = new BitmapImage();
                    using (var stream = new InMemoryRandomAccessStream())
                    {
                        await stream.WriteAsync(bytes.AsBuffer());
                        stream.Seek(0);
                        await bitmap.SetSourceAsync(stream);
                    }
                    if (stale())
                        return true;
                    ShowImage(bitmap, bytes.Length);
                    return true;
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    // Fall through to WebView2 (e.g. AVIF or uncommon codec).
                    System.Diagnostics.Debug.WriteLine($"Native image decode fell back to WebView2: {ex.Message}");
                }
            }
        }

        // WebView2 path (SVG, AVIF, or when no binary loader is wired): prefer inline data URI when small
        // so WebView2 never hits cross-site origin checks; otherwise top-level navigate (Sec-Fetch-Site: none).
        var url = DownloadFileUrl(entry.Path);
        if (bytes is null && url is null)
            return false;

        if (_webView is null)
            ShowNotice("\uE8B9", "Loading image…", "");
        var web = await EnsureWebViewAsync();
        if (stale())
            return true;
        if (web?.CoreWebView2 is not { } core)
            return false;

        SeedCookies(core);
        if (bytes is not null && bytes.Length <= 1_400_000)
        {
            var mime = !string.IsNullOrWhiteSpace(contentType) ? contentType : GuessImageMime(ext);
            var dataUrl = $"data:{mime};base64,{Convert.ToBase64String(bytes)}";
            if (NavigateDocument(core, WebDocument.Image, ImageDocument(dataUrl, entry.Name)))
            {
                _previewMeta.Text = SizeLabel(bytes.Length);
                ShowWeb();
                return true;
            }
        }

        if (url is not null)
        {
            _webDocument = WebDocument.Remote;
            core.Navigate(url);
            ShowWeb();
            return true;
        }
        return false;
    }

    private static string GuessImageMime(string? ext) => ext switch
    {
        "svg" => "image/svg+xml",
        "png" or "apng" => "image/png",
        "jpg" or "jpeg" or "jpe" or "jfif" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        _ => "application/octet-stream",
    };

    private void ShowImage(BitmapImage bitmap, long byteLength)
    {
        HideWeb();
        _code.Text = "";
        _lineNumbers.Text = "";
        _lineHighlight.Visibility = Visibility.Collapsed;
        _codeScroller.Visibility = Visibility.Collapsed;
        _notice.Visibility = Visibility.Collapsed;
        _imagePreview.Source = bitmap;
        UpdateImageFitBounds();
        _imageScroller.ChangeView(0, 0, 1f, disableAnimation: true);
        _imageScroller.Visibility = Visibility.Visible;
        var dims = bitmap.PixelWidth > 0 && bitmap.PixelHeight > 0
            ? $"{bitmap.PixelWidth} \u00d7 {bitmap.PixelHeight}"
            : null;
        _previewMeta.Text = JoinParts(dims, SizeLabel(byteLength));
    }

    private void UpdateImageFitBounds()
    {
        if (_imageScroller.ActualWidth > 48)
            _imagePreview.MaxWidth = _imageScroller.ActualWidth - 24;
        if (_imageScroller.ActualHeight > 48)
            _imagePreview.MaxHeight = _imageScroller.ActualHeight - 24;
    }

    private void HideImage()
    {
        _imageScroller.Visibility = Visibility.Collapsed;
        _imagePreview.Source = null;
    }

    private void ShowWeb()
    {
        HideImage();
        _code.Text = "";
        _lineNumbers.Text = "";
        _lineHighlight.Visibility = Visibility.Collapsed;
        _codeScroller.Visibility = Visibility.Collapsed;
        _notice.Visibility = Visibility.Collapsed;
        _webHost.Opacity = 1;
        _webHost.IsHitTestVisible = true;
        _webHost.Visibility = Visibility.Visible;
    }

    private void HideWeb()
    {
        _webHost.Opacity = 0;
        _webHost.IsHitTestVisible = false;
        if (_webView is not { } web)
        {
            // An initializing control must stay in the layout or initialization never completes.
            if (_webViewInit is null || _webViewError is not null)
                _webHost.Visibility = Visibility.Collapsed;
            return;
        }
        _webHost.Visibility = Visibility.Collapsed;
        if (_webDocument == WebDocument.None)
            return;
        // Stop scripts and media in the hidden document.
        _webDocument = WebDocument.None;
        try
        {
            web.CoreWebView2?.Navigate("about:blank");
        }
        catch (COMException)
        {
        }
    }

    private bool NavigateDocument(CoreWebView2 core, WebDocument kind, string html)
    {
        try
        {
            _webDocument = kind;
            core.NavigateToString(html);
            return true;
        }
        catch (ArgumentException)
        {
            // NavigateToString rejects documents over 2 MB.
            _webDocument = WebDocument.None;
            return false;
        }
    }

    private void SeedCookies(CoreWebView2 core)
    {
        if (_serverOrigin is not { } origin || _authCookie is not { } header)
            return;
        var key = origin.AbsoluteUri + "\n" + header;
        if (key == _seededCookies)
            return;
        var secure = origin.Scheme == Uri.UriSchemeHttps;
        foreach (var part in header.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var separator = part.IndexOf('=');
            if (separator <= 0 || part.Any(char.IsControl))
                continue;
            var name = part[..separator].Trim();
            var value = part[(separator + 1)..].Trim();
            if (name.Length == 0)
                continue;
            try
            {
                var cookie = core.CookieManager.CreateCookie(name, value, origin.Host, "/");
                cookie.IsSecure = secure;
                cookie.IsHttpOnly = true;
                // Workspace HTML runs in a sandboxed (opaque) origin, so its asset requests are cross-site.
                cookie.SameSite = secure ? CoreWebView2CookieSameSiteKind.None : CoreWebView2CookieSameSiteKind.Lax;
                core.CookieManager.AddOrUpdateCookie(cookie);
            }
            catch (Exception ex) when (ex is ArgumentException or COMException)
            {
            }
        }
        _seededCookies = key;
    }

    private void OnWebNavigationStarting(CoreWebView2 sender, CoreWebView2NavigationStartingEventArgs args)
    {
        var target = args.Uri;
        if (target.StartsWith("about:", StringComparison.OrdinalIgnoreCase)
            || target.StartsWith("data:", StringComparison.OrdinalIgnoreCase))
            return;
        if (Uri.TryCreate(target, UriKind.Absolute, out var uri) && IsPreviewEndpoint(uri))
            return;
        args.Cancel = true;
        if (args.IsUserInitiated && !args.IsRedirected && IsWebUrl(target))
            OpenUrlRequested?.Invoke(target);
    }

    private void OnWebNewWindowRequested(CoreWebView2 sender, CoreWebView2NewWindowRequestedEventArgs args)
    {
        args.Handled = true;
        if (args.IsUserInitiated && IsWebUrl(args.Uri))
            OpenUrlRequested?.Invoke(args.Uri);
    }

    private void OnWebMessageReceived(CoreWebView2 sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (_webDocument != WebDocument.Markdown
            || args.Source.StartsWith("http", StringComparison.OrdinalIgnoreCase)
            || _previewEntry is not { } entry)
            return;
        string message;
        try
        {
            message = args.TryGetWebMessageAsString();
        }
        catch (ArgumentException)
        {
            return;
        }
        var separator = message.IndexOf('\n');
        if (separator <= 0)
            return;
        var value = message[(separator + 1)..];
        switch (message[..separator])
        {
            case "external" when IsWebUrl(value):
                OpenUrlRequested?.Invoke(value);
                break;
            case "open":
                OpenMarkdownLink(entry.Path, value);
                break;
        }
    }

    private void OnWebProcessFailed(CoreWebView2 sender, CoreWebView2ProcessFailedEventArgs args)
    {
        var kind = args.ProcessFailedKind;
        if (kind is not (CoreWebView2ProcessFailedKind.BrowserProcessExited
            or CoreWebView2ProcessFailedKind.RenderProcessExited))
            return;
        DispatcherQueue.TryEnqueue(() =>
        {
            var showing = WebShowing();
            if (kind == CoreWebView2ProcessFailedKind.BrowserProcessExited)
                TearDownWebView();
            else
                _webDocument = WebDocument.None;
            if (showing && _previewEntry is not null)
                ShowNotice("\uE7BA", "Preview stopped", "The preview process exited. Refresh to reload it.");
        });
    }

    private bool IsPreviewEndpoint(Uri uri)
    {
        if (_serverOrigin is not { } origin
            || Uri.Compare(uri, origin, UriComponents.SchemeAndServer, UriFormat.SafeUnescaped,
                StringComparison.OrdinalIgnoreCase) != 0)
            return false;
        var path = uri.AbsolutePath;
        return path.StartsWith("/api/connections/", StringComparison.Ordinal)
            && (path.Contains("/file/raw/", StringComparison.Ordinal)
                || path.EndsWith("/file/download", StringComparison.Ordinal));
    }

    private void OpenMarkdownLink(string documentPath, string href)
    {
        if (ResolveRelativePath(href, documentPath) is not { } path)
            return;
        var hash = href.IndexOf('#');
        int? line = hash >= 0 && LineFragment().Match(href[(hash + 1)..]) is { Success: true } match
            && int.TryParse(match.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var number)
                ? number
                : null;
        if (href.Split('?', '#')[0].EndsWith('/'))
        {
            ClosePreview();
            _ = LoadDirectoryAsync(path);
            return;
        }
        OpenFile(path, line);
    }

    private void ApplyWebTheme()
    {
        if (_webView is not { } web)
            return;
        web.DefaultBackgroundColor = WebBackground();
        try
        {
            if (web.CoreWebView2 is { } core)
                core.Profile.PreferredColorScheme = ActualTheme == ElementTheme.Dark
                    ? CoreWebView2PreferredColorScheme.Dark
                    : CoreWebView2PreferredColorScheme.Light;
        }
        catch (COMException)
        {
        }
    }

    private Color WebBackground() => ActualTheme == ElementTheme.Dark
        ? Color.FromArgb(0xFF, 0x1F, 0x1F, 0x1F)
        : Color.FromArgb(0xFF, 0xFF, 0xFF, 0xFF);

    private string WebViewUnavailableDetail() =>
        "Previews need the Microsoft Edge WebView2 Runtime" + (_webViewError is { Length: > 0 } error ? $" ({error})." : ".");

    private string MarkdownDocument(string markdown, Wire.FileExplorerEntry entry)
    {
        var body = MarkdownHtml.Render(markdown, source => MarkdownImageUrl(source, entry.Path));
        return string.Concat(MarkdownHead, "<title>", MarkdownHtml.Escape(entry.Name), "</title></head><body><article>",
            body, "</article>", MarkdownScript, "</body></html>");
    }

    private string? MarkdownImageUrl(string source, string documentPath)
    {
        var trimmed = source.Trim();
        if (IsWebUrl(trimmed) || trimmed.StartsWith("data:image/", StringComparison.OrdinalIgnoreCase))
            return trimmed;
        return ResolveRelativePath(trimmed, documentPath) is { } path ? DownloadFileUrl(path) : null;
    }

    private static string ImageDocument(string url, string name)
    {
        var fill = Extension(name)?.ToLowerInvariant() is "svg" or "ico";
        return string.Concat(ImageHead, "<img", fill ? " class=\"fill\"" : "", " src=\"", MarkdownHtml.Escape(url),
            "\" alt=\"", MarkdownHtml.Escape(name), "\" onerror=\"this.onerror=null;location.replace(this.src)\"></body></html>");
    }

    /// <summary>
    /// Resolves a document-relative reference the way the web inspector does: null for URLs, fragments,
    /// and references that escape the workspace root.
    /// </summary>
    private static string? ResolveRelativePath(string source, string documentPath)
    {
        var trimmed = source.Trim();
        if (trimmed.Length == 0 || trimmed.StartsWith("//", StringComparison.Ordinal) || trimmed[0] == '#'
            || UrlScheme().IsMatch(trimmed))
            return null;
        var resource = Uri.UnescapeDataString(trimmed.Split('?', '#')[0]).Replace('\\', '/');
        if (resource.Length == 0)
            return null;
        var document = documentPath.Replace('\\', '/');
        var prefix = RootPrefix().Match(document).Value;
        var parts = resource.StartsWith('/')
            ? new List<string>()
            : document[prefix.Length..].Split('/').SkipLast(1).ToList();
        foreach (var part in resource.Split('/'))
        {
            if (part.Length == 0 || part == ".")
                continue;
            if (part.Contains('\0'))
                return null;
            if (part == "..")
            {
                if (parts.Count == 0)
                    return null;
                parts.RemoveAt(parts.Count - 1);
                continue;
            }
            parts.Add(part);
        }
        return parts.Count > 0 ? prefix + string.Join('/', parts) : null;
    }

    private static bool IsWebUrl(string value) =>
        Uri.TryCreate(value, UriKind.Absolute, out var uri)
        && (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps);

    /// <summary>Host paths inside the checkout become checkout-relative, like listing paths.</summary>
    private string WorkspacePath(string path)
    {
        if (!ThyraWsClient.IsFilesystemPath(path))
            return string.Join('/', path.Replace('\\', '/').Split('/', StringSplitOptions.RemoveEmptyEntries)
                .Where(part => part != "."));
        var root = (_listing?.Root is { Length: > 0 } real ? real : _checkoutPath)?.TrimEnd('/', '\\');
        if (string.IsNullOrEmpty(root))
            return path;
        var comparison = root.Contains('\\') || (root.Length > 1 && root[1] == ':')
            ? StringComparison.OrdinalIgnoreCase
            : StringComparison.Ordinal;
        return path.Length > root.Length + 1 && path.StartsWith(root, comparison) && path[root.Length] is '/' or '\\'
            ? path[(root.Length + 1)..].Replace('\\', '/')
            : path;
    }

    private static string ParentPath(string path)
    {
        var trimmed = path.TrimEnd('/', '\\');
        var slash = trimmed.LastIndexOfAny(['/', '\\']);
        if (slash < 0)
            return "";
        if (slash == 0)
            return trimmed[..1];
        if (slash == 2 && trimmed[1] == ':')
            return trimmed[..3];
        return trimmed[..slash];
    }

    private static string FileName(string path)
    {
        var trimmed = path.TrimEnd('/', '\\');
        return trimmed[(trimmed.LastIndexOfAny(['/', '\\']) + 1)..];
    }

    private void RenderHeader()
    {
        _title.Text = _workspaceLabel ?? (_workspaceId is null ? "Files" : "Workspace");
        var root = _listing?.Root is { Length: > 0 } real ? real : _checkoutPath;
        _subtitle.Text = string.Join(" · ", new[] { _gitStatus, root }.Where(part => !string.IsNullOrEmpty(part)));
        _subtitle.Visibility = _subtitle.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        ToolTipService.SetToolTip(_subtitle, root);
    }

    private void RenderBreadcrumb()
    {
        _breadcrumb.Children.Clear();
        _upButton.IsEnabled = _path.Length > 0;
        _breadcrumb.Children.Add(Crumb(_workspaceLabel ?? "Files", "", _path.Length == 0));
        if (ThyraWsClient.IsFilesystemPath(_path))
        {
            _breadcrumb.Children.Add(Separator());
            _breadcrumb.Children.Add(Crumb(_path, _path, current: true));
        }
        else
        {
            var parts = _path.Split('/', StringSplitOptions.RemoveEmptyEntries);
            for (var index = 0; index < parts.Length; index++)
            {
                _breadcrumb.Children.Add(Separator());
                _breadcrumb.Children.Add(Crumb(parts[index], string.Join('/', parts[..(index + 1)]),
                    current: index == parts.Length - 1));
            }
        }
    }

    private Button Crumb(string label, string path, bool current)
    {
        var text = Text(12, current ? _primaryText : _secondaryText, current ? FontWeights.SemiBold : FontWeights.Normal);
        text.Text = label;
        var crumb = new Button
        {
            Content = text,
            Padding = new Thickness(5, 3, 5, 3),
            Background = _transparent,
            BorderThickness = new Thickness(0),
            CornerRadius = new CornerRadius(4),
            VerticalAlignment = VerticalAlignment.Center,
        };
        AutomationProperties.SetName(crumb, label);
        crumb.Click += (_, _) =>
        {
            ClosePreview();
            _ = LoadDirectoryAsync(path);
        };
        return crumb;
    }

    private TextBlock Separator()
    {
        var separator = Text(12, _mutedText);
        separator.Text = "›";
        separator.Margin = new Thickness(1, 0, 1, 1);
        return separator;
    }

    /// <summary>The path on the workspace's host; listing paths are checkout-relative.</summary>
    private string HostPath(string path)
    {
        if (ThyraWsClient.IsFilesystemPath(path))
            return path;
        var root = _listing?.Root is { Length: > 0 } real ? real : _checkoutPath ?? "";
        if (path.Length == 0)
            return root;
        var windows = root.Contains('\\') && !root.Contains('/');
        var separator = windows ? '\\' : '/';
        var relative = windows ? path.Replace('/', '\\') : path;
        return root.Length == 0 ? relative : root.TrimEnd('/', '\\') + separator + relative;
    }

    private void ApplyTheme()
    {
        var dark = ActualTheme == ElementTheme.Dark;
        _surface.Color = dark ? Color.FromArgb(0x4C, 0x3A, 0x3A, 0x3A) : Color.FromArgb(0x80, 0xFF, 0xFF, 0xFF);
        _stroke.Color = dark ? Color.FromArgb(0x1F, 0xFF, 0xFF, 0xFF) : Color.FromArgb(0x1A, 0x00, 0x00, 0x00);
        _primaryText.Color = dark ? Color.FromArgb(0xFF, 0xFF, 0xFF, 0xFF) : Color.FromArgb(0xE4, 0x00, 0x00, 0x00);
        _secondaryText.Color = dark ? Color.FromArgb(0xC5, 0xFF, 0xFF, 0xFF) : Color.FromArgb(0x9E, 0x00, 0x00, 0x00);
        _mutedText.Color = dark ? Color.FromArgb(0x87, 0xFF, 0xFF, 0xFF) : Color.FromArgb(0x72, 0x00, 0x00, 0x00);
        _folder.Color = dark ? Color.FromArgb(0xFF, 0xE8, 0xB5, 0x4A) : Color.FromArgb(0xFF, 0xD3, 0x9B, 0x1C);
        _tagBackground.Color = dark ? Color.FromArgb(0x29, 0x60, 0xA5, 0xFA) : Color.FromArgb(0x1A, 0x1D, 0x4E, 0xD8);
        _tagText.Color = dark ? Color.FromArgb(0xFF, 0x93, 0xC5, 0xFD) : Color.FromArgb(0xFF, 0x1D, 0x4E, 0xD8);
        _codeSurface.Color = dark ? Color.FromArgb(0x29, 0x00, 0x00, 0x00) : Color.FromArgb(0xB3, 0xFF, 0xFF, 0xFF);
        _error.Color = dark ? Color.FromArgb(0xFF, 0xFF, 0x99, 0xA4) : Color.FromArgb(0xFF, 0xC4, 0x2B, 0x1C);
        _accent.Color = dark ? Color.FromArgb(0xFF, 0x60, 0xA5, 0xFA) : Color.FromArgb(0xFF, 0x1D, 0x4E, 0xD8);
        _lineHighlightFill.Color = dark ? Color.FromArgb(0x26, 0x60, 0xA5, 0xFA) : Color.FromArgb(0x1A, 0x1D, 0x4E, 0xD8);
        _segmentTrack.Color = dark ? Color.FromArgb(0x14, 0xFF, 0xFF, 0xFF) : Color.FromArgb(0x0F, 0x00, 0x00, 0x00);
        _segmentSelected.Color = dark ? Color.FromArgb(0x29, 0xFF, 0xFF, 0xFF) : Color.FromArgb(0xFF, 0xFF, 0xFF, 0xFF);
        ApplyWebTheme();
    }

    private static string FileGlyph(string name) => Extension(name)?.ToLowerInvariant() switch
    {
        { } extension when ImageExtensions.Contains(extension) => "\uE8B9",
        "cs" or "ts" or "tsx" or "js" or "jsx" or "rs" or "go" or "py" or "c" or "h" or "cpp" or "hpp" or "java"
            or "kt" or "swift" or "rb" or "sh" or "ps1" or "json" or "toml" or "yaml" or "yml" or "xml" or "xaml"
            or "html" or "htm" or "css" or "sql" or "lua" or "zig" => "\uE943",
        _ => "\uE8A5",
    };

    private static string? Extension(string name)
    {
        var dot = name.LastIndexOf('.');
        return dot > 0 && dot < name.Length - 1 ? name[(dot + 1)..] : null;
    }

    internal static string FormatSize(long bytes)
    {
        if (bytes < 1024)
            return bytes == 1 ? "1 byte" : $"{bytes.ToString(CultureInfo.CurrentCulture)} bytes";
        string[] units = ["KB", "MB", "GB", "TB"];
        double value = bytes;
        var unit = -1;
        while (value >= 1024 && unit < units.Length - 1)
        {
            value /= 1024;
            unit++;
        }
        return $"{value.ToString(value < 10 ? "0.#" : "0", CultureInfo.CurrentCulture)} {units[unit]}";
    }

    /// <summary>Files opened by path have no listing entry; their size is unknown (negative).</summary>
    private static string SizeLabel(long bytes) => bytes < 0 ? "" : FormatSize(bytes);

    private static string JoinParts(params string?[] parts) =>
        string.Join(" · ", parts.Where(part => !string.IsNullOrEmpty(part)));

    private static TextBlock Text(double size, Brush foreground, Windows.UI.Text.FontWeight? weight = null) => new()
    {
        FontSize = size,
        Foreground = foreground,
        FontWeight = weight ?? FontWeights.Normal,
        TextTrimming = TextTrimming.CharacterEllipsis,
        TextWrapping = TextWrapping.NoWrap,
        VerticalAlignment = VerticalAlignment.Center,
    };

    private static TextBlock CodeText(Brush foreground) => new()
    {
        FontFamily = CodeFont,
        FontSize = 12,
        LineHeight = CodeLineHeight,
        LineStackingStrategy = LineStackingStrategy.BlockLineHeight,
        Foreground = foreground,
        TextWrapping = TextWrapping.NoWrap,
        IsTextSelectionEnabled = true,
    };

    private Button IconButton(string glyph, string label, RoutedEventHandler click)
    {
        var button = new Button
        {
            Content = new FontIcon { Glyph = glyph, FontSize = 14 },
            Width = 32,
            Height = 32,
            Padding = new Thickness(0),
            Background = _transparent,
            BorderThickness = new Thickness(0),
            CornerRadius = new CornerRadius(4),
            VerticalAlignment = VerticalAlignment.Center,
        };
        ToolTipService.SetToolTip(button, label);
        AutomationProperties.SetName(button, label);
        button.Click += click;
        return button;
    }

    private Button SegmentButton(string label, RoutedEventHandler click)
    {
        var text = Text(12, _secondaryText);
        text.Text = label;
        var button = new Button
        {
            Content = text,
            Height = 24,
            MinHeight = 0,
            MinWidth = 0,
            Padding = new Thickness(10, 0, 10, 1),
            Background = _transparent,
            BorderThickness = new Thickness(0),
            CornerRadius = new CornerRadius(4),
            VerticalAlignment = VerticalAlignment.Center,
        };
        AutomationProperties.SetName(button, label);
        button.Click += click;
        return button;
    }

    private static ColumnDefinition Auto() => new() { Width = GridLength.Auto };

    private static ColumnDefinition Star() => new() { Width = new GridLength(1, GridUnitType.Star) };

    [GeneratedRegex("^[a-z][a-z0-9+.-]*:", RegexOptions.IgnoreCase)]
    private static partial Regex UrlScheme();

    [GeneratedRegex("^(?:[a-z]:)?/", RegexOptions.IgnoreCase)]
    private static partial Regex RootPrefix();

    [GeneratedRegex(@"^L(\d+)(?:-L?\d+)?$")]
    private static partial Regex LineFragment();

    // Light-only workspace pages get an opaque canvas so the dark default background never sits behind black text.
    private const string RawDocumentScript = """
        (() => {
          if (!location.pathname.includes('/file/raw/')) return;
          const paint = () => {
            if (document.contentType !== 'text/html' || !document.documentElement) return;
            const clear = (color) => !color || color === 'transparent' || color === 'rgba(0, 0, 0, 0)';
            const root = getComputedStyle(document.documentElement);
            const body = document.body ? getComputedStyle(document.body) : null;
            if (root.colorScheme.includes('dark') || !clear(root.backgroundColor) || (body && !clear(body.backgroundColor))) return;
            document.documentElement.style.backgroundColor = 'Canvas';
          };
          if (document.readyState === 'loading') addEventListener('DOMContentLoaded', paint, { once: true });
          else paint();
        })();
        """;

    private const string ImageHead = """
        <!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><style>
        html,body{margin:0;height:100%;background:#fff}
        @media (prefers-color-scheme:dark){html,body{background:#1f1f1f}}
        body{display:flex;align-items:center;justify-content:center;padding:12px;box-sizing:border-box}
        img{max-width:100%;max-height:100%;object-fit:contain;background:repeating-conic-gradient(#8080801f 0% 25%,transparent 0% 50%) 50%/16px 16px}
        img.fill{width:100%;height:100%}
        </style></head><body>
        """;

    private const string MarkdownHead = """
        <!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><style>
        :root{--fg:#1f2328;--muted:#59636e;--bg:#fff;--border:#d1d9e0;--code:#f6f8fa;--link:#0969da}
        @media (prefers-color-scheme:dark){:root{--fg:#e6edf3;--muted:#9198a1;--bg:#1f1f1f;--border:#3d444d;--code:#2a2c30;--link:#4493f8}}
        html{background:var(--bg)}
        body{margin:0;padding:20px 24px 40px;color:var(--fg);font:14px/1.6 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;overflow-wrap:break-word}
        article{max-width:960px}
        article>:first-child{margin-top:0}
        h1,h2,h3,h4,h5,h6{margin:1.4em 0 .6em;font-weight:600;line-height:1.25}
        h1{font-size:1.85em;padding-bottom:.3em;border-bottom:1px solid var(--border)}
        h2{font-size:1.45em;padding-bottom:.3em;border-bottom:1px solid var(--border)}
        h3{font-size:1.2em}h4{font-size:1em}h5{font-size:.9em}h6{font-size:.85em;color:var(--muted)}
        p,ul,ol,blockquote,pre,.table{margin:0 0 1em}
        a{color:var(--link);text-decoration:none}a:hover{text-decoration:underline}
        code{font:12.5px/1.5 "Cascadia Mono",Consolas,monospace;background:var(--code);padding:.15em .4em;border-radius:6px}
        pre{background:var(--code);padding:12px 14px;border-radius:6px;overflow:auto}
        pre code{padding:0;background:none;border-radius:0;white-space:pre}
        blockquote{margin-left:0;padding:0 1em;color:var(--muted);border-left:3px solid var(--border)}
        ul,ol{padding-left:2em}li+li{margin-top:.25em}li>ul,li>ol{margin:.25em 0 0}
        li.task{list-style:none}li.task>input{margin:0 .45em 0 -1.4em;vertical-align:middle}
        hr{height:1px;border:0;background:var(--border);margin:1.5em 0}
        .table{overflow-x:auto}table{border-collapse:collapse}
        th,td{padding:6px 12px;border:1px solid var(--border)}th{font-weight:600;background:var(--code)}
        img{max-width:100%;border-radius:4px}del{color:var(--muted)}
        </style>
        """;

    private const string MarkdownScript = """
        <script>
        document.addEventListener('click', (event) => {
          const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
          if (!link) return;
          event.preventDefault();
          const href = link.getAttribute('href') || '';
          if (href.startsWith('#')) {
            let id = href.slice(1);
            try { id = decodeURIComponent(id); } catch {}
            const target = document.getElementById(id) || document.getElementsByName(id)[0];
            if (target) target.scrollIntoView({ block: 'start' });
            return;
          }
          window.chrome?.webview?.postMessage((/^https?:/i.test(href) ? 'external\n' : 'open\n') + href);
        });
        </script>
        """;

    /// <summary>
    /// A small GitHub-flavored Markdown renderer: headings, paragraphs, emphasis, code, links, images,
    /// lists and task lists, block quotes, tables and rules. All source text is HTML-escaped.
    /// </summary>
    private static partial class MarkdownHtml
    {
        public static string Render(string markdown, Func<string, string?> resolveImage)
        {
            var lines = markdown.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n').Select(ExpandLeadingTabs).ToList();
            var html = new StringBuilder(markdown.Length * 2 + 1024);
            var start = 0;
            // YAML front matter shows as a code block rather than a rule and a heading.
            if (lines.Count > 1 && lines[0].TrimEnd() == "---")
            {
                var end = lines.FindIndex(1, line => line.TrimEnd() is "---" or "...");
                if (end > 0)
                {
                    html.Append("<pre><code>").Append(Escape(string.Join('\n', lines.Skip(1).Take(end - 1))))
                        .Append("</code></pre>\n");
                    start = end + 1;
                }
            }
            Blocks(lines.Skip(start).ToList(), html, new Context(resolveImage));
            return html.ToString();
        }

        public static string Escape(string text)
        {
            var html = new StringBuilder(text.Length + 16);
            foreach (var c in text)
                AppendEscaped(html, c);
            return html.ToString();
        }

        private static void AppendEscaped(StringBuilder html, char c)
        {
            switch (c)
            {
                case '&': html.Append("&amp;"); break;
                case '<': html.Append("&lt;"); break;
                case '>': html.Append("&gt;"); break;
                case '"': html.Append("&quot;"); break;
                case '\'': html.Append("&#39;"); break;
                default: html.Append(c); break;
            }
        }

        private static void Blocks(IReadOnlyList<string> lines, StringBuilder html, Context context, bool tight = false)
        {
            var i = 0;
            while (i < lines.Count)
            {
                var line = lines[i];
                if (string.IsNullOrWhiteSpace(line))
                {
                    i++;
                    continue;
                }
                if (Fence().Match(line) is { Success: true } fence)
                {
                    var marker = fence.Groups[1].Value;
                    var code = new StringBuilder();
                    for (i++; i < lines.Count && !IsFenceClose(lines[i], marker); i++)
                        code.Append(lines[i]).Append('\n');
                    i++;
                    html.Append("<pre><code");
                    if (fence.Groups[2].Value is { Length: > 0 } language)
                        html.Append(" class=\"language-").Append(Escape(language)).Append('"');
                    html.Append('>').Append(Escape(code.ToString().TrimEnd('\n'))).Append("</code></pre>\n");
                    continue;
                }
                if (Heading().Match(line) is { Success: true } heading)
                {
                    AppendHeading(html, context, heading.Groups[1].Length, heading.Groups[2].Value);
                    i++;
                    continue;
                }
                if (Rule().IsMatch(line))
                {
                    html.Append("<hr>\n");
                    i++;
                    continue;
                }
                if (Quote().IsMatch(line))
                {
                    var quoted = new List<string>();
                    for (; i < lines.Count && Quote().Match(lines[i]) is { Success: true } quote; i++)
                        quoted.Add(quote.Groups[1].Value);
                    html.Append("<blockquote>\n");
                    Blocks(quoted, html, context);
                    html.Append("</blockquote>\n");
                    continue;
                }
                if (ListItem().IsMatch(line))
                {
                    i = ListBlock(lines, i, html, context);
                    continue;
                }
                if (IsTableStart(lines, i))
                {
                    i = TableBlock(lines, i, html, context);
                    continue;
                }

                var paragraph = new List<string> { line };
                var setext = 0;
                for (i++; i < lines.Count && !string.IsNullOrWhiteSpace(lines[i]); i++)
                {
                    if (Setext().Match(lines[i]) is { Success: true } underline)
                    {
                        setext = underline.Groups[1].Value[0] == '=' ? 1 : 2;
                        i++;
                        break;
                    }
                    if (StartsBlock(lines, i))
                        break;
                    paragraph.Add(lines[i]);
                }
                if (setext > 0)
                {
                    AppendHeading(html, context, setext, string.Join(' ', paragraph.Select(part => part.Trim())));
                    continue;
                }
                if (!tight)
                    html.Append("<p>");
                for (var index = 0; index < paragraph.Count; index++)
                {
                    var last = index == paragraph.Count - 1;
                    var raw = paragraph[index];
                    var text = raw.Trim();
                    var hardBreak = !last && (raw.EndsWith("  ", StringComparison.Ordinal) || text.EndsWith('\\'));
                    if (hardBreak && text.EndsWith('\\'))
                        text = text[..^1];
                    Inline(text, html, context);
                    html.Append(hardBreak ? "<br>\n" : last ? "" : "\n");
                }
                html.Append(tight ? "\n" : "</p>\n");
            }
        }

        private static bool StartsBlock(IReadOnlyList<string> lines, int i)
        {
            var line = lines[i];
            return Fence().IsMatch(line) || Heading().IsMatch(line) || Rule().IsMatch(line) || Quote().IsMatch(line)
                || ListItem().IsMatch(line) || IsTableStart(lines, i);
        }

        private static bool IsFenceClose(string line, string marker)
        {
            var text = line.TrimStart(' ');
            if (line.Length - text.Length > 3)
                return false;
            var run = Run(text, 0, marker[0]);
            return run >= marker.Length && text[run..].Trim().Length == 0;
        }

        private static void AppendHeading(StringBuilder html, Context context, int level, string text)
        {
            html.Append("<h").Append(level).Append(" id=\"").Append(Escape(context.Slug(text))).Append("\">");
            Inline(text.Trim(), html, context);
            html.Append("</h").Append(level).Append(">\n");
        }

        private static int ListBlock(IReadOnlyList<string> lines, int start, StringBuilder html, Context context)
        {
            var first = ListItem().Match(lines[start]);
            var indent = first.Groups[1].Length;
            var ordered = char.IsAsciiDigit(first.Groups[2].Value[0]);
            var tag = ordered ? "ol" : "ul";
            html.Append('<').Append(tag);
            if (ordered && int.TryParse(first.Groups[2].Value[..^1], NumberStyles.None, CultureInfo.InvariantCulture,
                    out var number) && number != 1)
                html.Append(" start=\"").Append(number.ToString(CultureInfo.InvariantCulture)).Append('"');
            html.Append(">\n");

            var i = start;
            while (i < lines.Count && Sibling(lines[i], indent, ordered) is { } item)
            {
                var contentIndent = item.Groups[1].Length + item.Groups[2].Length + 1;
                var body = new List<string> { item.Groups[3].Value };
                var loose = false;
                for (i++; i < lines.Count;)
                {
                    var next = lines[i];
                    if (string.IsNullOrWhiteSpace(next))
                    {
                        var resume = i;
                        while (resume < lines.Count && string.IsNullOrWhiteSpace(lines[resume]))
                            resume++;
                        if (resume < lines.Count && Indentation(lines[resume]) > indent + 1)
                        {
                            for (; i < resume; i++)
                                body.Add("");
                            loose = true;
                            continue;
                        }
                        break;
                    }
                    var lead = Indentation(next);
                    if (lead > indent)
                    {
                        body.Add(next[Math.Min(lead, contentIndent)..]);
                        i++;
                        continue;
                    }
                    if (StartsBlock(lines, i))
                        break;
                    body.Add(next.Trim());
                    i++;
                }

                var task = TaskMarker().Match(body[0]);
                html.Append(task.Success ? "<li class=\"task\">" : "<li>");
                if (task.Success)
                {
                    html.Append(task.Groups[1].Value == " "
                        ? "<input type=\"checkbox\" disabled> "
                        : "<input type=\"checkbox\" disabled checked> ");
                    body[0] = body[0][task.Length..];
                }
                Blocks(body, html, context, tight: !loose);
                html.Append("</li>\n");

                var after = i;
                while (after < lines.Count && string.IsNullOrWhiteSpace(lines[after]))
                    after++;
                if (after > i && after < lines.Count && Sibling(lines[after], indent, ordered) is not null)
                    i = after;
            }
            html.Append("</").Append(tag).Append(">\n");
            return i;
        }

        private static Match? Sibling(string line, int indent, bool ordered)
        {
            var match = ListItem().Match(line);
            return match.Success && match.Groups[1].Length <= indent + 1
                && char.IsAsciiDigit(match.Groups[2].Value[0]) == ordered
                ? match
                : null;
        }

        private static bool IsTableStart(IReadOnlyList<string> lines, int i) =>
            i + 1 < lines.Count && lines[i].Contains('|') && lines[i + 1].Contains('|')
            && TableSeparator().IsMatch(lines[i + 1]);

        private static int TableBlock(IReadOnlyList<string> lines, int i, StringBuilder html, Context context)
        {
            var header = Cells(lines[i]);
            var alignments = Cells(lines[i + 1]).Select(cell =>
                cell.StartsWith(':') && cell.EndsWith(':') ? "center"
                : cell.EndsWith(':') ? "right"
                : cell.StartsWith(':') ? "left"
                : null).ToArray();

            void Cell(string tag, string text, int column)
            {
                html.Append('<').Append(tag);
                if (column < alignments.Length && alignments[column] is { } alignment)
                    html.Append(" style=\"text-align:").Append(alignment).Append('"');
                html.Append('>');
                Inline(text, html, context);
                html.Append("</").Append(tag).Append('>');
            }

            html.Append("<div class=\"table\"><table><thead><tr>");
            for (var column = 0; column < header.Count; column++)
                Cell("th", header[column], column);
            html.Append("</tr></thead><tbody>\n");
            for (i += 2; i < lines.Count && !string.IsNullOrWhiteSpace(lines[i]) && lines[i].Contains('|'); i++)
            {
                var row = Cells(lines[i]);
                html.Append("<tr>");
                for (var column = 0; column < header.Count; column++)
                    Cell("td", column < row.Count ? row[column] : "", column);
                html.Append("</tr>\n");
            }
            html.Append("</tbody></table></div>\n");
            return i;
        }

        private static List<string> Cells(string line)
        {
            var text = line.Trim();
            if (text.StartsWith('|'))
                text = text[1..];
            if (text.EndsWith('|') && !text.EndsWith("\\|", StringComparison.Ordinal))
                text = text[..^1];
            var cells = new List<string>();
            var cell = new StringBuilder();
            var code = false;
            for (var index = 0; index < text.Length; index++)
            {
                var c = text[index];
                if (c == '\\' && index + 1 < text.Length && text[index + 1] == '|')
                {
                    cell.Append('|');
                    index++;
                    continue;
                }
                if (c == '`')
                    code = !code;
                if (c == '|' && !code)
                {
                    cells.Add(cell.ToString().Trim());
                    cell.Clear();
                    continue;
                }
                cell.Append(c);
            }
            cells.Add(cell.ToString().Trim());
            return cells;
        }

        private static void Inline(string text, StringBuilder html, Context context)
        {
            var i = 0;
            while (i < text.Length)
            {
                var c = text[i];
                if (c == '\\' && i + 1 < text.Length && IsAsciiPunctuation(text[i + 1]))
                {
                    AppendEscaped(html, text[i + 1]);
                    i += 2;
                    continue;
                }
                if (c == '`')
                {
                    var run = Run(text, i, '`');
                    var close = FindRun(text, i + run, '`', run);
                    if (close < 0)
                    {
                        html.Append('`', run);
                        i += run;
                        continue;
                    }
                    var code = text[(i + run)..close];
                    if (code.Length > 2 && code[0] == ' ' && code[^1] == ' ' && code.Trim().Length > 0)
                        code = code[1..^1];
                    html.Append("<code>").Append(Escape(code)).Append("</code>");
                    i = close + run;
                    continue;
                }
                if (c == '!' && i + 1 < text.Length && text[i + 1] == '['
                    && TryLink(text, i + 1, out var alt, out var source, out var imageTitle, out var imageEnd))
                {
                    if (context.ResolveImage(source) is { } src)
                    {
                        html.Append("<img src=\"").Append(Escape(src)).Append("\" alt=\"").Append(Escape(alt)).Append('"');
                        if (imageTitle.Length > 0)
                            html.Append(" title=\"").Append(Escape(imageTitle)).Append('"');
                        html.Append(" loading=\"lazy\">");
                    }
                    else
                    {
                        html.Append(Escape(alt));
                    }
                    i = imageEnd;
                    continue;
                }
                if (c == '[' && TryLink(text, i, out var label, out var destination, out var title, out var end))
                {
                    if (SafeHref(destination) is { } href)
                    {
                        html.Append("<a href=\"").Append(Escape(href)).Append('"');
                        if (title.Length > 0)
                            html.Append(" title=\"").Append(Escape(title)).Append('"');
                        html.Append('>');
                        Inline(label, html, context);
                        html.Append("</a>");
                    }
                    else
                    {
                        Inline(label, html, context);
                    }
                    i = end;
                    continue;
                }
                if (c == '<' && text.IndexOf('>', i + 1) is var gt and > 0)
                {
                    var target = text[(i + 1)..gt];
                    if (!target.Any(char.IsWhiteSpace) && IsWebUrl(target))
                    {
                        html.Append("<a href=\"").Append(Escape(target)).Append("\">").Append(Escape(target)).Append("</a>");
                        i = gt + 1;
                        continue;
                    }
                }
                if (c is '*' or '_' && TryEmphasis(text, i, html, context, out var emphasisEnd))
                {
                    i = emphasisEnd;
                    continue;
                }
                if (c == '~' && i + 1 < text.Length && text[i + 1] == '~')
                {
                    var close = text.IndexOf("~~", i + 2, StringComparison.Ordinal);
                    if (close > i + 2)
                    {
                        html.Append("<del>");
                        Inline(text[(i + 2)..close], html, context);
                        html.Append("</del>");
                        i = close + 2;
                        continue;
                    }
                }
                if (c is 'h' or 'H' && (i == 0 || !char.IsLetterOrDigit(text[i - 1])))
                {
                    var length = BareUrlLength(text, i);
                    if (length > 0)
                    {
                        var url = text.Substring(i, length);
                        html.Append("<a href=\"").Append(Escape(url)).Append("\">").Append(Escape(url)).Append("</a>");
                        i += length;
                        continue;
                    }
                }
                AppendEscaped(html, c);
                i++;
            }
        }

        private static bool TryEmphasis(string text, int start, StringBuilder html, Context context, out int end)
        {
            end = start;
            var marker = text[start];
            var run = Run(text, start, marker);
            var contentStart = start + run;
            if (run > 3 || contentStart >= text.Length || char.IsWhiteSpace(text[contentStart]))
                return false;
            if (marker == '_' && start > 0 && char.IsLetterOrDigit(text[start - 1]))
                return false;
            for (var size = run; size >= 1; size--)
            {
                var delimiter = new string(marker, size);
                for (var search = contentStart; search < text.Length;)
                {
                    var close = text.IndexOf(delimiter, search, StringComparison.Ordinal);
                    if (close < 0)
                        break;
                    var closeRun = Run(text, close, marker);
                    if (close > contentStart && closeRun == size && !char.IsWhiteSpace(text[close - 1])
                        && (marker != '_' || close + size >= text.Length || !char.IsLetterOrDigit(text[close + size])))
                    {
                        var (open, shut) = size switch
                        {
                            1 => ("<em>", "</em>"),
                            2 => ("<strong>", "</strong>"),
                            _ => ("<strong><em>", "</em></strong>"),
                        };
                        html.Append(marker, run - size).Append(open);
                        Inline(text[contentStart..close], html, context);
                        html.Append(shut);
                        end = close + size;
                        return true;
                    }
                    search = close + closeRun;
                }
            }
            return false;
        }

        private static bool TryLink(string text, int start, out string label, out string destination, out string title,
            out int end)
        {
            label = destination = title = "";
            end = start;
            var depth = 0;
            var close = -1;
            for (var k = start; k < text.Length; k++)
            {
                var c = text[k];
                if (c == '\\')
                {
                    k++;
                    continue;
                }
                if (c == '`')
                {
                    var run = Run(text, k, '`');
                    var codeEnd = FindRun(text, k + run, '`', run);
                    k = (codeEnd >= 0 ? codeEnd + run : k + run) - 1;
                    continue;
                }
                if (c == '[')
                    depth++;
                else if (c == ']' && --depth == 0)
                {
                    close = k;
                    break;
                }
            }
            if (close < 0 || close + 1 >= text.Length || text[close + 1] != '(')
                return false;

            var p = close + 2;
            while (p < text.Length && text[p] == ' ')
                p++;
            if (p < text.Length && text[p] == '<')
            {
                var gt = text.IndexOf('>', p + 1);
                if (gt < 0)
                    return false;
                destination = text[(p + 1)..gt];
                p = gt + 1;
            }
            else
            {
                var parens = 0;
                var destinationStart = p;
                while (p < text.Length && !char.IsWhiteSpace(text[p]))
                {
                    if (text[p] == '\\' && p + 1 < text.Length)
                    {
                        p += 2;
                        continue;
                    }
                    if (text[p] == '(')
                        parens++;
                    else if (text[p] == ')' && parens-- == 0)
                        break;
                    p++;
                }
                destination = text[destinationStart..p];
            }
            while (p < text.Length && text[p] == ' ')
                p++;
            if (p < text.Length && text[p] is '"' or '\'')
            {
                var quote = text[p];
                var closeQuote = text.IndexOf(quote, p + 1);
                if (closeQuote < 0)
                    return false;
                title = text[(p + 1)..closeQuote];
                p = closeQuote + 1;
                while (p < text.Length && text[p] == ' ')
                    p++;
            }
            if (p >= text.Length || text[p] != ')')
                return false;
            label = text[(start + 1)..close];
            end = p + 1;
            return true;
        }

        private static string? SafeHref(string destination)
        {
            var href = destination.Trim();
            if (href.Length == 0)
                return null;
            if (!UrlScheme().IsMatch(href))
                return href;
            return IsWebUrl(href) || href.StartsWith("mailto:", StringComparison.OrdinalIgnoreCase) ? href : null;
        }

        private static int BareUrlLength(string text, int start)
        {
            var rest = text.AsSpan(start);
            if (!rest.StartsWith("https://", StringComparison.OrdinalIgnoreCase)
                && !rest.StartsWith("http://", StringComparison.OrdinalIgnoreCase))
                return 0;
            var end = start;
            while (end < text.Length && !char.IsWhiteSpace(text[end]) && text[end] is not ('<' or '>' or '"' or '`'))
                end++;
            while (end > start && text[end - 1] is '.' or ',' or ';' or ':' or '!' or '?' or '\'' or '*' or '_' or '~')
                end--;
            if (end > start && text[end - 1] == ')'
                && text.AsSpan(start, end - start).Count('(') < text.AsSpan(start, end - start).Count(')'))
                end--;
            return IsWebUrl(text[start..end]) ? end - start : 0;
        }

        private static int Run(string text, int start, char c)
        {
            var end = start;
            while (end < text.Length && text[end] == c)
                end++;
            return end - start;
        }

        /// <summary>The next run of exactly <paramref name="length"/> <paramref name="c"/> characters.</summary>
        private static int FindRun(string text, int start, char c, int length)
        {
            for (var index = start; index < text.Length;)
            {
                if (text[index] != c)
                {
                    index++;
                    continue;
                }
                var run = Run(text, index, c);
                if (run == length)
                    return index;
                index += run;
            }
            return -1;
        }

        private static int Indentation(string line)
        {
            var count = 0;
            while (count < line.Length && line[count] == ' ')
                count++;
            return count;
        }

        private static string ExpandLeadingTabs(string line)
        {
            if (!line.StartsWith('\t') && !line.StartsWith(' '))
                return line;
            var lead = 0;
            var width = 0;
            while (lead < line.Length && line[lead] is ' ' or '\t')
            {
                width = line[lead] == '\t' ? width + 4 - width % 4 : width + 1;
                lead++;
            }
            return new string(' ', width) + line[lead..];
        }

        private static bool IsAsciiPunctuation(char c) => c < 128 && (char.IsPunctuation(c) || char.IsSymbol(c));

        [GeneratedRegex(@"^ {0,3}(`{3,}|~{3,})[ \t]*([^`\s]*)")]
        private static partial Regex Fence();

        [GeneratedRegex(@"^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$")]
        private static partial Regex Heading();

        [GeneratedRegex(@"^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$")]
        private static partial Regex Rule();

        [GeneratedRegex(@"^ {0,3}> ?(.*)$")]
        private static partial Regex Quote();

        [GeneratedRegex(@"^( *)([-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$")]
        private static partial Regex ListItem();

        [GeneratedRegex(@"^ *\|? *:?-+:? *(?:\| *:?-+:? *)*\|? *$")]
        private static partial Regex TableSeparator();

        [GeneratedRegex(@"^ {0,3}(=+|-+)[ \t]*$")]
        private static partial Regex Setext();

        [GeneratedRegex(@"^\[([ xX])\][ \t]+")]
        private static partial Regex TaskMarker();

        private sealed class Context(Func<string, string?> resolveImage)
        {
            private readonly Dictionary<string, int> _slugs = new(StringComparer.Ordinal);

            public Func<string, string?> ResolveImage { get; } = resolveImage;

            /// <summary>GitHub-style heading anchors, numbered when a heading repeats.</summary>
            public string Slug(string text)
            {
                var slug = new StringBuilder(text.Length);
                foreach (var c in text.Trim().ToLowerInvariant())
                {
                    if (char.IsLetterOrDigit(c) || c is '-' or '_')
                        slug.Append(c);
                    else if (c == ' ')
                        slug.Append('-');
                }
                var key = slug.ToString();
                if (!_slugs.TryGetValue(key, out var count))
                {
                    _slugs[key] = 1;
                    return key;
                }
                _slugs[key] = count + 1;
                return $"{key}-{count.ToString(CultureInfo.InvariantCulture)}";
            }
        }
    }
}
