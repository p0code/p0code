//! Adding, updating, rolling back and removing plugins (`PluginInstaller` and
//! `PluginConsentDialog` in the web app), under the Plugins page's list.
//!
//! A plugin is added from a GitHub address (`owner/repo@tag`, a repository, release or asset
//! address) or from a folder or archive path on this computer, which the server (this app's own
//! `p0d`) reads. A new version is staged first and only runs once its capabilities are
//! confirmed. Not here: uploading files from another computer (the web's file picker and drop
//! zone), which a native window has no use for as the server reads this computer's disk.

use std::future::Future;

use gpui_kit::component::Disableable as _;
use gpui_kit::component::input::InputState;
use gpui_kit::{
    AnyElement, Context, Entity, FontWeight, IntoElement as _, ParentElement as _, SharedString,
    Styled as _, Window, div, px,
};
use p0_client::{ClientError, EnvKey, RpcClient};
use p0_protocol::{
    PluginInstallRecord, PluginInstallSource, PluginInstallationResult, PluginManifest,
    PluginsInstalledList, install_error_text, is_already_up_to_date, valid_github_input,
};

use crate::app::P0App;
use crate::settings::ui;
use crate::theme::AppPalette;

/// The staged version a person is asked to confirm.
struct Review {
    manifest: PluginManifest,
    /// Where this version came from, shown because an update can come from somewhere new.
    source: String,
}

#[derive(Default)]
pub struct PluginsUiState {
    installed: Option<PluginsInstalledList>,
    requested: bool,
    busy: bool,
    error: Option<String>,
    /// A result that is not a failure, such as an update that found nothing newer.
    notice: Option<String>,
    adding: bool,
    /// The plugin the form updates, or `None` when it adds one.
    update_id: Option<String>,
    source: Option<Entity<InputState>>,
    review: Option<Review>,
    /// The plugin being removed and whether its data goes too.
    removing: Option<(String, bool)>,
}

/// What a capability lets a plugin do: a short label and the sentence under it
/// (`pluginCapabilityLabel` and `pluginCapabilityCopy`).
fn capability_copy(capability: &str) -> Option<(&'static str, &'static str)> {
    Some(match capability {
        "usage:read" => (
            "Read usage totals",
            "Can read your token and cost totals for every agent, one row per day, provider and model. Never prompts, paths or titles.",
        ),
        "data:backup" => (
            "Back up and restore your data",
            "Can read a copy of all your chats, attachments and settings, and propose replacing them with a backup.",
        ),
        "orchestration:read-activity" => (
            "See agent activity",
            "Can read which agents are active, their thread and project titles, and when they need your attention.",
        ),
        "auth:issue-device-credentials" => (
            "Pair devices",
            "Can pair devices that stay signed in until you disable the plugin.",
        ),
        "process:spawn" => (
            "Run programs on the server",
            "Can run helper programs on the server with access to its files and credentials.",
        ),
        "network:outbound" => (
            "Connect to external services",
            "Can connect to external services and send data from the server.",
        ),
        "http:routes" => (
            "Expose web endpoints",
            "Can expose declared web endpoints without requiring a signed-in session while enabled.",
        ),
        "agent:instructions" => (
            "Add agent instructions",
            "Can add instructions to every agent turn while enabled.",
        ),
        "deploy:provider" => (
            "Deploy your projects",
            "Can deploy your projects to its service when you or an approved thread ask, using an account you link in Settings → Deploy.",
        ),
        "usage:limit-source" => (
            "Show usage limits",
            "Can show quota and balance readings beside your usage limits.",
        ),
        _ => return None,
    })
}

/// A path on this computer rather than a GitHub address.
fn is_local_path(input: &str) -> bool {
    let bytes = input.as_bytes();
    input.starts_with(['/', '~', '\\'])
        || (bytes.len() > 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
}

/// The server's own words for a refused call.
fn failure_message(err: &ClientError) -> String {
    match err {
        ClientError::Rpc { message, error } => error
            .as_ref()
            .and_then(|e| e["message"].as_str())
            .map(str::to_owned)
            .unwrap_or_else(|| message.clone()),
        other => other.to_string(),
    }
}

impl P0App {
    fn plugin_tr(&self, english: &str) -> String {
        self.i18n.tr(english).to_owned()
    }

    fn source_text(&self, record: &PluginInstallRecord, version: &str) -> String {
        match record.source_of(version) {
            Some(PluginInstallSource::Github { url }) => url.clone(),
            Some(PluginInstallSource::Catalog { .. }) => self.plugin_tr("Plugin shop"),
            Some(PluginInstallSource::Local { path }) if !path.is_empty() => path.clone(),
            _ => self.plugin_tr("Uploaded file"),
        }
    }

    pub(crate) fn refresh_installed_plugins(&mut self, cx: &mut Context<Self>) {
        let asked = self.bridge.call_in(&EnvKey::Local, |client| async move {
            client.plugins_installed_list().await
        });
        cx.spawn(async move |this, cx| {
            let result = asked.await;
            let _ = this.update(cx, |this, cx| {
                match result {
                    Ok(list) => this.settings_ui.plugins.installed = Some(list),
                    Err(err) => {
                        this.settings_ui.plugins.error = Some(this.plugin_error(&err));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// Words for a failed action, or the "nothing newer" result as a notice.
    fn plugin_error(&mut self, err: &ClientError) -> String {
        let message = failure_message(err);
        self.plugin_tr(install_error_text(&message))
    }

    /// Runs one install, update, rollback, consent or removal; `done` runs on success.
    fn run_plugin_action<F>(
        &mut self,
        make: impl FnOnce(RpcClient) -> F + 'static,
        done: impl FnOnce(&mut P0App, PluginInstallationResult) + 'static,
        cx: &mut Context<Self>,
    ) where
        F: Future<Output = Result<PluginInstallationResult, ClientError>> + Send + 'static,
    {
        if self.settings_ui.plugins.busy {
            return;
        }
        let state = &mut self.settings_ui.plugins;
        state.busy = true;
        state.error = None;
        state.notice = None;
        let asked = self.bridge.call_in(&EnvKey::Local, make);
        cx.spawn(async move |this, cx| {
            let result = asked.await;
            let _ = this.update(cx, |this, cx| {
                this.settings_ui.plugins.busy = false;
                match result {
                    Ok(result) => {
                        if let (Some(version), Some(manifest)) =
                            (&result.record.staged_version, &result.manifest)
                        {
                            this.settings_ui.plugins.review = Some(Review {
                                manifest: manifest.clone(),
                                source: this.source_text(&result.record, version),
                            });
                        }
                        done(this, result);
                    }
                    Err(err) => {
                        let message = failure_message(&err);
                        let text = this.plugin_tr(install_error_text(&message));
                        if is_already_up_to_date(&message) {
                            this.settings_ui.plugins.notice = Some(text);
                        } else {
                            this.settings_ui.plugins.error = Some(text);
                        }
                    }
                }
                this.refresh_installed_plugins(cx);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn submit_plugin_source(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(input) = self.settings_ui.plugins.source.clone() else {
            return;
        };
        let source = input.read(cx).value().trim().to_owned();
        if source.is_empty() {
            return;
        }
        if !is_local_path(&source) && !valid_github_input(&source) {
            self.settings_ui.plugins.error = Some(self.plugin_tr(install_error_text("URL")));
            cx.notify();
            return;
        }
        let update = self.settings_ui.plugins.update_id.clone();
        input.update(cx, |input, cx| input.set_value("", window, cx));
        self.run_plugin_action(
            move |client| async move {
                match update {
                    Some(id) => client.plugins_update(&id, Some(&source)).await,
                    None => client.plugins_install(&source).await,
                }
            },
            |this, _| {
                this.settings_ui.plugins.adding = false;
                this.settings_ui.plugins.update_id = None;
            },
            cx,
        );
    }

    fn start_plugin_update(
        &mut self,
        record: &PluginInstallRecord,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let id = record.id.clone();
        let state = &mut self.settings_ui.plugins;
        state.error = None;
        state.notice = None;
        match record.origin().cloned() {
            Some(PluginInstallSource::Github { url }) => {
                state.adding = true;
                state.update_id = Some(id);
                if let Some(input) = state.source.clone() {
                    input.update(cx, |input, cx| input.set_value(url, window, cx));
                }
            }
            // Added from a file that is not on disk any more: it needs a new one.
            Some(PluginInstallSource::Local { path }) if path.is_empty() => {
                state.adding = true;
                state.update_id = Some(id);
            }
            Some(PluginInstallSource::Catalog { .. }) => {
                self.run_plugin_action(
                    move |client| async move { client.plugins_shop_update(&id).await },
                    |_, _| {},
                    cx,
                );
            }
            _ => {
                self.run_plugin_action(
                    move |client| async move { client.plugins_update(&id, None).await },
                    |_, _| {},
                    cx,
                );
            }
        }
        cx.notify();
    }

    fn plugin_review_panel(
        &self,
        palette: &AppPalette,
        review: &Review,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let manifest = &review.manifest;
        let none = self.plugin_tr("None declared");
        let services = if manifest.external_services.is_empty() {
            none
        } else {
            manifest.external_services.join(", ")
        };
        let mut list = div().flex().flex_col().gap(px(8.0));
        for capability in &manifest.capabilities {
            let (label, copy) = capability_copy(capability)
                .map_or_else(|| (capability.as_str(), ""), |(label, copy)| (label, copy));
            list = list.child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .child(
                        ui::text_sm(div())
                            .font_weight(FontWeight::MEDIUM)
                            .child(self.text(label)),
                    )
                    .child(ui::note(palette, self.text(copy))),
            );
        }
        let (id, version, capabilities) = (
            manifest.id.clone(),
            manifest.version.clone(),
            manifest.capabilities.clone(),
        );
        let busy = self.settings_ui.plugins.busy;
        div()
            .w_full()
            .flex()
            .flex_col()
            .gap(px(12.0))
            .p(px(16.0))
            .child(
                ui::text_sm(div())
                    .font_weight(FontWeight::MEDIUM)
                    .child(self.text("Review plugin capabilities")),
            )
            .child(ui::note(
                palette,
                self.text(
                    "Plugins run inside the p0code server with your account's access to files, network and credentials. Capabilities are declarations, and only some are enforced. Activate only plugins you trust.",
                ),
            ))
            .child(
                ui::text_sm(div())
                    .font_family("monospace")
                    .child(format!("{} · {}", manifest.id, manifest.version)),
            )
            .child(ui::note(
                palette,
                self.i18n
                    .tr_format("Source: {source}", &[("source", &review.source)]),
            ))
            .child(ui::note(palette, manifest.description.clone()))
            .child(ui::note(
                palette,
                self.i18n
                    .tr_format("External services: {services}", &[("services", &services)]),
            ))
            .child(list)
            .child(
                div()
                    .flex()
                    .gap(px(8.0))
                    .child(
                        ui::button(palette, "plugin-keep-staged", self.text("Keep staged"))
                            .disabled(busy)
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.settings_ui.plugins.review = None;
                                cx.notify();
                            })),
                    )
                    .child(
                        ui::button(
                            palette,
                            "plugin-confirm",
                            self.text("Confirm and activate"),
                        )
                        .disabled(busy)
                        .on_click(cx.listener(move |this, _, _, cx| {
                            let (id, version, capabilities) =
                                (id.clone(), version.clone(), capabilities.clone());
                            this.run_plugin_action(
                                move |client| async move {
                                    client.plugins_consent(&id, &version, &capabilities).await
                                },
                                |this, _| this.settings_ui.plugins.review = None,
                                cx,
                            );
                        })),
                    ),
            )
            .into_any_element()
    }

    fn plugin_record_card(
        &mut self,
        palette: &AppPalette,
        record: &PluginInstallRecord,
        list: &PluginsInstalledList,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let busy = self.settings_ui.plugins.busy;
        let origin = match record.origin() {
            Some(PluginInstallSource::Github { .. }) => "GitHub",
            Some(PluginInstallSource::Catalog { .. }) => "Catalog",
            _ => "Local",
        };
        let active = record
            .active_version
            .clone()
            .unwrap_or_else(|| self.plugin_tr("Inactive"));
        let manifest = list
            .snapshot
            .plugins
            .iter()
            .find(|p| p.manifest.id == record.id)
            .map(|p| &p.manifest)
            .or_else(|| list.staged_manifests.iter().find(|m| m.id == record.id));
        let mut meta = vec![active, self.plugin_tr(origin)];
        if let Some(manifest) = manifest {
            meta.extend(manifest.capabilities.iter().cloned());
        }
        let mut card = div()
            .w_full()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .p(px(16.0))
            .child(
                ui::text_sm(div())
                    .font_weight(FontWeight::MEDIUM)
                    .child(record.id.clone()),
            )
            .child(ui::note(palette, meta.join(" · ")));

        if let Some(staged) = &record.staged_version {
            let staged_manifest = list.staged_manifests.iter().find(|m| m.id == record.id);
            let review = staged_manifest.map(|manifest| Review {
                manifest: manifest.clone(),
                source: self.source_text(record, staged),
            });
            card = card
                .child(ui::note(
                    palette,
                    self.i18n.tr_format(
                        "Version {version} is staged and waiting for consent. The active version has not changed.",
                        &[("version", staged)],
                    ),
                ))
                .child(
                    div().child(
                        ui::button(
                            palette,
                            SharedString::from(format!("plugin-review-{}", record.id)),
                            self.text("Review and activate"),
                        )
                        .disabled(busy || review.is_none())
                        .on_click(cx.listener(move |this, _, _, cx| {
                            if let Some(review) = review.as_ref() {
                                this.settings_ui.plugins.error = None;
                                this.settings_ui.plugins.review = Some(Review {
                                    manifest: review.manifest.clone(),
                                    source: review.source.clone(),
                                });
                                cx.notify();
                            }
                        })),
                    ),
                );
        }

        let update_record = record.clone();
        let rollback_id = record.id.clone();
        let remove_id = record.id.clone();
        card = card.child(
            div()
                .flex()
                .flex_wrap()
                .gap(px(8.0))
                .child(
                    ui::button(
                        palette,
                        SharedString::from(format!("plugin-update-{}", record.id)),
                        self.text("Update"),
                    )
                    .disabled(busy)
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.start_plugin_update(&update_record, window, cx);
                    })),
                )
                .child(
                    ui::button(
                        palette,
                        SharedString::from(format!("plugin-rollback-{}", record.id)),
                        self.text("Roll back"),
                    )
                    .disabled(busy || record.previous_version.is_none())
                    .on_click(cx.listener(move |this, _, _, cx| {
                        let id = rollback_id.clone();
                        this.run_plugin_action(
                            move |client| async move { client.plugins_rollback(&id).await },
                            |_, _| {},
                            cx,
                        );
                    })),
                )
                .child(
                    ui::button(
                        palette,
                        SharedString::from(format!("plugin-remove-{}", record.id)),
                        self.text("Remove"),
                    )
                    .disabled(busy)
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.settings_ui.plugins.error = None;
                        this.settings_ui.plugins.removing = Some((remove_id.clone(), false));
                        cx.notify();
                    })),
                ),
        );

        if let Some((id, purge)) = self.settings_ui.plugins.removing.clone()
            && id == record.id
        {
            let confirm_id = id.clone();
            card = card.child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .pt(px(8.0))
                    .child(
                        ui::text_sm(div())
                            .font_weight(FontWeight::MEDIUM)
                            .child(self.text("Remove plugin?")),
                    )
                    .child(ui::note(
                        palette,
                        self.text(
                            "Plugin code will be removed. Keep its data and secrets unless you explicitly choose to delete them.",
                        ),
                    ))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(ui::switch(
                                palette,
                                "plugin-purge",
                                purge,
                                self.text("Also permanently delete plugin data and secrets"),
                                cx.listener(|this, on: &bool, _, cx| {
                                    if let Some((_, purge)) =
                                        this.settings_ui.plugins.removing.as_mut()
                                    {
                                        *purge = *on;
                                    }
                                    cx.notify();
                                }),
                            ))
                            .child(ui::text_xs(div()).child(
                                self.text("Also permanently delete plugin data and secrets"),
                            )),
                    )
                    .child(
                        div()
                            .flex()
                            .gap(px(8.0))
                            .child(
                                ui::button(palette, "plugin-remove-cancel", self.text("Cancel"))
                                    .disabled(busy)
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.settings_ui.plugins.removing = None;
                                        cx.notify();
                                    })),
                            )
                            .child(
                                ui::button(
                                    palette,
                                    "plugin-remove-confirm",
                                    self.text("Remove"),
                                )
                                .disabled(busy)
                                .text_color(palette.error)
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    let id = confirm_id.clone();
                                    this.run_plugin_action(
                                        move |client| async move {
                                            client.plugins_remove(&id, purge).await
                                        },
                                        |this, _| this.settings_ui.plugins.removing = None,
                                        cx,
                                    );
                                })),
                            ),
                    ),
            );
        }
        let _ = window;
        card.into_any_element()
    }

    /// The Plugin installs section: add form, the staged version to confirm, and each install
    /// with its Update, Roll back and Remove.
    pub(crate) fn render_plugin_installs(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if !self.settings_ui.plugins.requested {
            self.settings_ui.plugins.requested = true;
            self.refresh_installed_plugins(cx);
        }
        let busy = self.settings_ui.plugins.busy;
        let adding = self.settings_ui.plugins.adding;
        let updating = self.settings_ui.plugins.update_id.clone();

        let add_button = ui::button(palette, "plugin-add", self.text("Add plugin"))
            .disabled(busy || adding)
            .on_click(cx.listener(|this, _, _, cx| {
                let state = &mut this.settings_ui.plugins;
                state.error = None;
                state.notice = None;
                state.update_id = None;
                state.adding = true;
                cx.notify();
            }));
        let refresh = ui::button(palette, "plugin-refresh", self.text("Refresh plugins"))
            .disabled(busy)
            .on_click(cx.listener(|this, _, _, cx| this.refresh_installed_plugins(cx)));
        let mut section = self
            .section(palette, "Plugin installs")
            .action(div().flex().gap(px(8.0)).child(refresh).child(add_button));

        let mut head = div().w_full().flex().flex_col().gap(px(8.0)).p(px(16.0));
        if let Some(error) = self.settings_ui.plugins.error.clone() {
            head = head.child(ui::callout(palette.error, palette.error.opacity(0.08)).child(error));
        }
        if let Some(notice) = self.settings_ui.plugins.notice.clone() {
            head = head.child(ui::note(palette, notice));
        }
        if busy {
            head = head.child(ui::note(palette, self.text("Working…")));
        }
        head = head.child(ui::note(
            palette,
            self.text(
                "Add a plugin from a GitHub address (owner/repo@tag) or a folder or .zip on this computer. You will review its capabilities before it runs.",
            ),
        ));
        section = section.row(head);

        if adding {
            let hint: SharedString = self
                .plugin_tr("owner/repo@tag, or a folder or .zip path")
                .into();
            let field = ui::field(
                &mut self.settings_ui.plugins.source,
                String::new(),
                hint,
                window,
                cx,
            );
            let label = if updating.is_some() {
                self.text("Update")
            } else {
                self.text("Install")
            };
            section = section.row(
                div()
                    .w_full()
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .p(px(16.0))
                    .child(
                        ui::text_sm(div())
                            .font_weight(FontWeight::MEDIUM)
                            .child(if updating.is_some() {
                                self.text("Update")
                            } else {
                                self.text("Add plugin")
                            }),
                    )
                    .child(ui::note(
                        palette,
                        self.text(
                            "Choose a plugin. Source is built on the server, which can take a few minutes. You will review its capabilities before activation.",
                        ),
                    ))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(ui::input_fill(&field))
                            .child(
                                ui::button(palette, "plugin-install", label)
                                    .disabled(busy)
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.submit_plugin_source(window, cx)
                                    })),
                            )
                            .child(
                                ui::button(palette, "plugin-add-cancel", self.text("Cancel"))
                                    .disabled(busy)
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        let state = &mut this.settings_ui.plugins;
                                        state.adding = false;
                                        state.update_id = None;
                                        cx.notify();
                                    })),
                            ),
                    ),
            );
        }

        if let Some(review) = self.settings_ui.plugins.review.take() {
            let panel = self.plugin_review_panel(palette, &review, cx);
            self.settings_ui.plugins.review = Some(review);
            section = section.row(panel);
        }

        if let Some(list) = self.settings_ui.plugins.installed.clone() {
            for record in list.installations.iter().filter(|r| !r.versions.is_empty()) {
                section = section.row(self.plugin_record_card(palette, record, &list, window, cx));
            }
        }
        section.into_any_element()
    }
}
