//! Compact VT100/ANSI screen reducer + flat contiguous raw tail ring buffer.
//!
//! Designed to live 100% on the Rust heap behind an opaque `napi_external` handle,
//! eliminating Node.js Buffer slab pinning and reducing 20 MB+ of inline agent
//! spinner redraws or full-screen TUI repaints to ~100-500 KB in place.

use std::collections::VecDeque;
use std::fmt::Write as _;
use unicode_width::UnicodeWidthChar;

pub const FLAG_OSC: u32 = 1 << 0;
pub const FLAG_SHELL_MARKER: u32 = 1 << 1;
pub const FLAG_ALT_ENTER: u32 = 1 << 2;
pub const FLAG_ALT_EXIT: u32 = 1 << 3;
pub const FLAG_TITLE_CHANGE: u32 = 1 << 4;

const ATTR_BOLD: u16 = 1 << 0;
const ATTR_DIM: u16 = 1 << 1;
const ATTR_ITALIC: u16 = 1 << 2;
const ATTR_UNDERLINE: u16 = 1 << 3;
const ATTR_BLINK: u16 = 1 << 4;
const ATTR_INVERSE: u16 = 1 << 5;
const ATTR_INVISIBLE: u16 = 1 << 6;
const ATTR_STRIKE: u16 = 1 << 7;
const ATTR_OVERLINE: u16 = 1 << 8;
const ATTR_WIDE: u16 = 1 << 9;
const ATTR_STYLE_MASK: u16 = 0x01FF;

const WIDE_CONT_MARKER: u32 = 0x8000_0000;

const COLOR_TAG_SHIFT: u32 = 24;
const COLOR_TAG_DEFAULT: u32 = 0;
const COLOR_TAG_INDEXED: u32 = 1;
const COLOR_TAG_RGB: u32 = 2;

#[inline]
const fn color_indexed(idx: u8) -> u32 {
    (COLOR_TAG_INDEXED << COLOR_TAG_SHIFT) | (idx as u32)
}

#[inline]
const fn color_rgb(r: u8, g: u8, b: u8) -> u32 {
    (COLOR_TAG_RGB << COLOR_TAG_SHIFT) | ((r as u32) << 16) | ((g as u32) << 8) | (b as u32)
}

#[inline]
fn char_display_width(ch: char) -> usize {
    let cp = ch as u32;
    if cp < 0x0300 {
        return if cp >= 0x20 && cp != 0x7f { 1 } else { 0 };
    }
    // Box drawing, block elements, geometric shapes, and braille spinner glyphs are width 1.
    if (0x2500..=0x259F).contains(&cp) || (0x2800..=0x28FF).contains(&cp) {
        return 1;
    }
    UnicodeWidthChar::width(ch).unwrap_or(0)
}

#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(C)]
struct Cell {
    ch: u32,
    fg: u32,
    bg: u32,
    attrs: u16,
    _pad: u16,
}

impl Cell {
    const BLANK: Self = Self {
        ch: 0,
        fg: 0,
        bg: 0,
        attrs: 0,
        _pad: 0,
    };

    #[inline]
    fn blank_with_bg(bg: u32) -> Self {
        Self {
            ch: 0,
            fg: 0,
            bg,
            attrs: 0,
            _pad: 0,
        }
    }

    #[inline]
    fn is_default_blank(&self) -> bool {
        self.ch == 0
            && self.bg == 0
            && (self.attrs & (ATTR_INVERSE | ATTR_UNDERLINE | ATTR_STRIKE | ATTR_OVERLINE | ATTR_WIDE)) == 0
    }

    #[inline]
    fn is_wide_cont(&self) -> bool {
        self.ch == WIDE_CONT_MARKER
    }

    #[inline]
    fn is_wide_lead(&self) -> bool {
        (self.attrs & ATTR_WIDE) != 0
    }
}

#[derive(Clone, Default)]
struct Row {
    cells: Vec<Cell>,
    wrapped: bool,
    has_wide: bool,
}

impl Row {
    #[inline]
    fn clear(&mut self) {
        self.cells.clear();
        self.wrapped = false;
        self.has_wide = false;
    }

    #[inline]
    fn content_end(&self, cols: usize) -> usize {
        let mut end = self.cells.len().min(cols);
        while end > 0 && self.cells[end - 1].is_default_blank() {
            end -= 1;
        }
        end
    }

    #[inline]
    fn trim_trailing_default(&mut self, cols: usize) {
        let end = self.content_end(cols);
        self.cells.truncate(end);
    }

    #[inline]
    fn ensure_len(&mut self, len: usize) {
        if self.cells.len() < len {
            self.cells.resize(len, Cell::BLANK);
        }
    }

    #[inline]
    fn clear_wide_overlap(&mut self, x: usize) {
        if !self.has_wide || x >= self.cells.len() {
            return;
        }
        if self.cells[x].is_wide_cont() && x > 0 {
            self.cells[x - 1] = Cell::BLANK;
            self.cells[x] = Cell::BLANK;
        } else if self.cells[x].is_wide_lead() {
            self.cells[x] = Cell::BLANK;
            if x + 1 < self.cells.len() && self.cells[x + 1].is_wide_cont() {
                self.cells[x + 1] = Cell::BLANK;
            }
        }
    }

    fn mem_bytes(&self) -> usize {
        self.cells.capacity() * std::mem::size_of::<Cell>()
    }
}

#[derive(Clone, Copy)]
struct SavedCursor {
    cx: usize,
    cy: usize,
    fg: u32,
    bg: u32,
    attrs: u16,
    wrap_pending: bool,
    origin_mode: bool,
    autowrap_mode: bool,
}

impl Default for SavedCursor {
    fn default() -> Self {
        Self {
            cx: 0,
            cy: 0,
            fg: 0,
            bg: 0,
            attrs: 0,
            wrap_pending: false,
            origin_mode: false,
            autowrap_mode: true,
        }
    }
}

struct Screen {
    viewport: Vec<Row>,
    scrollback: VecDeque<Row>,
    scrollback_cap: usize,
    cx: usize,
    cy: usize,
    wrap_pending: bool,
    scroll_top: usize,
    scroll_bottom: usize,
    saved: SavedCursor,
}

impl Screen {
    fn new(rows: usize, scrollback_cap: usize) -> Self {
        let mut viewport = Vec::with_capacity(rows);
        viewport.resize_with(rows, Row::default);
        Self {
            viewport,
            scrollback: VecDeque::new(),
            scrollback_cap,
            cx: 0,
            cy: 0,
            wrap_pending: false,
            scroll_top: 0,
            scroll_bottom: rows.saturating_sub(1),
            saved: SavedCursor::default(),
        }
    }

    fn clear_viewport(&mut self, bg: u32, cols: usize) {
        if bg == 0 {
            for row in &mut self.viewport {
                row.clear();
            }
        } else {
            let blank = Cell::blank_with_bg(bg);
            for row in &mut self.viewport {
                row.cells.clear();
                row.cells.resize(cols, blank);
                row.wrapped = false;
                row.has_wide = false;
            }
        }
    }

    fn scroll_up(&mut self, top: usize, bottom: usize, count: usize, cols: usize, bg: u32, record_scrollback: bool) {
        if top > bottom || bottom >= self.viewport.len() || count == 0 {
            return;
        }
        let region_len = bottom - top + 1;
        let shift = count.min(region_len);
        let full_screen = top == 0 && bottom + 1 == self.viewport.len();

        for _ in 0..shift {
            let mut evicted = self.viewport.remove(top);
            let mut recycled = Row::default();
            if record_scrollback && full_screen && self.scrollback_cap > 0 {
                evicted.trim_trailing_default(cols);
                if evicted.cells.capacity() > evicted.cells.len() + 32 {
                    evicted.cells.shrink_to_fit();
                }
                if self.scrollback.len() >= self.scrollback_cap {
                    if let Some(mut old) = self.scrollback.pop_front() {
                        old.clear();
                        recycled = old;
                    }
                }
                self.scrollback.push_back(evicted);
            } else {
                evicted.clear();
                recycled = evicted;
            }
            if bg != 0 {
                recycled.cells.resize(cols, Cell::blank_with_bg(bg));
            }
            self.viewport.insert(bottom, recycled);
        }
    }

    fn scroll_down(&mut self, top: usize, bottom: usize, count: usize, cols: usize, bg: u32) {
        if top > bottom || bottom >= self.viewport.len() || count == 0 {
            return;
        }
        let region_len = bottom - top + 1;
        let shift = count.min(region_len);

        for _ in 0..shift {
            let mut evicted = self.viewport.remove(bottom);
            evicted.clear();
            if bg != 0 {
                evicted.cells.resize(cols, Cell::blank_with_bg(bg));
            }
            self.viewport.insert(top, evicted);
        }
    }

    fn resize(&mut self, new_cols: usize, new_rows: usize, keep_scrollback: bool) {
        let old_rows = self.viewport.len();
        if new_rows < old_rows {
            let drop_total = old_rows - new_rows;
            // Push rows above cursor into scrollback first so the cursor stays visible.
            let push_from_top = self.cy.saturating_sub(new_rows.saturating_sub(1)).min(drop_total);
            for _ in 0..push_from_top {
                let mut evicted = self.viewport.remove(0);
                if keep_scrollback && self.scrollback_cap > 0 {
                    evicted.trim_trailing_default(new_cols);
                    if self.scrollback.len() >= self.scrollback_cap {
                        self.scrollback.pop_front();
                    }
                    self.scrollback.push_back(evicted);
                }
            }
            self.cy = self.cy.saturating_sub(push_from_top);
            self.viewport.truncate(new_rows);
        } else if new_rows > old_rows {
            let mut add = new_rows - old_rows;
            if keep_scrollback {
                while add > 0 {
                    if let Some(sb_row) = self.scrollback.pop_back() {
                        self.viewport.insert(0, sb_row);
                        self.cy += 1;
                        add -= 1;
                    } else {
                        break;
                    }
                }
            }
            for _ in 0..add {
                self.viewport.push(Row::default());
            }
        }

        for row in &mut self.viewport {
            if row.cells.len() > new_cols {
                row.cells.truncate(new_cols);
                if new_cols > 0 && row.cells[new_cols - 1].is_wide_lead() {
                    row.cells[new_cols - 1] = Cell::BLANK;
                }
            }
        }

        self.cx = self.cx.min(new_cols.saturating_sub(1));
        self.cy = self.cy.min(new_rows.saturating_sub(1));
        self.wrap_pending = false;
        self.scroll_top = 0;
        self.scroll_bottom = new_rows.saturating_sub(1);
        self.saved.cx = self.saved.cx.min(new_cols.saturating_sub(1));
        self.saved.cy = self.saved.cy.min(new_rows.saturating_sub(1));
    }

    fn mem_bytes(&self) -> usize {
        let vp_vec = self.viewport.capacity() * std::mem::size_of::<Row>();
        let vp_cells: usize = self.viewport.iter().map(|r| r.mem_bytes()).sum();
        let sb_vec = self.scrollback.capacity() * std::mem::size_of::<Row>();
        let sb_cells: usize = self.scrollback.iter().map(|r| r.mem_bytes()).sum();
        vp_vec + vp_cells + sb_vec + sb_cells
    }
}

/// Flat contiguous circular byte ring buffer.
/// Lazy-grows up to `cap`, never wraps chunks in separate heap allocations.
struct TailRing {
    buf: Vec<u8>,
    cap: usize,
    head: usize,
    len: usize,
}

impl TailRing {
    fn new(cap: usize) -> Self {
        Self {
            buf: Vec::new(),
            cap,
            head: 0,
            len: 0,
        }
    }

    fn push(&mut self, data: &[u8]) {
        if self.cap == 0 || data.is_empty() {
            return;
        }
        let dlen = data.len();
        if dlen >= self.cap {
            let tail_slice = &data[dlen - self.cap..];
            self.buf.clear();
            if self.buf.capacity() < self.cap {
                self.buf.reserve_exact(self.cap - self.buf.capacity());
            }
            self.buf.extend_from_slice(tail_slice);
            self.head = 0;
            self.len = self.cap;
            return;
        }

        if self.head == 0 && self.len + dlen <= self.cap && self.buf.len() < self.cap {
            // Linear lazy-growth phase before reaching cap.
            let needed = self.len + dlen;
            if self.buf.capacity() < needed {
                let target_cap = (self.buf.capacity().max(4096) * 2).max(needed).min(self.cap);
                self.buf.reserve_exact(target_cap - self.buf.len());
            }
            self.buf.extend_from_slice(data);
            self.len = self.buf.len();
            return;
        }

        // Transition to fixed-size ring if not yet at full cap length.
        if self.buf.len() < self.cap {
            if self.buf.capacity() < self.cap {
                self.buf.reserve_exact(self.cap - self.buf.len());
            }
            self.buf.resize(self.cap, 0);
        }

        let write_pos = (self.head + self.len) % self.cap;
        let first = (self.cap - write_pos).min(dlen);
        self.buf[write_pos..write_pos + first].copy_from_slice(&data[..first]);
        if first < dlen {
            self.buf[..dlen - first].copy_from_slice(&data[first..]);
        }

        if self.len + dlen > self.cap {
            let overflow = self.len + dlen - self.cap;
            self.head = (self.head + overflow) % self.cap;
            self.len = self.cap;
        } else {
            self.len += dlen;
        }
    }

    /// Copy the last `max_bytes` of the ring directly into `dst`.
    /// Returns the number of bytes written.
    fn copy_tail_into(&self, max_bytes: usize, dst: &mut [u8]) -> usize {
        let want = self.len.min(max_bytes).min(dst.len());
        if want == 0 || self.buf.is_empty() {
            return 0;
        }
        let buf_len = self.buf.len();
        let start = (self.head + self.len - want) % buf_len;
        let first = (buf_len - start).min(want);
        dst[..first].copy_from_slice(&self.buf[start..start + first]);
        if first < want {
            dst[first..want].copy_from_slice(&self.buf[..want - first]);
        }
        want
    }

    fn clear(&mut self) {
        self.buf.clear();
        self.buf.shrink_to_fit();
        self.head = 0;
        self.len = 0;
    }

    #[inline]
    fn len(&self) -> usize {
        self.len
    }

    #[inline]
    fn mem_bytes(&self) -> usize {
        self.buf.capacity()
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ParserState {
    Ground,
    Escape,
    EscapeIntermediate,
    CsiEntry,
    CsiParam,
    CsiIntermediate,
    CsiIgnore,
    OscString,
    OscEsc,
    StringSkip,
    StringEsc,
}

const MAX_CSI_PARAMS: usize = 16;

pub struct VtState {
    cols: usize,
    rows: usize,
    primary: Screen,
    alt: Screen,
    in_alt: bool,

    // Active SGR pen state
    fg: u32,
    bg: u32,
    attrs: u16,

    // Terminal modes
    autowrap_mode: bool,
    origin_mode: bool,
    insert_mode: bool,
    cursor_visible: bool,
    app_cursor_keys: bool,
    bracketed_paste: bool,
    last_char: Option<char>,

    // VT500 state machine
    state: ParserState,
    csi_prefix: u8,
    csi_intermediate: u8,
    csi_params: [u16; MAX_CSI_PARAMS],
    csi_colon: [bool; MAX_CSI_PARAMS],
    csi_param_count: usize,
    csi_cur_param: u16,
    csi_has_digits: bool,
    csi_cur_colon: bool,

    // Tiny zero-alloc OSC prefix buffer for shell marker / title detection
    osc_prefix: [u8; 16],
    osc_prefix_len: usize,

    // Incremental UTF-8 decoder across chunk boundaries
    utf8_buf: [u8; 4],
    utf8_len: u8,
    utf8_expected: u8,

    // Detached state and raw tail ring
    detached: bool,
    detached_dirty: bool,
    tail: TailRing,
}

impl VtState {
    pub fn new(cols: usize, rows: usize, scrollback_lines: usize, tail_cap_bytes: usize) -> Self {
        let cols = cols.clamp(1, 1000);
        let rows = rows.clamp(1, 500);
        Self {
            cols,
            rows,
            primary: Screen::new(rows, scrollback_lines),
            alt: Screen::new(rows, 0),
            in_alt: false,
            fg: 0,
            bg: 0,
            attrs: 0,
            autowrap_mode: true,
            origin_mode: false,
            insert_mode: false,
            cursor_visible: true,
            app_cursor_keys: false,
            bracketed_paste: false,
            last_char: None,
            state: ParserState::Ground,
            csi_prefix: 0,
            csi_intermediate: 0,
            csi_params: [0; MAX_CSI_PARAMS],
            csi_colon: [false; MAX_CSI_PARAMS],
            csi_param_count: 0,
            csi_cur_param: 0,
            csi_has_digits: false,
            csi_cur_colon: false,
            osc_prefix: [0; 16],
            osc_prefix_len: 0,
            utf8_buf: [0; 4],
            utf8_len: 0,
            utf8_expected: 0,
            detached: false,
            detached_dirty: false,
            tail: TailRing::new(tail_cap_bytes),
        }
    }

    #[inline]
    fn active(&self) -> &Screen {
        if self.in_alt { &self.alt } else { &self.primary }
    }

    #[inline]
    fn active_mut(&mut self) -> &mut Screen {
        if self.in_alt { &mut self.alt } else { &mut self.primary }
    }

    pub fn set_detached(&mut self, detached: bool) {
        self.detached = detached;
    }

    pub fn resize(&mut self, cols: usize, rows: usize) {
        let new_cols = cols.clamp(1, 1000);
        let new_rows = rows.clamp(1, 500);
        if new_cols == self.cols && new_rows == self.rows {
            return;
        }
        self.cols = new_cols;
        self.rows = new_rows;
        self.primary.resize(new_cols, new_rows, true);
        self.alt.resize(new_cols, new_rows, false);
    }

    pub fn tail_bytes(&self) -> usize {
        self.tail.len()
    }

    pub fn copy_tail_into(&self, max_bytes: usize, dst: &mut [u8]) -> usize {
        self.tail.copy_tail_into(max_bytes, dst)
    }

    pub fn clear_tail(&mut self) {
        self.tail.clear();
    }

    pub fn memory_bytes(&self) -> usize {
        std::mem::size_of::<VtState>()
            + std::mem::size_of::<VtHandleBox>()
            + self.tail.mem_bytes()
            + self.primary.mem_bytes()
            + self.alt.mem_bytes()
    }

    pub fn detached_bytes(&self) -> usize {
        if !self.detached_dirty {
            return 0;
        }
        let mut approx = 32usize;
        for row in &self.primary.scrollback {
            approx += row.cells.len() + 2;
        }
        for row in &self.primary.viewport {
            let end = row.content_end(self.cols);
            if end > 0 {
                approx += end + 2;
            }
        }
        if self.in_alt {
            approx += 24;
            for row in &self.alt.viewport {
                let end = row.content_end(self.cols);
                if end > 0 {
                    approx += end + 12;
                }
            }
        }
        approx
    }

    pub fn ingest(&mut self, chunk: &[u8], detached: bool) -> u32 {
        if chunk.is_empty() {
            self.detached = detached;
            return 0;
        }
        self.tail.push(chunk);
        self.detached = detached;
        if detached {
            self.detached_dirty = true;
        }

        let mut flags = 0u32;
        let len = chunk.len();
        let mut i = 0usize;

        while i < len {
            if self.state == ParserState::Ground && self.utf8_len == 0 {
                let b = chunk[i];
                if (0x20..=0x7e).contains(&b) && !self.insert_mode {
                    // Fast path: scan contiguous printable ASCII run.
                    let start = i;
                    i += 1;
                    while i < len && (0x20..=0x7e).contains(&chunk[i]) {
                        i += 1;
                    }
                    self.put_ascii_run(&chunk[start..i]);
                    continue;
                }
                if b == b'\r' {
                    let scr = self.active_mut();
                    scr.cx = 0;
                    scr.wrap_pending = false;
                    i += 1;
                    continue;
                }
                if b == b'\n' {
                    self.line_feed();
                    i += 1;
                    continue;
                }
                if b == 0x1b && i + 2 < len && chunk[i + 1] == b'[' {
                    // Fast path: inline complete simple CSI sequence without byte-by-byte state transitions.
                    if let Some(consumed) = self.try_fast_csi(&chunk[i + 2..], &mut flags) {
                        i += 2 + consumed;
                        continue;
                    }
                }
                if (0xE0..=0xEF).contains(&b) && i + 2 < len {
                    let b1 = chunk[i + 1];
                    let b2 = chunk[i + 2];
                    if (b1 & 0xC0) == 0x80 && (b2 & 0xC0) == 0x80 {
                        let cp = (((b & 0x0F) as u32) << 12)
                            | (((b1 & 0x3F) as u32) << 6)
                            | ((b2 & 0x3F) as u32);
                        if cp >= 0x800 && !(0xD800..=0xDFFF).contains(&cp) {
                            if let Some(ch) = char::from_u32(cp) {
                                self.put_char(ch);
                                i += 3;
                                continue;
                            }
                        }
                    }
                }
            }

            let b = chunk[i];
            i += 1;
            self.feed_byte(b, &mut flags);
        }

        flags
    }

    #[inline]
    fn try_fast_csi(&mut self, slice: &[u8], flags: &mut u32) -> Option<usize> {
        let len = slice.len();
        let mut pos = 0usize;
        let prefix = match slice[0] {
            b'?' | b'>' | b'<' | b'=' => {
                pos = 1;
                slice[0]
            }
            _ => 0,
        };

        let mut pcount = 0usize;
        let mut cur: u16 = 0;
        let mut has_digits = false;

        while pos < len {
            let b = slice[pos];
            if b.is_ascii_digit() {
                cur = cur.saturating_mul(10).saturating_add((b - b'0') as u16);
                has_digits = true;
                pos += 1;
            } else if b == b';' {
                if pcount >= MAX_CSI_PARAMS {
                    return None;
                }
                self.csi_params[pcount] = cur;
                self.csi_colon[pcount] = false;
                pcount += 1;
                cur = 0;
                has_digits = false;
                pos += 1;
            } else if (0x40..=0x7e).contains(&b) {
                if has_digits || pcount > 0 {
                    if pcount >= MAX_CSI_PARAMS {
                        return None;
                    }
                    self.csi_params[pcount] = cur;
                    self.csi_colon[pcount] = false;
                    pcount += 1;
                }
                self.csi_prefix = prefix;
                self.csi_intermediate = 0;
                self.csi_param_count = pcount;
                self.dispatch_csi(b, flags);
                return Some(pos + 1);
            } else {
                // Colon subparams, intermediate bytes, or C0 controls fall back to general parser.
                return None;
            }
        }
        // Incomplete CSI split across chunk boundary; fall back to stateful parser.
        None
    }

    fn put_ascii_run(&mut self, run: &[u8]) {
        let cols = self.cols;
        let fg = self.fg;
        let bg = self.bg;
        let attrs = self.attrs;
        let autowrap = self.autowrap_mode;

        let mut pos = 0usize;
        let run_len = run.len();
        while pos < run_len {
            let wrap_pending = self.active().wrap_pending;
            if wrap_pending {
                if autowrap {
                    self.advance_wrapped_line();
                } else {
                    self.active_mut().wrap_pending = false;
                }
            }

            let cx = self.active().cx;
            let cy = self.active().cy;
            let avail = cols - cx;
            let take = avail.min(run_len - pos);

            let row = &mut self.active_mut().viewport[cy];
            if row.has_wide {
                for x in cx..cx + take {
                    row.clear_wide_overlap(x);
                }
            }
            let target_end = cx + take;
            let cur_len = row.cells.len();
            if cur_len == cx {
                // Common append case: write directly without zero-filling first.
                row.cells.reserve(take);
                for &ch_byte in &run[pos..pos + take] {
                    row.cells.push(Cell {
                        ch: ch_byte as u32,
                        fg,
                        bg,
                        attrs,
                        _pad: 0,
                    });
                }
            } else {
                if cur_len < cx {
                    row.cells.resize(cx, Cell::BLANK);
                }
                let overwrite = (row.cells.len() - cx).min(take);
                for k in 0..overwrite {
                    row.cells[cx + k] = Cell {
                        ch: run[pos + k] as u32,
                        fg,
                        bg,
                        attrs,
                        _pad: 0,
                    };
                }
                if overwrite < take {
                    row.cells.reserve(take - overwrite);
                    for &ch_byte in &run[pos + overwrite..pos + take] {
                        row.cells.push(Cell {
                            ch: ch_byte as u32,
                            fg,
                            bg,
                            attrs,
                            _pad: 0,
                        });
                    }
                }
            }
            debug_assert!(row.cells.len() >= target_end);

            pos += take;
            let scr = self.active_mut();
            if cx + take >= cols {
                scr.cx = cols - 1;
                scr.wrap_pending = true;
            } else {
                scr.cx = cx + take;
                scr.wrap_pending = false;
            }
        }
        if let Some(&last) = run.last() {
            self.last_char = Some(last as char);
        }
    }

    fn advance_wrapped_line(&mut self) {
        let cols = self.cols;
        let bg = self.bg;
        let in_alt = self.in_alt;
        let scr = if in_alt { &mut self.alt } else { &mut self.primary };
        scr.cx = 0;
        scr.wrap_pending = false;
        if scr.cy == scr.scroll_bottom {
            let top = scr.scroll_top;
            let bottom = scr.scroll_bottom;
            scr.scroll_up(top, bottom, 1, cols, bg, !in_alt);
        } else if scr.cy + 1 < scr.viewport.len() {
            scr.cy += 1;
        }
        let cy = scr.cy;
        scr.viewport[cy].wrapped = true;
    }

    #[inline]
    fn line_feed(&mut self) {
        let cols = self.cols;
        let bg = self.bg;
        let in_alt = self.in_alt;
        let scr = if in_alt { &mut self.alt } else { &mut self.primary };
        scr.wrap_pending = false;
        if scr.cy == scr.scroll_bottom {
            let top = scr.scroll_top;
            let bottom = scr.scroll_bottom;
            scr.scroll_up(top, bottom, 1, cols, bg, !in_alt);
        } else if scr.cy + 1 < scr.viewport.len() {
            scr.cy += 1;
        }
    }

    #[inline]
    fn put_char(&mut self, ch: char) {
        let width = char_display_width(ch);
        if width == 0 {
            return;
        }
        self.last_char = Some(ch);

        let cols = self.cols;
        let autowrap = self.autowrap_mode;

        if self.active().wrap_pending {
            if autowrap {
                self.advance_wrapped_line();
            } else {
                self.active_mut().wrap_pending = false;
            }
        }

        if width == 2 && cols >= 2 && self.active().cx == cols - 1 {
            if autowrap {
                // Wide char cannot fit in the final column; leave it blank and wrap.
                let cy = self.active().cy;
                let row = &mut self.active_mut().viewport[cy];
                if row.cells.len() >= cols {
                    row.clear_wide_overlap(cols - 1);
                    row.cells[cols - 1] = Cell::BLANK;
                }
                self.advance_wrapped_line();
            } else {
                return;
            }
        }

        if self.insert_mode {
            let n = width.min(cols);
            self.insert_blank_chars(n);
        }

        let fg = self.fg;
        let bg = self.bg;
        let attrs = self.attrs;
        let cx = self.active().cx;
        let cy = self.active().cy;

        let row = &mut self.active_mut().viewport[cy];
        if width == 2 && cx + 1 < cols {
            row.has_wide = true;
            row.ensure_len(cx + 2);
            row.clear_wide_overlap(cx);
            row.clear_wide_overlap(cx + 1);
            row.cells[cx] = Cell {
                ch: ch as u32,
                fg,
                bg,
                attrs: attrs | ATTR_WIDE,
                _pad: 0,
            };
            row.cells[cx + 1] = Cell {
                ch: WIDE_CONT_MARKER,
                fg,
                bg,
                attrs: 0,
                _pad: 0,
            };
            let scr = self.active_mut();
            if cx + 2 >= cols {
                scr.cx = cols - 1;
                scr.wrap_pending = true;
            } else {
                scr.cx = cx + 2;
                scr.wrap_pending = false;
            }
        } else {
            row.ensure_len(cx + 1);
            row.clear_wide_overlap(cx);
            row.cells[cx] = Cell {
                ch: ch as u32,
                fg,
                bg,
                attrs,
                _pad: 0,
            };
            let scr = self.active_mut();
            if cx + 1 >= cols {
                scr.cx = cols - 1;
                scr.wrap_pending = true;
            } else {
                scr.cx = cx + 1;
                scr.wrap_pending = false;
            }
        }
    }

    fn execute_c0(&mut self, b: u8) {
        match b {
            0x08 => {
                // BS
                let scr = self.active_mut();
                if scr.wrap_pending {
                    scr.wrap_pending = false;
                } else {
                    scr.cx = scr.cx.saturating_sub(1);
                }
            }
            0x09 => {
                // HT (TAB to next multiple of 8)
                let cols = self.cols;
                let scr = self.active_mut();
                scr.wrap_pending = false;
                let next = ((scr.cx / 8) + 1) * 8;
                scr.cx = next.min(cols.saturating_sub(1));
            }
            0x0A | 0x0B | 0x0C => {
                self.line_feed();
            }
            0x0D => {
                let scr = self.active_mut();
                scr.cx = 0;
                scr.wrap_pending = false;
            }
            _ => {}
        }
    }

    fn finish_osc(&mut self, flags: &mut u32) {
        *flags |= FLAG_OSC;
        let prefix = &self.osc_prefix[..self.osc_prefix_len];
        if prefix.starts_with(b"133;") || prefix.starts_with(b"633;") {
            *flags |= FLAG_SHELL_MARKER;
        } else if prefix.starts_with(b"0;") || prefix.starts_with(b"1;") || prefix.starts_with(b"2;") {
            *flags |= FLAG_TITLE_CHANGE;
        }
        self.osc_prefix_len = 0;
        self.state = ParserState::Ground;
    }

    fn feed_byte(&mut self, b: u8, flags: &mut u32) {
        // Handle pending multi-byte UTF-8 sequence when in Ground state.
        if self.state == ParserState::Ground && self.utf8_len > 0 {
            if (b & 0xC0) == 0x80 {
                let idx = self.utf8_len as usize;
                self.utf8_buf[idx] = b;
                self.utf8_len += 1;
                if self.utf8_len == self.utf8_expected {
                    let expected = self.utf8_expected as usize;
                    let mut tmp = [0u8; 4];
                    tmp[..expected].copy_from_slice(&self.utf8_buf[..expected]);
                    self.utf8_len = 0;
                    self.utf8_expected = 0;
                    if let Ok(s) = std::str::from_utf8(&tmp[..expected]) {
                        if let Some(ch) = s.chars().next() {
                            self.put_char(ch);
                        }
                    } else {
                        self.put_char('\u{FFFD}');
                    }
                }
                return;
            } else {
                // Interrupted multi-byte UTF-8; emit replacement and process `b` normally.
                self.utf8_len = 0;
                self.utf8_expected = 0;
                self.put_char('\u{FFFD}');
            }
        }

        // Handle string states (OSC, DCS/SOS/PM/APC) first because ESC/BEL have special meaning there.
        match self.state {
            ParserState::OscString => {
                if b == 0x07 {
                    self.finish_osc(flags);
                } else if b == 0x1b {
                    self.state = ParserState::OscEsc;
                } else if b == 0x18 || b == 0x1a {
                    self.osc_prefix_len = 0;
                    self.state = ParserState::Ground;
                } else if self.osc_prefix_len < self.osc_prefix.len() {
                    self.osc_prefix[self.osc_prefix_len] = b;
                    self.osc_prefix_len += 1;
                }
                return;
            }
            ParserState::OscEsc => {
                if b == b'\\' {
                    self.finish_osc(flags);
                    return;
                }
                // ESC followed by non-backslash ends OSC and starts a fresh ESC sequence.
                self.finish_osc(flags);
                self.state = ParserState::Escape;
                // Fall through to handle `b` in Escape state.
            }
            ParserState::StringSkip => {
                if b == 0x1b {
                    self.state = ParserState::StringEsc;
                } else if b == 0x18 || b == 0x1a {
                    self.state = ParserState::Ground;
                }
                return;
            }
            ParserState::StringEsc => {
                if b == b'\\' {
                    self.state = ParserState::Ground;
                    return;
                }
                self.state = ParserState::Escape;
                // Fall through to Escape.
            }
            _ => {
                // Anywhere outside string states: ESC starts Escape, CAN/SUB cancel to Ground.
                if b == 0x1b {
                    self.state = ParserState::Escape;
                    self.csi_intermediate = 0;
                    return;
                }
                if b == 0x18 || b == 0x1a {
                    self.state = ParserState::Ground;
                    return;
                }
                if b < 0x20 {
                    self.execute_c0(b);
                    return;
                }
            }
        }

        match self.state {
            ParserState::Ground => {
                if b == 0x7f {
                    // DEL ignored
                } else if b < 0x80 {
                    self.put_char(b as char);
                } else if (0xC2..=0xDF).contains(&b) {
                    self.utf8_buf[0] = b;
                    self.utf8_len = 1;
                    self.utf8_expected = 2;
                } else if (0xE0..=0xEF).contains(&b) {
                    self.utf8_buf[0] = b;
                    self.utf8_len = 1;
                    self.utf8_expected = 3;
                } else if (0xF0..=0xF4).contains(&b) {
                    self.utf8_buf[0] = b;
                    self.utf8_len = 1;
                    self.utf8_expected = 4;
                } else {
                    self.put_char('\u{FFFD}');
                }
            }
            ParserState::Escape => match b {
                b'[' => {
                    self.state = ParserState::CsiEntry;
                    self.csi_prefix = 0;
                    self.csi_intermediate = 0;
                    self.csi_param_count = 0;
                    self.csi_cur_param = 0;
                    self.csi_has_digits = false;
                    self.csi_cur_colon = false;
                }
                b']' => {
                    self.state = ParserState::OscString;
                    self.osc_prefix_len = 0;
                }
                b'P' | b'X' | b'^' | b'_' => {
                    self.state = ParserState::StringSkip;
                }
                0x20..=0x2f => {
                    self.state = ParserState::EscapeIntermediate;
                }
                b'7' => {
                    self.save_cursor();
                    self.state = ParserState::Ground;
                }
                b'8' => {
                    self.restore_cursor();
                    self.state = ParserState::Ground;
                }
                b'D' => {
                    self.line_feed();
                    self.state = ParserState::Ground;
                }
                b'E' => {
                    self.active_mut().cx = 0;
                    self.line_feed();
                    self.state = ParserState::Ground;
                }
                b'M' => {
                    // Reverse Index (RI)
                    let cols = self.cols;
                    let bg = self.bg;
                    let scr = self.active_mut();
                    scr.wrap_pending = false;
                    if scr.cy == scr.scroll_top {
                        let top = scr.scroll_top;
                        let bottom = scr.scroll_bottom;
                        scr.scroll_down(top, bottom, 1, cols, bg);
                    } else if scr.cy > 0 {
                        scr.cy -= 1;
                    }
                    self.state = ParserState::Ground;
                }
                b'c' => {
                    // RIS: full reset
                    self.full_reset();
                    self.state = ParserState::Ground;
                }
                _ => {
                    self.state = ParserState::Ground;
                }
            },
            ParserState::EscapeIntermediate => {
                if !(0x20..=0x2f).contains(&b) {
                    self.state = ParserState::Ground;
                }
            }
            ParserState::CsiEntry => match b {
                b'?' | b'>' | b'<' | b'=' => {
                    self.csi_prefix = b;
                    self.state = ParserState::CsiParam;
                }
                b'0'..=b'9' => {
                    self.csi_cur_param = (b - b'0') as u16;
                    self.csi_has_digits = true;
                    self.state = ParserState::CsiParam;
                }
                b';' => {
                    self.push_csi_param(false);
                    self.state = ParserState::CsiParam;
                }
                b':' => {
                    self.push_csi_param(true);
                    self.state = ParserState::CsiParam;
                }
                0x20..=0x2f => {
                    self.csi_intermediate = b;
                    self.state = ParserState::CsiIntermediate;
                }
                0x40..=0x7e => {
                    self.dispatch_csi(b, flags);
                    self.state = ParserState::Ground;
                }
                _ => {
                    self.state = ParserState::CsiIgnore;
                }
            },
            ParserState::CsiParam => match b {
                b'0'..=b'9' => {
                    self.csi_cur_param = self
                        .csi_cur_param
                        .saturating_mul(10)
                        .saturating_add((b - b'0') as u16);
                    self.csi_has_digits = true;
                }
                b';' => {
                    self.push_csi_param(false);
                }
                b':' => {
                    self.push_csi_param(true);
                }
                0x20..=0x2f => {
                    self.finish_csi_params();
                    self.csi_intermediate = b;
                    self.state = ParserState::CsiIntermediate;
                }
                0x40..=0x7e => {
                    self.finish_csi_params();
                    self.dispatch_csi(b, flags);
                    self.state = ParserState::Ground;
                }
                _ => {
                    self.state = ParserState::CsiIgnore;
                }
            },
            ParserState::CsiIntermediate => match b {
                0x20..=0x2f => {}
                0x40..=0x7e => {
                    self.dispatch_csi(b, flags);
                    self.state = ParserState::Ground;
                }
                _ => {
                    self.state = ParserState::CsiIgnore;
                }
            },
            ParserState::CsiIgnore => {
                if (0x40..=0x7e).contains(&b) {
                    self.state = ParserState::Ground;
                }
            }
            ParserState::OscString
            | ParserState::OscEsc
            | ParserState::StringSkip
            | ParserState::StringEsc => {}
        }
    }

    #[inline]
    fn push_csi_param(&mut self, next_is_colon: bool) {
        if self.csi_param_count < MAX_CSI_PARAMS {
            self.csi_params[self.csi_param_count] = self.csi_cur_param;
            self.csi_colon[self.csi_param_count] = self.csi_cur_colon;
            self.csi_param_count += 1;
        }
        self.csi_cur_param = 0;
        self.csi_has_digits = false;
        self.csi_cur_colon = next_is_colon;
    }

    #[inline]
    fn finish_csi_params(&mut self) {
        if self.csi_has_digits || self.csi_param_count > 0 {
            if self.csi_param_count < MAX_CSI_PARAMS {
                self.csi_params[self.csi_param_count] = self.csi_cur_param;
                self.csi_colon[self.csi_param_count] = self.csi_cur_colon;
                self.csi_param_count += 1;
            }
        }
    }

    #[inline]
    fn param_or(&self, idx: usize, default: usize) -> usize {
        if idx < self.csi_param_count {
            let v = self.csi_params[idx] as usize;
            if v == 0 { default } else { v }
        } else {
            default
        }
    }

    #[inline]
    fn param_raw(&self, idx: usize) -> u16 {
        if idx < self.csi_param_count {
            self.csi_params[idx]
        } else {
            0
        }
    }

    fn save_cursor(&mut self) {
        let fg = self.fg;
        let bg = self.bg;
        let attrs = self.attrs;
        let origin_mode = self.origin_mode;
        let autowrap_mode = self.autowrap_mode;
        let scr = self.active_mut();
        scr.saved = SavedCursor {
            cx: scr.cx,
            cy: scr.cy,
            fg,
            bg,
            attrs,
            wrap_pending: scr.wrap_pending,
            origin_mode,
            autowrap_mode,
        };
    }

    fn restore_cursor(&mut self) {
        let cols = self.cols;
        let rows = self.rows;
        let saved = self.active().saved;
        let scr = self.active_mut();
        scr.cx = saved.cx.min(cols.saturating_sub(1));
        scr.cy = saved.cy.min(rows.saturating_sub(1));
        scr.wrap_pending = saved.wrap_pending;
        self.fg = saved.fg;
        self.bg = saved.bg;
        self.attrs = saved.attrs;
        self.origin_mode = saved.origin_mode;
        self.autowrap_mode = saved.autowrap_mode;
    }

    fn full_reset(&mut self) {
        self.in_alt = false;
        self.fg = 0;
        self.bg = 0;
        self.attrs = 0;
        self.autowrap_mode = true;
        self.origin_mode = false;
        self.insert_mode = false;
        self.cursor_visible = true;
        self.app_cursor_keys = false;
        self.bracketed_paste = false;
        self.last_char = None;
        self.primary.clear_viewport(0, self.cols);
        self.primary.scrollback.clear();
        self.primary.cx = 0;
        self.primary.cy = 0;
        self.primary.wrap_pending = false;
        self.primary.scroll_top = 0;
        self.primary.scroll_bottom = self.rows.saturating_sub(1);
        self.primary.saved = SavedCursor::default();
        self.alt.clear_viewport(0, self.cols);
        self.alt.cx = 0;
        self.alt.cy = 0;
        self.alt.wrap_pending = false;
        self.alt.scroll_top = 0;
        self.alt.scroll_bottom = self.rows.saturating_sub(1);
        self.alt.saved = SavedCursor::default();
    }

    #[inline]
    fn erase_in_line(&mut self, mode: u16) {
        let cols = self.cols;
        let bg = self.bg;
        let cx = self.active().cx;
        let cy = self.active().cy;
        let row = &mut self.active_mut().viewport[cy];

        match mode {
            0 => {
                // Cursor to end of line
                row.clear_wide_overlap(cx);
                if bg == 0 {
                    row.cells.truncate(cx);
                } else {
                    row.ensure_len(cols);
                    let blank = Cell::blank_with_bg(bg);
                    for cell in &mut row.cells[cx..cols] {
                        *cell = blank;
                    }
                }
            }
            1 => {
                // Start of line through cursor inclusive
                let end = (cx + 1).min(cols);
                if end > 0 {
                    row.ensure_len(end);
                    row.clear_wide_overlap(end - 1);
                    let blank = Cell::blank_with_bg(bg);
                    for cell in &mut row.cells[..end] {
                        *cell = blank;
                    }
                }
            }
            2 => {
                // Entire line
                row.wrapped = false;
                row.has_wide = false;
                if bg == 0 {
                    row.cells.clear();
                } else {
                    row.cells.clear();
                    row.cells.resize(cols, Cell::blank_with_bg(bg));
                }
            }
            _ => {}
        }
    }

    fn erase_in_display(&mut self, mode: u16) {
        let cols = self.cols;
        let rows = self.rows;
        let bg = self.bg;
        let cy = self.active().cy;

        match mode {
            0 => {
                self.erase_in_line(0);
                let scr = self.active_mut();
                for r in (cy + 1)..rows {
                    let row = &mut scr.viewport[r];
                    row.wrapped = false;
                    row.has_wide = false;
                    if bg == 0 {
                        row.cells.clear();
                    } else {
                        row.cells.clear();
                        row.cells.resize(cols, Cell::blank_with_bg(bg));
                    }
                }
            }
            1 => {
                let scr = self.active_mut();
                for r in 0..cy {
                    let row = &mut scr.viewport[r];
                    row.wrapped = false;
                    row.has_wide = false;
                    if bg == 0 {
                        row.cells.clear();
                    } else {
                        row.cells.clear();
                        row.cells.resize(cols, Cell::blank_with_bg(bg));
                    }
                }
                self.erase_in_line(1);
            }
            2 => {
                self.active_mut().clear_viewport(bg, cols);
            }
            3 => {
                if !self.in_alt {
                    self.primary.scrollback.clear();
                }
            }
            _ => {}
        }
    }

    fn insert_blank_chars(&mut self, count: usize) {
        let cols = self.cols;
        let bg = self.bg;
        let cx = self.active().cx;
        let cy = self.active().cy;
        let n = count.min(cols.saturating_sub(cx));
        if n == 0 {
            return;
        }
        let row = &mut self.active_mut().viewport[cy];
        row.clear_wide_overlap(cx);
        row.ensure_len(cols);
        let blank = Cell::blank_with_bg(bg);
        for x in (cx + n..cols).rev() {
            row.cells[x] = row.cells[x - n];
        }
        for x in cx..cx + n {
            row.cells[x] = blank;
        }
        if cols > 0 && row.cells[cols - 1].is_wide_lead() {
            row.cells[cols - 1] = Cell::BLANK;
        }
        if bg == 0 {
            row.trim_trailing_default(cols);
        }
    }

    fn delete_chars(&mut self, count: usize) {
        let cols = self.cols;
        let bg = self.bg;
        let cx = self.active().cx;
        let cy = self.active().cy;
        let n = count.min(cols.saturating_sub(cx));
        if n == 0 {
            return;
        }
        let row = &mut self.active_mut().viewport[cy];
        row.clear_wide_overlap(cx);
        if cx + n < row.cells.len() {
            row.clear_wide_overlap(cx + n);
        }
        row.ensure_len(cols);
        let blank = Cell::blank_with_bg(bg);
        for x in cx..(cols - n) {
            row.cells[x] = row.cells[x + n];
        }
        for x in (cols - n)..cols {
            row.cells[x] = blank;
        }
        if bg == 0 {
            row.trim_trailing_default(cols);
        }
    }

    fn erase_chars(&mut self, count: usize) {
        let cols = self.cols;
        let bg = self.bg;
        let cx = self.active().cx;
        let cy = self.active().cy;
        let n = count.min(cols.saturating_sub(cx));
        if n == 0 {
            return;
        }
        let row = &mut self.active_mut().viewport[cy];
        let end = cx + n;
        if bg == 0 && end >= row.cells.len() {
            row.clear_wide_overlap(cx);
            row.cells.truncate(cx);
        } else {
            row.ensure_len(end);
            row.clear_wide_overlap(cx);
            row.clear_wide_overlap(end - 1);
            let blank = Cell::blank_with_bg(bg);
            for x in cx..end {
                row.cells[x] = blank;
            }
        }
    }

    #[inline]
    fn apply_sgr(&mut self) {
        if self.csi_param_count == 0 {
            self.fg = 0;
            self.bg = 0;
            self.attrs = 0;
            return;
        }
        let count = self.csi_param_count;
        let mut i = 0usize;
        while i < count {
            let p = self.csi_params[i];
            match p {
                0 => {
                    self.fg = 0;
                    self.bg = 0;
                    self.attrs = 0;
                }
                1 => self.attrs |= ATTR_BOLD,
                2 => self.attrs |= ATTR_DIM,
                3 => self.attrs |= ATTR_ITALIC,
                4 => {
                    if i + 1 < count && self.csi_colon[i + 1] {
                        let sub = self.csi_params[i + 1];
                        if sub == 0 {
                            self.attrs &= !ATTR_UNDERLINE;
                        } else {
                            self.attrs |= ATTR_UNDERLINE;
                        }
                        i += 1;
                    } else {
                        self.attrs |= ATTR_UNDERLINE;
                    }
                }
                5 | 6 => self.attrs |= ATTR_BLINK,
                7 => self.attrs |= ATTR_INVERSE,
                8 => self.attrs |= ATTR_INVISIBLE,
                9 => self.attrs |= ATTR_STRIKE,
                21 => self.attrs |= ATTR_UNDERLINE,
                22 => self.attrs &= !(ATTR_BOLD | ATTR_DIM),
                23 => self.attrs &= !ATTR_ITALIC,
                24 => self.attrs &= !ATTR_UNDERLINE,
                25 => self.attrs &= !ATTR_BLINK,
                27 => self.attrs &= !ATTR_INVERSE,
                28 => self.attrs &= !ATTR_INVISIBLE,
                29 => self.attrs &= !ATTR_STRIKE,
                30..=37 => self.fg = color_indexed((p - 30) as u8),
                38 => {
                    if i + 2 < count && self.csi_params[i + 1] == 5 {
                        self.fg = color_indexed((self.csi_params[i + 2] & 0xFF) as u8);
                        i += 2;
                    } else if i + 1 < count && self.csi_params[i + 1] == 2 {
                        if i + 5 < count
                            && self.csi_colon[i + 1]
                            && self.csi_colon[i + 2]
                            && self.csi_colon[i + 3]
                            && self.csi_colon[i + 4]
                            && self.csi_colon[i + 5]
                        {
                            self.fg = color_rgb(
                                (self.csi_params[i + 3] & 0xFF) as u8,
                                (self.csi_params[i + 4] & 0xFF) as u8,
                                (self.csi_params[i + 5] & 0xFF) as u8,
                            );
                            i += 5;
                        } else if i + 4 < count {
                            self.fg = color_rgb(
                                (self.csi_params[i + 2] & 0xFF) as u8,
                                (self.csi_params[i + 3] & 0xFF) as u8,
                                (self.csi_params[i + 4] & 0xFF) as u8,
                            );
                            i += 4;
                        }
                    }
                }
                39 => self.fg = 0,
                40..=47 => self.bg = color_indexed((p - 40) as u8),
                48 => {
                    if i + 2 < count && self.csi_params[i + 1] == 5 {
                        self.bg = color_indexed((self.csi_params[i + 2] & 0xFF) as u8);
                        i += 2;
                    } else if i + 1 < count && self.csi_params[i + 1] == 2 {
                        if i + 5 < count
                            && self.csi_colon[i + 1]
                            && self.csi_colon[i + 2]
                            && self.csi_colon[i + 3]
                            && self.csi_colon[i + 4]
                            && self.csi_colon[i + 5]
                        {
                            self.bg = color_rgb(
                                (self.csi_params[i + 3] & 0xFF) as u8,
                                (self.csi_params[i + 4] & 0xFF) as u8,
                                (self.csi_params[i + 5] & 0xFF) as u8,
                            );
                            i += 5;
                        } else if i + 4 < count {
                            self.bg = color_rgb(
                                (self.csi_params[i + 2] & 0xFF) as u8,
                                (self.csi_params[i + 3] & 0xFF) as u8,
                                (self.csi_params[i + 4] & 0xFF) as u8,
                            );
                            i += 4;
                        }
                    }
                }
                49 => self.bg = 0,
                53 => self.attrs |= ATTR_OVERLINE,
                55 => self.attrs &= !ATTR_OVERLINE,
                90..=97 => self.fg = color_indexed((p - 90 + 8) as u8),
                100..=107 => self.bg = color_indexed((p - 100 + 8) as u8),
                _ => {}
            }
            i += 1;
        }
    }

    fn apply_private_modes(&mut self, enable: bool, flags: &mut u32) {
        let count = self.csi_param_count;
        for idx in 0..count {
            match self.csi_params[idx] {
                1 => self.app_cursor_keys = enable,
                6 => {
                    self.origin_mode = enable;
                    let scr = self.active_mut();
                    scr.cx = 0;
                    scr.cy = if enable { scr.scroll_top } else { 0 };
                    scr.wrap_pending = false;
                }
                7 => self.autowrap_mode = enable,
                25 => self.cursor_visible = enable,
                47 | 1047 => {
                    if enable {
                        *flags |= FLAG_ALT_ENTER;
                        if !self.in_alt {
                            self.in_alt = true;
                            if self.csi_params[idx] == 1047 {
                                self.alt.clear_viewport(0, self.cols);
                            }
                            self.alt.cx = self.primary.cx.min(self.cols.saturating_sub(1));
                            self.alt.cy = self.primary.cy.min(self.rows.saturating_sub(1));
                            self.alt.wrap_pending = false;
                            self.alt.scroll_top = 0;
                            self.alt.scroll_bottom = self.rows.saturating_sub(1);
                        }
                    } else {
                        *flags |= FLAG_ALT_EXIT;
                        if self.in_alt {
                            if self.csi_params[idx] == 1047 {
                                self.alt.clear_viewport(0, self.cols);
                            }
                            self.in_alt = false;
                        }
                    }
                }
                1048 => {
                    if enable {
                        self.save_cursor();
                    } else {
                        self.restore_cursor();
                    }
                }
                1049 => {
                    if enable {
                        *flags |= FLAG_ALT_ENTER;
                        if !self.in_alt {
                            self.save_cursor();
                            self.in_alt = true;
                            self.alt.clear_viewport(0, self.cols);
                            self.alt.cx = 0;
                            self.alt.cy = 0;
                            self.alt.wrap_pending = false;
                            self.alt.scroll_top = 0;
                            self.alt.scroll_bottom = self.rows.saturating_sub(1);
                        }
                    } else {
                        *flags |= FLAG_ALT_EXIT;
                        if self.in_alt {
                            self.alt.clear_viewport(0, self.cols);
                            self.in_alt = false;
                            self.restore_cursor();
                        }
                    }
                }
                2004 => self.bracketed_paste = enable,
                _ => {}
            }
        }
    }

    #[inline]
    fn dispatch_csi(&mut self, final_byte: u8, flags: &mut u32) {
        if self.csi_intermediate != 0 {
            return;
        }
        if self.csi_prefix == b'?' {
            match final_byte {
                b'h' => self.apply_private_modes(true, flags),
                b'l' => self.apply_private_modes(false, flags),
                _ => {}
            }
            return;
        }
        if self.csi_prefix != 0 {
            return;
        }

        let cols = self.cols;
        let rows = self.rows;

        match final_byte {
            b'A' => {
                // CUU
                let n = self.param_or(0, 1);
                let scr = self.active_mut();
                scr.wrap_pending = false;
                let min_y = if scr.cy >= scr.scroll_top { scr.scroll_top } else { 0 };
                scr.cy = scr.cy.saturating_sub(n).max(min_y);
            }
            b'B' | b'e' => {
                // CUD / VPR
                let n = self.param_or(0, 1);
                let scr = self.active_mut();
                scr.wrap_pending = false;
                let max_y = if scr.cy <= scr.scroll_bottom {
                    scr.scroll_bottom
                } else {
                    rows.saturating_sub(1)
                };
                scr.cy = (scr.cy + n).min(max_y);
            }
            b'C' | b'a' => {
                // CUF / HPR
                let n = self.param_or(0, 1);
                let scr = self.active_mut();
                scr.wrap_pending = false;
                scr.cx = (scr.cx + n).min(cols.saturating_sub(1));
            }
            b'D' => {
                // CUB
                let n = self.param_or(0, 1);
                let scr = self.active_mut();
                scr.wrap_pending = false;
                scr.cx = scr.cx.saturating_sub(n);
            }
            b'E' => {
                // CNL
                let n = self.param_or(0, 1);
                let scr = self.active_mut();
                scr.wrap_pending = false;
                let max_y = if scr.cy <= scr.scroll_bottom {
                    scr.scroll_bottom
                } else {
                    rows.saturating_sub(1)
                };
                scr.cy = (scr.cy + n).min(max_y);
                scr.cx = 0;
            }
            b'F' => {
                // CPL
                let n = self.param_or(0, 1);
                let scr = self.active_mut();
                scr.wrap_pending = false;
                let min_y = if scr.cy >= scr.scroll_top { scr.scroll_top } else { 0 };
                scr.cy = scr.cy.saturating_sub(n).max(min_y);
                scr.cx = 0;
            }
            b'G' | b'`' => {
                // CHA / HPA
                let col = self.param_or(0, 1).saturating_sub(1);
                let scr = self.active_mut();
                scr.wrap_pending = false;
                scr.cx = col.min(cols.saturating_sub(1));
            }
            b'd' => {
                // VPA
                let row = self.param_or(0, 1).saturating_sub(1);
                let origin = self.origin_mode;
                let scr = self.active_mut();
                scr.wrap_pending = false;
                if origin {
                    scr.cy = (scr.scroll_top + row).min(scr.scroll_bottom);
                } else {
                    scr.cy = row.min(rows.saturating_sub(1));
                }
            }
            b'H' | b'f' => {
                // CUP / HVP
                let row = self.param_or(0, 1).saturating_sub(1);
                let col = self.param_or(1, 1).saturating_sub(1);
                let origin = self.origin_mode;
                let scr = self.active_mut();
                scr.wrap_pending = false;
                scr.cx = col.min(cols.saturating_sub(1));
                if origin {
                    scr.cy = (scr.scroll_top + row).min(scr.scroll_bottom);
                } else {
                    scr.cy = row.min(rows.saturating_sub(1));
                }
            }
            b'J' => {
                self.erase_in_display(self.param_raw(0));
            }
            b'K' => {
                self.erase_in_line(self.param_raw(0));
            }
            b'X' => {
                let n = self.param_or(0, 1);
                self.erase_chars(n);
            }
            b'@' => {
                let n = self.param_or(0, 1);
                self.insert_blank_chars(n);
            }
            b'P' => {
                let n = self.param_or(0, 1);
                self.delete_chars(n);
            }
            b'L' => {
                // IL: insert lines at cursor within scroll region
                let n = self.param_or(0, 1);
                let bg = self.bg;
                let scr = self.active_mut();
                scr.wrap_pending = false;
                if scr.cy >= scr.scroll_top && scr.cy <= scr.scroll_bottom {
                    let cy = scr.cy;
                    let bottom = scr.scroll_bottom;
                    scr.cx = 0;
                    scr.scroll_down(cy, bottom, n, cols, bg);
                }
            }
            b'M' => {
                // DL: delete lines at cursor within scroll region
                let n = self.param_or(0, 1);
                let bg = self.bg;
                let scr = self.active_mut();
                scr.wrap_pending = false;
                if scr.cy >= scr.scroll_top && scr.cy <= scr.scroll_bottom {
                    let cy = scr.cy;
                    let bottom = scr.scroll_bottom;
                    scr.cx = 0;
                    scr.scroll_up(cy, bottom, n, cols, bg, false);
                }
            }
            b'S' => {
                // SU: scroll up
                let n = self.param_or(0, 1);
                let bg = self.bg;
                let in_alt = self.in_alt;
                let scr = if in_alt { &mut self.alt } else { &mut self.primary };
                let top = scr.scroll_top;
                let bottom = scr.scroll_bottom;
                scr.scroll_up(top, bottom, n, cols, bg, !in_alt);
            }
            b'T' => {
                // SD: scroll down
                let n = self.param_or(0, 1);
                let bg = self.bg;
                let scr = self.active_mut();
                let top = scr.scroll_top;
                let bottom = scr.scroll_bottom;
                scr.scroll_down(top, bottom, n, cols, bg);
            }
            b'r' => {
                // DECSTBM: set top and bottom margins
                let top = self.param_or(0, 1).saturating_sub(1);
                let bottom = if self.csi_param_count < 2 || self.csi_params[1] == 0 {
                    rows.saturating_sub(1)
                } else {
                    (self.csi_params[1] as usize).saturating_sub(1).min(rows.saturating_sub(1))
                };
                if top < bottom && bottom < rows {
                    let origin = self.origin_mode;
                    let scr = self.active_mut();
                    scr.scroll_top = top;
                    scr.scroll_bottom = bottom;
                    scr.cx = 0;
                    scr.cy = if origin { top } else { 0 };
                    scr.wrap_pending = false;
                }
            }
            b'm' => {
                self.apply_sgr();
            }
            b's' => {
                if self.csi_param_count == 0 {
                    self.save_cursor();
                }
            }
            b'u' => {
                self.restore_cursor();
            }
            b'h' => {
                for idx in 0..self.csi_param_count {
                    if self.csi_params[idx] == 4 {
                        self.insert_mode = true;
                    }
                }
            }
            b'l' => {
                for idx in 0..self.csi_param_count {
                    if self.csi_params[idx] == 4 {
                        self.insert_mode = false;
                    }
                }
            }
            b'b' => {
                // REP: repeat preceding graphic character
                if let Some(ch) = self.last_char {
                    let n = self.param_or(0, 1).min(cols * rows);
                    for _ in 0..n {
                        self.put_char(ch);
                    }
                }
            }
            _ => {}
        }
    }

    /// Render the currently visible active viewport as plain UTF-8 text
    /// (trimmed trailing spaces per line, trailing empty rows omitted).
    pub fn render_plain_screen(&self) -> String {
        let scr = self.active();
        let cols = self.cols;
        let mut last_non_empty = 0usize;
        for (idx, row) in scr.viewport.iter().enumerate() {
            if row_has_plain_text(row, cols) {
                last_non_empty = idx + 1;
            }
        }
        if last_non_empty == 0 {
            return String::new();
        }
        let mut out = String::with_capacity(last_non_empty * (cols.min(80) + 1));
        for (idx, row) in scr.viewport[..last_non_empty].iter().enumerate() {
            if idx > 0 {
                out.push('\n');
            }
            let end = row_plain_end(row, cols);
            for cell in &row.cells[..end] {
                if cell.is_wide_cont() {
                    continue;
                }
                if cell.ch == 0 {
                    out.push(' ');
                } else if let Some(ch) = char::from_u32(cell.ch) {
                    out.push(ch);
                }
            }
        }
        out
    }

    /// Return every viewport row's right-trimmed text alongside its wrap flag.
    pub fn read_viewport_lines(&self) -> Vec<(String, bool)> {
        let scr = self.active();
        let cols = self.cols;
        let mut out = Vec::with_capacity(scr.viewport.len());
        for row in &scr.viewport {
            let end = row_plain_end(row, cols);
            let mut text = String::with_capacity(end);
            for cell in &row.cells[..end] {
                if cell.is_wide_cont() {
                    continue;
                }
                if cell.ch == 0 {
                    text.push(' ');
                } else if let Some(ch) = char::from_u32(cell.ch) {
                    text.push(ch);
                }
            }
            out.push((text, row.wrapped));
        }
        out
    }

    /// Return every viewport row's visible cells with dim and inverse bits
    /// (bit 0 = dim, bit 1 = inverse). Trailing default blanks are omitted.
    pub fn read_viewport_cells(&self) -> Vec<Vec<(u32, u8)>> {
        let scr = self.active();
        let cols = self.cols;
        let mut rows = Vec::with_capacity(scr.viewport.len());
        for row in &scr.viewport {
            let mut end = row.cells.len().min(cols);
            while end > 0 {
                let c = &row.cells[end - 1];
                let styled = (c.attrs & (ATTR_DIM | ATTR_INVERSE)) != 0;
                if !styled && (c.ch == 0 || c.ch == b' ' as u32) {
                    end -= 1;
                } else {
                    break;
                }
            }
            let mut cells = Vec::with_capacity(end);
            for cell in &row.cells[..end] {
                if cell.is_wide_cont() {
                    continue;
                }
                let mut bits = 0u8;
                if (cell.attrs & ATTR_DIM) != 0 {
                    bits |= 1;
                }
                if (cell.attrs & ATTR_INVERSE) != 0 {
                    bits |= 2;
                }
                cells.push((cell.ch, bits));
            }
            rows.push(cells);
        }
        rows
    }

    /// Serialize the compact current screen + retained scrollback lines into an ANSI replay buffer
    /// and reset the detached dirty flag. Returns an empty `Vec` if nothing changed while detached.
    /// When `clear_scrollback` is false, CSI 3J is omitted so the renderer preserves pre-pause scrollback.
    pub fn take_detached_replay(&mut self, clear_scrollback: bool) -> Vec<u8> {
        if !self.detached_dirty {
            return Vec::new();
        }
        // Compute estimated capacity before clearing detached_dirty, since
        // detached_bytes() returns 0 once detached_dirty is false.
        let cap = self.detached_bytes().max(256);
        self.detached_dirty = false;

        let cols = self.cols;
        let rows = self.rows;
        let mut out = String::with_capacity(cap);

        // Reset target terminal into a clean normal screen and home cursor.
        if clear_scrollback {
            out.push_str("\x1b[?1049l\x1b[0m\x1b[r\x1b[2J\x1b[3J\x1b[H");
        } else {
            out.push_str("\x1b[?1049l\x1b[0m\x1b[r\x1b[2J\x1b[H");
        }

        let sb_len = self.primary.scrollback.len();
        let mut pen = SgrPen::default();

        if sb_len > 0 {
            // Emit all retained scrollback rows + all viewport rows so xterm restores exact baseY and viewport rows.
            let total = sb_len + rows;
            for idx in 0..total {
                let row = if idx < sb_len {
                    &self.primary.scrollback[idx]
                } else {
                    &self.primary.viewport[idx - sb_len]
                };
                let next_wrapped = if idx + 1 < total {
                    let next = if idx + 1 < sb_len {
                        &self.primary.scrollback[idx + 1]
                    } else {
                        &self.primary.viewport[idx + 1 - sb_len]
                    };
                    next.wrapped
                } else {
                    false
                };
                serialize_row(&mut out, row, cols, next_wrapped, &mut pen);
                if idx + 1 < total && !next_wrapped {
                    pen.reset_if_needed(&mut out);
                    out.push_str("\r\n");
                }
            }
        } else {
            // No scrollback: emit rows 0..=last_content_row.
            let mut last_content: Option<usize> = None;
            for r in (0..rows).rev() {
                if self.primary.viewport[r].content_end(cols) > 0 {
                    last_content = Some(r);
                    break;
                }
            }
            if let Some(last_r) = last_content {
                for r in 0..=last_r {
                    let row = &self.primary.viewport[r];
                    let next_wrapped = r + 1 <= last_r && self.primary.viewport[r + 1].wrapped;
                    serialize_row(&mut out, row, cols, next_wrapped, &mut pen);
                    if r < last_r && !next_wrapped {
                        pen.reset_if_needed(&mut out);
                        out.push_str("\r\n");
                    }
                }
            }
        }

        pen.reset_if_needed(&mut out);

        // Restore normal screen scroll margins and cursor position.
        if self.primary.scroll_top != 0 || self.primary.scroll_bottom != rows.saturating_sub(1) {
            let _ = write!(
                out,
                "\x1b[{};{}r",
                self.primary.scroll_top + 1,
                self.primary.scroll_bottom + 1
            );
        }
        let _ = write!(out, "\x1b[{};{}H", self.primary.cy + 1, self.primary.cx + 1);

        if !self.autowrap_mode {
            out.push_str("\x1b[?7l");
        }
        if self.insert_mode {
            out.push_str("\x1b[4h");
        }

        if self.in_alt {
            // ?1049h saves the primary cursor placed above and enters a clean alternate screen.
            out.push_str("\x1b[?1049h\x1b[0m\x1b[H");
            let mut alt_pen = SgrPen::default();
            for r in 0..rows {
                let row = &self.alt.viewport[r];
                let end = row.content_end(cols);
                if end == 0 {
                    continue;
                }
                let _ = write!(out, "\x1b[{};1H", r + 1);
                serialize_row_range(&mut out, row, end, &mut alt_pen);
                alt_pen.reset_if_needed(&mut out);
            }
            if self.alt.scroll_top != 0 || self.alt.scroll_bottom != rows.saturating_sub(1) {
                let _ = write!(
                    out,
                    "\x1b[{};{}r",
                    self.alt.scroll_top + 1,
                    self.alt.scroll_bottom + 1
                );
            }
            let _ = write!(out, "\x1b[{};{}H", self.alt.cy + 1, self.alt.cx + 1);
        }

        // Restore active pen state so live output immediately after replay inherits it.
        let mut live_pen = SgrPen::default();
        live_pen.transition(&mut out, self.fg, self.bg, self.attrs & ATTR_STYLE_MASK);

        // Restore private modes.
        if !self.cursor_visible {
            out.push_str("\x1b[?25l");
        } else {
            out.push_str("\x1b[?25h");
        }
        if self.app_cursor_keys {
            out.push_str("\x1b[?1h");
        }
        if self.bracketed_paste {
            out.push_str("\x1b[?2004h");
        }

        out.into_bytes()
    }

    /// Serialize the screen in canonical resume form matching
    /// `serializeForResume` in `src/main/terminal-scrollback-render.ts`.
    pub fn serialize_for_resume(&self, max_lines: usize, max_chars: usize) -> String {
        let cols = self.cols;
        let rows = self.rows;
        let total = self.primary.scrollback.len() + self.primary.viewport.len();
        let viewport_end = total.saturating_sub(1);
        let (lines, _) = if total > 0 {
            collect_canonical_lines(&self.primary, cols, viewport_end, max_lines, max_chars, rows)
        } else {
            (Vec::new(), 0)
        };

        let est: usize = lines.iter().map(|l| l.len() + 2).sum::<usize>() + 64;
        let mut out = String::with_capacity(est);
        for (i, line) in lines.iter().enumerate() {
            if i > 0 {
                out.push_str("\r\n");
            }
            out.push_str(line);
        }
        if self.primary.scroll_top > 0 || self.primary.scroll_bottom < rows.saturating_sub(1) {
            let _ = write!(
                out,
                "\x1b[{};{}r",
                self.primary.scroll_top + 1,
                self.primary.scroll_bottom + 1
            );
        }
        let _ = write!(out, "\x1b[{};{}H", self.primary.cy + 1, self.primary.cx + 1);
        if !self.autowrap_mode {
            out.push_str("\x1b[?7l");
        }
        if self.insert_mode {
            out.push_str("\x1b[4h");
        }
        if self.in_alt {
            out.push_str("\x1b[?1049h\x1b[H");
            for r in 0..rows {
                let row = &self.alt.viewport[r];
                let end = row_render_content_end(row, cols);
                if end == 0 {
                    continue;
                }
                let _ = write!(out, "\x1b[{};1H", r + 1);
                let mut pen = CanonicalSgrPen::default();
                serialize_canonical_cells(&mut out, row, end, &mut pen);
                pen.reset_if_needed(&mut out);
            }
            if self.alt.scroll_top > 0 || self.alt.scroll_bottom < rows.saturating_sub(1) {
                let _ = write!(
                    out,
                    "\x1b[{};{}r",
                    self.alt.scroll_top + 1,
                    self.alt.scroll_bottom + 1
                );
            }
            let _ = write!(out, "\x1b[{};{}H", self.alt.cy + 1, self.alt.cx + 1);
        }
        out
    }

    /// Serialize logical lines in inert display form matching
    /// `serializeForDisplay` in `src/main/terminal-scrollback-render.ts`.
    pub fn serialize_for_display(&self, max_lines: usize, max_chars: usize) -> String {
        let cols = self.cols;
        let mut alt_parts: Vec<String> = Vec::new();
        let mut budget_lines = max_lines;
        let mut budget_chars = max_chars;

        if self.in_alt {
            if let Some(last_alt) = last_render_content_row(&self.alt, cols) {
                let (frame_lines, first_row) =
                    collect_canonical_lines(&self.alt, cols, last_alt, max_lines, max_chars, 0);
                let used_chars: usize = frame_lines.iter().map(|l| utf16_len(l) + 2).sum();
                let used_rows = last_alt.saturating_sub(first_row) + 1;
                budget_lines = max_lines.saturating_sub(used_rows);
                budget_chars = max_chars.saturating_sub(used_chars);
                alt_parts = frame_lines;
            }
        }

        let history = match last_render_content_row(&self.primary, cols) {
            Some(last_normal) => {
                collect_canonical_lines(&self.primary, cols, last_normal, budget_lines, budget_chars, 0).0
            }
            None => Vec::new(),
        };

        let total_lines = history.len() + alt_parts.len();
        if total_lines == 0 {
            return String::new();
        }
        let est: usize = history
            .iter()
            .chain(alt_parts.iter())
            .map(|l| l.len() + 2)
            .sum();
        let mut out = String::with_capacity(est);
        for line in history.iter().chain(alt_parts.iter()) {
            out.push_str(line);
            out.push_str("\r\n");
        }
        out
    }

    /// Render the active buffer into wrapped logical plain-text lines matching
    /// `renderTerminalScreen` in `src/main/agent-terminal-io.ts`.
    pub fn read_active_screen_lines(&self, max_lines: usize) -> (Vec<String>, bool) {
        let scr = self.active();
        let cols = self.cols;
        let mut out: Vec<String> = Vec::with_capacity(scr.scrollback.len() + scr.viewport.len());
        for row in scr.scrollback.iter().chain(scr.viewport.iter()) {
            let end = row_plain_end(row, cols);
            let mut text = String::with_capacity(end);
            for cell in &row.cells[..end] {
                if cell.is_wide_cont() {
                    continue;
                }
                if cell.ch == 0 {
                    text.push(' ');
                } else if let Some(ch) = char::from_u32(cell.ch) {
                    text.push(ch);
                }
            }
            if row.wrapped && !out.is_empty() {
                if let Some(last) = out.last_mut() {
                    last.push_str(&text);
                }
            } else {
                out.push(text);
            }
        }
        while let Some(last) = out.last() {
            if last.trim().is_empty() {
                out.pop();
            } else {
                break;
            }
        }
        if max_lines > 0 && out.len() > max_lines {
            let drop_n = out.len() - max_lines;
            out.drain(..drop_n);
        }
        (out, self.in_alt)
    }
}

#[inline]
fn utf16_len(s: &str) -> usize {
    if s.is_ascii() {
        s.len()
    } else {
        s.encode_utf16().count()
    }
}

/// One past the last cell that shows a glyph, a colored background, or inverse.
/// Matches `contentEnd` in `src/main/terminal-scrollback-render.ts`.
#[inline]
fn row_render_content_end(row: &Row, cols: usize) -> usize {
    let mut end = row.cells.len().min(cols);
    while end > 0 {
        let cell = &row.cells[end - 1];
        let is_blank_char = cell.ch == 0 || cell.ch == b' ' as u32;
        if !is_blank_char || cell.bg != 0 || (cell.attrs & ATTR_INVERSE) != 0 {
            return end;
        }
        end -= 1;
    }
    0
}

#[inline]
fn screen_row(scr: &Screen, idx: usize) -> &Row {
    let sb_len = scr.scrollback.len();
    if idx < sb_len {
        &scr.scrollback[idx]
    } else {
        &scr.viewport[idx - sb_len]
    }
}

fn last_render_content_row(scr: &Screen, cols: usize) -> Option<usize> {
    let total = scr.scrollback.len() + scr.viewport.len();
    for idx in (0..total).rev() {
        if row_render_content_end(screen_row(scr, idx), cols) > 0 {
            return Some(idx);
        }
    }
    None
}

#[derive(Default, Clone, Copy, PartialEq, Eq)]
struct CanonicalSgrPen {
    fg: u32,
    bg: u32,
    attrs: u16,
}

impl CanonicalSgrPen {
    #[inline]
    fn is_default(&self) -> bool {
        self.fg == 0 && self.bg == 0 && self.attrs == 0
    }

    #[inline]
    fn reset_if_needed(&mut self, out: &mut String) {
        if !self.is_default() {
            out.push_str("\x1b[0m");
            self.fg = 0;
            self.bg = 0;
            self.attrs = 0;
        }
    }

    fn transition(&mut self, out: &mut String, fg: u32, bg: u32, attrs: u16) {
        if self.fg == fg && self.bg == bg && self.attrs == attrs {
            return;
        }
        self.fg = fg;
        self.bg = bg;
        self.attrs = attrs;
        if fg == 0 && bg == 0 && attrs == 0 {
            out.push_str("\x1b[0m");
            return;
        }
        out.push_str("\x1b[0");
        const ATTR_CODES: [(u16, &str); 9] = [
            (ATTR_BOLD, ";1"),
            (ATTR_DIM, ";2"),
            (ATTR_ITALIC, ";3"),
            (ATTR_UNDERLINE, ";4"),
            (ATTR_BLINK, ";5"),
            (ATTR_INVERSE, ";7"),
            (ATTR_INVISIBLE, ";8"),
            (ATTR_STRIKE, ";9"),
            (ATTR_OVERLINE, ";53"),
        ];
        for (bit, code) in ATTR_CODES {
            if (attrs & bit) != 0 {
                out.push_str(code);
            }
        }
        if fg != 0 {
            out.push(';');
            write_color_param(out, fg, true);
        }
        if bg != 0 {
            out.push(';');
            write_color_param(out, bg, false);
        }
        out.push('m');
    }
}

fn serialize_canonical_cells(
    out: &mut String,
    row: &Row,
    end: usize,
    pen: &mut CanonicalSgrPen,
) {
    let actual = row.cells.len().min(end);
    for cell in &row.cells[..actual] {
        if cell.is_wide_cont() {
            continue;
        }
        pen.transition(out, cell.fg, cell.bg, cell.attrs & ATTR_STYLE_MASK);
        if cell.ch == 0 {
            out.push(' ');
        } else if let Some(ch) = char::from_u32(cell.ch) {
            out.push(ch);
        } else {
            out.push(' ');
        }
    }
    if end > actual {
        pen.transition(out, 0, 0, 0);
        for _ in actual..end {
            out.push(' ');
        }
    }
}

fn serialize_canonical_logical_line(
    scr: &Screen,
    cols: usize,
    start: usize,
    end: usize,
) -> String {
    let mut pen = CanonicalSgrPen::default();
    let mut out = String::with_capacity((end - start + 1) * cols.min(80));
    for r in start..=end {
        let row = screen_row(scr, r);
        let width = if r < end {
            cols
        } else {
            row_render_content_end(row, cols)
        };
        serialize_canonical_cells(&mut out, row, width, &mut pen);
    }
    pen.reset_if_needed(&mut out);
    out
}

fn collect_canonical_lines(
    scr: &Screen,
    cols: usize,
    last_row: usize,
    max_lines: usize,
    max_chars: usize,
    keep_rows: usize,
) -> (Vec<String>, usize) {
    let mut lines: Vec<String> = Vec::new();
    let mut rows_used = 0usize;
    let mut chars = 0usize;
    let mut row = last_row as isize;
    let mut first_row = last_row + 1;

    while row >= 0 {
        let cur = row as usize;
        let mut start = cur;
        while start > 0 && screen_row(scr, start).wrapped {
            start -= 1;
        }
        let height = cur - start + 1;
        let text = serialize_canonical_logical_line(scr, cols, start, cur);
        let text_len = utf16_len(&text);
        let mandatory = (last_row - cur) < keep_rows;
        if !mandatory && (rows_used + height > max_lines || chars + text_len + 2 > max_chars) {
            break;
        }
        lines.push(text);
        rows_used += height;
        chars += text_len + 2;
        first_row = start;
        row = start as isize - 1;
    }

    lines.reverse();
    (lines, first_row)
}

fn row_plain_end(row: &Row, cols: usize) -> usize {
    let mut end = row.cells.len().min(cols);
    while end > 0 {
        let ch = row.cells[end - 1].ch;
        if ch == 0 || ch == b' ' as u32 {
            end -= 1;
        } else {
            break;
        }
    }
    end
}

fn row_has_plain_text(row: &Row, cols: usize) -> bool {
    row_plain_end(row, cols) > 0
}

#[derive(Default, Clone, Copy)]
struct SgrPen {
    fg: u32,
    bg: u32,
    attrs: u16,
}

impl SgrPen {
    #[inline]
    fn reset_if_needed(&mut self, out: &mut String) {
        if self.fg != 0 || self.bg != 0 || self.attrs != 0 {
            out.push_str("\x1b[0m");
            self.fg = 0;
            self.bg = 0;
            self.attrs = 0;
        }
    }

    fn transition(&mut self, out: &mut String, fg: u32, bg: u32, attrs: u16) {
        if self.fg == fg && self.bg == bg && self.attrs == attrs {
            return;
        }
        if fg == 0 && bg == 0 && attrs == 0 {
            out.push_str("\x1b[0m");
            self.fg = 0;
            self.bg = 0;
            self.attrs = 0;
            return;
        }

        let cleared_attrs = self.attrs & !attrs;
        let full_reset = cleared_attrs != 0;

        out.push_str("\x1b[");
        let mut first = true;
        let mut sep = |s: &mut String| {
            if !first {
                s.push(';');
            }
            first = false;
        };

        let emit_attrs = if full_reset {
            sep(out);
            out.push('0');
            attrs
        } else {
            attrs & !self.attrs
        };

        const ATTR_CODES: [(u16, &str); 9] = [
            (ATTR_BOLD, "1"),
            (ATTR_DIM, "2"),
            (ATTR_ITALIC, "3"),
            (ATTR_UNDERLINE, "4"),
            (ATTR_BLINK, "5"),
            (ATTR_INVERSE, "7"),
            (ATTR_INVISIBLE, "8"),
            (ATTR_STRIKE, "9"),
            (ATTR_OVERLINE, "53"),
        ];
        for (bit, code) in ATTR_CODES {
            if (emit_attrs & bit) != 0 {
                sep(out);
                out.push_str(code);
            }
        }

        let need_fg = if full_reset { fg != 0 } else { fg != self.fg };
        if need_fg {
            sep(out);
            write_color_param(out, fg, true);
        }

        let need_bg = if full_reset { bg != 0 } else { bg != self.bg };
        if need_bg {
            sep(out);
            write_color_param(out, bg, false);
        }

        out.push('m');
        self.fg = fg;
        self.bg = bg;
        self.attrs = attrs;
    }
}

fn write_color_param(out: &mut String, color: u32, is_fg: bool) {
    let tag = color >> COLOR_TAG_SHIFT;
    match tag {
        COLOR_TAG_DEFAULT => {
            out.push_str(if is_fg { "39" } else { "49" });
        }
        COLOR_TAG_INDEXED => {
            let n = (color & 0xFF) as u8;
            if n < 8 {
                let _ = write!(out, "{}", if is_fg { 30 + n } else { 40 + n });
            } else if n < 16 {
                let _ = write!(out, "{}", if is_fg { 90 + (n - 8) } else { 100 + (n - 8) });
            } else {
                let _ = write!(out, "{};5;{}", if is_fg { 38 } else { 48 }, n);
            }
        }
        COLOR_TAG_RGB => {
            let r = (color >> 16) & 0xFF;
            let g = (color >> 8) & 0xFF;
            let b = color & 0xFF;
            let _ = write!(out, "{};2;{};{};{}", if is_fg { 38 } else { 48 }, r, g, b);
        }
        _ => {
            out.push_str(if is_fg { "39" } else { "49" });
        }
    }
}

fn serialize_row_range(out: &mut String, row: &Row, end: usize, pen: &mut SgrPen) {
    let actual = row.cells.len().min(end);
    for cell in &row.cells[..actual] {
        if cell.is_wide_cont() {
            continue;
        }
        pen.transition(out, cell.fg, cell.bg, cell.attrs & ATTR_STYLE_MASK);
        if cell.ch == 0 {
            out.push(' ');
        } else if let Some(ch) = char::from_u32(cell.ch) {
            out.push(ch);
        } else {
            out.push(' ');
        }
    }
    if end > actual {
        pen.transition(out, 0, 0, 0);
        for _ in actual..end {
            out.push(' ');
        }
    }
}

fn serialize_row(out: &mut String, row: &Row, cols: usize, pad_full_width: bool, pen: &mut SgrPen) {
    let end = if pad_full_width {
        cols
    } else {
        row.content_end(cols)
    };
    serialize_row_range(out, row, end, pen);
}

/// Safe double-dispose wrapper owned by `napi_create_external`.
pub struct VtHandleBox {
    pub inner: Option<Box<VtState>>,
}

impl VtHandleBox {
    pub fn new(state: VtState) -> Self {
        Self {
            inner: Some(Box::new(state)),
        }
    }

    pub fn dispose(&mut self) {
        self.inner = None;
    }
}
