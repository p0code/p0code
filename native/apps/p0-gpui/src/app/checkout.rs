//! Where a new thread works, under its composer: the current checkout or a new worktree, and
//! the branch (`BranchToolbar` and `BranchToolbar.logic.ts` in the web app).

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::{
    Anchor, AnyElement, Context, IntoElement as _, ParentElement as _, SharedString, Styled as _,
    div, px, svg,
};
use p0_protocol::{VcsListRefsResult, VcsRef, WorkspaceStrategy};
use p0_theme as tokens;

use super::{P0App, flow};
use crate::theme::AppPalette;

/// `GIT_LIST_BRANCHES_MAX_LIMIT`.
pub(crate) const REF_LIMIT: u32 = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum EnvMode {
    Local,
    Worktree,
}

/// The draft's checkout choice, for one project at a time.
#[derive(Default)]
pub(super) struct Checkout {
    project_id: Option<String>,
    /// `None` until the refs arrive.
    refs: Option<VcsListRefsResult>,
    /// A listing or a branch switch is on its way.
    pending: bool,
    mode: Option<EnvMode>,
    /// The base picked for a new worktree.
    base: Option<String>,
    /// An existing worktree picked with its branch.
    worktree: Option<(String, String)>,
    start_from_origin: Option<bool>,
    /// Dropped refs from before this are stale.
    generation: u64,
}

fn current_ref(refs: &[VcsRef]) -> Option<&VcsRef> {
    refs.iter().find(|r| r.current)
}

/// The web's `resolveDefaultWorktreeBaseBranch`.
fn default_base(refs: &[VcsRef]) -> Option<&str> {
    refs.iter()
        .find(|r| r.is_default)
        .or_else(|| current_ref(refs))
        .map(|r| r.name.as_str())
}

/// What picking `branch` in the current checkout does.
#[derive(Debug, PartialEq, Eq)]
enum Pick {
    /// The branch is checked out in a worktree of its own: the thread works there.
    Worktree(String),
    /// Already checked out in the project.
    Keep,
    Switch,
}

fn local_pick(branch: &VcsRef, root: &str) -> Pick {
    match &branch.worktree_path {
        Some(path) if !flow::same_folder(path, root) => Pick::Worktree(path.clone()),
        _ if branch.current => Pick::Keep,
        _ => Pick::Switch,
    }
}

/// The launch request for a choice, or `None` while a new worktree still lacks its base.
fn strategy(
    mode: EnvMode,
    listed: Option<&VcsListRefsResult>,
    base: Option<&str>,
    worktree: Option<&(String, String)>,
    start_from_origin: bool,
) -> Option<WorkspaceStrategy> {
    let root = WorkspaceStrategy::Root { branch: None };
    let Some(listed) = listed else {
        // Nothing listed yet: only a new worktree has to wait.
        return (mode == EnvMode::Local).then_some(root);
    };
    // A folder without git has no worktrees to make, whatever the default says.
    if !listed.is_repo {
        return Some(root);
    }
    let refs = listed.refs.as_slice();
    Some(match (mode, worktree) {
        (EnvMode::Worktree, _) => WorkspaceStrategy::Worktree {
            base_ref: base.or_else(|| default_base(refs))?.to_owned(),
            branch: None,
            start_from_origin: Some(start_from_origin),
        },
        (EnvMode::Local, Some((path, branch))) => WorkspaceStrategy::ExistingWorktree {
            worktree_path: path.clone(),
            branch: Some(branch.clone()),
        },
        (EnvMode::Local, None) => WorkspaceStrategy::Root {
            branch: current_ref(refs).map(|r| r.name.clone()),
        },
    })
}

impl P0App {
    /// The project a draft is in, unless it is the scratch project, which has no git.
    fn checkout_project(&self) -> Option<(String, String)> {
        if self.selected_thread_id.is_some() {
            return None;
        }
        let project = self.project(self.draft_project_id.as_deref()?)?;
        (!self.is_scratch(project)).then(|| (project.id.clone(), project.workspace_root.clone()))
    }

    /// Lists the draft's refs afresh, keeping the count that marks late answers as stale.
    pub(super) fn refresh_checkout(&mut self, cx: &mut Context<Self>) {
        self.checkout.project_id = None;
        self.sync_checkout(cx);
    }

    /// Starts over when the draft moves to another project, and lists its refs.
    pub(super) fn sync_checkout(&mut self, cx: &mut Context<Self>) {
        let project = self.checkout_project();
        let id = project.as_ref().map(|(id, _)| id.clone());
        if id == self.checkout.project_id {
            return;
        }
        self.checkout = Checkout {
            project_id: id,
            generation: self.checkout.generation + 1,
            ..Checkout::default()
        };
        if let Some((_, root)) = project {
            self.list_refs(root, cx);
        }
    }

    fn list_refs(&mut self, root: String, cx: &mut Context<Self>) {
        self.checkout.pending = true;
        let generation = self.checkout.generation;
        let fetch = self.bridge.list_refs(root, REF_LIMIT);
        cx.spawn(async move |this, cx| {
            let result = fetch.await;
            this.update(cx, |app, cx| {
                if app.checkout.generation != generation {
                    return;
                }
                app.checkout.pending = false;
                match result {
                    Ok(refs) => app.checkout.refs = Some(refs),
                    // Without refs the strip stays away and a send uses the project folder.
                    Err(err) => tracing::warn!(error = %err, "vcs.listRefs failed"),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn env_mode(&self) -> EnvMode {
        if let Some(mode) = self.checkout.mode {
            return mode;
        }
        let project = self
            .checkout
            .project_id
            .as_deref()
            .and_then(|id| self.project(id))
            .and_then(|p| p.default_thread_env_mode.clone());
        let default = project.or_else(|| {
            self.bridge
                .server_settings()?
                .get("defaultThreadEnvMode")?
                .as_str()
                .map(str::to_owned)
        });
        match default.as_deref() {
            Some("worktree") => EnvMode::Worktree,
            _ => EnvMode::Local,
        }
    }

    fn start_from_origin(&self) -> bool {
        self.checkout.start_from_origin.unwrap_or_else(|| {
            self.bridge
                .server_settings()
                .and_then(|s| s.get("newWorktreesStartFromOrigin")?.as_bool())
                .unwrap_or(true)
        })
    }

    fn repo_refs(&self) -> Option<&[VcsRef]> {
        self.checkout
            .refs
            .as_ref()
            .filter(|r| r.is_repo)
            .map(|r| r.refs.as_slice())
    }

    /// Where the draft's first message launches; `None` while that is still being worked out.
    pub(crate) fn launch_strategy(&self) -> Option<WorkspaceStrategy> {
        if self.checkout_project().is_none() {
            return Some(WorkspaceStrategy::Root { branch: None });
        }
        let mode = self.env_mode();
        // A switch in flight would launch on the branch being left.
        if self.checkout.pending && (mode == EnvMode::Worktree || self.checkout.refs.is_some()) {
            return None;
        }
        strategy(
            mode,
            self.checkout.refs.as_ref(),
            self.checkout.base.as_deref(),
            self.checkout.worktree.as_ref(),
            self.start_from_origin(),
        )
    }

    /// Says why a send did nothing, unless it only has to wait, and lists the refs again.
    pub(crate) fn report_blocked_launch(&mut self, cx: &mut Context<Self>) {
        if self.checkout.pending {
            return;
        }
        let message = "Select a base branch before sending in New worktree mode.";
        self.bridge.set_notice(self.i18n.tr(message).to_owned());
        if let Some((_, root)) = self.checkout_project() {
            self.list_refs(root, cx);
        }
    }

    fn pick_ref(&mut self, branch: VcsRef, cx: &mut Context<Self>) {
        let Some((_, root)) = self.checkout_project() else {
            return;
        };
        if self.env_mode() == EnvMode::Worktree {
            self.checkout.base = Some(branch.name);
            cx.notify();
            return;
        }
        match local_pick(&branch, &root) {
            Pick::Worktree(path) => self.checkout.worktree = Some((path, branch.name)),
            Pick::Keep => self.checkout.worktree = None,
            Pick::Switch => {
                self.checkout.worktree = None;
                self.checkout.pending = true;
                let generation = self.checkout.generation;
                let switch = self.bridge.switch_ref(root.clone(), branch.name);
                cx.spawn(async move |this, cx| {
                    let result = switch.await;
                    this.update(cx, |app, cx| {
                        if app.checkout.generation != generation {
                            return;
                        }
                        if let Err(err) = result {
                            app.bridge.set_notice(format!(
                                "{} {err}",
                                app.i18n.tr("Failed to switch ref.")
                            ));
                        }
                        app.list_refs(root, cx);
                        cx.notify();
                    })
                    .ok();
                })
                .detach();
            }
        }
        cx.notify();
    }

    /// The branch control's text (`resolveBranchTriggerLabel`).
    fn branch_label(&self, mode: EnvMode, refs: &[VcsRef]) -> String {
        let current = current_ref(refs).map(|r| r.name.as_str());
        match mode {
            EnvMode::Local => self
                .checkout
                .worktree
                .as_ref()
                .map(|(_, branch)| branch.as_str())
                .or(current)
                .map_or_else(|| self.i18n.tr("Select ref").to_owned(), str::to_owned),
            EnvMode::Worktree => {
                let Some(base) = self.checkout.base.as_deref().or_else(|| default_base(refs))
                else {
                    return self.i18n.tr("Select ref").to_owned();
                };
                let local = refs.iter().any(|r| r.name == base && !r.is_remote);
                let message = if self.start_from_origin() && local {
                    "From {branch} (remote)"
                } else {
                    "From {branch}"
                };
                self.i18n.tr_format(message, &[("branch", base)])
            }
        }
    }

    /// The workspace and branch pickers, for a draft in a git repository.
    pub(crate) fn render_checkout(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        self.checkout_project()?;
        let refs = self.repo_refs()?.to_vec();
        let mode = self.env_mode();
        let muted = palette.muted_foreground;
        let glyph = |name: &str| {
            svg()
                .path(SharedString::from(format!("icons/{name}.svg")))
                .flex_none()
                .size(px(14.0))
                .text_color(muted)
        };
        let trigger = |id: &'static str, icon: &str, label: String| {
            Button::new(id).ghost().h(px(28.0)).child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .min_w_0()
                    .text_size(px(tokens::TEXT_XS.size))
                    .text_color(muted)
                    .child(glyph(icon))
                    .child(
                        div()
                            .max_w(px(220.0))
                            .truncate()
                            .child(SharedString::from(label)),
                    )
                    .child(glyph("chevron-down")),
            )
        };

        let in_worktree = self.checkout.worktree.is_some();
        let local_label = if mode == EnvMode::Local && in_worktree {
            "Current worktree"
        } else {
            "Current checkout"
        };
        let modes = [
            (EnvMode::Local, self.i18n.tr(local_label).to_owned()),
            (EnvMode::Worktree, self.i18n.tr("New worktree").to_owned()),
        ];
        let mode_label = modes[usize::from(mode == EnvMode::Worktree)].1.clone();
        let mode_icon = match mode {
            EnvMode::Local if in_worktree => "folder-git",
            EnvMode::Local => "folder",
            EnvMode::Worktree => "folder-git-2",
        };
        let view = cx.entity();
        let mode_menu = trigger("checkout-mode", mode_icon, mode_label).dropdown_menu_with_anchor(
            Anchor::BottomLeft,
            move |mut menu, _, _| {
                menu = menu.min_w(px(200.0));
                for (value, label) in &modes {
                    let (value, view) = (*value, view.clone());
                    menu = menu.item(
                        PopupMenuItem::new(SharedString::from(label.clone()))
                            .checked(value == mode)
                            .on_click(move |_, _, cx| {
                                view.update(cx, |app, cx| {
                                    app.checkout.mode = Some(value);
                                    cx.notify();
                                });
                            }),
                    );
                }
                menu
            },
        );

        let label = self.branch_label(mode, &refs);
        let picked = match mode {
            EnvMode::Local => self
                .checkout
                .worktree
                .as_ref()
                .map(|(_, branch)| branch.clone())
                .or_else(|| current_ref(&refs).map(|r| r.name.clone())),
            EnvMode::Worktree => self
                .checkout
                .base
                .clone()
                .or_else(|| default_base(&refs).map(str::to_owned)),
        };
        let from_origin = (mode == EnvMode::Worktree).then(|| {
            (
                SharedString::from(self.i18n.tr("Start from remote").to_owned()),
                self.start_from_origin(),
            )
        });
        let tags = ["current", "worktree", "remote", "default"]
            .map(|tag| (tag, self.i18n.tr(tag).to_owned()));
        let view = cx.entity();
        let branch_menu = trigger("checkout-branch", "git-branch", label)
            .dropdown_menu_with_anchor(Anchor::BottomLeft, move |mut menu, _, _| {
                menu = menu.min_w(px(280.0)).max_h(px(320.0)).scrollable(true);
                if let Some((text, checked)) = &from_origin {
                    let (view, checked) = (view.clone(), *checked);
                    menu = menu
                        .item(PopupMenuItem::new(text.clone()).checked(checked).on_click(
                            move |_, _, cx| {
                                view.update(cx, |app, cx| {
                                    app.checkout.start_from_origin = Some(!checked);
                                    cx.notify();
                                });
                            },
                        ))
                        .separator();
                }
                for branch in &refs {
                    // The web's one badge per ref.
                    let tag = if branch.current {
                        Some("current")
                    } else if branch.worktree_path.is_some() {
                        Some("worktree")
                    } else if branch.is_remote {
                        Some("remote")
                    } else {
                        branch.is_default.then_some("default")
                    };
                    let text = match tag.and_then(|t| tags.iter().find(|(id, _)| *id == t)) {
                        Some((_, tag)) => format!("{}  ·  {tag}", branch.name),
                        None => branch.name.clone(),
                    };
                    let checked = picked.as_deref() == Some(branch.name.as_str());
                    let (view, branch) = (view.clone(), branch.clone());
                    menu = menu.item(
                        PopupMenuItem::new(SharedString::from(text))
                            .checked(checked)
                            .on_click(move |_, _, cx| {
                                view.update(cx, |app, cx| app.pick_ref(branch.clone(), cx));
                            }),
                    );
                }
                menu
            });

        Some(
            div()
                .flex()
                .items_center()
                .gap(px(4.0))
                .min_w_0()
                .child(mode_menu)
                .child(branch_menu)
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn branch(name: &str, current: bool, default: bool, worktree: Option<&str>) -> VcsRef {
        VcsRef {
            name: name.to_owned(),
            is_remote: false,
            current,
            is_default: default,
            worktree_path: worktree.map(str::to_owned),
        }
    }

    #[test]
    fn the_choice_becomes_the_web_launch_strategy() {
        let refs = VcsListRefsResult {
            refs: vec![
                branch("main", false, true, None),
                branch("topic", true, false, Some("/repo")),
            ],
            is_repo: true,
        };
        let local = strategy(EnvMode::Local, Some(&refs), None, None, true);
        assert_eq!(
            local,
            Some(WorkspaceStrategy::Root {
                branch: Some("topic".to_owned())
            })
        );
        // A new worktree starts from the default branch until another is picked.
        assert_eq!(
            strategy(EnvMode::Worktree, Some(&refs), None, None, true),
            Some(WorkspaceStrategy::Worktree {
                base_ref: "main".to_owned(),
                branch: None,
                start_from_origin: Some(true),
            })
        );
        let existing = ("/wt".to_owned(), "side".to_owned());
        assert_eq!(
            strategy(EnvMode::Local, Some(&refs), None, Some(&existing), true),
            Some(WorkspaceStrategy::ExistingWorktree {
                worktree_path: "/wt".to_owned(),
                branch: Some("side".to_owned()),
            })
        );
        // Without refs the current checkout still launches; a new worktree waits.
        assert!(strategy(EnvMode::Local, None, None, None, true).is_some());
        assert_eq!(strategy(EnvMode::Worktree, None, None, None, true), None);
        let folder = VcsListRefsResult {
            refs: Vec::new(),
            is_repo: false,
        };
        assert_eq!(
            strategy(EnvMode::Worktree, Some(&folder), None, None, true),
            Some(WorkspaceStrategy::Root { branch: None })
        );
    }

    #[test]
    fn a_branch_checked_out_elsewhere_is_not_switched_to() {
        assert_eq!(
            local_pick(&branch("side", false, false, Some("/wt")), "/repo"),
            Pick::Worktree("/wt".to_owned())
        );
        assert_eq!(
            local_pick(&branch("topic", true, false, Some("/repo/")), "/repo"),
            Pick::Keep
        );
        assert_eq!(
            local_pick(&branch("main", false, true, None), "/repo"),
            Pick::Switch
        );
    }
}
