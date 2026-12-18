//! About settings (`/settings/about`): native client & server versions, environment/backend
//! details, legal fork notice, privacy policy, and open-source licenses links.

use gpui_kit::{
    AnyElement, ClipboardItem, Context, IntoElement as _, ParentElement as _, SharedString,
    Styled as _, div, px,
};

use crate::app::P0App;
use crate::settings::{ui, web_url};
use crate::theme::AppPalette;

const PRIVACY_POLICY_URL: &str = "https://t3.codes/privacy-policy";
const CLIENT_VERSION: &str = env!("CARGO_PKG_VERSION");

impl P0App {
    /// A row with a button that opens a page in the browser.
    fn link_row(
        &self,
        palette: &AppPalette,
        id: &'static str,
        title: &str,
        description: &str,
        action: &str,
        url: String,
    ) -> ui::Row {
        self.row(palette, title, description).control(
            ui::button(palette, id, self.text(action))
                .on_click(move |_, _, cx| crate::external::open(&url, cx)),
        )
    }

    pub(crate) fn render_about(
        &mut self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let version = format!("p0-gpui {CLIENT_VERSION}");
        let copied = version.clone();
        let version_control = div()
            .flex()
            .items_center()
            .gap(px(8.0))
            .child(
                ui::text_xs(div())
                    .font_family(crate::theme::mono_family())
                    .text_color(palette.muted_foreground)
                    .child(SharedString::from(version)),
            )
            .child(
                ui::icon_button(
                    palette,
                    "about-copy-version",
                    "copy",
                    self.text("Copy version"),
                )
                .on_click(move |_, _, cx| {
                    cx.write_to_clipboard(ClipboardItem::new_string(copied.clone()))
                }),
            );
        let server = self
            .bridge
            .server_config()
            .map(|c| {
                format!(
                    "{} ({}) · {}/{} · {}",
                    c.environment.server_version,
                    c.environment.label,
                    c.environment.platform.os,
                    c.environment.platform.arch,
                    self.bridge.server()
                )
            })
            .unwrap_or_else(|| self.i18n.tr("Not connected").to_owned());
        let url = |path: &str| web_url(self.bridge.server(), path);

        let mut app = self
            .section(palette, "App")
            .row(
                self.row(palette, "Version", "Current version of the application.")
                    .control(version_control),
            )
            .row(ui::row(palette, self.text("Server")).description(server));
        if let Some(url) = url("/welcome") {
            app = app.row(self.link_row(
                palette,
                "about-open-welcome",
                "Welcome page",
                "See your agents, import projects, and set up your phone.",
                "Open",
                url,
            ));
        }
        if let Some(url) = url("/settings/about") {
            app = app.row(self.link_row(
                palette,
                "about-open-web",
                "Updates & desktop backend",
                "Native client self-updates are not built in yet. Manage server updates or inspect backend details in the web app.",
                "Open in browser",
                url,
            ));
        }
        let legal = self
            .section(palette, "Legal")
            .row(self.row(
                palette,
                "Unofficial fork",
                "p0code is an independent, unofficial fork of T3 Code. It is not affiliated with, endorsed by, or sponsored by T3 Tools, Inc. 'T3 Code' is a trademark of T3 Tools, Inc.",
            ))
            .row(self.link_row(
                palette,
                "about-privacy",
                "Privacy policy",
                "How we handle your data.",
                "View policy",
                PRIVACY_POLICY_URL.to_owned(),
            ))
            .row(
                self.row(
                    palette,
                    "Open source licenses",
                    "Notices for dependencies, assets, and optional tools used by p0code.",
                )
                .control(
                    ui::button(palette, "about-licenses", self.text("View licenses")).on_click(
                        cx.listener(|this, _, _, cx| {
                            this.select_settings_section(crate::settings::LICENSES_PATH, cx)
                        }),
                    ),
                ),
            );
        let storage = self.render_agent_storage(palette, cx);
        ui::page()
            .child(app)
            .child(storage)
            .child(legal)
            .into_any_element()
    }
}
