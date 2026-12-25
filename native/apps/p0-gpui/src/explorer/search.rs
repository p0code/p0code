//! The search box over the tree: file names (`projects.searchEntries`) or lines
//! (`projects.searchContents`).

use super::*;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use p0_protocol::{RPC_PROJECTS_SEARCH_ENTRIES, SearchEntriesInput};
use serde::Deserialize;

use crate::diff_panel::toolbar::icon_button;

#[derive(Deserialize)]
struct ContentsResult {
    matches: Vec<Hit>,
    truncated: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Hit {
    path: String,
    line_number: u32,
    line_content: String,
}

struct ResultRow {
    path: String,
    line: Option<u32>,
    label: String,
}

pub(super) struct Search {
    input: Entity<InputState>,
    _sub: Subscription,
    contents: bool,
    task: Option<gpui_kit::Task<()>>,
    rows: Vec<ResultRow>,
    status: Option<String>,
}

impl P0App {
    pub(super) fn search_files(&mut self, cx: &mut Context<Self>) {
        let explorer = &mut self.right_panel.files;
        let Some(search) = &mut explorer.search else {
            return;
        };
        // Dropping the task cancels both the debounce and delivery of an older response.
        search.task = None;
        search.status = None;
        cx.notify();
        let Some(cwd) = explorer.cwd.clone() else {
            return;
        };
        let contents = search.contents;
        let query = search.input.read(cx).value();
        if query.trim().is_empty() {
            search.rows.clear();
            return;
        }
        let bridge = self.bridge.clone();
        let env = explorer.env.clone();
        search.status = Some("Searching...".into());
        search.task = Some(cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(std::time::Duration::from_millis(200))
                .await;
            let result = if contents {
                bridge
                    .query_in::<_, ContentsResult>(
                        &env,
                        "projects.searchContents",
                        serde_json::json!({
                            "cwd": cwd, "query": query.as_ref(), "limit": 100,
                            "caseSensitive": false, "wholeWord": false, "useRegex": false
                        }),
                    )
                    .await
                    .map(|r| {
                        (
                            r.matches
                                .into_iter()
                                .map(|hit| ResultRow {
                                    label: format!(
                                        "{}:{}  {}",
                                        hit.path,
                                        hit.line_number,
                                        hit.line_content.trim()
                                    ),
                                    path: hit.path,
                                    line: Some(hit.line_number),
                                })
                                .collect::<Vec<_>>(),
                            r.truncated,
                        )
                    })
            } else {
                bridge
                    .query_in::<_, EntriesResult>(
                        &env,
                        RPC_PROJECTS_SEARCH_ENTRIES,
                        SearchEntriesInput {
                            cwd,
                            query: query.trim().to_owned(),
                            limit: 100,
                            kind: Some(ProjectEntryKind::File),
                        },
                    )
                    .await
                    .map(|r| {
                        (
                            r.entries
                                .into_iter()
                                .map(|entry| ResultRow {
                                    label: entry.path.clone(),
                                    path: entry.path,
                                    line: None,
                                })
                                .collect(),
                            r.truncated,
                        )
                    })
            };
            let _ = this.update(cx, |app, cx| {
                let Some(search) = &mut app.right_panel.files.search else {
                    return;
                };
                search.status = match result {
                    Ok((rows, truncated)) => {
                        search.rows = rows;
                        if search.rows.is_empty() {
                            Some("No results found.".into())
                        } else {
                            truncated.then(|| "Truncated".into())
                        }
                    }
                    Err(err) => {
                        search.rows.clear();
                        Some(err)
                    }
                };
                cx.notify();
            });
        }));
    }

    pub(super) fn search_bar(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let search = self.right_panel.files.search.get_or_insert_with(|| {
            let placeholder = self.i18n.tr("Search files").to_owned();
            let input = cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder(placeholder)
                    .validate(|s, _| s.encode_utf16().count() <= 256)
            });
            let sub = cx.subscribe(&input, |app, _, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    app.search_files(cx);
                }
            });
            Search {
                input,
                _sub: sub,
                contents: false,
                task: None,
                rows: vec![],
                status: None,
            }
        });
        let mut bar = div()
            .flex()
            .items_center()
            .gap(px(6.))
            .p(px(6.))
            .flex_none()
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(Input::new(&search.input).cleanable(true)),
            );
        for (contents, label) in [(false, "File name"), (true, "File contents")] {
            bar = bar.child(
                div()
                    .id(label)
                    .cursor_pointer()
                    .text_xs()
                    .px(px(5.))
                    .py(px(4.))
                    .rounded(px(4.))
                    .bg(if search.contents == contents {
                        palette.row_hover
                    } else {
                        palette.background
                    })
                    .text_color(if search.contents == contents {
                        palette.foreground
                    } else {
                        palette.muted_foreground
                    })
                    .child(self.i18n.tr(label).to_owned())
                    .on_click(cx.listener(move |app, _, _, cx| {
                        if let Some(s) = &mut app.right_panel.files.search {
                            s.contents = contents;
                            s.rows.clear();
                            app.search_files(cx);
                        }
                    })),
            );
        }
        bar.child(
            icon_button(
                palette,
                "files-refresh",
                "refresh-cw",
                &self.text("Refresh files"),
                false,
            )
            .on_click(cx.listener(|app, _, window, cx| app.refresh_explorer(window, cx))),
        )
    }

    pub(super) fn search_results(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Option<impl IntoElement> {
        let search = self.right_panel.files.search.as_ref()?;
        if search.input.read(cx).value().trim().is_empty() {
            return None;
        }
        let hover = palette.row_hover;
        let menu = self.file_menu(cx);
        let mut list = div()
            .id("file-results")
            .size_full()
            .overflow_y_scroll()
            .text_sm();
        for (ix, row) in search.rows.iter().enumerate() {
            let path = row.path.clone();
            let line = row.line;
            list = list.child(
                div()
                    .id(ix)
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover))
                    .on_click(cx.listener(move |app, _, window, cx| {
                        app.open_explorer_at(path.clone(), line, window, cx);
                    }))
                    .child(
                        div()
                            .truncate()
                            .px(px(6.))
                            .py(px(3.))
                            .child(row.label.clone())
                            .context_menu(menu(row.path.clone())),
                    ),
            );
        }
        if let Some(status) = &search.status {
            list = list.child(
                div()
                    .p(px(6.))
                    .text_color(palette.muted_foreground)
                    .child(self.i18n.tr(status).to_owned()),
            );
        }
        Some(list)
    }
}
