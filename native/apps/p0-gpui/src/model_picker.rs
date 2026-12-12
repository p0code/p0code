//! The composer's model picker: the web's `ProviderModelPicker` popover with a provider rail,
//! a searchable model list and the selected model's effort and speed options.

use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    Anchor, AppContext as _, BoxShadow, Context, Div, ElementId, Entity, FontWeight, Hsla,
    InteractiveElement as _, IntoElement, MouseButton, ParentElement as _, SharedString, Stateful,
    StatefulInteractiveElement as _, Styled as _, Subscription, Window, anchored, deferred, div,
    hsla, point, px,
};
use p0_protocol::{ModelSelection, RuntimeMode, ServerProvider, ServerProviderModel};
use p0_theme as tokens;
use serde_json::{Value, json};

use crate::app::P0App;
use crate::composer::{
    ComposerColors, RUNTIME_MODES, icon, provider_icon, runtime_mode_description,
    runtime_mode_icon, runtime_mode_label,
};
use crate::model_name::{model_short_name, without_qualifier};
use crate::settings::providers::ProviderModelPrefs;
use crate::theme::AppPalette;

/// The popover's open state, rail tab and search box.
#[derive(Default)]
pub struct PickerState {
    pub open: bool,
    /// Older models of the tab's provider are listed.
    legacy_open: bool,
    /// The permissions menu: `Some(true)` under the picker's footer, `Some(false)` under the
    /// composer card.
    pub permissions_open: Option<bool>,
    pub permissions_preview: Option<RuntimeMode>,
    /// The select option whose choices are showing.
    option_open: Option<String>,
    /// `None` follows the selected model's provider.
    tab: Option<String>,
    search: Option<(Entity<InputState>, Subscription)>,
}

impl PickerState {
    /// Closes the picker and the menus under the composer without moving focus.
    pub fn close_menus(&mut self) {
        self.open = false;
        self.permissions_open = None;
        self.option_open = None;
    }

    /// A fresh rail tab and menus for the next opening.
    fn reset_view(&mut self) {
        self.tab = None;
        self.legacy_open = false;
        self.permissions_open = None;
        self.option_open = None;
    }

    /// Drops what the popover needed once it has faded out.
    pub fn release(&mut self) {
        self.search = None;
        self.reset_view();
    }
}

const RAIL_WIDTH: f32 = 44.0;
/// `max-w-90`: the rail plus the model list.
const LIST_WIDTH: f32 = 360.0 - RAIL_WIDTH;
const EFFORT_WIDTH: f32 = 192.0;
/// `h-86.5`.
const BODY_HEIGHT: f32 = 346.0;
const ROW_HEIGHT: f32 = 32.0;

/// The rail's first tab.
pub const FAVORITES_TAB: &str = "favorites";

#[derive(Debug, Clone, PartialEq)]
pub struct PickerModel {
    pub instance_id: String,
    pub driver: String,
    pub slug: String,
    pub name: String,
    /// The trigger's name: the server's short name, else one derived from the name.
    pub short_name: String,
    /// The list's name: the full name without its sub-provider qualifier.
    pub display_name: String,
    pub sub_provider: Option<String>,
    pub descriptors: Vec<OptionDescriptor>,
    /// Older models sit behind "Show more".
    pub legacy: bool,
    /// Hidden in settings: not listed, but still resolves a thread that already uses it.
    pub hidden: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PickerProvider {
    pub instance_id: String,
    pub driver: String,
    pub label: String,
    pub models: Vec<PickerModel>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OptionChoice {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
    pub is_default: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum OptionKind {
    Select(Vec<OptionChoice>),
    Boolean,
}

/// One of a model's `capabilities.optionDescriptors`.
#[derive(Debug, Clone, PartialEq)]
pub struct OptionDescriptor {
    pub id: String,
    pub label: String,
    pub kind: OptionKind,
    current: Option<Value>,
    role: Option<String>,
}

impl OptionDescriptor {
    fn parse(v: &Value) -> Option<Self> {
        let id = v.get("id")?.as_str()?.to_owned();
        let label = v
            .get("label")
            .and_then(Value::as_str)
            .unwrap_or(&id)
            .to_owned();
        let kind = match v.get("type")?.as_str()? {
            "boolean" => OptionKind::Boolean,
            "select" => OptionKind::Select(
                v.get("options")?
                    .as_array()?
                    .iter()
                    .filter_map(|o| {
                        let id = o.get("id")?.as_str()?.to_owned();
                        Some(OptionChoice {
                            label: o
                                .get("label")
                                .and_then(Value::as_str)
                                .unwrap_or(&id)
                                .to_owned(),
                            id,
                            description: o
                                .get("description")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned),
                            is_default: o.get("isDefault").and_then(Value::as_bool) == Some(true),
                        })
                    })
                    .collect(),
            ),
            _ => return None,
        };
        Some(Self {
            id,
            label,
            kind,
            current: v.get("currentValue").cloned(),
            role: v.get("role").and_then(Value::as_str).map(ToOwned::to_owned),
        })
    }

    /// The value in `selection`'s options, else the descriptor's current value, else its default.
    pub fn value(&self, selection: Option<&ModelSelection>) -> Option<Value> {
        selection
            .and_then(|s| selection_option(s, &self.id))
            .or_else(|| self.current.clone())
            .or_else(|| match &self.kind {
                OptionKind::Select(choices) => choices
                    .iter()
                    .find(|c| c.is_default)
                    .map(|c| Value::String(c.id.clone())),
                OptionKind::Boolean => Some(Value::Bool(false)),
            })
    }

    /// Reasoning levels, like the web's `isReasoningControl`.
    pub fn is_reasoning(&self) -> bool {
        self.role.as_deref() == Some("reasoning")
            || matches!(
                self.id.as_str(),
                "reasoningEffort" | "effort" | "reasoning" | "thinking"
            )
    }

    pub fn is_speed(&self) -> bool {
        self.id == "serviceTier" || self.id == "fastMode"
    }
}

/// Reads `[{id, value}]` (or the legacy `{id: value}` object) from a selection's options.
fn selection_option(selection: &ModelSelection, id: &str) -> Option<Value> {
    match selection.options.as_ref()? {
        Value::Array(items) => items
            .iter()
            .find(|o| o.get("id").and_then(Value::as_str) == Some(id))
            .and_then(|o| o.get("value").cloned()),
        Value::Object(map) => map.get(id).cloned(),
        _ => None,
    }
}

/// `selection` with option `id` set to `value`, keeping its other options.
pub fn with_option(selection: &ModelSelection, id: &str, value: Value) -> ModelSelection {
    let mut items: Vec<Value> = match selection.options.as_ref() {
        Some(Value::Array(items)) => items.clone(),
        Some(Value::Object(map)) => map
            .iter()
            .map(|(k, v)| json!({ "id": k, "value": v }))
            .collect(),
        _ => Vec::new(),
    };
    items.retain(|o| o.get("id").and_then(Value::as_str) != Some(id));
    items.push(json!({ "id": id, "value": value }));
    ModelSelection {
        options: Some(Value::Array(items)),
        ..selection.clone()
    }
}

impl PickerModel {
    fn from_server(provider: &ServerProvider, model: &ServerProviderModel, hidden: bool) -> Self {
        let descriptors = model
            .capabilities
            .as_ref()
            .and_then(|c| c.get("optionDescriptors"))
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(OptionDescriptor::parse).collect())
            .unwrap_or_default();
        Self {
            instance_id: provider.instance_id.clone(),
            driver: provider.driver.clone(),
            slug: model.slug.clone(),
            name: model.name.clone(),
            short_name: without_qualifier(
                &model_short_name(&model.name, model.short_name.as_deref(), &provider.driver)
                    .unwrap_or_else(|| model.name.clone()),
                model.sub_provider.as_deref(),
            ),
            display_name: without_qualifier(&model.name, model.sub_provider.as_deref()),
            sub_provider: model.sub_provider.clone(),
            descriptors,
            legacy: model.is_legacy == Some(true),
            hidden,
        }
    }

    pub fn selection(&self) -> ModelSelection {
        ModelSelection {
            instance_id: self.instance_id.clone(),
            model: self.slug.clone(),
            options: None,
        }
    }

    pub fn is(&self, selection: &ModelSelection) -> bool {
        self.instance_id == selection.instance_id && self.slug == selection.model
    }

    pub fn effort(&self) -> Option<&OptionDescriptor> {
        self.descriptors.iter().find(|d| d.is_reasoning())
    }

    pub fn speed(&self) -> Option<&OptionDescriptor> {
        self.descriptors.iter().find(|d| d.is_speed())
    }

    /// Options the effort column lists under its levels: everything but reasoning and speed.
    pub fn column_options(&self) -> impl Iterator<Item = &OptionDescriptor> {
        let effort = self.effort().map(|d| d.id.as_str());
        self.descriptors
            .iter()
            .filter(move |d| Some(d.id.as_str()) != effort && !d.is_speed() && d.id != "ultracode")
    }

    /// The trigger's short name and the chosen effort word, like "6 Astra" and "Medium".
    pub fn trigger_parts(&self, selection: Option<&ModelSelection>) -> (String, Option<String>) {
        let effort = self.effort().and_then(|d| {
            let value = d.value(selection)?;
            match &d.kind {
                OptionKind::Select(choices) => choices
                    .iter()
                    .find(|c| Some(c.id.as_str()) == value.as_str())
                    .map(|c| c.label.clone()),
                OptionKind::Boolean => None,
            }
        });
        (self.short_name.clone(), effort)
    }

    /// Whether the selection runs at the provider's fast tier (the trigger's bolt).
    pub fn is_fast(&self, selection: Option<&ModelSelection>) -> bool {
        self.speed()
            .and_then(|d| d.value(selection))
            .is_some_and(|v| v == Value::Bool(true) || v.as_str() == Some("priority"))
    }
}

/// Selectable providers and their models (hidden ones flagged), in server order.
pub fn picker_providers(
    providers: &[ServerProvider],
    prefs: &ProviderModelPrefs,
) -> Vec<PickerProvider> {
    providers
        .iter()
        .filter(|p| p.is_available())
        .map(|p| PickerProvider {
            instance_id: p.instance_id.clone(),
            driver: p.driver.clone(),
            label: p.label().to_owned(),
            models: p
                .models
                .iter()
                .map(|m| PickerModel::from_server(p, m, prefs.is_hidden(&p.instance_id, &m.slug)))
                .collect(),
        })
        .collect()
}

/// A model across providers, hidden or not, for resolving the current selection.
pub fn find_model<'a>(
    providers: &'a [PickerProvider],
    selection: &ModelSelection,
) -> Option<&'a PickerModel> {
    providers
        .iter()
        .flat_map(|p| &p.models)
        .find(|m| m.is(selection))
}

/// The models a rail tab lists, filtered by a search across every provider.
pub fn visible_models<'a>(
    providers: &'a [PickerProvider],
    prefs: &ProviderModelPrefs,
    tab: &str,
    query: &str,
) -> Vec<&'a PickerModel> {
    let query = query.trim().to_lowercase();
    let all = providers
        .iter()
        .flat_map(|p| &p.models)
        .filter(|m| !m.hidden);
    if !query.is_empty() {
        let provider_label = |m: &PickerModel| {
            providers
                .iter()
                .find(|p| p.instance_id == m.instance_id)
                .map(|p| p.label.to_lowercase())
                .unwrap_or_default()
        };
        return all
            .filter(|m| {
                m.name.to_lowercase().contains(&query)
                    || m.slug.to_lowercase().contains(&query)
                    || provider_label(m).contains(&query)
            })
            .collect();
    }
    if tab == FAVORITES_TAB {
        return all
            .filter(|m| prefs.is_favorite(&m.instance_id, &m.slug))
            .collect();
    }
    all.filter(|m| m.instance_id == tab).collect()
}

impl P0App {
    pub fn toggle_model_picker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.set_model_picker_open(!self.model_picker.open, window, cx);
    }

    /// The pill opens on mouse down, in the same dispatch as the popup's outside-click close,
    /// so it passes the state it rendered with instead of toggling twice.
    pub fn set_model_picker_open(
        &mut self,
        open: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.model_picker.open == open {
            return;
        }
        self.model_picker.open = open;
        if open {
            self.model_picker.reset_view();
            let placeholder = self.i18n.tr("Search models...").to_owned();
            let input = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
            let sub = cx.subscribe_in(&input, window, |this, _, event: &InputEvent, window, cx| {
                match event {
                    InputEvent::Change => cx.notify(),
                    InputEvent::PressEnter { .. } => this.pick_first_match(window, cx),
                    _ => {}
                }
            });
            window.focus(&gpui_kit::Focusable::focus_handle(&input, cx), cx);
            self.model_picker.search = Some((input, sub));
        } else {
            // The popover is still drawn while it fades out, so its state stays until then.
            self.model_picker.permissions_open = None;
            self.model_picker.option_open = None;
            self.focus_composer_input(window, cx);
        }
        cx.notify();
    }

    fn picker_query(&self, cx: &Context<Self>) -> String {
        self.model_picker
            .search
            .as_ref()
            .map(|(input, _)| input.read(cx).value().to_string())
            .unwrap_or_default()
    }

    fn picker_prefs(&self) -> ProviderModelPrefs {
        ProviderModelPrefs::from_settings(&self.bridge().server_settings().unwrap_or(Value::Null))
    }

    fn pick_first_match(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let prefs = self.picker_prefs();
        let config = self.bridge().server_config_for(self.composer_env());
        let providers = picker_providers(config.as_ref().map_or(&[], |c| &c.providers), &prefs);
        let tab = self.model_picker.tab.clone().unwrap_or_default();
        let query = self.picker_query(cx);
        if let Some(model) = visible_models(&providers, &prefs, &tab, &query).first() {
            let selection = model.selection();
            self.pick_model(selection, cx);
            self.model_picker.search = None;
            self.focus_composer_input(window, cx);
        }
    }

    fn toggle_favorite(&mut self, instance_id: String, slug: String, favorite: bool) {
        // Favorites are settings of this machine's server; the models shown may be another's.
        if !self.composer_env().is_local() {
            return;
        }
        self.bridge().update_settings(json!({
            "setModelFavorites": [{"provider": instance_id, "model": slug, "favorite": favorite}]
        }));
    }
}

/// Colors and geometry shared by the picker's columns.
struct Look<'a> {
    palette: &'a AppPalette,
    colors: &'a ComposerColors,
    /// `border-border/70`.
    rule: Hsla,
    /// `hover:bg-foreground/[0.09]`.
    row_hover: Hsla,
    /// `bg-muted/40`.
    column_bg: Hsla,
}

impl Look<'_> {
    /// The web's `COLUMN_ROW` / list row: a 32px row that fills on hover.
    fn row(&self, id: impl Into<ElementId>) -> Stateful<Div> {
        div()
            .id(id)
            .flex_none()
            .w_full()
            .h(px(ROW_HEIGHT))
            .px(px(8.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .rounded(px(tokens::RADIUS_SM))
            .cursor_pointer()
            .text_size(px(tokens::TEXT_SM.size))
            .text_color(self.palette.foreground)
            .hover(|s| s.bg(self.row_hover))
    }

    /// A column's header: label (and a right-aligned note) over a rule.
    fn header(&self, left: impl IntoElement, right: Option<String>) -> impl IntoElement {
        div().flex_none().px(px(12.0)).pt(px(10.0)).child(
            div()
                .h(px(33.0))
                .pb(px(6.0))
                .flex()
                .items_center()
                .gap(px(8.0))
                .border_b_1()
                .border_color(self.rule)
                .text_size(px(tokens::TEXT_SM.size))
                .child(left)
                .when_some(right, |d, note| {
                    d.child(
                        div()
                            .ml_auto()
                            .min_w_0()
                            .truncate()
                            .text_size(px(tokens::TEXT_XS.size))
                            .text_color(self.palette.muted_foreground)
                            .child(SharedString::from(note)),
                    )
                }),
        )
    }
}

/// The models a tab lists, favorites first, with older models behind a "Show more" row.
/// The `bool` is whether that row expands (`Some(true)`) or collapses the older models.
fn tab_rows<'a>(
    mut models: Vec<&'a PickerModel>,
    prefs: &ProviderModelPrefs,
    provider_tab: bool,
    selection: Option<&ModelSelection>,
    expanded: bool,
) -> (Vec<&'a PickerModel>, Option<bool>) {
    if !provider_tab {
        return (models, None);
    }
    let favorite = |m: &PickerModel| prefs.is_favorite(&m.instance_id, &m.slug);
    models.sort_by_key(|m| !favorite(m));
    let is_old = |m: &PickerModel| m.legacy && !favorite(m);
    if !models.iter().any(|m| is_old(m)) {
        return (models, None);
    }
    let open = expanded || selection.is_some_and(|s| models.iter().any(|m| is_old(m) && m.is(s)));
    if !open {
        models.retain(|m| !is_old(m));
    }
    (models, Some(open))
}

/// The popover above the model pill. `selection` is the composer's current model.
#[allow(clippy::too_many_arguments)]
pub fn render_popover(
    app: &P0App,
    providers: &[PickerProvider],
    prefs: &ProviderModelPrefs,
    selection: Option<&ModelSelection>,
    runtime_mode: RuntimeMode,
    palette: &AppPalette,
    colors: &ComposerColors,
    cx: &mut Context<P0App>,
) -> impl IntoElement {
    let i18n = app.i18n();
    let look = Look {
        palette,
        colors,
        rule: palette.border.opacity(0.7),
        row_hover: palette.foreground.opacity(0.09),
        column_bg: colors.muted.opacity(0.4),
    };
    let current = selection.and_then(|s| find_model(providers, s));
    let tab = app.model_picker.tab.clone().unwrap_or_else(|| {
        current
            .map(|m| m.instance_id.clone())
            .or_else(|| providers.first().map(|p| p.instance_id.clone()))
            .unwrap_or_default()
    });
    let query = app.picker_query(cx);
    let searching = !query.trim().is_empty();
    let (models, legacy_row) = tab_rows(
        visible_models(providers, prefs, &tab, &query),
        prefs,
        !searching && tab != FAVORITES_TAB,
        selection,
        app.model_picker.legacy_open,
    );

    // Provider rail: Favorites, a rule, then one logo per provider.
    let rail_button = |id: SharedString, selected: bool| {
        div()
            .id(id)
            .relative()
            .w_full()
            .h(px(RAIL_WIDTH - 8.0))
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(tokens::RADIUS_MD))
            .cursor_pointer()
            .hover(|s| s.bg(palette.foreground.opacity(0.1)))
            .when(selected, |d| {
                d.child(
                    div()
                        .absolute()
                        .right(px(0.0))
                        .top(px((RAIL_WIDTH - 8.0 - 20.0) / 2.0))
                        .w(px(3.0))
                        .h(px(20.0))
                        .rounded_full()
                        .bg(palette.primary),
                )
            })
    };
    let mut rail = div()
        .flex_none()
        .w(px(RAIL_WIDTH))
        .bg(colors.muted.opacity(0.3))
        .flex()
        .flex_col()
        .gap(px(4.0))
        .p(px(4.0))
        .child(
            rail_button(FAVORITES_TAB.into(), tab == FAVORITES_TAB && !searching)
                .on_click(cx.listener(|this, _, _, cx| {
                    this.model_picker.tab = Some(FAVORITES_TAB.to_owned());
                    cx.notify();
                }))
                .child(icon("icons/star-fill.svg", 20.0, palette.foreground)),
        )
        .child(div().border_b_1().border_color(look.rule));
    for p in providers {
        let id = p.instance_id.clone();
        rail = rail.child(
            rail_button(
                SharedString::from(format!("picker-rail-{id}")),
                tab == id && !searching,
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                this.model_picker.tab = Some(id.clone());
                cx.notify();
            }))
            .child(provider_icon(&p.driver, &p.label, 20.0, palette)),
        );
    }

    // Search row (its rule takes the ring color while the box has focus) and the model list.
    let search = app
        .model_picker
        .search
        .as_ref()
        .map(|(input, _)| input.clone());
    let search_row = div().flex_none().px(px(12.0)).pt(px(10.0)).child(
        div()
            .h(px(33.0))
            .pb(px(6.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .border_b_1()
            .border_color(palette.primary_accent)
            .child(icon(
                "icons/search.svg",
                16.0,
                palette.muted_foreground.opacity(0.55),
            ))
            .when_some(search, |d, input| {
                d.child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .text_size(px(tokens::TEXT_SM.size))
                        .child(Input::new(&input).appearance(false).px(px(0.0)).py(px(0.0))),
                )
            }),
    );
    let mut list = div()
        .id("model-picker-list")
        .flex_1()
        .min_h_0()
        .overflow_y_scroll()
        .pl(px(8.0))
        .pr(px(4.0))
        .pt(px(10.0))
        .pb(px(6.0))
        .flex()
        .flex_col()
        .gap(px(2.0));
    if models.is_empty() {
        list = list.child(
            div()
                .px(px(8.0))
                .h(px(ROW_HEIGHT))
                .flex()
                .items_center()
                .text_size(px(tokens::TEXT_SM.size))
                .text_color(palette.muted_foreground)
                .child(SharedString::from(i18n.tr("No models found").to_owned())),
        );
    }
    for model in models {
        let selected = selection.is_some_and(|s| model.is(s));
        let favorite = prefs.is_favorite(&model.instance_id, &model.slug);
        let provider_label = providers
            .iter()
            .find(|p| p.instance_id == model.instance_id)
            .map(|p| p.label.as_str())
            .unwrap_or_default();
        let group = SharedString::from(format!("model-row-{}-{}", model.instance_id, model.slug));
        let pick = model.selection();
        let (fav_inst, fav_slug) = (model.instance_id.clone(), model.slug.clone());
        let star_color = if favorite {
            palette.warning
        } else {
            palette.muted_foreground
        };
        list = list.child(
            look.row(group.clone())
                .group(group.clone())
                .when(selected, |d| d.bg(look.row_hover))
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.pick_model(pick.clone(), cx);
                    this.model_picker.search = None;
                    this.focus_composer_input(window, cx);
                }))
                .child(div().opacity(0.62).child(provider_icon(
                    &model.driver,
                    provider_label,
                    16.0,
                    palette,
                )))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .items_center()
                        .gap(px(8.0))
                        .child(
                            div()
                                .min_w_0()
                                .truncate()
                                .child(SharedString::from(model.display_name.clone())),
                        )
                        .when(selected, |d| {
                            d.child(icon("icons/check.svg", 14.0, palette.foreground))
                        })
                        .when_some(model.sub_provider.clone(), |d, sub| {
                            d.child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .text_size(px(tokens::TEXT_XS.size))
                                    .text_color(palette.muted_foreground.opacity(0.7))
                                    .child(SharedString::from(sub)),
                            )
                        }),
                )
                .child(
                    div()
                        .id(SharedString::from(format!("{group}-star")))
                        .flex_none()
                        .size(px(24.0))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(px(tokens::RADIUS_MD))
                        .when(!favorite && !selected, |d| d.opacity(0.0))
                        .group_hover(group.clone(), |s| s.opacity(1.0))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            cx.stop_propagation();
                            this.toggle_favorite(fav_inst.clone(), fav_slug.clone(), !favorite);
                        }))
                        .child(icon(
                            if favorite {
                                "icons/star-fill.svg"
                            } else {
                                "icons/star.svg"
                            },
                            12.0,
                            star_color,
                        )),
                ),
        );
    }
    if let Some(open) = legacy_row {
        let label = if open {
            i18n.tr("Show less")
        } else {
            i18n.tr("Show more")
        };
        list = list.child(
            look.row("model-picker-legacy")
                .text_color(palette.muted_foreground)
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.model_picker.legacy_open = !open;
                    cx.notify();
                }))
                .child(SharedString::from(label.to_owned())),
        );
    }
    let list_column = div()
        .w(px(LIST_WIDTH))
        .flex_none()
        .flex()
        .flex_col()
        .bg(look.column_bg)
        .border_l_1()
        .border_color(look.rule)
        .child(search_row)
        .child(list);

    let mut body = div()
        .h(px(BODY_HEIGHT))
        .flex()
        .child(rail)
        .child(list_column);
    if let Some(model) = current {
        body = body.child(effort_column(
            model,
            selection,
            app.model_picker.option_open.as_deref(),
            &look,
            i18n,
            cx,
        ));
    }

    // Footer: speed segments, and the permissions menu at the end (`ComposerPickerFooter`).
    let mut footer = div()
        .flex()
        .flex_wrap()
        .items_center()
        .gap(px(8.0))
        .border_t_1()
        .border_color(look.rule)
        .bg(look.column_bg)
        .px(px(12.0))
        .py(px(8.0));
    if let (Some(model), Some(sel)) = (current, selection)
        && let Some(speed) = model.speed()
    {
        footer = footer.child(speed_segments(model, speed, sel, &look, i18n, cx));
    }
    footer = footer.child(permissions_trigger(
        app,
        runtime_mode,
        true,
        palette,
        colors,
        cx,
    ));

    let interactive = app.model_picker.open;
    let popup = div()
        .id("model-picker-menu")
        .when(interactive, |d| d.occlude())
        .flex()
        .flex_col()
        .overflow_hidden()
        .rounded(px(tokens::RADIUS_LG))
        .bg(colors.popover)
        .border_1()
        .border_color(palette.border)
        .shadow(popup_shadow(palette.dark))
        .when(interactive, |d| {
            d.on_mouse_down_out(
                cx.listener(|this, _, window, cx| this.set_model_picker_open(false, window, cx)),
            )
        })
        .child(body)
        .child(footer);

    // Right-aligned with the pill, which is how the web's popup lands in the composer.
    // The web's popover: a 150ms fade in and out (its slight scale needs a transform GPUI lacks).
    let fade = app.motion.picker;
    // The shadow lags, or it would show through the surface.
    let mut shadows = popup_shadow(palette.dark);
    for shadow in &mut shadows {
        shadow.color.a *= fade * fade;
    }
    let popup = popup.opacity(fade).shadow(shadows);

    div().absolute().top_0().right_0().child(deferred(
        anchored()
            .anchor(Anchor::BottomRight)
            .offset(point(px(0.0), px(-4.0)))
            .snap_to_window_with_margin(px(8.0))
            .child(popup),
    ))
}

/// `shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)]`, `80%` and 18/44 in dark.
pub fn popup_shadow(dark: bool) -> Vec<BoxShadow> {
    let (y, blur, alpha) = if dark {
        (18.0, 44.0, 0.8)
    } else {
        (16.0, 40.0, 0.55)
    };
    vec![BoxShadow {
        color: hsla(0.0, 0.0, 0.0, alpha),
        offset: point(px(0.0), px(y)),
        blur_radius: px(blur),
        spread_radius: px(-18.0),
        inset: false,
    }]
}

/// The access-mode button: icon, label and a chevron that opens the permissions menu.
pub fn permissions_trigger(
    app: &P0App,
    mode: RuntimeMode,
    in_picker: bool,
    palette: &AppPalette,
    colors: &ComposerColors,
    cx: &mut Context<P0App>,
) -> impl IntoElement {
    let open = app.model_picker.permissions_open == Some(in_picker);
    div()
        .relative()
        .when(in_picker, |d| d.ml_auto())
        .child(
            div()
                .id(if in_picker {
                    "picker-permissions"
                } else {
                    "composer-runtime-mode-btn"
                })
                .flex()
                .items_center()
                .gap(px(6.0))
                .h(px(28.0))
                .px(px(8.0))
                .rounded(px(tokens::RADIUS_MD))
                .cursor_pointer()
                .text_size(px(tokens::TEXT_XS.size))
                .text_color(palette.muted_foreground)
                .hover(|s| {
                    s.bg(palette.foreground.opacity(0.09))
                        .text_color(palette.foreground)
                })
                .when(open, |d| d.text_color(palette.foreground))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, _, _, cx| {
                        this.model_picker.permissions_open = (!open).then_some(in_picker);
                        this.model_picker.permissions_preview = None;
                        cx.notify();
                    }),
                )
                .child(icon(
                    runtime_mode_icon(mode),
                    14.0,
                    palette.muted_foreground,
                ))
                .child(SharedString::from(runtime_mode_label(mode, app.i18n())))
                .child(icon("icons/chevron-up.svg", 12.0, palette.muted_foreground)),
        )
        .when(open, |d| {
            d.child(permissions_menu(app, mode, palette, colors, cx))
        })
}

/// `ComposerPermissionsSection`: a row of mode icons, with the hovered mode described below.
fn permissions_menu(
    app: &P0App,
    mode: RuntimeMode,
    palette: &AppPalette,
    colors: &ComposerColors,
    cx: &mut Context<P0App>,
) -> impl IntoElement {
    let i18n = app.i18n();
    let shown = app.model_picker.permissions_preview.unwrap_or(mode);
    let mut segments = div()
        .flex()
        .p(px(2.0))
        .rounded(px(tokens::RADIUS_LG))
        .bg(colors.input.opacity(0.4));
    for (ix, option) in RUNTIME_MODES.into_iter().enumerate() {
        let on = option == mode;
        segments = segments.child(
            div()
                .id(("permission", ix))
                .flex_1()
                .h(px(24.0))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(tokens::RADIUS_MD))
                .cursor_pointer()
                .when(on, |d| d.bg(colors.input.opacity(0.72)))
                .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                    this.model_picker.permissions_preview = hovered.then_some(option);
                    cx.notify();
                }))
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.set_runtime_mode(option, cx);
                    this.model_picker.permissions_open = None;
                    cx.notify();
                }))
                .child(icon(
                    runtime_mode_icon(option),
                    14.0,
                    if on {
                        palette.foreground
                    } else {
                        palette.muted_foreground
                    },
                )),
        );
    }
    let menu = div()
        .id("permissions-menu")
        .occlude()
        .w(px(288.0))
        .flex()
        .flex_col()
        .gap(px(6.0))
        .px(px(8.0))
        .py(px(6.0))
        .rounded(px(tokens::RADIUS_LG))
        .bg(colors.popover)
        .border_1()
        .border_color(palette.border)
        .shadow(popup_shadow(palette.dark))
        .on_mouse_down_out(cx.listener(|this, _, _, cx| {
            this.model_picker.permissions_open = None;
            cx.notify();
        }))
        .child(
            div()
                .text_size(px(tokens::TEXT_XS.size))
                .font_weight(FontWeight::MEDIUM)
                .text_color(palette.muted_foreground)
                .child(SharedString::from(i18n.tr("Permissions").to_owned())),
        )
        .child(segments)
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(2.0))
                .child(
                    div()
                        .text_size(px(tokens::TEXT_SM.size))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(palette.foreground)
                        .child(SharedString::from(runtime_mode_label(shown, i18n))),
                )
                .child(
                    div()
                        .text_size(px(tokens::TEXT_XS.size))
                        .text_color(palette.muted_foreground)
                        .child(SharedString::from(runtime_mode_description(shown, i18n))),
                ),
        );
    div().absolute().top_0().right_0().child(deferred(
        anchored()
            .anchor(Anchor::BottomRight)
            .offset(point(px(0.0), px(-4.0)))
            .snap_to_window_with_margin(px(8.0))
            .child(menu),
    ))
}

/// A select option's choices, over its row with the current one checked.
fn option_menu(
    base: &ModelSelection,
    option: &OptionDescriptor,
    choices: &[OptionChoice],
    current: Option<&str>,
    look: &Look,
    cx: &mut Context<P0App>,
) -> impl IntoElement + use<> {
    let palette = look.palette;
    let mut menu = div()
        .id("model-option-menu")
        .occlude()
        .w(px(EFFORT_WIDTH - 16.0))
        .max_h(px(BODY_HEIGHT - 80.0))
        .overflow_y_scroll()
        .flex()
        .flex_col()
        .p(px(4.0))
        .rounded(px(tokens::RADIUS_LG))
        .bg(look.colors.popover)
        .border_1()
        .border_color(palette.border)
        .shadow(popup_shadow(palette.dark))
        .on_mouse_down_out(cx.listener(|this, _, _, cx| {
            this.model_picker.option_open = None;
            cx.notify();
        }));
    for choice in choices {
        let next = with_option(base, &option.id, Value::String(choice.id.clone()));
        menu = menu.child(
            look.row(SharedString::from(format!("choice-{}", choice.id)))
                .on_click(cx.listener(move |this, _, _, cx| {
                    cx.stop_propagation();
                    this.pick_model(next.clone(), cx);
                }))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .truncate()
                        .child(SharedString::from(choice.label.clone())),
                )
                .when(current == Some(choice.id.as_str()), |row| {
                    row.child(icon("icons/check.svg", 14.0, palette.foreground))
                }),
        );
    }
    div().absolute().top_0().right_0().child(deferred(
        anchored()
            .anchor(Anchor::BottomRight)
            .snap_to_window_with_margin(px(8.0))
            .child(menu),
    ))
}

fn effort_column(
    model: &PickerModel,
    selection: Option<&ModelSelection>,
    option_open: Option<&str>,
    look: &Look,
    i18n: &p0_i18n::Catalog,
    cx: &mut Context<P0App>,
) -> impl IntoElement {
    let palette = look.palette;
    let effort = model.effort();
    let heading = effort
        .map(|d| d.label.clone())
        .unwrap_or_else(|| i18n.tr("Effort").to_owned());
    let mut rows = div()
        .id("model-picker-effort")
        .flex_1()
        .min_h_0()
        .overflow_y_scroll()
        .px(px(8.0))
        .pt(px(10.0))
        .pb(px(6.0))
        .flex()
        .flex_col()
        .gap(px(2.0));
    match effort.map(|d| (d, &d.kind)) {
        Some((d, OptionKind::Select(choices))) => {
            let value = d.value(selection);
            for choice in choices {
                let selected = value.as_ref().and_then(Value::as_str) == Some(choice.id.as_str());
                let base = selection.cloned().unwrap_or_else(|| model.selection());
                let next = with_option(&base, &d.id, Value::String(choice.id.clone()));
                rows = rows.child(
                    look.row(SharedString::from(format!("effort-{}", choice.id)))
                        .on_click(
                            cx.listener(move |this, _, _, cx| this.pick_model(next.clone(), cx)),
                        )
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .child(SharedString::from(choice.label.clone())),
                        )
                        .map(|row| {
                            if selected {
                                row.child(icon("icons/check.svg", 14.0, palette.foreground))
                            } else if choice.is_default {
                                row.child(
                                    div()
                                        .text_size(px(tokens::TEXT_XS.size))
                                        .text_color(palette.muted_foreground.opacity(0.7))
                                        .child(SharedString::from(i18n.tr("Default").to_owned())),
                                )
                            } else {
                                row
                            }
                        }),
                );
            }
        }
        _ => {
            rows = rows.child(
                div()
                    .h(px(ROW_HEIGHT))
                    .px(px(8.0))
                    .flex()
                    .items_center()
                    .text_size(px(tokens::TEXT_SM.size))
                    .text_color(palette.muted_foreground)
                    .child(SharedString::from(i18n.tr("No effort levels").to_owned())),
            );
        }
    }
    // The model's other options, one row each under a rule: a select names its current value
    // and opens its choices in a popover, a boolean flips.
    let others: Vec<&OptionDescriptor> = model.column_options().collect();
    if !others.is_empty() {
        let mut group = div()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .mt(px(4.0))
            .pt(px(4.0))
            .border_t_1()
            .border_color(look.rule);
        for d in others {
            let base = selection.cloned().unwrap_or_else(|| model.selection());
            let value = d.value(selection);
            let current = value.as_ref().and_then(Value::as_str);
            let mut shown = String::new();
            let mut menu = None;
            let trailing = match &d.kind {
                OptionKind::Select(choices) => {
                    shown = choices
                        .iter()
                        .find(|c| Some(c.id.as_str()) == current)
                        .map(|c| c.label.clone())
                        .unwrap_or_default();
                    if option_open == Some(d.id.as_str()) {
                        menu = Some(option_menu(&base, d, choices, current, look, cx));
                    }
                    icon("icons/chevron-right.svg", 14.0, palette.muted_foreground)
                        .into_any_element()
                }
                OptionKind::Boolean => {
                    switch(value == Some(Value::Bool(true)), palette).into_any_element()
                }
            };
            let id = d.id.clone();
            let flipped = matches!(d.kind, OptionKind::Boolean)
                .then(|| with_option(&base, &d.id, Value::Bool(value != Some(Value::Bool(true)))));
            group = group.child(
                look.row(SharedString::from(format!("option-{}", d.id)))
                    .relative()
                    .h_auto()
                    .py(px(4.0))
                    .on_click(cx.listener(move |this, _, _, cx| match &flipped {
                        Some(next) => this.pick_model(next.clone(), cx),
                        None => {
                            let open = &mut this.model_picker.option_open;
                            *open = (open.as_deref() != Some(id.as_str())).then(|| id.clone());
                            cx.notify();
                        }
                    }))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .child(
                                div()
                                    .truncate()
                                    .text_size(px(tokens::TEXT_XS.size))
                                    .line_height(px(tokens::TEXT_XS.line_height))
                                    .text_color(palette.muted_foreground)
                                    .child(SharedString::from(d.label.clone())),
                            )
                            .when(!shown.is_empty(), |c| {
                                c.child(
                                    div()
                                        .truncate()
                                        .line_height(px(tokens::TEXT_SM.line_height))
                                        .child(SharedString::from(shown.clone())),
                                )
                            }),
                    )
                    .child(trailing)
                    .children(menu),
            );
        }
        rows = rows.child(group);
    }
    div()
        .w(px(EFFORT_WIDTH))
        .flex_none()
        .flex()
        .flex_col()
        .bg(look.column_bg)
        .border_l_1()
        .border_color(look.rule)
        .child(
            look.header(
                div()
                    .text_color(palette.muted_foreground)
                    .child(SharedString::from(heading)),
                Some(model.short_name.clone()),
            ),
        )
        .child(rows)
}

/// A 28x16 switch like the web's `Switch` (small).
fn switch(on: bool, palette: &AppPalette) -> impl IntoElement {
    div()
        .flex_none()
        .w(px(28.0))
        .h(px(16.0))
        .p(px(2.0))
        .rounded_full()
        .flex()
        .when(on, |d| d.justify_end().bg(palette.primary))
        .when(!on, |d| d.bg(palette.foreground.opacity(0.2)))
        .child(div().size(px(12.0)).rounded_full().bg(gpui_kit::white()))
}

fn speed_segments(
    model: &PickerModel,
    speed: &OptionDescriptor,
    selection: &ModelSelection,
    look: &Look,
    i18n: &p0_i18n::Catalog,
    cx: &mut Context<P0App>,
) -> impl IntoElement {
    let (palette, colors) = (look.palette, look.colors);
    let fast = model.is_fast(Some(selection));
    let choices: Vec<(String, Value, bool)> = match &speed.kind {
        OptionKind::Select(choices) => {
            let value = speed.value(Some(selection));
            choices
                .iter()
                .map(|c| {
                    let on = value.as_ref().and_then(Value::as_str) == Some(c.id.as_str());
                    (c.label.clone(), Value::String(c.id.clone()), on)
                })
                .collect()
        }
        OptionKind::Boolean => vec![
            (i18n.tr("Standard").to_owned(), Value::Bool(false), !fast),
            (i18n.tr("Fast").to_owned(), Value::Bool(true), fast),
        ],
    };
    let mut group = div()
        .flex()
        .p(px(2.0))
        .rounded(px(tokens::RADIUS_LG))
        .bg(colors.input.opacity(0.4));
    for (ix, (label, value, on)) in choices.into_iter().enumerate() {
        let next = with_option(selection, &speed.id, value.clone());
        let is_fast = value == Value::Bool(true) || value.as_str() == Some("priority");
        group = group.child(
            div()
                .id(("speed", ix))
                .h(px(24.0))
                .px(px(8.0))
                .flex()
                .items_center()
                .gap(px(4.0))
                .rounded(px(tokens::RADIUS_MD))
                .cursor_pointer()
                .text_size(px(tokens::TEXT_XS.size))
                .text_color(if on {
                    palette.foreground
                } else {
                    palette.muted_foreground
                })
                .when(on, |d| d.bg(colors.input.opacity(0.72)))
                .hover(|s| s.text_color(palette.foreground))
                .on_click(cx.listener(move |this, _, _, cx| this.pick_model(next.clone(), cx)))
                .when(is_fast, |d| {
                    d.child(icon(
                        "icons/zap.svg",
                        12.0,
                        if on {
                            palette.warning
                        } else {
                            palette.muted_foreground
                        },
                    ))
                })
                .child(SharedString::from(label)),
        );
    }
    group
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> Vec<ServerProvider> {
        serde_json::from_value(json!(
            [
                {
                    "instanceId": "codex", "driver": "codex", "displayName": "Codex",
                    "enabled": true, "installed": true, "status": "ready",
                    "models": [
                        {"slug": "gpt-6.2-astra", "name": "GPT-6.2-Astra", "shortName": "6.2 Astra",
                         "capabilities": {"optionDescriptors": [
                            {"id": "reasoningEffort", "label": "Reasoning", "type": "select",
                             "options": [{"id": "low", "label": "Low", "isDefault": true},
                                         {"id": "medium", "label": "Medium"}]},
                            {"id": "serviceTier", "label": "Service Tier", "type": "select",
                             "options": [{"id": "default", "label": "Standard", "isDefault": true},
                                         {"id": "priority", "label": "Fast"}]}
                         ]}},
                        {"slug": "gpt-4", "name": "GPT-4"}
                    ]
                },
                {
                    "instanceId": "off", "driver": "pi", "enabled": false, "status": "ready",
                    "models": [{"slug": "x", "name": "X"}]
                }
            ]
        ))
        .unwrap()
    }

    fn prefs() -> ProviderModelPrefs {
        ProviderModelPrefs::from_settings(&json!({
            "favorites": [{"provider": "codex", "model": "gpt-6.2-astra"}],
            "providerModelPreferences": {"codex": {"hiddenModels": ["gpt-4"]}}
        }))
    }

    #[test]
    fn hides_models_and_disabled_providers() {
        let providers = picker_providers(&config(), &prefs());
        assert_eq!(providers.len(), 1);
        assert_eq!(providers[0].models.len(), 2);
        assert!(providers[0].models[1].hidden);
        assert!(find_model(&providers, &providers[0].models[1].selection()).is_some());
        assert_eq!(visible_models(&providers, &prefs(), "codex", "").len(), 1);
        let favs = visible_models(&providers, &prefs(), FAVORITES_TAB, "");
        assert_eq!(favs.len(), 1);
        assert_eq!(
            visible_models(&providers, &prefs(), "codex", "zzz").len(),
            0
        );
        assert_eq!(visible_models(&providers, &prefs(), "x", "astra").len(), 1);
    }

    #[test]
    fn trigger_label_uses_the_chosen_effort() {
        let providers = picker_providers(&config(), &prefs());
        let model = &providers[0].models[0];
        let sel = model.selection();
        assert_eq!(
            model.trigger_parts(Some(&sel)),
            ("6.2 Astra".into(), Some("Low".into()))
        );
        let sel = with_option(&sel, "reasoningEffort", json!("medium"));
        assert_eq!(model.trigger_parts(Some(&sel)).1.as_deref(), Some("Medium"));
        assert!(!model.is_fast(Some(&sel)));
        let sel = with_option(&sel, "serviceTier", json!("priority"));
        assert!(model.is_fast(Some(&sel)));
        assert_eq!(sel.options.as_ref().unwrap().as_array().unwrap().len(), 2);
    }
}
