//! What the user answers: approvals inline in the feed (`runtime-request.respond` with a
//! decision), questions in a drawer above the composer (`runtime-request.respond` with answers)
//! and secret requests (`secrets.answerRequest`).
//!
//! Secret values are read out of their inputs only on Save, held in `Zeroizing` buffers until the
//! request is built, and never logged. The inputs are cleared right after Save.

use p0_client::EnvKey;
use std::collections::{BTreeMap, HashMap, HashSet};

use gpui_kit::component::Disableable as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Input, InputState};
use gpui_kit::{
    AnyElement, AppContext as _, Context, Entity, FontWeight, InteractiveElement as _, IntoElement,
    ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _, Window, div,
    px, svg,
};
use p0_client::ThreadState;
use p0_client::user_input::{
    DraftAnswer, build_answers, is_option_selected, option_value, set_custom, toggle_option,
};
use p0_protocol::{
    ApprovalDecision, ApprovalOption, ProjectedTurnItem, ProviderRequestKind, SecretRequestAnswer,
    SecretRequestStatus, TurnItem, UserInputQuestion,
};
use zeroize::Zeroizing;

use crate::app::P0App;
use crate::composer::ComposerColors;
use crate::md_view::{BODY_LINE, BODY_SIZE};
use crate::theme::AppPalette;
use crate::work_rows::{WorkLine, icon_slot, work_line};

/// `SecretRequestCard`'s frame: `rounded-xl border border-border/60 bg-card p-4 gap-3`.
fn request_card(palette: &AppPalette) -> gpui_kit::Div {
    div()
        .w_full()
        .p(px(16.0))
        .rounded(px(p0_theme::RADIUS_XL))
        .bg(palette.card)
        .border_1()
        .border_color(palette.border.opacity(0.6))
        .flex()
        .flex_col()
        .gap(px(12.0))
        .text_size(px(p0_theme::TEXT_SM.size))
        .line_height(px(p0_theme::TEXT_SM.line_height))
}

/// `InlineButton`: a bare word that is a button.
fn inline_button(
    id: SharedString,
    label: String,
    strong: bool,
    palette: &AppPalette,
) -> gpui_kit::Stateful<gpui_kit::Div> {
    let fg = palette.foreground;
    div()
        .id(id)
        .cursor_pointer()
        .font_weight(FontWeight::MEDIUM)
        .text_color(if strong { fg } else { palette.muted_foreground })
        .hover(move |s| s.text_color(fg).underline())
        .child(SharedString::from(label))
}

/// A question option's radio, or checkbox when several can be picked.
pub(crate) fn option_mark(multi: bool, selected: bool, palette: &AppPalette) -> gpui_kit::Div {
    let mut mark = div()
        .flex_none()
        .size(px(16.0))
        .mt(px(2.0))
        .flex()
        .items_center()
        .justify_center()
        .border_1()
        .border_color(palette.foreground.opacity(0.55))
        .bg(palette.background);
    mark = if multi {
        mark.rounded(px(p0_theme::RADIUS_SM))
    } else {
        mark.rounded_full()
    };
    if !selected {
        return mark;
    }
    mark = mark.border_color(palette.primary).bg(palette.primary);
    if multi {
        mark.child(
            svg()
                .path("icons/check.svg")
                .size(px(12.0))
                .text_color(palette.primary_foreground),
        )
    } else {
        mark.child(
            div()
                .size(px(6.0))
                .rounded_full()
                .bg(palette.primary_foreground),
        )
    }
}

/// The web app's options when the provider offers none (`ComposerPendingApprovalActions.tsx`).
pub fn default_approval_options() -> Vec<ApprovalOption> {
    [
        (ApprovalDecision::Cancel, "Cancel"),
        (ApprovalDecision::Decline, "Decline"),
        (
            ApprovalDecision::AcceptForSession,
            "Always allow this session",
        ),
        (ApprovalDecision::Accept, "Approve"),
    ]
    .into_iter()
    .map(|(decision, label)| ApprovalOption {
        decision,
        label: label.to_owned(),
        warning: None,
    })
    .collect()
}

pub struct SecretForm {
    /// `(field name, input)`; a card without `fields` has one input named `""`.
    inputs: Vec<(String, Entity<InputState>)>,
}

#[derive(Default)]
pub struct CardForms {
    secret: HashMap<String, SecretForm>,
    drafts: HashMap<String, BTreeMap<String, DraftAnswer>>,
    text_inputs: HashMap<(String, String), Entity<InputState>>,
    /// Requests answered from here whose resolution has not arrived yet.
    answered: HashSet<String>,
}

fn is_pending(thread: &ThreadState, request_id: &str) -> bool {
    thread
        .pending_approvals()
        .iter()
        .any(|r| r.id == request_id)
}

impl CardForms {
    /// Drops form state for requests that are no longer open.
    pub fn retain_pending(&mut self, thread: &ThreadState) {
        let pending: HashSet<&str> = thread
            .pending_approvals()
            .iter()
            .map(|r| r.id.as_str())
            .collect();
        let open_secrets: HashSet<&str> = thread
            .projection
            .iter()
            .flat_map(|p| &p.visible_turn_items)
            .filter_map(|row| match &row.item {
                TurnItem::SecretRequest {
                    id,
                    secret_status: SecretRequestStatus::Pending,
                    ..
                } => Some(id.as_str()),
                _ => None,
            })
            .collect();
        self.drafts.retain(|rid, _| pending.contains(rid.as_str()));
        self.text_inputs
            .retain(|(rid, _), _| pending.contains(rid.as_str()));
        self.secret
            .retain(|id, _| open_secrets.contains(id.as_str()));
        self.answered
            .retain(|id| pending.contains(id.as_str()) || open_secrets.contains(id.as_str()));
    }

    /// Part of a card's row signature: what changes its height besides the item itself.
    pub fn signature(&self, item: &TurnItem, thread: &ThreadState) -> u64 {
        match item {
            TurnItem::ApprovalRequest { request_id, .. }
            | TurnItem::UserInputRequest { request_id, .. } => {
                u64::from(is_pending(thread, request_id))
                    | (u64::from(self.answered.contains(request_id)) << 1)
            }
            TurnItem::SecretRequest { id, .. } => u64::from(self.answered.contains(id)) << 1,
            _ => 0,
        }
    }
}

impl P0App {
    pub(crate) fn render_card(
        &mut self,
        row: &ProjectedTurnItem,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let thread_id = self.thread.thread_id.clone().unwrap_or_default();
        let env = self.selected_env.clone();
        match &row.item {
            TurnItem::ApprovalRequest { .. } => self.render_approval(row, palette, cx),
            // Answered in the drawer above the composer; the feed keeps the record.
            TurnItem::UserInputRequest { questions, .. } => {
                let id = row.source_item_id.clone();
                let expanded = self.expanded_items.contains(&id);
                let mut line = WorkLine::new(
                    "message-circle",
                    self.i18n.tr("Input requested").to_owned(),
                    palette,
                );
                line.expanded = Some(expanded);
                line.show_chevron = false;
                let key = id.clone();
                let mut out =
                    div()
                        .w_full()
                        .flex()
                        .flex_col()
                        .child(work_line(&id, line, palette).on_click(cx.listener(
                            move |this, _, _, cx| this.toggle_item_expanded(key.clone(), cx),
                        )));
                if expanded {
                    for q in questions {
                        out = out.child(
                            div()
                                .pl(px(30.0))
                                .py(px(2.0))
                                .text_size(px(BODY_SIZE))
                                .line_height(px(BODY_LINE))
                                .text_color(palette.muted_foreground)
                                .child(SharedString::from(q.question.clone())),
                        );
                    }
                }
                out.into_any_element()
            }
            TurnItem::SecretRequest {
                id,
                label,
                reason,
                url,
                placeholder,
                fields,
                secret_status,
                ..
            } => {
                let mut head = div().flex().flex_col().gap(px(4.0)).child(
                    div()
                        .font_weight(gpui_kit::FontWeight::MEDIUM)
                        .text_color(palette.foreground)
                        .child(SharedString::from(label.clone())),
                );
                if !reason.is_empty() {
                    head = head.child(
                        div()
                            .text_color(palette.muted_foreground)
                            .child(SharedString::from(reason.clone())),
                    );
                }
                let mut c = request_card(palette).child(head);
                // Another machine's request is not this one's to answer.
                let read_only = self.reading_linked();
                if let Some(url) = url.clone().filter(|_| !read_only) {
                    c = c.child(
                        Button::new(SharedString::from(format!("secret-url-{id}")))
                            .label(self.i18n.tr("Open in browser").to_owned())
                            .compact()
                            .outline()
                            .on_click(move |_, _, cx| crate::external::open(&url, cx)),
                    );
                }
                let open = !read_only
                    && *secret_status == SecretRequestStatus::Pending
                    && !self.cards.answered.contains(id);
                if !open {
                    let status = match secret_status {
                        SecretRequestStatus::Saved => self.i18n.tr("Saved"),
                        SecretRequestStatus::Declined => self.i18n.get(p0_i18n::Key::Declined),
                        SecretRequestStatus::Cancelled => self.i18n.get(p0_i18n::Key::Cancelled),
                        _ => self.i18n.get(p0_i18n::Key::Pending),
                    };
                    return c
                        .child(
                            div()
                                .text_xs()
                                .text_color(palette.muted_foreground)
                                .child(SharedString::from(status.to_owned())),
                        )
                        .into_any_element();
                }
                let form = self.cards.secret.entry(id.clone()).or_insert_with(|| {
                    let specs: Vec<(String, String, bool)> = match fields {
                        Some(fields) if !fields.is_empty() => fields
                            .iter()
                            .map(|f| {
                                (
                                    f.name.clone(),
                                    f.placeholder.clone().unwrap_or_else(|| f.label.clone()),
                                    f.secret != Some(false),
                                )
                            })
                            .collect(),
                        _ => vec![(String::new(), placeholder.clone().unwrap_or_default(), true)],
                    };
                    SecretForm {
                        inputs: specs
                            .into_iter()
                            .map(|(name, hint, masked)| {
                                (
                                    name,
                                    cx.new(|cx| {
                                        InputState::new(window, cx).masked(masked).placeholder(hint)
                                    }),
                                )
                            })
                            .collect(),
                    }
                });
                let mut inputs = div().flex().flex_col().gap(px(6.0));
                for (name, input) in &form.inputs {
                    if let Some(field) = fields.iter().flatten().find(|f| &f.name == name) {
                        inputs = inputs.child(
                            div()
                                .text_xs()
                                .text_color(palette.muted_foreground)
                                .child(SharedString::from(field.label.clone())),
                        );
                    }
                    inputs = inputs.child(Input::new(input).mask_toggle());
                }
                let (tid_save, item_save) = (thread_id.clone(), id.clone());
                let (tid_decline, item_decline) = (thread_id, id.clone());
                let (env_save, env_decline) = (env.clone(), env);
                c.child(inputs)
                    .child(
                        div()
                            .flex()
                            .gap(px(8.0))
                            .pt(px(4.0))
                            .child(
                                Button::new(SharedString::from(format!("secret-save-{id}")))
                                    .label(self.i18n.tr("Save").to_owned())
                                    .primary()
                                    .compact()
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.submit_secret(
                                            env_save.clone(),
                                            tid_save.clone(),
                                            item_save.clone(),
                                            window,
                                            cx,
                                        );
                                    })),
                            )
                            .child(
                                Button::new(SharedString::from(format!("secret-decline-{id}")))
                                    .label(self.i18n.tr("Decline").to_owned())
                                    .outline()
                                    .compact()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.cards.answered.insert(item_decline.clone());
                                        this.bridge.answer_secret_request(
                                            &env_decline,
                                            tid_decline.clone(),
                                            item_decline.clone(),
                                            SecretRequestAnswer::Decline,
                                        );
                                        this.sync_feed(cx);
                                        cx.notify();
                                    })),
                            ),
                    )
                    .into_any_element()
            }
            _ => div().into_any_element(),
        }
    }

    /// `TimelinePendingApprovalRow`: what is asked, then "Waiting for approval" and the answers.
    fn render_approval(
        &self,
        row: &ProjectedTurnItem,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let TurnItem::ApprovalRequest {
            request_id,
            request_kind,
            title,
            prompt,
            reason,
            options,
            ..
        } = &row.item
        else {
            return div().into_any_element();
        };
        let label = prompt
            .clone()
            .or_else(|| title.clone())
            .unwrap_or_else(|| self.i18n.get(p0_i18n::Key::ApprovalRequested).to_owned());
        let id = row.source_item_id.clone();
        let pending = !self.reading_linked()
            && is_pending(&self.thread, request_id)
            && !self.cards.answered.contains(request_id);
        if !pending {
            return work_line(
                &id,
                WorkLine::new("message-circle", label, palette),
                palette,
            )
            .into_any_element();
        }
        let icon = match request_kind {
            ProviderRequestKind::Command => "terminal",
            ProviderRequestKind::FileChange => "square-pen",
            ProviderRequestKind::FileRead => "eye",
            ProviderRequestKind::McpElicitation => "hammer",
            _ => "wrench",
        };
        // Provider labels are server text; only the built-in defaults are translated.
        let (options, translate) = match options {
            Some(list) if !list.is_empty() => (list.clone(), false),
            _ => (default_approval_options(), true),
        };
        let (primary, more): (Vec<_>, Vec<_>) = options.into_iter().partition(|o| {
            matches!(
                o.decision,
                ApprovalDecision::Accept | ApprovalDecision::Decline
            )
        });
        let thread_id = self.thread.thread_id.clone().unwrap_or_default();
        let env = self.selected_env.clone();
        let more_open = self.expanded_items.contains(&id);
        let answer = |option: ApprovalOption, cx: &mut Context<Self>| {
            let text = if translate {
                self.i18n.tr(&option.label).to_owned()
            } else {
                option.label.clone()
            };
            let (tid, rid, decision) = (thread_id.clone(), request_id.clone(), option.decision);
            let env = env.clone();
            inline_button(
                SharedString::from(format!("approve-{request_id}-{}", option.label)),
                text,
                decision == ApprovalDecision::Accept,
                palette,
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                this.cards.answered.insert(rid.clone());
                this.bridge
                    .respond_approval(&env, tid.clone(), rid.clone(), decision);
                this.sync_feed(cx);
                cx.notify();
            }))
        };
        let mut actions = div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap_x(px(8.0))
            .gap_y(px(4.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .text_color(palette.warning_accent)
                    .child(
                        svg()
                            .path("icons/shield.svg")
                            .flex_none()
                            .size(px(12.0))
                            .text_color(palette.warning_accent),
                    )
                    .child(SharedString::from(
                        self.i18n.tr("Waiting for approval").to_owned(),
                    )),
            )
            .child(div().text_color(palette.muted_foreground).child("·"));
        let mut warnings = Vec::new();
        for option in primary {
            warnings.extend(option.warning.clone());
            actions = actions.child(answer(option, cx));
        }
        if !more.is_empty() {
            if more_open {
                for option in more {
                    warnings.extend(option.warning.clone());
                    actions = actions.child(answer(option, cx));
                }
            } else {
                let key = id.clone();
                actions =
                    actions.child(
                        inline_button(
                            SharedString::from(format!("approve-more-{request_id}")),
                            self.i18n.tr("More").to_owned(),
                            false,
                            palette,
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.toggle_item_expanded(key.clone(), cx)
                        })),
                    );
            }
        }
        let mut details = div()
            .pl(px(30.0))
            .pb(px(4.0))
            .flex()
            .flex_col()
            .gap(px(4.0))
            .text_size(px(p0_theme::TEXT_XS.size))
            .line_height(px(p0_theme::TEXT_XS.line_height));
        if let Some(reason) = reason {
            details = details.child(
                div()
                    .text_color(palette.muted_foreground)
                    .child(SharedString::from(reason.clone())),
            );
        }
        for warning in warnings {
            details = details.child(
                div()
                    .text_color(palette.warning)
                    .child(SharedString::from(warning)),
            );
        }
        div()
            .w_full()
            .px(px(2.0))
            .py(px(2.0))
            .flex()
            .flex_col()
            .child(
                div()
                    .flex()
                    .items_start()
                    .gap(px(6.0))
                    .child(icon_slot(icon, palette.icon_muted))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .py(px(3.0))
                            .font_family(crate::theme::mono_family())
                            .text_size(px(p0_theme::TEXT_XS.size))
                            .line_height(px(p0_theme::TEXT_XS.line_height))
                            .text_color(palette.foreground)
                            .child(SharedString::from(label)),
                    ),
            )
            .child(details.child(actions))
            .into_any_element()
    }

    fn submit_secret(
        &mut self,
        env: EnvKey,
        thread_id: String,
        item_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(form) = self.cards.secret.get(&item_id) else {
            return;
        };
        let values: Vec<(String, Zeroizing<String>)> = form
            .inputs
            .iter()
            .map(|(name, input)| {
                (
                    name.clone(),
                    Zeroizing::new(input.read(cx).value().trim().to_owned()),
                )
            })
            .collect();
        if values.iter().any(|(_, v)| v.is_empty()) {
            return;
        }
        for (_, input) in &form.inputs {
            input.update(cx, |state, cx| state.set_value("", window, cx));
        }
        let answer = match values.as_slice() {
            [(name, value)] if name.is_empty() => SecretRequestAnswer::Save {
                secret: value.to_string(),
            },
            _ => SecretRequestAnswer::SaveValues {
                values: values
                    .iter()
                    .map(|(n, v)| (n.clone(), v.to_string()))
                    .collect(),
            },
        };
        self.cards.answered.insert(item_id.clone());
        self.bridge
            .answer_secret_request(&env, thread_id, item_id, answer);
        self.sync_feed(cx);
        cx.notify();
    }

    /// The request the drawer asks, its questions, and whether it may be left unanswered.
    fn open_question(&self) -> Option<(String, Vec<UserInputQuestion>, bool)> {
        let proj = self.thread.projection.as_ref()?;
        proj.visible_turn_items
            .iter()
            .rev()
            .find_map(|row| match &row.item {
                TurnItem::UserInputRequest {
                    request_id,
                    questions,
                    response_mode,
                    ..
                } if is_pending(&self.thread, request_id)
                    && !self.cards.answered.contains(request_id) =>
                {
                    let by_message = response_mode.as_deref() == Some("message")
                        || proj.runtime_requests.iter().any(|r| {
                            r.id == *request_id
                                && r.response_capability
                                    .as_ref()
                                    .is_some_and(|c| c.kind == "message")
                        });
                    Some((request_id.clone(), questions.clone(), by_message))
                }
                _ => None,
            })
    }

    pub(crate) fn question_open(&self) -> bool {
        self.open_question().is_some()
    }

    /// The pending question, as the web's drawer attached to the top of the composer.
    pub(crate) fn render_question_drawer(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let (request_id, questions, _) = self.open_question()?;
        let thread_id = self.thread.thread_id.clone().unwrap_or_default();
        let env = self.selected_env.clone();
        let colors = ComposerColors::new(palette);
        let mut body = div()
            .id(SharedString::from(format!("question-{request_id}")))
            .max_h(px(360.0))
            .overflow_y_scroll()
            .pl(px(22.0))
            .pr(px(16.0))
            .pt(px(6.0))
            .pb(px(4.0))
            .flex()
            .flex_col()
            .gap(px(8.0))
            .text_size(px(BODY_SIZE))
            .line_height(px(p0_theme::TEXT_SM.line_height));
        for (qx, q) in questions.iter().enumerate() {
            let mut block = div()
                .flex()
                .flex_col()
                .child(
                    div()
                        .text_size(px(p0_theme::TEXT_XS.size))
                        .text_color(palette.muted_foreground)
                        .child(SharedString::from(q.header.clone())),
                )
                .child(
                    div()
                        .pt(px(8.0))
                        .pb(px(6.0))
                        .text_color(palette.foreground.opacity(0.85))
                        .child(SharedString::from(q.question.clone())),
                );
            let draft = self.drafts_for(&request_id).get(&q.id).cloned();
            let multi = q.multi_select;
            for (ox, opt) in q.options.iter().enumerate() {
                let value = option_value(opt);
                let selected = is_option_selected(q, draft.as_ref(), &value);
                let (rid, question) = (request_id.clone(), q.clone());
                let mut text = div().flex_1().min_w_0().flex().flex_col().child(
                    div()
                        .font_weight(FontWeight::MEDIUM)
                        .child(SharedString::from(opt.label.clone())),
                );
                if !opt.description.is_empty() && opt.description != opt.label {
                    text = text.child(
                        div()
                            .text_size(px(p0_theme::TEXT_X2XS.size))
                            .text_color(palette.secondary_label)
                            .child(SharedString::from(opt.description.clone())),
                    );
                }
                let hover = palette.row_hover.opacity(0.3);
                block = block.child(
                    div()
                        .id(SharedString::from(format!("q-{request_id}-{qx}-{ox}")))
                        .py(px(6.0))
                        .flex()
                        .items_start()
                        .gap(px(10.0))
                        .rounded(px(p0_theme::RADIUS_MD))
                        .cursor_pointer()
                        .text_color(if selected {
                            palette.foreground
                        } else {
                            palette.foreground.opacity(0.7)
                        })
                        .hover(move |s| s.bg(hover))
                        .child(option_mark(multi == Some(true), selected, palette))
                        .child(text)
                        .on_click(cx.listener(move |this, _, window, cx| {
                            let drafts = this.cards.drafts.entry(rid.clone()).or_default();
                            let current = drafts.get(&question.id).cloned().unwrap_or_default();
                            drafts.insert(
                                question.id.clone(),
                                toggle_option(&question, &current, &value),
                            );
                            if let Some(input) = this
                                .cards
                                .text_inputs
                                .get(&(rid.clone(), question.id.clone()))
                            {
                                input.update(cx, |s, cx| s.set_value("", window, cx));
                            }
                            cx.notify();
                        })),
                );
            }
            if q.allow_custom_answer != Some(false) {
                let initial = q.initial_answer.clone().unwrap_or_default();
                let placeholder = self.i18n.tr("Other").to_owned();
                let input = self
                    .cards
                    .text_inputs
                    .entry((request_id.clone(), q.id.clone()))
                    .or_insert_with(|| {
                        cx.new(|cx| {
                            let mut state = InputState::new(window, cx).placeholder(placeholder);
                            state.set_value(initial, window, cx);
                            state
                        })
                    })
                    .clone();
                block = block.child(div().pt(px(4.0)).child(Input::new(&input)));
            }
            body = body.child(block);
        }
        let drafts = self.current_drafts(&request_id, &questions, cx);
        let answers = build_answers(&questions, &drafts);
        let (tid, rid, qs) = (thread_id, request_id.clone(), questions);
        let submit = Button::new(SharedString::from(format!("q-submit-{request_id}")))
            .label(self.i18n.tr("Submit").to_owned())
            .primary()
            .compact()
            .disabled(answers.is_none())
            .on_click(cx.listener(move |this, _, _, cx| {
                let drafts = this.current_drafts(&rid, &qs, cx);
                let Some(answers) = build_answers(&qs, &drafts) else {
                    return;
                };
                this.cards.answered.insert(rid.clone());
                this.bridge
                    .answer_user_input(&env, tid.clone(), rid.clone(), answers);
                this.sync_feed(cx);
                cx.notify();
            }));
        Some(
            div()
                .mx(px(22.0))
                .rounded_t(px(p0_theme::RADIUS_X2XL))
                .bg(colors.surface)
                .border_1()
                .border_b_0()
                .border_color(colors.outline)
                .child(body)
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .px(px(16.0))
                        .pt(px(4.0))
                        .pb(px(8.0))
                        .child(submit),
                )
                .into_any_element(),
        )
    }

    fn drafts_for(&self, request_id: &str) -> BTreeMap<String, DraftAnswer> {
        self.cards
            .drafts
            .get(request_id)
            .cloned()
            .unwrap_or_default()
    }

    /// Selections plus whatever is typed in each question's text field right now.
    fn current_drafts(
        &self,
        request_id: &str,
        questions: &[UserInputQuestion],
        cx: &Context<Self>,
    ) -> BTreeMap<String, DraftAnswer> {
        let mut drafts = self.drafts_for(request_id);
        for q in questions {
            let Some(input) = self
                .cards
                .text_inputs
                .get(&(request_id.to_owned(), q.id.clone()))
            else {
                continue;
            };
            let text = input.read(cx).value().to_string();
            let current = drafts.get(&q.id).cloned().unwrap_or_default();
            if !text.is_empty() || q.initial_answer.is_some() {
                drafts.insert(q.id.clone(), set_custom(q, &current, &text));
            }
        }
        drafts
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_options_follow_the_web_order() {
        let decisions: Vec<_> = default_approval_options()
            .into_iter()
            .map(|o| o.decision)
            .collect();
        assert_eq!(
            decisions,
            [
                ApprovalDecision::Cancel,
                ApprovalDecision::Decline,
                ApprovalDecision::AcceptForSession,
                ApprovalDecision::Accept
            ]
        );
    }

    #[test]
    fn approval_fixture_parses_options_and_answers_encode() {
        let fixture = include_str!(
            "../../../crates/p0-protocol/fixtures/command_runtime_request_respond.json"
        );
        let value: serde_json::Value = serde_json::from_str(fixture).unwrap();
        assert_eq!(value["type"], "runtime-request.respond");

        let item: TurnItem = serde_json::from_value(serde_json::json!({
            "type": "approval_request", "id": "i", "threadId": "t", "ordinal": 3, "status": "running",
            "updatedAt": "2026-01-01T00:00:00.000Z", "requestId": "r", "requestKind": "command",
            "prompt": "Run tests?",
            "options": [{"decision": "acceptForSession", "label": "Allow for session"},
                        {"decision": "decline", "label": "No", "warning": "The agent stops"}]
        }))
        .unwrap();
        let TurnItem::ApprovalRequest {
            options: Some(options),
            ..
        } = item
        else {
            panic!("{item:?}");
        };
        assert_eq!(options[0].decision, ApprovalDecision::AcceptForSession);
        assert_eq!(options[1].warning.as_deref(), Some("The agent stops"));
    }

    #[test]
    fn secret_answers_encode_like_the_contract_and_never_debug_print() {
        let single = serde_json::to_value(SecretRequestAnswer::Save {
            secret: "hunter2".to_owned(),
        })
        .unwrap();
        assert_eq!(
            single,
            serde_json::json!({"type": "save", "secret": "hunter2"})
        );
        let multi = SecretRequestAnswer::SaveValues {
            values: [
                ("email".to_owned(), "a@b.c".to_owned()),
                ("password".to_owned(), "pw".to_owned()),
            ]
            .into(),
        };
        assert_eq!(
            serde_json::to_value(&multi).unwrap(),
            serde_json::json!({"type": "save", "values": {"email": "a@b.c", "password": "pw"}})
        );
        assert_eq!(
            serde_json::to_value(SecretRequestAnswer::Decline).unwrap(),
            serde_json::json!({"type": "decline"})
        );
        let debug = format!(
            "{multi:?} {:?}",
            SecretRequestAnswer::Save {
                secret: "hunter2".to_owned()
            }
        );
        assert!(
            !debug.contains("hunter2") && !debug.contains("pw\""),
            "{debug}"
        );
    }

    #[test]
    fn secret_request_fixture_with_fields_parses() {
        let item: TurnItem = serde_json::from_value(serde_json::json!({
            "type": "secret_request", "id": "s", "threadId": "t", "ordinal": 4, "status": "running",
            "updatedAt": "2026-01-01T00:00:00.000Z", "label": "Sign in", "reason": "Deploy needs it",
            "fields": [{"name": "email", "label": "Email", "secret": false}, {"name": "password", "label": "Password"}],
            "secretStatus": "pending"
        }))
        .unwrap();
        let TurnItem::SecretRequest {
            fields: Some(fields),
            secret_status,
            ..
        } = item
        else {
            panic!("{item:?}");
        };
        assert_eq!(secret_status, SecretRequestStatus::Pending);
        assert_eq!(fields[0].secret, Some(false));
        assert_eq!(fields[1].secret, None);
    }
}
