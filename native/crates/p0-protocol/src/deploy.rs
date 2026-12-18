//! Deploy and Docker wire types, mirroring `packages/contracts/src/deploy.ts` and
//! `dockerDeploy.ts`. The host owns account names, profiles, mappings, history and approvals;
//! credentials stay in the host's secret store. Only the fields the native client reads or writes
//! are decoded; a value this client does not know is kept as `Unknown` rather than failing the
//! whole page.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

/// Where a deployment goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DeployEnvironment {
    Preview,
    Production,
    #[serde(other)]
    Unknown,
}

/// How deployment artifacts are supplied to a provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DeploySourceKind {
    LocalBuild,
    Git,
    #[serde(other)]
    Unknown,
}

/// What a provider project is, so nothing has to guess from an id prefix.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DeployTargetKind {
    Pages,
    Worker,
    VercelProject,
    DockerApp,
    #[serde(other)]
    Unknown,
}

/// Which environment a variable applies to; `development` is never deployed to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DeployEnvTarget {
    Production,
    Preview,
    Development,
    #[serde(other)]
    Unknown,
}

/// Something worth showing that does not stop the account working, e.g. a missing scope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeployWarning {
    pub code: String,
    pub message: String,
}

/// How a linked account's provider reports it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeployProviderStatus {
    pub state: String,
    #[serde(rename = "accountLabel", default)]
    pub account_label: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub warnings: Vec<DeployWarning>,
}

/// `deploy.cliStatus`: whether the provider's CLI is present and signed in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub enum DeployCliStatus {
    Missing,
    SignedOut,
    Error,
    SignedIn {
        label: String,
        #[serde(rename = "teamId", default)]
        team_id: Option<String>,
    },
    #[serde(other)]
    Unknown,
}

/// `deploy.cliLogin`: a CLI sign-in in progress, then the linked account.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub enum DeployCliLoginEvent {
    Waiting {
        #[serde(rename = "authorizationUrl", default)]
        authorization_url: Option<String>,
    },
    Linked {
        #[serde(rename = "accountId")]
        account_id: String,
        #[serde(rename = "accountLabel", default)]
        account_label: Option<String>,
    },
    #[serde(other)]
    Unknown,
}

/// A linked account as the host keeps it: names and profiles, never a credential.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployAccountSummary {
    pub id: String,
    pub plugin_id: String,
    pub label: Option<String>,
    pub team_id: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub profile_ids: Vec<String>,
    pub created_at: String,
    #[serde(default)]
    pub auth: Option<String>,
    pub status: DeployProviderStatus,
}

/// One provider the host can deploy through.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployProviderSummary {
    pub plugin_id: String,
    pub label: String,
    pub icon: Option<String>,
    pub running: bool,
    #[serde(default)]
    pub cli_auth: Option<bool>,
    #[serde(default)]
    pub description: Option<String>,
}

/// Where a local project deploys: one target of one linked account.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployMappingTarget {
    pub account_id: String,
    pub target_kind: DeployTargetKind,
    pub target_id: String,
    pub target_name: String,
    pub default_environment: DeployEnvironment,
    #[serde(default)]
    pub directory: Option<String>,
}

/// A project's mapping, as the host stores it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployProjectMapping {
    pub project_id: String,
    #[serde(flatten)]
    pub target: DeployMappingTarget,
}

/// A past deployment, kept across restarts and capped per project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployRecord {
    pub plugin_id: String,
    pub account_id: String,
    pub deployment_id: String,
    pub project_id: String,
    pub thread_id: Option<String>,
    pub target_kind: DeployTargetKind,
    pub target_name: String,
    pub environment: DeployEnvironment,
    pub branch: Option<String>,
    pub url: Option<String>,
    pub state: String,
    pub created_at: String,
}

/// A deploy an agent below Full access asked for, waiting on the owner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployPendingApproval {
    pub id: String,
    pub project_id: String,
    pub plugin_id: String,
    pub account_id: String,
    pub target_name: String,
    pub environment: DeployEnvironment,
    pub branch: Option<String>,
    pub directory: Option<String>,
    pub thread_id: String,
    pub requested_at: String,
}

/// Everything the active account profile can see.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployOverview {
    pub active_profile_id: Option<String>,
    #[serde(default)]
    pub providers: Vec<DeployProviderSummary>,
    #[serde(default)]
    pub accounts: Vec<DeployAccountSummary>,
    #[serde(default)]
    pub mappings: HashMap<String, DeployProjectMapping>,
    #[serde(default)]
    pub deployments: Vec<DeployRecord>,
    #[serde(default)]
    pub approvals: Vec<DeployPendingApproval>,
}

/// A provider project, ready to be mapped to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeployProviderProject {
    pub id: String,
    pub name: String,
    pub kind: DeployTargetKind,
    #[serde(default)]
    pub url: Option<String>,
}

/// The current state of a deployment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeploymentStatus {
    pub deployment_id: String,
    pub state: String,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
}

/// A custom domain served by a mapped target.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeployDomain {
    pub name: String,
    #[serde(default)]
    pub verified: Option<bool>,
}

/// The deployment a rollback restores.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployResult {
    pub deployment_id: String,
    #[serde(default)]
    pub url: Option<String>,
}

/// `deploy.link`: linked now, or waiting for the person to finish signing in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "_tag", rename_all = "kebab-case")]
pub enum DeployLinkResult {
    Linked {
        #[serde(rename = "accountLabel")]
        account_label: String,
        #[serde(rename = "teamId", default)]
        team_id: Option<String>,
        #[serde(default)]
        warnings: Vec<DeployWarning>,
    },
    Pending {
        #[serde(rename = "authorizeUrl")]
        authorize_url: String,
    },
    #[serde(other)]
    Unknown,
}

/// The account id and result of a `deploy.link`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployLinkRpcResult {
    pub account_id: String,
    pub result: DeployLinkResult,
}

/// `deploy.start`: deployed now, or held for approval.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "_tag", rename_all = "kebab-case")]
pub enum DeployStartResult {
    Started {
        deployment: DeployRecord,
    },
    ApprovalRequired {
        approval: DeployPendingApproval,
    },
    #[serde(other)]
    Unknown,
}

/// Inputs sent over the wire, built from the same fields the web sends.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployLinkInput {
    pub plugin_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub team_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployUpdateAccountInput {
    pub account_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployMapProjectInput {
    pub project_id: String,
    pub mapping: Option<DeployMappingTarget>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployStartInput {
    pub project_id: String,
    pub account_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub environment: Option<DeployEnvironment>,
    pub source_kind: DeploySourceKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub directory: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_outside_project: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env_vars: Option<HashMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployDecideApprovalInput {
    pub approval_id: String,
    pub approve: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployRollbackInput {
    pub project_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deployment_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeploySetEnvInput {
    pub project_id: String,
    pub environment: DeployEnvTarget,
    pub vars: HashMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secret: Option<bool>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub remove: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployAccountInput {
    pub account_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployCliInput {
    pub plugin_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployCliLoginInput {
    pub plugin_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployProjectInput {
    pub project_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployDeploymentInput {
    pub account_id: String,
    pub deployment_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployLogsInput {
    pub account_id: String,
    pub deployment_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub follow: Option<bool>,
}

/// Docker deploys on this environment's own Docker Engine (`packages/contracts/src/dockerDeploy.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "_tag", rename_all = "kebab-case")]
pub enum DockerAppSource {
    Image {
        image: String,
    },
    Project {
        #[serde(rename = "projectId")]
        project_id: String,
        #[serde(skip_serializing_if = "Option::is_none", default)]
        directory: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none", default)]
        dockerfile: Option<String>,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerDeployInput {
    pub name: String,
    pub source: DockerAppSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env: Option<HashMap<String, String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DockerAppAction {
    Redeploy,
    Rollback,
    Start,
    Stop,
    Remove,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerAppActionInput {
    pub name: String,
    pub action: DockerAppAction,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerLogsInput {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lines: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerLogsResult {
    #[serde(default)]
    pub lines: Vec<String>,
    #[serde(default)]
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerApp {
    pub name: String,
    pub container_id: String,
    pub image: String,
    pub source_kind: String,
    pub state: String,
    pub health: String,
    #[serde(default)]
    pub restart_count: u64,
    pub deployed_at: String,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub local_url: Option<String>,
    #[serde(default)]
    pub can_rollback: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerEngineStatus {
    pub available: bool,
    #[serde(default)]
    pub version: Option<String>,
    pub enabled: bool,
    #[serde(default)]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerAppList {
    pub engine: DockerEngineStatus,
    #[serde(default)]
    pub apps: Vec<DockerApp>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn decodes_deploy_overview_from_server_json() {
        let overview: DeployOverview = serde_json::from_value(json!({
            "activeProfileId": "work",
            "providers": [
                {
                    "pluginId": "vercel",
                    "label": "Vercel",
                    "icon": null,
                    "running": true,
                    "cliAuth": true,
                    "description": "Deploy to Vercel",
                    "futureField": "ignored"
                },
                {
                    "pluginId": "docker",
                    "label": "Docker on this machine",
                    "icon": null,
                    "running": true
                }
            ],
            "accounts": [
                {
                    "id": "acc-1",
                    "pluginId": "vercel",
                    "label": "Personal",
                    "teamId": "team_123",
                    "enabled": true,
                    "profileIds": ["work"],
                    "createdAt": "2026-01-01T00:00:00Z",
                    "auth": "cli",
                    "status": {
                        "state": "linked",
                        "accountLabel": "alice",
                        "message": null,
                        "warnings": [{"code": "scope", "message": "Missing read scope"}]
                    }
                }
            ],
            "mappings": {
                "proj-1": {
                    "projectId": "proj-1",
                    "accountId": "acc-1",
                    "targetKind": "vercel-project",
                    "targetId": "prj_1",
                    "targetName": "web",
                    "defaultEnvironment": "preview",
                    "directory": "apps/web"
                }
            },
            "deployments": [],
            "approvals": []
        }))
        .unwrap();
        assert_eq!(overview.active_profile_id.as_deref(), Some("work"));
        assert_eq!(overview.providers.len(), 2);
        assert_eq!(overview.providers[0].cli_auth, Some(true));
        assert_eq!(overview.accounts[0].team_id.as_deref(), Some("team_123"));
        assert_eq!(overview.accounts[0].status.warnings.len(), 1);
        assert_eq!(
            overview.mappings["proj-1"].target.target_kind,
            DeployTargetKind::VercelProject
        );
    }

    #[test]
    fn decodes_cli_and_link_events_tolerantly() {
        let cli_status: DeployCliStatus = serde_json::from_value(json!({
            "state": "signed-in",
            "label": "alice",
            "teamId": "team_123"
        }))
        .unwrap();
        assert_eq!(
            cli_status,
            DeployCliStatus::SignedIn {
                label: "alice".to_owned(),
                team_id: Some("team_123".to_owned()),
            }
        );

        let waiting: DeployCliLoginEvent = serde_json::from_value(json!({
            "state": "waiting",
            "authorizationUrl": "https://vercel.com/oauth/device"
        }))
        .unwrap();
        assert_eq!(
            waiting,
            DeployCliLoginEvent::Waiting {
                authorization_url: Some("https://vercel.com/oauth/device".to_owned()),
            }
        );

        let link_res: DeployLinkRpcResult = serde_json::from_value(json!({
            "accountId": "acc-2",
            "result": {
                "_tag": "linked",
                "accountLabel": "bob",
                "teamId": "team_9",
                "warnings": []
            }
        }))
        .unwrap();
        assert_eq!(
            link_res.result,
            DeployLinkResult::Linked {
                account_label: "bob".to_owned(),
                team_id: Some("team_9".to_owned()),
                warnings: Vec::new(),
            }
        );

        // A state this build does not know is still an overview item, not a decode failure.
        assert_eq!(
            serde_json::from_value::<DeployCliStatus>(json!({ "state": "future" })).unwrap(),
            DeployCliStatus::Unknown
        );
        assert_eq!(
            serde_json::from_value::<DeployStartResult>(json!({
                "_tag": "queued-for-review"
            }))
            .unwrap(),
            DeployStartResult::Unknown
        );
    }

    #[test]
    fn builds_request_payloads_like_the_web() {
        let link = serde_json::to_value(DeployLinkInput {
            plugin_id: "vercel".to_owned(),
            account_id: None,
            label: None,
            team_id: Some("team_1".to_owned()),
            token: Some("t".to_owned()),
            auth: None,
            profile_ids: None,
        })
        .unwrap();
        assert_eq!(
            link,
            json!({ "pluginId": "vercel", "teamId": "team_1", "token": "t" })
        );

        let rename = serde_json::to_value(DeployUpdateAccountInput {
            account_id: "acc-1".to_owned(),
            label: Some(None),
            enabled: None,
            profile_ids: None,
        })
        .unwrap();
        assert_eq!(rename, json!({ "accountId": "acc-1", "label": null }));

        let start = serde_json::to_value(DeployStartInput {
            project_id: "p1".to_owned(),
            account_id: "acc-1".to_owned(),
            environment: Some(DeployEnvironment::Production),
            source_kind: DeploySourceKind::Git,
            branch: Some("main".to_owned()),
            directory: None,
            allow_outside_project: None,
            env_vars: None,
            thread_id: None,
        })
        .unwrap();
        assert_eq!(
            start,
            json!({
                "projectId": "p1",
                "accountId": "acc-1",
                "environment": "production",
                "sourceKind": "git",
                "branch": "main"
            })
        );

        let set_env = serde_json::to_value(DeploySetEnvInput {
            project_id: "p1".to_owned(),
            environment: DeployEnvTarget::Preview,
            vars: HashMap::from([("A".to_owned(), "1".to_owned())]),
            secret: Some(true),
            remove: vec!["OLD".to_owned()],
        })
        .unwrap();
        assert_eq!(
            set_env,
            json!({
                "projectId": "p1",
                "environment": "preview",
                "vars": { "A": "1" },
                "secret": true,
                "remove": ["OLD"]
            })
        );
    }

    #[test]
    fn decodes_and_builds_docker_shapes() {
        let list: DockerAppList = serde_json::from_value(json!({
            "engine": {
                "available": true,
                "version": "27.0.3",
                "enabled": true,
                "message": null
            },
            "apps": [
                {
                    "name": "my-app",
                    "containerId": "abc123",
                    "image": "nginx:1.27",
                    "sourceKind": "image",
                    "state": "running",
                    "health": "healthy",
                    "restartCount": 2,
                    "deployedAt": "2026-01-01T00:00:00Z",
                    "port": 80,
                    "localUrl": "http://127.0.0.1:41234",
                    "canRollback": true
                }
            ]
        }))
        .unwrap();
        assert!(list.engine.available);
        assert_eq!(list.apps[0].name, "my-app");
        assert_eq!(list.apps[0].restart_count, 2);
        assert!(list.apps[0].can_rollback);

        let deploy_img = serde_json::to_value(DockerDeployInput {
            name: "my-app".to_owned(),
            source: DockerAppSource::Image {
                image: "nginx:1.27".to_owned(),
            },
            port: Some(80),
            host_port: None,
            env: None,
        })
        .unwrap();
        assert_eq!(
            deploy_img,
            json!({
                "name": "my-app",
                "source": { "_tag": "image", "image": "nginx:1.27" },
                "port": 80
            })
        );

        let deploy_proj = serde_json::to_value(DockerDeployInput {
            name: "web".to_owned(),
            source: DockerAppSource::Project {
                project_id: "p1".to_owned(),
                directory: None,
                dockerfile: None,
            },
            port: None,
            host_port: None,
            env: None,
        })
        .unwrap();
        assert_eq!(
            deploy_proj,
            json!({
                "name": "web",
                "source": { "_tag": "project", "projectId": "p1" }
            })
        );

        let logs: DockerLogsResult = serde_json::from_value(json!({
            "lines": ["a", "b"],
            "truncated": false
        }))
        .unwrap();
        assert_eq!(logs.lines.len(), 2);
        assert_eq!(
            serde_json::to_value(DockerAppActionInput {
                name: "web".to_owned(),
                action: DockerAppAction::Stop,
            })
            .unwrap(),
            json!({ "name": "web", "action": "stop" })
        );
    }
}
