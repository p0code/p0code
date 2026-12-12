//! The paired environments on Settings > Environments: the web's "Add environment" (a pairing
//! link, or an address and a code), each environment's status, its switch, a way to connect
//! again or pair again, and "Remove from this device…".

use gpui_kit::component::Disableable as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::{
    AnyElement, AppContext as _, Context, Entity, Hsla, IntoElement as _, ParentElement as _,
    SharedString, Styled as _, Subscription, Window, div, px,
};
use p0_client::{ConnectionState, EnvironmentId, sends_secrets_in_clear, split_pairing_link};

use crate::app::P0App;
use crate::bridge::{RemoteState, RemoteView};
use crate::settings::ui;
use crate::theme::AppPalette;

struct AddForm {
    host: Entity<InputState>,
    code: Entity<InputState>,
    /// Pairing again with a machine already saved: the code must reach this one.
    expected: Option<(EnvironmentId, String)>,
    submitted: bool,
    _subs: Vec<Subscription>,
}

#[derive(Default)]
pub struct EnvironmentsUiState {
    form: Option<AddForm>,
    confirm_remove: Option<EnvironmentId>,
}

/// How one environment reads on its row: the dot's color, the web's status sentence, and whether
/// only pairing again can help.
struct Status {
    color: Hsla,
    text: String,
    needs_pairing: bool,
    can_reconnect: bool,
}

impl P0App {
    fn remote_status(&self, palette: &AppPalette, view: &RemoteView) -> Status {
        let tr = |english: &str| self.i18n.tr(english).to_owned();
        let with_error =
            |english: &str, error: &str| self.i18n.tr_format(english, &[("error", error)]);
        match &view.state {
            RemoteState::Off => Status {
                color: palette.muted_foreground.opacity(0.4),
                text: tr("Off"),
                needs_pairing: false,
                can_reconnect: false,
            },
            RemoteState::NoCredential => Status {
                color: palette.error,
                text: tr("The saved bearer credential is unavailable."),
                needs_pairing: true,
                can_reconnect: false,
            },
            RemoteState::Connection(state) => match state {
                ConnectionState::Connected => Status {
                    color: palette.success,
                    text: tr("Connected"),
                    needs_pairing: false,
                    can_reconnect: false,
                },
                ConnectionState::Connecting => Status {
                    color: palette.warning,
                    text: tr("Connecting"),
                    needs_pairing: false,
                    can_reconnect: false,
                },
                ConnectionState::Reconnecting { last_error, .. } => Status {
                    color: palette.warning,
                    text: if last_error.is_empty() {
                        tr("Reconnecting")
                    } else {
                        with_error("Reconnecting: {error}", last_error)
                    },
                    needs_pairing: false,
                    can_reconnect: true,
                },
                ConnectionState::SignedOutElsewhere { .. } => Status {
                    color: palette.warning,
                    text: tr("Reconnecting"),
                    needs_pairing: false,
                    can_reconnect: true,
                },
                ConnectionState::Disconnected => Status {
                    color: palette.muted_foreground.opacity(0.4),
                    text: tr("Not connected"),
                    needs_pairing: false,
                    can_reconnect: true,
                },
                ConnectionState::AuthFailed(error) => Status {
                    color: palette.error,
                    text: with_error("Connection failed: {error}", error),
                    needs_pairing: true,
                    can_reconnect: true,
                },
                ConnectionState::Mismatch(error) => Status {
                    color: palette.error,
                    text: with_error("Connection failed: {error}", error),
                    needs_pairing: false,
                    can_reconnect: true,
                },
            },
        }
    }

    pub(crate) fn environments_section(
        &mut self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if self.bridge.add_progress().done {
            self.settings_ui.environments.form = None;
            self.bridge.reset_add_progress();
        }
        let add = Button::new("env-add")
            .label(self.text("Add environment"))
            .h(px(28.0))
            .primary()
            .on_click(cx.listener(|this, _, window, cx| this.open_add_form(None, window, cx)));
        let mut section = self.section(palette, "Environments").action(add);
        if self.settings_ui.environments.form.is_some() {
            section = section.row(self.add_form(palette, cx));
        }
        for view in self.bridge.remote_environments() {
            section = section.row(self.environment_row(palette, &view, cx));
        }
        section.into_any_element()
    }

    fn environment_row(
        &self,
        palette: &AppPalette,
        view: &RemoteView,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let status = self.remote_status(palette, view);
        let mut details = vec![status.text.clone(), view.url.clone()];
        details.extend(view.platform.clone());
        details.extend(view.server_version.as_ref().map(|v| format!("v{v}")));
        let id = view.id.clone();
        let key = SharedString::from(id.to_string());

        let mut controls = div().flex().items_center().gap(px(8.0));
        if status.needs_pairing {
            let (id, label, url) = (id.clone(), view.label.clone(), view.url.clone());
            controls = controls.child(
                ui::button(palette, format!("env-pair-{key}"), self.text("Add route")).on_click(
                    cx.listener(move |this, _, window, cx| {
                        this.open_add_form(
                            Some((id.clone(), label.clone(), url.clone())),
                            window,
                            cx,
                        )
                    }),
                ),
            );
        }
        if status.can_reconnect {
            let id = id.clone();
            controls = controls.child(
                ui::button(
                    palette,
                    format!("env-reconnect-{key}"),
                    self.text("Reconnect"),
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.bridge.reconnect_remote(&id);
                    cx.notify();
                })),
            );
        }
        let toggle_id = id.clone();
        let label = if view.enabled {
            self.i18n
                .tr_format("Switch off {label}", &[("label", &view.label)])
        } else {
            self.i18n
                .tr_format("Switch on {label}", &[("label", &view.label)])
        };
        controls = controls.child(ui::switch(
            palette,
            format!("env-switch-{key}"),
            view.enabled,
            label,
            cx.listener(move |this, checked: &bool, _, cx| {
                this.bridge.set_remote_enabled(&toggle_id, *checked);
                cx.notify();
            }),
        ));
        let remove_id = id.clone();
        controls = controls.child(
            ui::button(
                palette,
                format!("env-remove-{key}"),
                self.text("Remove from this device…"),
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                this.settings_ui.environments.confirm_remove = Some(remove_id.clone());
                cx.notify();
            })),
        );

        let mut row = ui::row(palette, view.label.clone())
            .title_extra(
                div()
                    .flex_none()
                    .size(px(8.0))
                    .rounded_full()
                    .bg(status.color),
            )
            .description(details.join(" · "))
            .control(controls);
        if self.settings_ui.environments.confirm_remove.as_ref() == Some(&id) {
            row = row.below(self.remove_environment_confirmation(palette, view, cx));
        }
        row.into_any_element()
    }

    fn remove_environment_confirmation(
        &self,
        palette: &AppPalette,
        view: &RemoteView,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let message = self.i18n.tr_format(
            "Remove {environment} from this device?\nThis forgets its pairing, credentials, and cached threads here. Switch it off instead to keep it saved.",
            &[("environment", &view.label)],
        );
        let (title, detail) = message.split_once('\n').unwrap_or((&message, ""));
        let id = view.id.clone();
        div()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(ui::text_sm(div()).child(SharedString::from(title.to_owned())))
            .child(ui::note(palette, SharedString::from(detail.to_owned())))
            .child(
                div()
                    .flex()
                    .gap(px(8.0))
                    .child(
                        ui::button(palette, "env-remove-confirm", self.text("Remove")).on_click(
                            cx.listener(move |this, _, _, cx| {
                                this.settings_ui.environments.confirm_remove = None;
                                this.forget_remote_environment(&id, cx);
                            }),
                        ),
                    )
                    .child(
                        ui::button(palette, "env-remove-cancel", self.text("Cancel")).on_click(
                            cx.listener(|this, _, _, cx| {
                                this.settings_ui.environments.confirm_remove = None;
                                cx.notify();
                            }),
                        ),
                    ),
            )
            .into_any_element()
    }

    /// Opens the add form for one machine: the code must reach it.
    pub(crate) fn open_pair_with(
        &mut self,
        id: EnvironmentId,
        label: String,
        url: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.settings_ui.environments.form = None;
        self.open_add_form(Some((id, label, url)), window, cx);
    }

    /// Opens the add form; with a saved environment, to pair that machine again.
    fn open_add_form(
        &mut self,
        again: Option<(EnvironmentId, String, String)>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.settings_ui.environments.form.take().is_some() && again.is_none() {
            self.bridge.reset_add_progress();
            cx.notify();
            return;
        }
        self.bridge.reset_add_progress();
        let host_placeholder = "backend.example.com".to_owned();
        let code_placeholder = self.text("PAIRCODE");
        let host = cx.new(|cx| {
            let mut state = InputState::new(window, cx).placeholder(host_placeholder);
            if let Some((_, _, url)) = &again {
                state.set_value(url.clone(), window, cx);
            }
            state
        });
        let code = cx.new(|cx| InputState::new(window, cx).placeholder(code_placeholder));
        let host_sub = cx.subscribe_in(
            &host,
            window,
            |this: &mut P0App, host, event: &InputEvent, window, cx| match event {
                InputEvent::Change => {
                    // A whole pairing link fills both fields.
                    let value = host.read(cx).value().to_string();
                    if let Some((origin, token)) = split_pairing_link(&value)
                        && let Some(form) = this.settings_ui.environments.form.as_ref()
                    {
                        let code = form.code.clone();
                        host.update(cx, |state, cx| state.set_value(origin, window, cx));
                        code.update(cx, |state, cx| {
                            state.set_value(token.to_string(), window, cx);
                        });
                    }
                    cx.notify();
                }
                InputEvent::PressEnter { .. } => this.submit_add_form(cx),
                _ => {}
            },
        );
        let code_sub = cx.subscribe_in(
            &code,
            window,
            |this: &mut P0App, _, event: &InputEvent, _, cx| match event {
                InputEvent::PressEnter { .. } => this.submit_add_form(cx),
                InputEvent::Change => cx.notify(),
                _ => {}
            },
        );
        self.settings_ui.environments.form = Some(AddForm {
            host,
            code,
            expected: again.map(|(id, label, _)| (id, label)),
            submitted: false,
            _subs: vec![host_sub, code_sub],
        });
        cx.notify();
    }

    fn submit_add_form(&mut self, cx: &mut Context<Self>) {
        let Some(form) = self.settings_ui.environments.form.as_mut() else {
            return;
        };
        form.submitted = true;
        let host = form.host.read(cx).value().to_string();
        let code = form.code.read(cx).value().to_string();
        let expected = form.expected.as_ref().map(|(id, _)| id.clone());
        // The Host field takes a whole link as well (`parseRemotePairingFields`).
        let link = split_pairing_link(&host).map(|_| host.clone());
        self.bridge
            .add_remote(link, Some(host), Some(code), expected);
        cx.notify();
    }

    fn forget_remote_environment(&mut self, id: &EnvironmentId, cx: &mut Context<Self>) {
        self.bridge.forget_remote(id);
        cx.notify();
    }

    fn add_form(&self, palette: &AppPalette, cx: &mut Context<Self>) -> AnyElement {
        let Some(form) = self.settings_ui.environments.form.as_ref() else {
            return div().into_any_element();
        };
        let progress = self.bridge.add_progress();
        let host = form.host.read(cx).value().trim().to_owned();
        let (title, description) = match &form.expected {
            Some((_, label)) => (
                self.i18n
                    .tr_format("Connect to {environment}", &[("environment", label)]),
                self.i18n.tr_format(
                    "Create a pairing code on {environment}, in its Settings → Sharing & access or with `p0 auth pairing create`, and enter it here.",
                    &[("environment", label)],
                ),
            ),
            None => (
                self.text("Add Environment").to_string(),
                self.text("Pair another environment to this client.").to_string(),
            ),
        };
        let plain_http = p0_client::resolve_pairing_target(None, Some(&host), Some("x"))
            .ok()
            .is_some_and(|target| sends_secrets_in_clear(&target.http_base_url));
        let field = |name: &str, input: &Entity<InputState>| {
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(ui::text_sm(div()).child(self.text(name)))
                .child(ui::input(input, 320.0))
        };
        let submit_label = if progress.busy {
            self.text("Adding…")
        } else if form.expected.is_some() {
            self.text("Add route")
        } else {
            self.text("Add environment")
        };
        div()
            .w_full()
            .px(px(16.0))
            .py(px(12.0))
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(ui::text_sm(div()).child(SharedString::from(title)))
            .child(ui::note(palette, SharedString::from(description)))
            .child(field("Host", &form.host))
            .children(plain_http.then(|| {
                ui::note(
                    palette,
                    self.text(
                        "This address uses plain HTTP: anyone on the network can read the pairing code and the session.",
                    ),
                )
                .text_color(palette.error)
            }))
            .child(field("Pairing code", &form.code))
            .child(ui::note(
                palette,
                self.text("Paste a full pairing URL here to fill both fields automatically."),
            ))
            .children(
                progress
                    .error
                    .map(|error| ui::note(palette, SharedString::from(self.i18n.tr(&error).to_owned())).text_color(palette.error)),
            )
            .child(
                div()
                    .flex()
                    .gap(px(8.0))
                    .child(
                        Button::new("env-add-submit")
                            .label(submit_label)
                            .h(px(28.0))
                            .primary()
                            .disabled(progress.busy)
                            .on_click(cx.listener(|this, _, _, cx| this.submit_add_form(cx))),
                    )
                    .child(
                        ui::button(palette, "env-add-cancel", self.text("Cancel"))
                            .disabled(progress.busy)
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.settings_ui.environments.form = None;
                                this.bridge.reset_add_progress();
                                cx.notify();
                            })),
                    ),
            )
            .into_any_element()
    }
}
