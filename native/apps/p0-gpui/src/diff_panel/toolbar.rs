//! The row above a diff: what is compared, its totals and the view options.

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::diff::DiffMode;
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenu, PopupMenuItem};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, Div, Entity, InteractiveElement as _, IntoElement as _,
    ParentElement as _, SharedString, Stateful, StatefulInteractiveElement as _, Styled as _, div,
    px, svg,
};
use p0_protocol::{
    BranchCommitsInput, BranchCommitsResult, RPC_REVIEW_GET_BRANCH_COMMITS, RPC_VCS_LIST_REFS,
    VcsListRefsInput, VcsListRefsResult,
};

use super::{DiffSource, Request};
use crate::a11y::Named as _;
use crate::app::P0App;
use crate::motion::Hint as _;
use crate::theme::AppPalette;

const MENU_MAX_HEIGHT: f32 = 320.0;
/// The web asks for as many refs at a time.
const REF_LIMIT: u32 = 100;

/// A small toolbar button; `pressed` marks a toggle that is on.
pub(crate) fn icon_button(
    palette: &AppPalette,
    id: &'static str,
    icon: &str,
    label: &str,
    pressed: bool,
) -> Stateful<Div> {
    let label = SharedString::from(label.to_owned());
    div()
        .id(id)
        .button_named(label.clone())
        .hint(label)
        .flex_none()
        .size(px(24.0))
        .flex()
        .items_center()
        .justify_center()
        .rounded(px(6.0))
        .cursor_pointer()
        .when(pressed, |d| d.bg(palette.row_selected))
        .hover(|s| s.bg(palette.row_hover))
        .child(
            svg()
                .path(SharedString::from(format!("icons/{icon}.svg")))
                .size(px(14.0))
                .text_color(if pressed {
                    palette.foreground
                } else {
                    palette.muted_foreground
                }),
        )
}

pub(super) fn line_counts(additions: u64, deletions: u64, palette: &AppPalette) -> Div {
    div()
        .flex_none()
        .flex()
        .gap(px(4.0))
        .text_xs()
        .child(
            div()
                .text_color(palette.success)
                .child(SharedString::from(format!("+{additions}"))),
        )
        .child(
            div()
                .text_color(palette.error)
                .child(SharedString::from(format!("−{deletions}"))),
        )
}

fn menu_button(id: &'static str, label: SharedString, palette: &AppPalette) -> Button {
    Button::new(id).ghost().h(px(26.0)).child(
        div()
            .flex()
            .items_center()
            .gap(px(4.0))
            .min_w_0()
            .text_xs()
            .child(div().max_w(px(150.0)).truncate().child(label))
            .child(
                svg()
                    .path("icons/chevron-down.svg")
                    .flex_none()
                    .size(px(12.0))
                    .text_color(palette.muted_foreground),
            ),
    )
}

fn source_item(
    view: &Entity<P0App>,
    label: impl Into<SharedString>,
    checked: bool,
    source: DiffSource,
) -> PopupMenuItem {
    let view = view.clone();
    PopupMenuItem::new(label)
        .checked(checked)
        .on_click(move |_, _, cx| {
            view.update(cx, |app, cx| app.pick_diff_source(source.clone(), cx));
        })
}

fn note(menu: PopupMenu, text: impl Into<SharedString>) -> PopupMenu {
    menu.item(PopupMenuItem::new(text).disabled(true))
}

impl P0App {
    fn source_label(&self) -> SharedString {
        let panel = &self.right_panel.diff;
        match panel.request() {
            Some(Request::Turn(turn)) if panel.latest_turn() == Some(turn) => {
                self.text("Latest turn")
            }
            Some(Request::Turn(turn)) => self
                .i18n
                .tr_format("Turn {count}", &[("count", &turn.to_string())])
                .into(),
            Some(Request::AllTurns) => self.text("All turns"),
            Some(Request::Branch { .. }) => self.text("Changes"),
            Some(Request::Commit { sha }) => match &panel.commit_subject {
                Some(subject) => subject.clone().into(),
                None => short_sha(&sha).to_owned().into(),
            },
            Some(Request::WorkingTree) | None => self.text("Uncommitted"),
        }
    }

    fn render_source_menu(&self, palette: &AppPalette, cx: &mut Context<Self>) -> AnyElement {
        let panel = &self.right_panel.diff;
        let label = self.source_label();
        let named = self
            .i18n
            .tr_format("Diff scope: {scope}", &[("scope", &label)]);
        let view = cx.entity();
        let bridge = self.bridge.clone();
        let env = panel.env.clone();
        let cwd = panel.cwd.clone();
        let base_ref = panel.base_pick();
        let request = panel.request();
        let turns = panel.turns.clone();
        let i18n = self.i18n.clone();
        let menu = menu_button("diff-source", label, palette)
            .accessibility_label(named.clone())
            .tooltip(named)
            .dropdown_menu(move |mut menu, window, cx| {
                let text = |english: &str| SharedString::from(i18n.tr(english).to_owned());
                let latest = turns.first().map(|t| t.turn);
                menu = menu.min_w(px(180.0));
                if cwd.is_some() {
                    menu = menu
                        .item(source_item(
                            &view,
                            text("Changes"),
                            matches!(request, Some(Request::Branch { .. })),
                            DiffSource::Branch,
                        ))
                        .item(source_item(
                            &view,
                            text("Uncommitted"),
                            request == Some(Request::WorkingTree),
                            DiffSource::WorkingTree,
                        ));
                }
                if let Some(latest) = latest {
                    menu = menu
                        .item(source_item(
                            &view,
                            text("Latest turn"),
                            request == Some(Request::Turn(latest)),
                            DiffSource::Latest,
                        ))
                        .item(source_item(
                            &view,
                            text("All turns"),
                            request == Some(Request::AllTurns),
                            DiffSource::AllTurns,
                        ));
                    let (view, turns, request, i18n) =
                        (view.clone(), turns.clone(), request.clone(), i18n.clone());
                    menu = menu.submenu(text("Turn"), window, cx, move |menu, _, _| {
                        let menu = menu.scrollable(true).max_h(px(MENU_MAX_HEIGHT));
                        turns.iter().fold(menu, |menu, t| {
                            let turn =
                                i18n.tr_format("Turn {count}", &[("count", &t.turn.to_string())]);
                            menu.item(source_item(
                                &view,
                                format!("{turn}  +{} −{}", t.additions, t.deletions),
                                request == Some(Request::Turn(t.turn)),
                                DiffSource::Turn(t.turn),
                            ))
                        })
                    });
                }
                if let Some(cwd) = cwd.clone() {
                    let (view, bridge, env) = (view.clone(), bridge.clone(), env.clone());
                    let (request, i18n) = (request.clone(), i18n.clone());
                    let base_ref = base_ref.clone();
                    menu = menu.submenu(text("Commits"), window, cx, move |menu, window, cx| {
                        let commits = bridge.query_in::<_, BranchCommitsResult>(
                            &env,
                            RPC_REVIEW_GET_BRANCH_COMMITS,
                            BranchCommitsInput {
                                cwd: cwd.clone(),
                                base_ref: base_ref.clone(),
                            },
                        );
                        let (view, request) = (view.clone(), request.clone());
                        let loading = SharedString::from(i18n.tr("Loading commits...").to_owned());
                        let i18n = i18n.clone();
                        cx.spawn_in(window, async move |menu, cx| {
                            let commits = commits.await;
                            menu.update_in(cx, |menu, window, cx| {
                                menu.rebuild(window, cx, |menu, _, _| {
                                    commit_items(menu, commits, &view, request.as_ref(), &i18n)
                                });
                            })
                            .ok();
                        })
                        .detach();
                        note(
                            menu.scrollable(true)
                                .max_h(px(MENU_MAX_HEIGHT))
                                .max_w(px(384.0)),
                            loading,
                        )
                    });
                }
                menu
            });
        menu.into_any_element()
    }

    /// The branch the whole branch is compared against.
    fn render_base_menu(&self, palette: &AppPalette, cx: &mut Context<Self>) -> Option<AnyElement> {
        let panel = &self.right_panel.diff;
        let Some(Request::Branch { base: picked }) = panel.request() else {
            return None;
        };
        let cwd = panel.cwd.clone()?;
        let env = panel.env.clone();
        let label = panel
            .base_ref
            .clone()
            .or_else(|| picked.clone())
            .map_or_else(|| self.text("Automatic"), SharedString::from);
        let named = self.i18n.tr_format(
            "Change comparison target. Currently {base}",
            &[("base", &label)],
        );
        let view = cx.entity();
        let bridge = self.bridge.clone();
        let i18n = self.i18n.clone();
        let menu = menu_button("diff-base", label, palette)
            .accessibility_label(named.clone())
            .tooltip(named)
            .dropdown_menu(move |menu, window, cx| {
                let refs = bridge.query_in::<_, VcsListRefsResult>(
                    &env,
                    RPC_VCS_LIST_REFS,
                    VcsListRefsInput {
                        cwd: cwd.clone(),
                        limit: REF_LIMIT,
                    },
                );
                let (view, picked, i18n) = (view.clone(), picked.clone(), i18n.clone());
                let loading = SharedString::from(i18n.tr("Loading...").to_owned());
                cx.spawn_in(window, async move |menu, cx| {
                    let refs = refs.await;
                    menu.update_in(cx, |menu, window, cx| {
                        menu.rebuild(window, cx, |menu, _, _| {
                            base_items(menu, refs, &view, picked.as_deref(), &i18n)
                        });
                    })
                    .ok();
                })
                .detach();
                note(
                    menu.scrollable(true)
                        .min_w(px(200.0))
                        .max_h(px(MENU_MAX_HEIGHT)),
                    loading,
                )
            });
        Some(
            div()
                .min_w_0()
                .flex()
                .items_center()
                .gap(px(2.0))
                .text_xs()
                .text_color(palette.muted_foreground)
                .child(self.text("vs"))
                .child(menu)
                .into_any_element(),
        )
    }

    pub(super) fn render_diff_toolbar(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let panel = &self.right_panel.diff;
        let has_files = !panel.files.is_empty();
        let split = panel.state.read(cx).mode() == DiffMode::Split;
        let wrap = panel.wraps(&self.prefs);
        let ignore_whitespace = panel.ignores_whitespace(&self.prefs);
        let all_folded = panel.all_folded(cx);
        let tree_open = self.prefs.diff_file_tree_open;
        let sha = match panel.request() {
            Some(Request::Commit { sha }) if panel.commit_subject.is_some() => {
                Some(SharedString::from(short_sha(&sha).to_owned()))
            }
            _ => None,
        };
        let t = |english: &'static str| self.i18n.tr(english);

        let sources = div()
            .flex_1()
            .min_w_0()
            .overflow_hidden()
            .flex()
            .items_center()
            .gap(px(4.0))
            .child(self.render_source_menu(palette, cx))
            .children(sha.map(|sha| {
                div()
                    .flex_none()
                    .font_family("monospace")
                    .text_xs()
                    .text_color(palette.muted_foreground)
                    .child(sha)
            }))
            .children(self.render_base_menu(palette, cx));

        let (fold_icon, fold_label) = if all_folded {
            ("chevrons-up-down", "Expand all files")
        } else {
            ("chevrons-down-up", "Collapse all files")
        };
        let layout = |id, icon, label, value: &'static str, on: bool, cx: &mut Context<Self>| {
            icon_button(palette, id, icon, label, on).on_click(cx.listener(
                move |this, _, window, cx| {
                    this.update_prefs(|p| p.diff_layout = value.to_owned(), window, cx);
                    cx.notify();
                },
            ))
        };
        let actions = div()
            .flex_none()
            .flex()
            .items_center()
            .gap(px(2.0))
            .when(has_files, |d| {
                d.child(line_counts(panel.totals.0, panel.totals.1, palette).mr(px(4.0)))
            })
            .child(
                icon_button(
                    palette,
                    "diff-refresh",
                    "refresh-cw",
                    t(if panel.loading {
                        "Refreshing diff"
                    } else {
                        "Refresh diff"
                    }),
                    false,
                )
                .when(panel.loading, |d| d.opacity(0.5))
                .on_click(cx.listener(|this, _, _, cx| {
                    this.load_diff(true, cx);
                    cx.notify();
                })),
            )
            .when(has_files, |d| {
                d.child(
                    icon_button(palette, "diff-fold-all", fold_icon, t(fold_label), false)
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.fold_all_diff_files(!all_folded, cx)
                        })),
                )
            })
            .child(layout(
                "diff-stacked",
                "rows-3",
                t("Stacked diff view"),
                "stacked",
                !split,
                cx,
            ))
            .child(layout(
                "diff-split",
                "columns-2",
                t("Split diff view"),
                "split",
                split,
                cx,
            ))
            .child(
                icon_button(
                    palette,
                    "diff-wrap",
                    "text-wrap",
                    t(if wrap {
                        "Disable line wrapping"
                    } else {
                        "Enable line wrapping"
                    }),
                    wrap,
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.right_panel.diff.word_wrap = Some(!wrap);
                    cx.notify();
                })),
            )
            .child(
                icon_button(
                    palette,
                    "diff-whitespace",
                    "pilcrow",
                    t(if ignore_whitespace {
                        "Show whitespace changes"
                    } else {
                        "Hide whitespace changes"
                    }),
                    ignore_whitespace,
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.right_panel.diff.ignore_whitespace = Some(!ignore_whitespace);
                    cx.notify();
                })),
            )
            .when(has_files, |d| {
                d.child(
                    icon_button(
                        palette,
                        "diff-tree",
                        "folder-tree",
                        t(if tree_open {
                            "Hide file tree"
                        } else {
                            "Show file tree"
                        }),
                        tree_open,
                    )
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.update_prefs(|p| p.diff_file_tree_open = !tree_open, window, cx);
                        cx.notify();
                    })),
                )
            });

        div()
            .flex_none()
            .h(px(40.0))
            .flex()
            .items_center()
            .gap(px(6.0))
            .px(px(8.0))
            .border_b_1()
            .border_color(palette.border)
            .child(sources)
            .child(actions)
            .into_any_element()
    }
}

fn short_sha(sha: &str) -> &str {
    sha.get(..7).unwrap_or(sha)
}

fn commit_items(
    menu: PopupMenu,
    commits: Result<BranchCommitsResult, String>,
    view: &Entity<P0App>,
    request: Option<&Request>,
    i18n: &p0_i18n::Catalog,
) -> PopupMenu {
    let result = match commits {
        Ok(result) if !result.commits.is_empty() => result,
        Ok(_) => return note(menu, i18n.tr("No commits on this branch.").to_owned()),
        Err(err) => return note(menu, err),
    };
    let count = result.commits.len().to_string();
    let menu = result.commits.into_iter().fold(menu, |menu, commit| {
        let checked = matches!(request, Some(Request::Commit { sha }) if *sha == commit.sha);
        let label = format!("{}  {}", short_sha(&commit.sha), commit.subject);
        menu.item(source_item(
            view,
            label,
            checked,
            DiffSource::Commit(commit.sha),
        ))
    });
    if result.truncated {
        note(
            menu,
            i18n.tr_format("Showing latest {count} commits", &[("count", &count)]),
        )
    } else {
        menu
    }
}

fn base_items(
    menu: PopupMenu,
    refs: Result<VcsListRefsResult, String>,
    view: &Entity<P0App>,
    picked: Option<&str>,
    i18n: &p0_i18n::Catalog,
) -> PopupMenu {
    let item = |label: String, base: Option<String>| {
        let view = view.clone();
        PopupMenuItem::new(label)
            .checked(base.as_deref() == picked)
            .on_click(move |_, _, cx| {
                view.update(cx, |app, cx| app.pick_diff_base(base.clone(), cx));
            })
    };
    let menu = menu.item(item(i18n.tr("Automatic").to_owned(), None));
    match refs {
        Ok(listed) => listed
            .refs
            .into_iter()
            .filter(|r| !r.current)
            .fold(menu, |menu, r| {
                menu.item(item(r.name.clone(), Some(r.name)))
            }),
        Err(err) => note(menu, err),
    }
}
