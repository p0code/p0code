//! Diffs & pull requests settings (`/settings/diffs`): client-side diff layout, whitespace,
//! default file collapse, color scheme, proactive panels, and in-app PR links stored in
//! `LocalPrefs` (mirroring `ClientSettingsSchema`).

use gpui_kit::{AnyElement, Context, IntoElement as _, ParentElement as _};

use crate::app::P0App;
use crate::settings::{LocalPrefs, ui};
use crate::theme::AppPalette;

impl P0App {
    fn diff_switch(
        &self,
        palette: &AppPalette,
        id: &'static str,
        title: &str,
        description: &str,
        field: fn(&mut LocalPrefs) -> &mut bool,
        cx: &mut Context<Self>,
    ) -> ui::Row {
        let checked = *field(&mut self.prefs.clone());
        let control = self.switch_of(
            palette,
            id,
            title,
            checked,
            move |this, on, window, cx| this.update_prefs(|p| *field(p) = on, window, cx),
            cx,
        );
        self.row(palette, title, description).control(control)
    }

    pub(crate) fn render_diffs_settings(
        &mut self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let layout = self.select_of(
            palette,
            "diff-layout",
            176.0,
            &[
                ("stacked".to_owned(), "Stacked"),
                ("split".to_owned(), "Split"),
            ],
            self.prefs.diff_layout.clone(),
            |this, value, window, cx| this.update_prefs(|p| p.diff_layout = value, window, cx),
            cx,
        );
        let files = self.select_of(
            palette,
            "diff-files",
            176.0,
            &[(false, "Expanded"), (true, "Collapsed")],
            self.prefs.diff_files_collapsed,
            |this, value, window, cx| {
                this.update_prefs(|p| p.diff_files_collapsed = value, window, cx)
            },
            cx,
        );
        let colors = self.select_of(
            palette,
            "diff-colors",
            176.0,
            &[
                ("red-green".to_owned(), "Red & green"),
                ("blue-orange".to_owned(), "Blue & orange"),
            ],
            self.prefs.diff_color_scheme.clone(),
            |this, value, window, cx| {
                this.update_prefs(|p| p.diff_color_scheme = value, window, cx)
            },
            cx,
        );
        let whitespace = self.diff_switch(
            palette,
            "diff-ignore-ws",
            "Hide whitespace changes",
            "Set whether the diff panel ignores whitespace-only edits by default.",
            |p| &mut p.diff_ignore_whitespace,
            cx,
        );
        let proactive = self.diff_switch(
            palette,
            "diff-proactive",
            "Open pull requests and changes panels proactively",
            "Open linked pull requests first. Otherwise, open Changes for edits to at least 3 files or 50 lines.",
            |p| &mut p.proactive_panels_enabled,
            cx,
        );
        let links = self.diff_switch(
            palette,
            "diff-pr-links",
            "Open pull requests in p0code",
            "Clicking a pull request link opens it in p0code. Turn off to open pull request links like any other link, on your git host.",
            |p| &mut p.pull_request_links_open_in_app,
            cx,
        );
        ui::page()
            .child(
                self.section(palette, "Diffs")
                    .row(
                        self.row(
                            palette,
                            "Diff layout",
                            "Show diffs stacked or side by side. The toggle in the diff toolbar changes this too.",
                        )
                        .control(layout),
                    )
                    .row(whitespace)
                    .row(
                        self.row(
                            palette,
                            "Default diff file state",
                            "Start with files expanded or collapsed when opening diffs or a pull request's Code tab.",
                        )
                        .control(files),
                    )
                    .row(
                        self.row(
                            palette,
                            "Diff colors",
                            "Choose colors for additions and deletions, including change counts.",
                        )
                        .control(colors),
                    ),
            )
            .child(
                self.section(palette, "Pull requests")
                    .row(proactive)
                    .row(links),
            )
            .into_any_element()
    }
}
