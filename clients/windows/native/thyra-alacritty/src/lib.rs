//! C ABI for the Alacritty terminal grid and ANSI parser.
//!
//! Callers must serialize operations on each handle, including destruction.
//! Buffers remain owned by the caller, and no buffer pointer is retained.

use std::{
    ffi::c_void,
    mem::size_of,
    panic::{catch_unwind, AssertUnwindSafe},
    ptr, slice,
};

use alacritty_terminal::{
    event::VoidListener,
    grid::Dimensions,
    index::Line,
    term::{
        cell::{Cell, Flags},
        color::{Colors, COUNT as COLOR_COUNT},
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
pub const THYRA_CELL_DOTTED_UNDERLINE: u16 = 1 << 12;
pub const THYRA_CELL_DASHED_UNDERLINE: u16 = 1 << 13;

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
    palette: PaletteTable,
    generation: u64,
    frame: FrameCache,
}

struct FrameCache {
    utf8_bytes: Option<u64>,
    row_hashes: Vec<u64>,
    colors: PaletteTable,
}

impl Terminal {
    fn new(cols: u32, rows: u32) -> Self {
        let config = Config {
            scrolling_history: 0,
            ..Config::default()
        };
        let size = Size::new(cols, rows);
        let palette = PaletteTable::new(&ThyraTermPalette::default());
        Self {
            term: Term::new(config, &size, VoidListener),
            parser: Processor::new(),
            palette,
            generation: 0,
            frame: FrameCache {
                utf8_bytes: None,
                row_hashes: vec![0; size.rows],
                colors: palette,
            },
        }
    }

    fn changed(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.frame.utf8_bytes = None;
    }

    fn prepare_frame(&mut self) {
        if self.frame.utf8_bytes.is_some() {
            return;
        }

        let colors = self.palette.with_overrides(self.term.colors());
        // Include global colors, including the cursor and unused palette entries.
        let seed = colors
            .0
            .iter()
            .fold(0, |hash, &color| mix(hash, color as u64));
        let grid = self.term.grid();
        assert_eq!(self.frame.row_hashes.len(), grid.screen_lines());
        let mut total = 0;
        for (row, row_hash) in self.frame.row_hashes.iter_mut().enumerate() {
            let mut hash = seed;
            let cells = &grid[Line(row as i32)][..];
            assert_eq!(cells.len(), grid.columns());
            for cell in cells {
                let marks = cell.zerowidth().unwrap_or_default();
                let visual = render_cell(cell, &colors);
                hash = mix(hash, (u64::from(visual.flags) << 32) | u64::from(cell.c));
                hash = mix(
                    hash,
                    (u64::from(visual.fg_argb) << 32) | u64::from(visual.bg_argb),
                );
                hash = mix(hash, u64::from(visual.underline_argb));
                let mut len = snapshot_base(cell.c, marks).map_or(0, char::len_utf8);
                let mut snapshot_len = len;
                for &mark in marks {
                    hash = mix(hash, u64::from(mark));
                    if len <= usize::from(u16::MAX) {
                        len += mark.len_utf8();
                        if len <= usize::from(u16::MAX) {
                            snapshot_len = len;
                        }
                    }
                }
                if !marks.is_empty() {
                    // Separate marks from the following cell's fields.
                    hash = mix(hash, marks.len() as u64);
                }
                total += snapshot_len as u64;
            }
            *row_hash = hash;
        }
        self.frame.colors = colors;
        self.frame.utf8_bytes = Some(total);
    }
}

// FxHash-style mixing of fixed-width words, independent of native byte order.
#[inline]
fn mix(hash: u64, word: u64) -> u64 {
    (hash.rotate_left(5) ^ word).wrapping_mul(0x517cc1b727220a95)
}

fn ffi<T>(fallback: T, operation: impl FnOnce() -> T) -> T {
    match catch_unwind(AssertUnwindSafe(operation)) {
        Ok(value) => value,
        Err(payload) => {
            // A custom panic payload may itself panic when dropped.
            if let Err(payload) = catch_unwind(AssertUnwindSafe(|| drop(payload))) {
                std::mem::forget(payload);
            }
            fallback
        }
    }
}

fn buffer_fits<T>(buffer: *const T, capacity: usize) -> bool {
    !buffer.is_null() && buffer.is_aligned() && capacity <= isize::MAX as usize / size_of::<T>()
}

unsafe fn terminal_mut<'a>(handle: *mut c_void) -> Option<&'a mut Terminal> {
    let handle = handle.cast::<Terminal>();
    if !buffer_fits(handle, 1) {
        return None;
    }
    // Live, exclusive ownership for this call is the caller's responsibility.
    unsafe { handle.as_mut() }
}

/// Creates a terminal and transfers ownership of its handle to the caller.
///
/// # Safety
///
/// The returned handle must be released once with `thyra_term_free`.
#[no_mangle]
pub unsafe extern "C" fn thyra_term_new(cols: u32, rows: u32) -> *mut c_void {
    ffi(ptr::null_mut(), || {
        Box::into_raw(Box::new(Terminal::new(cols, rows))).cast()
    })
}

/// # Safety
///
/// A non-null handle must be live and unused by any other call.
#[no_mangle]
pub unsafe extern "C" fn thyra_term_free(handle: *mut c_void) {
    ffi((), || {
        let handle = handle.cast::<Terminal>();
        if buffer_fits(handle, 1) {
            drop(unsafe { Box::from_raw(handle) });
        }
    });
}

/// Clears the grid and resets the parser and terminal modes.
///
/// # Safety
///
/// A non-null handle must be live and unused by any other call.
#[no_mangle]
pub unsafe extern "C" fn thyra_term_reset(handle: *mut c_void) {
    ffi((), || {
        if let Some(terminal) = unsafe { terminal_mut(handle) } {
            let mut reset = Terminal::new(
                terminal.term.columns() as u32,
                terminal.term.screen_lines() as u32,
            );
            reset.palette = terminal.palette;
            reset.generation = terminal.generation;
            reset.changed();
            *terminal = reset;
        }
    });
}

/// # Safety
///
/// A non-null handle must be live and unused by any other call.
#[no_mangle]
pub unsafe extern "C" fn thyra_term_resize(handle: *mut c_void, cols: u32, rows: u32) {
    ffi((), || {
        if let Some(terminal) = unsafe { terminal_mut(handle) } {
            let size = Size::new(cols, rows);
            if size.cols == terminal.term.columns() && size.rows == terminal.term.screen_lines() {
                return;
            }
            terminal.changed();
            terminal
                .frame
                .row_hashes
                .reserve(size.rows.saturating_sub(terminal.frame.row_hashes.len()));
            terminal.term.resize(size);
            terminal
                .frame
                .row_hashes
                .resize(terminal.term.screen_lines(), 0);
        }
    });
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
    ffi((), || {
        if buffer_fits(palette, 1) {
            if let Some(terminal) = unsafe { terminal_mut(handle) } {
                terminal.palette = PaletteTable::new(unsafe { &*palette });
                terminal.changed();
            }
        }
    });
}

/// # Safety
///
/// A non-null handle must be live and unused by any other call. If present,
/// the byte buffer must be readable for `len` bytes and disjoint from the handle.
#[no_mangle]
pub unsafe extern "C" fn thyra_term_feed(handle: *mut c_void, data: *const u8, len: usize) {
    if len == 0 || !buffer_fits(data, len) {
        return;
    }
    ffi((), || {
        if let Some(terminal) = unsafe { terminal_mut(handle) } {
            let bytes = unsafe { slice::from_raw_parts(data, len) };
            terminal.changed();
            terminal.parser.advance(&mut terminal.term, bytes);
        }
    });
}

fn argb(rgb: Rgb) -> u32 {
    u32::from_be_bytes([0xff, rgb.r, rgb.g, rgb.b])
}

fn dim_argb(color: u32) -> u32 {
    let [a, r, g, b] = color.to_be_bytes();
    let dim = |channel: u8| (u16::from(channel) * 66 / 100) as u8;
    u32::from_be_bytes([a, dim(r), dim(g), dim(b)])
}

#[derive(Clone, Copy)]
struct PaletteTable([u32; COLOR_COUNT]);

impl PaletteTable {
    fn new(palette: &ThyraTermPalette) -> Self {
        const LEVELS: [u8; 6] = [0, 95, 135, 175, 215, 255];
        let mut colors = [0; COLOR_COUNT];
        colors[..16].copy_from_slice(&palette.ansi);
        for (n, color) in colors[16..232].iter_mut().enumerate() {
            *color = u32::from_be_bytes([0xff, LEVELS[n / 36], LEVELS[n / 6 % 6], LEVELS[n % 6]]);
        }
        for (n, color) in colors[232..256].iter_mut().enumerate() {
            let gray = 8 + n as u8 * 10;
            *color = u32::from_be_bytes([0xff, gray, gray, gray]);
        }
        colors[NamedColor::Foreground as usize] = palette.fg;
        colors[NamedColor::Background as usize] = palette.bg;
        colors[NamedColor::Cursor as usize] = palette.cursor;
        Self(colors).with_overrides(&Colors::default())
    }

    fn with_overrides(mut self, overrides: &Colors) -> Self {
        let dim_start = NamedColor::DimBlack as usize;
        for (i, color) in self.0[..dim_start].iter_mut().enumerate() {
            if let Some(rgb) = overrides[i] {
                *color = argb(rgb);
            }
        }
        for i in 0..8 {
            self.0[dim_start + i] =
                overrides[dim_start + i].map_or_else(|| dim_argb(self.0[i]), argb);
        }
        let fg = self.0[NamedColor::Foreground as usize];
        self.0[NamedColor::BrightForeground as usize] =
            overrides[NamedColor::BrightForeground].map_or(fg, argb);
        self.0[NamedColor::DimForeground as usize] =
            overrides[NamedColor::DimForeground].map_or_else(|| dim_argb(fg), argb);
        self
    }

    #[inline]
    fn resolve(&self, color: Color, dim: bool) -> u32 {
        match color {
            Color::Named(name) => self.0[if dim { name.to_dim() } else { name } as usize],
            Color::Indexed(index @ 0..=7) if dim => {
                self.0[NamedColor::DimBlack as usize + usize::from(index)]
            }
            Color::Indexed(index @ 8..=15) if dim => self.0[usize::from(index - 8)],
            Color::Indexed(index) if dim => dim_argb(self.0[usize::from(index)]),
            Color::Indexed(index) => self.0[usize::from(index)],
            Color::Spec(rgb) if dim => dim_argb(argb(rgb)),
            Color::Spec(rgb) => argb(rgb),
        }
    }
}

const WIDE_SPACERS: Flags = Flags::WIDE_CHAR_SPACER.union(Flags::LEADING_WIDE_CHAR_SPACER);

const CELL_FLAG_MAP: [(Flags, u16); 13] = [
    (Flags::BOLD, THYRA_CELL_BOLD),
    (Flags::ITALIC, THYRA_CELL_ITALIC),
    (Flags::DIM, THYRA_CELL_DIM),
    (Flags::INVERSE, THYRA_CELL_INVERSE),
    (Flags::UNDERLINE, THYRA_CELL_UNDERLINE),
    (Flags::DOUBLE_UNDERLINE, THYRA_CELL_DOUBLE_UNDERLINE),
    (Flags::UNDERCURL, THYRA_CELL_UNDERCURL),
    (Flags::DOTTED_UNDERLINE, THYRA_CELL_DOTTED_UNDERLINE),
    (Flags::DASHED_UNDERLINE, THYRA_CELL_DASHED_UNDERLINE),
    (Flags::STRIKEOUT, THYRA_CELL_STRIKETHROUGH),
    (Flags::WIDE_CHAR, THYRA_CELL_WIDE),
    (WIDE_SPACERS, THYRA_CELL_WIDE_SPACER),
    (Flags::HIDDEN, THYRA_CELL_HIDDEN),
];

const fn flag_table(shift: usize) -> [u16; 256] {
    let mut table = [0; 256];
    let mut byte = 0;
    while byte < table.len() {
        let bits = (byte as u16) << shift;
        let mut index = 0;
        while index < CELL_FLAG_MAP.len() {
            let (native, abi) = CELL_FLAG_MAP[index];
            if bits & native.bits() != 0 {
                table[byte] |= abi;
            }
            index += 1;
        }
        byte += 1;
    }
    table
}

// Translate the ABI flags with two small lookups in the per-cell hot path.
static LOW_FLAGS: [u16; 256] = flag_table(0);
static HIGH_FLAGS: [u16; 256] = flag_table(8);

#[inline]
fn render_cell(cell: &Cell, colors: &PaletteTable) -> ThyraTermCell {
    let [low, high] = cell.flags.bits().to_le_bytes();
    let mut flags = LOW_FLAGS[usize::from(low)] | HIGH_FLAGS[usize::from(high)];
    let mut fg = colors.resolve(cell.fg, flags & THYRA_CELL_DIM != 0);
    let mut bg = colors.resolve(cell.bg, false);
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
            .map_or(fg, |color| colors.resolve(color, false)),
        ..ThyraTermCell::default()
    }
}

#[inline]
fn snapshot_base(base: char, marks: &[char]) -> Option<char> {
    (!matches!(base, ' ' | '\0') || !marks.is_empty()).then_some(base)
}

#[inline]
unsafe fn write_char(ch: char, out: *mut u8) {
    if ch.is_ascii() {
        unsafe { out.write(ch as u8) };
    } else {
        let mut encoded = [0; 4];
        let bytes = ch.encode_utf8(&mut encoded).as_bytes();
        unsafe { ptr::copy_nonoverlapping(bytes.as_ptr(), out, bytes.len()) };
    }
}

/// Returns the visible row count and writes one content hash per row. Cursor
/// position, shape, and visibility are reported separately in snapshot metadata.
/// Returns the negated row count for a missing or insufficient output buffer,
/// or -1 for an invalid handle or a panic.
///
/// # Safety
///
/// A non-null handle must be live and unused by any other call. A non-null
/// output must be aligned, writable for `capacity` hashes, and disjoint from
/// the handle.
#[no_mangle]
pub unsafe extern "C" fn thyra_term_row_hashes(
    handle: *mut c_void,
    out_hashes: *mut u64,
    capacity: usize,
) -> i32 {
    ffi(-1, || {
        let Some(terminal) = (unsafe { terminal_mut(handle) }) else {
            return -1;
        };
        let rows = terminal.term.screen_lines();
        if capacity < rows || !buffer_fits(out_hashes, capacity) {
            return -(rows as i32);
        }
        terminal.prepare_frame();
        unsafe { ptr::copy_nonoverlapping(terminal.frame.row_hashes.as_ptr(), out_hashes, rows) };
        rows as i32
    })
}

/// Returns the resolved default background in the low 32 bits and cursor color
/// in the high 32 bits. A null or invalid handle returns zero.
///
/// # Safety
///
/// A non-null handle must be live and unused by any other call.
#[no_mangle]
pub unsafe extern "C" fn thyra_term_frame_colors(handle: *mut c_void) -> u64 {
    ffi(0, || {
        let Some(terminal) = (unsafe { terminal_mut(handle) }) else {
            return 0;
        };
        terminal.prepare_frame();
        let colors = &terminal.frame.colors.0;
        u64::from(colors[NamedColor::Background as usize])
            | (u64::from(colors[NamedColor::Cursor as usize]) << 32)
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
    ffi(-1, || {
        if !buffer_fits(out_meta, 1) {
            return -1;
        }
        let Some(terminal) = (unsafe { terminal_mut(handle) }) else {
            return -1;
        };
        terminal.prepare_frame();
        unsafe { snapshot(terminal, out_meta, cells_buf, cells_cap, utf8_buf, utf8_cap) }
    })
}

// The caller has validated the handle and metadata pointer and prepared the frame.
unsafe fn snapshot(
    terminal: &Terminal,
    out_meta: *mut ThyraTermMeta,
    cells_buf: *mut ThyraTermCell,
    cells_cap: usize,
    utf8_buf: *mut u8,
    utf8_cap: usize,
) -> i32 {
    let cols = terminal.term.columns();
    let rows = terminal.term.screen_lines();
    let cell_count = cols * rows;
    let bytes_needed = terminal.frame.utf8_bytes.unwrap();
    let Ok(utf8_bytes_needed) = u32::try_from(bytes_needed) else {
        return -1;
    };

    let grid = terminal.term.grid();
    let mode = *terminal.term.mode();
    let vi_mode = mode.contains(TermMode::VI);
    let mut cursor = if vi_mode {
        terminal.term.vi_mode_cursor.point
    } else {
        grid.cursor.point
    };
    if grid[cursor].flags.contains(Flags::WIDE_CHAR_SPACER) {
        cursor.column.0 = cursor.column.0.saturating_sub(1);
    }
    let shape = if vi_mode || mode.contains(TermMode::SHOW_CURSOR) {
        terminal.term.cursor_style().shape
    } else {
        CursorShape::Hidden
    };
    let cursor_shape = match shape {
        CursorShape::Block => 0,
        CursorShape::Underline => 1,
        CursorShape::Beam => 2,
        CursorShape::HollowBlock => 3,
        CursorShape::Hidden => 4,
    };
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
        || !buffer_fits(cells_buf, cells_cap)
        || (utf8_bytes_needed != 0
            && (utf8_cap < utf8_bytes_needed as usize || !buffer_fits(utf8_buf, utf8_cap)))
    {
        return 1;
    }

    let mut offset = 0;
    for row in 0..rows {
        let row_start = row * cols;
        for (col, source) in grid[Line(row as i32)][..].iter().enumerate() {
            let mut cell = render_cell(source, &terminal.frame.colors);
            cell.utf8_offset = offset as u32;
            let marks = source.zerowidth().unwrap_or_default();
            if let Some(base) = snapshot_base(source.c, marks) {
                unsafe { write_char(base, utf8_buf.add(offset)) };
                let mut len = base.len_utf8();
                for &mark in marks {
                    let next = len + mark.len_utf8();
                    if next > usize::from(u16::MAX) {
                        break;
                    }
                    unsafe { write_char(mark, utf8_buf.add(offset + len)) };
                    len = next;
                }
                cell.utf8_len = len as u16;
                offset += len;
            }
            unsafe { cells_buf.add(row_start + col).write(cell) };
        }
    }
    debug_assert_eq!(offset, utf8_bytes_needed as usize);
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
    ffi(-1, || {
        let Some(terminal) = (unsafe { terminal_mut(handle) }) else {
            return -1;
        };
        let start = (start_row, start_col);
        let end = (end_row, end_col);
        let Some(needed) = selection_chars(terminal, start, end)
            .try_fold(0i32, |len, ch| len.checked_add(ch.len_utf8() as i32))
        else {
            return -1;
        };
        if needed == 0 {
            return 0;
        }
        if (needed as usize) > out_cap || !buffer_fits(out_buf, out_cap) {
            return -needed;
        }

        let mut offset = 0;
        for ch in selection_chars(terminal, start, end) {
            unsafe { write_char(ch, out_buf.add(offset)) };
            offset += ch.len_utf8();
        }
        needed
    })
}

fn selection_chars(
    terminal: &Terminal,
    start: (u32, u32),
    end: (u32, u32),
) -> impl Iterator<Item = char> + '_ {
    let grid = terminal.term.grid();
    let last_row = grid.screen_lines() as u32 - 1;
    let last_col = grid.columns() as u32 - 1;
    let mut start = (start.0.min(last_row), start.1.min(last_col));
    let mut end = (end.0.min(last_row), end.1.min(last_col));
    if start > end {
        std::mem::swap(&mut start, &mut end);
    }

    (start.0..=end.0).flat_map(move |row| {
        let first = if row == start.0 { start.1 } else { 0 } as usize;
        let last = if row == end.0 { end.1 } else { last_col } as usize;
        let cells = &grid[Line(row as i32)][..];
        let cells = &cells[first..=last];
        let trimmed_len = cells
            .iter()
            .rposition(|cell| {
                !cell.flags.intersects(WIDE_SPACERS)
                    && snapshot_base(cell.c, cell.zerowidth().unwrap_or_default()).is_some()
            })
            .map_or(0, |last| last + 1);
        let line_break = if row == start.0 { "" } else { "\r\n" };
        line_break.chars().chain(
            cells[..trimmed_len]
                .iter()
                .filter(|cell| !cell.flags.intersects(WIDE_SPACERS))
                .flat_map(|cell| {
                    let base = if cell.c == '\0' { ' ' } else { cell.c };
                    std::iter::once(base)
                        .chain(cell.zerowidth().unwrap_or_default().iter().copied())
                }),
        )
    })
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

        fn row_hashes(&self, rows: usize) -> Vec<u64> {
            let mut hashes = vec![0; rows];
            assert_eq!(
                unsafe { thyra_term_row_hashes(self.0, hashes.as_mut_ptr(), hashes.len()) },
                rows as i32
            );
            hashes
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
    fn dotted_and_dashed_underlines_have_distinct_flags_and_hashes() {
        let term = TestTerminal::new(8, 2);
        term.feed(b"A");
        let plain = term.row_hashes(2);
        term.feed(b"\r\x1b[4:4mA");
        let dotted = term.row_hashes(2);
        assert_ne!(plain[0], dotted[0]);
        assert_eq!(term.snapshot().cells[0].flags, THYRA_CELL_DOTTED_UNDERLINE);
        term.feed(b"\r\x1b[4:5mA");
        let dashed = term.row_hashes(2);
        assert_ne!(dotted[0], dashed[0]);
        assert_eq!(dotted[1], dashed[1]);
        assert_eq!(term.snapshot().cells[0].flags, THYRA_CELL_DASHED_UNDERLINE);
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

    #[test]
    fn hashing_distinguishes_changed_and_unchanged_rows() {
        let term = TestTerminal::new(12, 3);
        term.feed(b"top\r\nold\r\nbottom");
        let before = term.row_hashes(3);
        term.feed(b"\x1b[2;1Hnew");
        let after = term.row_hashes(3);
        assert_eq!(before[0], after[0]);
        assert_ne!(before[1], after[1]);
        assert_eq!(before[2], after[2]);

        term.feed(b"\x1b[1;1H\x1b[?25l");
        assert_eq!(term.row_hashes(3), after);
        assert_eq!(term.metadata().cursor_visible, 0);
    }

    #[test]
    fn hashes_are_deterministic_across_handles_and_feed_boundaries() {
        let first = TestTerminal::new(12, 2);
        let second = TestTerminal::new(12, 2);
        first.feed("e\u{301}\r\n\x1b[38;5;64m中");
        for byte in "e\u{301}\r\n\x1b[38;5;64m中".bytes() {
            second.feed([byte]);
        }
        assert_eq!(first.row_hashes(2), second.row_hashes(2));
        assert_ne!(first.metadata().generation, second.metadata().generation);
    }

    #[test]
    fn palette_changes_invalidate_hashes_including_unused_entries() {
        let term = TestTerminal::new(8, 3);
        term.feed(b"\x1b[31mA\r\n\x1b[38;2;0;1;2mB");
        let initial = term.row_hashes(3);
        let default = ThyraTermPalette::default();
        let mut palette = default;
        palette.ansi[1] ^= 1;
        unsafe { thyra_term_set_palette(term.0, &palette) };
        let recolored = term.row_hashes(3);
        assert!(initial.iter().zip(&recolored).all(|(a, b)| a != b));
        assert_eq!(term.snapshot().cells[0].fg_argb, palette.ansi[1]);
        unsafe { thyra_term_set_palette(term.0, &palette) };
        assert_eq!(term.row_hashes(3), recolored);
        unsafe { thyra_term_set_palette(term.0, &default) };
        assert_eq!(term.row_hashes(3), initial);
    }

    #[test]
    fn osc_colors_change_hashes_and_resolved_dim_colors() {
        let term = TestTerminal::new(8, 2);
        term.feed(b"\x1b[2;31mA\x1b[38;5;1mB\x1b[39mC");
        let initial = term.row_hashes(2);
        term.feed(b"\x1b]4;1;#789abc\x07\x1b]10;#010203\x07");
        let snapshot = term.snapshot();
        assert_eq!(snapshot.cells[0].fg_argb, dim_argb(0xff789abc));
        assert_eq!(snapshot.cells[1].fg_argb, dim_argb(0xff789abc));
        assert_eq!(snapshot.cells[2].fg_argb, dim_argb(0xff010203));
        let recolored = term.row_hashes(2);
        assert_ne!(recolored, initial);
        term.feed(b"\x1b]12;#13579b\x07");
        assert_ne!(term.row_hashes(2), recolored);
        term.feed(b"\x1b]104;1\x07\x1b]110\x07\x1b]112\x07");
        assert_eq!(term.row_hashes(2), initial);
    }

    #[test]
    fn osc_background_and_cursor_are_exported_and_invalidate_all_rows() {
        let term = TestTerminal::new(8, 2);
        let initial_hashes = term.row_hashes(2);
        let colors = || unsafe { thyra_term_frame_colors(term.0) };
        let initial_colors = colors();
        term.feed(b"\x1b]11;#102030\x07");
        assert_ne!(term.row_hashes(2), initial_hashes);
        assert_eq!(colors() as u32, 0xff102030);
        assert_eq!(colors() >> 32, initial_colors >> 32);

        let background_hashes = term.row_hashes(2);
        term.feed(b"\x1b]12;#405060\x07");
        assert_ne!(term.row_hashes(2), background_hashes);
        assert_eq!(colors(), 0xff405060_ff102030);

        unsafe { thyra_term_reset(term.0) };
        assert_eq!(colors(), initial_colors);
        assert_eq!(term.row_hashes(2), initial_hashes);
    }

    #[test]
    fn same_size_resize_preserves_the_generation() {
        let term = TestTerminal::new(8, 2);
        term.feed(b"ready");
        let before = term.snapshot();
        unsafe { thyra_term_resize(term.0, 8, 2) };
        let after = term.snapshot();
        assert_eq!(before.meta.generation, after.meta.generation);
        assert_eq!(before.text, after.text);
    }

    #[test]
    fn row_hashes_change_for_each_visual_cell_attribute() {
        let term = TestTerminal::new(8, 2);
        for sgr in [
            "1",
            "2",
            "3",
            "4",
            "4:2",
            "4:3",
            "7",
            "8",
            "9",
            "31",
            "41",
            "4;58:2::1:2:3",
        ] {
            term.feed(b"\x1b[H\x1b[0mA");
            let before = term.row_hashes(2);
            term.feed(format!("\x1b[H\x1b[{sgr}mA"));
            let after = term.row_hashes(2);
            assert_ne!(before[0], after[0], "SGR {sgr}");
            assert_eq!(before[1], after[1], "SGR {sgr}");
        }
        term.feed(b"\x1b[H\x1b[4;58:2::1:2:3mA");
        let before = term.row_hashes(2);
        term.feed(b"\x1b[H\x1b[58:2::1:2:4mA");
        assert_ne!(term.row_hashes(2)[0], before[0]);
    }

    #[test]
    fn combining_mark_dirties_prior_row_even_after_cursor_leaves() {
        let term = TestTerminal::new(8, 3);
        term.feed("top\r\n中\r\nend");
        let before = term.row_hashes(3);
        term.feed("\x1b[2;3H\u{301}\x1b[3;4H");
        let after = term.row_hashes(3);
        assert_eq!(term.snapshot().text_at(8), "中\u{301}");
        assert_eq!(before[0], after[0]);
        assert_ne!(before[1], after[1]);
        assert_eq!(before[2], after[2]);
    }

    #[test]
    fn hash_includes_marks_past_the_snapshot_cell_limit() {
        let term = TestTerminal::new(3, 2);
        term.feed(format!("A{}", "\u{301}".repeat(32_767)));
        let before = term.row_hashes(2);
        let snapshot = term.snapshot();
        term.feed("\u{308}");
        assert_eq!(term.snapshot().text, snapshot.text);
        let after = term.row_hashes(2);
        assert_ne!(before[0], after[0]);
        assert_eq!(before[1], after[1]);
    }

    #[test]
    fn hashes_follow_the_active_screen_and_resize() {
        let term = TestTerminal::new(8, 2);
        term.feed(b"main");
        let main = term.row_hashes(2);
        term.feed(b"\x1b[?1049halt");
        assert_ne!(term.row_hashes(2)[0], main[0]);
        term.feed(b"\x1b[?1049l");
        assert_eq!(term.row_hashes(2), main);
        unsafe { thyra_term_resize(term.0, 9, 4) };
        assert_ne!(&term.row_hashes(4)[..2], &main);
        unsafe { thyra_term_reset(term.0) };
        assert_eq!(term.row_hashes(4), TestTerminal::new(9, 4).row_hashes(4));
    }

    #[test]
    fn hash_probe_rejects_null_small_and_overflowing_buffers() {
        let term = TestTerminal::new(6, 3);
        let mut buf = [u64::MAX; 4];
        unsafe {
            assert_eq!(
                thyra_term_row_hashes(ptr::null_mut(), buf.as_mut_ptr(), 4),
                -1
            );
            assert_eq!(thyra_term_row_hashes(term.0, ptr::null_mut(), 4), -3);
            assert_eq!(thyra_term_row_hashes(term.0, buf.as_mut_ptr(), 2), -3);
            assert_eq!(
                thyra_term_row_hashes(term.0, buf.as_mut_ptr(), usize::MAX),
                -3
            );
            assert_eq!(buf, [u64::MAX; 4]);
            assert_eq!(thyra_term_row_hashes(term.0, buf.as_mut_ptr(), 4), 3);
        }
        assert_eq!(buf[3], u64::MAX);
    }

    #[test]
    fn snapshot_and_hashes_share_one_generation_cache() {
        let term = TestTerminal::new(7, 2);
        term.feed("aÓ中");
        term.row_hashes(2);
        let snapshot = term.snapshot();
        assert_eq!(snapshot.text, "aÓ中".as_bytes());
        assert_eq!(snapshot.meta.utf8_bytes_needed, 6);
        let ptr = term.0.cast::<Terminal>();
        assert_eq!(unsafe { (*ptr).frame.utf8_bytes }, Some(6));
        term.feed("b");
        assert_eq!(unsafe { (*ptr).frame.utf8_bytes }, None);
        assert_eq!(term.metadata().utf8_bytes_needed, 7);
        assert_eq!(unsafe { (*ptr).frame.utf8_bytes }, Some(7));
        assert_ne!(term.row_hashes(2), TestTerminal::new(7, 2).row_hashes(2));
    }

    #[test]
    fn empty_or_invalid_feeds_keep_generation_and_cache() {
        let term = TestTerminal::new(8, 2);
        term.feed(b"abc");
        let hashes = term.row_hashes(2);
        let generation = term.metadata().generation;
        unsafe {
            thyra_term_feed(term.0, ptr::null(), 0);
            thyra_term_feed(term.0, b"a".as_ptr(), 0);
            thyra_term_feed(term.0, ptr::null(), 1);
            thyra_term_feed(term.0, b"a".as_ptr(), usize::MAX);
            thyra_term_feed(ptr::null_mut(), b"a".as_ptr(), 1);
        }
        assert_eq!(
            unsafe { (*term.0.cast::<Terminal>()).frame.utf8_bytes },
            Some(3)
        );
        assert_eq!(term.metadata().generation, generation);
        assert_eq!(term.row_hashes(2), hashes);
    }

    #[test]
    fn overflowing_snapshot_and_extract_capacities_are_rejected() {
        let term = TestTerminal::new(2, 1);
        term.feed(b"xy");
        let mut meta = ThyraTermMeta::default();
        let mut cells = [ThyraTermCell::default(); 2];
        let mut bytes = [0xff; 2];
        for (cell_cap, text_cap) in [(usize::MAX, 2), (2, usize::MAX)] {
            assert_eq!(
                unsafe {
                    thyra_term_snapshot(
                        term.0,
                        &mut meta,
                        cells.as_mut_ptr(),
                        cell_cap,
                        bytes.as_mut_ptr(),
                        text_cap,
                    )
                },
                1
            );
        }
        assert_eq!(
            unsafe { thyra_term_extract_text(term.0, 0, 0, 1, 0, bytes.as_mut_ptr(), usize::MAX) },
            -2
        );
        assert_eq!(bytes, [0xff; 2]);
    }

    #[test]
    fn scrollback_stays_disabled_through_scroll_resize_and_reset() {
        let term = TestTerminal::new(8, 3);
        term.feed("discard\r\n".repeat(2_500));
        term.feed(b"last");
        let total_lines = || unsafe { (*term.0.cast::<Terminal>()).term.grid().total_lines() };
        assert_eq!(total_lines(), 3);
        assert_eq!(term.extract((0, 0), (7, 2)), "discard\r\ndiscard\r\nlast");
        unsafe { thyra_term_resize(term.0, 8, 5) };
        assert_eq!(total_lines(), 5);
        unsafe { thyra_term_reset(term.0) };
        term.feed("more\r\n".repeat(2_500));
        assert_eq!(total_lines(), 5);
    }

    #[test]
    fn wide_spacer_in_first_column_has_a_valid_snapshot_cursor() {
        let term = TestTerminal::new(8, 2);
        term.feed("中x\x1b[H\x1b[P");
        let snapshot = term.snapshot();
        assert_eq!(snapshot.cells[0].flags, THYRA_CELL_WIDE_SPACER);
        assert_eq!(snapshot.meta.cursor_col, 0);
        assert_eq!(term.extract((0, 0), (7, 0)), "x");
    }

    #[test]
    fn panic_boundary_returns_fallback() {
        assert_eq!(ffi(-1, || panic!("test panic boundary")), -1);
    }

    #[test]
    #[ignore = "release-mode timing benchmark"]
    fn benchmark_mixed_grid() {
        use std::{hint::black_box, time::Instant};

        const COLS: usize = 211;
        const ROWS: usize = 54;
        const RUNS: u32 = 1000;
        let term = TestTerminal::new(COLS as u32, ROWS as u32);
        let line = "ASCII\x1b[31mterm\x1b[0m: 中文e\u{301} | ".repeat(11);
        for row in 1..=ROWS {
            term.feed(format!("\x1b[{row};1H{line}"));
        }
        let mut meta = term.metadata();
        let mut cells = vec![ThyraTermCell::default(); COLS * ROWS];
        let mut utf8 = vec![0; COLS * ROWS * 4];
        let mut hashes = [0; ROWS];

        let mut snapshot = || unsafe {
            black_box(thyra_term_snapshot(
                black_box(term.0),
                &mut meta,
                cells.as_mut_ptr(),
                cells.len(),
                utf8.as_mut_ptr(),
                utf8.len(),
            ))
        };
        let mut row_hashes = || unsafe {
            black_box(thyra_term_row_hashes(
                black_box(term.0),
                hashes.as_mut_ptr(),
                hashes.len(),
            ))
        };
        let start = Instant::now();
        for _ in 0..RUNS {
            assert_eq!(snapshot(), 0);
        }
        let snapshot_us = start.elapsed().as_secs_f64() * 1e6 / f64::from(RUNS);

        let start = Instant::now();
        for _ in 0..RUNS {
            assert_eq!(row_hashes(), ROWS as i32);
        }
        let cached_us = start.elapsed().as_secs_f64() * 1e6 / f64::from(RUNS);

        let mut refresh = std::time::Duration::ZERO;
        let mut changed_snapshot = std::time::Duration::ZERO;
        for _ in 0..RUNS {
            term.feed(b"\x1b[1;1HX");
            let start = Instant::now();
            assert_eq!(row_hashes(), ROWS as i32);
            refresh += start.elapsed();

            term.feed(b"\x1b[1;1HY");
            let start = Instant::now();
            assert_eq!(snapshot(), 0);
            changed_snapshot += start.elapsed();
        }
        let refresh_us = refresh.as_secs_f64() * 1e6 / f64::from(RUNS);
        let changed_snapshot_us = changed_snapshot.as_secs_f64() * 1e6 / f64::from(RUNS);
        println!(
            "{COLS}x{ROWS} mixed grid: snapshot {snapshot_us:.3} us cached / \
             {changed_snapshot_us:.3} us after feed, row hashes {cached_us:.3} us cached / \
             {refresh_us:.3} us after feed"
        );
        black_box((meta, cells, utf8, hashes));
    }
}
