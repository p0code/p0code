use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, StatefulInteractiveElement as _, Styled as _, Window, div, px,
};
use p0_client::{EnvKey, EnvironmentId};
use p0_protocol::{ModelSelection, RuntimeMode};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{P0App, checkout::CheckoutChoice, toasts};
use crate::{
    attachments::{AttachmentTray, DraftFile},
    settings::ui,
    theme::AppPalette,
};

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) enum ComposerKey {
    Draft(Uuid),
    Thread(EnvKey, String),
    /// A queued message of a thread, being rewritten. The thread's own draft waits meanwhile.
    Queued(EnvKey, String, String),
}

impl ComposerKey {
    fn thread_key(env: &EnvKey, id: &str) -> String {
        serde_json::to_string(&(env.remote(), id)).expect("serializable thread key")
    }
}

#[derive(Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub(super) struct ComposerDraft {
    text: String,
    files: Vec<DraftFile>,
    model: Option<ModelSelection>,
    runtime: Option<RuntimeMode>,
}

impl ComposerDraft {
    fn has_content(&self) -> bool {
        !self.text.trim().is_empty() || !self.files.is_empty()
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct NewDraft {
    remote: Option<EnvironmentId>,
    project: String,
    created_at: chrono::DateTime<chrono::Utc>,
    composer: ComposerDraft,
    checkout: CheckoutChoice,
}

impl NewDraft {
    fn env(&self) -> EnvKey {
        self.remote.clone().map_or(EnvKey::Local, EnvKey::Remote)
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct DraftData {
    drafts: BTreeMap<Uuid, NewDraft>,
    replies: BTreeMap<String, ComposerDraft>,
    last_draft: Option<Uuid>,
}

pub(super) struct Drafts {
    home: PathBuf,
    data: DraftData,
    pub(super) active: Option<Uuid>,
    loaded: Option<ComposerKey>,
    trays: HashMap<ComposerKey, AttachmentTray>,
    /// Rewrites of queued messages, which end with the queue and are not saved.
    edits: HashMap<ComposerKey, ComposerDraft>,
    discarded: Option<(ComposerKey, Option<NewDraft>, ComposerDraft)>,
    frozen: Option<ComposerDraft>,
}

impl Drafts {
    pub(super) fn load(home: &Path) -> Self {
        let data: DraftData = match std::fs::read(home.join("composer-drafts.json")) {
            Ok(raw) => serde_json::from_slice(&raw).unwrap_or_else(|error| {
                tracing::warn!(%error, "Cannot read composer drafts");
                DraftData::default()
            }),
            Err(error) => {
                if error.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!(%error, "Cannot open composer drafts");
                }
                DraftData::default()
            }
        };
        Self {
            home: home.to_owned(),
            data,
            active: None,
            loaded: None,
            trays: HashMap::new(),
            edits: HashMap::new(),
            discarded: None,
            frozen: None,
        }
    }

    fn save(&self) {
        let result = serde_json::to_vec(&self.data)
            .map_err(std::io::Error::from)
            .and_then(|raw| {
                crate::home::replace_file(&self.home.join("composer-drafts.json"), &raw)
            });
        if let Err(error) = result {
            tracing::warn!(%error, "Cannot save composer drafts");
        }
    }

    fn composer(&self, key: &ComposerKey) -> Option<&ComposerDraft> {
        match key {
            ComposerKey::Draft(id) => self.data.drafts.get(id).map(|draft| &draft.composer),
            ComposerKey::Thread(env, id) => {
                self.data.replies.get(&ComposerKey::thread_key(env, id))
            }
            ComposerKey::Queued(..) => self.edits.get(key),
        }
    }

    fn set_composer(&mut self, key: &ComposerKey, value: ComposerDraft) {
        match key {
            ComposerKey::Draft(id) => {
                if let Some(draft) = self.data.drafts.get_mut(id) {
                    draft.composer = value;
                }
            }
            ComposerKey::Thread(env, id) => {
                let id = ComposerKey::thread_key(env, id);
                if value == ComposerDraft::default() {
                    self.data.replies.remove(&id);
                } else {
                    self.data.replies.insert(id, value);
                }
            }
            ComposerKey::Queued(..) => {
                self.edits.insert(key.clone(), value);
            }
        }
    }

    pub(super) fn contains(&self, id: &Uuid) -> bool {
        self.data.drafts.contains_key(id)
    }

    fn start(&mut self, env: EnvKey, project: String) -> Uuid {
        if let Some((id, _)) = self
            .data
            .drafts
            .iter()
            .filter(|(_, draft)| {
                draft.env() == env && draft.project == project && !draft.composer.has_content()
            })
            .max_by_key(|(_, draft)| draft.created_at)
        {
            return *id;
        }
        let id = Uuid::new_v4();
        self.data.drafts.insert(
            id,
            NewDraft {
                remote: env.remote().cloned(),
                project,
                created_at: chrono::Utc::now(),
                composer: ComposerDraft::default(),
                checkout: CheckoutChoice::default(),
            },
        );
        self.save();
        id
    }

    pub(super) fn file_path(&self, id: Uuid) -> PathBuf {
        self.home.join("draft-files").join(id.to_string())
    }

    fn remove_files(&self, composer: &ComposerDraft) {
        for file in &composer.files {
            let _ = std::fs::remove_file(self.file_path(file.id));
        }
    }
}

impl P0App {
    pub(crate) fn composer_key(&self) -> Option<ComposerKey> {
        self.queued_edit_key().or_else(|| self.own_composer_key())
    }

    /// What the composer holds when no queued message is open in it.
    fn own_composer_key(&self) -> Option<ComposerKey> {
        self.selected_thread_id
            .as_ref()
            .map(|id| ComposerKey::Thread(self.selected_env.clone(), id.clone()))
            .or_else(|| self.drafts.active.map(ComposerKey::Draft))
    }

    pub(super) fn resume_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(id) = self.drafts.data.last_draft else {
            return false;
        };
        let Some(draft) = self.drafts.data.drafts.get(&id) else {
            return false;
        };
        if self
            .shell_of(&draft.env())
            .projects
            .iter()
            .any(|project| project.id == draft.project)
        {
            self.reopen_draft(id, window, cx);
            return true;
        }
        false
    }

    pub(super) fn leave_draft(&mut self) {
        self.drafts.active = None;
        self.drafts.frozen = None;
        if self.drafts.data.last_draft.take().is_some() {
            self.drafts.save();
        }
    }

    pub(super) fn begin_draft(
        &mut self,
        env: EnvKey,
        project: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let id = self.drafts.start(env, project);
        self.reopen_draft(id, window, cx);
    }

    pub(super) fn reopen_draft(&mut self, id: Uuid, window: &mut Window, cx: &mut Context<Self>) {
        let Some(draft) = self.drafts.data.drafts.get(&id) else {
            return;
        };
        let (env, project) = (draft.env(), draft.project.clone());
        if self.drafts.active != Some(id) {
            self.drafts.frozen = Some(draft.composer.clone());
        }
        self.drafts.active = Some(id);
        self.drafts.data.last_draft = Some(id);
        self.drafts.save();
        self.show_draft(env, project, window, cx);
    }

    pub(super) fn retarget_draft(
        &mut self,
        env: EnvKey,
        project: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.is_launching() {
            return;
        }
        let Some(id) = self.drafts.active else {
            return self.begin_draft(env, project, window, cx);
        };
        let Some(draft) = self.drafts.data.drafts.get_mut(&id) else {
            return;
        };
        let old_env = draft.env();
        if old_env == env && draft.project == project {
            return;
        }
        draft.remote = env.remote().cloned();
        draft.project = project.clone();
        draft.checkout = CheckoutChoice::default();
        if old_env != env {
            draft.composer.model = None;
            draft.composer.runtime = None;
            self.attachments = AttachmentTray::default();
        }
        self.drafts.loaded = None;
        self.drafts.save();
        self.show_draft(env, project, window, cx);
    }

    pub(super) fn sync_composer_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let key = self.composer_key();
        if self.drafts.loaded == key {
            return;
        }
        if let Some(old) = self.drafts.loaded.take() {
            let mut tray = std::mem::take(&mut self.attachments);
            tray.close_path_input();
            if tray.has_items() {
                self.drafts.trays.insert(old, tray);
            }
        } else {
            self.attachments = AttachmentTray::default();
        }
        self.drafts.loaded = key.clone();
        let saved = key
            .as_ref()
            .and_then(|key| self.drafts.composer(key))
            .cloned()
            .unwrap_or_default();
        self.selected_model = saved.model;
        self.selected_runtime_mode = saved.runtime;
        self.fill_composer(saved.text, window, cx);
        self.completion = Default::default();
        if let Some(key) = key {
            if let Some(tray) = self.drafts.trays.remove(&key) {
                self.attachments = tray;
            } else {
                let env = self.composer_env().clone();
                for file in saved.files {
                    self.restore_attachment(key.clone(), env.clone(), file, cx);
                }
            }
        }
    }

    /// Shows `text` with the caret after it, where the user goes on writing.
    fn fill_composer(&self, text: String, window: &mut Window, cx: &mut Context<Self>) {
        self.composer_input.update(cx, |input, cx| {
            let end = text.len();
            input.set_value(text, window, cx);
            input.set_selected_range(end..end, cx);
        });
    }

    /// Puts a queued message in the composer to rewrite, leaving the thread's draft as it is.
    pub(super) fn seed_queued_edit(
        &mut self,
        key: ComposerKey,
        text: String,
        model: ModelSelection,
    ) {
        let draft = ComposerDraft {
            text,
            model: Some(model),
            ..ComposerDraft::default()
        };
        self.drafts.set_composer(&key, draft);
    }

    /// The text and model of a rewrite that is still open.
    pub(super) fn queued_edit(
        &self,
        key: &ComposerKey,
    ) -> Option<(String, Option<ModelSelection>)> {
        let draft = self.drafts.composer(key)?;
        Some((draft.text.clone(), draft.model.clone()))
    }

    /// Moves a rewrite whose message is gone into the thread's own draft, if that is empty.
    pub(super) fn keep_queued_edit(&mut self, key: &ComposerKey, thread: &ComposerKey) -> bool {
        let taken = self
            .drafts
            .composer(thread)
            .is_some_and(ComposerDraft::has_content)
            || self
                .drafts
                .trays
                .get(thread)
                .is_some_and(AttachmentTray::has_items);
        if taken {
            return false;
        }
        let Some(mut draft) = self.drafts.edits.remove(key) else {
            return false;
        };
        draft.model = None;
        self.drafts.set_composer(thread, draft);
        self.drafts.save();
        // The files go along as they are, also one that is still being written or uploaded.
        let tray = if self.drafts.loaded.as_ref() == Some(key) {
            self.drafts.loaded = None;
            Some(std::mem::take(&mut self.attachments))
        } else {
            self.drafts.trays.remove(key)
        };
        if let Some(mut tray) = tray.filter(AttachmentTray::has_items) {
            tray.close_path_input();
            self.drafts.trays.insert(thread.clone(), tray);
        }
        true
    }

    /// Adds a rewound prompt under whatever the thread's draft already holds.
    pub(super) fn append_to_draft(
        &mut self,
        key: &ComposerKey,
        text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let mut draft = self.drafts.composer(key).cloned().unwrap_or_default();
        draft.text = match draft.text.trim_end() {
            "" => text.to_owned(),
            held => format!("{held}\n\n{text}"),
        };
        let shown = draft.text.clone();
        self.drafts.set_composer(key, draft);
        self.drafts.save();
        if self.drafts.loaded.as_ref() == Some(key) {
            self.fill_composer(shown, window, cx);
        }
    }

    pub(super) fn draft_checkout(&self) -> CheckoutChoice {
        self.drafts
            .active
            .and_then(|id| self.drafts.data.drafts.get(&id))
            .map(|d| d.checkout.clone())
            .unwrap_or_default()
    }

    pub(super) fn save_draft_checkout(&mut self) {
        if let Some(draft) = self
            .drafts
            .active
            .and_then(|id| self.drafts.data.drafts.get_mut(&id))
        {
            draft.checkout = self.checkout.choice();
            self.drafts.save();
        }
    }

    pub(crate) fn save_composer_draft(&mut self, cx: &Context<Self>) {
        let Some(key) = self
            .composer_key()
            .filter(|key| self.drafts.loaded.as_ref() == Some(key))
        else {
            return;
        };
        let value = ComposerDraft {
            text: self.composer_input.read(cx).value().to_string(),
            files: self.attachments.files(),
            model: self.selected_model.clone(),
            runtime: self.selected_runtime_mode,
        };
        self.outbox.edited(&key, &value.text);
        if self.drafts.composer(&key) != Some(&value) {
            self.drafts.set_composer(&key, value);
            self.drafts.save();
        }
    }

    /// Adds a file that is now on disk to the draft it was attached to, open or not.
    pub(crate) fn save_draft_files(&mut self, key: &ComposerKey, cx: &Context<Self>) {
        if self.drafts.loaded.as_ref() == Some(key) {
            return self.save_composer_draft(cx);
        }
        let Some(files) = self.drafts.trays.get(key).map(AttachmentTray::files) else {
            return;
        };
        let mut value = self.drafts.composer(key).cloned().unwrap_or_default();
        value.files = files;
        self.drafts.set_composer(key, value);
        self.drafts.save();
    }

    pub(crate) fn attachment_path(&self, id: Uuid) -> PathBuf {
        self.drafts.file_path(id)
    }

    pub(crate) fn attachment_tray_for(&mut self, key: &ComposerKey) -> Option<&mut AttachmentTray> {
        if self.drafts.loaded.as_ref() == Some(key) {
            Some(&mut self.attachments)
        } else {
            self.drafts.trays.get_mut(key)
        }
    }

    /// Makes sure a draft that is not in the composer has a tray, with the files saved for it.
    pub(crate) fn open_tray(&mut self, key: &ComposerKey, cx: &mut Context<Self>) {
        if self.attachment_tray_for(key).is_some() {
            return;
        }
        let files = self.drafts.composer(key).map(|draft| draft.files.clone());
        self.drafts
            .trays
            .insert(key.clone(), AttachmentTray::default());
        let env = self.composer_env().clone();
        for file in files.unwrap_or_default() {
            self.restore_attachment(key.clone(), env.clone(), file, cx);
        }
    }

    /// The draft that holds an attachment now: a rewrite can hand its files to the thread's draft.
    pub(crate) fn attachment_owner(&self, id: Uuid) -> Option<ComposerKey> {
        if self.attachments.has(id) {
            return self.drafts.loaded.clone();
        }
        let mut trays = self.drafts.trays.iter();
        trays.find_map(|(key, tray)| tray.has(id).then(|| key.clone()))
    }

    pub(super) fn consume_composer(&mut self, key: ComposerKey) {
        if let Some(composer) = self.drafts.composer(&key) {
            self.drafts.remove_files(composer);
        }
        match &key {
            ComposerKey::Draft(id) => {
                self.drafts.data.drafts.remove(id);
            }
            ComposerKey::Thread(_, _) => self.drafts.set_composer(&key, ComposerDraft::default()),
            ComposerKey::Queued(..) => {
                self.drafts.edits.remove(&key);
            }
        }
        self.drafts.trays.remove(&key);
        if self.drafts.loaded.as_ref() == Some(&key) {
            self.drafts.loaded = None;
            self.attachments.clear();
        }
        self.drafts.save();
    }

    fn discard_draft(&mut self, key: ComposerKey, window: &mut Window, cx: &mut Context<Self>) {
        if self.sending.contains(&key) || matches!(key, ComposerKey::Queued(..)) {
            return;
        }
        let Some(composer) = self.drafts.composer(&key).cloned() else {
            return;
        };
        self.close_toasts_where(
            |spec| matches!(spec.action, Some((_, toasts::Action::RestoreDraft))),
            cx,
        );
        let session = match &key {
            ComposerKey::Draft(id) => self.drafts.data.drafts.remove(id),
            ComposerKey::Thread(_, _) => {
                self.drafts.set_composer(
                    &key,
                    ComposerDraft {
                        text: String::new(),
                        files: vec![],
                        ..composer.clone()
                    },
                );
                None
            }
            ComposerKey::Queued(..) => None,
        };
        if let Some((_, _, previous)) = self.drafts.discarded.take() {
            self.drafts.remove_files(&previous);
        }
        self.drafts.discarded = Some((key.clone(), session, composer));
        self.drafts.trays.remove(&key);
        if self.drafts.loaded.as_ref() == Some(&key) {
            self.drafts.loaded = None;
            self.attachments.clear();
        }
        if matches!(&key, ComposerKey::Draft(id) if self.drafts.active.as_ref() == Some(id)) {
            self.leave_draft();
            self.draft_project_id = None;
            self.sync_selection(window, cx);
        }
        self.sync_composer_draft(window, cx);
        self.drafts.save();
        let mut toast = toasts::Spec::new(toasts::Kind::Info, self.tr("Discarded"));
        toast.action = Some((self.tr("Undo"), toasts::Action::RestoreDraft));
        self.toast(toast, cx);
        cx.notify();
    }

    pub(super) fn expire_discarded_draft(&mut self) {
        if let Some((_, _, composer)) = self.drafts.discarded.take() {
            self.drafts.remove_files(&composer);
        }
    }

    pub(super) fn undo_discard_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((key, session, composer)) = self.drafts.discarded.take() else {
            return;
        };
        if self
            .drafts
            .composer(&key)
            .is_some_and(ComposerDraft::has_content)
        {
            self.drafts.remove_files(&composer);
            self.bridge
                .set_notice(self.tr("The draft has new content."));
            return;
        }
        if let (ComposerKey::Draft(id), Some(session)) = (&key, session) {
            self.drafts.data.drafts.insert(*id, session);
        } else {
            self.drafts.set_composer(&key, composer);
        }
        if self.composer_key().as_ref() == Some(&key) {
            self.drafts.loaded = None;
            self.sync_composer_draft(window, cx);
        }
        self.drafts.save();
        cx.notify();
    }

    pub(crate) fn discard_draft_control(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        // A queued message's edit ends with its own Cancel.
        let key = self
            .composer_key()
            .filter(|key| !matches!(key, ComposerKey::Queued(..)))?;
        self.drafts
            .composer(&key)
            .filter(|draft| draft.has_content())?;
        Some(
            ui::ghost_icon_button(
                palette,
                "discard-composer-draft",
                "x",
                self.tr("Discard draft"),
            )
            .on_click(
                cx.listener(move |app, _, window, cx| app.discard_draft(key.clone(), window, cx)),
            )
            .into_any_element(),
        )
    }

    pub(super) fn sidebar_drafts(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let mut drafts = self
            .drafts
            .data
            .drafts
            .iter()
            .filter_map(|(&id, draft)| {
                let open = self.drafts.active == Some(id);
                let composer = if open {
                    self.drafts.frozen.as_ref()?
                } else {
                    &draft.composer
                };
                composer
                    .has_content()
                    .then_some((id, draft, composer, open))
            })
            .collect::<Vec<_>>();
        drafts.sort_by_key(|(_, draft, _, _)| std::cmp::Reverse(draft.created_at));
        drafts
            .into_iter()
            .map(|(id, draft, composer, open)| {
                let env = draft.env();
                let project = self
                    .shell_of(&env)
                    .projects
                    .iter()
                    .find(|p| p.id == draft.project);
                let title =
                    project.map_or_else(|| self.tr("Project"), |project| project.title.clone());
                let preview = composer
                    .text
                    .trim()
                    .lines()
                    .next()
                    .map(str::to_owned)
                    .unwrap_or_else(|| {
                        let count = composer.files.len();
                        self.i18n.tr_format(
                            if count == 1 {
                                "{count} attachment"
                            } else {
                                "{count} attachments"
                            },
                            &[("count", &count.to_string())],
                        )
                    });
                div()
                    .id(SharedString::from(format!("draft-{id}")))
                    .h(px(78.0))
                    .mb(px(4.0))
                    .px(px(10.0))
                    .py(px(8.0))
                    .rounded(px(p0_theme::RADIUS_MD))
                    .bg(if open {
                        palette.sidebar_row_active
                    } else {
                        palette.warning_accent.opacity(0.04)
                    })
                    .when(!open, |row| {
                        row.hover(|style| style.bg(palette.warning_accent.opacity(0.08)))
                    })
                    .cursor_pointer()
                    .on_click(
                        cx.listener(move |app, _, window, cx| app.reopen_draft(id, window, cx)),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .text_xs()
                            .text_color(palette.sidebar_muted_foreground)
                            .child(crate::composer::icon(
                                "icons/square-pen.svg",
                                12.0,
                                palette.warning,
                            ))
                            .children(project.map(|p| self.project_icon_in(&env, p, 16.0, palette)))
                            .child(div().flex_1().min_w_0().truncate().child(title))
                            .child(
                                ui::ghost_icon_button(
                                    palette,
                                    "discard-new-draft",
                                    "x",
                                    self.tr("Discard draft"),
                                )
                                .on_click(cx.listener(
                                    move |app, _, window, cx| {
                                        cx.stop_propagation();
                                        app.discard_draft(ComposerKey::Draft(id), window, cx);
                                    },
                                )),
                            ),
                    )
                    .child(div().truncate().text_sm().child(preview))
                    .into_any_element()
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restores_distinct_drafts_and_replies_from_the_native_home() {
        let home = std::env::temp_dir().join(format!("p0-composer-{}", Uuid::new_v4()));
        let mut drafts = Drafts::load(&home);
        let remote = EnvKey::Remote(EnvironmentId::new("remote"));
        let first = drafts.start(remote.clone(), "project".into());
        assert_eq!(first, drafts.start(remote.clone(), "project".into()));
        let first_key = ComposerKey::Draft(first);
        let content = ComposerDraft {
            text: "Unsent draft".into(),
            files: vec![
                serde_json::from_value(serde_json::json!({
                    "id": Uuid::new_v4(), "name": "notes.txt", "mime": "text/plain", "size": 12
                }))
                .unwrap(),
            ],
            runtime: Some(RuntimeMode::ApprovalRequired),
            model: None,
        };
        drafts.set_composer(&first_key, content.clone());
        let second = drafts.start(remote.clone(), "project".into());
        assert_ne!(first, second);
        drafts.data.last_draft = Some(first);
        let local_reply = ComposerKey::Thread(EnvKey::Local, "thread".into());
        let remote_reply = ComposerKey::Thread(remote.clone(), "thread".into());
        drafts.set_composer(
            &remote_reply,
            ComposerDraft {
                text: "Remote reply".into(),
                ..Default::default()
            },
        );
        drafts.save();

        let restored = Drafts::load(&home);
        assert_eq!(restored.data.last_draft, Some(first));
        assert_eq!(restored.data.drafts[&first].env(), remote);
        assert_eq!(restored.data.drafts[&first].project, "project");
        assert!(restored.composer(&first_key) == Some(&content));
        assert!(
            !restored
                .composer(&ComposerKey::Draft(second))
                .unwrap()
                .has_content()
        );
        assert!(restored.composer(&local_reply).is_none());
        assert_eq!(
            restored.composer(&remote_reply).unwrap().text,
            "Remote reply"
        );
        std::fs::remove_dir_all(home).unwrap();
    }
}
