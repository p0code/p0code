//! Plugins settings (`/settings/plugins`): subscribes to `plugins.subscribe` and toggles
//! plugins via `plugins.setEnabled`.

use gpui_kit::{
    AnyElement, Context, IntoElement as _, ParentElement as _, SharedString, Styled as _, Window,
    div, px,
};

use crate::app::P0App;
use crate::settings::{ui, web_url};
use crate::theme::AppPalette;

impl P0App {
    pub(crate) fn render_plugins(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        self.bridge.ensure_plugins_subscribed();
        let web = web_url(self.bridge.server(), "/settings/plugins");
        let Some(plugins) = self.bridge.plugins() else {
            return self.loading_note(palette);
        };

        let mut installed = self.section(palette, "Installed plugins");
        if plugins.is_empty() {
            installed = installed.row(ui::muted_row(
                palette,
                self.text("No plugins reported by this environment."),
            ));
        }
        for plugin in plugins {
            let color = match plugin.state.as_str() {
                "running" => palette.success,
                "starting" => palette.warning,
                "failed" => palette.error,
                _ => palette.muted_foreground,
            };
            let toggled = plugin.manifest.id.clone();
            let mut meta = vec![
                plugin.manifest.id.clone(),
                plugin.manifest.version.clone(),
                plugin.origin.clone(),
            ];
            if !plugin.manifest.capabilities.is_empty() {
                meta.push(plugin.manifest.capabilities.join(", "));
            }
            let mut row = ui::row(palette, plugin.manifest.name.clone())
                .title_extra(div().flex_none().size(px(8.0)).rounded_full().bg(color))
                .description(plugin.manifest.description.clone())
                .control(ui::switch(
                    palette,
                    SharedString::from(format!("plugin-en-{}", plugin.manifest.id)),
                    plugin.enabled,
                    SharedString::from(plugin.manifest.name.clone()),
                    cx.listener(move |this, on: &bool, _, cx| {
                        this.bridge.set_plugin_enabled(toggled.clone(), *on);
                        cx.notify();
                    }),
                ))
                .below(ui::note(palette, meta.join(" · ")));
            if let Some(message) = plugin.message.as_deref().filter(|m| !m.is_empty()) {
                let note = ui::note(palette, message.to_owned());
                row = row.below(if plugin.state == "failed" {
                    note.text_color(palette.error)
                } else {
                    note
                });
            }
            installed = installed.row(row);
        }

        let shop = web.map(|url| {
            let open_web = ui::button(palette, "plugins-open-web", self.text("Open in browser"))
                .on_click(move |_, _, cx| crate::external::open(&url, cx));
            self.section(palette, "Plugin shop").row(
                self.row(
                    palette,
                    "Plugins",
                    "The plugin shop and per-plugin panels open in the web app.",
                )
                .control(open_web),
            )
        });

        let installs = self.render_plugin_installs(palette, window, cx);
        ui::page()
            .child(installed)
            .child(installs)
            .children(shop)
            .into_any_element()
    }
}
