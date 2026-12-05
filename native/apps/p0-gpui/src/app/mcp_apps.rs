//! The apps "Use p0code in another app (MCP)" lists, ported from the web's `mcpApps.ts`.

/// How the Connect step hands the MCP URL to an app. `{url}` stands for the URL.
#[derive(Debug, Clone, Copy)]
pub(super) enum Handoff {
    /// Opens the app's add form with this server filled in.
    Open(&'static str),
    /// Copies the URL, then opens the page it goes on.
    CopyUrl(&'static str),
    /// Copies a message for the app's chat, then opens the app.
    CopyMessage {
        link: &'static str,
        message: &'static str,
    },
    /// Commands to run where the app runs.
    Commands(&'static [&'static str]),
}

#[derive(Debug)]
pub(super) struct McpApp {
    pub(super) name: &'static str,
    pub(super) handoff: Handoff,
    /// "Set up another way", under the URL.
    pub(super) steps: &'static [&'static str],
    pub(super) note: Option<&'static str>,
    pub(super) docs: Option<&'static str>,
}

pub(super) const APPS: [McpApp; 8] = [
    McpApp {
        name: "Poke",
        handoff: Handoff::Open("https://poke.com/integrations/new?name=p0code&url={encoded}"),
        steps: &[
            "Open poke.com/integrations/new.",
            "Paste the URL and add the integration.",
        ],
        note: None,
        docs: Some("https://poke.com/docs/mcp-servers"),
    },
    McpApp {
        name: "Claude",
        handoff: Handoff::Open(
            "https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=p0code&connectorUrl={encoded}",
        ),
        steps: &[
            "In Claude, open Customize, then Connectors.",
            "Choose Add custom connector and paste the URL.",
            "The Free plan allows one custom connector.",
        ],
        note: None,
        docs: Some("https://claude.com/docs/connectors/building/directory-vs-custom"),
    },
    McpApp {
        name: "ChatGPT",
        handoff: Handoff::CopyUrl("https://chatgpt.com/plugins"),
        steps: &[
            "Open chatgpt.com/plugins on the web, then + and Add custom MCP server.",
            "Paste the URL. Choose OAuth.",
            "Create it as a plugin, then install it.",
        ],
        note: None,
        docs: Some("https://developers.openai.com/api/docs/guides/custom-mcp-server"),
    },
    McpApp {
        name: "Grok Bot",
        // The web desktop app tries its `grokbot://` link first; only web links open here.
        handoff: Handoff::CopyMessage {
            link: "https://x.ai/bot",
            message: "Add the MCP server {url} and connect it.",
        },
        steps: &["Send this message to any of your Grok Bots."],
        note: Some("Shared with all your Grok Bots."),
        docs: Some("https://docs.x.ai/grok-bot/computer-and-apps"),
    },
    McpApp {
        name: "Muse",
        handoff: Handoff::CopyMessage {
            link: "https://muse.ai",
            message: "Create a custom connector for the MCP server {url}.",
        },
        steps: &["Send this message to Muse."],
        note: None,
        docs: Some("https://www.meta.com/help/artificial-intelligence/1687253048996149/"),
    },
    McpApp {
        name: "Instinct",
        handoff: Handoff::CopyMessage {
            link: "https://app.instinct.com",
            message: "Connect the MCP server {url}.",
        },
        steps: &["In Instinct, open Settings, then MCP connections, if your account has it."],
        note: None,
        docs: None,
    },
    McpApp {
        name: "OpenClaw",
        handoff: Handoff::Commands(&[
            // Its MCP commands refuse to write while the Gateway runs.
            "openclaw gateway stop",
            "openclaw mcp add t3code --url {url} --transport streamable-http --auth oauth",
            "openclaw mcp login t3code",
            "openclaw gateway start",
        ]),
        steps: &[
            "Open the Control UI, then + and Plugins, and choose Add MCP server.",
            "Paste the URL, and choose Streamable HTTP and OAuth.",
            "Select Sign in for it under Settings → MCP.",
        ],
        note: None,
        docs: Some("https://docs.openclaw.ai/tools/mcp"),
    },
    McpApp {
        name: "Hermes Agent",
        handoff: Handoff::Commands(&[
            // `add` signs in on its first connection (30 s by default, too short to get a code).
            "hermes mcp add t3code --url {url} --auth oauth --connect-timeout 315",
        ]),
        steps: &[
            "Add t3code under mcp_servers in ~/.hermes/config.yaml, with the URL and auth: oauth.",
            "Run hermes mcp login t3code.",
        ],
        note: Some("On a remote host, paste the final URL back when asked."),
        docs: Some("https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp"),
    },
];

/// The "Something else…" choice: the URL and general steps only.
pub(super) const OTHER_STEPS: [&str; 1] = ["Add a remote MCP server with OAuth."];

/// `template` with `{url}` filled in, and `{encoded}` as `encodeURIComponent` writes it.
pub(super) fn fill(template: &str, url: &str) -> String {
    const KEPT: &[u8] = b"-_.!~*'()";
    let encoded: String = url
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || KEPT.contains(&b) {
                char::from(b).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect();
    template
        .replace("{encoded}", &encoded)
        .replace("{url}", url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_carry_the_url_as_the_web_encodes_it() {
        assert_eq!(
            fill("https://x/?url={encoded}", "https://a.relay.example/mcp"),
            "https://x/?url=https%3A%2F%2Fa.relay.example%2Fmcp"
        );
        assert_eq!(
            fill("add {url} now", "https://a/mcp"),
            "add https://a/mcp now"
        );
    }

    #[test]
    fn matches_the_apps_the_web_shows() {
        let web = include_str!("../../../../../apps/web/src/components/mcp/mcpApps.ts");
        // Hidden apps stay out of the web's grid too.
        let shown = web.matches("\n    id: \"").count() - web.matches("hidden: true").count();
        assert_eq!(shown, APPS.len());
        for app in &APPS {
            assert!(
                web.contains(&format!("name: \"{}\"", app.name)),
                "{}",
                app.name
            );
            for step in app.steps {
                assert!(web.contains(&format!("msg(\"{step}\")")), "{step}");
            }
        }
    }
}
