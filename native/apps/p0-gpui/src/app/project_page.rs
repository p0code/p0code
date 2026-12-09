use gpui_kit::component::Sizable as _;
use gpui_kit::component::input::{Input, InputEvent};
use gpui_kit::{
    AnyElement, Context, FontWeight, InteractiveElement as _, IntoElement as _, ParentElement as _,
    PromptLevel, SharedString, StatefulInteractiveElement as _, Styled as _, Window, div, px,
};
use p0_client::EnvKey;
use p0_protocol::{ProjectIcon, ProjectShell};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{P0App, View, flow, pages::Field};
use crate::{settings::ui, theme::AppPalette};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ProjectTarget {
    pub env: EnvKey,
    pub id: String,
}

#[derive(Default)]
pub(super) struct ProjectPage {
    pub target: Option<ProjectTarget>,
    edit: Option<Editor>,
}

#[derive(Clone)]
enum EditKind {
    Name,
    Favicon,
    Emoji,
    Folder,
    Script(Option<String>),
}

struct Editor {
    kind: EditKind,
    first: Field,
    second: Option<Field>,
}

fn project_scripts(settings: &Value, project: &ProjectShell) -> Vec<Value> {
    if let Some(scripts) =
        settings["projectSettingsOverrides"][&project.id]["defaultProjectScripts"].as_array()
    {
        return scripts.clone();
    }
    let defaults = settings["defaultProjectScripts"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    if settings["projectSettingsFolded"].as_bool() == Some(true) {
        return defaults;
    }
    match settings["projectScriptOverrides"].get(&project.id) {
        Some(Value::Array(scripts)) => scripts.clone(),
        Some(Value::Null) => defaults,
        _ if !project.scripts.is_empty() => project.scripts.clone(),
        _ => defaults,
    }
}

impl P0App {
    pub(crate) fn project_at(&self, target: &ProjectTarget) -> Option<&ProjectShell> {
        self.shell_of(&target.env)
            .projects
            .iter()
            .find(|p| p.id == target.id)
    }

    pub(crate) fn open_project_page(
        &mut self,
        target: ProjectTarget,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.close_modal(cx);
        self.project_page = ProjectPage {
            target: Some(target),
            edit: None,
        };
        self.view = View::Project;
        self.dialog = None;
        self.details_popover = false;
        self.model_picker.close_menus();
        window.focus(&self.focus, cx);
        cx.notify();
    }

    fn project_members(&self, target: &ProjectTarget) -> Vec<ProjectTarget> {
        let Some(group) = self
            .groups_of(&target.env)
            .into_iter()
            .find(|group| group.contains(&target.id))
        else {
            return Vec::new();
        };
        group
            .members
            .iter()
            .map(|project| ProjectTarget {
                env: target.env.clone(),
                id: project.id.clone(),
            })
            .collect()
    }

    fn update_project_group(&self, target: &ProjectTarget, update: Value) {
        let Some(update) = update.as_object() else {
            return;
        };
        for member in self.project_members(target) {
            self.bridge
                .mutate_project(&member.env, &member.id, "project.update", update.clone());
        }
    }

    fn update_project_override(&self, target: &ProjectTarget, key: &str, value: Value) {
        let Some(settings) = self.bridge.server_settings_for(&target.env) else {
            return;
        };
        let mut overrides = settings["projectSettingsOverrides"][&target.id]
            .as_object()
            .cloned()
            .unwrap_or_default();
        if value.is_null() {
            overrides.remove(key);
        } else {
            overrides.insert(key.to_owned(), value);
        }
        let next = (!overrides.is_empty()).then_some(overrides);
        self.bridge.update_settings_in(
            &target.env,
            json!({ "projectSettingsOverrides": { &target.id: next } }),
        );
    }

    fn edit_project(
        &mut self,
        kind: EditKind,
        first: String,
        second: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let field = |this: &Self, value: String, window: &mut Window, cx: &mut Context<Self>| {
            let field = this.page_field("", window, cx, |this, event, _, cx| {
                if matches!(event, InputEvent::PressEnter { .. }) {
                    this.save_project_editor(cx);
                }
            });
            field
                .input
                .update(cx, |input, cx| input.set_value(value, window, cx));
            field
        };
        let first = field(self, first, window, cx);
        let second = second.map(|value| field(self, value, window, cx));
        first.input.update(cx, |input, cx| input.focus(window, cx));
        self.project_page.edit = Some(Editor {
            kind,
            first,
            second,
        });
        cx.notify();
    }

    fn save_project_editor(&mut self, cx: &mut Context<Self>) {
        let Some((target, edit)) = self
            .project_page
            .target
            .as_ref()
            .zip(self.project_page.edit.as_ref())
        else {
            return;
        };
        let Some(project) = self.project_at(target) else {
            return;
        };
        let first = edit.first.input.read(cx).value().trim().to_owned();
        let second = edit
            .second
            .as_ref()
            .map(|field| field.input.read(cx).value().trim().to_owned());
        if first.is_empty() || second.as_ref().is_some_and(String::is_empty) {
            self.bridge
                .set_notice(self.tr("Fill in the required fields."));
            return;
        }
        match &edit.kind {
            EditKind::Name => self.update_project_group(target, json!({"title": first})),
            EditKind::Favicon => self
                .update_project_group(target, json!({"faviconPath": first, "projectIcon": null})),
            EditKind::Emoji => self.update_project_group(
                target,
                json!({"projectIcon": {"kind": "emoji", "emoji": first}, "faviconPath": null}),
            ),
            EditKind::Folder => {
                let Some(name) = second else { return };
                self.bridge.mutate_project(
                    &target.env,
                    &target.id,
                    "project.update",
                    serde_json::Map::from_iter([(
                        "trackFolders".into(),
                        json!([{ "path": first, "name": name }]),
                    )]),
                );
            }
            EditKind::Script(id) => {
                let Some(settings) = self.bridge.server_settings_for(&target.env) else {
                    return;
                };
                let Some(command) = second else { return };
                let mut scripts = project_scripts(&settings, project);
                if let Some(id) = id {
                    let Some(script) = scripts
                        .iter_mut()
                        .find(|script| script["id"] == id.as_str())
                    else {
                        return;
                    };
                    script["name"] = first.into();
                    script["command"] = command.into();
                } else {
                    scripts.push(json!({"id": Uuid::new_v4().to_string(), "name": first, "command": command, "icon": "play", "runOnWorktreeCreate": false}));
                }
                self.update_project_override(target, "defaultProjectScripts", json!(scripts));
            }
        }
        self.project_page.edit = None;
        cx.notify();
    }

    fn remove_project(
        &mut self,
        members: Vec<ProjectTarget>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let answer =
            window.prompt(
                PromptLevel::Warning,
                &self.tr("Remove project"),
                Some(&self.tr(
                    "Deletes the project entry and its threads. Files on disk are not touched.",
                )),
                &[self.i18n.tr("Remove project"), self.i18n.tr("Cancel")],
                cx,
            );
        cx.spawn(async move |this, cx| {
            if answer.await == Ok(0) {
                this.update(cx, |app, cx| {
                    for target in members {
                        app.bridge.mutate_project(
                            &target.env,
                            &target.id,
                            "project.delete",
                            serde_json::Map::from_iter([("force".into(), true.into())]),
                        );
                    }
                    cx.notify();
                })
                .ok();
            }
        })
        .detach();
    }

    pub(super) fn render_project_page(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let nav = self.render_project_settings_nav(palette, window, cx);
        let close = ui::ghost_button(palette, "projects-list", "arrow-left", self.tr("Projects"))
            .on_click(cx.listener(|app, _, _, cx| {
                app.view = View::Chat;
                app.open_settings("/settings/projects", cx);
            }));
        let Some(target) = self.project_page.target.clone() else {
            return div().flex_1().child(close).into_any_element();
        };
        let Some(project) = self.project_at(&target) else {
            return div()
                .flex_1()
                .p(px(16.0))
                .child(close)
                .child(ui::note(palette, self.tr("Project unavailable")))
                .into_any_element();
        };
        let settings = self.bridge.server_settings_for(&target.env);
        let members = self.project_members(&target);
        let env_label = self
            .environment_label(&target.env)
            .unwrap_or_else(|| self.tr("Local"));
        let render_target = target.clone();
        let header = div()
            .px(px(16.0))
            .h(px(p0_theme::WORKSPACE_TOPBAR_HEIGHT))
            .flex_none()
            .flex()
            .items_center()
            .gap(px(8.0))
            .border_b_1()
            .border_color(palette.border)
            .child(close)
            .child(self.project_icon_in(&target.env, project, 19.0, palette))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.tr("Projects")),
            )
            .child(
                ui::ghost_button(
                    palette,
                    "project-new-thread",
                    "square-pen",
                    self.tr("New thread"),
                )
                .on_click(cx.listener(move |app, _, window, cx| {
                    app.open_draft_in(
                        render_target.env.clone(),
                        render_target.id.clone(),
                        window,
                        cx,
                    )
                })),
            );
        let title = project.title.clone();
        let icon_description = match &project.project_icon {
            Some(ProjectIcon::Lucide { name, color, .. }) => format!("{name} · {color}"),
            Some(ProjectIcon::Monogram { text, color }) => format!("{text} · {color}"),
            Some(ProjectIcon::Emoji { emoji }) => emoji.clone(),
            _ => project
                .favicon_path
                .clone()
                .unwrap_or_else(|| self.tr("Automatic")),
        };
        let current_path = project.favicon_path.clone().unwrap_or_default();
        let reset_target = target.clone();
        let pin_target = target.clone();
        let archive_target = target.clone();
        let pinned = members.iter().any(|target| {
            self.project_at(target)
                .is_some_and(|p| p.pinned_at.is_some())
        });
        let archived = members.iter().all(|target| {
            self.project_at(target)
                .is_some_and(|p| p.archived_at.is_some())
        });
        let overview = self
            .section(palette, "Project")
            .row(
                ui::row(palette, self.tr("Name"))
                    .description(self.tr(
                        "The shared name for this project group in the sidebar and thread lists.",
                    ))
                    .control(
                        ui::ghost_label_button(palette, "project-rename", project.title.clone())
                            .on_click(cx.listener(move |app, _, window, cx| {
                                app.edit_project(EditKind::Name, title.clone(), None, window, cx)
                            })),
                    ),
            )
            .row(
                ui::row(palette, self.tr("Project icon"))
                    .description(icon_description)
                    .control(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .child(self.project_icon_in(&target.env, project, 24.0, palette))
                            .child(
                                ui::ghost_label_button(
                                    palette,
                                    "project-icon",
                                    self.tr("Choose icon"),
                                )
                                .on_click(cx.listener(
                                    |app, _, window, cx| {
                                        app.edit_project(
                                            EditKind::Emoji,
                                            String::new(),
                                            None,
                                            window,
                                            cx,
                                        )
                                    },
                                )),
                            )
                            .child(
                                ui::ghost_label_button(
                                    palette,
                                    "project-favicon",
                                    self.tr("Choose file"),
                                )
                                .on_click(cx.listener(
                                    move |app, _, window, cx| {
                                        app.edit_project(
                                            EditKind::Favicon,
                                            current_path.clone(),
                                            None,
                                            window,
                                            cx,
                                        )
                                    },
                                )),
                            )
                            .child(
                                ui::ghost_label_button(
                                    palette,
                                    "project-icon-reset",
                                    self.tr("Reset"),
                                )
                                .on_click(cx.listener(
                                    move |app, _, _, _| {
                                        app.update_project_group(
                                            &reset_target,
                                            json!({"projectIcon":null, "faviconPath":null}),
                                        )
                                    },
                                )),
                            ),
                    ),
            )
            .row(
                ui::row(palette, self.tr("Pin"))
                    .description(self.tr("Pinned projects come first in project pickers."))
                    .control(self.switch_of(
                        palette,
                        "project-pin",
                        "Pin project",
                        pinned,
                        move |app, on, _, _| {
                            app.update_project_group(&pin_target, json!({"pinned": on}))
                        },
                        cx,
                    )),
            )
            .row(
                ui::row(palette, self.tr("Archive"))
                    .description(
                        self.tr(
                            "Hides the project from project pickers. Threads and files are kept.",
                        ),
                    )
                    .control(
                        ui::ghost_label_button(
                            palette,
                            "project-archive",
                            self.tr(if archived { "Unarchive" } else { "Archive" }),
                        )
                        .on_click(cx.listener(move |app, _, _, _| {
                            app.update_project_group(
                                &archive_target,
                                json!({"archived": !archived}),
                            )
                        })),
                    ),
            );

        let env_target = target.clone();
        let workspace = self.select_of(
            palette,
            "project-default-workspace",
            170.0,
            &[
                (None, "Inherit"),
                (Some("local"), "Current checkout"),
                (Some("worktree"), "New worktree"),
            ],
            match project.default_thread_env_mode.as_deref() {
                Some("local") => Some("local"),
                Some("worktree") => Some("worktree"),
                _ => None,
            },
            move |app, mode, _, _| {
                app.update_project_group(&env_target, json!({"defaultThreadEnvMode":mode}))
            },
            cx,
        );
        let models = crate::composer::available_models(
            self.bridge.server_config_for(&target.env).as_deref(),
        );
        let model_target = target.clone();
        let model_options = std::iter::once((None, SharedString::from(self.tr("Inherit"))))
            .chain(models.iter().map(|model| {
                (
                    Some(model.to_selection()),
                    SharedString::from(format!("{} · {}", model.provider_label, model.model_label)),
                )
            }))
            .collect();
        let model_picker = if models.is_empty() {
            ui::note(palette, self.tr("No providers available")).into_any_element()
        } else {
            ui::select(
                palette,
                "project-default-model",
                220.0,
                model_options,
                &project.default_model_selection,
                cx.listener(
                    move |app, model: &Option<p0_protocol::ModelSelection>, _, _| {
                        app.update_project_group(
                            &model_target,
                            json!({"defaultModelSelection":model}),
                        );
                    },
                ),
            )
        };
        let defaults = self
            .section(palette, "New threads")
            .row(
                ui::row(palette, self.tr("Model"))
                    .description(self.tr("Model for new threads in this project."))
                    .control(model_picker),
            )
            .row(
                ui::row(palette, self.tr("Workspace"))
                    .description(self.tr("Where new threads in this project start."))
                    .control(workspace),
            );
        let mut actions = self.section(palette, "Actions");
        if let Some(settings) = settings {
            let scripts = project_scripts(&settings, project);
            actions = actions.action(
                ui::ghost_button(palette, "project-add-action", "plus", self.tr("Add action"))
                    .on_click(cx.listener(|app, _, window, cx| {
                        app.edit_project(
                            EditKind::Script(None),
                            String::new(),
                            Some(String::new()),
                            window,
                            cx,
                        )
                    })),
            );
            if scripts.is_empty() {
                actions = actions.row(ui::muted_row(palette, self.tr("No actions configured.")));
            }
            for script in scripts {
                let Some(id) = script["id"].as_str().map(str::to_owned) else {
                    continue;
                };
                let name = script["name"].as_str().unwrap_or_default().to_owned();
                let command = script["command"].as_str().unwrap_or_default().to_owned();
                let (edit_name, edit_command, edit_id, delete_id) =
                    (name.clone(), command.clone(), id.clone(), id.clone());
                let delete_target = target.clone();
                actions = actions.row(
                    ui::row(palette, name).description(command).control(
                        div()
                            .flex()
                            .gap(px(4.0))
                            .child(
                                ui::ghost_label_button(
                                    palette,
                                    format!("project-script-edit-{id}"),
                                    self.tr("Edit"),
                                )
                                .on_click(cx.listener(
                                    move |app, _, window, cx| {
                                        app.edit_project(
                                            EditKind::Script(Some(edit_id.clone())),
                                            edit_name.clone(),
                                            Some(edit_command.clone()),
                                            window,
                                            cx,
                                        )
                                    },
                                )),
                            )
                            .child(
                                ui::ghost_icon_button(
                                    palette,
                                    format!("project-script-remove-{id}"),
                                    "trash-2",
                                    self.tr("Remove"),
                                )
                                .on_click(cx.listener(
                                    move |app, _, _, _| {
                                        let Some(project) = app.project_at(&delete_target) else {
                                            return;
                                        };
                                        let Some(settings) =
                                            app.bridge.server_settings_for(&delete_target.env)
                                        else {
                                            return;
                                        };
                                        let scripts = project_scripts(&settings, project)
                                            .into_iter()
                                            .filter(|script| script["id"] != delete_id.as_str())
                                            .collect::<Vec<_>>();
                                        app.update_project_override(
                                            &delete_target,
                                            "defaultProjectScripts",
                                            json!(scripts),
                                        );
                                    },
                                )),
                            ),
                    ),
                );
            }
        } else {
            actions = actions.row(self.loading_note(palette));
        }

        let mut repositories = self
            .section(palette, "Repositories")
            .action(
                ui::ghost_button(palette, "project-add-folder", "plus", self.tr("Add folder"))
                    .on_click(cx.listener(|app, _, window, cx| {
                        app.edit_project(
                            EditKind::Folder,
                            String::new(),
                            Some(String::new()),
                            window,
                            cx,
                        )
                    })),
            )
            .row(
                ui::row(palette, self.tr("Project folder"))
                    .description(project.workspace_root.clone()),
            );
        for folder in &project.tracked_folders {
            let mut row = ui::row(palette, folder.name.clone()).description(folder.path.clone());
            if !folder.discovered {
                let path = folder.path.clone();
                let target = target.clone();
                row = row.control(
                    ui::ghost_icon_button(
                        palette,
                        format!("project-untrack-{path}"),
                        "x",
                        self.tr("Remove"),
                    )
                    .on_click(cx.listener(move |app, _, _, _| {
                        app.bridge.mutate_project(
                            &target.env,
                            &target.id,
                            "project.update",
                            serde_json::Map::from_iter([("untrackFolders".into(), json!([path]))]),
                        )
                    })),
                );
            }
            repositories = repositories.row(row);
        }
        let mut checkouts = self.section(palette, "Checkouts");
        for member in &members {
            let Some(p) = self.project_at(member) else {
                continue;
            };
            let key = Self::checkout_grouping_key(&member.env, &member.id);
            let grouping = self.prefs.project_grouping_overrides.get(&key).cloned();
            let select = self.select_of(
                palette,
                format!("checkout-grouping-{key}"),
                176.0,
                &[
                    (None, "Use global default"),
                    (Some("repository".to_owned()), "Group by repository"),
                    (
                        Some("repository_path".to_owned()),
                        "Group by repository folder",
                    ),
                    (Some("separate".to_owned()), "Keep separate"),
                ],
                grouping,
                move |app, mode, window, cx| {
                    app.update_prefs(
                        |prefs| {
                            if let Some(mode) = mode {
                                prefs.project_grouping_overrides.insert(key.clone(), mode);
                            } else {
                                prefs.project_grouping_overrides.remove(&key);
                            }
                        },
                        window,
                        cx,
                    )
                },
                cx,
            );
            let mut controls = div().flex().items_center().gap(px(6.0)).child(select);
            if members.len() > 1 {
                let member = member.clone();
                controls = controls.child(
                    ui::ghost_label_button(
                        palette,
                        format!("project-remove-{}", member.id),
                        self.tr("Remove"),
                    )
                    .on_click(cx.listener(move |app, _, window, cx| {
                        app.remove_project(vec![member.clone()], window, cx)
                    })),
                );
            }
            checkouts = checkouts.row(
                ui::row(
                    palette,
                    self.environment_label(&member.env)
                        .unwrap_or_else(|| self.tr("Local")),
                )
                .description(p.workspace_root.clone())
                .control(controls),
            );
        }

        let mut threads = self.section(palette, "Threads");
        let mut rows = members
            .iter()
            .flat_map(|member| {
                self.shell_of(&member.env)
                    .threads_for_project(&member.id)
                    .into_iter()
                    .filter(|t| flow::is_live(t))
                    .map(move |thread| (member, thread))
            })
            .collect::<Vec<_>>();
        rows.sort_by(|(_, a), (_, b)| b.updated_at.cmp(&a.updated_at));
        if rows.is_empty() {
            threads = threads.row(ui::muted_row(palette, self.tr("No threads yet")));
        }
        for (member, thread) in rows {
            let (id, env) = (thread.id.clone(), member.env.clone());
            let label = if thread.title.is_empty() {
                self.tr("Untitled thread")
            } else {
                thread.title.clone()
            };
            threads = threads.row(
                ui::row(palette, label)
                    .description(super::sidebar::relative_time(
                        &thread.updated_at,
                        &self.i18n,
                    ))
                    .control(
                        ui::ghost_button(
                            palette,
                            format!("project-thread-{id}"),
                            "arrow-right",
                            self.tr("Open thread"),
                        )
                        .on_click(cx.listener(move |app, _, _, cx| {
                            app.open_thread_in(env.clone(), id.clone(), cx)
                        })),
                    ),
            );
        }
        let danger = self.section(palette, "Danger").row(
            ui::row(palette, self.tr("Remove project"))
                .description(self.tr(
                    "Deletes the project entry and its threads. Files on disk are not touched.",
                ))
                .control(
                    ui::ghost_button(
                        palette,
                        "project-remove-all",
                        "trash-2",
                        self.tr("Remove project"),
                    )
                    .on_click(cx.listener(move |app, _, window, cx| {
                        app.remove_project(members.clone(), window, cx)
                    })),
                ),
        );
        div()
            .flex_1()
            .min_w_0()
            .h_full()
            .flex()
            .flex_col()
            .child(header)
            .child(
                div().flex().flex_1().min_h_0().child(nav).child(
                    div()
                        .id("project-page-scroll")
                        .flex_1()
                        .min_w_0()
                        .min_h_0()
                        .overflow_y_scroll()
                        .child(
                            div()
                                .mx_auto()
                                .max_w(px(920.0))
                                .p(px(24.0))
                                .flex()
                                .flex_col()
                                .gap(px(22.0))
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap(px(8.0))
                                        .child(ui::note(palette, self.tr("Applying settings for")))
                                        .child(self.project_icon_in(
                                            &target.env,
                                            project,
                                            16.0,
                                            palette,
                                        ))
                                        .child(project.title.clone())
                                        .child(ui::note(palette, format!("· {env_label}"))),
                                )
                                .children(self.render_project_editor(palette, cx))
                                .child(overview)
                                .child(defaults)
                                .child(actions)
                                .child(repositories)
                                .child(checkouts)
                                .child(threads)
                                .child(danger),
                        ),
                ),
            )
            .into_any_element()
    }

    fn render_project_editor(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let editor = self.project_page.edit.as_ref()?;
        let (title, first, second) = match editor.kind {
            EditKind::Name => ("Name", "Project name", ""),
            EditKind::Favicon => ("Choose file", "Icon path", ""),
            EditKind::Emoji => ("Choose icon", "Emoji", ""),
            EditKind::Folder => ("Add folder", "Folder path", "Name"),
            EditKind::Script(_) => ("Action", "Name", "Command"),
        };
        let mut editor_rows = self.section(palette, title).row(
            ui::row(palette, self.tr(first))
                .control(Input::new(&editor.first.input).small().w(px(280.0))),
        );
        if let Some(field) = &editor.second {
            editor_rows = editor_rows.row(
                ui::row(palette, self.tr(second))
                    .control(Input::new(&field.input).small().w(px(280.0))),
            );
        }
        Some(
            editor_rows
                .action(
                    div()
                        .flex()
                        .gap(px(4.0))
                        .child(
                            ui::ghost_label_button(
                                palette,
                                "project-editor-cancel",
                                self.tr("Cancel"),
                            )
                            .on_click(cx.listener(|app, _, _, cx| {
                                app.project_page.edit = None;
                                cx.notify();
                            })),
                        )
                        .child(
                            ui::ghost_label_button(palette, "project-editor-save", self.tr("Save"))
                                .on_click(cx.listener(|app, _, _, cx| app.save_project_editor(cx))),
                        ),
                )
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_actions_follow_override_then_folded_defaults_then_legacy() {
        let project: ProjectShell = serde_json::from_value(json!({
            "id": "p", "title": "Example", "workspaceRoot": "/sample",
            "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z",
            "scripts": [{"id": "legacy"}],
        }))
        .unwrap();
        let mut settings = json!({"defaultProjectScripts": [{"id":"default"}]});
        assert_eq!(project_scripts(&settings, &project)[0]["id"], "legacy");
        settings["projectSettingsFolded"] = true.into();
        assert_eq!(project_scripts(&settings, &project)[0]["id"], "default");
        settings["projectSettingsOverrides"] = json!({"p":{"defaultProjectScripts":[]}});
        assert!(project_scripts(&settings, &project).is_empty());
    }
}
