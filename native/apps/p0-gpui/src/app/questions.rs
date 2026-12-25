//! The question drawer on top of the composer (`ComposerPendingUserInputPanel`): one question at
//! a time, its options on the number keys, answered with `runtime-request.respond` or dismissed.

use std::collections::BTreeMap;
use std::time::Duration;

use gpui_kit::component::Disableable as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, AppContext as _, Context, Entity, Focusable as _, FontWeight,
    InteractiveElement as _, IntoElement as _, KeyDownEvent, Keystroke, ParentElement as _,
    SharedString, StatefulInteractiveElement as _, Styled as _, Window, div, px,
};
use p0_client::ClientError;
use p0_client::user_input::{
    DraftAnswer, build_answers, is_option_selected, option_value, set_custom, toggle_option,
};
use p0_protocol::{OrchestrationCommand, TurnItem, UserInputQuestion};
use uuid::Uuid;

use super::threads::Outcome;
use super::toasts::{Kind, Spec};
use super::{P0App, View};
use crate::a11y::Named as _;
use crate::cards::{is_pending, option_mark};
use crate::composer::{ComposerColors, icon};
use crate::md_view::{BODY_SIZE, MdStyle, icon_button};
use crate::motion::Hint as _;
use crate::settings::ui::kbd;
use crate::theme::AppPalette;

/// How long a picked option shows before the next question replaces it.
const AUTO_ADVANCE: Duration = Duration::from_millis(200);

/// The request the drawer asks.
struct OpenRequest {
    id: String,
    questions: Vec<UserInputQuestion>,
    /// It may be left unanswered.
    dismissible: bool,
    /// The agent can still take an answer.
    answerable: bool,
}

/// The option a key press picks, counted from 0. A bare digit types in an answer box, so there
/// it takes Alt (or Control on macOS), as on the web.
fn option_key(key: &Keystroke, typing: bool, mac: bool) -> Option<usize> {
    let digit: usize = key.key.parse().ok().filter(|d| (1..=9).contains(d))?;
    let m = &key.modifiers;
    let picks = if typing {
        // Option and a digit type a character on some layouts, such as "#" on a UK one.
        let types = mac
            && key.key_char.as_deref().is_some_and(|text| {
                text.len() == 1
                    && text
                        .bytes()
                        .all(|b| b.is_ascii_graphic() && !b.is_ascii_digit())
            });
        !m.platform && !m.shift && ((m.alt && !m.control && !types) || (mac && m.control && !m.alt))
    } else {
        !(m.platform || m.control || m.alt || m.shift)
    };
    picks.then(|| digit - 1)
}

impl P0App {
    fn open_request(&self) -> Option<OpenRequest> {
        if self.reading_linked() {
            return None;
        }
        let projection = self.thread.projection.as_ref()?;
        // A question can be older than the rows the feed has loaded.
        projection
            .visible_turn_items
            .iter()
            .rev()
            .map(|row| &row.item)
            .chain(projection.turn_items.iter().rev())
            .find_map(|item| match item {
                TurnItem::UserInputRequest {
                    request_id,
                    questions,
                    response_mode,
                    ..
                } if is_pending(&self.thread, request_id)
                    && !self.cards.answered.contains(request_id)
                    && !questions.is_empty() =>
                {
                    let capability = projection
                        .runtime_requests
                        .iter()
                        .find(|r| r.id == *request_id)
                        .and_then(|r| r.response_capability.as_ref())
                        .map(|c| c.kind.as_str());
                    Some(OpenRequest {
                        id: request_id.clone(),
                        questions: questions.clone(),
                        dismissible: response_mode.as_deref() == Some("message")
                            || capability == Some("message"),
                        answerable: capability != Some("not_resumable"),
                    })
                }
                _ => None,
            })
    }

    pub(crate) fn question_open(&self) -> bool {
        self.open_request().is_some()
    }

    fn question_at(&self, request: &OpenRequest) -> usize {
        let at = self.cards.question_at.get(&request.id).copied();
        at.unwrap_or(0).min(request.questions.len() - 1)
    }

    fn pick_option(&mut self, option: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(request) = self.open_request().filter(|r| r.answerable) else {
            return;
        };
        let at = self.question_at(&request);
        let question = &request.questions[at];
        let Some(option) = question.options.get(option) else {
            return;
        };
        let drafts = self.cards.drafts.entry(request.id.clone()).or_default();
        let current = drafts.get(&question.id).cloned().unwrap_or_default();
        drafts.insert(
            question.id.clone(),
            toggle_option(question, &current, &option_value(option)),
        );
        let key = (request.id.clone(), question.id.clone());
        if let Some((input, _)) = self.cards.text_inputs.get(&key) {
            input.update(cx, |s, cx| s.set_value("", window, cx));
        }
        if question.multi_select != Some(true) {
            self.cards.advance = Some(cx.spawn_in(window, async move |this, cx| {
                cx.background_executor().timer(AUTO_ADVANCE).await;
                let _ = this.update_in(cx, |this, window, cx| {
                    let still = this
                        .open_request()
                        .is_some_and(|r| r.id == key.0 && this.question_at(&r) == at);
                    if still {
                        this.advance_question(window, cx);
                    }
                });
            }));
        }
        cx.notify();
    }

    /// Goes to the next question, or sends the answers after the last one.
    fn advance_question(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(request) = self.open_request().filter(|r| r.answerable) else {
            return;
        };
        let at = self.question_at(&request);
        let drafts = self.current_drafts(&request, cx);
        if at + 1 < request.questions.len() {
            if build_answers(&request.questions[at..=at], &drafts).is_some() {
                self.show_question(&request, at + 1, window, cx);
            }
            return;
        }
        let (Some(answers), Some(thread_id)) = (
            build_answers(&request.questions, &drafts),
            self.thread.thread_id.clone(),
        ) else {
            return;
        };
        let command = OrchestrationCommand::RuntimeRequestRespond {
            command_id: Uuid::new_v4().to_string(),
            thread_id,
            request_id: request.id.clone(),
            decision: None,
            feedback: None,
            answers: Some(serde_json::Value::Object(answers)),
        };
        self.close_request(
            &request,
            "Failed to submit user input.",
            command,
            window,
            cx,
        );
    }

    fn show_question(
        &mut self,
        request: &OpenRequest,
        at: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // Picking again on the way back must not be overtaken by the last pick.
        self.cards.advance = None;
        let typing = self.answering(request, window, cx);
        self.cards.question_at.insert(request.id.clone(), at);
        if typing {
            match self.answer_input(&request.id, &request.questions[at], window, cx) {
                Some(input) => window.focus(&input.focus_handle(cx), cx),
                None => self.focus_composer_input(window, cx),
            }
        }
        cx.notify();
    }

    fn dismiss_question(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let (Some(request), Some(thread_id)) = (
            self.open_request().filter(|r| r.dismissible),
            self.thread.thread_id.clone(),
        ) else {
            return;
        };
        let command = OrchestrationCommand::UserInputDismiss {
            command_id: Uuid::new_v4().to_string(),
            thread_id,
            request_id: request.id.clone(),
        };
        self.close_request(
            &request,
            "Failed to dismiss the question.",
            command,
            window,
            cx,
        );
    }

    /// Hides the request `command` settles, before the server says it is.
    fn close_request(
        &mut self,
        request: &OpenRequest,
        failure: &'static str,
        command: OrchestrationCommand,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.cards.advance = None;
        if self.answering(request, window, cx) {
            self.focus_composer_input(window, cx);
        }
        self.cards.answered.insert(request.id.clone());
        let (outcomes, id) = (self.outcomes.clone(), request.id.clone());
        self.bridge
            .command("Answer", &self.selected_env, command, move |result| {
                if let Err(error) = result {
                    let failed = Outcome::QuestionFailed(id, failure, error);
                    outcomes.lock().unwrap().push(failed);
                }
            });
        self.sync_feed(cx);
        cx.notify();
    }

    /// The server did not take the answer, so the question is asked again.
    pub(super) fn question_failed(
        &mut self,
        request_id: &str,
        failure: &'static str,
        error: ClientError,
        cx: &mut Context<Self>,
    ) {
        self.cards.answered.remove(request_id);
        let mut toast = Spec::new(Kind::Error, self.tr(failure));
        toast.description = Some(error.to_string());
        self.toast(toast, cx);
    }

    /// Whether the keyboard is in one of the request's answer boxes.
    fn answering(&self, request: &OpenRequest, window: &Window, cx: &Context<Self>) -> bool {
        self.cards.text_inputs.iter().any(|((id, _), (input, _))| {
            *id == request.id && input.focus_handle(cx).is_focused(window)
        })
    }

    /// Whether a digit would be typed: in an answer box or the prompt.
    fn typing(&self, request: &OpenRequest, window: &Window, cx: &Context<Self>) -> bool {
        self.answering(request, window, cx)
            || self.composer_input().focus_handle(cx).is_focused(window)
    }

    /// Picks an option by its number. Returns whether the key was one of those.
    pub(crate) fn question_key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.view != View::Chat
            || self.modal_open()
            || self.dialog.is_some()
            || self.palette.is_some()
        {
            return false;
        }
        let Some(request) = self.open_request().filter(|r| r.answerable) else {
            return false;
        };
        let question = &request.questions[self.question_at(&request)];
        if self.question_collapsed(&request.id, &question.id) {
            return false;
        }
        let typing = self.typing(&request, window, cx);
        // Any other focused control keeps its own keys.
        if !typing && !self.focus.is_focused(window) {
            return false;
        }
        let Some(option) = option_key(&event.keystroke, typing, cfg!(target_os = "macos"))
            .filter(|option| *option < question.options.len())
        else {
            return false;
        };
        if !event.is_held {
            self.pick_option(option, window, cx);
        }
        true
    }

    fn question_collapsed(&self, request_id: &str, question_id: &str) -> bool {
        self.cards
            .collapsed
            .as_ref()
            .is_some_and(|(request, question)| request == request_id && question == question_id)
    }

    /// The box for an answer of one's own, if the question takes one.
    fn answer_input(
        &mut self,
        request_id: &str,
        question: &UserInputQuestion,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<Entity<InputState>> {
        if question.allow_custom_answer == Some(false) {
            return None;
        }
        let key = (request_id.to_owned(), question.id.clone());
        if let Some((input, _)) = self.cards.text_inputs.get(&key) {
            return Some(input.clone());
        }
        let placeholder = self
            .i18n()
            .tr(if question.options.is_empty() {
                "Type your answer"
            } else {
                "Type your own answer, or leave this blank to use the selected option"
            })
            .to_owned();
        let initial = question.initial_answer.clone().unwrap_or_default();
        let input = cx.new(|cx| {
            let mut state = InputState::new(window, cx).placeholder(placeholder);
            state.set_value(initial, window, cx);
            state
        });
        let sub = cx.subscribe_in(&input, window, |this, _, event: &InputEvent, window, cx| {
            match event {
                InputEvent::Change => {
                    // Typing after a pick means the pick was not the answer.
                    this.cards.advance = None;
                    cx.notify();
                }
                InputEvent::PressEnter { .. } => this.advance_question(window, cx),
                InputEvent::Focus | InputEvent::Blur => cx.notify(),
            }
        });
        self.cards.text_inputs.insert(key, (input.clone(), sub));
        Some(input)
    }

    /// The pending question, attached to the top of the composer.
    pub(crate) fn render_question_drawer(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let request = self.open_request()?;
        let at = self.question_at(&request);
        let question = &request.questions[at];
        let count = request.questions.len();
        let collapsed = self.question_collapsed(&request.id, &question.id);
        let colors = ComposerColors::new(palette);
        let drawer = div()
            .mx(px(22.0))
            .rounded_t(px(p0_theme::RADIUS_X2XL))
            .bg(colors.surface)
            .border_1()
            .border_b_0()
            .border_color(colors.outline)
            .child(self.question_header(&request, at, collapsed, palette, cx));
        if collapsed {
            return Some(drawer.into_any_element());
        }

        let markdown_id = format!("question-{}-{}", request.id, question.id);
        let blocks = self.md_cache.get_or_parse(&markdown_id, &question.question);
        let prompt = self.render_markdown(
            &markdown_id,
            &blocks,
            MdStyle {
                text: palette.foreground.opacity(0.85),
                ..MdStyle::assistant(palette)
            },
            palette,
            window,
            cx,
        );
        let mut body = div()
            .id(SharedString::from(markdown_id))
            .max_h(px(360.0))
            .overflow_y_scroll()
            .pl(px(22.0))
            .pr(px(16.0))
            .pb(px(4.0))
            .flex()
            .flex_col()
            .text_size(px(BODY_SIZE))
            .line_height(px(p0_theme::TEXT_SM.line_height))
            .child(div().pt(px(2.0)).pb(px(6.0)).child(prompt));

        let drafts = self.current_drafts(&request, cx);
        let draft = drafts.get(&question.id);
        let key_prefix = match self.typing(&request, window, cx) {
            true if cfg!(target_os = "macos") => "⌥",
            true => "Alt+",
            false => "",
        };
        for (ix, option) in question.options.iter().enumerate() {
            let selected = is_option_selected(question, draft, &option_value(option));
            let hover = palette.row_hover.opacity(0.3);
            let text = div()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .child(
                    div()
                        .font_weight(FontWeight::MEDIUM)
                        .child(SharedString::from(option.label.clone())),
                )
                .when(
                    !option.description.is_empty() && option.description != option.label,
                    |d| {
                        d.child(
                            div()
                                .text_size(px(p0_theme::TEXT_X2XS.size))
                                .text_color(palette.secondary_label)
                                .child(SharedString::from(option.description.clone())),
                        )
                    },
                );
            body = body.child(
                div()
                    .id(SharedString::from(format!("q-{}-{at}-{ix}", request.id)))
                    .button_named(option.label.clone())
                    .py(px(6.0))
                    .flex()
                    .items_start()
                    .gap(px(10.0))
                    .rounded(px(p0_theme::RADIUS_MD))
                    .text_color(if selected {
                        palette.foreground
                    } else {
                        palette.foreground.opacity(0.7)
                    })
                    .child(option_mark(
                        question.multi_select == Some(true),
                        selected,
                        palette,
                    ))
                    .child(text)
                    .when(ix < 9, |d| {
                        d.child(kbd(palette, format!("{key_prefix}{}", ix + 1)))
                    })
                    .map(|d| {
                        if request.answerable {
                            d.cursor_pointer()
                                .hover(move |s| s.bg(hover))
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    this.pick_option(ix, window, cx)
                                }))
                        } else {
                            d.opacity(0.5)
                        }
                    }),
            );
        }
        if request.answerable
            && let Some(input) = self.answer_input(&request.id, question, window, cx)
        {
            body = body.child(div().pt(px(4.0)).child(Input::new(&input)));
        }

        let last = at + 1 == count;
        let ready = request.answerable
            && if last {
                build_answers(&request.questions, &drafts).is_some()
            } else {
                build_answers(&request.questions[at..=at], &drafts).is_some()
            };
        let label = match (last, at) {
            (false, _) => "Next question",
            (true, 0) => "Submit answer",
            (true, _) => "Submit answers",
        };
        let request_id = request.id.clone();
        let footer = div()
            .flex()
            .justify_end()
            .gap(px(8.0))
            .px(px(16.0))
            .pt(px(4.0))
            .pb(px(8.0))
            .when(at > 0, |d| {
                d.child(
                    Button::new(SharedString::from(format!("q-previous-{request_id}")))
                        .label(self.i18n().tr("Previous").to_owned())
                        .outline()
                        .compact()
                        .on_click(cx.listener(move |this, _, window, cx| {
                            if let Some(request) = this.open_request() {
                                this.show_question(&request, at - 1, window, cx);
                            }
                        })),
                )
            })
            .child(
                Button::new(SharedString::from(format!("q-submit-{request_id}")))
                    .label(self.i18n().tr(label).to_owned())
                    .primary()
                    .compact()
                    .disabled(!ready)
                    .on_click(cx.listener(|this, _, window, cx| this.advance_question(window, cx))),
            );
        Some(drawer.child(body).child(footer).into_any_element())
    }

    /// What the question is about, how many there are, and the way to fold or dismiss it.
    fn question_header(
        &self,
        request: &OpenRequest,
        at: usize,
        collapsed: bool,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let question = &request.questions[at];
        let count = request.questions.len();
        let toggle = SharedString::from(
            self.i18n()
                .tr(if collapsed {
                    "Show the question and its options"
                } else {
                    "Hide the question and its options"
                })
                .to_owned(),
        );
        let key = (request.id.clone(), question.id.clone());
        let dismiss = request.dismissible.then(|| {
            let label = SharedString::from(
                self.i18n()
                    .tr("Dismiss question without answering")
                    .to_owned(),
            );
            icon_button(
                format!("q-dismiss-{}", request.id),
                "x",
                false,
                palette.muted_foreground,
                palette,
            )
            .button_named(label.clone())
            .hint(label)
            .on_click(cx.listener(|this, _, window, cx| {
                cx.stop_propagation();
                this.dismiss_question(window, cx)
            }))
        });
        div()
            .id(SharedString::from(format!("q-header-{}", request.id)))
            .button_named(toggle)
            .cursor_pointer()
            .pl(px(22.0))
            .pr(px(12.0))
            .py(px(4.0))
            .min_h(px(32.0))
            .flex()
            .items_center()
            .gap(px(6.0))
            .text_size(px(p0_theme::TEXT_XS.size))
            .text_color(palette.muted_foreground)
            .on_click(cx.listener(move |this, _, _, cx| {
                this.cards.collapsed = (!collapsed).then(|| key.clone());
                cx.notify();
            }))
            .child(
                div()
                    .min_w_0()
                    .when(collapsed, |d| d.flex_none().max_w_1_2().truncate())
                    .when(!collapsed, |d| d.flex_1())
                    .child(SharedString::from(question.header.clone())),
            )
            .when(collapsed, |d| {
                d.child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .truncate()
                        .text_color(palette.secondary_label)
                        .child(SharedString::from(question.question.replace('\n', " "))),
                )
            })
            .when(count > 1, |d| {
                d.child(
                    div()
                        .flex_none()
                        .child(SharedString::from(format!("{}/{count}", at + 1))),
                )
            })
            .child(icon(
                if collapsed {
                    "icons/chevron-up.svg"
                } else {
                    "icons/chevron-down.svg"
                },
                14.0,
                palette.muted_foreground,
            ))
            .children(dismiss)
            .into_any_element()
    }

    /// Selections plus whatever is typed in each question's box right now.
    fn current_drafts(
        &self,
        request: &OpenRequest,
        cx: &Context<Self>,
    ) -> BTreeMap<String, DraftAnswer> {
        let drafts = self.cards.drafts.get(&request.id);
        let mut drafts = drafts.cloned().unwrap_or_default();
        for q in &request.questions {
            let key = (request.id.clone(), q.id.clone());
            let Some((input, _)) = self.cards.text_inputs.get(&key) else {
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
    fn digits_pick_options_without_taking_what_is_typed() {
        let key = |source: &'static str| Keystroke::parse(source).unwrap();
        assert_eq!(option_key(&key("1"), false, false), Some(0));
        assert_eq!(option_key(&key("0"), false, false), None);
        assert_eq!(option_key(&key("ctrl-1"), false, false), None);
        // In the answer box a bare digit is text.
        assert_eq!(option_key(&key("1"), true, false), None);
        assert_eq!(option_key(&key("alt-9"), true, false), Some(8));
        assert_eq!(option_key(&key("ctrl-2"), true, false), None);
        assert_eq!(option_key(&key("ctrl-2"), true, true), Some(1));
        // Option+3 types "#" on a UK Mac keyboard, and "£" elsewhere.
        let typed = |text: &str| Keystroke {
            key_char: Some(text.to_owned()),
            ..key("alt-3")
        };
        assert_eq!(option_key(&typed("#"), true, true), None);
        assert_eq!(option_key(&typed("£"), true, true), Some(2));
    }
}
