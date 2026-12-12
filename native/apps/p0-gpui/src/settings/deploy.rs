//! Deploy settings (`/settings/deploy`): linked deploy providers and their accounts, project
//! mappings, deploys with their approval step, deployments, logs, rollbacks, domains,
//! environment variables, and the Docker apps this environment runs on its own Docker Engine.
//! The calls are the web's (`DeploySettings`, `DeployProviderSettings`, `DeployCliSignIn` and
//! `DockerAppsSettings`).
//!
//! Not here: a provider's built-in `pending` browser link (`deploy.link` without a CLI) is opened
//! with the system browser and the page is refreshed by hand afterwards; account profile tags are
//! shown but not edited (this client has no account-profile switcher).

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::{Arc, Mutex};

use gpui_kit::component::Disableable as _;
use gpui_kit::component::input::{InputState, Textarea, TextareaState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, AppContext as _, Context, Entity, FontWeight, Hsla, InteractiveElement as _,
    IntoElement as _, ParentElement as _, SharedString, StatefulInteractiveElement as _,
    Styled as _, Window, div, px,
};
use p0_client::{ClientError, EnvKey, RpcClient};
use p0_protocol::{
    DeployAccountInput, DeployAccountSummary, DeployCliInput, DeployCliLoginEvent, DeployCliStatus,
    DeployDecideApprovalInput, DeployDeploymentInput, DeployDomain, DeployEnvTarget,
    DeployEnvironment, DeployLinkInput, DeployLogsInput, DeployMapProjectInput,
    DeployMappingTarget, DeployOverview, DeployPendingApproval, DeployProjectInput,
    DeployProviderProject, DeployProviderSummary, DeployRecord, DeployRollbackInput,
    DeploySetEnvInput, DeploySourceKind, DeployStartInput, DeployStartResult, DeployTargetKind,
    DeployUpdateAccountInput, DeploymentStatus, DockerApp, DockerAppAction, DockerAppActionInput,
    DockerAppList, DockerDeployInput, DockerLogsInput, DockerLogsResult,
};
use p0_theme as tokens;

use crate::app::P0App;
use crate::bridge::StreamTask;
use crate::settings::ui;
use crate::theme::AppPalette;

const SEP: char = '\u{1f}';
const MAX_LOG_LINES: usize = 2_000;

/// A stream kept open for a log drawer; dropping it interrupts the subscription.
struct DeployLogs {
    key: String,
    lines: Arc<Mutex<Vec<String>>>,
    error: Arc<Mutex<Option<String>>>,
    _task: StreamTask,
}

#[derive(Default)]
struct CliLoginShared {
    event: Option<DeployCliLoginEvent>,
    error: Option<String>,
}

struct CliLogin {
    plugin_id: String,
    account_id: Option<String>,
    shared: Arc<Mutex<CliLoginShared>>,
    accepted: bool,
    _task: StreamTask,
}

struct Rename {
    account_id: String,
    input: Entity<InputState>,
}

struct DeployForm {
    project_id: String,
    environment: DeployEnvironment,
    source_kind: DeploySourceKind,
    branch: Option<Entity<InputState>>,
    directory: Option<Entity<InputState>>,
    allow_outside: bool,
    approval: Option<DeployPendingApproval>,
    error: Option<String>,
}

struct EnvForm {
    project_id: String,
    /// The target the values were typed for; the server resolves the project's current mapping.
    mapping: String,
    environment: DeployEnvTarget,
    vars: Option<Entity<TextareaState>>,
    remove: Option<Entity<InputState>>,
    secret: bool,
}

struct DockerForm {
    source: String,
    name: Option<Entity<InputState>>,
    image: Option<Entity<InputState>>,
    port: Option<Entity<InputState>>,
}

#[derive(Default)]
pub struct DeployUiState {
    requested: bool,
    overview: Option<Arc<DeployOverview>>,
    overview_error: Option<String>,
    refreshing: bool,

    provider_projects: HashMap<String, Vec<DeployProviderProject>>,
    provider_projects_asked: HashSet<String>,
    domains: HashMap<String, Vec<DeployDomain>>,
    domains_asked: HashSet<String>,
    status: HashMap<String, DeploymentStatus>,
    status_asked: HashSet<String>,
    logs: Option<DeployLogs>,

    docker: Option<DockerAppList>,
    docker_error: Option<String>,
    docker_requested: bool,
    docker_refreshing: bool,
    docker_logs: Option<(String, DockerLogsResult)>,
    docker_logs_error: Option<String>,

    busy: bool,
    action_error: Option<String>,
    notice: Option<String>,

    add_provider: String,
    link_token: Option<Entity<InputState>>,
    /// Which provider and account the token field was typed for; it starts empty for another.
    link_token_key: String,
    token_relink: Option<String>,
    cli_status: HashMap<String, DeployCliStatus>,
    cli_error: HashMap<String, String>,
    cli_asked: HashSet<String>,
    login: Option<CliLogin>,

    rename: Option<Rename>,

    deploy_form: Option<DeployForm>,
    env_form: Option<EnvForm>,
    docker_form: Option<DockerForm>,

    confirm_unlink: Option<String>,
    confirm_remove_app: Option<String>,
}

impl DeployUiState {
    /// The overview and the Docker list are read again the next time the page draws.
    pub fn mark_stale(&mut self) {
        self.requested = false;
        self.docker_requested = false;
    }
}

// ── Small shared helpers ──────────────────────────────────────────────────────────────────────

fn failure_text(err: &ClientError) -> String {
    match err {
        ClientError::Rpc { message, error } => error
            .as_ref()
            .and_then(|e| e["message"].as_str())
            .map_or_else(|| crate::app::readable_rpc_error(message), str::to_owned),
        other => other.to_string(),
    }
}

fn account_name(overview: &DeployOverview, id: &str) -> String {
    overview
        .accounts
        .iter()
        .find(|account| account.id == id)
        .map(|account| {
            account
                .label
                .clone()
                .or_else(|| account.status.account_label.clone())
                .unwrap_or_else(|| account.id.clone())
        })
        .unwrap_or_else(|| id.to_owned())
}

fn provider_of<'a>(
    overview: &'a DeployOverview,
    plugin_id: &str,
) -> Option<&'a DeployProviderSummary> {
    overview
        .providers
        .iter()
        .find(|provider| provider.plugin_id == plugin_id)
}

fn account_ready(account: &DeployAccountSummary, provider: Option<&DeployProviderSummary>) -> bool {
    provider.is_some_and(|provider| provider.running)
        && account.enabled != Some(false)
        && account.status.state == "linked"
}

fn account_status_text(
    account: &DeployAccountSummary,
    provider: Option<&DeployProviderSummary>,
) -> &'static str {
    if account.enabled == Some(false) {
        "Disabled"
    } else if !provider.is_some_and(|provider| provider.running) {
        "Not available yet"
    } else {
        match account.status.state.as_str() {
            "linked" => "Linked",
            "expired" => "Sign-in expired",
            "error" => "Error",
            _ => "Not linked",
        }
    }
}

fn deployment_badge_text(state: &str) -> &'static str {
    match state {
        "queued" => "Queued",
        "building" => "Building",
        "ready" => "Ready",
        "error" => "Failed",
        "canceled" => "Canceled",
        _ => "Unknown",
    }
}

fn docker_badge_text(app: &DockerApp) -> String {
    if app.state != "running" {
        return match app.state.as_str() {
            "exited" => "Stopped".to_owned(),
            "restarting" => "Restarting".to_owned(),
            "created" => "Created".to_owned(),
            "paused" => "Paused".to_owned(),
            other => {
                let mut text = other.to_owned();
                if let Some(first) = text.get_mut(0..1) {
                    first.make_ascii_uppercase();
                }
                text
            }
        };
    }
    match app.health.as_str() {
        "unhealthy" => "Unhealthy".to_owned(),
        "starting" => "Starting".to_owned(),
        _ => "Running".to_owned(),
    }
}

fn kind_wire(kind: DeployTargetKind) -> &'static str {
    match kind {
        DeployTargetKind::Pages => "pages",
        DeployTargetKind::Worker => "worker",
        DeployTargetKind::VercelProject => "vercel-project",
        DeployTargetKind::DockerApp => "docker-app",
        DeployTargetKind::Unknown => "unknown",
    }
}

fn kind_from_wire(value: &str) -> DeployTargetKind {
    match value {
        "pages" => DeployTargetKind::Pages,
        "worker" => DeployTargetKind::Worker,
        "vercel-project" => DeployTargetKind::VercelProject,
        "docker-app" => DeployTargetKind::DockerApp,
        _ => DeployTargetKind::Unknown,
    }
}

fn kind_label(kind: DeployTargetKind) -> &'static str {
    match kind {
        DeployTargetKind::Pages => "Pages",
        DeployTargetKind::Worker => "Worker",
        DeployTargetKind::VercelProject => "Project",
        DeployTargetKind::DockerApp => "App",
        DeployTargetKind::Unknown => "Target",
    }
}

fn target_key(account_id: &str, kind: DeployTargetKind, id: &str, name: &str) -> String {
    format!("{account_id}{SEP}{}{SEP}{id}{SEP}{name}", kind_wire(kind))
}

fn parse_target_key(value: &str) -> Option<(String, DeployTargetKind, String, String)> {
    let mut parts = value.split(SEP);
    let account_id = parts.next()?.to_owned();
    let kind = kind_from_wire(parts.next()?);
    let target_id = parts.next()?.to_owned();
    let target_name = parts.next()?.to_owned();
    Some((account_id, kind, target_id, target_name))
}

fn mapping_key(mapping: &DeployMappingTarget) -> String {
    target_key(
        &mapping.account_id,
        mapping.target_kind,
        &mapping.target_id,
        &mapping.target_name,
    )
}

fn deployment_key(account_id: &str, deployment_id: &str) -> String {
    format!("{account_id}{SEP}{deployment_id}")
}

/// What a new overview makes worth reading again.
#[derive(Debug, Default, PartialEq, Eq)]
struct StaleReads {
    /// Accounts whose provider projects may differ.
    accounts: Vec<String>,
    /// Projects whose domains may differ (a new target).
    projects: Vec<String>,
    /// Deployments whose status may differ (new, changed, or not finished).
    deployments: Vec<String>,
}

fn stale_reads(old: Option<&DeployOverview>, new: &DeployOverview) -> StaleReads {
    let mut stale = StaleReads::default();
    for account in &new.accounts {
        let same = old.is_some_and(|old| old.accounts.iter().any(|a| a == account));
        if !same {
            stale.accounts.push(account.id.clone());
        }
    }
    for (project, mapping) in &new.mappings {
        if old.and_then(|old| old.mappings.get(project)) != Some(mapping) {
            stale.projects.push(project.clone());
        }
    }
    for record in &new.deployments {
        let finished = matches!(record.state.as_str(), "ready" | "error" | "canceled");
        let same = old.is_some_and(|old| {
            old.deployments.iter().any(|r| {
                r.account_id == record.account_id
                    && r.deployment_id == record.deployment_id
                    && r.state == record.state
            })
        });
        if !finished || !same {
            stale
                .deployments
                .push(deployment_key(&record.account_id, &record.deployment_id));
        }
    }
    stale
}

fn docker_app_action_label(action: DockerAppAction) -> &'static str {
    match action {
        DockerAppAction::Redeploy => "Redeploy",
        DockerAppAction::Rollback => "Roll back",
        DockerAppAction::Start => "Start",
        DockerAppAction::Stop => "Stop",
        DockerAppAction::Remove => "Remove",
        DockerAppAction::Unknown => "Change",
    }
}

/// `parseEnvLines`: `KEY=value` lines, blank lines and `#` comments ignored.
fn parse_env_lines(text: &str) -> HashMap<String, String> {
    let mut vars = HashMap::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some((key, value)) = line.split_once('=') {
            let key = key.trim();
            if !key.is_empty() {
                vars.insert(key.to_owned(), value.to_owned());
            }
        }
    }
    vars
}

fn split_remove(text: &str) -> Vec<String> {
    text.split(|c: char| c == ',' || c.is_whitespace())
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .map(str::to_owned)
        .collect()
}

// ── Badges and colors ────────────────────────────────────────────────────────────────────────

#[derive(Clone, Copy)]
enum Tone {
    Muted,
    Info,
    Success,
    Warning,
    Error,
}

fn tone_color(palette: &AppPalette, tone: Tone) -> Hsla {
    match tone {
        Tone::Muted => palette.muted_foreground,
        Tone::Info => palette.info,
        Tone::Success => palette.success,
        Tone::Warning => palette.warning_accent,
        Tone::Error => palette.error,
    }
}

fn deployment_tone(state: &str) -> Tone {
    match state {
        "ready" => Tone::Success,
        "error" => Tone::Error,
        "building" => Tone::Info,
        _ => Tone::Muted,
    }
}

fn account_tone(account: &DeployAccountSummary, provider: Option<&DeployProviderSummary>) -> Tone {
    if account.enabled == Some(false) {
        Tone::Muted
    } else if !provider.is_some_and(|provider| provider.running) {
        Tone::Warning
    } else {
        match account.status.state.as_str() {
            "linked" => Tone::Success,
            "error" => Tone::Error,
            "expired" => Tone::Warning,
            _ => Tone::Muted,
        }
    }
}

fn docker_tone(app: &DockerApp) -> Tone {
    if app.state != "running" {
        return match app.state.as_str() {
            "exited" | "created" => Tone::Muted,
            _ => Tone::Error,
        };
    }
    match app.health.as_str() {
        "unhealthy" => Tone::Error,
        "starting" => Tone::Info,
        _ => Tone::Success,
    }
}

fn badge(palette: &AppPalette, text: impl Into<SharedString>, tone: Tone) -> AnyElement {
    let color = tone_color(palette, tone);
    ui::text_xs(div())
        .flex_none()
        .px(px(6.0))
        .py(px(1.0))
        .rounded_full()
        .border_1()
        .border_color(color.opacity(0.4))
        .text_color(color)
        .child(text.into())
        .into_any_element()
}

fn mono(palette: &AppPalette, text: impl Into<SharedString>) -> gpui_kit::Div {
    ui::text_xs(div())
        .font_family(crate::theme::mono_family())
        .text_color(palette.muted_foreground)
        .child(text.into())
}

impl P0App {
    // ── Reading and writing ──────────────────────────────────────────────────────────────────

    fn server_offers_deploy(&self) -> bool {
        let Some(config) = self.bridge.server_config() else {
            return false;
        };
        config
            .environment
            .capabilities
            .get("plugins")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
    }

    fn refresh_deploy(&mut self, cx: &mut Context<Self>) {
        if self.settings_ui.deploy.refreshing {
            return;
        }
        self.settings_ui.deploy.refreshing = true;
        let asked = self.bridge.call_in(&EnvKey::Local, |client| async move {
            client.deploy_overview().await
        });
        cx.spawn(async move |this, cx| {
            let result = asked.await;
            let _ = this.update(cx, |this, cx| {
                let state = &mut this.settings_ui.deploy;
                state.refreshing = false;
                match result {
                    Ok(overview) => {
                        // What was read about targets, domains and deployments is asked for
                        // again only where this overview says it may have changed.
                        let stale = stale_reads(state.overview.as_deref(), &overview);
                        for account in &stale.accounts {
                            state.provider_projects_asked.remove(account);
                        }
                        for project in &stale.projects {
                            state.domains_asked.remove(project);
                        }
                        for deployment in &stale.deployments {
                            state.status_asked.remove(deployment);
                        }
                        state.overview = Some(Arc::new(overview));
                        state.overview_error = None;
                    }
                    Err(err) => state.overview_error = Some(failure_text(&err)),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn ensure_deploy_overview(&mut self, cx: &mut Context<Self>) {
        if self.settings_ui.deploy.requested {
            return;
        }
        self.settings_ui.deploy.requested = true;
        self.refresh_deploy(cx);
    }

    /// `deploy.listProjects` for one linked account, once per page visit.
    fn ensure_provider_projects(&mut self, account_id: &str, cx: &mut Context<Self>) {
        if !self
            .settings_ui
            .deploy
            .provider_projects_asked
            .insert(account_id.to_owned())
        {
            return;
        }
        let account_key = account_id.to_owned();
        let input = DeployAccountInput {
            account_id: account_key.clone(),
        };
        let asked = self
            .bridge
            .call_in(&EnvKey::Local, move |client| async move {
                client.deploy_list_projects(&input).await
            });
        cx.spawn(async move |this, cx| {
            let result = asked.await;
            let _ = this.update(cx, |this, cx| {
                let projects = result.unwrap_or_default();
                this.settings_ui
                    .deploy
                    .provider_projects
                    .insert(account_key, projects);
                cx.notify();
            });
        })
        .detach();
    }

    fn ensure_domains(&mut self, project_id: &str, cx: &mut Context<Self>) {
        if !self
            .settings_ui
            .deploy
            .domains_asked
            .insert(project_id.to_owned())
        {
            return;
        }
        let project_key = project_id.to_owned();
        let input = DeployProjectInput {
            project_id: project_key.clone(),
        };
        let asked = self
            .bridge
            .call_in(&EnvKey::Local, move |client| async move {
                client.deploy_domains(&input).await
            });
        cx.spawn(async move |this, cx| {
            let result = asked.await;
            let _ = this.update(cx, |this, cx| {
                this.settings_ui
                    .deploy
                    .domains
                    .insert(project_key, result.unwrap_or_default());
                cx.notify();
            });
        })
        .detach();
    }

    fn ensure_deployment_status(&mut self, record: &DeployRecord, cx: &mut Context<Self>) {
        let key = deployment_key(&record.account_id, &record.deployment_id);
        if !self.settings_ui.deploy.status_asked.insert(key.clone()) {
            return;
        }
        let input = DeployDeploymentInput {
            account_id: record.account_id.clone(),
            deployment_id: record.deployment_id.clone(),
        };
        let asked = self
            .bridge
            .call_in(&EnvKey::Local, move |client| async move {
                client.deploy_status(&input).await
            });
        cx.spawn(async move |this, cx| {
            if let Ok(status) = asked.await {
                let _ = this.update(cx, |this, cx| {
                    this.settings_ui.deploy.status.insert(key, status);
                    cx.notify();
                });
            }
        })
        .detach();
    }

    fn ensure_cli_status(&mut self, plugin_id: &str, cx: &mut Context<Self>) {
        if !self
            .settings_ui
            .deploy
            .cli_asked
            .insert(plugin_id.to_owned())
        {
            return;
        }
        let input = DeployCliInput {
            plugin_id: plugin_id.to_owned(),
        };
        let plugin_key = plugin_id.to_owned();
        let asked = self
            .bridge
            .call_in(&EnvKey::Local, move |client| async move {
                client.deploy_cli_status(&input).await
            });
        cx.spawn(async move |this, cx| {
            let result = asked.await;
            let _ = this.update(cx, |this, cx| {
                let state = &mut this.settings_ui.deploy;
                match result {
                    Ok(status) => {
                        state.cli_status.insert(plugin_key.clone(), status);
                        state.cli_error.remove(&plugin_key);
                    }
                    Err(err) => {
                        state
                            .cli_error
                            .insert(plugin_key.clone(), failure_text(&err));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn refresh_docker_apps(&mut self, cx: &mut Context<Self>) {
        if self.settings_ui.deploy.docker_refreshing {
            return;
        }
        self.settings_ui.deploy.docker_refreshing = true;
        let asked = self.bridge.call_in(&EnvKey::Local, |client| async move {
            client.docker_list().await
        });
        cx.spawn(async move |this, cx| {
            let result = asked.await;
            let _ = this.update(cx, |this, cx| {
                let state = &mut this.settings_ui.deploy;
                state.docker_refreshing = false;
                match result {
                    Ok(list) => {
                        state.docker = Some(list);
                        state.docker_error = None;
                    }
                    Err(err) => state.docker_error = Some(failure_text(&err)),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn ensure_docker_apps(&mut self, cx: &mut Context<Self>) {
        if self.settings_ui.deploy.docker_requested {
            return;
        }
        self.settings_ui.deploy.docker_requested = true;
        self.refresh_docker_apps(cx);
    }

    /// Runs one deploy write, then reads the overview again. Failures stay on the page.
    fn deploy_write<R, F>(
        &mut self,
        make: impl FnOnce(RpcClient) -> F + 'static,
        done: impl FnOnce(&mut P0App, R, &mut Context<P0App>) + 'static,
        cx: &mut Context<Self>,
    ) where
        R: Send + 'static,
        F: Future<Output = Result<R, ClientError>> + Send + 'static,
    {
        if self.settings_ui.deploy.busy {
            return;
        }
        self.settings_ui.deploy.busy = true;
        self.settings_ui.deploy.action_error = None;
        self.settings_ui.deploy.notice = None;
        let asked = self.bridge.call_in(&EnvKey::Local, make);
        cx.spawn(async move |this, cx| {
            let result = asked.await;
            let _ = this.update(cx, |this, cx| {
                this.settings_ui.deploy.busy = false;
                match result {
                    Ok(value) => {
                        done(this, value, cx);
                        this.refresh_deploy(cx);
                    }
                    Err(err) => this.settings_ui.deploy.action_error = Some(failure_text(&err)),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    /// Runs one Docker write, then reads the app list again.
    fn docker_write<R, F>(
        &mut self,
        make: impl FnOnce(RpcClient) -> F + 'static,
        done: impl FnOnce(&mut P0App, R, &mut Context<P0App>) + 'static,
        cx: &mut Context<Self>,
    ) where
        R: Send + 'static,
        F: Future<Output = Result<R, ClientError>> + Send + 'static,
    {
        if self.settings_ui.deploy.busy {
            return;
        }
        self.settings_ui.deploy.busy = true;
        self.settings_ui.deploy.action_error = None;
        self.settings_ui.deploy.notice = None;
        let asked = self.bridge.call_in(&EnvKey::Local, make);
        cx.spawn(async move |this, cx| {
            let result = asked.await;
            let _ = this.update(cx, |this, cx| {
                this.settings_ui.deploy.busy = false;
                match result {
                    Ok(value) => {
                        done(this, value, cx);
                        this.settings_ui.deploy.docker_requested = true;
                        this.refresh_docker_apps(cx);
                    }
                    Err(err) => this.settings_ui.deploy.action_error = Some(failure_text(&err)),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    // ── Account and provider actions ─────────────────────────────────────────────────────────

    fn add_account_label(&self, account: &DeployAccountSummary) -> String {
        account
            .label
            .clone()
            .or_else(|| account.status.account_label.clone())
            .unwrap_or_else(|| account.id.clone())
    }

    fn toggle_account(&mut self, account_id: String, enabled: bool, cx: &mut Context<Self>) {
        self.deploy_write(
            move |client| async move {
                client
                    .deploy_update_account(&DeployUpdateAccountInput {
                        account_id,
                        label: None,
                        enabled: Some(enabled),
                        profile_ids: None,
                    })
                    .await
            },
            |_, _, _| {},
            cx,
        );
    }

    fn save_account_name(&mut self, account_id: String, name: String, cx: &mut Context<Self>) {
        let label = (!name.trim().is_empty()).then(|| name.trim().to_owned());
        self.deploy_write(
            move |client| async move {
                client
                    .deploy_update_account(&DeployUpdateAccountInput {
                        account_id,
                        label: Some(label),
                        enabled: None,
                        profile_ids: None,
                    })
                    .await
            },
            |this, _, _| this.settings_ui.deploy.rename = None,
            cx,
        );
    }

    fn unlink_account(&mut self, account_id: String, cx: &mut Context<Self>) {
        self.deploy_write(
            move |client| async move {
                client
                    .deploy_unlink(&DeployAccountInput { account_id })
                    .await
            },
            |this, _, _| {
                this.settings_ui.deploy.confirm_unlink = None;
                this.settings_ui.deploy.notice = Some(this.text("Signed out.").to_string());
            },
            cx,
        );
    }

    fn link_with_token(
        &mut self,
        plugin_id: String,
        token: Option<String>,
        account_id: Option<String>,
        cx: &mut Context<Self>,
    ) {
        self.deploy_write(
            move |client| async move {
                client
                    .deploy_link(&DeployLinkInput {
                        plugin_id,
                        account_id,
                        label: None,
                        team_id: None,
                        token,
                        auth: None,
                        profile_ids: None,
                    })
                    .await
            },
            |this, result, cx| this.linked_account(result, cx),
            cx,
        );
    }

    fn link_cli_account(
        &mut self,
        plugin_id: String,
        account_id: Option<String>,
        cx: &mut Context<Self>,
    ) {
        self.deploy_write(
            move |client| async move {
                client
                    .deploy_link(&DeployLinkInput {
                        plugin_id,
                        account_id,
                        label: None,
                        team_id: None,
                        token: None,
                        auth: Some("cli".to_owned()),
                        profile_ids: None,
                    })
                    .await
            },
            |this, result, cx| this.linked_account(result, cx),
            cx,
        );
    }

    fn linked_account(&mut self, result: p0_protocol::DeployLinkRpcResult, cx: &mut Context<Self>) {
        match &result.result {
            p0_protocol::DeployLinkResult::Linked { account_label, .. } => {
                self.settings_ui.deploy.notice = Some(
                    self.i18n
                        .tr_format("Linked {account}.", &[("account", account_label)])
                        .to_string(),
                );
                self.settings_ui.deploy.add_provider.clear();
                self.settings_ui.deploy.link_token = None;
                self.settings_ui.deploy.token_relink = None;
            }
            p0_protocol::DeployLinkResult::Pending { authorize_url } => {
                // The provider's own browser sign-in; the native page cannot embed it.
                self.settings_ui.deploy.link_token = None;
                crate::external::open(authorize_url, cx);
            }
            p0_protocol::DeployLinkResult::Unknown => {}
        }
    }

    fn start_cli_login(
        &mut self,
        plugin_id: String,
        account_id: Option<String>,
        cx: &mut Context<Self>,
    ) {
        let shared = Arc::new(Mutex::new(CliLoginShared::default()));
        let (event_sink, error_sink) = (shared.clone(), shared.clone());
        let input = p0_protocol::DeployCliLoginInput {
            plugin_id: plugin_id.clone(),
            account_id: account_id.clone(),
        };
        let task = self.bridge.subscribe_deploy_cli_login(
            input,
            move |event| {
                event_sink.lock().unwrap().event = Some(event);
            },
            move |error| {
                error_sink.lock().unwrap().error = Some(error);
            },
        );
        self.settings_ui.deploy.login = Some(CliLogin {
            plugin_id,
            account_id,
            shared,
            accepted: false,
            _task: task,
        });
        cx.notify();
    }

    fn cancel_cli_login(&mut self, cx: &mut Context<Self>) {
        self.settings_ui.deploy.login = None;
        cx.notify();
    }

    fn open_deploy_logs(
        &mut self,
        account_id: String,
        deployment_id: String,
        cx: &mut Context<Self>,
    ) {
        let key = deployment_key(&account_id, &deployment_id);
        if self
            .settings_ui
            .deploy
            .logs
            .as_ref()
            .is_some_and(|logs| logs.key == key)
        {
            self.settings_ui.deploy.logs = None;
            cx.notify();
            return;
        }
        let lines = Arc::new(Mutex::new(Vec::new()));
        let error = Arc::new(Mutex::new(None));
        let (line_sink, error_sink) = (lines.clone(), error.clone());
        let task = self.bridge.subscribe_deploy_logs(
            DeployLogsInput {
                account_id,
                deployment_id,
                follow: Some(true),
            },
            move |line| {
                let mut lines = line_sink.lock().unwrap();
                lines.push(line);
                if lines.len() > MAX_LOG_LINES {
                    let extra = lines.len() - MAX_LOG_LINES;
                    lines.drain(0..extra);
                }
            },
            move |message| {
                *error_sink.lock().unwrap() = Some(message);
            },
        );
        self.settings_ui.deploy.logs = Some(DeployLogs {
            key,
            lines,
            error,
            _task: task,
        });
        cx.notify();
    }

    fn load_docker_logs(&mut self, name: String, cx: &mut Context<Self>) {
        if self
            .settings_ui
            .deploy
            .docker_logs
            .as_ref()
            .is_some_and(|(open, _)| *open == name)
        {
            self.settings_ui.deploy.docker_logs = None;
            self.settings_ui.deploy.docker_logs_error = None;
            cx.notify();
            return;
        }
        let input = DockerLogsInput {
            name: name.clone(),
            lines: None,
        };
        let asked = self
            .bridge
            .call_in(&EnvKey::Local, move |client| async move {
                client.docker_logs(&input).await
            });
        cx.spawn(async move |this, cx| {
            let result = asked.await;
            let _ = this.update(cx, |this, cx| {
                match result {
                    Ok(result) => {
                        this.settings_ui.deploy.docker_logs = Some((name, result));
                        this.settings_ui.deploy.docker_logs_error = None;
                    }
                    Err(err) => {
                        this.settings_ui.deploy.docker_logs = None;
                        this.settings_ui.deploy.docker_logs_error = Some(failure_text(&err));
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    // ── Deploy actions ───────────────────────────────────────────────────────────────────────

    fn map_project(
        &mut self,
        project_id: String,
        mapping: Option<DeployMappingTarget>,
        cx: &mut Context<Self>,
    ) {
        let mapped = project_id.clone();
        self.deploy_write(
            move |client| async move {
                client
                    .deploy_map_project(&DeployMapProjectInput {
                        project_id,
                        mapping,
                    })
                    .await
            },
            move |this, _, _| {
                // Typed values and a reviewed deploy belong to the target they were opened for.
                let state = &mut this.settings_ui.deploy;
                state.domains.remove(&mapped);
                if state
                    .env_form
                    .as_ref()
                    .is_some_and(|f| f.project_id == mapped)
                {
                    state.env_form = None;
                }
                if state
                    .deploy_form
                    .as_ref()
                    .is_some_and(|f| f.project_id == mapped)
                {
                    state.deploy_form = None;
                }
            },
            cx,
        );
    }

    fn open_deploy_form(
        &mut self,
        project_id: String,
        mapping: &DeployMappingTarget,
        cx: &mut Context<Self>,
    ) {
        self.settings_ui.deploy.env_form = None;
        self.settings_ui.deploy.deploy_form = Some(DeployForm {
            project_id,
            environment: mapping.default_environment,
            source_kind: DeploySourceKind::Git,
            branch: None,
            directory: None,
            allow_outside: false,
            approval: None,
            error: None,
        });
        cx.notify();
    }

    fn submit_deploy(&mut self, cx: &mut Context<Self>) {
        let Some(form) = &self.settings_ui.deploy.deploy_form else {
            return;
        };
        let Some(mapping) = self.mapping_for(&form.project_id) else {
            return;
        };
        let (project_id, environment, source_kind) =
            (form.project_id.clone(), form.environment, form.source_kind);
        let branch = form
            .branch
            .as_ref()
            .map(|input| input.read(cx).value().trim().to_owned())
            .filter(|value| !value.is_empty());
        let directory = form
            .directory
            .as_ref()
            .map(|input| input.read(cx).value().trim().to_owned())
            .filter(|value| !value.is_empty());
        let allow_outside = form.allow_outside;
        let account_id = mapping.account_id.clone();
        self.deploy_write(
            move |client| async move {
                client
                    .deploy_start(&DeployStartInput {
                        project_id,
                        account_id,
                        environment: Some(environment),
                        source_kind,
                        branch,
                        directory,
                        allow_outside_project: allow_outside.then_some(true),
                        env_vars: None,
                        thread_id: None,
                    })
                    .await
            },
            |this, result, _| match result {
                DeployStartResult::Started { deployment } => {
                    this.settings_ui.deploy.deploy_form = None;
                    this.settings_ui.deploy.notice = Some(
                        this.i18n
                            .tr_format(
                                "Deployed {deployment}.",
                                &[(
                                    "deployment",
                                    deployment
                                        .url
                                        .as_deref()
                                        .unwrap_or(&deployment.deployment_id),
                                )],
                            )
                            .to_string(),
                    );
                }
                DeployStartResult::ApprovalRequired { approval } => {
                    if let Some(form) = &mut this.settings_ui.deploy.deploy_form {
                        form.approval = Some(approval);
                    }
                }
                DeployStartResult::Unknown => {}
            },
            cx,
        );
    }

    fn decide_approval(&mut self, approval_id: String, approve: bool, cx: &mut Context<Self>) {
        self.deploy_write(
            move |client| async move {
                client
                    .deploy_decide_approval(&DeployDecideApprovalInput {
                        approval_id,
                        approve,
                    })
                    .await
            },
            move |this, _, _| {
                this.settings_ui.deploy.deploy_form = None;
                this.settings_ui.deploy.notice = Some(if approve {
                    this.text("Deploy approved.").to_string()
                } else {
                    this.text("Deploy declined.").to_string()
                });
            },
            cx,
        );
    }

    fn rollback_deployment(
        &mut self,
        project_id: String,
        deployment_id: String,
        cx: &mut Context<Self>,
    ) {
        self.deploy_write(
            move |client| async move {
                client
                    .deploy_rollback(&DeployRollbackInput {
                        project_id,
                        deployment_id: Some(deployment_id),
                    })
                    .await
            },
            |this, result, _| {
                this.settings_ui.deploy.notice = Some(
                    this.i18n
                        .tr_format(
                            "Rolled back to {deployment}.",
                            &[("deployment", &result.deployment_id)],
                        )
                        .to_string(),
                );
            },
            cx,
        );
    }

    fn open_env_form(
        &mut self,
        project_id: String,
        mapping: &DeployMappingTarget,
        cx: &mut Context<Self>,
    ) {
        self.settings_ui.deploy.deploy_form = None;
        self.settings_ui.deploy.env_form = Some(EnvForm {
            project_id,
            mapping: mapping_key(mapping),
            environment: match mapping.default_environment {
                DeployEnvironment::Production => DeployEnvTarget::Production,
                _ => DeployEnvTarget::Preview,
            },
            vars: None,
            remove: None,
            secret: true,
        });
        cx.notify();
    }

    fn save_env(&mut self, cx: &mut Context<Self>) {
        let Some(form) = self.settings_ui.deploy.env_form.as_ref() else {
            return;
        };
        let project_id = form.project_id.clone();
        let reviewed = form.mapping.clone();
        if self.mapping_for(&project_id).map(|m| mapping_key(&m)) != Some(reviewed) {
            self.settings_ui.deploy.env_form = None;
            self.settings_ui.deploy.action_error = Some(
                self.text("The project now deploys somewhere else. Nothing was saved; open Env vars again.")
                    .to_string(),
            );
            cx.notify();
            return;
        }
        let environment = form.environment;
        let secret = form.secret;
        let vars = form
            .vars
            .as_ref()
            .map(|input| parse_env_lines(&input.read(cx).value()))
            .unwrap_or_default();
        let remove = form
            .remove
            .as_ref()
            .map(|input| split_remove(&input.read(cx).value()))
            .unwrap_or_default();
        self.deploy_write(
            move |client| async move {
                client
                    .deploy_set_env(&DeploySetEnvInput {
                        project_id,
                        environment,
                        vars,
                        secret: Some(secret),
                        remove,
                    })
                    .await
            },
            |this, _, _| {
                this.settings_ui.deploy.env_form = None;
                this.settings_ui.deploy.notice =
                    Some(this.text("Saved environment variables.").to_string());
            },
            cx,
        );
    }

    fn mapping_for(&self, project_id: &str) -> Option<DeployMappingTarget> {
        self.settings_ui
            .deploy
            .overview
            .as_ref()
            .and_then(|overview| overview.mappings.get(project_id))
            .map(|mapping| mapping.target.clone())
    }

    // ── Docker actions ──────────────────────────────────────────────────────────────────────

    fn submit_docker_deploy(&mut self, cx: &mut Context<Self>) {
        let Some(form) = self.settings_ui.deploy.docker_form.as_ref() else {
            return;
        };
        let name = form
            .name
            .as_ref()
            .map(|input| input.read(cx).value().trim().to_owned())
            .unwrap_or_default();
        let image = form
            .image
            .as_ref()
            .map(|input| input.read(cx).value().trim().to_owned())
            .unwrap_or_default();
        let port = form
            .port
            .as_ref()
            .and_then(|input| input.read(cx).value().trim().parse::<u16>().ok());
        let source = if form.source.is_empty() {
            p0_protocol::DockerAppSource::Image { image }
        } else {
            p0_protocol::DockerAppSource::Project {
                project_id: form.source.clone(),
                directory: None,
                dockerfile: None,
            }
        };
        self.docker_write(
            move |client| async move {
                client
                    .docker_deploy(&DockerDeployInput {
                        name,
                        source,
                        port,
                        host_port: None,
                        env: None,
                    })
                    .await
            },
            |this, app, _| {
                this.settings_ui.deploy.docker_form = None;
                this.settings_ui.deploy.notice = Some(
                    this.i18n
                        .tr_format("Deployed {app}.", &[("app", &app.name)])
                        .to_string(),
                );
            },
            cx,
        );
    }

    fn docker_action(&mut self, name: String, action: DockerAppAction, cx: &mut Context<Self>) {
        self.docker_write(
            move |client| async move {
                client
                    .docker_action(&DockerAppActionInput { name, action })
                    .await
            },
            |this, _, _| {
                this.settings_ui.deploy.confirm_remove_app = None;
            },
            cx,
        );
    }
}

// ── Rendering ───────────────────────────────────────────────────────────────────────────────

impl P0App {
    pub(crate) fn render_deploy(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if !self.server_offers_deploy() {
            return ui::page()
                .child(self.section(palette, "Deploy").row(self.row(
                    palette,
                    "Deploy",
                    "Connect an environment running this version to deploy from it.",
                )))
                .into_any_element();
        }

        self.ensure_deploy_overview(cx);
        self.accept_finished_cli_login(cx);

        if self.settings_ui.deploy.overview.is_none() {
            let error = self.settings_ui.deploy.overview_error.clone();
            let loading = self.settings_ui.deploy.refreshing;
            let text = error.unwrap_or_else(|| {
                if loading {
                    self.text("Loading…").to_string()
                } else {
                    self.text("Could not read deploy settings.").to_string()
                }
            });
            return ui::page()
                .child(
                    self.section(palette, "Deploy").row(
                        self.row(palette, "Deploy", "")
                            .detail(ui::note(palette, text)),
                    ),
                )
                .into_any_element();
        }

        let Some(overview) = self.settings_ui.deploy.overview.clone() else {
            return ui::page().into_any_element();
        };
        for provider in overview
            .providers
            .iter()
            .filter(|provider| provider.cli_auth == Some(true))
        {
            self.ensure_cli_status(&provider.plugin_id, cx);
        }
        for account in &overview.accounts {
            let provider = provider_of(&overview, &account.plugin_id);
            if account_ready(account, provider) {
                self.ensure_provider_projects(&account.id, cx);
            }
        }
        let has_docker = overview
            .accounts
            .iter()
            .any(|account| account.plugin_id == "docker" && account.enabled != Some(false));
        if has_docker {
            self.ensure_docker_apps(cx);
        }

        let mut page = ui::page();
        let action_error = self.settings_ui.deploy.action_error.clone();
        if let Some(error) = action_error {
            page = page.child(ui::callout(palette.error, palette.error_surface).child(error));
        }
        let notice = self.settings_ui.deploy.notice.clone();
        if let Some(notice) = notice {
            page = page
                .child(ui::callout(palette.success, palette.success.opacity(0.08)).child(notice));
        }

        page = page.child(self.render_deploy_accounts(palette, &overview, window, cx));
        page = page.child(self.render_add_provider(palette, &overview, window, cx));
        if has_docker {
            page = page.child(self.render_docker_apps(palette, window, cx));
        }
        page = page.child(self.render_deploy_projects(palette, &overview, window, cx));
        page.into_any_element()
    }

    fn accept_finished_cli_login(&mut self, cx: &mut Context<Self>) {
        let Some(login) = &mut self.settings_ui.deploy.login else {
            return;
        };
        if login.accepted {
            return;
        }
        let linked = matches!(
            &login.shared.lock().unwrap().event,
            Some(DeployCliLoginEvent::Linked { .. })
        );
        if linked {
            login.accepted = true;
            let plugin = login.plugin_id.clone();
            self.settings_ui.deploy.cli_asked.remove(&plugin);
            self.refresh_deploy(cx);
        }
    }

    fn render_deploy_accounts(
        &mut self,
        palette: &AppPalette,
        overview: &DeployOverview,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let refresh = ui::refresh_button(
            palette,
            "deploy-refresh",
            self.text("Refresh"),
            self.settings_ui.deploy.refreshing,
        )
        .on_click(cx.listener(|this, _, _, cx| {
            let state = &mut this.settings_ui.deploy;
            state.provider_projects_asked.clear();
            state.domains_asked.clear();
            state.status_asked.clear();
            this.refresh_deploy(cx);
        }));

        let add = ui::ghost_button(
            palette,
            "deploy-add-account",
            "plus",
            self.text("Add deploy provider"),
        )
        .on_click(cx.listener(|this, _, _, _| {
            let state = &mut this.settings_ui.deploy;
            if state.add_provider.is_empty() {
                state.add_provider = state
                    .overview
                    .as_ref()
                    .and_then(|overview| {
                        overview
                            .providers
                            .iter()
                            .find(|provider| provider.running)
                            .map(|provider| provider.plugin_id.clone())
                    })
                    .unwrap_or_default();
            } else {
                state.add_provider.clear();
            }
        }));

        let mut rows = Vec::new();
        if self
            .settings_ui
            .deploy
            .overview
            .as_ref()
            .is_some_and(|o| o.active_profile_id.is_some())
        {
            let profile = self
                .settings_ui
                .deploy
                .overview
                .as_ref()
                .and_then(|o| o.active_profile_id.clone())
                .unwrap_or_default();
            rows.push(
                ui::text_xs(div())
                    .px(px(16.0))
                    .py(px(8.0))
                    .text_color(palette.muted_foreground)
                    .child(
                        self.i18n
                            .tr_format(
                                "Showing accounts in profile {profile} and untagged accounts.",
                                &[("profile", &profile)],
                            )
                            .to_string(),
                    )
                    .into_any_element(),
            );
        }
        for account in &overview.accounts {
            rows.push(self.render_deploy_account_row(palette, overview, account, window, cx));
        }
        if rows.is_empty() {
            rows.push(
                self.row(palette, "Not set up", "No accounts linked yet.")
                    .into_any_element(),
            );
        }

        self.section(palette, "Deploy providers")
            .action(
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .child(add)
                    .child(refresh),
            )
            .rows(rows)
            .into_any_element()
    }

    fn render_deploy_account_row(
        &mut self,
        palette: &AppPalette,
        overview: &DeployOverview,
        account: &DeployAccountSummary,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let provider = provider_of(overview, &account.plugin_id);
        let provider_label = provider
            .map(|provider| provider.label.clone())
            .unwrap_or_else(|| account.plugin_id.clone());
        let name = self.add_account_label(account);
        let status = self.text(account_status_text(account, provider));
        let enabled = account.enabled != Some(false);
        let running = provider.is_some_and(|provider| provider.running);
        let linked = account.status.state == "linked";
        let cli_account = account.auth.as_deref() == Some("cli");
        let token_open = self.settings_ui.deploy.token_relink.as_deref() == Some(&account.id);

        let toggle = self.switch_of(
            palette,
            SharedString::from(format!("deploy-enabled-{}", account.id)),
            account_status_text(account, provider),
            enabled,
            {
                let account_id = account.id.clone();
                move |this, on, _, cx| this.toggle_account(account_id.clone(), on, cx)
            },
            cx,
        );

        let mut actions = div().flex().items_center().gap(px(4.0)).child(toggle);
        let rename_open = self
            .settings_ui
            .deploy
            .rename
            .as_ref()
            .is_some_and(|rename| rename.account_id == account.id);
        actions = actions.child(
            ui::ghost_label_button(
                palette,
                SharedString::from(format!("deploy-rename-{}", account.id)),
                self.text(if rename_open {
                    "Cancel rename"
                } else {
                    "Rename"
                }),
            )
            .on_click(cx.listener({
                let account = account.clone();
                move |this, _, window, cx| {
                    let already = this
                        .settings_ui
                        .deploy
                        .rename
                        .as_ref()
                        .is_some_and(|rename| rename.account_id == account.id);
                    if already {
                        this.settings_ui.deploy.rename = None;
                    } else {
                        let initial = this.add_account_label(&account);
                        let input = cx.new(|cx| {
                            let mut state = InputState::new(window, cx)
                                .placeholder(SharedString::from(this.add_account_label(&account)));
                            state.set_value(initial, window, cx);
                            state
                        });
                        this.settings_ui.deploy.rename = Some(Rename {
                            account_id: account.id.clone(),
                            input,
                        });
                    }
                    cx.notify();
                }
            })),
        );
        if running && !linked && !cli_account {
            actions = actions.child(
                ui::ghost_label_button(
                    palette,
                    SharedString::from(format!("deploy-advanced-{}", account.id)),
                    self.text(if token_open { "Cancel" } else { "Advanced" }),
                )
                .on_click(cx.listener({
                    let account_id = account.id.clone();
                    move |this, _, _, cx| {
                        let open = this.settings_ui.deploy.token_relink.as_deref()
                            == Some(account_id.as_str());
                        this.settings_ui.deploy.token_relink =
                            if open { None } else { Some(account_id.clone()) };
                        this.settings_ui.deploy.link_token = None;
                        cx.notify();
                    }
                })),
            );
        }
        actions = actions.child(
            ui::ghost_label_button(
                palette,
                SharedString::from(format!("deploy-unlink-{}", account.id)),
                self.text("Sign out"),
            )
            .disabled(self.settings_ui.deploy.busy)
            .on_click(cx.listener({
                let account_id = account.id.clone();
                move |this, _, _, cx| {
                    this.settings_ui.deploy.confirm_unlink = Some(account_id.clone());
                    cx.notify();
                }
            })),
        );

        let mut row = self
            .row(palette, &name, "")
            .title_extra(badge(palette, status, account_tone(account, provider)))
            .detail(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .child(mono(palette, provider_label))
                    .children(account.team_id.as_ref().map(|team| {
                        ui::text_xs(div())
                            .text_color(palette.muted_foreground)
                            .child(self.i18n.tr_format("Team: {team}", &[("team", team)]))
                    }))
                    .children(account.status.message.as_ref().map(|message| {
                        ui::text_xs(div())
                            .text_color(palette.muted_foreground)
                            .child(message.clone())
                    }))
                    .children(account.status.warnings.iter().map(|warning| {
                        ui::text_xs(div())
                            .text_color(palette.warning_accent)
                            .child(warning.message.clone())
                    })),
            )
            .control(actions);

        if rename_open {
            let input = self
                .settings_ui
                .deploy
                .rename
                .as_ref()
                .map(|rename| rename.input.clone())
                .unwrap();
            let save_input = input.clone();
            row = row.below(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(ui::input(&input, 240.0))
                    .child(
                        ui::button(
                            palette,
                            SharedString::from(format!("deploy-save-name-{}", account.id)),
                            self.text("Save"),
                        )
                        .on_click(cx.listener({
                            let account_id = account.id.clone();
                            move |this, _, _, cx| {
                                let name = save_input.read(cx).value().trim().to_owned();
                                this.save_account_name(account_id.clone(), name, cx);
                            }
                        })),
                    ),
            );
        }

        if self
            .settings_ui
            .deploy
            .confirm_unlink
            .as_ref()
            .is_some_and(|id| *id == account.id)
        {
            row = row.below(
                ui::callout(palette.error, palette.error_surface)
                    .child(
                        self.i18n
                            .tr_format(
                                "Sign out of {account}? This removes its deploy target mappings and deployment history from this environment.",
                                &[("account", &name)],
                            )
                            .to_string(),
                    )
                    .child(
                        div()
                            .flex()
                            .gap(px(8.0))
                            .child(
                                ui::button(
                                    palette,
                                    SharedString::from(format!(
                                        "deploy-unlink-cancel-{}",
                                        account.id
                                    )),
                                    self.text("Cancel"),
                                )
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.settings_ui.deploy.confirm_unlink = None;
                                    cx.notify();
                                })),
                            )
                            .child(
                                ui::button(
                                    palette,
                                    SharedString::from(format!(
                                        "deploy-unlink-confirm-{}",
                                        account.id
                                    )),
                                    self.text("Sign out"),
                                )
                                .on_click(cx.listener({
                                    let account_id = account.id.clone();
                                    move |this, _, _, cx| {
                                        this.unlink_account(account_id.clone(), cx);
                                    }
                                })),
                            ),
                    ),
            );
        }

        if running
            && !linked
            && let Some(provider) = provider
        {
            if cli_account {
                row = row.below(self.render_cli_sign_in(
                    palette,
                    provider,
                    Some(account.id.clone()),
                    cx,
                ));
            } else if token_open {
                row = row.below(self.render_token_link(
                    palette,
                    provider,
                    Some(account.id.clone()),
                    window,
                    cx,
                ));
            }
        }

        row.into_any_element()
    }

    fn render_add_provider(
        &mut self,
        palette: &AppPalette,
        overview: &DeployOverview,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let choices: Vec<(String, &str)> = overview
            .providers
            .iter()
            .filter(|provider| provider.running)
            .map(|provider| (provider.plugin_id.clone(), provider.label.as_str()))
            .collect();
        let selected = self.settings_ui.deploy.add_provider.clone();
        if choices.is_empty() || selected.is_empty() {
            return div().into_any_element();
        }
        if !choices.iter().any(|(plugin_id, _)| *plugin_id == selected) {
            self.settings_ui.deploy.add_provider = choices[0].0.clone();
        }
        let selected = self.settings_ui.deploy.add_provider.clone();
        let selector = self.select_of(
            palette,
            "deploy-add-provider",
            220.0,
            &choices,
            selected.clone(),
            |this, value, _, cx| {
                this.settings_ui.deploy.add_provider = value;
                this.settings_ui.deploy.link_token = None;
                this.settings_ui.deploy.notice = None;
                cx.notify();
            },
            cx,
        );

        let provider = overview
            .providers
            .iter()
            .find(|provider| provider.plugin_id == selected);

        let mut rows = vec![
            self.row(palette, "Provider", "Add an account on this environment.")
                .control(selector)
                .into_any_element(),
        ];

        if let Some(provider) = provider {
            if provider.cli_auth == Some(true) {
                rows.push(self.render_cli_sign_in(palette, provider, None, cx));
            }
            rows.push(self.render_token_link(palette, provider, None, window, cx));
        }

        self.section(palette, "Add deploy provider")
            .action(
                ui::ghost_label_button(palette, "deploy-add-cancel", self.text("Cancel")).on_click(
                    cx.listener(|this, _, _, cx| {
                        this.settings_ui.deploy.add_provider.clear();
                        this.settings_ui.deploy.link_token = None;
                        this.settings_ui.deploy.login = None;
                        cx.notify();
                    }),
                ),
            )
            .rows(rows)
            .into_any_element()
    }

    fn render_cli_sign_in(
        &mut self,
        palette: &AppPalette,
        provider: &DeployProviderSummary,
        account_id: Option<String>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let plugin_id = provider.plugin_id.clone();
        let suffix = account_id.as_deref().unwrap_or("add").to_owned();
        let status = self.settings_ui.deploy.cli_status.get(&plugin_id).cloned();
        let error = self.settings_ui.deploy.cli_error.get(&plugin_id).cloned();
        let login = self
            .settings_ui
            .deploy
            .login
            .as_ref()
            .filter(|login| login.plugin_id == plugin_id && login.account_id == account_id)
            .map(|login| {
                let shared = login.shared.lock().unwrap();
                (
                    shared.event.clone(),
                    shared.error.clone(),
                    login.account_id.clone(),
                )
            });

        let description = if let Some((event, error, _)) = &login {
            if let Some(error) = error {
                self.i18n
                    .tr_format("Could not sign in: {error}", &[("error", error)])
            } else {
                match event {
                    Some(DeployCliLoginEvent::Waiting { authorization_url }) => {
                        if authorization_url.is_some() {
                            self.text("Finish signing in in your browser.").to_string()
                        } else {
                            self.text("Starting sign-in…").to_string()
                        }
                    }
                    Some(DeployCliLoginEvent::Linked { account_label, .. }) => {
                        let account = account_label
                            .clone()
                            .unwrap_or_else(|| self.text("the account").to_string());
                        self.i18n
                            .tr_format("Signed in as {account}.", &[("account", &account)])
                    }
                    _ => self.text("Starting sign-in…").to_string(),
                }
            }
        } else if let Some(error) = &error {
            self.i18n
                .tr_format("Could not check the CLI: {error}", &[("error", error)])
        } else {
            match &status {
                Some(DeployCliStatus::Missing) => self.i18n.tr_format(
                    "Install {plugin} on the deploy host, then check again.",
                    &[("plugin", &plugin_id)],
                ),
                Some(DeployCliStatus::SignedIn { label, .. }) => self
                    .i18n
                    .tr_format("Signed in as {account}.", &[("account", label)]),
                Some(DeployCliStatus::SignedOut) => {
                    self.text("Sign in on the deploy host.").to_string()
                }
                Some(DeployCliStatus::Error) | None => self.text("Checking the CLI…").to_string(),
                Some(DeployCliStatus::Unknown) => self.text("Checking the CLI…").to_string(),
            }
        };

        let mut controls = div().flex().flex_wrap().items_center().gap(px(6.0));
        if let Some((event, _, _)) = &login {
            if let Some(DeployCliLoginEvent::Waiting {
                authorization_url: Some(url),
            }) = event
            {
                let url = url.clone();
                controls = controls.child(
                    ui::button(
                        palette,
                        SharedString::from(format!("deploy-cli-open-browser-{suffix}")),
                        self.text("Open browser"),
                    )
                    .on_click(move |_, _, cx| crate::external::open(&url, cx)),
                );
            }
            controls = controls.child(
                ui::ghost_label_button(
                    palette,
                    SharedString::from(format!("deploy-cli-cancel-{suffix}")),
                    self.text("Cancel"),
                )
                .on_click(cx.listener(|this, _, _, cx| this.cancel_cli_login(cx))),
            );
        } else {
            controls = controls.child(
                ui::ghost_label_button(
                    palette,
                    SharedString::from(format!("deploy-cli-recheck-{suffix}")),
                    self.text("Check again"),
                )
                .on_click(cx.listener({
                    let plugin_id = plugin_id.clone();
                    move |this, _, _, cx| {
                        this.settings_ui.deploy.cli_asked.remove(&plugin_id);
                        this.ensure_cli_status(&plugin_id, cx);
                    }
                })),
            );
            if matches!(status, Some(DeployCliStatus::SignedIn { .. })) {
                controls = controls.child(
                    ui::button(
                        palette,
                        SharedString::from(format!("deploy-cli-use-{suffix}")),
                        self.text("Use this account"),
                    )
                    .disabled(self.settings_ui.deploy.busy)
                    .on_click(cx.listener({
                        let plugin_id = plugin_id.clone();
                        let account_id = account_id.clone();
                        move |this, _, _, cx| {
                            this.link_cli_account(plugin_id.clone(), account_id.clone(), cx);
                        }
                    })),
                );
            }
            controls = controls.child(
                ui::button(
                    palette,
                    SharedString::from(format!("deploy-cli-sign-in-{suffix}")),
                    self.text(
                        if matches!(status, Some(DeployCliStatus::SignedIn { .. })) {
                            "Change account"
                        } else {
                            "Sign in"
                        },
                    ),
                )
                .disabled(self.settings_ui.deploy.busy)
                .on_click(cx.listener({
                    let plugin_id = plugin_id.clone();
                    let account_id = account_id.clone();
                    move |this, _, _, cx| {
                        this.start_cli_login(plugin_id.clone(), account_id.clone(), cx)
                    }
                })),
            );
        }

        self.row(palette, "Sign in", "")
            .detail(ui::note(palette, description))
            .control(controls)
            .into_any_element()
    }

    fn render_token_link(
        &mut self,
        palette: &AppPalette,
        provider: &DeployProviderSummary,
        account_id: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let hint: SharedString = self.text("Access token");
        let needs_token = provider.cli_auth == Some(true);
        let save_label = if needs_token {
            self.text("Link with access token")
        } else {
            self.text("Sign in")
        };
        let suffix = account_id.as_deref().unwrap_or("add").to_owned();
        let key = format!("{}/{suffix}", provider.plugin_id);
        if self.settings_ui.deploy.link_token_key != key {
            self.settings_ui.deploy.link_token = None;
            self.settings_ui.deploy.link_token_key = key;
        }
        let input = self
            .settings_ui
            .deploy
            .link_token
            .get_or_insert_with(|| {
                cx.new(|cx| InputState::new(window, cx).placeholder(hint).masked(true))
            })
            .clone();
        let plugin_id = provider.plugin_id.clone();
        let token = input.clone();
        let description = if needs_token {
            "Sign in with an access token."
        } else {
            "Sign in on the deploy host, or type an access token to link with it."
        };
        self.row(palette, "Access token", description)
            .control(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(ui::input_fill(&input))
                    .child(
                        ui::button(
                            palette,
                            SharedString::from(format!("deploy-link-token-{suffix}")),
                            save_label,
                        )
                        .disabled(self.settings_ui.deploy.busy)
                        .on_click(cx.listener(move |this, _, _, cx| {
                            let typed = token.read(cx).value().trim().to_owned();
                            let token = (!typed.is_empty()).then_some(typed);
                            if needs_token && token.is_none() {
                                return;
                            }
                            this.link_with_token(plugin_id.clone(), token, account_id.clone(), cx);
                        })),
                    ),
            )
            .into_any_element()
    }

    fn render_docker_apps(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let refreshing = self.settings_ui.deploy.docker_refreshing;
        let refresh = ui::refresh_button(
            palette,
            "deploy-docker-refresh",
            self.text("Refresh"),
            refreshing,
        )
        .on_click(cx.listener(|this, _, _, cx| this.refresh_docker_apps(cx)));

        let deploy = ui::ghost_button(
            palette,
            "deploy-docker-new",
            "rocket",
            self.text("Deploy app"),
        )
        .on_click(cx.listener(|this, _, _, cx| {
            this.settings_ui.deploy.docker_form = Some(DockerForm {
                source: String::new(),
                name: None,
                image: None,
                port: None,
            });
            cx.notify();
        }));

        let mut rows = Vec::new();
        let engine_unavailable = self
            .settings_ui
            .deploy
            .docker
            .as_ref()
            .is_some_and(|list| !list.engine.available);
        let list_error = self.settings_ui.deploy.docker_error.clone();
        let apps = self
            .settings_ui
            .deploy
            .docker
            .as_ref()
            .map(|list| list.apps.clone())
            .unwrap_or_default();

        if let Some(error) = list_error {
            rows.push(
                self.row(palette, "Docker is not available", "")
                    .detail(ui::note(palette, error))
                    .into_any_element(),
            );
        } else if engine_unavailable {
            let message = self
                .settings_ui
                .deploy
                .docker
                .as_ref()
                .and_then(|list| list.engine.message.clone())
                .unwrap_or_else(|| self.text("Could not reach Docker Engine.").to_string());
            rows.push(
                self.row(palette, "Docker is not running", "")
                    .detail(ui::note(palette, message))
                    .into_any_element(),
            );
        } else if apps.is_empty() {
            rows.push(
                self.row(
                    palette,
                    "No apps yet",
                    if self.settings_ui.deploy.docker.is_some() {
                        "Deploy an image or a project's Dockerfile."
                    } else {
                        "Loading…"
                    },
                )
                .into_any_element(),
            );
        } else {
            for app in &apps {
                rows.push(self.render_docker_app_row(palette, app, cx));
            }
        }

        if let Some(form) = self.settings_ui.deploy.docker_form.take() {
            rows.push(self.render_docker_form(palette, form, window, cx));
        }

        self.section(palette, "Apps")
            .action(
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .child(deploy)
                    .child(refresh),
            )
            .rows(rows)
            .into_any_element()
    }

    fn render_docker_app_row(
        &mut self,
        palette: &AppPalette,
        app: &DockerApp,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let name = app.name.clone();
        let running = app.state == "running" || app.state == "restarting";
        let mut controls = div().flex().items_center().gap(px(4.0)).child(
            ui::ghost_label_button(
                palette,
                SharedString::from(format!("deploy-docker-logs-{name}")),
                self.text("Logs"),
            )
            .on_click(cx.listener({
                let name = name.clone();
                move |this, _, _, cx| this.load_docker_logs(name.clone(), cx)
            })),
        );

        let actions: Vec<(DockerAppAction, &str)> = if app.can_rollback {
            vec![
                (DockerAppAction::Redeploy, "Redeploy"),
                (DockerAppAction::Rollback, "Roll back"),
                (
                    if running {
                        DockerAppAction::Stop
                    } else {
                        DockerAppAction::Start
                    },
                    if running { "Stop" } else { "Start" },
                ),
            ]
        } else {
            vec![
                (DockerAppAction::Redeploy, "Redeploy"),
                (
                    if running {
                        DockerAppAction::Stop
                    } else {
                        DockerAppAction::Start
                    },
                    if running { "Stop" } else { "Start" },
                ),
            ]
        };
        for (action, label) in actions {
            controls = controls.child(
                ui::ghost_label_button(
                    palette,
                    SharedString::from(format!(
                        "deploy-docker-{}-{name}",
                        docker_app_action_label(action)
                    )),
                    self.text(label),
                )
                .disabled(self.settings_ui.deploy.busy)
                .on_click(cx.listener({
                    let name = name.clone();
                    move |this, _, _, cx| this.docker_action(name.clone(), action, cx)
                })),
            );
        }
        controls = controls.child(
            ui::ghost_label_button(
                palette,
                SharedString::from(format!("deploy-docker-remove-{name}")),
                self.text("Remove"),
            )
            .disabled(self.settings_ui.deploy.busy)
            .on_click(cx.listener({
                let name = name.clone();
                move |this, _, _, cx| {
                    this.settings_ui.deploy.confirm_remove_app = Some(name.clone());
                    cx.notify();
                }
            })),
        );

        let restarts = if app.restart_count > 0 {
            let count = app.restart_count.to_string();
            format!(
                " · {}",
                self.i18n
                    .tr_format("{count} restarts", &[("count", &count)])
            )
        } else {
            String::new()
        };
        let mut row = self
            .row(palette, &name.clone(), "")
            .title_extra(badge(palette, docker_badge_text(app), docker_tone(app)))
            .detail(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .child(mono(
                        palette,
                        format!(
                            "{}{}{}",
                            app.image,
                            app.local_url
                                .as_deref()
                                .map(|url| format!(
                                    " · {}",
                                    url.strip_prefix("http://").unwrap_or(url)
                                ))
                                .unwrap_or_default(),
                            restarts
                        ),
                    ))
                    .children(docker_logs_for(&self.settings_ui.deploy, &name)),
            )
            .control(controls);

        if self
            .settings_ui
            .deploy
            .confirm_remove_app
            .as_ref()
            .is_some_and(|open| *open == name)
        {
            row = row.below(
                ui::callout(palette.error, palette.error_surface)
                    .child(
                        self.i18n
                            .tr_format(
                                "Remove {app}? Its container and built images are deleted.",
                                &[("app", &name)],
                            )
                            .to_string(),
                    )
                    .child(
                        div()
                            .flex()
                            .gap(px(8.0))
                            .child(
                                ui::button(
                                    palette,
                                    SharedString::from(format!(
                                        "deploy-docker-remove-cancel-{name}"
                                    )),
                                    self.text("Cancel"),
                                )
                                .on_click(cx.listener(
                                    |this, _, _, cx| {
                                        this.settings_ui.deploy.confirm_remove_app = None;
                                        cx.notify();
                                    },
                                )),
                            )
                            .child(
                                ui::button(
                                    palette,
                                    SharedString::from(format!(
                                        "deploy-docker-remove-confirm-{name}"
                                    )),
                                    self.text("Remove"),
                                )
                                .on_click(cx.listener({
                                    let name = name.clone();
                                    move |this, _, _, cx| {
                                        this.docker_action(
                                            name.clone(),
                                            DockerAppAction::Remove,
                                            cx,
                                        );
                                    }
                                })),
                            ),
                    ),
            );
        }

        row.into_any_element()
    }

    fn render_docker_form(
        &mut self,
        palette: &AppPalette,
        mut form: DockerForm,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let hint: SharedString = self.text("my-app");
        let name = ui::field(&mut form.name, String::new(), hint, window, cx);
        let image_hint: SharedString = self.text("nginx:1.27");
        let image = ui::field(&mut form.image, String::new(), image_hint, window, cx);
        let port_hint: SharedString = self.text("From the image");
        let port = ui::field(&mut form.port, String::new(), port_hint, window, cx);
        let source = form.source.clone();

        let mut sources: Vec<(String, &str)> = vec![(String::new(), "Image")];
        for project in &self.shell.projects {
            sources.push((project.id.clone(), project.title.as_str()));
        }
        let source_selector = self.select_of(
            palette,
            "deploy-docker-source",
            220.0,
            &sources,
            source.clone(),
            |this, value, _, cx| {
                if let Some(form) = &mut this.settings_ui.deploy.docker_form {
                    form.source = value;
                }
                cx.notify();
            },
            cx,
        );

        let is_image = source.is_empty();
        let name_value = name.read(cx).value().trim().to_owned();
        let image_value = image.read(cx).value().trim().to_owned();
        let port_ok = {
            let text = port.read(cx).value().trim().to_owned();
            text.is_empty() || text.parse::<u16>().is_ok()
        };
        let ready = valid_docker_name(&name_value)
            && (if is_image {
                !image_value.is_empty()
            } else {
                true
            })
            && port_ok;

        let mut fields = div()
            .w_full()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .p(px(12.0))
            .rounded(px(tokens::RADIUS_LG))
            .border_1()
            .border_color(palette.border.opacity(0.6))
            .child(
                self.row(palette, "Name", "")
                    .control(ui::input(&name, 220.0)),
            )
            .child(self.row(palette, "Source", "").control(source_selector));
        if is_image {
            fields = fields.child(
                self.row(palette, "Image", "")
                    .control(ui::input(&image, 220.0)),
            );
        }
        fields = fields.child(
            self.row(palette, "Port", "")
                .control(ui::input(&port, 220.0)),
        );
        fields = fields.child(
            div()
                .flex()
                .items_center()
                .justify_end()
                .gap(px(8.0))
                .child(
                    ui::button(palette, "deploy-docker-cancel", self.text("Cancel")).on_click(
                        cx.listener(|this, _, _, cx| {
                            this.settings_ui.deploy.docker_form = None;
                            cx.notify();
                        }),
                    ),
                )
                .child(
                    ui::button(palette, "deploy-docker-submit", self.text("Deploy"))
                        .disabled(self.settings_ui.deploy.busy || !ready)
                        .on_click(cx.listener(|this, _, _, cx| this.submit_docker_deploy(cx))),
                ),
        );

        self.settings_ui.deploy.docker_form = Some(form);
        fields.into_any_element()
    }

    fn render_deploy_projects(
        &mut self,
        palette: &AppPalette,
        overview: &DeployOverview,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let projects: Vec<(String, String)> = self
            .shell
            .projects
            .iter()
            .map(|project| (project.id.clone(), project.title.clone()))
            .collect();

        let mut rows = Vec::new();
        for (project_id, title) in projects {
            rows.push(self.render_deploy_project_row(
                palette,
                overview,
                &project_id,
                &title,
                window,
                cx,
            ));
        }
        if rows.is_empty() {
            rows.push(
                self.row(palette, "No projects", "Add a project to deploy it.")
                    .into_any_element(),
            );
        }

        self.section(palette, "Projects")
            .rows(rows)
            .into_any_element()
    }

    fn render_deploy_project_row(
        &mut self,
        palette: &AppPalette,
        overview: &DeployOverview,
        project_id: &str,
        title: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mapping = overview.mappings.get(project_id).map(|m| m.target.clone());
        let ready_accounts: Vec<&DeployAccountSummary> = overview
            .accounts
            .iter()
            .filter(|account| account_ready(account, provider_of(overview, &account.plugin_id)))
            .collect();
        let mut options: Vec<(String, SharedString)> =
            vec![(String::new(), self.text("No target"))];
        for account in &ready_accounts {
            let provider_label = provider_of(overview, &account.plugin_id)
                .map(|provider| provider.label.clone())
                .unwrap_or_else(|| account.plugin_id.clone());
            let account_name = account_name(overview, &account.id);
            for target in self
                .settings_ui
                .deploy
                .provider_projects
                .get(&account.id)
                .into_iter()
                .flatten()
            {
                options.push((
                    target_key(&account.id, target.kind, &target.id, &target.name),
                    SharedString::from(format!(
                        "{} · {} ({})",
                        target.name, provider_label, account_name
                    )),
                ));
            }
        }
        let current = mapping.as_ref().map(mapping_key).unwrap_or_default();

        let target_ready = mapping.as_ref().is_some_and(|mapping| {
            let account = overview
                .accounts
                .iter()
                .find(|account| account.id == mapping.account_id);
            account.is_some_and(|account| {
                account_ready(account, provider_of(overview, &account.plugin_id))
            })
        });

        let select = ui::select(
            palette,
            SharedString::from(format!("deploy-target-{project_id}")),
            220.0,
            options,
            &current,
            cx.listener({
                let project_id = project_id.to_owned();
                let mapping = mapping.clone();
                move |this, value: &String, _, cx| {
                    let next = if value.is_empty() {
                        None
                    } else {
                        parse_target_key(value).map(
                            |(account_id, target_kind, target_id, target_name)| {
                                DeployMappingTarget {
                                    account_id,
                                    target_kind,
                                    target_id,
                                    target_name,
                                    default_environment: mapping
                                        .as_ref()
                                        .map(|mapping| mapping.default_environment)
                                        .unwrap_or(DeployEnvironment::Preview),
                                    directory: mapping
                                        .as_ref()
                                        .and_then(|mapping| mapping.directory.clone()),
                                }
                            },
                        )
                    };
                    this.map_project(project_id.clone(), next, cx);
                }
            }),
        );

        let mut controls = div()
            .flex()
            .flex_wrap()
            .items_center()
            .justify_end()
            .gap(px(8.0))
            .child(select);

        if let Some(mapping) = &mapping {
            controls = controls.child(self.select_of(
                palette,
                SharedString::from(format!("deploy-env-{project_id}")),
                112.0,
                &[
                    (DeployEnvironment::Preview, "Preview"),
                    (DeployEnvironment::Production, "Production"),
                ],
                mapping.default_environment,
                {
                    let project_id = project_id.to_owned();
                    let mapping = mapping.clone();
                    move |this, environment, _, cx| {
                        let mut next = mapping.clone();
                        next.default_environment = environment;
                        this.map_project(project_id.clone(), Some(next), cx);
                    }
                },
                cx,
            ));
            controls = controls.child(
                ui::button(
                    palette,
                    SharedString::from(format!("deploy-env-vars-{project_id}")),
                    self.text("Env vars"),
                )
                .disabled(self.settings_ui.deploy.busy || !target_ready)
                .on_click(cx.listener({
                    let project_id = project_id.to_owned();
                    let mapping = mapping.clone();
                    move |this, _, _, cx| {
                        this.open_env_form(project_id.clone(), &mapping, cx);
                    }
                })),
            );
            controls = controls.child(
                ui::button(
                    palette,
                    SharedString::from(format!("deploy-run-{project_id}")),
                    self.text("Deploy"),
                )
                .disabled(self.settings_ui.deploy.busy || !target_ready)
                .on_click(cx.listener({
                    let project_id = project_id.to_owned();
                    let mapping = mapping.clone();
                    move |this, _, _, cx| {
                        this.open_deploy_form(project_id.clone(), &mapping, cx);
                    }
                })),
            );
        }

        let description = match &mapping {
            Some(mapping) => {
                let provider_label = overview
                    .accounts
                    .iter()
                    .find(|account| account.id == mapping.account_id)
                    .and_then(|account| provider_of(overview, &account.plugin_id))
                    .map(|provider| provider.label.clone())
                    .unwrap_or_else(|| mapping.account_id.clone());
                format!(
                    "Deploys to {} ({}) via {} on {}",
                    mapping.target_name,
                    kind_label(mapping.target_kind),
                    account_name(overview, &mapping.account_id),
                    provider_label
                )
            }
            None if !ready_accounts.is_empty() => {
                self.text("Not mapped to a deploy target.").to_string()
            }
            None => self
                .text("Link or enable an account in Deploy providers.")
                .to_string(),
        };

        let mut detail = div().flex().flex_col().gap(px(4.0)).child(
            ui::text_xs(div())
                .text_color(palette.muted_foreground)
                .child(description),
        );
        if mapping.is_some() && target_ready {
            self.ensure_domains(project_id, cx);
            if let Some(domains) = self.settings_ui.deploy.domains.get(project_id)
                && !domains.is_empty()
            {
                detail = detail.child(div().flex().flex_wrap().gap(px(8.0)).children(
                    domains.iter().map(|domain| {
                        let name = domain.name.clone();
                        let url = format!("https://{name}");
                        ui::text_xs(div())
                            .id(SharedString::from(format!("deploy-domain-{name}")))
                            .font_family(crate::theme::mono_family())
                            .text_color(palette.muted_foreground)
                            .cursor_pointer()
                            .on_click(move |_, _, cx| crate::external::open(&url, cx))
                            .child(format!(
                                "{name}{}",
                                if domain.verified == Some(false) {
                                    " ⚠"
                                } else {
                                    ""
                                }
                            ))
                    }),
                ));
            }
        }

        let mut row = self
            .row(palette, title, "")
            .detail(detail)
            .control(controls);

        // Pending approvals for this project.
        let approvals: Vec<DeployPendingApproval> = overview
            .approvals
            .iter()
            .filter(|approval| approval.project_id == project_id)
            .cloned()
            .collect();
        for approval in approvals {
            row = row.below(self.render_approval_row(palette, overview, &approval, cx));
        }

        // Deployments for this project.
        let deployments: Vec<DeployRecord> = overview
            .deployments
            .iter()
            .filter(|deployment| deployment.project_id == project_id)
            .cloned()
            .collect();
        if !deployments.is_empty() {
            let mut list = div()
                .w_full()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .pt(px(4.0))
                .border_t_1()
                .border_color(palette.border.opacity(0.4));
            for deployment in &deployments {
                self.ensure_deployment_status(deployment, cx);
                list = list.child(self.render_deployment_row(palette, overview, deployment, cx));
            }
            row = row.below(list);
        }

        let deploy_form = self
            .settings_ui
            .deploy
            .deploy_form
            .as_ref()
            .is_some_and(|form| form.project_id == project_id);
        if deploy_form {
            row = row.below(self.render_deploy_form(palette, window, cx));
        }
        let env_form = self
            .settings_ui
            .deploy
            .env_form
            .as_ref()
            .is_some_and(|form| form.project_id == project_id);
        if env_form {
            row = row.below(self.render_env_form(palette, window, cx));
        }

        row.into_any_element()
    }

    fn render_approval_row(
        &mut self,
        palette: &AppPalette,
        overview: &DeployOverview,
        approval: &DeployPendingApproval,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let account = account_name(overview, &approval.account_id);
        let description = self.i18n.tr_format(
            "A thread without Full access asked to deploy to {target} via {account} ({environment}).",
            &[
                ("target", &approval.target_name),
                ("account", &account),
                (
                    "environment",
                    if approval.environment == DeployEnvironment::Production {
                        "production"
                    } else {
                        "preview"
                    },
                ),
            ],
        );
        let mut detail = div()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .child(ui::note(palette, description));
        if let Some(directory) = &approval.directory {
            detail = detail.child(mono(palette, directory.clone()));
        }
        let id = approval.id.clone();
        div()
            .w_full()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .p(px(12.0))
            .rounded(px(tokens::RADIUS_LG))
            .border_1()
            .border_color(palette.warning_accent.opacity(0.4))
            .bg(palette.warning_surface.opacity(0.6))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(12.0))
                    .child(detail)
                    .child(
                        div()
                            .flex()
                            .gap(px(8.0))
                            .child(
                                ui::button(
                                    palette,
                                    "deploy-approval-decline",
                                    self.text("Decline"),
                                )
                                .on_click(cx.listener({
                                    let id = id.clone();
                                    move |this, _, _, cx| {
                                        this.decide_approval(id.clone(), false, cx);
                                    }
                                })),
                            )
                            .child(
                                ui::button(
                                    palette,
                                    "deploy-approval-approve",
                                    self.text("Approve and deploy"),
                                )
                                .on_click(cx.listener({
                                    let id = id.clone();
                                    move |this, _, _, cx| {
                                        this.decide_approval(id.clone(), true, cx);
                                    }
                                })),
                            ),
                    ),
            )
            .into_any_element()
    }

    fn render_deployment_row(
        &mut self,
        palette: &AppPalette,
        overview: &DeployOverview,
        deployment: &DeployRecord,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let key = deployment_key(&deployment.account_id, &deployment.deployment_id);
        let status = self.settings_ui.deploy.status.get(&key);
        let state = status
            .map(|status| status.state.as_str())
            .unwrap_or(deployment.state.as_str());
        let url = status
            .and_then(|status| status.url.clone())
            .or_else(|| deployment.url.clone());
        let account = account_name(overview, &deployment.account_id);
        let mut detail = div().flex().flex_col().gap(px(2.0)).child(mono(
            palette,
            format!(
                "{account} · {}{}",
                if deployment.environment == DeployEnvironment::Production {
                    "production"
                } else {
                    "preview"
                },
                if let Some(branch) = &deployment.branch {
                    format!(" · {branch}")
                } else {
                    String::new()
                }
            ),
        ));
        if let Some(url) = &url {
            let address = url.clone();
            detail = detail.child(
                ui::text_xs(div())
                    .id(SharedString::from(format!("deploy-url-{key}")))
                    .font_family(crate::theme::mono_family())
                    .text_color(palette.muted_foreground)
                    .cursor_pointer()
                    .on_click(move |_, _, cx| crate::external::open(&address, cx))
                    .child(url.clone()),
            );
        }
        if let Some(message) = status.and_then(|status| status.message.clone()) {
            detail = detail.child(ui::note(palette, message));
        }
        if let Some(logs) = self
            .settings_ui
            .deploy
            .logs
            .as_ref()
            .filter(|logs| logs.key == key)
        {
            let error = logs.error.lock().unwrap().clone();
            let lines = logs.lines.lock().unwrap().clone();
            let text = error.unwrap_or_else(|| {
                if lines.is_empty() {
                    self.text("Waiting for log lines…").to_string()
                } else {
                    lines.join("\n")
                }
            });
            detail = detail.child(
                div()
                    .id(SharedString::from(format!("deploy-logs-{key}")))
                    .w_full()
                    .max_h(px(240.0))
                    .overflow_y_scroll()
                    .p(px(8.0))
                    .rounded(px(tokens::RADIUS_SM))
                    .bg(palette.code_bg)
                    .child(
                        ui::text_xs(div())
                            .font_family(crate::theme::mono_family())
                            .text_color(palette.muted_foreground)
                            .child(text),
                    ),
            );
        }

        div()
            .w_full()
            .flex()
            .items_center()
            .justify_between()
            .gap(px(12.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(
                        div()
                            .min_w(px(160.0))
                            .child(
                                ui::text_sm(div())
                                    .font_weight(FontWeight::MEDIUM)
                                    .child(deployment.deployment_id.clone()),
                            )
                            .child(detail),
                    )
                    .child(badge(
                        palette,
                        deployment_badge_text(state),
                        deployment_tone(state),
                    )),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .child(
                        ui::ghost_label_button(
                            palette,
                            SharedString::from(format!("deploy-logs-{key}")),
                            self.text("Logs"),
                        )
                        .on_click(cx.listener({
                            let account_id = deployment.account_id.clone();
                            let deployment_id = deployment.deployment_id.clone();
                            move |this, _, _, cx| {
                                this.open_deploy_logs(
                                    account_id.clone(),
                                    deployment_id.clone(),
                                    cx,
                                );
                            }
                        })),
                    )
                    .child(
                        ui::ghost_label_button(
                            palette,
                            SharedString::from(format!("deploy-rollback-{key}")),
                            self.text("Roll back to this"),
                        )
                        .disabled(self.settings_ui.deploy.busy || state != "ready")
                        .on_click(cx.listener({
                            let project_id = deployment.project_id.clone();
                            let deployment_id = deployment.deployment_id.clone();
                            move |this, _, _, cx| {
                                this.rollback_deployment(
                                    project_id.clone(),
                                    deployment_id.clone(),
                                    cx,
                                );
                            }
                        })),
                    ),
            )
            .into_any_element()
    }

    fn render_deploy_form(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let branch_hint: SharedString = self.text("Default branch");
        let directory_hint: SharedString = self.text("Project root");
        let Some(form) = &mut self.settings_ui.deploy.deploy_form else {
            return ui::page().into_any_element();
        };
        let environment = form.environment;
        let source_kind = form.source_kind;
        let allow_outside = form.allow_outside;
        let approval = form.approval.clone();
        let error = form.error.clone();
        let branch = ui::field(&mut form.branch, String::new(), branch_hint, window, cx);
        let directory = ui::field(
            &mut form.directory,
            String::new(),
            directory_hint,
            window,
            cx,
        );

        let mut body = div()
            .w_full()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .p(px(12.0))
            .rounded(px(tokens::RADIUS_LG))
            .border_1()
            .border_color(palette.border.opacity(0.6));

        if let Some(approval) = &approval {
            body = body.child(
                ui::callout(palette.warning_accent, palette.warning_surface)
                    .child(
                        self.i18n
                            .tr_format(
                                "This thread does not have Full access, so the deploy waits for your approval. It will deploy {branch} to {environment}.",
                                &[
                                    ("branch", approval.branch.as_deref().unwrap_or("")),
                                    (
                                        "environment",
                                        if approval.environment == DeployEnvironment::Production {
                                            "production"
                                        } else {
                                            "preview"
                                        },
                                    ),
                                ],
                            )
                            .to_string(),
                    )
                    .child(
                        div()
                            .flex()
                            .gap(px(8.0))
                            .child(
                                ui::button(
                                    palette,
                                    "deploy-approval-form-decline",
                                    self.text("Decline"),
                                )
                                .on_click(cx.listener({
                                    let id = approval.id.clone();
                                    move |this, _, _, cx| {
                                        this.decide_approval(id.clone(), false, cx);
                                    }
                                })),
                            )
                            .child(
                                ui::button(
                                    palette,
                                    "deploy-approval-form-approve",
                                    self.text("Approve and deploy"),
                                )
                                .disabled(self.settings_ui.deploy.busy)
                                .on_click(cx.listener({
                                    let id = approval.id.clone();
                                    move |this, _, _, cx| {
                                        this.decide_approval(id.clone(), true, cx);
                                    }
                                })),
                            ),
                    ),
            );
        } else {
            body = body
                .child(self.row(palette, "Environment", "").control(self.select_of(
                    palette,
                    "deploy-form-environment",
                    160.0,
                    &[
                        (DeployEnvironment::Preview, "Preview"),
                        (DeployEnvironment::Production, "Production"),
                    ],
                    environment,
                    |this, value, _, cx| {
                        if let Some(form) = &mut this.settings_ui.deploy.deploy_form {
                            form.environment = value;
                        }
                        cx.notify();
                    },
                    cx,
                )))
                .child(self.row(palette, "Source", "").control(self.select_of(
                    palette,
                    "deploy-form-source",
                    160.0,
                    &[
                        (DeploySourceKind::Git, "Git branch"),
                        (DeploySourceKind::LocalBuild, "Local build"),
                    ],
                    source_kind,
                    |this, value, _, cx| {
                        if let Some(form) = &mut this.settings_ui.deploy.deploy_form {
                            form.source_kind = value;
                        }
                        cx.notify();
                    },
                    cx,
                )))
                .child(
                    self.row(palette, "Branch", "")
                        .control(ui::input(&branch, 160.0)),
                );
            if source_kind == DeploySourceKind::LocalBuild {
                body = body
                    .child(
                        self.row(palette, "Folder", "")
                            .control(ui::input(&directory, 160.0)),
                    )
                    .child(
                        self.row(
                            palette,
                            "Allow folder outside this project",
                            "The folder may sit outside the project root.",
                        )
                        .control(self.switch_of(
                            palette,
                            "deploy-form-outside",
                            "Allow folder outside this project",
                            allow_outside,
                            |this, on, _, cx| {
                                if let Some(form) = &mut this.settings_ui.deploy.deploy_form {
                                    form.allow_outside = on;
                                }
                                cx.notify();
                            },
                            cx,
                        )),
                    );
            }
        }

        if let Some(error) = error {
            body = body.child(ui::callout(palette.error, palette.error_surface).child(error));
        }

        body = body.child(
            div()
                .flex()
                .items_center()
                .justify_end()
                .gap(px(8.0))
                .child(
                    ui::button(palette, "deploy-form-cancel", self.text("Cancel")).on_click(
                        cx.listener(|this, _, _, cx| {
                            this.settings_ui.deploy.deploy_form = None;
                            cx.notify();
                        }),
                    ),
                )
                .when(approval.is_none(), |row| {
                    row.child(
                        ui::button(palette, "deploy-form-submit", self.text("Deploy"))
                            .disabled(self.settings_ui.deploy.busy)
                            .on_click(cx.listener(|this, _, _, cx| this.submit_deploy(cx))),
                    )
                }),
        );

        body.into_any_element()
    }

    fn render_env_form(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let vars_hint: SharedString = self.text("API_URL=https://api.example.com");
        let remove_hint: SharedString = self.text("OLD_KEY, LEGACY_TOKEN");
        let Some(form) = &mut self.settings_ui.deploy.env_form else {
            return ui::page().into_any_element();
        };
        let environment = form.environment;
        let secret = form.secret;
        let vars = form.vars.get_or_insert_with(|| {
            cx.new(|cx| {
                TextareaState::new(window, cx)
                    .placeholder(vars_hint.clone())
                    .auto_grow(4, 10)
            })
        });
        let vars = vars.clone();
        let remove = ui::field(&mut form.remove, String::new(), remove_hint, window, cx);

        let body = div()
            .w_full()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .p(px(12.0))
            .rounded(px(tokens::RADIUS_LG))
            .border_1()
            .border_color(palette.border.opacity(0.6))
            .child(self.row(palette, "Environment", "").control(self.select_of(
                palette,
                "deploy-env-form-environment",
                160.0,
                &[
                    (DeployEnvTarget::Production, "Production"),
                    (DeployEnvTarget::Preview, "Preview"),
                    (DeployEnvTarget::Development, "Development"),
                ],
                environment,
                |this, value, _, cx| {
                    if let Some(form) = &mut this.settings_ui.deploy.env_form {
                        form.environment = value;
                    }
                    cx.notify();
                },
                cx,
            )))
            .child(
                self.row(palette, "Set variables", "KEY=value, one per line.")
                    .below(Textarea::new(&vars)),
            )
            .child(
                self.row(palette, "Store as secrets", "")
                    .control(self.switch_of(
                        palette,
                        "deploy-env-secret",
                        "Store as secrets",
                        secret,
                        |this, on, _, cx| {
                            if let Some(form) = &mut this.settings_ui.deploy.env_form {
                                form.secret = on;
                            }
                            cx.notify();
                        },
                        cx,
                    )),
            )
            .child(
                self.row(
                    palette,
                    "Remove variable names",
                    "Optional; separate names with commas or spaces.",
                )
                .control(ui::input(&remove, 240.0)),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_end()
                    .gap(px(8.0))
                    .child(
                        ui::button(palette, "deploy-env-cancel", self.text("Cancel")).on_click(
                            cx.listener(|this, _, _, cx| {
                                this.settings_ui.deploy.env_form = None;
                                cx.notify();
                            }),
                        ),
                    )
                    .child(
                        ui::button(palette, "deploy-env-submit", self.text("Save variables"))
                            .disabled(self.settings_ui.deploy.busy)
                            .on_click(cx.listener(|this, _, _, cx| this.save_env(cx))),
                    ),
            );

        body.into_any_element()
    }
}

fn valid_docker_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 48
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

fn docker_logs_for(state: &DeployUiState, name: &str) -> Option<AnyElement> {
    let (_, result) = state
        .docker_logs
        .as_ref()
        .filter(|(open, _)| open == name)?;
    let text = if result.lines.is_empty() {
        "No log lines yet.".to_owned()
    } else {
        result.lines.join("\n")
    };
    Some(
        ui::text_xs(div())
            .id(SharedString::from(format!("deploy-docker-logs-{name}")))
            .w_full()
            .max_h(px(240.0))
            .overflow_y_scroll()
            .font_family(crate::theme::mono_family())
            .child(text)
            .into_any_element(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn overview(state: &str, target: &str, label: &str) -> DeployOverview {
        serde_json::from_value(serde_json::json!({
            "activeProfileId": null,
            "providers": [],
            "accounts": [{
                "id": "a1", "pluginId": "vercel", "label": label, "teamId": null,
                "createdAt": "2026-01-01T00:00:00Z",
                "status": { "state": "linked" }
            }],
            "mappings": { "p1": {
                "projectId": "p1", "accountId": "a1", "targetKind": "vercel-project",
                "targetId": target, "targetName": target, "defaultEnvironment": "preview",
                "sourceKind": "git"
            } },
            "deployments": [{
                "pluginId": "vercel", "accountId": "a1", "deploymentId": "d1", "projectId": "p1",
                "threadId": null, "targetKind": "vercel-project", "targetName": target,
                "environment": "preview", "branch": null, "url": null, "state": state,
                "createdAt": "2026-01-01T00:00:00Z"
            }],
            "approvals": []
        }))
        .unwrap()
    }

    #[test]
    fn only_what_changed_is_read_again() {
        let first = overview("ready", "t1", "me");
        // Nothing known yet: everything is read.
        let all = stale_reads(None, &first);
        assert_eq!(all.accounts, ["a1"]);
        assert_eq!(all.projects, ["p1"]);
        assert_eq!(all.deployments.len(), 1);
        // The same overview again, with a finished deployment: nothing.
        assert_eq!(stale_reads(Some(&first), &first), StaleReads::default());
        // A renamed account re-reads its targets only.
        let renamed = stale_reads(Some(&first), &overview("ready", "t1", "you"));
        assert_eq!(renamed.accounts, ["a1"]);
        assert!(renamed.projects.is_empty() && renamed.deployments.is_empty());
        // A new target re-reads the domains; a deployment that moved on is read again.
        let moved = stale_reads(Some(&first), &overview("error", "t2", "me"));
        assert_eq!(moved.projects, ["p1"]);
        assert_eq!(moved.deployments.len(), 1);
        // One still building is read every time.
        let building = overview("building", "t1", "me");
        assert_eq!(stale_reads(Some(&building), &building).deployments.len(), 1);
    }

    #[test]
    fn env_lines_skip_blanks_and_comments() {
        let vars =
            parse_env_lines("API_URL=https://api.example.com\n\n# a comment\nTOKEN=a=b\nbad\n");
        assert_eq!(
            vars.get("API_URL").map(String::as_str),
            Some("https://api.example.com")
        );
        assert_eq!(vars.get("TOKEN").map(String::as_str), Some("a=b"));
        assert_eq!(vars.len(), 2);
    }

    #[test]
    fn remove_names_split_on_commas_and_spaces() {
        assert_eq!(
            split_remove("OLD_KEY, LEGACY_TOKEN  THIRD\n"),
            vec!["OLD_KEY", "LEGACY_TOKEN", "THIRD"]
        );
    }

    #[test]
    fn docker_names_match_the_contract() {
        assert!(valid_docker_name("my-app"));
        assert!(valid_docker_name("app2"));
        assert!(!valid_docker_name(""));
        assert!(!valid_docker_name("-app"));
        assert!(!valid_docker_name("My-App"));
        assert!(!valid_docker_name("app_2"));
        assert!(!valid_docker_name(&"a".repeat(49)));
    }

    #[test]
    fn target_keys_round_trip() {
        let key = target_key("acc-1", DeployTargetKind::VercelProject, "prj_1", "web");
        let (account, kind, id, name) = parse_target_key(&key).unwrap();
        assert_eq!(account, "acc-1");
        assert_eq!(kind, DeployTargetKind::VercelProject);
        assert_eq!(id, "prj_1");
        assert_eq!(name, "web");
        assert!(parse_target_key("not-a-key").is_none());
    }

    #[test]
    fn badges_name_what_the_host_sent() {
        assert_eq!(deployment_badge_text("ready"), "Ready");
        assert_eq!(deployment_badge_text("canceled"), "Canceled");
        assert_eq!(deployment_badge_text("future-state"), "Unknown");
        assert_eq!(kind_label(DeployTargetKind::DockerApp), "App");
    }
}
