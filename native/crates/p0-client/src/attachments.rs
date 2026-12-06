//! Chat attachment upload, as `apps/web/src/lib/attachmentUploadQueue.ts` does it: ask for a
//! signed upload URL over the socket, then POST the raw bytes there. The signed path is the
//! only credential the upload route takes.

use std::path::Path;

use p0_protocol::{
    AssetResource, AttachmentType, ChatAttachment, CreateAssetUrlInput, CreateAssetUrlResult,
    CreateUploadUrlInput, CreateUploadUrlResult, RPC_ASSETS_CREATE_URL,
    RPC_ATTACHMENTS_CREATE_UPLOAD_URL,
};

use crate::{ClientError, RpcClient, ServerAddress};

/// The MIME type the web app would send for `name`, by extension.
pub fn mime_for_name(name: &str) -> &'static str {
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "pdf" => "application/pdf",
        "json" => "application/json",
        "md" | "markdown" => "text/markdown",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "txt" | "log" | "rs" | "ts" | "tsx" | "js" | "jsx" | "py" | "go" | "toml" | "yaml"
        | "yml" | "sh" | "css" | "sql" | "c" | "h" | "cpp" | "java" | "kt" | "swift" | "rb" => {
            "text/plain"
        }
        _ => "application/octet-stream",
    }
}

/// Uploads `bytes` as `name` and returns the element `message.dispatch` takes.
pub async fn upload_attachment(
    client: &RpcClient,
    server: &ServerAddress,
    name: String,
    mime_type: String,
    bytes: Vec<u8>,
) -> Result<ChatAttachment, ClientError> {
    let kind = AttachmentType::for_mime(&mime_type);
    let size_bytes = bytes.len() as u64;
    if size_bytes == 0 || size_bytes > kind.max_bytes() {
        return Err(ClientError::Protocol(format!(
            "{name} is {size_bytes} bytes; attachments must be 1 to {} bytes",
            kind.max_bytes()
        )));
    }
    let input = CreateUploadUrlInput {
        kind,
        name: name.clone(),
        mime_type: mime_type.clone(),
        size_bytes,
    };
    let target: CreateUploadUrlResult = client
        .request(RPC_ATTACHMENTS_CREATE_UPLOAD_URL, &input)
        .await?;
    let response = server
        .client_builder()
        .build()?
        .post(server.http_url(&target.relative_url))
        .header(reqwest::header::CONTENT_TYPE, &mime_type)
        .body(bytes)
        .send()
        .await?;
    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(ClientError::RpcFailure(format!(
            "attachment upload failed ({status}): {text}"
        )));
    }
    Ok(ChatAttachment {
        kind,
        id: target.attachment_id,
        name,
        mime_type,
        size_bytes,
    })
}

/// Requests a signed inline asset URL for `attachment` and downloads its raw bytes.
pub async fn fetch_attachment_bytes(
    client: &RpcClient,
    server: &ServerAddress,
    attachment: &ChatAttachment,
) -> Result<Vec<u8>, ClientError> {
    let resource = AssetResource::Attachment {
        attachment_id: attachment.id.clone(),
        file_name: (!attachment.name.is_empty()).then(|| attachment.name.clone()),
        mime_type: (!attachment.mime_type.is_empty()).then(|| attachment.mime_type.clone()),
        disposition: Some("inline".to_owned()),
    };
    let target = asset_url(client, resource).await?;
    let (_, bytes) = download(server, &target).await?;
    Ok(bytes)
}

pub async fn fetch_workspace_file(
    client: &RpcClient,
    server: &ServerAddress,
    thread_id: String,
    path: String,
) -> Result<Vec<u8>, ClientError> {
    let target = asset_url(client, AssetResource::WorkspaceFile { thread_id, path }).await?;
    let (_, bytes) = download(server, &target).await?;
    Ok(bytes)
}

/// The last path segment the server signs for a project without a favicon.
const NO_FAVICON: &str = "project-favicon-missing";

/// The favicon of the project at `cwd` with its content type, or `None` when it has none.
pub async fn fetch_project_favicon(
    client: &RpcClient,
    server: &ServerAddress,
    cwd: String,
    path: Option<String>,
) -> Result<Option<(String, Vec<u8>)>, ClientError> {
    let target = asset_url(client, AssetResource::ProjectFavicon { cwd, path }).await?;
    if target.rsplit('/').next() == Some(NO_FAVICON) {
        return Ok(None);
    }
    download(server, &target).await.map(Some)
}

/// Why a public file could not be fetched.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StaticFetchError {
    /// The server answered with this HTTP status.
    Status(u16),
    Transport(String),
}

/// A public file the web bundle serves from the server's root, such as the license manifest.
pub async fn fetch_static_text(
    server: &ServerAddress,
    path: &str,
) -> Result<String, StaticFetchError> {
    let url = server.http_url(path);
    let transport = |err: reqwest::Error| StaticFetchError::Transport(err.to_string());
    let response = server
        .client_builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(transport)?
        .get(url)
        .send()
        .await
        .map_err(transport)?;
    if !response.status().is_success() {
        return Err(StaticFetchError::Status(response.status().as_u16()));
    }
    response.text().await.map_err(transport)
}

/// A signed URL for `resource`, relative to the server.
async fn asset_url(client: &RpcClient, resource: AssetResource) -> Result<String, ClientError> {
    let input = CreateAssetUrlInput { resource };
    let target: CreateAssetUrlResult = client.request(RPC_ASSETS_CREATE_URL, &input).await?;
    Ok(target.relative_url)
}

/// The bytes at a signed asset URL, with the content type the server gave them.
async fn download(
    server: &ServerAddress,
    relative_url: &str,
) -> Result<(String, Vec<u8>), ClientError> {
    let url = server.http_url(relative_url);
    let response = server.client_builder().build()?.get(url).send().await?;
    if !response.status().is_success() {
        let status = response.status();
        return Err(ClientError::RpcFailure(format!(
            "asset fetch failed ({status})"
        )));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    Ok((content_type, response.bytes().await?.to_vec()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mime_by_extension() {
        assert_eq!(mime_for_name("Shot.PNG"), "image/png");
        assert_eq!(mime_for_name("notes.rs"), "text/plain");
        assert_eq!(mime_for_name("blob"), "application/octet-stream");
    }
}
