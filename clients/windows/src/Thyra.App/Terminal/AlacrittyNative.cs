using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
using Thyra.Core.Themes;

namespace Thyra.App.Terminal;

internal static class ThyraCellFlags
{
    public const ushort Bold = 1 << 0;
    public const ushort Italic = 1 << 1;
    public const ushort Dim = 1 << 2;
    public const ushort Inverse = 1 << 3;
    public const ushort Underline = 1 << 4;
    public const ushort DoubleUnderline = 1 << 5;
    public const ushort Undercurl = 1 << 6;
    public const ushort Strikethrough = 1 << 7;
    public const ushort Wide = 1 << 8;
    public const ushort WideSpacer = 1 << 9;
    public const ushort Hidden = 1 << 10;
    public const ushort HasBg = 1 << 11;
    public const ushort DottedUnderline = 1 << 12;
    public const ushort DashedUnderline = 1 << 13;
}

[StructLayout(LayoutKind.Sequential)]
internal unsafe struct ThyraTermPalette
{
    public uint Fg;
    public uint Bg;
    public uint Cursor;
    public fixed uint Ansi[16];
}

[StructLayout(LayoutKind.Sequential)]
internal struct ThyraTermCell
{
    public uint Utf8Offset;
    public ushort Utf8Len;
    public ushort Flags;
    public uint FgArgb;
    public uint BgArgb;
    public uint UnderlineArgb;
}

internal readonly record struct TerminalFrameColors(uint Background, uint Cursor);

[StructLayout(LayoutKind.Sequential)]
internal struct ThyraTermMeta
{
    public uint Cols;
    public uint Rows;
    public uint CursorCol;
    public uint CursorRow;
    public byte CursorVisible;
    public byte CursorShape;
    public byte AppCursor;
    public byte BracketedPaste;
    public byte MouseMode;
    public byte SgrMouse;
    public byte AltScreen;
    public byte Pad;
    public uint CellCount;
    public uint Utf8BytesNeeded;
    public ulong Generation;
}

internal sealed class AlacrittyHandle : SafeHandleZeroOrMinusOneIsInvalid
{
    public AlacrittyHandle(nint value) : base(true) => SetHandle(value);

    protected override bool ReleaseHandle()
    {
        AlacrittyNative.Free(handle);
        return true;
    }
}

internal static unsafe class AlacrittyNative
{
    private const string Library = "thyra_alacritty.dll";

    [DllImport(Library, EntryPoint = "thyra_term_new", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    internal static extern nint Create(uint cols, uint rows);

    [DllImport(Library, EntryPoint = "thyra_term_free", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    internal static extern void Free(nint handle);

    [DllImport(Library, EntryPoint = "thyra_term_reset", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    internal static extern void Reset(AlacrittyHandle handle);

    [DllImport(Library, EntryPoint = "thyra_term_resize", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    internal static extern void Resize(AlacrittyHandle handle, uint cols, uint rows);

    [DllImport(Library, EntryPoint = "thyra_term_set_palette", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    internal static extern void SetPalette(AlacrittyHandle handle, ThyraTermPalette* palette);

    [DllImport(Library, EntryPoint = "thyra_term_feed", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    internal static extern void Feed(AlacrittyHandle handle, byte* data, nuint length);

    [DllImport(Library, EntryPoint = "thyra_term_snapshot", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    internal static extern int Snapshot(
        AlacrittyHandle handle, ThyraTermMeta* meta, ThyraTermCell* cells, nuint cellCount, byte* utf8, nuint utf8Length);

    [DllImport(Library, EntryPoint = "thyra_term_row_hashes", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    internal static extern int RowHashes(AlacrittyHandle handle, ulong* hashes, nuint capacity);

    [DllImport(Library, EntryPoint = "thyra_term_frame_colors", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    internal static extern ulong FrameColors(AlacrittyHandle handle);

    [DllImport(Library, EntryPoint = "thyra_term_extract_text", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    internal static extern int ExtractText(
        AlacrittyHandle handle, uint startCol, uint startRow, uint endCol, uint endRow, byte* output, nuint capacity);

    [DllImport(Library, EntryPoint = "thyra_term_version", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    internal static extern nint Version();
}

internal sealed unsafe class AlacrittyTerminalEngine : IDisposable
{
    private readonly Lock _gate = new();
    private readonly AlacrittyHandle? _handle;
    private ThyraTermCell[] _cells = [];
    private byte[] _utf8 = [];
    private byte[] _selectionText = [];
    private ulong[] _rowHashes = [];
    private bool _hasRowHashes = true;
    private bool _hasFrameColors = true;
    private bool _snapshotCurrent;
    private ThyraTermMeta _snapshotMeta;
    private bool? _mouseReporting;

    public AlacrittyTerminalEngine(int cols, int rows)
    {
        try
        {
            var value = AlacrittyNative.Create((uint)cols, (uint)rows);
            if (value == 0)
            {
                Error = "Alacritty could not create a terminal.";
                return;
            }

            _handle = new AlacrittyHandle(value);
        }
        catch (DllNotFoundException)
        {
            Error = "The Alacritty terminal engine could not load thyra_alacritty.dll.";
        }
        catch (BadImageFormatException)
        {
            Error = "thyra_alacritty.dll does not match this app's architecture.";
        }
        catch (EntryPointNotFoundException)
        {
            Error = "thyra_alacritty.dll is missing a required terminal export.";
        }
    }

    public string? Error { get; }

    public void FeedFrame(ReadOnlySpan<byte> input, bool? mouseReporting, bool resetBeforeFeed, Action frameReady)
    {
        lock (_gate)
        {
            if (_handle is null || _handle.IsClosed)
                return;

            if (resetBeforeFeed)
                AlacrittyNative.Reset(_handle);
            if (input.IsEmpty && _mouseReporting == mouseReporting && !resetBeforeFeed)
                return;

            // The bridge reports mouse mode independently of the ANSI grid. Treat
            // it as metadata so resets or private modes in the byte stream cannot
            // undo it. Legacy byte streams still use their native ANSI modes.
            _mouseReporting = mouseReporting;
            Feed(_handle, input);
            _snapshotCurrent = false;
            frameReady();
        }
    }

    private static void Feed(AlacrittyHandle handle, ReadOnlySpan<byte> input)
    {
        if (input.IsEmpty)
            return;
        fixed (byte* bytes = input)
            AlacrittyNative.Feed(handle, bytes, (nuint)input.Length);
    }

    public void Resize(int cols, int rows)
    {
        lock (_gate)
        {
            if (_handle is { IsClosed: false })
            {
                AlacrittyNative.Resize(_handle, (uint)cols, (uint)rows);
                _snapshotCurrent = false;
            }
        }
    }

    public void Reset()
    {
        lock (_gate)
        {
            _mouseReporting = null;
            _snapshotCurrent = false;
            if (_handle is { IsClosed: false })
                AlacrittyNative.Reset(_handle);
        }
    }

    public void SetPalette(TerminalThemePalette theme)
    {
        var palette = new ThyraTermPalette
        {
            Fg = theme.ForegroundArgb,
            Bg = theme.BackgroundArgb,
            Cursor = theme.CursorArgb,
        };
        for (int i = 0; i < 16; i++)
            palette.Ansi[i] = theme.Ansi16Argb[i];

        lock (_gate)
        {
            if (_handle is { IsClosed: false })
            {
                AlacrittyNative.SetPalette(_handle, &palette);
                _snapshotCurrent = false;
            }
        }
    }

    // The UI is the sole snapshot consumer. The spans remain valid until its next capture.
    public bool CaptureSnapshot(out ThyraTermMeta meta, out ReadOnlySpan<ThyraTermCell> cells, out ReadOnlySpan<byte> utf8)
    {
        meta = default;
        cells = default;
        utf8 = default;
        lock (_gate)
        {
            if (_handle is null || _handle.IsClosed)
                return false;

            if (!_snapshotCurrent)
            {
                ThyraTermMeta captured = default;
                int result = ReadSnapshot(_handle, &captured);
                if (result == 1)
                {
                    Grow(ref _cells, checked((int)captured.CellCount));
                    Grow(ref _utf8, checked((int)captured.Utf8BytesNeeded));
                    result = ReadSnapshot(_handle, &captured);
                }

                if (result != 0)
                    return false;

                if (_mouseReporting is bool enabled)
                {
                    captured.MouseMode = enabled ? (byte)2 : (byte)0;
                    captured.SgrMouse = enabled ? (byte)1 : (byte)0;
                }
                _snapshotMeta = captured;
                _snapshotCurrent = true;
            }

            meta = _snapshotMeta;
            cells = _cells.AsSpan(0, checked((int)meta.CellCount));
            utf8 = _utf8.AsSpan(0, checked((int)meta.Utf8BytesNeeded));
            return true;
        }
    }

    public bool CaptureFrame(out ThyraTermMeta meta, out ReadOnlySpan<ThyraTermCell> cells,
        out ReadOnlySpan<byte> utf8, out ReadOnlySpan<ulong> rowHashes, out TerminalFrameColors? colors)
    {
        lock (_gate)
        {
            rowHashes = default;
            colors = null;
            if (!CaptureSnapshot(out meta, out cells, out utf8))
                return false;

            TryCaptureRowHashes((int)meta.Rows, out rowHashes);
            if (_hasFrameColors)
            {
                try
                {
                    ulong packed = AlacrittyNative.FrameColors(_handle!);
                    colors = new TerminalFrameColors((uint)packed, (uint)(packed >> 32));
                }
                catch (EntryPointNotFoundException)
                {
                    _hasFrameColors = false;
                }
            }
            return true;
        }
    }

    // Called under the same lock as the snapshot so the hashes describe its exact contents.
    private bool TryCaptureRowHashes(int rows, out ReadOnlySpan<ulong> hashes)
    {
        hashes = default;
        if (!_hasRowHashes || _handle is null)
            return false;

        Grow(ref _rowHashes, rows);
        try
        {
            fixed (ulong* buffer = _rowHashes)
            {
                int written = AlacrittyNative.RowHashes(_handle, buffer, (nuint)_rowHashes.Length);
                if (written != rows)
                    return false;
            }
        }
        catch (EntryPointNotFoundException)
        {
            _hasRowHashes = false;
            return false;
        }

        hashes = _rowHashes.AsSpan(0, rows);
        return true;
    }

    private int ReadSnapshot(AlacrittyHandle handle, ThyraTermMeta* meta)
    {
        fixed (ThyraTermCell* cells = _cells)
        fixed (byte* utf8 = _utf8)
            return AlacrittyNative.Snapshot(handle, meta, cells, (nuint)_cells.Length, utf8, (nuint)_utf8.Length);
    }

    public string ExtractText(int c0, int r0, int c1, int r1)
    {
        lock (_gate)
        {
            if (_handle is null || _handle.IsClosed)
                return string.Empty;

            int length = AlacrittyNative.ExtractText(_handle, (uint)c0, (uint)r0, (uint)c1, (uint)r1, null, 0);
            if (length >= 0 || length == int.MinValue)
                return string.Empty;

            Grow(ref _selectionText, -length);
            fixed (byte* output = _selectionText)
            {
                int written = AlacrittyNative.ExtractText(
                    _handle, (uint)c0, (uint)r0, (uint)c1, (uint)r1, output, (nuint)_selectionText.Length);
                return written > 0 && written <= _selectionText.Length
                    ? Encoding.UTF8.GetString(_selectionText.AsSpan(0, written))
                    : string.Empty;
            }
        }
    }

    private static void Grow<T>(ref T[] buffer, int required)
    {
        if (required > buffer.Length)
            buffer = new T[Math.Max(required, Math.Max(256, buffer.Length * 2))];
    }

    public void Dispose()
    {
        lock (_gate)
        {
            _handle?.Dispose();
            _cells = [];
            _utf8 = [];
            _rowHashes = [];
            _selectionText = [];
        }
    }
}
