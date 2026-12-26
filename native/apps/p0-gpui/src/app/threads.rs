//! The core loop: where the window lands, new threads (in a project or without one), adding a
//! project, sending the first message, and renaming, archiving or deleting a thread.

use p0_client::{ClientError, EnvKey};
use std::path::PathBuf;

use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::{
    AppContext as _, Context, Entity, Focusable as _, PathPromptOptions, PromptLevel, Subscription,
    Window,
};
use p0_protocol::{ModelSelection, ProjectShell};

use super::flow::{self, Landing};
use super::history::Place;
use super::project_groups;
use super::shelves;
use super::{P0App, View};
use crate::composer::composer_providers;

/// A request answered on another thread, handled on the next repaint.
pub enum Outcome {
    /// The first message of a new thread: the thread's id.
    Launched(uuid::Uuid, EnvKey, Result<String, ClientError>),
    Sent(super::ComposerKey, Result<(), ClientError>),
    /// The server holds a queued message for the composer to rewrite.
    QueueHeld(super::ComposerKey, Result<(), ClientError>),
    /// The same for a hold that was lost to a reconnect.
    QueueHeldAgain(super::ComposerKey, Result<(), ClientError>),
    QueueSaved(super::ComposerKey, Result<(), ClientError>),
    /// A send, move or removal in the queue, with the title of its failure.
    QueueDone(&'static str, Result<(), ClientError>),
    /// The server took on the rewind with this command id.
    RewindAccepted(String, Result<(), ClientError>),
    /// The answer to this request, or its dismissal, did not go through.
    QuestionFailed(String, &'static str, ClientError),
    /// A thread forked from `source`: the new thread's id.
    Forked {
        env: EnvKey,
        source: String,
        result: Result<String, ClientError>,
    },
    /// The scratch project is ready for a thread.
    ScratchReady(Result<String, String>),
    ProjectAdded(Result<String, String>),
}

pub enum Dialog {
    AddProject {
        input: Entity<InputState>,
        error: Option<String>,
        busy: bool,
        _sub: Subscription,
    },
    Rename {
        thread_id: String,
        input: Entity<InputState>,
        _sub: Subscription,
    },
    /// The web's new-project flow: a name, made into a Git repository under the server's
    /// new-projects folder.
    NewProject {
        input: Entity<InputState>,
        error: Option<String>,
        busy: bool,
        _sub: Subscription,
    },
    /// The web's "Share with guest".
    GuestShare(Box<super::guest::GuestShareDialog>),
    /// The web's `ThreadHandoffDialog`: continue the thread on another linked machine.
    Handoff(Box<super::handoff::HandoffDialog>),
    /// The web's `ThreadTeamDialog`: a thread's own team.
    ThreadTeam(Box<super::thread_team::ThreadTeamDialog>),
    /// The web's `ThreadDetailsContextBreakdown`: what fills the thread's context window.
    ContextBreakdown(Box<super::context_breakdown::ContextDialog>),
    /// The web's `RevertConfirmHost`: take a message back, with or without the files.
    Rewind(super::rewind::RewindDialog),
    /// The web's "Use p0code in another app (MCP)".
    UseInAnotherApp(Box<super::mcp::McpDialog>),
    /// The web's `PullRequestThreadDialog`, opened from the branch picker.
    CheckoutPullRequest(Box<super::pr_dialog::PullRequestDialog>),
    /// The web's `CustomSnoozeDialog`; the date can be typed or picked from a calendar.
    CustomSnooze {
        thread_id: String,
        by_date: bool,
        date: Entity<InputState>,
        time: Entity<InputState>,
        amount: Entity<InputState>,
        unit: shelves::CustomUnit,
        /// The month showing in the date field's calendar, while it is open.
        calendar: Option<(i32, u32)>,
        error: Option<String>,
        _subs: Vec<Subscription>,
    },
}

impl P0App {
    pub(crate) fn scratch_root(&self) -> Option<String> {
        self.bridge.server_config()?.scratch_workspace_root.clone()
    }

    pub(crate) fn is_scratch(&self, project: &ProjectShell) -> bool {
        self.scratch_root()
            .is_some_and(|root| flow::same_folder(&root, &project.workspace_root))
    }

    pub(crate) fn project(&self, id: &str) -> Option<&ProjectShell> {
        self.shell.projects.iter().find(|p| p.id == id)
    }

    /// The grouping the user chose under Settings -> General -> Sidebar.
    pub(crate) fn grouping_mode(&self) -> project_groups::GroupingMode {
        project_groups::GroupingMode::from_setting(&self.prefs.sidebar_project_grouping_mode)
    }

    pub(super) fn checkout_grouping_key(env: &EnvKey, project_id: &str) -> String {
        serde_json::to_string(&(env.remote(), project_id)).expect("serializable checkout key")
    }

    pub(super) fn grouping_mode_for(&self, env: &EnvKey, id: &str) -> project_groups::GroupingMode {
        self.prefs
            .project_grouping_overrides
            .get(&Self::checkout_grouping_key(env, id))
            .map_or_else(
                || self.grouping_mode(),
                |mode| project_groups::GroupingMode::from_setting(mode),
            )
    }

    pub(super) fn groups_of(&self, env: &EnvKey) -> Vec<project_groups::ProjectGroup<'_>> {
        project_groups::build(&self.shell_of(env).projects, |project| {
            self.grouping_mode_for(env, &project.id)
        })
    }

    /// The projects a picker or the palette offers: matching repositories as one, pinned first,
    /// archived left out, in the order chosen under Settings -> General -> Sidebar.
    pub(crate) fn picker_groups(&self) -> Vec<project_groups::ProjectGroup<'_>> {
        project_groups::for_pickers(
            &self.shell.projects,
            &self.shell.threads,
            |project| self.grouping_mode_for(&EnvKey::Local, &project.id),
            project_groups::SortOrder::from_setting(&self.prefs.sidebar_project_sort_order),
        )
    }

    /// A project's name as lists show it: a group of repositories under the name they share,
    /// and the scratch project as "No project".
    pub(crate) fn project_label(&self, project: &ProjectShell) -> String {
        if self.is_scratch(project) {
            return self.i18n.tr("No project").to_owned();
        }
        if let Some(group) = self
            .groups_of(&EnvKey::Local)
            .into_iter()
            .find(|g| g.members.len() > 1 && g.contains(&project.id))
        {
            return group.label;
        }
        project.title.clone()
    }

    /// A group's name in a picker.
    pub(crate) fn group_label(&self, group: &project_groups::ProjectGroup<'_>) -> String {
        if group.members.len() > 1 {
            group.label.clone()
        } else {
            self.project_label(group.representative)
        }
    }

    /// The environment the composer talks to: the open thread's, else this machine's.
    pub(crate) fn composer_env(&self) -> &EnvKey {
        match self.selected_thread_id {
            Some(_) => &self.selected_env,
            None if self.draft_project_id.is_some() => &self.draft_env,
            None => &EnvKey::Local,
        }
    }

    /// The model the composer shows and a send uses.
    pub(crate) fn composer_model(&self) -> Option<ModelSelection> {
        if let Some(picked) = &self.selected_model {
            return Some(picked.clone());
        }
        if let Some(id) = &self.selected_thread_id {
            if let Some(projection) = &self.thread.projection {
                return Some(projection.thread.model_selection.clone());
            }
            if let Some(thread) = self.selected_shell().thread_by_id(id) {
                return Some(thread.model_selection.clone());
            }
        }
        let project_default = self
            .draft_project()
            .and_then(|p| p.default_model_selection.as_ref());
        // This machine's default model names this machine's providers.
        let server_default: Option<ModelSelection> = self
            .bridge
            .server_settings_for(self.composer_env())
            .and_then(|s| serde_json::from_value(s["defaultModelSelection"].clone()).ok());
        // The last model picked is a pick among this machine's providers.
        let last_model = self
            .composer_env()
            .is_local()
            .then_some(self.prefs.last_model.as_ref())
            .flatten();
        flow::draft_model(
            &[project_default, server_default.as_ref(), last_model],
            &composer_providers(self),
        )
    }

    /// Keeps the selection pointing at something that exists, and picks one when nothing is.
    pub(crate) fn sync_selection(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        // The environment of the open thread was forgotten.
        if let EnvKey::Remote(id) = &self.selected_env
            && !self.remote_shells.iter().any(|(remote, _)| remote == id)
        {
            self.sync_workspace_environment(&EnvKey::Local);
            self.selected_thread_id = None;
            self.selected_project_id = None;
            self.selected_env = EnvKey::Local;
            self.bridge.clear_thread();
            self.thread = self.bridge.thread_state();
        }
        if let Some(id) = self.selected_thread_id.clone() {
            match self.selected_shell().thread_by_id(&id) {
                Some(thread) if flow::is_live(thread) => {
                    self.selected_project_id = Some(thread.project_id.clone());
                }
                // Archived or deleted: carry on with a new thread in the same project. A thread
                // just launched is not listed yet and is left alone.
                _ if self.selected_project_id.is_some() => {
                    self.sync_workspace_environment(&EnvKey::Local);
                    let project = self.selected_project_id.take();
                    self.selected_thread_id = None;
                    let was_remote = !self.selected_env.is_local();
                    self.selected_env = EnvKey::Local;
                    self.bridge.clear_thread();
                    self.thread = self.bridge.thread_state();
                    // A project of another environment cannot be a draft here.
                    if let Some(id) = project.filter(|id| !was_remote && self.project(id).is_some())
                    {
                        self.begin_draft(EnvKey::Local, id, window, cx);
                    }
                }
                _ => {}
            }
        }
        if !self.shell.synchronized
            || self.linked.is_some()
            || self.selected_thread_id.is_some()
            || self.draft_project_id.is_some()
        {
            return;
        }
        if self.resume_draft(window, cx) {
            return;
        }
        match flow::landing(&self.shell, self.prefs.last_thread_id.as_deref()) {
            Landing::Thread(id) => self.open_thread(id, cx),
            Landing::Draft(id) => self.begin_draft(EnvKey::Local, id, window, cx),
            Landing::NoProjects => {}
        }
    }

    /// New thread: in the given or current project, else without one, else add a project first.
    pub(crate) fn start_new_thread(
        &mut self,
        project_id: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if project_id.is_none()
            && self.view == View::Project
            && let Some(target) = self.project_page.target.clone()
        {
            return self.open_draft_in(target.env, target.id, window, cx);
        }
        if project_id.is_none()
            && let Some(id) = self
                .selected_project_id
                .as_ref()
                .or(self.draft_project_id.as_ref())
        {
            return self.open_draft_in(self.composer_env().clone(), id.clone(), window, cx);
        }
        let project_id = project_id
            .or_else(|| {
                // Only a local thread's project is a project of this machine.
                self.selected_thread_id
                    .as_deref()
                    .filter(|_| self.selected_env.is_local())
                    .and_then(|id| self.shell.thread_by_id(id))
                    .map(|t| t.project_id.clone())
            })
            .or_else(|| self.draft_project_id.clone())
            .or_else(|| flow::recent_project(&self.shell).map(|p| p.id.clone()));
        match project_id {
            Some(id) => self.open_draft(id, window, cx),
            None if self.scratch_root().is_some() => self.start_scratch_thread(cx),
            None => self.open_add_project(window, cx),
        }
    }

    pub(crate) fn open_draft(
        &mut self,
        project_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.open_draft_in(EnvKey::Local, project_id, window, cx);
    }

    /// A new thread in a project of `env`. Where it starts is part of the draft: the model list,
    /// the defaults and the send all come from that environment.
    pub(crate) fn open_draft_in(
        &mut self,
        env: EnvKey,
        project_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.begin_draft(env, project_id, window, cx);
    }

    pub(super) fn show_draft(
        &mut self,
        env: EnvKey,
        project_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.view = View::Chat;
        self.dialog = None;
        self.sync_workspace_environment(&env);
        self.draft_env = env;
        self.draft_project_id = Some(project_id);
        self.linked = None;
        if self.selected_thread_id.take().is_some() {
            self.selected_model = None;
            self.selected_runtime_mode = None;
        }
        self.selected_env = EnvKey::Local;
        self.selected_project_id = None;
        self.model_picker.open = false;
        self.bridge.clear_thread();
        self.thread = self.bridge.thread_state();
        self.sync_composer_draft(window, cx);
        self.refresh_checkout(cx);
        self.sync_feed(cx);
        self.focus_composer(window, cx);
    }

    pub(crate) fn start_scratch_thread(&mut self, cx: &mut Context<Self>) {
        let outcomes = self.outcomes.clone();
        self.bridge.ensure_scratch_project(move |result| {
            outcomes.lock().unwrap().push(Outcome::ScratchReady(result));
        });
        cx.notify();
    }

    pub(crate) fn handle_outcomes(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let outcomes = std::mem::take(&mut *self.outcomes.lock().unwrap());
        for outcome in outcomes {
            match outcome {
                Outcome::Sent(key, result) => {
                    self.sending.remove(&key);
                    self.outbox.answered(&key, &result);
                    match result {
                        Ok(()) => {
                            self.consume_composer(key);
                            self.sync_composer_draft(window, cx);
                        }
                        Err(error) => self.bridge.set_notice(error.to_string()),
                    }
                }
                Outcome::QueueHeld(key, result) => self.queued_edit_held(key, result, window, cx),
                Outcome::QueueHeldAgain(key, result) => self.queued_edit_held_again(key, result),
                Outcome::QueueSaved(key, result) => self.queued_edit_saved(key, result, window, cx),
                Outcome::QueueDone(failure, result) => self.queue_done(failure, result, cx),
                Outcome::RewindAccepted(id, result) => self.rewind_accepted(id, result, cx),
                Outcome::QuestionFailed(id, failure, error) => {
                    self.question_failed(&id, failure, error, cx)
                }
                Outcome::Forked {
                    env,
                    source,
                    result,
                } => self.forked(env, &source, result, cx),
                Outcome::Launched(draft, env, result) => {
                    let key = super::ComposerKey::Draft(draft);
                    self.sending.remove(&key);
                    self.outbox.answered(&key, &result);
                    match result {
                        Ok(id) => {
                            self.consume_composer(key);
                            if self.drafts.active != Some(draft) {
                                continue;
                            }
                            if self.view != View::Chat {
                                self.leave_draft();
                                self.draft_project_id = None;
                                continue;
                            }
                            // Back skips the draft, which is now this thread.
                            self.history.replace(match &env {
                                EnvKey::Local => Place::Thread(id.clone()),
                                EnvKey::Remote(remote) => {
                                    Place::RemoteThread(remote.clone(), id.clone())
                                }
                            });
                            self.open_thread_in(env, id, cx);
                        }
                        // The message stays in the composer to be sent again.
                        Err(err) => self.bridge.set_notice(format!(
                            "{}: {err}",
                            self.i18n.tr("Could not start thread")
                        )),
                    }
                }
                Outcome::ScratchReady(result) => match result {
                    Ok(id) => self.open_draft(id, window, cx),
                    Err(err) => self.bridge.set_notice(format!(
                        "{}: {err}",
                        self.i18n.tr("Could not start without a project")
                    )),
                },
                Outcome::ProjectAdded(result) => match result {
                    Ok(id) => self.open_draft(id, window, cx),
                    Err(err) => {
                        let message = format!("{}: {err}", self.i18n.tr("Failed to add project"));
                        match &mut self.dialog {
                            Some(Dialog::AddProject { error, busy, .. }) => {
                                *error = Some(message);
                                *busy = false;
                            }
                            _ => self.bridge.set_notice(message),
                        }
                    }
                },
            }
        }
    }

    fn dialog_input(
        &mut self,
        placeholder: String,
        value: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> (Entity<InputState>, Subscription) {
        let input = cx.new(|cx| {
            let mut state = InputState::new(window, cx).placeholder(placeholder);
            state.set_value(value, window, cx);
            state
        });
        let sub = cx.subscribe_in(&input, window, |this, _, event: &InputEvent, window, cx| {
            if matches!(event, InputEvent::PressEnter { .. }) {
                this.submit_dialog(window, cx);
            }
        });
        let focus = input.focus_handle(cx);
        window.focus(&focus, cx);
        (input, sub)
    }

    pub(crate) fn open_add_project(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.palette = None;
        let (input, sub) =
            self.dialog_input("~/code/my-project".to_owned(), String::new(), window, cx);
        self.dialog = Some(Dialog::AddProject {
            input,
            error: None,
            busy: false,
            _sub: sub,
        });
        cx.notify();
    }

    /// Whether the server offers to make a project from a name (`newProjectsRoot`).
    pub(crate) fn can_create_new_project(&self) -> bool {
        self.bridge
            .server_config()
            .is_some_and(|c| c.new_projects_root.is_some())
    }

    pub(crate) fn open_new_project(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.palette = None;
        let placeholder = self.i18n.tr("Project name").to_owned();
        let (input, sub) = self.dialog_input(placeholder, String::new(), window, cx);
        self.dialog = Some(Dialog::NewProject {
            input,
            error: None,
            busy: false,
            _sub: sub,
        });
        cx.notify();
    }

    fn create_new_project(&mut self, name: String, window: &mut Window, cx: &mut Context<Self>) {
        let Some(Dialog::NewProject { busy, error, .. }) = &mut self.dialog else {
            return;
        };
        *busy = true;
        *error = None;
        let asked = self.bridge.call_in(&EnvKey::Local, {
            let name = name.clone();
            move |client| async move { client.project_create_new(&name).await }
        });
        cx.spawn_in(window, async move |this, cx| {
            let result = asked.await;
            let _ = this.update_in(cx, |this, window, cx| {
                match result {
                    Ok(created) => {
                        if matches!(this.dialog, Some(Dialog::NewProject { .. })) {
                            this.close_dialog(window, cx);
                        }
                        if let Some(why) = created.commit_error {
                            this.bridge.set_notice(this.i18n.tr_format(
                                "Created {name} without a first commit: {error} The project is in {path}.",
                                &[
                                    ("name", &name),
                                    ("error", &why),
                                    ("path", &created.workspace_root),
                                ],
                            ));
                        }
                        this.open_draft(created.project_id, window, cx);
                    }
                    Err(err) => {
                        let message = format!(
                            "{}: {}",
                            this.i18n.tr("Could not create the project"),
                            match &err {
                                p0_client::ClientError::Rpc { message, error } => error
                                    .as_ref()
                                    .and_then(|e| e["message"].as_str())
                                    .map(str::to_owned)
                                    .unwrap_or_else(|| message.clone()),
                                other => other.to_string(),
                            }
                        );
                        if let Some(Dialog::NewProject { busy, error, .. }) = &mut this.dialog {
                            *busy = false;
                            *error = Some(message);
                        } else {
                            this.bridge.set_notice(message);
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(crate) fn open_rename(
        &mut self,
        thread_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(title) = self.shell.thread_by_id(&thread_id).map(|t| t.title.clone()) else {
            return;
        };
        let placeholder = self.i18n.tr("Thread title").to_owned();
        let (input, sub) = self.dialog_input(placeholder, title, window, cx);
        self.dialog = Some(Dialog::Rename {
            thread_id,
            input,
            _sub: sub,
        });
        cx.notify();
    }

    /// Opens the custom snooze dialog, which starts an hour ahead like the web's.
    pub(crate) fn open_custom_snooze(
        &mut self,
        thread_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.palette = None;
        let initial = chrono::Local::now() + chrono::Duration::hours(1);
        let (amount, amount_sub) = self.dialog_input("2".to_owned(), "2".to_owned(), window, cx);
        let (time, time_sub) = self.dialog_input(
            "HH:MM".to_owned(),
            initial.format("%H:%M").to_string(),
            window,
            cx,
        );
        let (date, date_sub) = self.dialog_input(
            "YYYY-MM-DD".to_owned(),
            initial.format("%Y-%m-%d").to_string(),
            window,
            cx,
        );
        self.dialog = Some(Dialog::CustomSnooze {
            thread_id,
            by_date: true,
            date,
            time,
            amount,
            unit: shelves::CustomUnit::Hours,
            calendar: None,
            error: None,
            _subs: vec![date_sub, time_sub, amount_sub],
        });
        cx.notify();
    }

    pub(crate) fn close_dialog(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        // A checkout in flight cannot be cancelled from here.
        if matches!(&self.dialog, Some(Dialog::CheckoutPullRequest(d)) if d.preparing.is_some()) {
            return;
        }
        // Creating a project cannot be taken back, and a late answer would land on whatever the
        // user opened next.
        if matches!(&self.dialog, Some(Dialog::NewProject { busy: true, .. })) {
            return;
        }
        if let Some(dialog) = self.dialog.take() {
            // Kept while it fades out; the team dialog has inputs and closes at once.
            self.motion.leaving_dialog = match dialog {
                Dialog::ThreadTeam(_) => None,
                other => Some(other),
            };
            // A dialog opened from Settings returns there; the chat's composer would close it.
            if self.modal_open() {
                window.focus(&self.modal.focus, cx);
                cx.notify();
            } else {
                self.focus_composer(window, cx);
            }
        }
    }

    pub(crate) fn submit_dialog(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        match &self.dialog {
            Some(Dialog::AddProject { input, busy, .. }) => {
                if *busy {
                    return;
                }
                let text = input.read(cx).value().to_string();
                match flow::project_path(&text, dirs::home_dir().as_deref()) {
                    Some(path) => self.add_project(path, window, cx),
                    None => self.set_add_project_error(
                        self.i18n
                            .tr("Enter an absolute folder path, like ~/projects.")
                            .to_owned(),
                        cx,
                    ),
                }
            }
            Some(Dialog::NewProject { input, busy, .. }) => {
                let name = input.read(cx).value().trim().to_owned();
                if *busy || name.is_empty() {
                    return;
                }
                self.create_new_project(name, window, cx);
            }
            Some(Dialog::Rename {
                thread_id, input, ..
            }) => {
                let title = input.read(cx).value().trim().to_owned();
                if title.is_empty() {
                    return;
                }
                self.bridge
                    .rename_thread(&EnvKey::Local, thread_id.clone(), title);
                self.close_dialog(window, cx);
            }
            Some(Dialog::CheckoutPullRequest(_)) => {
                self.check_out_pull_request("worktree", window, cx)
            }
            Some(
                Dialog::GuestShare(_)
                | Dialog::UseInAnotherApp(_)
                | Dialog::Handoff(_)
                | Dialog::ContextBreakdown(_)
                | Dialog::Rewind(_)
                | Dialog::ThreadTeam(_),
            ) => {}
            Some(Dialog::CustomSnooze {
                thread_id,
                by_date,
                date,
                time,
                amount,
                unit,
                ..
            }) => {
                let (date, time, amount) = (
                    date.read(cx).value().to_string(),
                    time.read(cx).value().to_string(),
                    amount.read(cx).value().to_string(),
                );
                let input = if *by_date {
                    shelves::CustomSnooze::Date {
                        date: date.trim(),
                        time: time.trim(),
                    }
                } else {
                    shelves::CustomSnooze::Duration {
                        amount: &amount,
                        unit: *unit,
                    }
                };
                match shelves::resolve_custom(input, &chrono::Local::now()) {
                    Some(until) => {
                        let thread_id = thread_id.clone();
                        let until = until.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                        self.bridge
                            .snooze_thread(&EnvKey::Local, thread_id, Some(until));
                        self.close_dialog(window, cx);
                    }
                    None => {
                        let message = self.i18n.tr(if *by_date {
                            "Choose a valid date and time in the future."
                        } else {
                            "Enter a positive duration."
                        });
                        let message = message.to_owned();
                        if let Some(Dialog::CustomSnooze { error, .. }) = &mut self.dialog {
                            *error = Some(message);
                        }
                        cx.notify();
                    }
                }
            }
            None => {}
        }
    }

    fn set_add_project_error(&mut self, message: String, cx: &mut Context<Self>) {
        if let Some(Dialog::AddProject { error, .. }) = &mut self.dialog {
            *error = Some(message);
        }
        cx.notify();
    }

    /// Opens a draft in the folder's project, registering the folder first when needed.
    pub(crate) fn add_project(
        &mut self,
        path: PathBuf,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let root = path.display().to_string();
        let existing = self
            .shell
            .projects
            .iter()
            .find(|p| flow::same_folder(&p.workspace_root, &root))
            .map(|p| p.id.clone());
        if let Some(id) = existing {
            self.open_draft(id, window, cx);
            return;
        }
        if let Some(Dialog::AddProject { busy, error, .. }) = &mut self.dialog {
            *busy = true;
            *error = None;
        }
        let outcomes = self.outcomes.clone();
        self.bridge
            .create_project(flow::folder_title(&path), root, move |result| {
                outcomes.lock().unwrap().push(Outcome::ProjectAdded(result));
            });
        cx.notify();
    }

    /// The system's folder picker; the path field stays for where no picker answers.
    pub(crate) fn choose_project_folder(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let picked = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: None,
        });
        cx.spawn_in(window, async move |this, cx| {
            let result = picked.await;
            let _ = this.update_in(cx, |this, window, cx| match result {
                Ok(Ok(Some(mut paths))) => {
                    if let Some(path) = paths.pop() {
                        this.add_project(path, window, cx);
                    }
                }
                Ok(Ok(None)) => {}
                _ => this.set_add_project_error(
                    this.i18n
                        .tr("Type the folder path; no folder picker is available.")
                        .to_owned(),
                    cx,
                ),
            });
        })
        .detach();
    }

    pub(crate) fn archive_thread_asking(
        &mut self,
        thread_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.prefs.confirm_thread_archive {
            self.bridge.archive_thread(&EnvKey::Local, thread_id);
            return;
        }
        let question = self.thread_question("Archive thread \"{title}\"?", &thread_id);
        self.confirm(question, None, "Archive", window, cx, move |this| {
            this.bridge.archive_thread(&EnvKey::Local, thread_id)
        });
    }

    pub(crate) fn delete_thread_asking(
        &mut self,
        thread_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.prefs.confirm_thread_delete {
            self.bridge.delete_thread(thread_id);
            return;
        }
        let question = self.thread_question("Delete thread \"{title}\"?", &thread_id);
        let detail = self
            .i18n
            .tr("This permanently clears conversation history for this thread.")
            .to_owned();
        self.confirm(question, Some(detail), "Delete", window, cx, move |this| {
            this.bridge.delete_thread(thread_id)
        });
    }

    pub(crate) fn unpin_thread_asking(
        &mut self,
        thread_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.prefs.confirm_thread_unpin {
            self.bridge.unpin_thread(&EnvKey::Local, thread_id);
            return;
        }
        let question = self.thread_question("Unpin thread \"{title}\"?", &thread_id);
        let detail = self
            .i18n
            .tr("This will move the thread out of your pinned section.")
            .to_owned();
        self.confirm(question, Some(detail), "Unpin", window, cx, move |this| {
            this.bridge.unpin_thread(&EnvKey::Local, thread_id)
        });
    }

    fn thread_question(&self, question: &str, thread_id: &str) -> String {
        let title = self
            .shell
            .thread_by_id(thread_id)
            .map_or("", |t| t.title.as_str());
        self.i18n.tr_format(question, &[("title", title)])
    }

    fn confirm(
        &mut self,
        question: String,
        detail: Option<String>,
        action: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
        run: impl FnOnce(&mut Self) + 'static,
    ) {
        let answer = window.prompt(
            PromptLevel::Warning,
            &question,
            detail.as_deref(),
            &[self.i18n.tr(action), self.i18n.tr("Cancel")],
            cx,
        );
        cx.spawn_in(window, async move |this, cx| {
            let yes = answer.await == Ok(0);
            let _ = this.update_in(cx, |this, window, cx| {
                if yes {
                    run(this);
                }
                // The prompt took the focus, and shortcuts follow it.
                this.focus_composer(window, cx);
            });
        })
        .detach();
    }
}
