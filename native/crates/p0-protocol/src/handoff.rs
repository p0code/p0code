//! Moving a thread to a linked environment (`threadHandoff.*`, `OrchestrationV2ThreadHandoff`
//! and the agent's `handoff_request` turn item).

use serde::{Deserialize, Serialize};

pub const RPC_THREAD_HANDOFF_OPTIONS: &str = "threadHandoff.options";
pub const RPC_THREAD_HANDOFF_START: &str = "threadHandoff.start";
pub const RPC_THREAD_HANDOFF_CANCEL: &str = "threadHandoff.cancel";
pub const RPC_THREAD_HANDOFF_ADOPT: &str = "threadHandoff.adopt";

/// Where a thread is in a move. `Pending` waits for the thread's turn to end; `Departing` takes
/// no new runs; `Departed` continues on the other machine as `thread_id` and only reads here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum ThreadHandoff {
    #[serde(rename_all = "camelCase")]
    Pending {
        handoff_id: String,
        environment_id: String,
        label: String,
    },
    #[serde(rename_all = "camelCase")]
    Departing {
        handoff_id: String,
        environment_id: String,
        label: String,
    },
    #[serde(rename_all = "camelCase")]
    Departed {
        handoff_id: String,
        environment_id: String,
        label: String,
        thread_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Failed {
        handoff_id: String,
        environment_id: String,
        label: String,
        last_error: String,
    },
    #[serde(other)]
    Unknown,
}

impl ThreadHandoff {
    /// The machine the thread is moving to.
    pub fn label(&self) -> &str {
        match self {
            Self::Pending { label, .. }
            | Self::Departing { label, .. }
            | Self::Departed { label, .. }
            | Self::Failed { label, .. } => label,
            Self::Unknown => "",
        }
    }

    pub fn handoff_id(&self) -> &str {
        match self {
            Self::Pending { handoff_id, .. }
            | Self::Departing { handoff_id, .. }
            | Self::Departed { handoff_id, .. }
            | Self::Failed { handoff_id, .. } => handoff_id,
            Self::Unknown => "",
        }
    }

    /// The copy left behind takes no messages once the move is under way
    /// (`threadHandoffClosesComposer`).
    pub fn closes_composer(&self) -> bool {
        matches!(self, Self::Departing { .. } | Self::Departed { .. })
    }
}

/// A thread can start a move unless one is waiting, under way or done
/// (`threadCanStartHandoff`).
pub fn can_start_handoff(handoff: Option<&ThreadHandoff>) -> bool {
    matches!(handoff, None | Some(ThreadHandoff::Failed { .. }))
}

/// A project on the target machine the thread could move into.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffProjectChoice {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub workspace_root: String,
}

/// One linked machine the thread could move to. `reason` says why it cannot take it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffOption {
    pub environment_id: String,
    pub label: String,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub project_selection_required: bool,
    #[serde(default)]
    pub project_choices: Vec<HandoffProjectChoice>,
}

impl HandoffOption {
    /// Whether the machine can take the thread now (a project pick still counts).
    pub fn movable(&self) -> bool {
        self.reason.is_none() || self.project_selection_required
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct HandoffOptions {
    pub options: Vec<HandoffOption>,
}

/// The machine a move starts on before the user picks: `preferred` while it can take the thread,
/// else the only one that can; several with no preference leave the choice blank
/// (`defaultHandoffTarget`).
pub fn default_handoff_target<'a>(
    options: &'a [HandoffOption],
    preferred: Option<&str>,
) -> Option<&'a HandoffOption> {
    let mut movable = options.iter().filter(|o| o.movable());
    if let Some(found) = preferred.and_then(|p| {
        options
            .iter()
            .find(|o| o.movable() && o.environment_id == p)
    }) {
        return Some(found);
    }
    let first = movable.next()?;
    movable.next().is_none().then_some(first)
}

/// What an agent's move card shows (`handoffRequestDisplay`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HandoffRequestStatus {
    Pending,
    Accepted,
    Declined,
    Cancelled,
    #[serde(other)]
    Unknown,
}

/// Whether a thread moved here over a limited link still waits for its user here to take it over
/// (`threadAwaitsAdoption`).
pub fn awaits_adoption(thread_id: &str, origin: Option<&crate::LinkOrigin>) -> bool {
    thread_id.starts_with("thread:import:") && origin.is_some_and(crate::LinkOrigin::is_fenced)
}

/// Who started a thread from a linked environment (`OrchestrationV2LinkOrigin`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkOrigin {
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub access: Option<String>,
    #[serde(default)]
    pub adopted: Option<bool>,
}

impl LinkOrigin {
    /// Work from a link paired below full access may change only work from the same link; an
    /// origin without a recorded access stays fenced, and an adopted thread is not
    /// (`linkOriginIsFenced`).
    pub fn is_fenced(&self) -> bool {
        self.access.as_deref() != Some("full-access") && self.adopted != Some(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn option(id: &str, reason: Option<&str>, project: bool) -> HandoffOption {
        serde_json::from_value(json!({
            "environmentId": id, "label": id, "reason": reason,
            "projectSelectionRequired": project,
        }))
        .unwrap()
    }

    #[test]
    fn handoff_states_decode_and_unknown_is_tolerated() {
        let moved: ThreadHandoff = serde_json::from_value(json!({
            "state": "departed", "handoffId": "h", "environmentId": "e",
            "label": "VPS", "threadId": "thread:import:1",
        }))
        .unwrap();
        assert!(moved.closes_composer());
        assert_eq!(moved.label(), "VPS");
        let failed: ThreadHandoff = serde_json::from_value(json!({
            "state": "failed", "handoffId": "h", "environmentId": "e",
            "label": "VPS", "lastError": "no space",
        }))
        .unwrap();
        assert!(can_start_handoff(Some(&failed)));
        assert!(!can_start_handoff(Some(&moved)));
        assert!(can_start_handoff(None));
        let later: ThreadHandoff = serde_json::from_value(json!({ "state": "paused" })).unwrap();
        assert_eq!(later, ThreadHandoff::Unknown);
    }

    #[test]
    fn default_target_prefers_the_asked_machine_else_the_only_one() {
        let options = [
            option("a", None, false),
            option("b", Some("no folder"), false),
        ];
        assert_eq!(
            default_handoff_target(&options, None)
                .unwrap()
                .environment_id,
            "a"
        );
        assert!(
            default_handoff_target(&options, Some("b")).is_some_and(|o| o.environment_id == "a")
        );
        let two = [option("a", None, false), option("b", None, false)];
        assert!(default_handoff_target(&two, None).is_none());
        assert_eq!(
            default_handoff_target(&two, Some("b"))
                .unwrap()
                .environment_id,
            "b"
        );
        let pick = [option("a", Some("choose a project"), true)];
        assert!(default_handoff_target(&pick, None).is_some());
    }

    #[test]
    fn adoption_waits_only_for_fenced_moved_threads() {
        let fenced: LinkOrigin =
            serde_json::from_value(json!({ "label": "Laptop", "access": "approval-required" }))
                .unwrap();
        let full: LinkOrigin =
            serde_json::from_value(json!({ "label": "Laptop", "access": "full-access" })).unwrap();
        let adopted: LinkOrigin =
            serde_json::from_value(json!({ "label": "Laptop", "adopted": true })).unwrap();
        assert!(awaits_adoption("thread:import:1", Some(&fenced)));
        assert!(!awaits_adoption("thread:1", Some(&fenced)));
        assert!(!awaits_adoption("thread:import:1", Some(&full)));
        assert!(!awaits_adoption("thread:import:1", Some(&adopted)));
        assert!(!awaits_adoption("thread:import:1", None));
    }
}
