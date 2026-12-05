//! Dragging a sidebar card: the pin, unpin, settle, wake and reorder moves of the web's sortable
//! list, with the rules in [`super::drag`]. The card under the pointer names the move in a badge,
//! a line shows where the row lands, and the server is told on release.

use chrono::Utc;
use gpui_kit::{
    App, AppContext as _, Context, Div, DragMoveEvent, InteractiveElement as _, IntoElement,
    ParentElement as _, Render, SharedString, Stateful, StatefulInteractiveElement as _,
    Styled as _, Window, div, px, svg,
};
use p0_client::EnvKey;
use p0_protocol::{OrchestrationCommand, ThreadShell};
use p0_theme as tokens;
use uuid::Uuid;

use super::drag::{self, Drop, Item, KeysById, Marker, Over, Plan, Step, Target, Verb};
use super::shelves::{self, Section};
use super::{P0App, order_key};
use crate::theme::AppPalette;

/// The payload of a card being dragged.
#[derive(Clone)]
pub(super) struct DraggedThread {
    pub id: String,
}

/// What the drag in progress is over, for the badge and the drop line.
#[derive(Debug, Clone)]
pub(super) struct DragState {
    pub id: String,
    pub over: Option<Over>,
    /// The dragged row started below the row it is over, so it lands above it.
    pub lands_above: bool,
    pub verb: Option<Verb>,
}

/// The card that follows the pointer.
struct DragGhost {
    title: SharedString,
    palette: AppPalette,
}

impl Render for DragGhost {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .w(px(
                super::sidebar::SIDEBAR_WIDTH - 2.0 * tokens::SIDEBAR_CONTENT_INSET
            ))
            .h(px(32.0))
            .px(px(tokens::SIDEBAR_ROW_CONTENT_INSET))
            .flex()
            .items_center()
            .rounded(px(tokens::RADIUS_MD))
            .border_1()
            .border_color(self.palette.border)
            .bg(self.palette.sidebar_row_active)
            .opacity(0.92)
            .text_size(px(tokens::TEXT_SM.size))
            .text_color(self.palette.sidebar_foreground)
            .truncate()
            .child(self.title.clone())
    }
}

/// Everything a drop is planned from, read off the sidebar as it is drawn.
struct Layout {
    items: Vec<Item>,
    pinned: Vec<String>,
    active: Vec<String>,
    pinned_keys: KeysById,
    active_keys: KeysById,
}

impl P0App {
    /// Cards drag in the one list; project folders list their own and the web does not drag there.
    pub(super) fn thread_drag_enabled(&self) -> bool {
        !self.group_by_project
    }

    fn drag_layout(&self) -> Layout {
        let now = Utc::now();
        let main = self.active_threads();
        let mut items = vec![Item::Marker(Marker::PinnedHeader)];
        let mut pinned = Vec::new();
        let mut active = Vec::new();
        let (mut pinned_rows, mut active_rows) = (Vec::new(), Vec::new());
        for thread in &main {
            if shelves::section(thread, now) == Section::Pinned {
                pinned.push(thread.id.clone());
                pinned_rows.push(Item::Thread {
                    id: thread.id.clone(),
                    section: Section::Pinned,
                });
            } else {
                active.push(thread.id.clone());
                active_rows.push(Item::Thread {
                    id: thread.id.clone(),
                    section: Section::Active,
                });
            }
        }
        items.extend(pinned_rows);
        items.push(Item::Marker(Marker::PinnedDivider));
        items.push(Item::Marker(Marker::ActivePlaceholder));
        items.extend(active_rows);
        for (shelf, header) in [
            (Section::Working, Marker::WorkingHeader),
            (Section::Snoozed, Marker::SnoozedHeader),
            (Section::Hidden, Marker::HiddenHeader),
        ] {
            let rows = self.shown_shelf(shelf);
            if !rows.is_empty() {
                items.push(Item::Marker(header));
                items.extend(rows.iter().map(|t| Item::Thread {
                    id: t.id.clone(),
                    section: shelf,
                }));
            }
        }
        items.push(Item::Marker(Marker::SettledHeader));
        items.push(Item::Marker(Marker::SettledPlaceholder));
        items.extend(
            self.shown_shelf(Section::Settled)
                .iter()
                .map(|t| Item::Thread {
                    id: t.id.clone(),
                    section: Section::Settled,
                }),
        );
        let pinned_keys = self
            .shell
            .threads
            .iter()
            .map(|t| (t.id.clone(), t.pin_order_key.clone()))
            .collect();
        let mut active_keys: KeysById = self
            .shell
            .threads
            .iter()
            .map(|t| (t.id.clone(), t.active_order_key.clone()))
            .collect();
        for thread in &main {
            if shelves::section(thread, now) != Section::Pinned {
                active_keys.insert(thread.id.clone(), Some(order_key::active_sort_key(thread)));
            }
        }
        Layout {
            items,
            pinned,
            active,
            pinned_keys,
            active_keys,
        }
    }

    /// The plan for dropping `id` on `over`, with the section the row would land in.
    fn plan_thread_drop(&self, id: &str, over: &Over) -> Option<(Plan, Target)> {
        let thread = self.shell.threads.iter().find(|t| t.id == id)?;
        let from = self.drag_section_of(thread);
        let layout = self.drag_layout();
        let target = drag::resolve_target(&layout.items, id, over)?;
        let plan = drag::plan_drop(&Drop {
            active: id,
            from,
            pinned: thread.pinned_at.is_some(),
            settled: super::sidebar::is_settled(thread),
            target: &target,
            pinned_order: &layout.pinned,
            pinned_keys: &layout.pinned_keys,
            active_order: &layout.active,
            active_keys: &layout.active_keys,
            active_time_ordered: self.working_shelf_on(),
            supports_settlement: self.server_capability("threadSettlement"),
        });
        Some((plan, target))
    }

    /// Where a card sits for a drag: running cards in the Working section only drag as chat
    /// context on the web, so they have no section to move from.
    fn drag_section_of(&self, thread: &ThreadShell) -> Section {
        let section = shelves::section(thread, Utc::now());
        if section == Section::Active && self.working_shelf_on() && self.inbox.is_working(thread) {
            Section::Working
        } else {
            section
        }
    }

    /// The pointer moved over `over` while a card is dragged.
    pub(super) fn drag_over(&mut self, id: &str, over: Over, cx: &mut Context<Self>) {
        if self
            .thread_drag
            .as_ref()
            .is_some_and(|d| d.id == id && d.over.as_ref() == Some(&over))
        {
            return;
        }
        let Some(thread) = self.shell.threads.iter().find(|t| t.id == id) else {
            return;
        };
        let from = self.drag_section_of(thread);
        let planned = self.plan_thread_drop(id, &over);
        let (verb, lands_above) = match &planned {
            Some((plan, target)) if *plan != Plan::None => (
                drag::verb(from, Some(target.dest)),
                self.row_index_of(id) > self.row_index_of_over(&over),
            ),
            _ => (None, false),
        };
        let valid = matches!(&planned, Some((plan, _)) if *plan != Plan::None);
        self.thread_drag = Some(DragState {
            id: id.to_owned(),
            over: valid.then_some(over),
            lands_above,
            verb,
        });
        cx.notify();
    }

    fn row_index_of(&self, id: &str) -> Option<usize> {
        self.drag_layout()
            .items
            .iter()
            .position(|i| matches!(i, Item::Thread { id: other, .. } if other == id))
    }

    fn row_index_of_over(&self, over: &Over) -> Option<usize> {
        self.drag_layout()
            .items
            .iter()
            .position(|item| match (item, over) {
                (Item::Thread { id, .. }, Over::Thread(o)) => id == o,
                (Item::Marker(m), Over::Marker(o)) => m == o,
                _ => false,
            })
    }

    /// The card was released on `over`: tell the server.
    pub(super) fn drop_thread(&mut self, id: &str, over: &Over, cx: &mut Context<Self>) {
        self.thread_drag = None;
        cx.notify();
        let Some((plan, _)) = self.plan_thread_drop(id, over) else {
            return;
        };
        let commands: Vec<OrchestrationCommand> = drag::steps(&plan, id)
            .into_iter()
            .map(|(thread_id, step)| command(thread_id, step))
            .collect();
        if commands.is_empty() {
            return;
        }
        let label = match plan {
            Plan::Settle => "Settle",
            Plan::Pin { .. } => "Pin thread",
            Plan::ReorderPinned { .. } => "Reorder pinned threads",
            _ => "Move thread",
        };
        self.bridge.run_commands(label, &EnvKey::Local, commands);
    }

    /// Makes a card draggable and a drop target.
    pub(super) fn draggable(
        &self,
        row: Stateful<Div>,
        thread: &ThreadShell,
        palette: &AppPalette,
        title: String,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        if !self.thread_drag_enabled() {
            return row;
        }
        let id = thread.id.clone();
        let ghost_palette = *palette;
        let start = DraggedThread { id: id.clone() };
        let row = row.on_drag(start, move |_, _, _, cx: &mut App| {
            cx.new(|_| DragGhost {
                title: SharedString::from(title.clone()),
                palette: ghost_palette,
            })
        });
        self.drop_target(row, Over::Thread(id), cx)
    }

    /// Makes an element take a dragged card as a drop on `over`.
    pub(super) fn drop_target(
        &self,
        el: Stateful<Div>,
        over: Over,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        if !self.thread_drag_enabled() {
            return el;
        }
        let moved = over.clone();
        let dropped = over;
        el.on_drag_move(
            cx.listener(move |this, event: &DragMoveEvent<DraggedThread>, _, cx| {
                if event.bounds.contains(&event.event.position) {
                    let id = event.drag(cx).id.clone();
                    this.drag_over(&id, moved.clone(), cx);
                }
            }),
        )
        .on_drop(cx.listener(move |this, dragged: &DraggedThread, _, cx| {
            this.drop_thread(&dragged.id, &dropped, cx);
        }))
    }

    /// The line that shows where the dragged card lands, on the card it is over.
    pub(super) fn drop_line(&self, over: &Over, palette: &AppPalette) -> Option<Div> {
        let drag = self.thread_drag.as_ref()?;
        if drag.over.as_ref() != Some(over) {
            return None;
        }
        let line = div()
            .absolute()
            .left(px(4.0))
            .right(px(4.0))
            .h(px(2.0))
            .rounded(px(1.0))
            .bg(palette.primary);
        Some(if drag.lands_above {
            line.top(px(-1.0))
        } else {
            line.bottom(px(-1.0))
        })
    }

    /// The badge the dragged card wears over a section (the web's `dropVerbBadge`).
    pub(super) fn drop_badge(&self, id: &str, palette: &AppPalette) -> Option<Div> {
        let drag = self.thread_drag.as_ref().filter(|d| d.id == id)?;
        let (icon, label) = match drag.verb? {
            Verb::Pin => ("pin", "Pin"),
            Verb::Unpin => ("pin-off", "Unpin"),
            Verb::Settle => ("circle-check", "Settle"),
            Verb::Unsettle => ("undo-2", "Un-settle"),
            Verb::Wake => ("alarm-clock-off", "Wake"),
        };
        Some(
            div()
                .flex_none()
                .h(px(20.0))
                .px(px(6.0))
                .flex()
                .items_center()
                .gap(px(4.0))
                .rounded(px(tokens::RADIUS_SM))
                .border_1()
                .border_color(palette.primary.opacity(0.4))
                .bg(palette.primary.opacity(0.1))
                .text_size(px(tokens::TEXT_XS.size))
                .text_color(palette.primary)
                .child(
                    svg()
                        .path(SharedString::from(format!("icons/{icon}.svg")))
                        .size(px(12.0))
                        .text_color(palette.primary),
                )
                .child(SharedString::from(self.i18n.tr(label).to_owned())),
        )
    }

    /// Whether to show the top drop zone: Pinned has no rows to drop on, and a card is on the way.
    pub(super) fn pinned_drop_zone_shown(&self, cx: &App) -> bool {
        self.thread_drag_enabled()
            && cx.has_active_drag()
            && !self
                .active_threads()
                .iter()
                .any(|t| shelves::section(t, Utc::now()) == Section::Pinned)
    }
}

fn command(thread_id: String, step: Step) -> OrchestrationCommand {
    let command_id = Uuid::new_v4().to_string();
    match step {
        Step::Pin { order_key } => OrchestrationCommand::ThreadPin {
            command_id,
            thread_id,
            order_key,
        },
        Step::Unpin => OrchestrationCommand::ThreadUnpin {
            command_id,
            thread_id,
        },
        Step::Settle => OrchestrationCommand::ThreadSettle {
            command_id,
            thread_id,
        },
        Step::Unsettle => OrchestrationCommand::ThreadUnsettle {
            command_id,
            thread_id,
            reason: "user".to_owned(),
        },
        Step::Unsnooze => OrchestrationCommand::ThreadUnsnooze {
            command_id,
            thread_id,
            reason: "user".to_owned(),
        },
        Step::ReorderPinned { order_key } => OrchestrationCommand::ThreadPinReorder {
            command_id,
            thread_id,
            order_key,
        },
        Step::ReorderActive { order_key } => OrchestrationCommand::ThreadActiveReorder {
            command_id,
            thread_id,
            order_key,
        },
    }
}
