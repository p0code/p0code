use super::*;
use crate::a11y::Named as _;
use crate::bridge::{AppBridge, AttachedTerminal, StreamTask};
use std::collections::HashMap;

#[derive(Default)]
pub(crate) struct Sessions {
    pub ids: HashSet<String>,
    pub ready: bool,
    pub unavailable: bool,
    /// The run of the server the last snapshot came from.
    manager: Option<String>,
    /// The ids that server run has named. One just added here is not among them yet.
    listed: HashSet<String>,
}

impl Sessions {
    /// After a reconnect to the same server run, a terminal it no longer lists was closed
    /// meanwhile. A restarted server lists none of the terminals that attaching again is about
    /// to bring back, so those stay.
    pub fn snapshot(&mut self, manager: Option<&str>, ids: HashSet<String>) {
        if manager.is_some() && manager == self.manager.as_deref() {
            let listed = &self.listed;
            self.ids
                .retain(|id| ids.contains(id) || !listed.contains(id));
        }
        self.manager = manager.map(str::to_owned);
        self.ids.extend(ids.iter().cloned());
        self.listed = ids;
        self.ready = true;
        self.unavailable = false;
    }

    /// Whether the terminal is new here.
    pub fn upsert(&mut self, id: String) -> bool {
        self.listed.insert(id.clone());
        self.ids.insert(id)
    }

    pub fn remove(&mut self, id: &str) -> bool {
        self.listed.remove(id);
        self.ids.remove(id)
    }
}

pub(crate) struct Tabs {
    sessions: Arc<Mutex<Sessions>>,
    _stream: Option<StreamTask>,
    ids: Vec<String>,
    pub active: String,
    attached: HashMap<String, AttachedTerminal>,
    cwd: String,
    thread: ThreadKey,
}

fn number(id: &str) -> Option<usize> {
    id.strip_prefix("term-")
        .or_else(|| id.strip_prefix("terminal-"))?
        .split('-')
        .next()?
        .parse()
        .ok()
}

impl Tabs {
    pub fn new(
        bridge: &AppBridge,
        thread: ThreadKey,
        cwd: String,
        previous: Option<String>,
    ) -> Self {
        let sessions = Arc::new(Mutex::new(Sessions::default()));
        let stream = bridge.watch_terminals(&thread, sessions.clone());
        if stream.is_none() {
            sessions.lock().unwrap().unavailable = true;
        }
        Self {
            sessions,
            _stream: stream,
            ids: Vec::new(),
            active: previous.unwrap_or_default(),
            attached: HashMap::new(),
            thread,
            cwd,
        }
    }

    pub fn resize(&self, size: (u16, u16)) {
        for tab in self.attached.values() {
            tab.resize(size.0, size.1);
        }
    }

    pub fn current(&self) -> Option<&AttachedTerminal> {
        self.attached.get(&self.active)
    }

    // The first snapshot decides whether opening the drawer needs a new shell.
    // Later removals, including closes on another client, must never recreate it.
    pub fn sync(&mut self, bridge: &AppBridge, size: (u16, u16)) -> bool {
        let sessions = self.sessions.lock().unwrap();
        if !sessions.ready && !sessions.unavailable {
            return true;
        }
        if self.current().is_some()
            && sessions.ids.len() == self.ids.len()
            && self.ids.iter().all(|id| sessions.ids.contains(id))
        {
            return true;
        }
        let first = self.ids.is_empty();
        self.ids = sessions.ids.iter().cloned().collect();
        self.ids
            .sort_by_cached_key(|id| (number(id).unwrap_or(usize::MAX), id.clone()));
        drop(sessions);
        self.attached.retain(|id, _| self.ids.contains(id));
        if !self.ids.contains(&self.active) {
            if let Some(id) = self.ids.first() {
                self.active = id.clone();
            } else if first {
                self.add();
            } else {
                return false;
            }
        }
        let id = self.active.clone();
        self.attached.entry(id.clone()).or_insert_with(|| {
            bridge.attach_terminal(
                &self.thread.0,
                self.thread.1.clone(),
                id,
                self.cwd.clone(),
                size,
            )
        });
        true
    }

    fn add(&mut self) {
        let mut sessions = self.sessions.lock().unwrap();
        let mut index = 1;
        while sessions.ids.iter().any(|id| number(id) == Some(index)) {
            index += 1;
        }
        let mut id = format!("term-{index}");
        if sessions.unavailable {
            id.push_str(&format!("-{}", uuid::Uuid::new_v4()));
        }
        sessions.ids.insert(id.clone());
        self.ids.push(id.clone());
        self.ids.sort_by_key(|s| number(s).unwrap_or(usize::MAX));
        self.active = id;
    }

    pub fn action(&mut self, action: TabAction, bridge: &AppBridge, size: (u16, u16)) {
        match action {
            TabAction::New => self.add(),
            TabAction::Switch(id) => self.active = id,
            TabAction::Close(id) => {
                if self.attached.get(&id).is_some_and(|t| {
                    matches!(
                        t.shared().lock().unwrap().link,
                        TerminalLink::Opening | TerminalLink::Reconnecting
                    )
                }) {
                    return;
                }
                bridge.close_terminal(&self.thread, id, self.sessions.clone());
                return;
            }
        }
        self.sync(bridge, size);
    }
}

#[derive(Clone)]
pub(crate) enum TabAction {
    New,
    Switch(String),
    Close(String),
}

impl P0App {
    pub(super) fn terminal_bar(
        &self,
        tabs: &Tabs,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> gpui_kit::Div {
        let mut list = div()
            .id("terminal-tabs")
            .flex()
            .flex_1()
            .min_w_0()
            .overflow_x_scroll()
            .gap_1();
        for (i, id) in tabs.ids.iter().enumerate() {
            let switch = TabAction::Switch(id.clone());
            let close = TabAction::Close(id.clone());
            let label = number(id).map_or_else(
                || id.clone(),
                |n| {
                    self.i18n()
                        .tr_format("Terminal {number}", &[("number", &n.to_string())])
                },
            );
            let bg = palette.row_hover;
            list = list.child(
                div()
                    .id(("terminal-tab", i))
                    .flex()
                    .flex_none()
                    .items_center()
                    .gap_2()
                    .px_2()
                    .rounded_sm()
                    .cursor_pointer()
                    .bg(if *id == tabs.active {
                        palette.row_selected
                    } else {
                        palette.code_bg
                    })
                    .hover(move |s| s.bg(bg))
                    .button_named(label.clone())
                    .child(label)
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.terminal_action(switch.clone(), window, cx)
                    }))
                    .child(
                        div()
                            .id(("terminal-close", i))
                            .button_named(self.i18n().tr("Close Terminal").to_owned())
                            .px_1()
                            .child("×")
                            .on_click(cx.listener(move |this, _, window, cx| {
                                cx.stop_propagation();
                                this.terminal_action(close.clone(), window, cx)
                            })),
                    ),
            );
        }
        div()
            .flex()
            .items_center()
            .text_xs()
            .h(px(24.))
            .child(list)
            .child(
                div()
                    .id("terminal-new")
                    .button_named(self.i18n().tr("New Terminal").to_owned())
                    .cursor_pointer()
                    .px_2()
                    .child("+")
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.terminal_action(TabAction::New, window, cx)
                    })),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reconnect_drops_closed_terminals_and_a_restart_keeps_them() {
        let set = |ids: &[&str]| {
            ids.iter()
                .map(|id| (*id).to_owned())
                .collect::<HashSet<_>>()
        };
        let mut sessions = Sessions::default();
        sessions.snapshot(Some("a"), set(&["term-1", "term-2"]));
        // Added here, not opened on the server yet.
        sessions.ids.insert("term-3".into());
        sessions.snapshot(Some("a"), set(&["term-1"]));
        assert_eq!(sessions.ids, set(&["term-1", "term-3"]));
        sessions.snapshot(Some("b"), set(&[]));
        assert_eq!(sessions.ids, set(&["term-1", "term-3"]));
        // An older server does not say which run it is.
        sessions.snapshot(None, set(&[]));
        sessions.snapshot(None, set(&[]));
        assert_eq!(sessions.ids, set(&["term-1", "term-3"]));
    }
}
