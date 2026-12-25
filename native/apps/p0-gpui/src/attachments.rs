//! Composer attachments: picked, pasted or dropped files upload as soon as they are added
//! (`attachments.createUploadUrl` plus a POST, as the web app does) and ride on the next send.

use std::collections::HashMap;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash as _, Hasher as _};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AppContext as _, ClipboardEntry, ClipboardItem, Context, Entity, ExternalPaths, Image,
    ImageFormat, InteractiveElement as _, IntoElement, ObjectFit, ParentElement as _,
    PathPromptOptions, SharedString, StatefulInteractiveElement as _, Styled as _,
    StyledImage as _, Subscription, Window, div, img, px,
};
use p0_client::{EnvKey, attachments::mime_for_name};
use p0_protocol::ChatAttachment;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::app::{ComposerKey, P0App};
use crate::theme::AppPalette;
use p0_theme as tokens;

const MAX_CACHED_FEED_IMAGES: usize = 128;

/// `ATTACHMENT_ONLY_BOOTSTRAP_PROMPT`: what a message of files alone says to the agent. It is
/// not the user's text, so it is never shown.
const ATTACHMENT_ONLY_PROMPT: &str = "[User attached one or more files without additional text. Respond using the conversation context and the attached files.]";

pub(crate) fn is_attachment_only_prompt(text: &str) -> bool {
    text == ATTACHMENT_ONLY_PROMPT
}

pub(crate) fn strip_attachment_only_prompt(text: &str) -> &str {
    if is_attachment_only_prompt(text) {
        ""
    } else {
        text
    }
}

/// The server takes no empty message, so one of files alone gets the prompt back.
pub(crate) fn restore_attachment_only_prompt(text: String, has_attachments: bool) -> String {
    if has_attachments && text.trim().is_empty() {
        ATTACHMENT_ONLY_PROMPT.to_owned()
    } else {
        text
    }
}

/// Rewrites the composer's inline references (`[label](t3-context://v1/<kind>/<id>)`), which
/// this client's composer shows as text, given each one's kind and label.
pub(crate) fn map_context_references(
    text: &str,
    mut replace: impl FnMut(&str, &str) -> String,
) -> String {
    const HREF: &str = "](t3-context://v1/";
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(HREF) {
        let target = &rest[at + HREF.len()..];
        let (Some(open), Some(close)) = (rest[..at].rfind('['), target.find(')')) else {
            out.push_str(&rest[..at + HREF.len()]);
            rest = target;
            continue;
        };
        let start = if rest[..open].ends_with('!') {
            open - 1
        } else {
            open
        };
        out.push_str(&rest[..start]);
        let kind = target[..close].split('/').next().unwrap_or_default();
        out.push_str(&replace(kind, &rest[open + 1..at]));
        rest = &target[close + 1..];
    }
    out.push_str(rest);
    out
}

#[derive(Clone)]
pub enum FeedImageState {
    Loading,
    Ready(Arc<Image>),
    Failed,
}

#[derive(Default)]
pub struct AttachmentImageCache {
    entries: HashMap<String, FeedImageState>,
}

impl AttachmentImageCache {
    pub fn signature_for(&self, attachments: &[ChatAttachment]) -> u64 {
        let mut h = DefaultHasher::new();
        for att in attachments {
            att.id.hash(&mut h);
            let tag: u8 = match self.entries.get(&att.id) {
                None => 0,
                Some(FeedImageState::Loading) => 1,
                Some(FeedImageState::Ready(_)) => 2,
                Some(FeedImageState::Failed) => 3,
            };
            tag.hash(&mut h);
        }
        h.finish()
    }
}

pub(crate) fn image_format_for_mime(mime_type: &str, name: &str) -> Option<ImageFormat> {
    let normalized = mime_type.trim().to_ascii_lowercase();
    let mime = if normalized.starts_with("image/") {
        normalized.as_str()
    } else {
        mime_for_name(name)
    };
    match mime {
        "image/png" => Some(ImageFormat::Png),
        "image/jpeg" | "image/jpg" => Some(ImageFormat::Jpeg),
        "image/gif" => Some(ImageFormat::Gif),
        "image/webp" => Some(ImageFormat::Webp),
        "image/svg+xml" => Some(ImageFormat::Svg),
        _ => None,
    }
}

pub(crate) fn file_badge(name: &str, mime_type: &str) -> String {
    if let Some(ext) = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::trim)
        .filter(|e| !e.is_empty() && e.len() <= 5 && e.is_ascii())
    {
        return ext.to_ascii_uppercase();
    }
    if mime_type.starts_with("image/") {
        "IMG".to_owned()
    } else if mime_type.starts_with("text/") {
        "TXT".to_owned()
    } else {
        "FILE".to_owned()
    }
}

enum Upload {
    Uploading,
    Ready(ChatAttachment),
    Failed(String),
}

enum Preview {
    Path(PathBuf),
    Image(Arc<Image>),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct DraftFile {
    pub id: Uuid,
    name: String,
    mime: String,
    size: u64,
}

struct Pending {
    id: Uuid,
    file: Option<DraftFile>,
    name: String,
    size: String,
    preview: Option<Preview>,
    upload: Upload,
}

#[derive(Default)]
pub struct AttachmentTray {
    items: Vec<Pending>,
    path_input: Option<(Entity<InputState>, Subscription)>,
}

impl AttachmentTray {
    pub(crate) fn files(&self) -> Vec<DraftFile> {
        self.items
            .iter()
            .filter_map(|item| item.file.clone())
            .collect()
    }

    /// Shows `file`; it joins the saved draft once it is on disk ([`Self::written`]).
    fn queue(&mut self, file: &DraftFile, preview: Option<Preview>) -> Uuid {
        let id = Uuid::new_v4();
        self.items.push(Pending {
            id,
            name: file.name.clone(),
            size: human_size(file.size),
            preview,
            file: None,
            upload: Upload::Uploading,
        });
        id
    }

    /// `false` when the item is gone, so its file has no owner.
    fn written(&mut self, id: Uuid, file: &DraftFile) -> bool {
        let item = self.items.iter_mut().find(|item| item.id == id);
        item.map(|item| item.file = Some(file.clone())).is_some()
    }

    pub(crate) fn has(&self, id: Uuid) -> bool {
        self.items.iter().any(|item| item.id == id)
    }

    pub(crate) fn has_items(&self) -> bool {
        !self.items.is_empty()
    }

    pub(crate) fn close_path_input(&mut self) {
        self.path_input = None;
    }

    pub fn blocks_send(&self) -> bool {
        self.items
            .iter()
            .any(|p| !matches!(p.upload, Upload::Ready(_)))
    }

    /// The uploaded attachments as `message.dispatch` takes them.
    pub fn ready(&self) -> Vec<Value> {
        self.items
            .iter()
            .filter_map(|p| match &p.upload {
                Upload::Ready(a) => serde_json::to_value(a).ok(),
                _ => None,
            })
            .collect()
    }

    pub fn clear(&mut self) {
        self.items.clear();
    }
}

fn write_draft_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    std::fs::create_dir_all(path.parent().expect("attachment directory"))?;
    let mut options = std::fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    std::io::Write::write_all(&mut options.open(path)?, bytes)
}

pub(crate) fn human_size(bytes: u64) -> String {
    match bytes {
        b if b >= 1024 * 1024 => format!("{:.1} MB", b as f64 / (1024.0 * 1024.0)),
        b if b >= 1024 => format!("{} KB", b.div_ceil(1024)),
        b => format!("{b} B"),
    }
}

impl P0App {
    /// Returns the cached decoded image for a sent feed attachment, kicking off a fetch once.
    pub(crate) fn feed_image_for(
        &mut self,
        attachment: &ChatAttachment,
        cx: &mut Context<Self>,
    ) -> FeedImageState {
        if let Some(state) = self.attachment_images.entries.get(&attachment.id) {
            return state.clone();
        }
        let Some(format) = image_format_for_mime(&attachment.mime_type, &attachment.name) else {
            self.attachment_images
                .entries
                .insert(attachment.id.clone(), FeedImageState::Failed);
            return FeedImageState::Failed;
        };
        if self.attachment_images.entries.len() >= MAX_CACHED_FEED_IMAGES {
            self.attachment_images.entries.clear();
        }
        let id = attachment.id.clone();
        self.attachment_images
            .entries
            .insert(id.clone(), FeedImageState::Loading);
        let fetch = self
            .bridge
            .fetch_attachment_bytes(&self.selected_env, attachment.clone());
        cx.spawn(async move |this, cx| {
            let result = fetch.await;
            this.update(cx, |app, cx| {
                let next = match result {
                    Ok(bytes) if !bytes.is_empty() => {
                        FeedImageState::Ready(Arc::new(Image::from_bytes(format, bytes)))
                    }
                    _ => FeedImageState::Failed,
                };
                app.attachment_images.entries.insert(id, next);
                app.sync_feed(cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
        FeedImageState::Loading
    }

    /// Puts a copy of a sent attachment in a draft of the open thread.
    pub(crate) fn add_attachment_bytes(
        &mut self,
        key: &ComposerKey,
        attachment: &ChatAttachment,
        bytes: Vec<u8>,
        cx: &mut Context<Self>,
    ) {
        let preview = image_format_for_mime(&attachment.mime_type, &attachment.name)
            .map(|format| Preview::Image(Arc::new(Image::from_bytes(format, bytes.clone()))));
        self.open_tray(key, cx);
        self.add_attachment_to(
            key.clone(),
            attachment.name.clone(),
            attachment.mime_type.clone(),
            bytes,
            preview,
            cx,
        );
    }

    fn add_attachment(
        &mut self,
        name: String,
        mime: String,
        bytes: Vec<u8>,
        preview: Option<Preview>,
        cx: &mut Context<Self>,
    ) {
        if self.is_launching() {
            return;
        }
        if let Some(key) = self.composer_key() {
            self.add_attachment_to(key, name, mime, bytes, preview, cx);
        }
    }

    fn add_attachment_to(
        &mut self,
        key: ComposerKey,
        name: String,
        mime: String,
        bytes: Vec<u8>,
        preview: Option<Preview>,
        cx: &mut Context<Self>,
    ) {
        let size = bytes.len() as u64;
        let max = p0_protocol::AttachmentType::for_mime(&mime).max_bytes();
        if size == 0 || size > max {
            self.bridge.set_notice(format!(
                "{name} is {size} bytes. Attachments must be 1 to {max} bytes."
            ));
            return;
        }
        let file = DraftFile {
            id: Uuid::new_v4(),
            name,
            mime,
            size,
        };
        let env = self.composer_env().clone();
        let Some(tray) = self.attachment_tray_for(&key) else {
            return;
        };
        let id = tray.queue(&file, preview);
        cx.notify();
        let path = self.attachment_path(file.id);
        let write = cx.background_executor().spawn({
            let path = path.clone();
            async move { write_draft_file(&path, &bytes).map(|()| bytes) }
        });
        cx.spawn(async move |this, cx| {
            let written = write.await;
            this.update(cx, |app, cx| {
                let key = app.attachment_owner(id).unwrap_or(key);
                let tray = app.attachment_tray_for(&key);
                match written {
                    Ok(bytes) if tray.is_some_and(|tray| tray.written(id, &file)) => {
                        app.save_draft_files(&key, cx);
                        app.upload_draft_file(key, env, id, file, bytes, cx);
                    }
                    // Removed, sent or discarded meanwhile.
                    Ok(_) => {
                        let _ = std::fs::remove_file(path);
                    }
                    Err(error) => {
                        let _ = std::fs::remove_file(path);
                        if let Some(tray) = app.attachment_tray_for(&key) {
                            tray.items.retain(|item| item.id != id);
                        }
                        app.bridge.set_notice(error.to_string());
                        cx.notify();
                    }
                }
            })
            .ok();
        })
        .detach();
    }

    fn queue_draft_file(
        &mut self,
        key: &ComposerKey,
        file: DraftFile,
        preview: Option<Preview>,
    ) -> Option<Uuid> {
        let tray = self.attachment_tray_for(key)?;
        let id = tray.queue(&file, preview);
        tray.written(id, &file);
        Some(id)
    }

    fn upload_draft_file(
        &mut self,
        key: ComposerKey,
        env: EnvKey,
        id: Uuid,
        file: DraftFile,
        bytes: Vec<u8>,
        cx: &mut Context<Self>,
    ) {
        let upload = self
            .bridge
            .upload_attachment(&env, file.name, file.mime, bytes);
        cx.spawn(async move |this, cx| {
            let result = upload.await;
            this.update(cx, |app, cx| {
                let key = app.attachment_owner(id).unwrap_or(key);
                if let Some(p) = app
                    .attachment_tray_for(&key)
                    .and_then(|tray| tray.items.iter_mut().find(|p| p.id == id))
                {
                    p.upload = match result {
                        Ok(a) => Upload::Ready(a),
                        Err(err) => Upload::Failed(err),
                    };
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    pub(crate) fn restore_attachment(
        &mut self,
        key: ComposerKey,
        env: EnvKey,
        file: DraftFile,
        cx: &mut Context<Self>,
    ) {
        let path = self.attachment_path(file.id);
        let preview = file
            .mime
            .starts_with("image/")
            .then(|| Preview::Path(path.clone()));
        let Some(id) = self.queue_draft_file(&key, file.clone(), preview) else {
            return;
        };
        let read = cx
            .background_executor()
            .spawn(async move { std::fs::read(path) });
        cx.spawn(async move |this, cx| {
            let result = read.await;
            this.update(cx, |app, cx| {
                let key = app.attachment_owner(id).unwrap_or(key);
                let Some(item) = app
                    .attachment_tray_for(&key)
                    .and_then(|tray| tray.items.iter_mut().find(|p| p.id == id))
                else {
                    return;
                };
                match result {
                    Ok(bytes) => app.upload_draft_file(key, env, id, file, bytes, cx),
                    Err(error) => {
                        item.upload = Upload::Failed(error.to_string());
                        cx.notify();
                    }
                }
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn attach_paths(&mut self, paths: Vec<PathBuf>, cx: &mut Context<Self>) {
        let Some(key) = self.composer_key() else {
            return;
        };
        for path in paths {
            let read_path = path.clone();
            let key = key.clone();
            let read = cx
                .background_executor()
                .spawn(async move { std::fs::read(&read_path) });
            cx.spawn(async move |this, cx| {
                let bytes = read.await;
                this.update(cx, |app, cx| {
                    if app.composer_key().as_ref() != Some(&key) {
                        return;
                    }
                    let name = path
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| path.display().to_string());
                    match bytes {
                        Ok(bytes) => {
                            let mime = mime_for_name(&name).to_owned();
                            let preview = mime.starts_with("image/").then_some(Preview::Path(path));
                            app.add_attachment(name, mime, bytes, preview, cx);
                        }
                        Err(err) => app.bridge.set_notice(err.to_string()),
                    }
                })
                .ok();
            })
            .detach();
        }
    }

    /// Takes pasted images and copied files; text falls through to the composer.
    pub(crate) fn paste_attachments(
        &mut self,
        item: &ClipboardItem,
        cx: &mut Context<Self>,
    ) -> bool {
        let mut consumed = false;
        for entry in item.entries() {
            match entry {
                ClipboardEntry::Image(image) => {
                    let name = format!("pasted-image.{}", image.format.extension());
                    let image = Arc::new(image.clone());
                    self.add_attachment(
                        name,
                        image.format.mime_type().to_owned(),
                        image.bytes.clone(),
                        Some(Preview::Image(image)),
                        cx,
                    );
                    consumed = true;
                }
                ClipboardEntry::ExternalPaths(paths) => {
                    self.attach_paths(paths.paths().to_vec(), cx);
                    consumed = true;
                }
                ClipboardEntry::String(_) => {}
            }
        }
        consumed
    }

    pub(crate) fn drop_attachments(&mut self, paths: &ExternalPaths, cx: &mut Context<Self>) {
        self.attach_paths(paths.paths().to_vec(), cx);
    }

    /// The system file picker; where none answers (no portal), a path field instead.
    pub(crate) fn pick_attachments(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let picked = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: None,
        });
        let window_handle = window.window_handle();
        cx.spawn(async move |this, cx| {
            let result = picked.await;
            cx.update_window(window_handle, |_, window, cx| {
                this.update(cx, |app, cx| match result {
                    Ok(Ok(Some(paths))) => app.attach_paths(paths, cx),
                    Ok(Ok(None)) => {}
                    _ => app.open_attachment_path_input(window, cx),
                })
                .ok();
            })
            .ok();
        })
        .detach();
    }

    fn open_attachment_path_input(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let input = cx.new(|cx| {
            InputState::new(window, cx).placeholder(self.i18n.tr("Path to a file").to_owned())
        });
        let sub = cx.subscribe_in(
            &input,
            window,
            |this, input, event: &InputEvent, window, cx| {
                if let InputEvent::PressEnter { .. } = event {
                    let raw = input.read(cx).value().trim().to_owned();
                    if !raw.is_empty() {
                        let path = match raw.strip_prefix("~/") {
                            Some(rest) => dirs::home_dir().unwrap_or_default().join(rest),
                            None => PathBuf::from(raw),
                        };
                        this.attach_paths(vec![path], cx);
                    }
                    this.attachments.path_input = None;
                    this.focus_composer_input(window, cx);
                }
            },
        );
        input.update(cx, |state, cx| state.focus(window, cx));
        self.attachments.path_input = Some((input, sub));
        cx.notify();
    }

    pub(crate) fn focus_composer_input(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let handle = gpui_kit::Focusable::focus_handle(self.composer_input(), cx);
        window.focus(&handle, cx);
        cx.notify();
    }

    pub(crate) fn render_attachment_tray(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Option<impl IntoElement> {
        let tray = &self.attachments;
        if tray.items.is_empty() && tray.path_input.is_none() {
            return None;
        }
        // Images are 64px tiles over the prompt (`h-16 w-16 rounded-lg border-border/80`); other
        // files read as small chips under them.
        let mut tiles = div().flex().flex_wrap().gap(px(8.0));
        let mut chips = div().flex().flex_wrap().items_center().gap(px(8.0));
        let (mut has_tiles, mut has_chips) = (false, false);
        for item in &tray.items {
            let id = item.id;
            let failed = matches!(item.upload, Upload::Failed(_));
            let status = match &item.upload {
                Upload::Uploading => Some(self.i18n.tr("Uploading…").to_owned()),
                Upload::Ready(_) => None,
                Upload::Failed(err) => Some(err.clone()),
            };
            let remove = div()
                .id(SharedString::from(format!("attachment-remove-{id}")))
                .flex_none()
                .cursor_pointer()
                .on_click(cx.listener(move |this, _, _, cx| {
                    if this.is_launching() {
                        return;
                    }
                    let removed = this.attachments.items.extract_if(.., |p| p.id == id);
                    let file = removed.filter_map(|p| p.file).next();
                    this.save_composer_draft(cx);
                    if let Some(file) = file {
                        let _ = std::fs::remove_file(this.attachment_path(file.id));
                    }
                    cx.notify();
                }));
            let tile_image = match &item.preview {
                Some(Preview::Path(path)) => Some(img(path.clone())),
                Some(Preview::Image(image)) => Some(img(image.clone())),
                None => None,
            };
            if let Some(image) = tile_image {
                has_tiles = true;
                tiles = tiles.child(
                    div()
                        .id(SharedString::from(format!("attachment-{id}")))
                        .relative()
                        .flex_none()
                        .size(px(64.0))
                        .overflow_hidden()
                        .rounded(px(tokens::RADIUS_LG))
                        .border_1()
                        .border_color(if failed {
                            palette.error
                        } else {
                            palette.border.opacity(0.8)
                        })
                        .bg(palette.background)
                        .when(status.is_some() && !failed, |d| d.opacity(0.6))
                        .child(image.size_full().object_fit(ObjectFit::Cover))
                        .child(
                            remove
                                .absolute()
                                .top(px(4.0))
                                .right(px(4.0))
                                .size(px(24.0))
                                .flex()
                                .items_center()
                                .justify_center()
                                .rounded(px(tokens::RADIUS_LG))
                                .bg(gpui_kit::black().opacity(0.66))
                                .hover(|s| s.bg(gpui_kit::black().opacity(0.8)))
                                .child(crate::composer::icon(
                                    "icons/x.svg",
                                    14.0,
                                    gpui_kit::white(),
                                )),
                        ),
                );
                continue;
            }
            has_chips = true;
            let color = if failed {
                palette.error
            } else {
                palette.foreground
            };
            chips =
                chips.child(
                    div()
                        .id(SharedString::from(format!("attachment-{id}")))
                        .flex()
                        .items_center()
                        .gap(px(4.0))
                        .max_w(px(320.0))
                        .h(px(24.0))
                        .px(px(6.0))
                        .rounded(px(tokens::RADIUS_MD))
                        .bg(palette.foreground.opacity(0.05))
                        .text_size(px(tokens::TEXT_SM.size))
                        .text_color(color)
                        .child(crate::composer::icon(
                            "icons/file-text.svg",
                            14.0,
                            palette.muted_foreground,
                        ))
                        .child(div().min_w_0().truncate().child(SharedString::from(
                            match &status {
                                Some(s) if failed => format!("{} — {s}", item.name),
                                Some(s) => format!("{} · {s}", item.name),
                                None => item.name.clone(),
                            },
                        )))
                        .when(!item.size.is_empty() && status.is_none(), |d| {
                            d.child(
                                div()
                                    .flex_none()
                                    .text_size(px(tokens::TEXT_X3XS.size))
                                    .text_color(color)
                                    .child(SharedString::from(item.size.to_uppercase())),
                            )
                        })
                        .child(remove.ml(px(2.0)).child(crate::composer::icon(
                            "icons/x.svg",
                            12.0,
                            palette.muted_foreground,
                        ))),
                );
        }
        let mut row = div().flex().flex_col().gap(px(8.0));
        if has_tiles {
            row = row.child(tiles);
        }
        if has_chips {
            row = row.child(chips);
        }
        let mut col = div().flex().flex_col().gap(px(8.0)).child(row);
        if let Some((input, _)) = &tray.path_input {
            col = col.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .child(div().flex_1().child(Input::new(input)))
                    .child(
                        div()
                            .id("attachment-path-cancel")
                            .cursor_pointer()
                            .text_xs()
                            .text_color(palette.muted_foreground)
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.attachments.path_input = None;
                                this.focus_composer_input(window, cx);
                            }))
                            .child("✕"),
                    ),
            );
        }
        Some(col)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_read_like_the_web_app() {
        assert_eq!(human_size(12), "12 B");
        assert_eq!(human_size(1500), "2 KB");
        assert_eq!(human_size(3 * 1024 * 1024), "3.0 MB");
    }

    #[test]
    fn a_file_joins_the_saved_draft_once_it_is_on_disk() {
        let file = DraftFile {
            id: Uuid::new_v4(),
            name: "a.txt".into(),
            mime: "text/plain".into(),
            size: 1,
        };
        let mut tray = AttachmentTray::default();
        let id = tray.queue(&file, None);
        assert!(tray.has_items() && tray.blocks_send());
        assert!(tray.files().is_empty());
        assert!(tray.written(id, &file));
        assert_eq!(tray.files(), std::slice::from_ref(&file));

        let removed = tray.queue(&file, None);
        tray.items.retain(|item| item.id != removed);
        assert!(!tray.written(removed, &file), "nobody owns the file now");
    }

    #[test]
    fn resolves_image_format_and_file_badges() {
        assert_eq!(
            image_format_for_mime("image/png", "shot.png"),
            Some(ImageFormat::Png)
        );
        assert_eq!(
            image_format_for_mime("image/jpeg", "photo.jpg"),
            Some(ImageFormat::Jpeg)
        );
        assert_eq!(
            image_format_for_mime("application/octet-stream", "shot.webp"),
            Some(ImageFormat::Webp)
        );
        assert_eq!(image_format_for_mime("application/pdf", "doc.pdf"), None);
        assert_eq!(file_badge("report.pdf", "application/pdf"), "PDF");
        assert_eq!(file_badge("README", "text/plain"), "TXT");
        assert_eq!(file_badge("blob", "application/octet-stream"), "FILE");
    }
}
