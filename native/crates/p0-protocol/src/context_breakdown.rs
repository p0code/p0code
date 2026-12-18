//! What fills a thread's context window, as the agent counts it (`thread.contextBreakdown`).
//! Only Claude reports it.

use serde::{Deserialize, Serialize};

pub const RPC_THREAD_CONTEXT_BREAKDOWN: &str = "thread.contextBreakdown";

/// `used` fills the window, `free` is left, `buffer` is the compaction reserve and `deferred`
/// sits outside it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ContextCategoryKind {
    Used,
    Free,
    Buffer,
    Deferred,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContextCategory {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    pub tokens: f64,
    pub kind: ContextCategoryKind,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContextTool {
    pub name: String,
    #[serde(default)]
    pub server: String,
    pub tokens: f64,
    /// Loaded on demand, so it costs nothing until the agent asks for it.
    #[serde(default)]
    pub deferred: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContextBreakdown {
    #[serde(rename = "totalTokens")]
    pub total_tokens: f64,
    #[serde(rename = "maxTokens")]
    pub max_tokens: f64,
    #[serde(default)]
    pub categories: Vec<ContextCategory>,
    #[serde(rename = "mcpTools", default)]
    pub mcp_tools: Vec<ContextTool>,
}

impl ContextBreakdown {
    /// Rows in the order a reader scans them: what is used, then the reserve and free space,
    /// then what sits outside (`rowsOf`). Each used row's index picks its color.
    pub fn rows(&self) -> Vec<(usize, &ContextCategory)> {
        let rank = |kind: ContextCategoryKind| match kind {
            ContextCategoryKind::Used => 0,
            ContextCategoryKind::Buffer => 1,
            ContextCategoryKind::Free => 2,
            ContextCategoryKind::Deferred | ContextCategoryKind::Unknown => 3,
        };
        let mut used = 0;
        let mut rows: Vec<_> = self
            .categories
            .iter()
            .map(|category| {
                let index = if category.kind == ContextCategoryKind::Used {
                    used += 1;
                    used - 1
                } else {
                    0
                };
                (index, category)
            })
            .collect();
        rows.sort_by_key(|(_, category)| rank(category.kind));
        rows
    }

    pub fn percent_of(&self, tokens: f64) -> Option<f64> {
        (self.max_tokens > 0.0).then(|| tokens / self.max_tokens * 100.0)
    }
}

/// Why the server could not count, as the sentence the web shows for each reason.
pub fn context_breakdown_failure(reason: &str) -> &'static str {
    match reason {
        "provider-unsupported" => "This thread's agent does not report what fills its context.",
        "session-stopped" => {
            "The thread's agent is not running. Send a message to see its context."
        }
        _ => "Could not read the agent's context.",
    }
}

/// `formatContextWindowTokens`: 950, 1.2k, 12k, 1.5m.
pub fn format_context_tokens(value: f64) -> String {
    let trim = |s: String| s.strip_suffix(".0").map(str::to_owned).unwrap_or(s);
    if !value.is_finite() {
        "0".into()
    } else if value < 1_000.0 {
        format!("{}", value.round())
    } else if value < 10_000.0 {
        format!("{}k", trim(format!("{:.1}", value / 1_000.0)))
    } else if value < 999_500.0 {
        format!("{}k", (value / 1_000.0).round())
    } else {
        format!("{}m", trim(format!("{:.1}", value / 1_000_000.0)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_read_as_the_web_shows_them() {
        assert_eq!(format_context_tokens(950.0), "950");
        assert_eq!(format_context_tokens(1_000.0), "1k");
        assert_eq!(format_context_tokens(1_234.0), "1.2k");
        assert_eq!(format_context_tokens(12_400.0), "12k");
        assert_eq!(format_context_tokens(1_500_000.0), "1.5m");
        assert_eq!(format_context_tokens(f64::NAN), "0");
    }

    #[test]
    fn rows_list_what_is_used_first_and_number_those() {
        let data: ContextBreakdown = serde_json::from_value(serde_json::json!({
            "totalTokens": 30, "maxTokens": 100,
            "categories": [
                {"name": "Free space", "tokens": 70, "kind": "free"},
                {"name": "Skills", "tokens": 10, "kind": "used"},
                {"name": "Reserve", "tokens": 5, "kind": "buffer"},
                {"name": "Messages", "tokens": 20, "kind": "used"},
                {"name": "Later", "tokens": 1, "kind": "deferred"},
            ],
        }))
        .unwrap();
        let names: Vec<_> = data
            .rows()
            .iter()
            .map(|(i, c)| (*i, c.name.as_str()))
            .collect();
        assert_eq!(
            names,
            [
                (0, "Skills"),
                (1, "Messages"),
                (0, "Reserve"),
                (0, "Free space"),
                (0, "Later")
            ]
        );
        assert_eq!(data.percent_of(30.0), Some(30.0));
    }
}
