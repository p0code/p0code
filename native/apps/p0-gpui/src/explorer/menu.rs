//! What a right click on a file or folder offers, in the tree and in search results.

use std::path::Path;

use gpui_kit::component::menu::{PopupMenu, PopupMenuItem};
use gpui_kit::{ClipboardItem, Context, Window};

use crate::app::P0App;
use crate::completions::serialize_file_link;

pub(super) type Menu = Box<dyn Fn(PopupMenu, &mut Window, &mut Context<PopupMenu>) -> PopupMenu>;

/// The folder may be on another machine, so its own separator decides, not this one's.
fn absolute(cwd: &str, path: &str) -> String {
    let windows = cwd.contains('\\') && !cwd.starts_with('/');
    let (root, separator) = (
        cwd.trim_end_matches(['/', '\\']),
        if windows { "\\" } else { "/" },
    );
    let path = if windows {
        path.replace('/', "\\")
    } else {
        path.to_owned()
    };
    format!("{root}{separator}{path}")
}

impl P0App {
    /// Makes the menu of an entry from its path below the thread's folder.
    pub(super) fn file_menu(&self, cx: &mut Context<Self>) -> impl Fn(String) -> Menu + use<> {
        let view = cx.entity().downgrade();
        let explorer = &self.right_panel.files;
        let cwd = explorer.cwd.clone().unwrap_or_default();
        let reveals = cfg!(target_os = "macos") && explorer.env.is_local();
        let [copy_path, copy_mention, add, reveal] = [
            "Copy path",
            "Copy mention",
            "Add to chat",
            "Reveal in Finder",
        ]
        .map(|label| self.text(label));
        move |path| {
            let full = absolute(&cwd, &path);
            let mention = serialize_file_link(&path);
            let view = view.clone();
            let labels = [&copy_path, &copy_mention, &add, &reveal].map(Clone::clone);
            Box::new(move |menu, _, _| {
                let [copy_path, copy_mention, add, reveal] = labels.clone();
                let copy = |label, text: &str| {
                    let text = text.to_owned();
                    PopupMenuItem::new(label).on_click(move |_, _, cx| {
                        cx.write_to_clipboard(ClipboardItem::new_string(text.clone()))
                    })
                };
                let (view, added, shown) = (view.clone(), mention.clone(), full.clone());
                let menu = menu
                    .item(copy(copy_path, &full))
                    .item(copy(copy_mention, &mention))
                    .item(PopupMenuItem::new(add).on_click(move |_, window, cx| {
                        view.update(cx, |app, cx| app.add_to_composer(&added, window, cx))
                            .ok();
                    }));
                if !reveals {
                    return menu;
                }
                menu.item(
                    PopupMenuItem::new(reveal)
                        .on_click(move |_, _, cx| cx.reveal_path(Path::new(&shown))),
                )
            })
        }
    }

    /// Puts a mention after what the composer holds, set apart by a space.
    fn add_to_composer(&mut self, mention: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.composer_input().clone().update(cx, |input, cx| {
            let text = input.value();
            let gap = if text.is_empty() || text.ends_with(char::is_whitespace) {
                ""
            } else {
                " "
            };
            input.set_selected_range(text.len()..text.len(), cx);
            input.replace(format!("{gap}{mention} "), window, cx);
            input.focus(window, cx);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::absolute;

    #[test]
    fn copied_paths_use_the_separator_of_the_folders_machine() {
        assert_eq!(
            absolute("/home/a/repo", "src/main.rs"),
            "/home/a/repo/src/main.rs"
        );
        assert_eq!(absolute("/", "etc/hosts"), "/etc/hosts");
        assert_eq!(
            absolute("C:\\repo\\", "src/main.rs"),
            "C:\\repo\\src\\main.rs"
        );
    }
}
