use super::*;
use gpui_kit::{ClipboardItem, Pixels, Point, ScrollDelta, ScrollEvent};
use p0_terminal::ScreenSnapshot;

// TerminalEngine only exposes application cursor mode. Keep DECSET/DECRST state
// across stream boundaries, including when the snapshot ends inside a CSI.
pub(super) struct InputState {
    sequence: String,
    alternate: bool,
    alternate_scroll: bool,
    mouse: bool,
    sgr: bool,
    bracketed: bool,
    remainder: f32,
    pub selection: Option<Selection>,
}

impl Default for InputState {
    fn default() -> Self {
        Self {
            sequence: String::new(),
            alternate: false,
            // On until a program turns it off, as in the web's terminal: `less` never asks.
            alternate_scroll: true,
            mouse: false,
            sgr: false,
            bracketed: false,
            remainder: 0.0,
            selection: None,
        }
    }
}

impl InputState {
    pub fn feed(&mut self, data: &str) {
        for byte in data.bytes() {
            match byte {
                27 => {
                    self.sequence.clear();
                    self.sequence.push('\x1b');
                }
                _ if self.sequence.is_empty() => {}
                b'c' if self.sequence == "\x1b" => *self = Self::default(),
                b'[' if self.sequence == "\x1b" => self.sequence.push('['),
                b'?' if self.sequence == "\x1b[" => self.sequence.push('?'),
                b'0'..=b'9' | b';' if self.sequence.len() >= 3 && self.sequence.len() < 128 => {
                    self.sequence.push(byte as char)
                }
                b'h' | b'l' => {
                    let enabled = byte == b'h';
                    if let Some(params) = self.sequence.strip_prefix("\x1b[?") {
                        for mode in params.split(';') {
                            match mode {
                                "47" | "1047" | "1049" => self.alternate = enabled,
                                "1000" | "1002" | "1003" => self.mouse = enabled,
                                "1006" => self.sgr = enabled,
                                "1007" => self.alternate_scroll = enabled,
                                "2004" => self.bracketed = enabled,
                                _ => {}
                            }
                        }
                    }
                    self.sequence.clear();
                }
                _ => self.sequence.clear(),
            }
        }
    }

    fn paste(&self, text: &str) -> String {
        let text = text.replace("\r\n", "\r").replace('\n', "\r");
        if self.bracketed {
            format!(
                "\x1b[200~{}\x1b[201~",
                text.replace(
                    |c: char| c == '\x1b' || ('\u{80}'..='\u{9f}').contains(&c),
                    ""
                )
            )
        } else {
            text
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct Selection {
    anchor: usize,
    head: usize,
}

impl Selection {
    pub fn caret(index: usize) -> Self {
        Self {
            anchor: index,
            head: index,
        }
    }

    pub fn range(self) -> Range<usize> {
        self.anchor.min(self.head)..self.anchor.max(self.head)
    }

    pub fn start(screen: &ScreenSnapshot, index: usize, clicks: usize) -> Self {
        let width = screen.rows[0].len();
        let line = index / width * width;
        let row = &screen.rows[index / width];
        let mut selected = Self::caret(index);
        if clicks >= 3 {
            selected.anchor = line;
            selected.head = line + width;
        } else if clicks == 2 {
            let class = |c: char| (c.is_whitespace(), c.is_alphanumeric() || c == '_');
            let kind = class(row[index - line].ch);
            while selected.anchor > line && class(row[selected.anchor - line - 1].ch) == kind {
                selected.anchor -= 1;
            }
            while selected.head < line + width && class(row[selected.head - line].ch) == kind {
                selected.head += 1;
            }
        }
        selected
    }

    pub fn extend(&mut self, index: usize) {
        self.head = index;
    }

    fn text(self, screen: &ScreenSnapshot) -> String {
        let width = screen.rows[0].len();
        let range = self.range();
        let mut lines = Vec::new();
        for (i, row) in screen.rows.iter().enumerate() {
            let start = range.start.saturating_sub(i * width);
            let end = range.end.saturating_sub(i * width).min(width);
            if start >= end {
                continue;
            }
            let line: String = (start..end)
                .filter(|&j| j == 0 || !row[j - 1].wide)
                .map(|j| row[j].ch)
                .collect();
            lines.push(line.trim_end().to_owned());
        }
        lines.join("\n")
    }
}

pub(super) fn cell(
    position: Point<Pixels>,
    origin: Point<Pixels>,
    size: (u16, u16),
    width_px: f32,
) -> usize {
    let col = (f32::from(position.x - origin.x) / width_px) as usize;
    let row = (f32::from(position.y - origin.y) / LINE_HEIGHT) as usize;
    let width = size.0 as usize;
    row.min(size.1 as usize - 1) * width + col.min(width - 1)
}

// Drag endpoints are insertion boundaries, including after the last cell.
pub(super) fn boundary(
    position: Point<Pixels>,
    origin: Point<Pixels>,
    size: (u16, u16),
    width_px: f32,
) -> usize {
    let index = cell(position, origin, size, width_px);
    let x = f32::from(position.x - origin.x) / width_px;
    index + usize::from(x >= (index % size.0 as usize) as f32 + 0.5)
}

pub(super) fn link_at(screen: &ScreenSnapshot, index: usize) -> Option<String> {
    let width = screen.rows[0].len();
    let row = &screen.rows[index / width];
    let col = index % width;
    let boundary = |c: char| c.is_whitespace() || matches!(c, '<' | '>' | '"' | '\'' | '`' | '|');
    let start = row[..col]
        .iter()
        .rposition(|c| boundary(c.ch))
        .map_or(0, |i| i + 1);
    let token: String = row[start..]
        .iter()
        .take_while(|c| !boundary(c.ch))
        .map(|c| c.ch)
        .collect();
    let url = token.trim_start_matches(['(', '[', '{']);
    let first = start + token.len() - url.len();
    let mut url = url.trim_end_matches(['.', ',', ';', ':', '!']);
    for (left, right) in [('(', ')'), ('[', ']'), ('{', '}')] {
        while url.ends_with(right) && url.matches(right).count() > url.matches(left).count() {
            url = &url[..url.len() - 1];
        }
    }
    ((first..first + url.chars().count()).contains(&col)
        && (url.starts_with("https://") || url.starts_with("http://"))
        && url::Url::parse(url).is_ok())
    .then(|| url.to_owned())
}

impl TerminalShared {
    pub(super) fn selected_text(&self) -> Option<String> {
        let selection = self.input.selection.filter(|s| !s.range().is_empty())?;
        Some(selection.text(&self.engine.snapshot()))
    }

    pub(super) fn wheel(
        &mut self,
        event: &ScrollEvent,
        origin: Point<Pixels>,
        width_px: f32,
    ) -> Option<String> {
        let size = self.engine.size();
        let state = &mut self.input;
        state.remainder += match event.delta {
            ScrollDelta::Lines(delta) => delta.y,
            ScrollDelta::Pixels(delta) => f32::from(delta.y) / LINE_HEIGHT,
        };
        let lines = state.remainder.trunc() as i32;
        state.remainder = state.remainder.fract();
        if lines == 0 {
            return None;
        }
        if state.alternate && !event.modifiers.shift {
            let data = if state.mouse {
                let index = cell(event.position, origin, size, width_px);
                let (x, y) = (index % size.0 as usize + 1, index / size.0 as usize + 1);
                let code: u8 = if lines > 0 { 64 } else { 65 };
                if state.sgr {
                    format!("\x1b[<{code};{x};{y}M")
                } else {
                    format!(
                        "\x1b[M{}{}{}",
                        (code + 32) as char,
                        (x.min(223) + 32) as u8 as char,
                        (y.min(223) + 32) as u8 as char
                    )
                }
            } else if state.alternate_scroll {
                let key = if lines > 0 { Key::Up } else { Key::Down };
                String::from_utf8(encode_key(
                    key,
                    Modifiers::default(),
                    self.engine.app_cursor_mode(),
                ))
                .unwrap()
            } else {
                return None;
            };
            return Some(data.repeat(lines.unsigned_abs().min(100) as usize));
        }
        state.selection = None;
        self.engine.scroll_display(lines);
        None
    }
}

impl crate::bridge::AttachedTerminal {
    pub(crate) fn key(&self, event: &KeyDownEvent, cx: &mut Context<P0App>) -> bool {
        let mut term = self.shared().lock().unwrap();
        let ks = &event.keystroke;
        let m = ks.modifiers;
        let shortcut = if cfg!(target_os = "macos") {
            m.platform
        } else {
            m.control && m.shift
        };
        let key = ks.key.as_str();
        let insert = !cfg!(target_os = "macos") && key == "insert" && !m.alt && !m.platform;
        if (key == "c" && (shortcut || (!cfg!(target_os = "macos") && m.control && !m.alt)))
            || (insert && m.control && !m.shift)
        {
            if let Some(text) = term.selected_text() {
                drop(term);
                cx.write_to_clipboard(ClipboardItem::new_string(text));
                return true;
            }
            if shortcut || insert {
                return true;
            }
        }
        if m.shift && matches!(key, "pageup" | "pagedown") && !term.input.alternate {
            let page = i32::from(term.engine.size().1);
            term.engine
                .scroll_display(if key == "pageup" { page } else { -page });
            term.input.selection = None;
            return true;
        }
        let data = if (shortcut && key == "v") || (insert && m.shift && !m.control) {
            let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) else {
                return true;
            };
            term.input.paste(&text)
        } else if let Some(bytes) = key_bytes(event, term.engine.app_cursor_mode()) {
            String::from_utf8_lossy(&bytes).into_owned()
        } else {
            return false;
        };
        drop(term);
        self.write(data);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reverse_drag_word_and_line_copy_by_cell() {
        let mut engine = AlacrittyEngine::new(14, 3);
        engine.feed("one foo_bar!\r\n界 ok".as_bytes());
        let screen = engine.snapshot();
        let mut drag = Selection::start(&screen, 19, 1);
        drag.extend(4);
        assert_eq!(drag.text(&screen), "foo_bar!\n界 ok");
        assert_eq!(Selection::start(&screen, 8, 2).text(&screen), "foo_bar");
        assert_eq!(Selection::start(&screen, 17, 3).text(&screen), "界 ok");
    }

    #[test]
    fn paste_tracks_split_private_modes_and_cannot_end_the_bracket_early() {
        let mut modes = InputState::default();
        modes.feed("\x1b[?1049;20");
        modes.feed("04h");
        assert_eq!(
            modes.paste("a\r\nb\n\x1b[201~"),
            "\x1b[200~a\rb\r[201~\x1b[201~"
        );
        modes.feed("\x1b[?2004l");
        assert_eq!(modes.paste("a\nb"), "a\rb");
    }

    #[test]
    fn output_that_moves_the_selected_text_drops_the_selection() {
        let shared = new_shared(20, 3);
        let mut term = shared.lock().unwrap();
        term.feed("one\r\ntwo");
        term.input.selection = Some(Selection::start(&term.engine.snapshot(), 0, 2));
        term.feed(" more");
        assert_eq!(term.selected_text().as_deref(), Some("one"));
        term.feed("\r\nthree\r\nfour");
        assert_eq!(term.selected_text(), None);
    }

    #[test]
    fn only_the_clicked_web_address_opens() {
        let mut engine = AlacrittyEngine::new(80, 2);
        engine.feed(b"(https://example.com/a(b)). http://localhost:8080 file:///tmp/a");
        let screen = engine.snapshot();
        assert_eq!(
            link_at(&screen, 4).as_deref(),
            Some("https://example.com/a(b)")
        );
        assert_eq!(link_at(&screen, 26), None);
        assert_eq!(
            link_at(&screen, 33).as_deref(),
            Some("http://localhost:8080")
        );
        assert_eq!(link_at(&screen, 55), None);
    }

    #[test]
    fn wheel_prefers_requested_mouse_reports_then_arrows_over_history() {
        let shared = new_shared(20, 3);
        let mut term = shared.lock().unwrap();
        let event = ScrollEvent {
            delta: ScrollDelta::Lines(gpui_kit::point(0., 1.)),
            ..Default::default()
        };
        let origin = Point::default();
        term.feed("a\r\nb\r\nc\r\nd");
        assert_eq!(term.wheel(&event, origin, CELL_WIDTH), None);
        assert_eq!(term.engine.snapshot().display_offset, 1);
        term.bottom();
        assert_eq!(term.engine.snapshot().display_offset, 0);
        term.feed("\x1b[?1049h\x1b[?1000;1006h");
        assert_eq!(
            term.wheel(&event, origin, CELL_WIDTH).as_deref(),
            Some("\x1b[<64;1;1M")
        );
        term.feed("\x1b[?1000l");
        assert_eq!(
            term.wheel(&event, origin, CELL_WIDTH).as_deref(),
            Some("\x1b[A")
        );
    }
}
