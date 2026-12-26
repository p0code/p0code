use thiserror::Error;

#[derive(Debug, Error)]
pub enum ClientError {
    #[error("transport error: {0}")]
    Transport(String),

    #[error("authentication error: {0}")]
    Auth(String),

    #[error("rate limited; retry in {}s", retry_after.as_secs())]
    RateLimited { retry_after: std::time::Duration },

    #[error("rpc failure: {0}")]
    RpcFailure(String),

    /// A request or stream the server failed with its own typed error, kept for callers that
    /// tell failures apart.
    #[error("rpc failure: {message}")]
    Rpc {
        message: String,
        error: Option<serde_json::Value>,
    },

    #[error("protocol error: {0}")]
    Protocol(String),

    #[error("p0d process error: {0}")]
    Process(String),

    #[error("request timed out")]
    Timeout,

    #[error("connection closed")]
    Closed,

    /// The address answers as another install than the one the credential belongs to.
    #[error("{message}")]
    EnvironmentMismatch { message: String },

    /// The server and this client cannot speak to each other (protocol versions).
    #[error("{0}")]
    Unsupported(String),

    #[error("not implemented: {0}")]
    Unimplemented(&'static str),

    #[error("http error: {0}")]
    Http(#[from] reqwest::Error),

    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

impl ClientError {
    /// The server itself answered that it refused the request. After any other failure the
    /// request may have taken effect, or may still.
    pub fn is_rejection(&self) -> bool {
        matches!(self, Self::Rpc { error: Some(_), .. })
    }
}
