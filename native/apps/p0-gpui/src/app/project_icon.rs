//! Project icons as the web's `ProjectFavicon` draws them: the user's pick (monogram, emoji or
//! Lucide icon), else the repository's favicon, else a monogram of the name.

use std::collections::HashMap;
use std::sync::Arc;

use gpui_kit::{
    AssetSource as _, Context, Div, FontWeight, Hsla, Image, ImageFormat, ImageSource, ObjectFit,
    ParentElement as _, SharedString, Styled as _, StyledImage as _, div, img, px, rgba, svg,
};
use p0_client::{ConnectionState, EnvKey};
use p0_protocol::{ProjectIcon, ProjectShell};
use p0_theme as tokens;

use super::P0App;
use crate::assets::AppAssets;
use crate::theme::AppPalette;

/// Larger than any real favicon; a bigger file keeps the monogram.
const MAX_ICON_BYTES: usize = 2 * 1024 * 1024;

enum Favicon {
    Loading,
    Ready(Arc<Image>),
    Missing,
}

/// Favicons by workspace root and chosen file, fetched once per run.
#[derive(Default)]
pub(super) struct IconCache(HashMap<IconKey, Favicon>);

type IconKey = (EnvKey, String, Option<String>);

fn key(env: EnvKey, project: &ProjectShell) -> IconKey {
    (
        env,
        project.workspace_root.clone(),
        project.favicon_path.clone(),
    )
}

/// A user's pick replaces the repository's favicon; an unknown kind of pick does not.
fn uses_favicon(project: &ProjectShell) -> bool {
    matches!(project.project_icon, None | Some(ProjectIcon::Unknown))
}

/// The format gpui decodes for a served favicon. It has no AVIF or ICNS decoder.
fn image_format(content_type: &str) -> Option<ImageFormat> {
    let mime = content_type.split(';').next().unwrap_or_default().trim();
    Some(match mime.to_ascii_lowercase().as_str() {
        "image/png" => ImageFormat::Png,
        "image/jpeg" => ImageFormat::Jpeg,
        "image/gif" => ImageFormat::Gif,
        "image/webp" => ImageFormat::Webp,
        "image/svg+xml" => ImageFormat::Svg,
        "image/x-icon" | "image/vnd.microsoft.icon" | "image/ico" => ImageFormat::Ico,
        _ => return None,
    })
}

fn tint(name: &str, dark: bool) -> Hsla {
    let color = tokens::PROJECT_ICON_COLORS
        .iter()
        .find(|c| c.name == name)
        .unwrap_or(&tokens::PROJECT_ICON_COLORS[0]);
    rgba(if dark { color.dark } else { color.light }).into()
}

fn slot(size: f32) -> Div {
    div()
        .flex_none()
        .size(px(size))
        .flex()
        .items_center()
        .justify_center()
}

/// `ProjectMonogram`: up to two characters on a wash of their color.
fn monogram(text: &str, color: Hsla, size: f32) -> Div {
    slot(size)
        .rounded(px(size / 4.0))
        .bg(color.opacity(0.14))
        .text_color(color)
        .text_size(px(size * 0.515625))
        .font_weight(FontWeight::BOLD)
        .child(SharedString::from(text.to_owned()))
}

impl P0App {
    /// Starts fetching the favicon of every listed project that needs one.
    pub(super) fn sync_project_icons(&mut self, cx: &mut Context<Self>) {
        let environments = std::iter::once((EnvKey::Local, &self.shell))
            .filter(|_| matches!(self.bridge.connection_state(), ConnectionState::Connected))
            .chain(
                self.remote_shells
                    .iter()
                    .map(|(env, shell)| (EnvKey::Remote(env.clone()), shell)),
            );
        let wanted: Vec<_> = environments
            .flat_map(|(env, shell)| {
                shell
                    .projects
                    .iter()
                    .filter(|p| uses_favicon(p))
                    .map(move |project| key(env.clone(), project))
            })
            .filter(|key| !self.project_icons.0.contains_key(key))
            .collect();
        for key in wanted {
            self.project_icons.0.insert(key.clone(), Favicon::Loading);
            let fetch = self
                .bridge
                .fetch_project_favicon(&key.0, key.1.clone(), key.2.clone());
            cx.spawn(async move |this, cx| {
                let icon = match fetch.await {
                    Ok(Some((content_type, bytes))) if bytes.len() <= MAX_ICON_BYTES => {
                        match image_format(&content_type) {
                            Some(format) => {
                                Favicon::Ready(Arc::new(Image::from_bytes(format, bytes)))
                            }
                            None => Favicon::Missing,
                        }
                    }
                    Ok(_) => Favicon::Missing,
                    Err(err) => {
                        tracing::debug!(error = %err, "no project favicon");
                        Favicon::Missing
                    }
                };
                this.update(cx, |app, cx| {
                    app.project_icons.0.insert(key, icon);
                    cx.notify();
                })
                .ok();
            })
            .detach();
        }
    }

    pub(super) fn project_icon(
        &self,
        project: &ProjectShell,
        size: f32,
        palette: &AppPalette,
    ) -> Div {
        self.project_icon_in(&EnvKey::Local, project, size, palette)
    }

    pub(super) fn project_icon_in(
        &self,
        env: &EnvKey,
        project: &ProjectShell,
        size: f32,
        palette: &AppPalette,
    ) -> Div {
        let named = || {
            let label = if env.is_local() {
                self.project_label(project)
            } else {
                project.title.clone()
            };
            let (text, color) = tokens::project_identity(&label);
            monogram(&text, tint(color.name, palette.dark), size)
        };
        match &project.project_icon {
            Some(ProjectIcon::Monogram { text, color })
            | Some(ProjectIcon::Lucide {
                color,
                monogram_text: Some(text),
                ..
            }) => monogram(text, tint(color, palette.dark), size),
            Some(ProjectIcon::Emoji { emoji }) => slot(size)
                .text_size(px(size * 0.8))
                .line_height(px(size))
                .child(SharedString::from(emoji.clone())),
            Some(ProjectIcon::Lucide { name, color, .. }) => {
                let path = format!("icons/{name}.svg");
                // A name newer than the bundled icon set keeps the monogram.
                if !matches!(AppAssets.load(&path), Ok(Some(_))) {
                    return named();
                }
                slot(size).child(
                    svg()
                        .path(SharedString::from(path))
                        .size(px(size))
                        .text_color(tint(color, palette.dark)),
                )
            }
            None | Some(ProjectIcon::Unknown) => {
                match self.project_icons.0.get(&key(env.clone(), project)) {
                    Some(Favicon::Ready(image)) => slot(size).child(
                        img(ImageSource::Image(image.clone()))
                            .size(px(size))
                            .rounded(px(size / 4.0))
                            .object_fit(ObjectFit::Contain),
                    ),
                    _ => named(),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn served_favicon_types_decode_or_fall_back() {
        assert_eq!(image_format("image/png"), Some(ImageFormat::Png));
        assert_eq!(
            image_format("image/svg+xml; charset=utf-8"),
            Some(ImageFormat::Svg)
        );
        assert_eq!(image_format("image/x-icon"), Some(ImageFormat::Ico));
        assert_eq!(image_format("image/avif"), None);
        assert_eq!(image_format("text/html"), None);
    }
}
