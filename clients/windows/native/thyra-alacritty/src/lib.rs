//! C ABI for the Alacritty terminal grid and ANSI parser.
//!
//! Callers must serialize operations on each handle, including destruction.
//! Buffers remain owned by the caller, and no buffer pointer is retained.

use std::{ffi::c_void, ptr, slice};

use alacritty_terminal::{
    event::VoidListener,
    grid::Dimensions,
    index::Line,
    term::{
        cell::{Cell, Flags},
        color::Colors,
        Config, Term, TermMode,
    },
    vte::ansi::{Color, CursorShape, NamedColor, Processor, Rgb},
};

pub const THYRA_CELL_BOLD: u16 = 1 << 0;
pub const THYRA_CELL_ITALIC: u16 = 1 << 1;
pub const THYRA_CELL_DIM: u16 = 1 << 2;
pub const THYRA_CELL_INVERSE: u16 = 1 << 3;
pub const THYRA_CELL_UNDERLINE: u16 = 1 << 4;
pub const THYRA_CELL_DOUBLE_UNDERLINE: u16 = 1 << 5;
pub const THYRA_CELL_UNDERCURL: u16 = 1 << 6;
pub const THYRA_CELL_STRIKETHROUGH: u16 = 1 << 7;
pub const THYRA_CELL_WIDE: u16 = 1 << 8;
pub const THYRA_CELL_WIDE_SPACER: u16 = 1 << 9;
pub const THYRA_CELL_HIDDEN: u16 = 1 << 10;
pub const THYRA_CELL_HAS_BG: u16 = 1 << 11;

/// Colors packed as 0xAARRGGBB.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct ThyraTermPalette {
    pub fg: u32,
    pub bg: u32,
    pub cursor: u32,
    pub ansi: [u32; 16],
}

impl Default for ThyraTermPalette {
    fn default() -> Self {
        // Catppuccin Mocha terminal palette.
        Self {
            fg: 0xffcdd6f4,
            bg: 0xff1e1e2e,
            cursor: 0xfff5e0dc,
            ansi: [
                0xff45475a, 0xfff38ba8, 0xffa6e3a1, 0xfff9e2af, 0xff89b4fa, 0xfff5c2e7, 0xff94e2d5,
                0xffbac2de, 0xff585b70, 0xfff38ba8, 0xffa6e3a1, 0xfff9e2af, 0xff89b4fa, 0xfff5c2e7,
                0xff94e2d5, 0xffa6adc8,
            ],
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct ThyraTermCell {
    pub utf8_offset: u32,
    pub utf8_len: u16,
    pub flags: u16,
    pub fg_argb: u32,
    pub bg_argb: u32,
    pub underline_argb: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct ThyraTermMeta {
    pub cols: u32,
    pub rows: u32,
    pub cursor_col: u32,
    pub cursor_row: u32,
    pub cursor_visible: u8,
    pub cursor_shape: u8,
    pub app_cursor: u8,
    pub bracketed_paste: u8,
    pub mouse_mode: u8,
    pub sgr_mouse: u8,
    pub alt_screen: u8,
    pub _pad: u8,
    pub cell_count: u32,
    pub utf8_bytes_needed: u32,
    pub generation: u64,
}

struct Size {
    cols: usize,
    rows: usize,
}

impl Size {
    fn new(cols: u32, rows: u32) -> Self {
        Self {
            cols: cols.clamp(2, 1000) as usize,
            rows: rows.clamp(1, 1000) as usize,
        }
    }
}

impl Dimensions for Size {
    fn total_lines(&self) -> usize {
        self.rows
    }

    fn screen_lines(&self) -> usize {
        self.rows
    }

    fn columns(&self) -> usize {
        self.cols
    }
}

struct Terminal {
    term: Term<VoidListener>,
    parser: Processor,
    palette: ThyraTermPalette,
    generation: u64,
}

impl Terminal {
    fn new(cols: u32, rows: u32) -> Self {
        let config = Config {
            scrolling_history: 2000,
            ..Config::default()
        };
        Self {
            term: Term::new(config, &Size::new(cols, rows), VoidListener),
            parser: Processor::new(),
            palette: ThyraTermPalette::default(),
            generation: 0,
        }
    }

    fn changed(&mut self) {
        self.generation = self.generation.wrapping_add(1);
    }
}

/// Creates a terminal and transfers ownership of its handle to the caller.
///
/// # Safety
///
/// The returned handle must be released once with `thyra_term_free`.
#[no_mangle]
pub unsafe extern "C" fn thyra_term_new(cols: u32, rows: u32) -> *mut c_void {
    Box::into_raw(Box::new(Terminal::new(cols, rows))).cast()
}

/// # Safety
///
/// A non-null handle must be live and unused by any other call.
#[no_mangle]
pub unsafe extern "C" fn thyra_term_free(handle: *mut c_void) {
    if !handle.is_null() {
        drop(unsafe { Box::from_raw(handle.cast::<Terminal>()) });
    }
}

/// Clears the grid and resets the parser and terminal modes.
///
/// # Safety
///
/// A non-null handle must be live and unused by any other call.
#[no_mangle]
pub unsafe extern "C" fn thyra_term_reset(handle: *mut c_void) {
    if let Some(terminal) = unsafe { handle.cast::<Terminal>().as_mut() } {
        let mut reset = Terminal::new(
            terminal.term.columns() as u32,
            terminal.term.screen_lines() as u32,
        );
        reset.palette = terminal.palette;
        reset.generation = terminal.generation;
        reset.changed();
        *terminal = reset;
    }
}

/// # Safety
///
/// A non-null handle must be live and unused by any other call.
#[no_mangle]
pub unsafe extern "C" fn thyra_term_resize(handle: *mut c_void, cols: u32, rows: u32) {
    if let Some(terminal) = unsafe { handle.cast::<Terminal>().as_mut() } {
        terminal.term.resize(Size::new(cols, rows));
        terminal.changed();
    }
}

/// # Safety
///
/// A non-null handle must be live and unused by any other call. A non-null
/// palette must point to a readable, aligned palette disjoint from the handle.
#[no_mangle]
pub unsafe extern "C" fn thyra_term_set_palette(
    handle: *mut c_void,
    palette: *const ThyraTermPalette,
) {
    if let (Some(terminal), Some(palette)) =
        unsafe { (handle.cast::<Terminal>().as_mut(), palette.as_ref()) }
    {
        terminal.palette = *palette;
        terminal.changed();
    }
}

/// # Safety
///
/// A non-null handle must be live and unused by any other call. If present,
/// the byte buffer must be readable for `len` bytes and disjoint from the handle.
#[no_mangle]
pub unsafe extern "C" fn thyra_term_feed(handle: *mut c_void, data: *const u8, len: usize) {
    if let Some(terminal) = unsafe { handle.cast::<Terminal>().as_mut() } {
        let bytes = if len == 0 {
            &[]
        } else if data.is_null() || len > isize::MAX as usize {
            return;
        } else {
            unsafe { slice::from_raw_parts(data, len) }
        };
        terminal.parser.advance(&mut terminal.term, bytes);
        terminal.changed();
    }
}

fn argb(rgb: Rgb) -> u32 {
    u32::from_be_bytes([0xff, rgb.r, rgb.g, rgb.b])
}

fn dim_argb(color: u32) -> u32 {
    let [a, r, g, b] = color.to_be_bytes();
    let dim = |channel: u8| (u16::from(channel) * 66 / 100) as u8;
    u32::from_be_bytes([a, dim(r), dim(g), dim(b)])
}

fn indexed_color(index: u8, colors: &Colors, palette: &ThyraTermPalette) -> u32 {
    if let Some(rgb) = colors[usize::from(index)] {
        return argb(rgb);
    }
    match index {
        0..=15 => palette.ansi[usize::from(index)],
        16..=231 => {
            const LEVELS: [u8; 6] = [0, 95, 135, 175, 215, 255];
            let n = usize::from(index - 16);
            u32::from_be_bytes([0xff, LEVELS[n / 36], LEVELS[n / 6 % 6], LEVELS[n % 6]])
        }
        232..=255 => {
            let gray = 8 + (index - 232) * 10;
            u32::from_be_bytes([0xff, gray, gray, gray])
        }
    }
}

fn named_color(name: NamedColor, colors: &Colors, palette: &ThyraTermPalette) -> u32 {
    if let Some(rgb) = colors[name] {
        return argb(rgb);
    }
    let index = name as usize;
    match name {
        NamedColor::Foreground => palette.fg,
        NamedColor::BrightForeground => named_color(NamedColor::Foreground, colors, palette),
        NamedColor::DimForeground => dim_argb(named_color(NamedColor::Foreground, colors, palette)),
        NamedColor::Background => palette.bg,
        NamedColor::Cursor => palette.cursor,
        _ if index < 16 => palette.ansi[index],
        _ => dim_argb(indexed_color(
            (index - NamedColor::DimBlack as usize) as u8,
            colors,
            palette,
        )),
    }
}

fn resolve_color(color: Color, dim: bool, colors: &Colors, palette: &ThyraTermPalette) -> u32 {
    match color {
        Color::Named(name) => named_color(if dim { name.to_dim() } else { name }, colors, palette),
        Color::Indexed(index @ 0..=7) if dim => colors
            [NamedColor::DimBlack as usize + usize::from(index)]
        .map_or_else(|| dim_argb(indexed_color(index, colors, palette)), argb),
        Color::Indexed(index @ 8..=15) if dim => indexed_color(index - 8, colors, palette),
        Color::Indexed(index) if dim => dim_argb(indexed_color(index, colors, palette)),
        Color::Indexed(index) => indexed_color(index, colors, palette),
        Color::Spec(rgb) if dim => dim_argb(argb(rgb)),
        Color::Spec(rgb) => argb(rgb),
    }
}

const WIDE_SPACERS: Flags = Flags::WIDE_CHAR_SPACER.union(Flags::LEADING_WIDE_CHAR_SPACER);

fn render_cell(cell: &Cell, colors: &Colors, palette: &ThyraTermPalette) -> ThyraTermCell {
    let mut flags = 0;
    for (native, abi) in [
        (Flags::BOLD, THYRA_CELL_BOLD),
        (Flags::ITALIC, THYRA_CELL_ITALIC),
        (Flags::DIM, THYRA_CELL_DIM),
        (Flags::INVERSE, THYRA_CELL_INVERSE),
        (Flags::UNDERLINE, THYRA_CELL_UNDERLINE),
        (Flags::DOUBLE_UNDERLINE, THYRA_CELL_DOUBLE_UNDERLINE),
        (Flags::UNDERCURL, THYRA_CELL_UNDERCURL),
        (Flags::STRIKEOUT, THYRA_CELL_STRIKETHROUGH),
        (Flags::WIDE_CHAR, THYRA_CELL_WIDE),
        (WIDE_SPACERS, THYRA_CELL_WIDE_SPACER),
        (Flags::HIDDEN, THYRA_CELL_HIDDEN),
    ] {
        if cell.flags.intersects(native) {
            flags |= abi;
        }
    }

    let mut fg = resolve_color(cell.fg, flags & THYRA_CELL_DIM != 0, colors, palette);
    let mut bg = resolve_color(cell.bg, false, colors, palette);
    if flags & THYRA_CELL_INVERSE != 0 {
        std::mem::swap(&mut fg, &mut bg);
    }
    if cell.bg != Color::Named(NamedColor::Background) || flags & THYRA_CELL_INVERSE != 0 {
        flags |= THYRA_CELL_HAS_BG;
    }

    ThyraTermCell {
        flags,
        fg_argb: fg,
        bg_argb: bg,
        underline_argb: cell
            .underline_color()
            .map_or(fg, |color| resolve_color(color, false, colors, palette)),
        ..ThyraTermCell::default()
    }
}

fn snapshot_chars(cell: &Cell) -> impl Iterator<Item = char> + '_ {
    let marks = cell.zerowidth().unwrap_or_default();
    let base = (!matches!(cell.c, ' ' | '\0') || !marks.is_empty()).then_some(cell.c);
    // A single cell can accumulate arbitrary combining marks. Keep the UTF-8
    // span representable in the C ABI by stopping at a scalar boundary.
    let mut length = 0;
    base.into_iter()
        .chain(marks.iter().copied())
        .take_while(move |ch| {
            length += ch.len_utf8();
            length <= usize::from(u16::MAX)
        })
}

/// Writes metadata and, when both buffers fit, a row-major cell snapshot.
/// Returns 1 for insufficient capacity, 0 on success, or -1 for invalid
/// required pointers or a snapshot larger than the ABI can represent.
///
/// # Safety
///
/// A non-null handle must be live and unused by any other call. Non-null
/// outputs must be aligned, writable for their stated sizes, and disjoint
/// from each other and the handle.
#[no_mangle]
pub unsafe extern "C" fn thyra_term_snapshot(
    handle: *mut c_void,
    out_meta: *mut ThyraTermMeta,
    cells_buf: *mut ThyraTermCell,
    cells_cap: usize,
    utf8_buf: *mut u8,
    utf8_cap: usize,
) -> i32 {
    let Some(terminal) = (unsafe { handle.cast::<Terminal>().as_ref() }) else {
        return -1;
    };
    if out_meta.is_null() {
        return -1;
    }

    let cols = terminal.term.columns();
    let rows = terminal.term.screen_lines();
    let cell_count = cols * rows;
    let bytes_needed: u64 = terminal
        .term
        .grid()
        .display_iter()
        .map(|entry| {
            snapshot_chars(entry.cell)
                .map(char::len_utf8)
                .sum::<usize>() as u64
        })
        .sum();
    let Ok(utf8_bytes_needed) = u32::try_from(bytes_needed) else {
        return -1;
    };

    let content = terminal.term.renderable_content();
    let cursor = content.cursor.point;
    let cursor_shape = match content.cursor.shape {
        CursorShape::Block => 0,
        CursorShape::Underline => 1,
        CursorShape::Beam => 2,
        CursorShape::HollowBlock => 3,
        CursorShape::Hidden => 4,
    };
    let mode = content.mode;
    let mouse_mode = if mode.contains(TermMode::MOUSE_MOTION) {
        3
    } else if mode.contains(TermMode::MOUSE_DRAG) {
        2
    } else if mode.contains(TermMode::MOUSE_REPORT_CLICK) {
        1
    } else {
        0
    };
    unsafe {
        out_meta.write(ThyraTermMeta {
            cols: cols as u32,
            rows: rows as u32,
            cursor_col: cursor.column.0 as u32,
            cursor_row: cursor.line.0 as u32,
            cursor_visible: u8::from(cursor_shape != 4),
            cursor_shape,
            app_cursor: u8::from(mode.contains(TermMode::APP_CURSOR)),
            bracketed_paste: u8::from(mode.contains(TermMode::BRACKETED_PASTE)),
            mouse_mode,
            sgr_mouse: u8::from(mode.contains(TermMode::SGR_MOUSE)),
            alt_screen: u8::from(mode.contains(TermMode::ALT_SCREEN)),
            _pad: 0,
            cell_count: cell_count as u32,
            utf8_bytes_needed,
            generation: terminal.generation,
        });
    }

    if cells_cap < cell_count
        || cells_buf.is_null()
        || utf8_cap < utf8_bytes_needed as usize
        || (utf8_bytes_needed != 0 && utf8_buf.is_null())
    {
        return 1;
    }

    let mut offset = 0;
    for (i, entry) in content.display_iter.enumerate() {
        let mut cell = render_cell(entry.cell, content.colors, &terminal.palette);
        cell.utf8_offset = offset as u32;
        for ch in snapshot_chars(entry.cell) {
            let mut encoded = [0; 4];
            let bytes = ch.encode_utf8(&mut encoded).as_bytes();
            unsafe {
                ptr::copy_nonoverlapping(bytes.as_ptr(), utf8_buf.add(offset), bytes.len());
            }
            offset += bytes.len();
        }
        cell.utf8_len = (offset - cell.utf8_offset as usize) as u16;
        unsafe { cells_buf.add(i).write(cell) };
    }
    0
}

/// Extracts an inclusive selection as UTF-8 with CRLF line endings.
/// Returns the byte count, or its negation when the buffer is too small.
///
/// # Safety
///
/// A non-null handle must be live and unused by any other call. A non-null
/// output must be writable for `out_cap` bytes and disjoint from the handle.
#[no_mangle]
pub unsafe extern "C" fn thyra_term_extract_text(
    handle: *mut c_void,
    start_col: u32,
    start_row: u32,
    end_col: u32,
    end_row: u32,
    out_buf: *mut u8,
    out_cap: usize,
) -> i32 {
    let Some(terminal) = (unsafe { handle.cast::<Terminal>().as_ref() }) else {
        return -1;
    };
    let grid = terminal.term.grid();
    let last_row = grid.screen_lines() as u32 - 1;
    let last_col = grid.columns() as u32 - 1;
    let mut start = (start_row.min(last_row), start_col.min(last_col));
    let mut end = (end_row.min(last_row), end_col.min(last_col));
    if start > end {
        std::mem::swap(&mut start, &mut end);
    }

    let mut text = String::new();
    for row in start.0..=end.0 {
        if row != start.0 {
            text.push_str("\r\n");
        }
        let row_start = text.len();
        let first = if row == start.0 { start.1 } else { 0 } as usize;
        let last = if row == end.0 { end.1 } else { last_col } as usize;
        let cells = &grid[Line(row as i32)][..];
        for cell in &cells[first..=last] {
            if !cell.flags.intersects(WIDE_SPACERS) {
                text.push(if cell.c == '\0' { ' ' } else { cell.c });
                if let Some(marks) = cell.zerowidth() {
                    text.extend(marks.iter().copied());
                }
            }
        }
        let trimmed = text[row_start..].trim_end_matches(' ').len();
        text.truncate(row_start + trimmed);
    }

    let Ok(needed) = i32::try_from(text.len()) else {
        return -1;
    };
    if needed != 0 {
        if text.len() > out_cap || out_buf.is_null() {
            return -needed;
        }
        unsafe { ptr::copy_nonoverlapping(text.as_ptr(), out_buf, text.len()) };
    }
    needed
}

/// Returns a static NUL-terminated string identifying the terminal engine.
///
/// # Safety
///
/// The returned string is read-only and must not be freed.
#[no_mangle]
pub unsafe extern "C" fn thyra_term_version() -> *const u8 {
    c"alacritty_terminal 0.25.1".as_ptr().cast()
}

#[cfg(test)]
mod tests {
    use std::{
        ffi::CStr,
        mem::{offset_of, size_of},
        ptr,
    };

    use super::*;

    struct TestTerminal(*mut c_void);

    impl TestTerminal {
        fn new(cols: u32, rows: u32) -> Self {
            let handle = unsafe { thyra_term_new(cols, rows) };
            assert!(!handle.is_null());
            Self(handle)
        }

        fn feed(&self, data: impl AsRef<[u8]>) {
            let bytes = data.as_ref();
            unsafe { thyra_term_feed(self.0, bytes.as_ptr(), bytes.len()) };
        }

        fn metadata(&self) -> ThyraTermMeta {
            let mut meta = ThyraTermMeta::default();
            assert_eq!(
                unsafe {
                    thyra_term_snapshot(self.0, &mut meta, ptr::null_mut(), 0, ptr::null_mut(), 0)
                },
                1
            );
            meta
        }

        fn snapshot(&self) -> Snapshot {
            let mut meta = self.metadata();
            let mut cells = vec![ThyraTermCell::default(); meta.cell_count as usize];
            let mut text = vec![0; meta.utf8_bytes_needed as usize];
            assert_eq!(
                unsafe {
                    thyra_term_snapshot(
                        self.0,
                        &mut meta,
                        cells.as_mut_ptr(),
                        cells.len(),
                        text.as_mut_ptr(),
                        text.len(),
                    )
                },
                0
            );
            Snapshot { meta, cells, text }
        }

        fn extract(&self, start: (u32, u32), end: (u32, u32)) -> String {
            let out = |buffer, cap| unsafe {
                thyra_term_extract_text(self.0, start.0, start.1, end.0, end.1, buffer, cap)
            };
            let needed = -out(ptr::null_mut(), 0);
            assert!(needed >= 0);
            let mut text = vec![0; needed as usize];
            assert_eq!(out(text.as_mut_ptr(), text.len()), needed);
            String::from_utf8(text).unwrap()
        }
    }

    impl Drop for TestTerminal {
        fn drop(&mut self) {
            unsafe { thyra_term_free(self.0) };
        }
    }

    struct Snapshot {
        meta: ThyraTermMeta,
        cells: Vec<ThyraTermCell>,
        text: Vec<u8>,
    }

    impl Snapshot {
        fn text_at(&self, index: usize) -> &str {
            let cell = &self.cells[index];
            let start = cell.utf8_offset as usize;
            let end = start + cell.utf8_len as usize;
            std::str::from_utf8(&self.text[start..end]).unwrap()
        }
    }

    #[test]
    fn c_abi_sizes_and_offsets() {
        assert_eq!(size_of::<ThyraTermPalette>(), 76);
        assert_eq!(size_of::<ThyraTermCell>(), 20);
        assert_eq!(size_of::<ThyraTermMeta>(), 40);
        assert_eq!(offset_of!(ThyraTermPalette, ansi), 12);
        assert_eq!(offset_of!(ThyraTermCell, flags), 6);
        assert_eq!(offset_of!(ThyraTermCell, underline_argb), 16);
        assert_eq!(offset_of!(ThyraTermMeta, cell_count), 24);
        assert_eq!(offset_of!(ThyraTermMeta, utf8_bytes_needed), 28);
        assert_eq!(offset_of!(ThyraTermMeta, generation), 32);
    }

    #[test]
    fn version_identifies_engine() {
        let version = unsafe { CStr::from_ptr(thyra_term_version().cast()) };
        assert_eq!(version.to_bytes(), b"alacritty_terminal 0.25.1");
    }

    #[test]
    fn ascii_text_and_cursor_position() {
        let term = TestTerminal::new(8, 3);
        term.feed(b"Hi X\r\nY");
        let snapshot = term.snapshot();
        assert_eq!((snapshot.meta.cols, snapshot.meta.rows), (8, 3));
        assert_eq!((snapshot.meta.cursor_col, snapshot.meta.cursor_row), (1, 1));
        assert_eq!(
            (snapshot.meta.cursor_visible, snapshot.meta.cursor_shape),
            (1, 0)
        );
        assert_eq!(snapshot.meta.generation, 1);
        assert_eq!(snapshot.text, b"HiXY");
        assert_eq!(snapshot.text_at(2), "");
        assert_eq!(snapshot.text_at(3), "X");
        assert_eq!(snapshot.text_at(8), "Y");
        assert_eq!(snapshot.cells[8].flags, 0);
    }

    #[test]
    fn truecolor_and_xterm_colors() {
        let term = TestTerminal::new(8, 2);
        term.feed(
            b"\x1b[38;2;12;34;56;48;2;78;90;123mA\x1b[0;38;5;208mB\x1b[38;5;232mC\x1b[38;5;255mD",
        );
        let snapshot = term.snapshot();
        let cells = &snapshot.cells;
        assert_eq!(cells[0].fg_argb, 0xff0c2238);
        assert_eq!(cells[0].bg_argb, 0xff4e5a7b);
        assert_eq!(cells[0].flags, THYRA_CELL_HAS_BG);
        assert_eq!(cells[1].fg_argb, 0xffff8700);
        assert_eq!(cells[1].flags, 0);
        assert_eq!(cells[2].fg_argb, 0xff080808);
        assert_eq!(cells[3].fg_argb, 0xffeeeeee);
    }

    #[test]
    fn palette_and_osc_overrides() {
        let term = TestTerminal::new(8, 2);
        let mut palette = ThyraTermPalette {
            fg: 0xff112233,
            bg: 0x80223344,
            ..ThyraTermPalette::default()
        };
        palette.ansi[1] = 0xff334455;
        unsafe { thyra_term_set_palette(term.0, &palette) };
        term.feed(b"D\x1b[31mN\x1b[38;5;1mI\x1b[38;5;208mC\x1b[41mB");
        let snapshot = term.snapshot();
        assert_eq!(snapshot.meta.generation, 2);
        assert_eq!(snapshot.cells[0].fg_argb, palette.fg);
        assert_eq!(snapshot.cells[0].bg_argb, palette.bg);
        assert_eq!(snapshot.cells[0].flags, 0);
        assert_eq!(snapshot.cells[1].fg_argb, palette.ansi[1]);
        assert_eq!(snapshot.cells[2].fg_argb, palette.ansi[1]);

        term.feed(b"\x1b]4;1;#123456;208;#abcdef\x07\x1b]10;#102030\x1b\\\x1b]11;#405060\x07");
        let overridden = term.snapshot();
        assert_eq!(overridden.cells[0].fg_argb, 0xff102030);
        assert_eq!(overridden.cells[0].bg_argb, 0xff405060);
        assert_eq!(overridden.cells[0].flags, 0);
        assert_eq!(overridden.cells[1].fg_argb, 0xff123456);
        assert_eq!(overridden.cells[2].fg_argb, 0xff123456);
        assert_eq!(overridden.cells[3].fg_argb, 0xffabcdef);
        assert_eq!(overridden.cells[4].bg_argb, 0xff123456);
        assert_eq!(overridden.cells[4].flags, THYRA_CELL_HAS_BG);

        term.feed(b"\x1b]104;1;208\x07\x1b]110\x07\x1b]111\x07");
        let restored = term.snapshot();
        assert_eq!(restored.cells[0].fg_argb, palette.fg);
        assert_eq!(restored.cells[0].bg_argb, palette.bg);
        assert_eq!(restored.cells[1].fg_argb, palette.ansi[1]);
        assert_eq!(restored.cells[3].fg_argb, 0xffff8700);
    }

    #[test]
    fn styles_and_underline_color() {
        let term = TestTerminal::new(10, 2);
        term.feed(
            b"\x1b[1;3;4;9mA\x1b[0;2;38;2;100;200;50mB\x1b[0;7mC\x1b[0;4:2mD\x1b[0;4:3;58:2::10:20:30mE\x1b[0;8mF\x1b[0;2;31mG",
        );
        let palette = ThyraTermPalette::default();
        let snapshot = term.snapshot();
        let cells = &snapshot.cells;
        assert_eq!(
            cells[0].flags,
            THYRA_CELL_BOLD | THYRA_CELL_ITALIC | THYRA_CELL_UNDERLINE | THYRA_CELL_STRIKETHROUGH
        );
        assert_eq!(cells[0].underline_argb, cells[0].fg_argb);
        assert_eq!(cells[1].flags, THYRA_CELL_DIM);
        assert_eq!(cells[1].fg_argb, 0xff428421);
        assert_eq!(cells[2].flags, THYRA_CELL_INVERSE | THYRA_CELL_HAS_BG);
        assert_eq!(
            (cells[2].fg_argb, cells[2].bg_argb),
            (palette.bg, palette.fg)
        );
        assert_eq!(cells[3].flags, THYRA_CELL_DOUBLE_UNDERLINE);
        assert_eq!(cells[4].flags, THYRA_CELL_UNDERCURL);
        assert_eq!(cells[4].underline_argb, 0xff0a141e);
        assert_eq!(cells[5].flags, THYRA_CELL_HIDDEN);
        assert_eq!(cells[6].flags, THYRA_CELL_DIM);
        assert_eq!(cells[6].fg_argb, dim_argb(palette.ansi[1]));
    }

    #[test]
    fn cjk_width_and_combining_text_across_feeds() {
        let term = TestTerminal::new(8, 2);
        let bytes = "中文e\u{301} \u{308}".as_bytes();
        term.feed(&bytes[..2]);
        term.feed(&bytes[2..]);
        let snapshot = term.snapshot();
        assert_eq!(snapshot.text_at(0), "中");
        assert_eq!(snapshot.text_at(1), "");
        assert_eq!(snapshot.text_at(2), "文");
        assert_eq!(snapshot.text_at(3), "");
        assert_eq!(snapshot.text_at(4), "e\u{301}");
        assert_eq!(snapshot.text_at(5), " \u{308}");
        assert_eq!(snapshot.meta.cursor_col, 6);
        for col in [0, 2] {
            assert_eq!(snapshot.cells[col].flags, THYRA_CELL_WIDE);
            assert_eq!(snapshot.cells[col + 1].flags, THYRA_CELL_WIDE_SPACER);
        }
    }

    #[test]
    fn snapshot_keeps_long_combining_runs_in_range() {
        let term = TestTerminal::new(4, 1);
        let text = format!("é{}Z", "\u{301}".repeat(33_000));
        term.feed(text.as_bytes());
        let snapshot = term.snapshot();
        assert_eq!(snapshot.cells[0].utf8_len, u16::MAX - 1);
        assert_eq!(snapshot.text_at(0), &text[..usize::from(u16::MAX - 1)]);
        assert_eq!(snapshot.text_at(1), "Z");
        assert_eq!(term.extract((0, 0), (1, 0)), text);
    }

    #[test]
    fn dec_modes_and_alternate_grid() {
        let term = TestTerminal::new(8, 2);
        term.feed(b"main\x1b[?2004h\x1b[?1000h\x1b[?1006h\x1b[?1h\x1b[?25l\x1b[?1049h");
        term.feed(b"alt");
        let snapshot = term.snapshot();
        let meta = snapshot.meta;
        assert_eq!(snapshot.text, b"alt");
        assert_eq!(
            (meta.bracketed_paste, meta.app_cursor, meta.alt_screen),
            (1, 1, 1)
        );
        assert_eq!((meta.mouse_mode, meta.sgr_mouse), (1, 1));
        assert_eq!((meta.cursor_visible, meta.cursor_shape), (0, 4));
        term.feed(b"\x1b[?1002h");
        assert_eq!(term.metadata().mouse_mode, 2);
        term.feed(b"\x1b[?1003h");
        assert_eq!(term.metadata().mouse_mode, 3);
        term.feed(b"\x1b[?1003l\x1b[?1049l\x1b[?25h\x1b[?1006l\x1b[?2004l\x1b[?1l");
        let restored = term.snapshot();
        assert_eq!(restored.text, b"main");
        let meta = restored.meta;
        assert_eq!(
            (meta.bracketed_paste, meta.app_cursor, meta.alt_screen),
            (0, 0, 0)
        );
        assert_eq!((meta.mouse_mode, meta.sgr_mouse), (0, 0));
        assert_eq!((meta.cursor_visible, meta.cursor_shape), (1, 0));
    }

    #[test]
    fn dec_cursor_shape() {
        let term = TestTerminal::new(8, 2);
        for (sequence, shape) in [(b"\x1b[4 q", 1), (b"\x1b[6 q", 2), (b"\x1b[2 q", 0)] {
            term.feed(sequence);
            assert_eq!(term.metadata().cursor_shape, shape);
            assert_eq!(term.metadata().cursor_visible, 1);
        }
    }

    #[test]
    fn full_repaint_and_row_update() {
        let term = TestTerminal::new(10, 3);
        term.feed(b"stale\x1b[3;1Hstale");
        term.feed(
            b"\x1b[0m\x1b[H\x1b[2J\x1b[?7l\x1b[1;1Htitle\x1b[2;1H\x1b[32mold status\x1b[3;1Hfooter",
        );
        assert_eq!(
            term.extract((0, 0), (9, 2)),
            "title\r\nold status\r\nfooter"
        );
        term.feed(b"\x1b[2;1H\x1b[0m\x1b[2K\x1b[31mnew\x1b[0m\x1b[1;3H");
        let snapshot = term.snapshot();
        assert_eq!((snapshot.meta.cursor_col, snapshot.meta.cursor_row), (2, 0));
        assert_eq!(
            snapshot.cells[10].fg_argb,
            ThyraTermPalette::default().ansi[1]
        );
        assert_eq!(snapshot.text_at(13), "");
        assert_eq!(term.extract((0, 0), (9, 2)), "title\r\nnew\r\nfooter");
    }

    #[test]
    fn snapshot_returns_exact_sizes_and_retries() {
        let term = TestTerminal::new(4, 2);
        term.feed("A中é");
        let mut meta = ThyraTermMeta::default();
        let mut cells = [ThyraTermCell {
            flags: u16::MAX,
            ..Default::default()
        }; 8];
        let mut text = [0xff; 6];
        for (cell_cap, text_cap) in [(7, 6), (8, 5)] {
            assert_eq!(
                unsafe {
                    thyra_term_snapshot(
                        term.0,
                        &mut meta,
                        cells.as_mut_ptr(),
                        cell_cap,
                        text.as_mut_ptr(),
                        text_cap,
                    )
                },
                1
            );
            assert_eq!((meta.cell_count, meta.utf8_bytes_needed), (8, 6));
            assert_eq!(cells[0].flags, u16::MAX);
            assert_eq!(text, [0xff; 6]);
        }
        assert_eq!(
            unsafe {
                thyra_term_snapshot(
                    term.0,
                    &mut meta,
                    cells.as_mut_ptr(),
                    cells.len(),
                    text.as_mut_ptr(),
                    text.len(),
                )
            },
            0
        );
        assert_eq!(&text, "A中é".as_bytes());
        assert_eq!((cells[1].utf8_offset, cells[1].utf8_len), (1, 3));
        assert_eq!((cells[2].utf8_offset, cells[2].utf8_len), (4, 0));
        assert_eq!((cells[3].utf8_offset, cells[3].utf8_len), (4, 2));
    }

    #[test]
    fn extract_single_and_multi_line_with_wide_cells() {
        let term = TestTerminal::new(10, 3);
        term.feed("a中文 b\r\ne\u{301}  z\r\nend");
        assert_eq!(term.extract((1, 0), (4, 0)), "中文");
        assert_eq!(term.extract((2, 0), (4, 0)), "文");
        assert_eq!(term.extract((3, 1), (1, 0)), "中文 b\r\ne\u{301}  z");
        assert_eq!(term.extract((99, 99), (0, 1)), "e\u{301}  z\r\nend");
        assert_eq!(term.extract((2, 0), (2, 0)), "");
        let mut short = [0xff; 5];
        assert_eq!(
            unsafe { thyra_term_extract_text(term.0, 1, 0, 4, 0, short.as_mut_ptr(), short.len()) },
            -6
        );
        assert_eq!(short, [0xff; 5]);
    }

    #[test]
    fn wrapped_wide_placeholder_is_a_spacer() {
        let term = TestTerminal::new(3, 2);
        term.feed("ab中");
        let snapshot = term.snapshot();
        assert_eq!(snapshot.cells[2].flags, THYRA_CELL_WIDE_SPACER);
        assert_eq!(snapshot.cells[3].flags, THYRA_CELL_WIDE);
        assert_eq!(term.extract((0, 0), (2, 1)), "ab\r\n中");
    }

    #[test]
    fn reset_and_resize_preserve_palette_and_increment_generation() {
        let term = TestTerminal::new(0, 0);
        let meta = term.metadata();
        assert_eq!((meta.cols, meta.rows, meta.generation), (2, 1, 0));
        unsafe { thyra_term_resize(term.0, u32::MAX, u32::MAX) };
        let meta = term.metadata();
        assert_eq!((meta.cols, meta.rows, meta.generation), (1000, 1000, 1));
        unsafe { thyra_term_resize(term.0, 4, 2) };
        term.feed(b"a\x1b[?1049h\x1b[?25l\x1b[");
        let palette = ThyraTermPalette {
            fg: 0xff336699,
            ..ThyraTermPalette::default()
        };
        unsafe {
            thyra_term_set_palette(term.0, &palette);
            thyra_term_reset(term.0);
        }
        let reset = term.snapshot();
        assert!(reset.text.is_empty());
        assert_eq!(
            (reset.meta.cols, reset.meta.rows, reset.meta.generation),
            (4, 2, 5)
        );
        assert_eq!((reset.meta.alt_screen, reset.meta.cursor_visible), (0, 1));
        assert_eq!(reset.cells[0].fg_argb, palette.fg);
        term.feed(b"Z");
        assert_eq!(term.snapshot().text, b"Z");
    }

    #[test]
    fn null_arguments_and_empty_snapshot_text() {
        let term = TestTerminal::new(2, 1);
        let mut meta = ThyraTermMeta::default();
        let mut cells = [ThyraTermCell::default(); 2];
        unsafe {
            thyra_term_free(ptr::null_mut());
            thyra_term_reset(ptr::null_mut());
            thyra_term_resize(ptr::null_mut(), 2, 1);
            thyra_term_set_palette(term.0, ptr::null());
            thyra_term_feed(term.0, ptr::null(), 1);
            assert_eq!(
                thyra_term_snapshot(
                    ptr::null_mut(),
                    &mut meta,
                    ptr::null_mut(),
                    0,
                    ptr::null_mut(),
                    0
                ),
                -1
            );
            assert_eq!(
                thyra_term_snapshot(
                    term.0,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    0,
                    ptr::null_mut(),
                    0
                ),
                -1
            );
            assert_eq!(
                thyra_term_snapshot(
                    term.0,
                    &mut meta,
                    cells.as_mut_ptr(),
                    cells.len(),
                    ptr::null_mut(),
                    0
                ),
                0
            );
            assert_eq!(
                thyra_term_extract_text(ptr::null_mut(), 0, 0, 0, 0, ptr::null_mut(), 0),
                -1
            );
        }
        assert_eq!(meta.generation, 0);
        assert_eq!(meta.utf8_bytes_needed, 0);
    }
}
