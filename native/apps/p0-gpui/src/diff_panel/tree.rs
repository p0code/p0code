//! The file tree beside a diff: folders in patch order, with chains of single folders joined.

use std::collections::HashSet;
use std::rc::Rc;

use gpui_kit::component::diff::{DiffFile, DiffFileStatus};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, FontWeight, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, StatefulInteractiveElement as _, Styled as _, div, px, svg, uniform_list,
};

use super::toolbar::icon_button;
use crate::a11y::Named as _;
use crate::app::P0App;
use crate::theme::AppPalette;

const TREE_WIDTH: f32 = 220.0;
const ROW_HEIGHT: f32 = 24.0;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct TreeRow {
    pub label: SharedString,
    pub depth: usize,
    pub entry: TreeEntry,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum TreeEntry {
    Folder {
        path: SharedString,
        open: bool,
    },
    /// An index into the files the rows were built from.
    File(usize),
}

#[derive(Default)]
struct Folder {
    name: String,
    path: String,
    children: Vec<Child>,
}

enum Child {
    Folder(Folder),
    File(String, usize),
}

impl Folder {
    /// The child folder `name`, looked for from the end: a patch lists a folder's files together.
    fn child(&mut self, name: &str) -> &mut Folder {
        let found = self
            .children
            .iter()
            .rposition(|c| matches!(c, Child::Folder(f) if f.name == name));
        let ix = found.unwrap_or_else(|| {
            let path = if self.path.is_empty() {
                name.to_owned()
            } else {
                format!("{}/{name}", self.path)
            };
            self.children.push(Child::Folder(Folder {
                name: name.to_owned(),
                path,
                children: Vec::new(),
            }));
            self.children.len() - 1
        });
        match &mut self.children[ix] {
            Child::Folder(folder) => folder,
            Child::File(..) => unreachable!("only folders are looked up"),
        }
    }

    fn rows(&self, depth: usize, closed: &HashSet<SharedString>, out: &mut Vec<TreeRow>) {
        for child in &self.children {
            match child {
                Child::File(name, ix) => out.push(TreeRow {
                    label: name.clone().into(),
                    depth,
                    entry: TreeEntry::File(*ix),
                }),
                Child::Folder(folder) => {
                    let mut folder = folder;
                    let mut label = folder.name.clone();
                    while let [Child::Folder(only)] = folder.children.as_slice() {
                        label = format!("{label}/{}", only.name);
                        folder = only;
                    }
                    let path = SharedString::from(folder.path.clone());
                    let open = !closed.contains(&path);
                    out.push(TreeRow {
                        label: label.into(),
                        depth,
                        entry: TreeEntry::Folder { path, open },
                    });
                    if open {
                        folder.rows(depth + 1, closed, out);
                    }
                }
            }
        }
    }
}

pub(super) fn tree_rows<'a>(
    paths: impl IntoIterator<Item = &'a str>,
    closed: &HashSet<SharedString>,
) -> Vec<TreeRow> {
    let mut root = Folder::default();
    for (ix, path) in paths.into_iter().enumerate() {
        let (folders, name) = path.rsplit_once('/').unwrap_or(("", path));
        let mut folder = &mut root;
        for part in folders.split('/').filter(|part| !part.is_empty()) {
            folder = folder.child(part);
        }
        folder.children.push(Child::File(name.to_owned(), ix));
    }
    let mut rows = Vec::new();
    root.rows(0, closed, &mut rows);
    rows
}

impl P0App {
    fn rebuild_diff_tree(&mut self, cx: &mut Context<Self>) {
        self.right_panel.diff.rebuild_tree();
        cx.notify();
    }

    fn toggle_diff_folder(&mut self, path: SharedString, cx: &mut Context<Self>) {
        let closed = &mut self.right_panel.diff.closed_folders;
        if !closed.remove(&path) {
            closed.insert(path);
        }
        self.rebuild_diff_tree(cx);
    }

    fn toggle_all_diff_folders(&mut self, cx: &mut Context<Self>) {
        let panel = &mut self.right_panel.diff;
        if panel.closed_folders.is_empty() {
            panel.closed_folders = panel
                .tree
                .iter()
                .filter_map(|row| match &row.entry {
                    TreeEntry::Folder { path, .. } => Some(path.clone()),
                    TreeEntry::File(_) => None,
                })
                .collect();
        } else {
            panel.closed_folders.clear();
        }
        self.rebuild_diff_tree(cx);
    }

    pub(super) fn render_diff_tree(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let panel = &self.right_panel.diff;
        let rows = panel.tree.clone();
        let has_folders = rows
            .iter()
            .any(|row| matches!(row.entry, TreeEntry::Folder { .. }));
        let all_open = panel.closed_folders.is_empty();
        let header = div()
            .flex_none()
            .h(px(32.0))
            .flex()
            .items_center()
            .gap(px(4.0))
            .px(px(8.0))
            .text_xs()
            .child(
                div()
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(palette.foreground)
                    .child(SharedString::from(self.i18n.tr("Files").to_owned())),
            )
            .child(
                div()
                    .ml_auto()
                    .text_color(palette.muted_foreground)
                    .child(SharedString::from(panel.files.len().to_string())),
            )
            .when(has_folders, |d| {
                let (icon, label) = if all_open {
                    ("chevrons-down-up", "Collapse all folders")
                } else {
                    ("chevrons-up-down", "Expand all folders")
                };
                d.child(
                    icon_button(
                        palette,
                        "diff-tree-folders",
                        icon,
                        self.i18n.tr(label),
                        false,
                    )
                    .on_click(cx.listener(|this, _, _, cx| this.toggle_all_diff_folders(cx))),
                )
            });
        let list = {
            let rows = Rc::clone(&rows);
            let palette = *palette;
            uniform_list(
                "diff-tree-rows",
                rows.len(),
                cx.processor(move |this, range: std::ops::Range<usize>, _, cx| {
                    range
                        .filter_map(|ix| {
                            Some(this.render_tree_row(ix, rows.get(ix)?, &palette, cx))
                        })
                        .collect::<Vec<_>>()
                }),
            )
            .flex_1()
            .min_h_0()
        };
        div()
            .flex_none()
            .w(px(TREE_WIDTH))
            .h_full()
            .flex()
            .flex_col()
            .border_l_1()
            .border_color(palette.border)
            .child(header)
            .child(list)
            .into_any_element()
    }

    fn render_tree_row(
        &self,
        ix: usize,
        row: &TreeRow,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let panel = &self.right_panel.diff;
        let base = div()
            .id(("diff-tree-row", ix))
            .button_named(row.label.clone())
            .h(px(ROW_HEIGHT))
            .w_full()
            .flex()
            .items_center()
            .gap(px(4.0))
            .pl(px(8.0 + 12.0 * row.depth as f32))
            .pr(px(8.0))
            .text_xs()
            .cursor_pointer()
            .hover(|s| s.bg(palette.row_hover));
        let label = |color| {
            div()
                .flex_1()
                .min_w_0()
                .truncate()
                .text_color(color)
                .child(row.label.clone())
        };
        match &row.entry {
            TreeEntry::Folder { path, open } => {
                let path = path.clone();
                let icon = if *open {
                    "icons/chevron-down.svg"
                } else {
                    "icons/chevron-right.svg"
                };
                base.child(
                    svg()
                        .path(icon)
                        .flex_none()
                        .size(px(12.0))
                        .text_color(palette.muted_foreground),
                )
                .child(label(palette.muted_foreground))
                .on_click(
                    cx.listener(move |this, _, _, cx| this.toggle_diff_folder(path.clone(), cx)),
                )
                .into_any_element()
            }
            TreeEntry::File(file) => {
                let Some(file) = panel.files.get(*file) else {
                    return base.into_any_element();
                };
                let path = file.path().clone();
                base.pl(px(8.0 + 12.0 * row.depth as f32 + 16.0))
                    .when(panel.revealed.as_ref() == Some(&path), |d| {
                        d.bg(palette.row_selected)
                    })
                    .child(label(status_color(file, palette)))
                    .child(super::toolbar::line_counts(
                        file.additions() as u64,
                        file.deletions() as u64,
                        palette,
                    ))
                    .on_click(
                        cx.listener(move |this, _, _, cx| this.reveal_diff_file(path.clone(), cx)),
                    )
                    .into_any_element()
            }
        }
    }
}

fn status_color(file: &DiffFile, palette: &AppPalette) -> gpui_kit::Hsla {
    match file.status() {
        DiffFileStatus::Added => palette.success,
        DiffFileStatus::Deleted => palette.error,
        _ => palette.foreground,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shown(paths: &[&str], closed: &[&str]) -> Vec<String> {
        let closed = closed
            .iter()
            .map(|path| SharedString::from(path.to_string()))
            .collect();
        tree_rows(paths.iter().copied(), &closed)
            .iter()
            .map(|row| format!("{}{}", "  ".repeat(row.depth), row.label))
            .collect()
    }

    #[test]
    fn single_folders_join_and_closed_ones_hide_their_files() {
        let paths = [
            "README.md",
            "apps/web/src/a.ts",
            "apps/web/src/lib/b.ts",
            "z",
        ];
        assert_eq!(
            shown(&paths, &[]),
            [
                "README.md",
                "apps/web/src",
                "  a.ts",
                "  lib",
                "    b.ts",
                "z"
            ]
        );
        assert_eq!(
            shown(&paths, &["apps/web/src"]),
            ["README.md", "apps/web/src", "z"]
        );
        // A file replaced by a folder of the same name keeps its own row.
        assert_eq!(shown(&["a", "a/b"], &[]), ["a", "a", "  b"]);
    }
}
