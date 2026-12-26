//! Installing and updating plugins (`plugins.installedList`, `plugins.install`,
//! `plugins.update`, `plugins.consent`, `plugins.rollback`, `plugins.remove`).

use serde::{Deserialize, Serialize};

use crate::server::{PluginManifest, PluginsSnapshot};

pub const RPC_PLUGINS_INSTALLED_LIST: &str = "plugins.installedList";
pub const RPC_PLUGINS_INSTALL: &str = "plugins.install";
pub const RPC_PLUGINS_UPDATE: &str = "plugins.update";
pub const RPC_PLUGINS_CONSENT: &str = "plugins.consent";
pub const RPC_PLUGINS_ROLLBACK: &str = "plugins.rollback";
pub const RPC_PLUGINS_REMOVE: &str = "plugins.remove";
pub const RPC_PLUGINS_SHOP_UPDATE: &str = "plugins.shopUpdate";

/// Where a version of a plugin came from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum PluginInstallSource {
    Local {
        #[serde(default)]
        path: String,
    },
    Catalog {
        id: String,
    },
    Github {
        url: String,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginInstalledVersion {
    pub version: String,
    pub source: PluginInstallSource,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginInstallRecord {
    pub id: String,
    #[serde(rename = "activeVersion", default)]
    pub active_version: Option<String>,
    #[serde(rename = "previousVersion", default)]
    pub previous_version: Option<String>,
    #[serde(default)]
    pub versions: Vec<PluginInstalledVersion>,
    #[serde(rename = "stagedVersion", default)]
    pub staged_version: Option<String>,
}

impl PluginInstallRecord {
    /// Where `version` came from, as the review shows it (`sourceText`).
    pub fn source_of(&self, version: &str) -> Option<&PluginInstallSource> {
        self.versions
            .iter()
            .find(|v| v.version == version)
            .map(|v| &v.source)
    }

    /// The source the next update should use: the active version's, else the newest.
    pub fn origin(&self) -> Option<&PluginInstallSource> {
        self.active_version
            .as_deref()
            .and_then(|active| self.source_of(active))
            .or_else(|| self.versions.last().map(|v| &v.source))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginInstallationResult {
    pub record: PluginInstallRecord,
    #[serde(default)]
    pub manifest: Option<PluginManifest>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginsInstalledList {
    pub snapshot: PluginsSnapshot,
    #[serde(default)]
    pub installations: Vec<PluginInstallRecord>,
    #[serde(rename = "stagedManifests", default)]
    pub staged_manifests: Vec<PluginManifest>,
}

/// An update that found nothing newer: a result to tell the user about, not a failure
/// (`isPluginAlreadyUpToDate`).
pub fn is_already_up_to_date(message: &str) -> bool {
    let lower = message.to_lowercase();
    // A source build quotes tool output, and pnpm and git both print "already up to date".
    !lower.contains("source build failed") && lower.contains("already up to date")
}

/// What a plugin action's failure means for the person, as an English sentence
/// (`pluginInstallError`); the order matters, as there.
pub fn install_error_text(message: &str) -> &'static str {
    let lower = message.to_lowercase();
    let has = |needle: &str| lower.contains(needle);
    if has("missing required scope")
        || has("requires plugins:manage")
        || has("environmentauthorizationerror")
    {
        "Managing plugins requires owner access on this environment."
    } else if has("source build failed") || has("no plugin bundle or source") {
        "Could not build this plugin from source. The server needs git, Node, and pnpm; the server log has the details."
    } else if has("shop could not be reached")
        || has("plugin shop returned a catalog")
        || has("plugin shop answered")
    {
        "The plugin shop is unavailable. Check the server's internet connection, then Refresh. Nothing was installed."
    } else if has("already up to date") {
        "This plugin is already up to date."
    } else if has("shop entry") {
        "The shop entry does not match the manifest it downloads. Nothing was activated; ask the author to refresh the entry."
    } else if has("checksum") {
        "Checksum mismatch. Retry the download or contact the plugin author. Nothing was activated."
    } else if has("no release of this plugin") || has("different plugin api") {
        "No release of this plugin works with this p0code version. Update p0code or ask the author for a compatible release."
    } else if has("api") || has("compatible") {
        "This plugin needs a different API version. Update p0code or choose a compatible plugin release."
    } else if has("built into") || has("bundled") {
        "This plugin is bundled with p0code. Update the app to update it."
    } else if has("bundle download failed") || has("network failure") {
        "Download failed. Check the server's internet connection and the release URL, then retry."
    } else if has("manifest") || has("bundle") || has("archive") {
        "No valid plugin bundle. Choose a .zip or .tgz containing manifest.json and plugin.mjs."
    } else if lower.contains("url") || has("catalog plugin") {
        "Invalid plugin URL. Use a GitHub repository, release asset URL, or owner/repo@tag."
    } else if has("already installed") {
        "This version is already installed. Choose a newer release or review the staged version below."
    } else if has("catalog") && has("date") {
        "The catalog does not match this release. Ask the plugin author to update the shop entry."
    } else if has("network") || has("download") || has("fetch") {
        "Download failed. Check the server's internet connection and the release URL, then retry."
    } else {
        "The plugin action failed. Check the bundle and server connection, then try again."
    }
}

/// `validGithubInput`: `owner/repo`, `owner/repo@tag`, or a github.com repository, release or
/// asset address.
pub fn valid_github_input(value: &str) -> bool {
    let name = |s: &str| {
        !s.is_empty()
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-')
    };
    if let Some((owner, rest)) = value.split_once('/') {
        let (repo, tag) = match rest.split_once('@') {
            Some((repo, tag)) => (repo, Some(tag)),
            None => (rest, None),
        };
        if name(owner)
            && name(repo)
            && tag.is_none_or(|t| !t.is_empty() && !t.contains(char::is_whitespace))
        {
            return true;
        }
    }
    let Some(rest) = value.strip_prefix("https://github.com/") else {
        return false;
    };
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    let parts: Vec<&str> = rest.split('/').collect();
    match parts.as_slice() {
        [owner, repo] => name(owner) && name(repo),
        [owner, repo, "releases", "tag", tag] => name(owner) && name(repo) && !tag.is_empty(),
        [owner, repo, "releases", "download", tag, asset] => {
            name(owner) && name(repo) && !tag.is_empty() && !asset.is_empty()
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn up_to_date_is_not_a_failure_unless_a_build_said_so() {
        assert!(is_already_up_to_date("Already up to date."));
        assert!(!is_already_up_to_date(
            "Source build failed: git: Already up to date"
        ));
        assert!(!is_already_up_to_date("Network failure"));
    }

    #[test]
    fn a_build_error_is_not_mistaken_for_a_bad_bundle() {
        assert!(
            install_error_text("Source build failed: no manifest").starts_with("Could not build")
        );
        assert!(install_error_text("checksum mismatch").starts_with("Checksum"));
        assert!(install_error_text("???").starts_with("The plugin action failed"));
    }

    #[test]
    fn github_input_takes_the_shapes_the_web_does() {
        assert!(valid_github_input("owner/repo"));
        assert!(valid_github_input("owner/repo@v1.2.0"));
        assert!(valid_github_input("https://github.com/owner/repo"));
        assert!(valid_github_input(
            "https://github.com/owner/repo/releases/download/v1/p.zip"
        ));
        assert!(!valid_github_input("repo"));
        assert!(!valid_github_input("owner/repo@"));
        assert!(!valid_github_input("https://example.com/owner/repo"));
        assert!(!valid_github_input("https://github.com/owner/repo?x=1"));
    }

    #[test]
    fn a_record_names_where_its_versions_came_from() {
        let record: PluginInstallRecord = serde_json::from_value(serde_json::json!({
            "id": "demo",
            "activeVersion": "1.0.0",
            "previousVersion": null,
            "stagedVersion": "1.1.0",
            "versions": [
                {"version": "1.0.0", "source": {"kind": "github", "url": "https://github.com/a/b"}},
                {"version": "1.1.0", "source": {"kind": "local", "path": ""}},
                {"version": "0.9.0", "source": {"kind": "elsewhere"}},
            ],
        }))
        .unwrap();
        assert_eq!(
            record.origin(),
            Some(&PluginInstallSource::Github {
                url: "https://github.com/a/b".into()
            })
        );
        assert_eq!(
            record.source_of("1.1.0"),
            Some(&PluginInstallSource::Local {
                path: String::new()
            })
        );
        assert_eq!(
            record.source_of("0.9.0"),
            Some(&PluginInstallSource::Unknown)
        );
    }
}
