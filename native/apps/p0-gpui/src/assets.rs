//! The app's own images (provider logos, composer glyphs) on top of gpui-kit's Lucide icons.

use std::borrow::Cow;

use gpui_kit::{AssetSource, Result, SharedString};

macro_rules! bundled {
    ($($path:literal),* $(,)?) => {
        &[$(($path, include_bytes!(concat!("../assets/", $path)) as &[u8])),*]
    };
}

/// Provider logos are the web app's (`ProviderInstanceIcon`, the provider packages' `icon`),
/// one file per color scheme with the colors baked in, rendered with `img()`.
const BUNDLED: &[(&str, &[u8])] = bundled![
    "glyphs/dot.svg",
    "glyphs/send.svg",
    "glyphs/snap-shot.svg",
    "glyphs/stop.svg",
    "providers/acpRegistry-dark.svg",
    "providers/acpRegistry-light.svg",
    "providers/anthropic-dark.svg",
    "providers/anthropic-light.svg",
    "providers/antigravity.png",
    "providers/claudeAgent-dark.svg",
    "providers/claudeAgent-light.svg",
    "providers/codex-dark.svg",
    "providers/codex-light.svg",
    "providers/cursor-dark.svg",
    "providers/cursor-light.svg",
    "providers/fx-dark.svg",
    "providers/fx-light.svg",
    "providers/grok-dark.svg",
    "providers/grok-light.svg",
    "providers/kiro-dark.svg",
    "providers/kiro-light.svg",
    "providers/muse-dark.svg",
    "providers/muse-light.svg",
    "providers/ollama-dark.svg",
    "providers/ollama-light.svg",
    "providers/openai-dark.svg",
    "providers/openai-light.svg",
    "providers/opencode-dark.svg",
    "providers/opencode-light.svg",
    "providers/openrouter-dark.svg",
    "providers/openrouter-light.svg",
    "providers/pi-dark.svg",
    "providers/pi-light.svg",
];

pub struct AppAssets;

impl AssetSource for AppAssets {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        match BUNDLED.iter().find(|(p, _)| *p == path) {
            Some((_, bytes)) => Ok(Some(Cow::Borrowed(bytes))),
            None => gpui_kit::assets::AllAssets.load(path),
        }
    }

    fn list(&self, path: &str) -> Result<Vec<SharedString>> {
        let mut out = gpui_kit::assets::AllAssets.list(path)?;
        out.extend(
            BUNDLED
                .iter()
                .filter(|(p, _)| p.starts_with(path))
                .map(|(p, _)| SharedString::from(*p)),
        );
        Ok(out)
    }
}

/// The logo the web app draws for a provider driver, or `None` where it draws initials.
pub fn provider_logo(driver: &str, dark: bool) -> Option<SharedString> {
    let known = [
        "acpRegistry",
        "anthropic",
        "claudeAgent",
        "codex",
        "cursor",
        "fx",
        "grok",
        "kiro",
        "muse",
        "ollama",
        "openai",
        "opencode",
        "openrouter",
        "pi",
    ];
    if driver == "antigravity" {
        return Some("providers/antigravity.png".into());
    }
    known.contains(&driver).then(|| {
        let mode = if dark { "dark" } else { "light" };
        format!("providers/{driver}-{mode}.svg").into()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_provider_logo_is_bundled() {
        for driver in ["codex", "claudeAgent", "acpRegistry", "antigravity", "pi"] {
            for dark in [false, true] {
                let path = provider_logo(driver, dark).unwrap();
                assert!(AppAssets.load(&path).unwrap().is_some(), "{path}");
            }
        }
        assert!(provider_logo("openaiCompatible", false).is_none());
        for icon in ["paperclip", "monitor-up", "triangle-alert"] {
            assert!(
                AppAssets
                    .load(&format!("icons/{icon}.svg"))
                    .unwrap()
                    .is_some(),
                "{icon}"
            );
        }
    }
}
