//! The prompt composer, laid out like the web's `ChatComposer`: a rounded card holding the
//! attachments, the prompt and a controls row (attach, model picker, voice, send/stop), with
//! the access mode selector under the card.

use gpui_kit::component::Sizable as _;
use gpui_kit::component::input::{Enter, Escape, IndentInline, MoveDown, MoveUp, Textarea};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, BoxShadow, Context, ExternalPaths, FontWeight, Hsla, InteractiveElement as _,
    IntoElement, MouseButton, ParentElement as _, SharedString, StatefulInteractiveElement as _,
    Styled as _, div, img, point, px, rgba, svg,
};
use p0_i18n::{Catalog, Key};
use p0_protocol::{ModelSelection, RuntimeMode, ServerConfig};
use p0_theme::{self as tokens, ShadowLayer};

use crate::a11y::Named as _;
use crate::app::P0App;
use crate::completions::CompletionKey;
use crate::model_picker::{PickerProvider, find_model, picker_providers};
use crate::settings::providers::ProviderModelPrefs;
use crate::theme::AppPalette;

/// The web composer's placeholder (`DEFAULT_COMPOSER_PLACEHOLDER`).
pub const PLACEHOLDER: &str = "Ask anything. @ files, $ skills, / commands";

/// Tailwind's `leading-relaxed` on the prompt editor.
const PROMPT_LINE_HEIGHT: f32 = 1.625;
/// `--workspace-gutter` at the `sm` breakpoint, under the composer.
const BOTTOM_GUTTER: f32 = 20.0;

#[derive(Debug, Clone)]
pub struct ModelChoice {
    pub instance_id: String,
    pub provider_label: String,
    pub model_slug: String,
    pub model_label: String,
}

impl ModelChoice {
    pub fn to_selection(&self) -> ModelSelection {
        ModelSelection {
            instance_id: self.instance_id.clone(),
            model: self.model_slug.clone(),
            options: None,
        }
    }
}

pub fn available_models(config: Option<&ServerConfig>) -> Vec<ModelChoice> {
    let Some(cfg) = config else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for provider in &cfg.providers {
        if !provider.is_available() {
            continue;
        }
        let provider_label = provider.label().to_owned();
        for model in &provider.models {
            out.push(ModelChoice {
                instance_id: provider.instance_id.clone(),
                provider_label: provider_label.clone(),
                model_slug: model.slug.clone(),
                model_label: model
                    .short_name
                    .clone()
                    .unwrap_or_else(|| model.name.clone()),
            });
        }
    }
    out
}

pub fn runtime_mode_label(mode: RuntimeMode, i18n: &Catalog) -> String {
    match mode {
        RuntimeMode::ApprovalRequired => i18n.get(Key::Supervised).to_owned(),
        RuntimeMode::AutoAcceptEdits => i18n.get(Key::AutoAcceptEdits).to_owned(),
        RuntimeMode::Auto => i18n.get(Key::Auto).to_owned(),
        RuntimeMode::FullAccess => i18n.get(Key::FullAccess).to_owned(),
        RuntimeMode::Unknown => mode.as_wire_str().to_owned(),
    }
}

/// The access modes in the order the web lists them.
pub const RUNTIME_MODES: [RuntimeMode; 4] = [
    RuntimeMode::ApprovalRequired,
    RuntimeMode::AutoAcceptEdits,
    RuntimeMode::Auto,
    RuntimeMode::FullAccess,
];

/// `runtimeModeConfig`'s one-line description.
pub fn runtime_mode_description(mode: RuntimeMode, i18n: &Catalog) -> String {
    let text = match mode {
        RuntimeMode::ApprovalRequired => "Ask before commands and file changes.",
        RuntimeMode::AutoAcceptEdits => "Auto-approve edits, ask before other actions.",
        RuntimeMode::Auto => "Supported providers approve routine actions; others still ask.",
        RuntimeMode::FullAccess | RuntimeMode::Unknown => {
            "Allow commands and edits without prompts."
        }
    };
    i18n.tr(text).to_owned()
}

/// The Lucide icon the web's `runtimeModeConfig` gives each access mode.
pub fn runtime_mode_icon(mode: RuntimeMode) -> &'static str {
    match mode {
        RuntimeMode::ApprovalRequired => "icons/lock.svg",
        RuntimeMode::AutoAcceptEdits => "icons/pen-line.svg",
        RuntimeMode::Auto => "icons/shield-check.svg",
        RuntimeMode::FullAccess | RuntimeMode::Unknown => "icons/shield-off.svg",
    }
}

/// Composer colors from the web tokens that `AppPalette` does not carry.
#[derive(Clone, Copy)]
pub struct ComposerColors {
    pub surface: Hsla,
    pub outline: Hsla,
    /// Dark mode's 1px inset highlight along the card's top edge.
    pub highlight: Hsla,
    pub action: Hsla,
    pub action_foreground: Hsla,
    pub action_hover: Hsla,
    pub destructive: Hsla,
    pub input: Hsla,
    pub popover: Hsla,
    pub muted: Hsla,
    pub accent: Hsla,
}

impl ComposerColors {
    pub fn new(palette: &AppPalette) -> Self {
        let v = palette.variant;
        let a = &v.app;
        let c = |v: u32| -> Hsla { rgba(v).into() };
        Self {
            surface: c(v.composer_surface),
            outline: c(v.composer_outline),
            highlight: c(v.composer_highlight),
            action: c(a.message_action),
            action_foreground: c(a.message_action_foreground),
            action_hover: c(a.message_action_hover),
            destructive: c(a.destructive),
            input: c(a.input),
            popover: c(a.popover),
            muted: c(a.muted),
            accent: c(a.accent),
        }
    }
}

pub fn shadow(layers: &[ShadowLayer]) -> Vec<BoxShadow> {
    layers
        .iter()
        .map(|l| BoxShadow {
            color: rgba(l.color).into(),
            offset: point(px(l.x), px(l.y)),
            blur_radius: px(l.blur),
            spread_radius: px(l.spread),
            inset: false,
        })
        .collect()
}

pub fn icon(path: &'static str, size: f32, color: Hsla) -> impl IntoElement {
    svg()
        .path(SharedString::from(path))
        .flex_none()
        .size(px(size))
        .text_color(color)
}

/// A provider's logo at `size`, or its initials where the web draws no logo.
pub fn provider_icon(driver: &str, label: &str, size: f32, palette: &AppPalette) -> AnyElement {
    match crate::assets::provider_logo(driver, palette.dark) {
        Some(path) => img(path).flex_none().size(px(size)).into_any_element(),
        None => div()
            .flex_none()
            .size(px(size))
            .flex()
            .items_center()
            .justify_center()
            .text_size(px(tokens::TEXT_X3XS.size))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(palette.foreground)
            .child(SharedString::from(
                label
                    .split_whitespace()
                    .filter_map(|w| w.chars().next())
                    .take(2)
                    .collect::<String>()
                    .to_uppercase(),
            ))
            .into_any_element(),
    }
}

/// The web's `ComposerControl` (size `sm`): a 28px ghost control with an icon and label.
fn control(
    id: &'static str,
    palette: &AppPalette,
    colors: &ComposerColors,
) -> gpui_kit::Stateful<gpui_kit::Div> {
    div()
        .id(id)
        .flex_none()
        .h(px(28.0))
        .min_w(px(28.0))
        .px(px(8.0))
        .flex()
        .items_center()
        .justify_center()
        .gap(px(6.0))
        .rounded(px(tokens::CONTROL_RADIUS))
        .cursor_pointer()
        .text_size(px(tokens::TEXT_SM.size))
        .font_weight(FontWeight::MEDIUM)
        .text_color(palette.foreground.opacity(0.8))
        .hover(|s| s.bg(colors.accent).text_color(palette.foreground))
}

/// The providers that can take a message now, with their models.
pub(crate) fn composer_providers(app: &P0App) -> Vec<PickerProvider> {
    let config = app.bridge().server_config_for(app.composer_env());
    picker_providers(
        config.as_ref().map_or(&[], |c| &c.providers),
        &model_prefs(app),
    )
}

fn model_prefs(app: &P0App) -> ProviderModelPrefs {
    let settings = app.bridge().server_settings();
    ProviderModelPrefs::from_settings(settings.as_ref().unwrap_or(&serde_json::Value::Null))
}

pub fn render_composer(
    app: &P0App,
    palette: &AppPalette,
    cx: &mut Context<P0App>,
) -> impl IntoElement {
    let colors = ComposerColors::new(palette);
    let thread_id = app.selected_thread_id();
    let tstate = &app.thread;
    // The open thread is listed in its own environment's shell.
    let shell = app.selected_shell();
    let prefs = model_prefs(app);
    let providers = composer_providers(app);
    let no_provider =
        providers.is_empty() && app.bridge().server_config_for(app.composer_env()).is_some();
    let current_model = app.composer_model();
    let current = current_model
        .as_ref()
        .and_then(|sel| find_model(&providers, sel));

    let current_runtime_mode = app
        .selected_runtime_mode()
        .or_else(|| tstate.projection.as_ref().map(|p| p.thread.runtime_mode))
        .or_else(|| thread_id.and_then(|id| shell.thread_by_id(id).map(|t| t.runtime_mode)))
        .unwrap_or_else(|| app.default_runtime_mode());

    let is_running = tstate.active_run_id().is_some()
        || thread_id
            .and_then(|id| shell.thread_by_id(id))
            .is_some_and(|t| t.status.is_active());
    let has_content = !app.composer_input().read(cx).value().trim().is_empty()
        || !app.attachments.ready().is_empty();

    // Model pill: provider logo, short name and the effort word, like the web trigger.
    let (pill_name, pill_effort) = match (current, current_model.as_ref()) {
        (Some(model), sel) => model.trigger_parts(sel),
        (None, Some(sel)) => (sel.model.clone(), None),
        (None, None) => (app.i18n().get(Key::Model).to_owned(), None),
    };
    let picker_open = app.model_picker_open();
    let mut pill = control("composer-model-btn", palette, &colors)
        .max_w(px(224.0))
        .when(app.model_picker_open(), |d| d.bg(colors.accent))
        .on_mouse_down(
            MouseButton::Left,
            cx.listener(move |this, _, window, cx| {
                this.set_model_picker_open(!picker_open, window, cx);
            }),
        );
    if let Some(model) = current {
        let label = providers
            .iter()
            .find(|p| p.instance_id == model.instance_id)
            .map(|p| p.label.clone())
            .unwrap_or_default();
        pill = pill.child(div().opacity(0.62).child(provider_icon(
            &model.driver,
            &label,
            16.0,
            palette,
        )));
    }
    pill = pill.child(
        div()
            .min_w_0()
            .flex()
            .items_center()
            .gap(px(4.0))
            .child(
                div()
                    .min_w_0()
                    .truncate()
                    .text_color(palette.foreground)
                    .child(SharedString::from(pill_name)),
            )
            .when_some(pill_effort, |d, effort| {
                d.child(
                    div()
                        .flex_none()
                        .text_color(palette.muted_foreground)
                        .child(SharedString::from(effort)),
                )
            }),
    );
    if current.is_some_and(|m| m.is_fast(current_model.as_ref())) {
        pill = pill.child(icon("icons/zap.svg", 12.0, palette.warning));
    }
    let pill_slot =
        div()
            .relative()
            .flex_none()
            .child(pill)
            .when(app.model_picker_visible(), |d| {
                d.child(crate::model_picker::render_popover(
                    app,
                    &providers,
                    &prefs,
                    current_model.as_ref(),
                    current_runtime_mode,
                    palette,
                    &colors,
                    cx,
                ))
            });

    let attach = control("composer-attach-btn", palette, &colors)
        .button_named(SharedString::from(app.i18n().tr("Attach files").to_owned()))
        .px(px(0.0))
        .w(px(28.0))
        .on_click(cx.listener(|this, _, window, cx| {
            this.pick_attachments(window, cx);
        }))
        .child(icon("icons/paperclip.svg", 16.0, palette.muted_foreground));

    // No voice input in the native client yet: the web's mic, shown disabled.
    let mic = div()
        .id("composer-mic-btn")
        .button_named(SharedString::from(app.i18n().tr("Voice input").to_owned()))
        .flex_none()
        .size(px(28.0))
        .flex()
        .items_center()
        .justify_center()
        .rounded(px(tokens::CONTROL_RADIUS))
        .opacity(0.64)
        .child(icon("icons/mic.svg", 16.0, palette.muted_foreground));

    let send_enabled = has_content
        && !app.attachments.blocks_send()
        && !app.is_launching()
        && current_model.is_some();
    let send = div()
        .id("composer-send-btn")
        .button_named(SharedString::from(app.i18n().tr("Send message").to_owned()))
        .flex_none()
        .size(px(32.0))
        .rounded_full()
        .flex()
        .items_center()
        .justify_center()
        .map(|d| {
            if send_enabled {
                d.bg(colors.action)
                    .shadow(shadow(tokens::SHADOW_XS))
                    .cursor_pointer()
                    .hover(|s| s.bg(colors.action_hover))
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.submit_composer(window, cx);
                    }))
            } else {
                d.bg(palette.foreground.opacity(0.12))
            }
        })
        .child(icon(
            "glyphs/send.svg",
            14.0,
            if send_enabled {
                colors.action_foreground
            } else {
                palette.muted_foreground
            },
        ));
    let stop = is_running.then(|| {
        div()
            .id("composer-stop-btn")
            .button_named(SharedString::from(
                app.i18n().tr("Stop generation").to_owned(),
            ))
            .flex_none()
            .size(px(32.0))
            .rounded_full()
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .bg(colors.destructive.opacity(0.9))
            .shadow(shadow(tokens::SHADOW_XS))
            .hover(|s| s.bg(colors.destructive))
            .on_click(cx.listener(|this, _, _, cx| {
                this.stop_active_thread(cx);
            }))
            .child(icon("glyphs/stop.svg", 12.0, Hsla::white()))
    });

    let footer = div()
        .flex()
        .items_center()
        .min_w_0()
        .px(px(8.0))
        .pb(px(8.0))
        .child(div().mr(px(8.0)).child(attach))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .flex()
                .items_center()
                .justify_end()
                .gap(px(8.0))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .min_w_0()
                        .child(pill_slot)
                        .children(app.render_context_ring(palette, cx)),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.0))
                        .children(app.discard_draft_control(palette, cx))
                        .child(mic)
                        // While a turn runs, Stop replaces Send until there is something to queue.
                        .map(|d| match stop {
                            Some(stop) if !has_content => d.child(stop),
                            Some(stop) => d.child(stop).child(send),
                            None => d.child(send),
                        }),
                ),
        );

    let completion_key = |key: CompletionKey| {
        cx.listener(move |this: &mut P0App, _: &(), window, cx| {
            if this.completion_key(key, window, cx) {
                cx.stop_propagation();
            }
        })
    };
    let view = cx.entity().downgrade();
    let mut card = div()
        .id("composer-box")
        .relative()
        .w_full()
        .rounded(px(tokens::RADIUS_X2XL))
        .bg(colors.surface)
        .border_1()
        .border_color(colors.outline)
        .map(|d| {
            if palette.dark {
                d.shadow(vec![BoxShadow {
                    color: colors.highlight,
                    offset: point(px(0.0), px(1.0)),
                    blur_radius: px(0.0),
                    spread_radius: px(0.0),
                    inset: true,
                }])
            } else {
                d.shadow(shadow(tokens::SHADOW_COMPOSER))
            }
        })
        .flex()
        .flex_col()
        .capture_action({
            let f = completion_key(CompletionKey::Up);
            move |_: &MoveUp, window, cx| f(&(), window, cx)
        })
        .capture_action({
            let f = completion_key(CompletionKey::Down);
            move |_: &MoveDown, window, cx| f(&(), window, cx)
        })
        .capture_action({
            let f = completion_key(CompletionKey::Accept);
            move |_: &Enter, window, cx| f(&(), window, cx)
        })
        .capture_action({
            let f = completion_key(CompletionKey::Accept);
            move |_: &IndentInline, window, cx| f(&(), window, cx)
        })
        .capture_action({
            let f = completion_key(CompletionKey::Dismiss);
            move |_: &Escape, window, cx| f(&(), window, cx)
        })
        .on_drop(cx.listener(|this, paths: &ExternalPaths, _, cx| {
            this.drop_attachments(paths, cx);
        }));
    let has_tray = match app.render_attachment_tray(palette, cx) {
        Some(tray) => {
            card = card.child(div().px(px(16.0)).pt(px(16.0)).child(tray));
            true
        }
        None => false,
    };
    // The prompt: 14px text on a 1.625 line, two lines tall at rest, inset 16px.
    let card = card
        .child(
            div()
                .px(px(16.0))
                .pt(px(if has_tray { 12.0 } else { 16.0 }))
                .pb(px(8.0))
                .child(
                    Textarea::new(app.composer_input())
                        .disabled(app.is_launching())
                        .appearance(false)
                        .xsmall()
                        .mx(px(-4.0))
                        .text_size(px(tokens::DEFAULT_PROMPT_FONT_SIZE))
                        .line_height(px(tokens::DEFAULT_PROMPT_FONT_SIZE * PROMPT_LINE_HEIGHT))
                        .on_paste(move |item, _, cx| {
                            view.update(cx, |this, cx| this.paste_attachments(item, cx))
                                .unwrap_or(false)
                        }),
                ),
        )
        .child(footer);

    // A new thread's access mode sits under the card, at the end of the web's context strip;
    // an open thread's is in the model picker's footer.
    let is_draft = thread_id.is_none();
    let access = div()
        .flex()
        .items_center()
        .justify_between()
        .gap(px(8.0))
        .px(px(8.0))
        .pt(px(8.0))
        .child(
            app.render_checkout(palette, cx)
                .unwrap_or_else(|| div().into_any_element()),
        )
        .child(crate::model_picker::permissions_trigger(
            app,
            current_runtime_mode,
            false,
            palette,
            &colors,
            cx,
        ));

    let mut wrapper = div()
        .w_full()
        .max_w(px(tokens::CHAT_CONTENT_MAX_WIDTH + 2.0 * 16.0))
        .mx_auto()
        .px(px(16.0))
        .pb(px(BOTTOM_GUTTER))
        .flex()
        .flex_col();
    if let Some(menu) = app.render_completion_menu(palette, cx) {
        wrapper = wrapper.child(menu);
    }
    if no_provider {
        wrapper = wrapper.child(no_provider_notice(app, palette, cx));
    }
    wrapper
        .child(card)
        .when(is_draft, |w| w.child(access))
        .when(!is_draft && !app.composer_env().is_local(), |w| {
            w.children(app.render_checkout(palette, cx))
        })
}

/// Shown over the composer when no provider can take a message, with the way to enable one.
fn no_provider_notice(app: &P0App, palette: &AppPalette, cx: &mut Context<P0App>) -> AnyElement {
    div()
        .mb(px(8.0))
        .px(px(12.0))
        .py(px(8.0))
        .flex()
        .items_center()
        .justify_between()
        .gap(px(12.0))
        .rounded(px(tokens::RADIUS_LG))
        .border_1()
        .border_color(palette.warning_accent.opacity(0.4))
        .bg(palette.warning_surface)
        .text_size(px(tokens::TEXT_SM.size))
        .text_color(palette.foreground)
        .child(SharedString::from(
            app.i18n()
                .tr("Enable a provider in Settings to send a message")
                .to_owned(),
        ))
        .child(
            control_button(palette, "composer-open-providers")
                .on_click(
                    cx.listener(|this, _, _, cx| this.open_settings("/settings/providers", cx)),
                )
                .child(SharedString::from(
                    app.i18n().tr("Open settings").to_owned(),
                )),
        )
        .into_any_element()
}

fn control_button(palette: &AppPalette, id: &'static str) -> gpui_kit::Stateful<gpui_kit::Div> {
    div()
        .id(id)
        .flex_none()
        .h(px(28.0))
        .px(px(10.0))
        .flex()
        .items_center()
        .rounded(px(tokens::CONTROL_RADIUS))
        .border_1()
        .border_color(palette.input)
        .bg(palette.popover)
        .cursor_pointer()
        .hover(|s| s.bg(palette.row_hover))
}
