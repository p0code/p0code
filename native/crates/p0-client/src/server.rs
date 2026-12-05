//! Where the server is: an HTTP base URL, or a filesystem socket that only its owner can open.

use std::fmt;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServerAddress {
    Url(String),
    /// A `p0d --socket` file. Opening it is the sign-in, so no token goes over it. Unix only.
    Socket(PathBuf),
}

impl ServerAddress {
    /// The base for request URLs. Over a socket the host name is a placeholder.
    pub fn http_base(&self) -> &str {
        match self {
            Self::Url(url) => url,
            Self::Socket(_) => "http://localhost",
        }
    }

    /// `path` (with its leading slash, or without) on this server.
    pub fn http_url(&self, path: &str) -> String {
        format!(
            "{}/{}",
            self.http_base().trim_end_matches('/'),
            path.trim_start_matches('/')
        )
    }

    pub fn socket(&self) -> Option<&Path> {
        match self {
            Self::Url(_) => None,
            Self::Socket(path) => Some(path),
        }
    }

    /// An HTTP client builder that reaches this server.
    pub fn client_builder(&self) -> reqwest::ClientBuilder {
        // A redirect must not carry the session to another address.
        let builder = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none());
        #[cfg(unix)]
        if let Self::Socket(path) = self {
            return builder.unix_socket(path.as_path());
        }
        builder
    }
}

impl fmt::Display for ServerAddress {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Url(url) => f.write_str(url),
            Self::Socket(path) => write!(f, "{}", path.display()),
        }
    }
}

impl From<String> for ServerAddress {
    fn from(url: String) -> Self {
        Self::Url(url)
    }
}

impl From<&str> for ServerAddress {
    fn from(url: &str) -> Self {
        Self::Url(url.to_owned())
    }
}

impl From<&String> for ServerAddress {
    fn from(url: &String) -> Self {
        Self::Url(url.clone())
    }
}
