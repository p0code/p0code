//! Root window: sidebar, thread feed, composer, command palette and settings.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use gpui_kit::component::input::{InputEvent, TextareaState};
use gpui_kit::component::message_scroller::MessageScroller;
use gpui_kit::component::{IconName, Root, Sizable as _, Theme, ThemeMode};
use gpui_kit::{
    App, AppContext as _, Context, Entity, FocusHandle, Focusable as _, InteractiveElement as _,
    IntoElement, KeyBinding, ParentElement as _, Render, SharedString,
    StatefulInteractiveElement as _, StyleRefinement, Styled as _, Subscription, Window, actions,
    div, px,
};
use p0_client::{ConnectionState, EnvKey, EnvironmentId, ShellState, ThreadState};
use p0_i18n::{Catalog, Key};
use p0_protocol::{ModelSelection, RuntimeMode};

use crate::attachments::{AttachmentImageCache, AttachmentTray};
use crate::bridge::{AppBridge, AttachedTerminal, NewThreadSetup};
use crate::cards::CardForms;
use crate::code_highlight::Highlights;
use crate::completions::Completion;
use crate::composer::render_composer;
use crate::feed::FeedState;
use crate::markdown::MarkdownCache;
use crate::motion;
use crate::right_panel::{PanelTab, RightPanel};
use crate::settings::{LocalPrefs, SECTIONS};

use crate::terminal::{DRAWER_ROWS, DrawerStep, TabAction, Tabs, ThreadKey, drawer_step};
use crate::theme::AppPalette;

mod calendar;
mod checkout;
mod chrome;
mod details;
mod drafts;
pub(crate) use drafts::ComposerKey;
mod context_breakdown;
mod context_ring;
mod drag;
pub(crate) mod find;
mod flow;
mod guest;
mod handoff;
mod hero;
mod history;
mod hover;
mod inbox;
mod linked;
mod list_motion;
mod mcp;
mod mcp_apps;
mod modal;
mod notify;
mod order_key;
mod outbox;
mod pages;
mod palette;
mod pr_dialog;
mod project_groups;
mod project_page;
mod thread_team;
pub(crate) use project_page::ProjectTarget;
mod project_icon;
mod pull_request;
mod questions;
mod queue;
pub(crate) mod rewind;
mod shelves;
mod sidebar;
mod thread_drag;
mod threads;
mod titlebar;
mod toasts;
mod transitions;
mod welcome;
pub(crate) use modal::{ModalState, SETTINGS_SIZE, USAGE_SIZE};
pub(crate) use outbox::SendIds;
pub(crate) use pages::PageKind;
use palette::Palette;
pub(crate) use pull_request::readable_rpc_error;
pub(crate) use sidebar::SIDEBAR_WIDTH;
pub(crate) use threads::Dialog;
use threads::Outcome;
pub(crate) use titlebar::set_process_name;
pub(crate) use transitions::MAX_PANEL_ANIMATION_MS;
use transitions::MotionState;

actions!(
    p0,
    [
        ToggleCommandPalette,
        FocusComposer,
        FindInThread,
        NextThread,
        PreviousThread,
        ToggleSidebar,
        OpenSettings,
        ToggleUsage,
        NewThread,
        NewScratchThread,
        ToggleTerminal,
        ToggleDiff,
        NavigateBack,
        NavigateForward,
    ]
);

/// `mod` in the web app's bindings: Cmd on macOS, Ctrl elsewhere. (This gpui cannot parse
/// `secondary-` without an OS argument, so it is resolved at compile time.)
macro_rules! mod_key {
    ($key:literal) => {
        if cfg!(target_os = "macos") {
            concat!("cmd-", $key)
        } else {
            concat!("ctrl-", $key)
        }
    };
}

/// The web app's default bindings for the same commands (`packages/shared/src/keybindings.ts`).
fn keybindings() -> Vec<KeyBinding> {
    vec![
        KeyBinding::new(mod_key!("k"), ToggleCommandPalette, None),
        KeyBinding::new(mod_key!("b"), ToggleSidebar, None),
        KeyBinding::new(mod_key!("shift-]"), NextThread, None),
        KeyBinding::new(mod_key!("shift-["), PreviousThread, None),
        KeyBinding::new(mod_key!("n"), NewThread, None),
        KeyBinding::new(mod_key!("shift-o"), NewThread, None),
        KeyBinding::new(mod_key!("alt-n"), NewScratchThread, None),
        KeyBinding::new(mod_key!(","), OpenSettings, None),
        // The web binds it `!terminalFocus`: in a terminal Ctrl+U clears the line.
        KeyBinding::new(mod_key!("u"), ToggleUsage, Some("!Terminal")),
        KeyBinding::new(mod_key!("l"), FocusComposer, None),
        KeyBinding::new(mod_key!("f"), FindInThread, Some("!Terminal")),
        KeyBinding::new(mod_key!("j"), ToggleTerminal, None),
        KeyBinding::new(mod_key!("d"), ToggleDiff, None),
        KeyBinding::new(mod_key!("["), NavigateBack, None),
        KeyBinding::new(mod_key!("]"), NavigateForward, None),
    ]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum View {
    Chat,
    Settings(&'static str),
    Usage,
    /// A full page in the main pane (pull requests, issues, workflows).
    Page(PageKind),
    Project,
}

pub struct P0App {
    pub(crate) bridge: Arc<AppBridge>,
    pub(crate) i18n: Catalog,
    pub(crate) prefs: LocalPrefs,
    pub(crate) view: View,
    pub(crate) shell: ShellState,
    pub(crate) thread: ThreadState,
    focus: FocusHandle,
    selected_thread_id: Option<String>,
    /// The environment the open thread is in. Every call about the open thread carries it.
    pub(crate) selected_env: EnvKey,
    /// The shells of the paired environments that are switched on.
    pub(crate) remote_shells: Vec<(EnvironmentId, ShellState)>,
    /// The environment a new thread is being drafted in.
    pub(crate) draft_env: EnvKey,
    /// What a lookup in an environment that has no shell returns.
    no_shell: ShellState,
    /// The open thread's project, once the thread is listed.
    selected_project_id: Option<String>,
    /// Project a new thread starts in when nothing is selected (New thread).
    draft_project_id: Option<String>,
    /// The linked environment's thread read in the chat pane, in place of a thread or draft.
    pub(crate) linked: Option<linked::LinkedTarget>,
    outcomes: Arc<Mutex<Vec<Outcome>>>,
    /// A new thread's first message is on its way.
    sending: HashSet<ComposerKey>,
    outbox: outbox::Outbox,
    dialog: Option<Dialog>,
    history: history::History,
    /// A press on a title row that may still become a window move.
    titlebar_pressed: bool,
    group_by_project: bool,
    /// The details card is open over a chat too narrow to dock it.
    details_popover: bool,
    checkout: checkout::Checkout,
    project_icons: project_icon::IconCache,
    /// Moves a snoozed row back into the list when its wake time passes.
    wake_timer: Option<(chrono::DateTime<chrono::Utc>, gpui_kit::Task<()>)>,
    /// Which threads are in the Working section, and when each last came back.
    inbox: inbox::InboxTracker,
    /// Moves a thread out of the Working section when its grace ends.
    inbox_timer: Option<(i64, gpui_kit::Task<()>)>,
    /// Which threads have been told of, and what to tell next.
    notifier: notify::ThreadNotifier,
    notify_timer: Option<(i64, gpui_kit::Task<()>)>,
    toasts: toasts::Toasts,
    welcome: welcome::Welcome,
    pub(crate) guest: guest::GuestUi,
    pub(crate) handoff: handoff::HandoffUi,
    toast_timer: Option<gpui_kit::Task<()>>,
    /// The window has focus, which is when toasts are shown and their clocks run.
    window_active: bool,
    /// The sidebar row under the pointer, which shows its action.
    hovered_row: Option<String>,
    /// Where the sidebar's list is scrolled, so cards out of sight are drawn as blanks.
    sidebar_scroll: gpui_kit::ScrollHandle,
    /// The card being dragged and what it is over.
    thread_drag: Option<thread_drag::DragState>,
    /// The card whose snooze menu is open, which keeps its actions on screen.
    snooze_menu_row: Option<String>,
    /// How many settled threads the shelf lists.
    settled_visible: usize,
    /// The thread opened but not yet reported as visited.
    visit_pending: Option<String>,
    /// The last visit reported, so one change is reported once.
    visited: Option<(String, String)>,
    pub(crate) feed: FeedState,
    pub(crate) md_cache: MarkdownCache,
    pub(crate) highlights: std::cell::RefCell<Highlights>,
    pub(crate) expanded_items: HashSet<String>,
    pub(crate) cards: CardForms,
    selected_model: Option<ModelSelection>,
    selected_runtime_mode: Option<RuntimeMode>,
    pub(crate) model_picker: crate::model_picker::PickerState,
    composer_input: Entity<TextareaState>,
    drafts: drafts::Drafts,
    queue: queue::QueueUi,
    rewind: rewind::RewindUi,
    find: Option<find::FindBar>,
    project_page: project_page::ProjectPage,
    pub(crate) palette: Option<Palette>,
    pub(crate) settings_ui: crate::settings::SettingsUiState,
    pub(crate) modal: ModalState,
    pub(crate) motion: MotionState,
    pub(crate) usage_ui: crate::usage::UsageUiState,
    pages: pages::Pages,
    terminal: Option<TerminalPane>,
    /// The threads whose terminal drawer is open.
    open_terminals: HashSet<ThreadKey>,
    active_terminals: HashMap<ThreadKey, String>,
    pub(crate) right_panel: RightPanel,
    pub(crate) attachments: AttachmentTray,
    pub(crate) attachment_images: AttachmentImageCache,
    pub(crate) completion: Completion,
    _subs: Vec<Subscription>,
}

struct TerminalPane {
    thread: ThreadKey,
    tabs: Tabs,
    focus: FocusHandle,
    size: (u16, u16),
}

impl P0App {
    pub fn new(bridge: Arc<AppBridge>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let prefs = LocalPrefs::load(bridge.home());
        let i18n = catalog_for(&prefs);
        let composer_input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .placeholder(i18n.tr(crate::composer::PLACEHOLDER).to_owned())
                .auto_grow(2, 8)
                .submit_on_enter(true)
        });
        let composer_sub = cx.subscribe_in(
            &composer_input,
            window,
            |this, _, event: &InputEvent, window, cx| match event {
                InputEvent::PressEnter { shift: false, .. } => this.submit_composer(window, cx),
                InputEvent::Change => {
                    this.save_composer_draft(cx);
                    this.update_completion(cx);
                }
                _ => {}
            },
        );
        let appearance_sub = cx.observe_window_appearance(window, |this, window, cx| {
            this.apply_theme(window, cx);
        });
        let activation_sub = cx.observe_window_activation(window, |this, window, cx| {
            this.window_active = window.is_window_active();
            this.toast_tick(cx);
            if window.is_window_active() {
                this.sync_visit(window);
            } else {
                this.set_model_picker_open(false, window, cx);
            }
        });

        // One repaint per frame at most, and none while nothing changes.
        let link_app = cx.entity().downgrade();
        cx.set_global(crate::preview::LinkTarget { app: link_app });
        let waiter = bridge.clone();
        cx.spawn_in(window, async move |this, cx| {
            loop {
                waiter.changed().await;
                cx.background_executor()
                    .timer(Duration::from_millis(16))
                    .await;
                if this
                    .update_in(cx, |app, window, cx| app.on_bridge_change(window, cx))
                    .is_err()
                {
                    break;
                }
            }
        })
        .detach();

        let motion = MotionState::new(bridge.home(), prefs.sidebar_hidden);
        let mut app = Self {
            motion,
            shell: bridge.shell_state(),
            thread: bridge.thread_state(),
            drafts: drafts::Drafts::load(bridge.home()),
            project_page: Default::default(),
            queue: Default::default(),
            rewind: Default::default(),
            find: None,
            bridge,
            i18n,
            prefs,
            view: View::Chat,
            focus: cx.focus_handle(),
            selected_thread_id: None,
            selected_env: EnvKey::Local,
            draft_env: EnvKey::Local,
            remote_shells: Vec::new(),
            no_shell: ShellState::default(),
            selected_project_id: None,
            draft_project_id: None,
            linked: None,
            outcomes: Arc::default(),
            sending: HashSet::new(),
            outbox: Default::default(),
            dialog: None,
            history: Default::default(),
            titlebar_pressed: false,
            group_by_project: false,
            details_popover: false,
            checkout: Default::default(),
            project_icons: Default::default(),
            wake_timer: None,
            inbox: Default::default(),
            inbox_timer: None,
            notifier: Default::default(),
            notify_timer: None,
            toasts: Default::default(),
            welcome: Default::default(),
            guest: Default::default(),
            handoff: Default::default(),
            toast_timer: None,
            window_active: true,
            hovered_row: None,
            sidebar_scroll: gpui_kit::ScrollHandle::new(),
            thread_drag: None,
            snooze_menu_row: None,
            settled_visible: sidebar::SETTLED_INITIAL,
            visit_pending: None,
            visited: None,
            feed: FeedState::new(cx),
            md_cache: MarkdownCache::new(),
            highlights: Default::default(),
            expanded_items: HashSet::new(),
            cards: CardForms::default(),
            selected_model: None,
            selected_runtime_mode: None,
            model_picker: Default::default(),
            composer_input,
            palette: None,
            settings_ui: crate::settings::SettingsUiState::default(),
            modal: ModalState::new(cx.focus_handle()),
            usage_ui: Default::default(),
            pages: Default::default(),
            terminal: None,
            open_terminals: HashSet::new(),
            active_terminals: HashMap::new(),
            right_panel: RightPanel::new(cx),
            attachments: AttachmentTray::default(),
            attachment_images: AttachmentImageCache::default(),
            completion: Completion::default(),
            _subs: vec![composer_sub, appearance_sub, activation_sub],
        };
        app.apply_theme(window, cx);
        app
    }

    fn on_bridge_change(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.shell = self.bridge.shell_state();
        self.remote_shells = self.bridge.remote_shells();
        self.settle_onboarding();
        self.thread = self.bridge.thread_state();
        self.adopt_server_theme(window, cx);
        self.sync_project_icons(cx);
        self.arm_wake_timer(cx);
        self.observe_inbox(cx);
        self.sync_notifications(cx);
        self.surface_errors(cx);
        self.handle_outcomes(window, cx);
        self.sync_selection(window, cx);
        self.sync_queued_edit(window, cx);
        self.sync_rewind(window, cx);
        self.sync_checkout(cx);
        self.sync_visit(window);
        self.sync_feed(cx);
        self.cards.retain_pending(&self.thread);
        self.sync_right_panel();
        cx.notify();
    }

    pub fn bridge(&self) -> &Arc<AppBridge> {
        &self.bridge
    }

    pub fn i18n(&self) -> &Catalog {
        &self.i18n
    }

    /// The width the sidebar takes this frame, which is partway while it slides.
    pub(crate) fn sidebar_width(&self) -> f32 {
        self.motion.sidebar
    }

    pub(crate) fn is_launching(&self) -> bool {
        self.composer_key()
            .is_some_and(|key| self.sending.contains(&key))
    }

    pub fn selected_thread_id(&self) -> Option<&str> {
        self.selected_thread_id.as_deref()
    }

    /// The shell of `env`: its projects and threads. An environment that is gone has none.
    pub(crate) fn shell_of(&self, env: &EnvKey) -> &ShellState {
        match env {
            EnvKey::Local => &self.shell,
            EnvKey::Remote(id) => self
                .remote_shells
                .iter()
                .find(|(remote, _)| remote == id)
                .map_or(&self.no_shell, |(_, shell)| shell),
        }
    }

    /// The shell the open thread is listed in.
    pub(crate) fn selected_shell(&self) -> &ShellState {
        self.shell_of(&self.selected_env)
    }

    /// The label of a remote, for where a thread lives.
    pub(crate) fn environment_label(&self, env: &EnvKey) -> Option<String> {
        let id = env.remote()?;
        self.bridge
            .remote_environments()
            .into_iter()
            .find(|view| &view.id == id)
            .map(|view| view.label)
    }

    /// What a new thread starts with when the user picked nothing. The composer shows this same
    /// value, so what it displays is what a send uses. Without loaded settings it is the
    /// supervised mode, never full access.
    pub fn default_runtime_mode(&self) -> RuntimeMode {
        // This machine's default is a setting of this machine's server.
        if !self.composer_env().is_local() {
            return RuntimeMode::ApprovalRequired;
        }
        self.bridge
            .server_settings()
            .map(|s| crate::settings::GeneralServerSettings::from_json(&s).default_runtime_mode)
            .unwrap_or(RuntimeMode::ApprovalRequired)
    }

    pub fn selected_runtime_mode(&self) -> Option<RuntimeMode> {
        self.selected_runtime_mode
    }

    /// Whether the picker is on screen, which includes fading out.
    pub fn model_picker_visible(&self) -> bool {
        self.model_picker.open || self.motion.picker > 0.0
    }

    pub fn model_picker_open(&self) -> bool {
        self.model_picker.open
    }

    pub fn composer_input(&self) -> &Entity<TextareaState> {
        &self.composer_input
    }

    pub(crate) fn palette_colors(&self, window: &Window) -> AppPalette {
        AppPalette::for_choice(self.prefs.theme, &self.prefs.themes, window.appearance())
    }

    pub(crate) fn apply_theme(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let dark = self.prefs.theme.is_dark(window.appearance());
        let mode = if dark {
            ThemeMode::Dark
        } else {
            ThemeMode::Light
        };
        Theme::change(mode, Some(window), cx);
        crate::theme::apply_component_theme(self.prefs.themes.variant(dark), dark, cx);
        crate::math_render::clear(cx);
        cx.notify();
    }

    pub(crate) fn set_prefs(
        &mut self,
        prefs: LocalPrefs,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let language_changed = prefs.language != self.prefs.language;
        self.prefs = prefs;
        self.prefs.save();
        if language_changed {
            self.i18n = catalog_for(&self.prefs);
        }
        self.apply_theme(window, cx);
    }

    /// One timer for the next snooze to run out; nothing repaints while it waits.
    fn arm_wake_timer(&mut self, cx: &mut Context<Self>) {
        let now = chrono::Utc::now();
        let next = shelves::next_wake(&self.shell.threads, now);
        if next == self.wake_timer.as_ref().map(|(at, _)| *at) {
            return;
        }
        self.wake_timer = next.map(|at| {
            let delay = (at - now).to_std().unwrap_or_default() + Duration::from_millis(250);
            let task = cx.spawn(async move |this, cx| {
                cx.background_executor().timer(delay).await;
                this.update(cx, |app, cx| {
                    app.wake_timer = None;
                    app.arm_wake_timer(cx);
                    cx.notify();
                })
                .ok();
            });
            (at, task)
        });
    }

    /// Takes up a theme or color scheme set on the server (`t3 theme set`), once per set.
    fn adopt_server_theme(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(settings) = self.bridge.server_settings() else {
            return;
        };
        let mut prefs = self.prefs.clone();
        if prefs.adopt_server_theme(&settings) {
            self.set_prefs(prefs, window, cx);
        }
    }

    pub fn pick_model(&mut self, selection: ModelSelection, cx: &mut Context<Self>) {
        self.selected_model = Some(selection.clone());
        // The last model is a default for new threads here; another environment's model is not.
        if self.composer_env().is_local() {
            self.prefs.last_model = Some(selection.clone());
            self.prefs.save();
        }
        self.model_picker.open = false;
        self.save_composer_draft(cx);
        // The rewrite of a queued message carries its own model.
        if self.queued_edit_key().is_none()
            && let Some(tid) = &self.selected_thread_id
        {
            self.bridge
                .set_model_selection(&self.selected_env, tid.clone(), selection);
        }
        cx.notify();
    }

    pub fn set_runtime_mode(&mut self, mode: RuntimeMode, cx: &mut Context<Self>) {
        self.selected_runtime_mode = Some(mode);
        self.save_composer_draft(cx);
        if let Some(tid) = &self.selected_thread_id {
            self.bridge
                .set_runtime_mode(&self.selected_env, tid.clone(), mode);
        }
        cx.notify();
    }

    pub fn stop_active_thread(&mut self, cx: &mut Context<Self>) {
        if let Some(tid) = self.selected_thread_id.clone() {
            let active_run = self.thread.active_run_id().map(ToOwned::to_owned);
            self.bridge.stop_thread(&self.selected_env, tid, active_run);
            cx.notify();
        }
    }

    pub fn submit_composer(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.sync_composer_draft(window, cx);
        let Some(key) = self.composer_key() else {
            return;
        };
        if let Some(reason) = self.handoff_send_block() {
            self.bridge.set_notice(reason);
            return;
        }
        let text = self.composer_input.read(cx).value().trim().to_owned();
        let attachments = self.attachments.ready();
        if self.sending.contains(&key)
            || self.rewinding_here()
            // A queued message may still hold files of its own.
            || (text.is_empty()
                && attachments.is_empty()
                && !matches!(key, ComposerKey::Queued(..)))
            || self.attachments.blocks_send()
        {
            return;
        }
        if matches!(key, ComposerKey::Queued(..)) {
            return self.save_queued_edit(text, cx);
        }
        if let Some(tid) = self.selected_thread_id.clone() {
            let active_run = self.thread.active_run_id().map(ToOwned::to_owned);
            self.sending.insert(key.clone());
            let ids = self.outbox.ids(&key, None, &text, &attachments);
            let outcomes = self.outcomes.clone();
            self.bridge.send_message(
                &self.selected_env,
                tid,
                ids,
                text,
                attachments,
                self.selected_model.clone(),
                active_run,
                move |result| outcomes.lock().unwrap().push(Outcome::Sent(key, result)),
            );
        } else if let (ComposerKey::Draft(draft_id), Some(project_id)) =
            (&key, self.draft_project_id.clone())
        {
            let draft_id = *draft_id;
            let Some(model) = self.composer_model() else {
                return;
            };
            // The message stays until the new worktree has a base or the switch lands.
            let Some(workspace) = self.launch_strategy() else {
                self.report_blocked_launch(cx);
                return;
            };
            let runtime_mode = self
                .selected_runtime_mode
                .unwrap_or_else(|| self.default_runtime_mode());
            let ids = self
                .outbox
                .ids(&key, Some(&project_id), &text, &attachments);
            self.sending.insert(key);
            let outcomes = self.outcomes.clone();
            let env = self.draft_env.clone();
            let launched_in = env.clone();
            self.bridge.launch_thread(
                &env,
                NewThreadSetup {
                    project_id,
                    model_selection: model,
                    runtime_mode,
                    workspace_strategy: workspace,
                },
                ids,
                Some(text),
                attachments,
                move |result| {
                    outcomes
                        .lock()
                        .unwrap()
                        .push(Outcome::Launched(draft_id, launched_in, result));
                },
            );
            // The message stays in the composer until the thread exists.
            cx.notify();
            return;
        } else {
            return;
        }
        self.feed.follow_tail(cx);
        cx.notify();
    }

    pub(crate) fn open_thread(&mut self, thread_id: String, cx: &mut Context<Self>) {
        self.open_thread_in(EnvKey::Local, thread_id, cx);
    }

    /// Opens a thread of `env`. The environment is part of what is opened: the same id in another
    /// environment is another thread.
    pub(crate) fn open_thread_in(
        &mut self,
        env: EnvKey,
        thread_id: String,
        cx: &mut Context<Self>,
    ) {
        self.close_toasts_where(
            |spec| env.is_local() && spec.thread.as_deref() == Some(thread_id.as_str()),
            cx,
        );
        self.sync_workspace_environment(&env);
        self.view = View::Chat;
        self.dialog = None;
        self.draft_project_id = None;
        self.leave_draft();
        self.linked = None;
        if self.selected_env == env
            && self.selected_thread_id.as_deref() == Some(thread_id.as_str())
        {
            cx.notify();
            return;
        }
        if !env.is_local() {
            self.reset_completions();
        }
        self.selected_env = env.clone();
        self.selected_thread_id = Some(thread_id.clone());
        self.visit_pending = Some(thread_id.clone());
        self.selected_project_id = self
            .shell_of(&env)
            .thread_by_id(&thread_id)
            .map(|t| t.project_id.clone());
        // The thread to come back to is a local one: a remote's id means nothing here.
        if env.is_local() && self.prefs.last_thread_id.as_ref() != Some(&thread_id) {
            self.prefs.last_thread_id = Some(thread_id.clone());
            self.prefs.save();
        }
        self.selected_model = None;
        self.selected_runtime_mode = None;
        self.model_picker.open = false;
        self.expanded_items.clear();
        self.bridge.select_thread(&env, thread_id);
        self.thread = self.bridge.thread_state();
        self.sync_checkout(cx);
        self.sync_feed(cx);
        self.sync_right_panel();
        cx.notify();
    }

    fn step_thread(&mut self, forward: bool, cx: &mut Context<Self>) {
        let ids: Vec<String> = self
            .sidebar_threads()
            .iter()
            .map(|t| t.id.clone())
            .collect();
        if ids.is_empty() {
            return;
        }
        let current = self
            .selected_thread_id
            .as_ref()
            .and_then(|id| ids.iter().position(|t| t == id));
        let next = match (current, forward) {
            (Some(i), true) => (i + 1) % ids.len(),
            (Some(i), false) => (i + ids.len() - 1) % ids.len(),
            (None, _) => 0,
        };
        self.open_thread(ids[next].clone(), cx);
    }

    fn focus_composer(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.view = View::Chat;
        let handle = self.composer_input.focus_handle(cx);
        window.focus(&handle, cx);
        cx.notify();
    }

    fn toggle_sidebar(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let mut prefs = self.prefs.clone();
        prefs.sidebar_hidden = !prefs.sidebar_hidden;
        self.panel_moved();
        self.set_prefs(prefs, window, cx);
    }

    /// The folder a new thread will start in, while one is being drafted.
    pub(crate) fn draft_project_root(&self) -> Option<String> {
        Some(self.draft_project()?.workspace_root.clone())
    }

    /// The project the new thread is being drafted in, from its environment.
    pub(crate) fn draft_project(&self) -> Option<&p0_protocol::ProjectShell> {
        let id = self.draft_project_id.as_deref()?;
        self.shell_of(&self.draft_env)
            .projects
            .iter()
            .find(|p| p.id == id)
    }

    /// A thread's folder: its worktree, else its project's root.
    pub(crate) fn thread_cwd(&self, thread_id: &str) -> Option<String> {
        let shell = self.selected_shell();
        let thread = shell.thread_by_id(thread_id)?;
        thread.worktree_path.clone().or_else(|| {
            shell
                .projects
                .iter()
                .find(|p| p.id == thread.project_id)
                .map(|p| p.workspace_root.clone())
        })
    }

    fn sync_workspace_environment(&mut self, env: &EnvKey) {
        if self.composer_env() != env {
            self.attachments.clear();
            self.reset_completions();
        }
    }

    fn terminal_cols(&self, window: &Window, cx: &Context<Self>) -> u16 {
        let sidebar = if self.prefs.sidebar_hidden {
            0.0
        } else {
            272.0
        };
        let width =
            f32::from(window.viewport_size().width) - sidebar - self.right_panel.width() - 24.0;
        (width / self.terminal_font(cx).1).clamp(20.0, 400.0) as u16
    }

    fn toggle_terminal(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(thread) = self.thread_on_screen() else {
            return;
        };
        self.panel_moved();
        if self.open_terminals.remove(&thread) {
            // The screen stays to slide away with the drawer.
            self.motion.leaving_terminal = self.take_terminal();
            window.focus(&self.focus, cx);
        } else if self.thread_cwd(&thread.1).is_some() {
            self.open_terminals.insert(thread);
            self.sync_terminal(window, cx);
            self.focus_terminal(window, cx);
            self.view = View::Chat;
        }
        cx.notify();
    }

    fn thread_on_screen(&self) -> Option<ThreadKey> {
        let id = self.selected_thread_id.clone()?;
        Some((self.selected_env.clone(), id))
    }

    fn take_terminal(&mut self) -> Option<TerminalPane> {
        let pane = self.terminal.take()?;
        self.active_terminals
            .insert(pane.thread.clone(), pane.tabs.active.clone());
        Some(pane)
    }

    fn terminal_step(&self) -> DrawerStep {
        let drawer = self.terminal.as_ref().map(|t| &t.thread);
        drawer_step(
            drawer,
            self.thread_on_screen().as_ref(),
            &self.open_terminals,
        )
    }

    /// Shows the drawer of the thread on screen, if that thread has one open.
    fn sync_terminal(&mut self, window: &Window, cx: &mut Context<Self>) {
        let on_screen = self.thread_on_screen();
        if self.motion.leaving_terminal.as_ref().map(|t| &t.thread) != on_screen.as_ref() {
            self.motion.leaving_terminal = None;
        }
        let step = self.terminal_step();
        if step == DrawerStep::Keep {
            if let Some(pane) = &mut self.terminal
                && !pane.tabs.sync(&self.bridge, pane.size)
            {
                self.open_terminals.remove(&pane.thread);
                self.terminal = None;
                cx.notify();
            }
            return;
        }
        self.take_terminal();
        let Some(thread) = on_screen.filter(|_| step == DrawerStep::Attach) else {
            return;
        };
        // Known once the environment has listed the thread.
        let Some(cwd) = self.thread_cwd(&thread.1) else {
            return;
        };
        let size = (self.terminal_cols(window, cx), DRAWER_ROWS);
        self.terminal = Some(TerminalPane {
            tabs: Tabs::new(
                &self.bridge,
                thread.clone(),
                cwd,
                self.active_terminals.remove(&thread),
            ),
            thread,
            focus: cx.focus_handle(),
            size,
        });
    }

    pub(crate) fn focus_terminal(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(t) = &self.terminal {
            window.focus(&t.focus, cx);
            cx.notify();
        }
    }

    pub(crate) fn current_terminal(&self) -> Option<&AttachedTerminal> {
        self.terminal
            .as_ref()
            .filter(|_| self.terminal_step() == DrawerStep::Keep)?
            .tabs
            .current()
    }

    pub(crate) fn terminal_action(
        &mut self,
        action: TabAction,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.terminal_step() == DrawerStep::Keep
            && let Some(pane) = &mut self.terminal
        {
            pane.tabs.action(action, &self.bridge, pane.size);
            self.focus_terminal(window, cx);
        }
    }

    /// Keeps the session's size in step with the window.
    fn sync_terminal_size(&mut self, window: &Window, cx: &Context<Self>) {
        if self.terminal.is_none() {
            return;
        }
        let size = (self.terminal_cols(window, cx), DRAWER_ROWS);
        let t = self.terminal.as_mut().unwrap();
        if size != t.size {
            t.size = size;
            t.tabs.resize(size);
        }
    }

    /// Reports the open thread as seen, like the web's visit tracker: once when it is opened and
    /// again when a run finishes in front of the user.
    fn sync_visit(&mut self, window: &Window) {
        if self.view != View::Chat || !window.is_window_active() {
            return;
        }
        let Some(thread) = self
            .selected_thread_id
            .as_deref()
            .and_then(|id| self.selected_shell().thread_by_id(id))
        else {
            return;
        };
        let opened = self.visit_pending.as_deref() == Some(thread.id.as_str());
        // A woken thread is seen up to its wake, which clears the Woke status.
        let now = chrono::Utc::now();
        let woke = shelves::is_woke(thread, now)
            .then(|| shelves::woke_at(thread, now))
            .flatten();
        let seen_to = match woke {
            Some(woke) => woke.to_owned().max(thread.updated_at.clone()),
            None => thread.updated_at.clone(),
        };
        let visit = (thread.id.clone(), seen_to);
        if opened {
            self.visit_pending = None;
        } else if !(sidebar::has_unseen_completion(thread) || woke.is_some())
            || self.visited.as_ref() == Some(&visit)
        {
            return;
        }
        self.visited = Some(visit.clone());
        self.bridge
            .visit_thread(&self.selected_env.clone(), visit.0, visit.1, opened);
    }

    /// What the main pane shows now, for back and forward.
    fn place(&self) -> Option<history::Place> {
        match self.view {
            View::Settings(path) => Some(history::Place::Settings(path)),
            View::Usage => Some(history::Place::Usage),
            View::Page(kind) => Some(history::Place::Page(kind)),
            View::Project => self
                .project_page
                .target
                .clone()
                .map(history::Place::Project),
            View::Chat => self
                .selected_thread_id
                .clone()
                .map(|id| match &self.selected_env {
                    EnvKey::Local => history::Place::Thread(id),
                    EnvKey::Remote(env) => history::Place::RemoteThread(env.clone(), id),
                })
                .or_else(|| self.linked.clone().map(history::Place::Linked))
                .or_else(|| self.drafts.active.map(history::Place::Draft)),
        }
    }

    fn place_exists(&self, place: &history::Place) -> bool {
        match place {
            history::Place::Thread(id) => self.shell.thread_by_id(id).is_some_and(flow::is_live),
            history::Place::RemoteThread(env, id) => self
                .shell_of(&EnvKey::Remote(env.clone()))
                .thread_by_id(id)
                .is_some_and(flow::is_live),
            history::Place::Draft(id) => self.drafts.contains(id),
            history::Place::Project(target) => self.project_at(target).is_some(),
            history::Place::Linked(_)
            | history::Place::Settings(_)
            | history::Place::Usage
            | history::Place::Page(_) => true,
        }
    }

    fn go_history(&mut self, forward: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Self {
            history,
            shell,
            remote_shells,
            drafts,
            ..
        } = self;
        let step = history.go(forward, |place| match place {
            history::Place::Thread(id) => shell.thread_by_id(id).is_some_and(flow::is_live),
            history::Place::RemoteThread(env, id) => remote_shells
                .iter()
                .find(|(remote, _)| remote == env)
                .is_some_and(|(_, shell)| shell.thread_by_id(id).is_some_and(flow::is_live)),
            history::Place::Draft(id) => drafts.contains(id),
            history::Place::Project(target) => {
                let selected = match &target.env {
                    EnvKey::Local => Some(&*shell),
                    EnvKey::Remote(id) => remote_shells
                        .iter()
                        .find(|(env, _)| env == id)
                        .map(|(_, shell)| shell),
                };
                selected.is_some_and(|shell| shell.projects.iter().any(|p| p.id == target.id))
            }
            history::Place::Linked(_)
            | history::Place::Settings(_)
            | history::Place::Usage
            | history::Place::Page(_) => true,
        });
        match step {
            Some(history::Place::Linked(target)) => self.open_linked(target, cx),
            Some(history::Place::Thread(id)) => self.open_thread(id, cx),
            Some(history::Place::RemoteThread(env, id)) => {
                self.open_thread_in(EnvKey::Remote(env), id, cx)
            }
            Some(history::Place::Draft(id)) => self.reopen_draft(id, window, cx),
            Some(history::Place::Settings(path)) => self.open_settings(path, cx),
            Some(history::Place::Usage) => self.open_usage(cx),
            Some(history::Place::Page(kind)) => self.open_page(kind, window, cx),
            Some(history::Place::Project(target)) => self.open_project_page(target, window, cx),
            None => {}
        }
    }

    pub(crate) fn open_settings(&mut self, path: &'static str, cx: &mut Context<Self>) {
        // Archived threads change while Settings is closed, and the page keeps no live feed.
        self.settings_ui.archived.mark_stale();
        self.settings_ui.deploy.mark_stale();
        self.open_modal(View::Settings(path), cx);
    }

    /// Another section of the open Settings page; like the web, it does not add to history.
    pub(crate) fn select_settings_section(&mut self, path: &'static str, cx: &mut Context<Self>) {
        if matches!(self.view, View::Settings(_)) {
            self.history.replace(history::Place::Settings(path));
        }
        self.open_settings(path, cx);
    }

    fn render_connection_chip(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let state = self.bridge.connection_state();
        let (dot_color, label, action) = match &state {
            ConnectionState::Connected => (
                palette.success,
                self.i18n.get(Key::Connected).to_owned(),
                None,
            ),
            ConnectionState::Connecting => (
                palette.warning,
                self.i18n.get(Key::Connecting).to_owned(),
                None,
            ),
            ConnectionState::Reconnecting { attempt, .. } => (
                palette.warning,
                format!("{} (#{attempt})", self.i18n.get(Key::Reconnecting)),
                Some(self.i18n.get(Key::Reconnect).to_owned()),
            ),
            ConnectionState::SignedOutElsewhere { retry_in_ms } => (
                palette.warning,
                match retry_in_ms {
                    Some(ms) => format!(
                        "{} · {}s",
                        self.i18n.tr("Signed in from another desktop app"),
                        ms.div_ceil(1000)
                    ),
                    None => self
                        .i18n
                        .tr("Signed in from another desktop app")
                        .to_owned(),
                },
                Some(self.i18n.tr("Sign in here").to_owned()),
            ),
            ConnectionState::Disconnected => (
                palette.muted_foreground,
                self.i18n.get(Key::NotConnected).to_owned(),
                Some(self.i18n.get(Key::Reconnect).to_owned()),
            ),
            ConnectionState::AuthFailed(msg) | ConnectionState::Mismatch(msg) => (
                palette.error,
                format!("{}: {msg}", self.i18n.get(Key::Error)),
                Some(self.i18n.get(Key::Retry).to_owned()),
            ),
        };

        // The web's connection dot pings while it is trying.
        let trying = matches!(
            state,
            ConnectionState::Connecting | ConnectionState::Reconnecting { .. }
        );
        let mut chip = div()
            .flex()
            .items_center()
            .gap(px(6.0))
            .min_w_0()
            .text_xs()
            .text_color(palette.muted_foreground)
            .child(motion::status_dot(7.0, dot_color, trying))
            // This one has to be read whole to be understood, so it wraps.
            .child({
                let text = div().min_w_0().child(SharedString::from(label));
                if matches!(state, ConnectionState::SignedOutElsewhere { .. }) {
                    text
                } else {
                    text.truncate()
                }
            });
        if let Some(action) = action {
            let bridge = self.bridge.clone();
            chip = chip.child(
                div()
                    .id("conn-reconnect-btn")
                    .flex_none()
                    .px(px(6.0))
                    .py(px(2.0))
                    .rounded(px(4.0))
                    .bg(palette.primary)
                    .text_color(palette.primary_foreground)
                    .cursor_pointer()
                    .on_click(cx.listener(move |_, _, _, _| bridge.reconnect_now()))
                    .child(SharedString::from(action)),
            );
        }
        chip
    }

    fn render_chat(
        &mut self,
        palette: AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> gpui_kit::AnyElement {
        if self.linked.is_some() {
            return self.render_linked(palette, window, cx);
        }
        let header = self.render_chat_header(&palette, window, cx);

        // The composer and the "Scroll to end" pill sit in the feed's lane.
        let (left, lane) = self.lane(window);
        let main = f32::from(window.viewport_size().width)
            - self.sidebar_width()
            - self.motion.right_panel;
        let off_center = main / 2.0 - (left + lane / 2.0);

        let body = if self.thread.projection.is_some() {
            let view = cx.entity();
            let scroll_label = SharedString::from(self.i18n.tr("Scroll to end").to_owned());
            MessageScroller::new(
                "thread-feed",
                self.feed.state.clone(),
                move |ix, window, cx| {
                    view.update(cx, |this, cx| this.render_feed_row(ix, palette, window, cx))
                },
            )
            .with_jump_button_label(scroll_label.clone())
            .with_jump_button_renderer(move |button| {
                button
                    .label(scroll_label)
                    .icon(IconName::ChevronDown)
                    .xsmall()
            })
            // The list centers the button in the pane; the margin moves it onto the lane.
            .with_jump_button_style(StyleRefinement::default().mr(px(off_center * 2.0)))
            // Rows carry their own lane and gaps, so the list's row padding goes.
            .with_row_style(
                StyleRefinement::default()
                    .pl(px(0.0))
                    .pr(px(0.0))
                    .pb(px(0.0)),
            )
            .with_list_style(
                StyleRefinement::default()
                    .pt(px(crate::feed::TOP_PADDING))
                    .pb(px(0.0)),
            )
            .size_full()
            .into_any_element()
        } else if self.selected_thread_id.is_none()
            && self.draft_project_id.is_none()
            && self.shell.synchronized
        {
            if self.welcome_visible() {
                self.render_welcome(&palette, cx)
            } else {
                self.render_no_projects(&palette, cx)
            }
        } else {
            let text = if self.selected_thread_id.is_some() {
                self.i18n.get(Key::LoadingMessages).to_owned()
            } else if self.draft_project_id.is_some() {
                String::new()
            } else {
                self.i18n.get(Key::Loading).to_owned()
            };
            div()
                .size_full()
                .flex()
                .items_center()
                .justify_center()
                .text_sm()
                .text_color(palette.muted_foreground)
                .child(SharedString::from(text))
                .into_any_element()
        };

        let details = self.render_details_card(&palette, window, cx);
        let pane = div()
            .relative()
            .flex_1()
            .min_w_0()
            .h_full()
            .flex()
            .flex_col()
            .bg(palette.background)
            .child(header);
        self.sync_terminal_size(window, cx);
        // The composer's own 16px padding sits outside the lane.
        let drawer = self.render_question_drawer(&palette, window, cx);
        let handoff_banner = self.render_handoff_banner(&palette, cx);
        let queue = self.render_queue(&palette, cx);
        let composer = div()
            .w_full()
            .flex_none()
            .pl(px((left - 16.0).max(0.0)))
            .child(
                div()
                    .w(px(lane + 32.0))
                    .flex()
                    .flex_col()
                    .children(queue)
                    .children(drawer.map(|d| div().px(px(16.0)).child(d)))
                    .children(handoff_banner)
                    .child(render_composer(self, &palette, cx)),
            );
        let pane = if self.selected_thread_id.is_some() {
            let find = self.render_find(&palette, cx);
            pane.child(
                div()
                    .relative()
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .child(body)
                    .children(find),
            )
            .child(composer)
        } else if self.draft_project_id.is_some() {
            // The web's draft hero: the headline and composer sit together mid-pane.
            pane.child(div().flex_1().min_h_0())
                .child(
                    div()
                        .w_full()
                        .flex_none()
                        .pl(px((left - 16.0).max(0.0)))
                        .child(
                            div()
                                .w(px(lane + 32.0))
                                .child(self.render_draft_hero(&palette, cx)),
                        ),
                )
                .child(composer)
                // The web's hero sits above center, clear of where menus open.
                .child(div().flex_1().min_h_0())
                .child(div().flex_none().h(px(72.0)))
        } else {
            // Nothing to send to yet, so no composer.
            pane.child(div().flex_1().min_h_0().w_full().child(body))
        };
        // Last, so it stays above the feed.
        match self
            .terminal
            .as_ref()
            .or(self.motion.leaving_terminal.as_ref())
        {
            Some(t) if self.motion.terminal > 0.0 => pane
                .child(
                    div()
                        .w_full()
                        .flex_none()
                        .h(px(self.motion.terminal))
                        .overflow_hidden()
                        .child(self.render_terminal(&t.focus, &t.tabs, &palette, window, cx)),
                )
                .children(details)
                .into_any_element(),
            _ => pane.children(details).into_any_element(),
        }
    }
}

impl Render for P0App {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.sync_composer_draft(window, cx);
        self.sync_terminal(window, cx);
        self.highlights.get_mut().next_frame();
        let palette = self.palette_colors(window);
        if let Some(place) = self.place() {
            self.history.visit(place);
        }
        self.sample_motion(window, cx);
        let relay_on_screen = matches!(
            self.view,
            View::Settings("/settings/access" | "/settings/connections")
        ) || matches!(
            self.dialog,
            Some(threads::Dialog::GuestShare(_) | threads::Dialog::UseInAnotherApp(_))
        );
        self.sync_relay_poll(relay_on_screen, cx);
        self.sync_guest_expiry(cx);
        self.sync_clients_stream(self.view == View::Settings("/settings/access"));
        // A webview paints over everything the app draws, so a modal hides it, and so does a
        // panel that is still sliding.
        self.sync_webview_visibility(
            self.view == View::Chat
                && !self.motion.modal_visible()
                && self.motion.right_panel >= self.right_panel.width(),
        );
        // Whatever had focus in the modal is gone now, and shortcuts follow focus.
        if self.view == View::Chat && std::mem::take(&mut self.modal.shown) {
            let composer = self.composer_input.focus_handle(cx);
            let opener = self.modal.opener.take().filter(|opener| {
                *opener == composer || self.terminal.as_ref().is_some_and(|t| t.focus == *opener)
            });
            if !composer.is_focused(window) {
                window.focus(opener.as_ref().unwrap_or(&self.focus), cx);
            }
        }
        // A closed menu or dialog can leave nothing focused, which would silence shortcuts.
        if window.focused(cx).is_none() {
            let target = if self.modal_open() {
                &self.modal.focus
            } else {
                &self.focus
            };
            window.focus(target, cx);
        }
        let mut root =
            div()
                .id("p0-root")
                .role(gpui_kit::Role::Application)
                .aria_label("p0Code")
                .key_context("P0App")
                .track_focus(&self.focus)
                .on_key_down(cx.listener(|this, event, window, cx| {
                    if this.question_key(event, window, cx) {
                        cx.stop_propagation();
                    }
                }))
                .on_action(cx.listener(|this, _: &ToggleCommandPalette, window, cx| {
                    this.toggle_palette(window, cx)
                }))
                // The page behind a modal is inert: its shortcuts wait until it closes.
                .on_action(cx.listener(|this, _: &FocusComposer, window, cx| {
                    if !this.modal_open() {
                        this.focus_composer(window, cx)
                    }
                }))
                .on_action(
                    cx.listener(|this, _: &FindInThread, window, cx| this.open_find(window, cx)),
                )
                .on_action(cx.listener(|this, _: &NextThread, _, cx| {
                    if !this.modal_open() {
                        this.step_thread(true, cx)
                    }
                }))
                .on_action(cx.listener(|this, _: &PreviousThread, _, cx| {
                    if !this.modal_open() {
                        this.step_thread(false, cx)
                    }
                }))
                .on_action(cx.listener(|this, _: &NavigateBack, window, cx| {
                    this.go_history(false, window, cx)
                }))
                .on_action(cx.listener(|this, _: &NavigateForward, window, cx| {
                    this.go_history(true, window, cx)
                }))
                .on_action(cx.listener(|this, _: &titlebar::AboutApp, _, cx| {
                    this.open_settings("/settings/about", cx)
                }))
                .on_action(cx.listener(|this, _: &ToggleSidebar, window, cx| {
                    if !this.modal_open() {
                        this.toggle_sidebar(window, cx)
                    }
                }))
                .on_action(cx.listener(|this, _: &OpenSettings, _, cx| {
                    this.open_settings(SECTIONS[0].path, cx)
                }))
                .on_action(cx.listener(|this, _: &ToggleUsage, _, cx| this.toggle_usage(cx)))
                .on_action(cx.listener(|this, _: &NewThread, window, cx| {
                    this.start_new_thread(None, window, cx)
                }))
                .on_action(
                    cx.listener(|this, _: &NewScratchThread, _, cx| this.start_scratch_thread(cx)),
                )
                .on_action(cx.listener(|this, _: &ToggleTerminal, window, cx| {
                    if !this.modal_open() {
                        this.toggle_terminal(window, cx)
                    }
                }))
                .on_action(cx.listener(|this, _: &ToggleDiff, _, cx| {
                    if !this.modal_open() && !this.reading_linked() {
                        this.toggle_right_panel(PanelTab::Diff, cx)
                    }
                }))
                .relative()
                .size_full()
                .flex()
                .flex_row()
                .bg(palette.background)
                .text_color(palette.foreground);
        // A sliding panel keeps its width and is clipped by its slot.
        if self.motion.sidebar > 0.0 {
            root = root.child(
                div()
                    .flex_none()
                    .h_full()
                    .w(px(self.motion.sidebar))
                    .overflow_hidden()
                    .flex()
                    .justify_end()
                    .child(self.render_sidebar(&palette, window, cx)),
            );
        }
        let page_view = if self.modal_open() {
            self.pages.behind.unwrap_or(View::Chat)
        } else {
            self.view
        };
        root = match page_view {
            View::Page(kind) => root.child(self.render_page(kind, palette, window, cx)),
            View::Project => root.child(self.render_project_page(&palette, window, cx)),
            _ => root.child(self.render_chat(palette, window, cx)),
        };
        let panel_width = self.motion.right_panel;
        if panel_width > 0.0
            && page_view == View::Chat
            && let Some(panel) = self.render_right_panel(&palette, window, cx)
        {
            root = root.child(
                div()
                    .flex_none()
                    .h_full()
                    .w(px(panel_width))
                    .overflow_hidden()
                    .flex()
                    .child(panel),
            );
        }
        let page = self
            .motion
            .modal_page
            .filter(|_| self.motion.modal_visible() || self.modal_open());
        if page != Some(View::Settings("/settings/tools")) {
            self.settings_ui.tools.leave();
        }
        match page {
            Some(View::Settings(path)) => {
                root = root.child(self.render_settings(path, &palette, window, cx));
            }
            Some(View::Usage) => root = root.child(self.render_usage(&palette, window, cx)),
            Some(View::Chat | View::Page(_) | View::Project) | None => {}
        }
        root = root.child(hover::clear_hover_on_exit());
        if let Some(dialog) = self.render_dialog(&palette, window, cx) {
            root = root.child(dialog);
        }
        if let Some(overlay) = self.render_palette(&palette, window, cx) {
            root = root.child(overlay);
        }
        if let Some(toasts) = self.render_toasts(&palette, window, cx) {
            root = root.child(toasts);
        }
        root
    }
}

fn catalog_for(prefs: &LocalPrefs) -> Catalog {
    match &prefs.language {
        Some(lang) => Catalog::for_locale(lang),
        None => Catalog::for_system(),
    }
}

const LINK_POLL: Duration = Duration::from_secs(1);
const LINK_PATIENCE: u32 = 30;

/// Opens the launch link, and any a later launch leaves in the home, once its thread is known.
fn watch_for_links(
    view: &Entity<P0App>,
    home: std::path::PathBuf,
    first: Option<String>,
    cx: &mut App,
) {
    let view = view.downgrade();
    cx.spawn(async move |cx| {
        let mut waiting: Option<(String, u32)> = first.map(|link| (link, 0));
        loop {
            cx.background_executor().timer(LINK_POLL).await;
            let taken = cx
                .background_executor()
                .spawn({
                    let home = home.clone();
                    async move { crate::instance::take_link(&home) }
                })
                .await;
            if let Some(link) = taken {
                waiting = Some((link, 0));
            }
            let Some((link, tries)) = waiting.take() else {
                continue;
            };
            let Ok(opened) = view.update(cx, |app, cx| app.open_outside_link(&link, cx)) else {
                return;
            };
            if !opened && tries < LINK_PATIENCE {
                waiting = Some((link, tries + 1));
            }
        }
    })
    .detach();
}

pub fn run_gui(bridge: Arc<AppBridge>, initial_link: Option<String>) {
    let on_quit = bridge.clone();
    gpui_kit::application()
        // This single-window client holds the profile lock until the process quits.
        .with_quit_mode(gpui_kit::QuitMode::LastWindowClosed)
        .with_assets(crate::assets::AppAssets)
        .run(move |cx: &mut App| {
            gpui_kit::init(cx);
            crate::theme::register_fonts(cx);
            cx.bind_keys(keybindings());
            titlebar::install_identity(cx, &catalog_for(&LocalPrefs::load(bridge.home())));
            cx.on_app_quit(move |_| {
                on_quit.shutdown();
                async {}
            })
            .detach();
            let signalled = bridge.clone();
            cx.spawn(async move |cx| {
                signalled.quit_signal().await;
                cx.update(|cx| cx.quit());
            })
            .detach();
            let bridge_w = bridge.clone();
            gpui_kit::open_window(titlebar::window_options(), cx, move |window, cx| {
                let view = cx.new(|cx| P0App::new(bridge_w.clone(), window, cx));
                watch_for_links(&view, bridge_w.home().to_owned(), initial_link.clone(), cx);
                let focus = view.read(cx).focus.clone();
                window.focus(&focus, cx);
                cx.new(|cx| Root::new(view, window, cx))
            })
            .expect("failed to open p0-gpui window");
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keybindings_parse() {
        // KeyBinding::new panics on a keystroke this gpui cannot parse.
        assert_eq!(keybindings().len(), 15);
    }
}
