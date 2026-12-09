use std::sync::atomic::Ordering;

use p0_client::{ClientError, EnvKey, EnvironmentId, RpcClient};
use serde_json::Value;

use super::{AppBridge, sharing};

pub(crate) struct PeerDestination {
    pub id: String,
    pub label: String,
    pub urls: Vec<String>,
}

enum LinkRequest {
    Address {
        url: String,
        code: String,
    },
    Paired {
        client: RpcClient,
        target: PeerDestination,
        back: Option<PeerDestination>,
    },
}

fn link_back_addresses(urls: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut routes = Vec::new();
    for url in urls {
        if url::Url::parse(&url).ok().and_then(|parsed| {
            parsed.host_str().map(|host| {
                matches!(parsed.scheme(), "http" | "https")
                    && parsed.username().is_empty()
                    && parsed.password().is_none()
                    && !crate::preview::policy::is_loopback_host(
                        host.trim_matches(['[', ']']).trim_end_matches('.'),
                    )
            })
        }) == Some(true)
            && !routes.contains(&url)
        {
            routes.push(url);
        }
    }
    routes
}

async fn link_with_code(
    source: &RpcClient,
    destination: &RpcClient,
    target: &PeerDestination,
    access: &str,
) -> Result<(), ClientError> {
    let (url, alternates) = target.urls.split_first().ok_or(ClientError::Closed)?;
    let code = destination.create_link_code(access).await?;
    let answer: Value = source
        .request(
            p0_protocol::RPC_PEER_LINKS_LINK,
            &serde_json::json!({
                "url": url,
                "alternateUrls": alternates,
                "expectedEnvironmentId": target.id,
                "expectedLabel": target.label,
                "pairingCode": code.credential,
                "access": access,
            }),
        )
        .await?;
    if answer["environmentId"].as_str() != Some(&target.id) {
        return Err(ClientError::Protocol(
            "The link returned a different environment.".to_owned(),
        ));
    }
    Ok(())
}

async fn link_back(
    target: &RpcClient,
    local: &RpcClient,
    source: &PeerDestination,
    access: &str,
) -> Result<(), ClientError> {
    let links = target.list_peer_links().await?;
    if links
        .links
        .iter()
        .any(|link| link.environment_id == source.id && link.status != "expired")
    {
        return Ok(());
    }
    link_with_code(target, local, source, access).await
}

impl AppBridge {
    pub fn link_peer(&self, url: String, pairing_code: String, access: String) -> bool {
        self.link_peer_with(
            LinkRequest::Address {
                url,
                code: pairing_code,
            },
            access,
        )
    }

    pub fn link_peer_via(
        &self,
        machine: &EnvironmentId,
        access: String,
        also_link_back: bool,
    ) -> bool {
        let env = EnvKey::Remote(machine.clone());
        let Some(client) = self.client_for("Link environment", &env) else {
            return false;
        };
        let Some(view) = self
            .remote_environments()
            .into_iter()
            .find(|view| &view.id == machine)
        else {
            return false;
        };
        let target = PeerDestination {
            id: machine.to_string(),
            label: view.label,
            urls: vec![view.url],
        };
        let back = also_link_back.then(|| self.peer_link_source()).flatten();
        self.link_peer_with(
            LinkRequest::Paired {
                client,
                target,
                back,
            },
            access,
        )
    }

    pub fn peer_link_source(&self) -> Option<PeerDestination> {
        let config = self.server_config()?;
        let urls = config
            .direct_endpoints
            .iter()
            .map(|endpoint| endpoint.url.clone())
            .chain(config.environment.public_origin.clone())
            .chain(Some(self.server.http_base().to_owned()));
        Some(PeerDestination {
            id: config.environment.environment_id.clone(),
            label: config.environment.label.clone(),
            urls: link_back_addresses(urls),
        })
    }

    fn link_peer_with(&self, request: LinkRequest, access: String) -> bool {
        if self.peer_link_busy.swap(true, Ordering::Relaxed) {
            return false;
        }
        let client = self.client.clone();
        let links = self.peer_links.clone();
        let busy = self.peer_link_busy.clone();
        let done = self.peer_link_done.clone();
        let names = self.peer_link_names.clone();
        let notice = self.notice.clone();
        let changed = self.changed.clone();
        self.rt.spawn(async move {
            let linked = match request {
                LinkRequest::Address { url, code } => {
                    client.link_peer(&url, &code, &access).await.map(|_| None)
                }
                LinkRequest::Paired {
                    client: machine,
                    target,
                    back,
                } => {
                    async {
                        link_with_code(&client, &machine, &target, &access).await?;
                        let back = match back {
                            Some(source) if !source.urls.is_empty() => Some((
                                link_back(&machine, &client, &source, &access).await,
                                source.label.clone(),
                                target.label.clone(),
                            )),
                            _ => None,
                        };
                        Ok(back)
                    }
                    .await
                }
            };
            names.lock().unwrap().asked_at = None;
            match linked {
                Ok(back) => {
                    if let Ok(res) = client.list_peer_links().await {
                        *links.lock().unwrap() = Some(res.links);
                    }
                    done.store(true, Ordering::Relaxed);
                    if let Some((back, source, target)) = back {
                        let message = match back {
                            Ok(()) => format!("Linked {source} and {target} both ways"),
                            Err(_) => format!("Could not link {target} back to {source}"),
                        };
                        *notice.lock().unwrap() = Some(message);
                    }
                }
                Err(err) => {
                    let said = sharing::server_message(&err);
                    *notice.lock().unwrap() = Some(format!("Link environment: {said}"));
                }
            }
            busy.store(false, Ordering::Relaxed);
            changed.notify_one();
        });
        true
    }
}

#[cfg(test)]
mod tests {
    use super::link_back_addresses;

    #[test]
    fn link_back_uses_known_non_loopback_addresses() {
        assert_eq!(
            link_back_addresses(
                [
                    "http://127.0.0.2:3000",
                    "http://localhost.:3000",
                    "http://[::1]:3000",
                    "https://machine.example",
                    "http://192.168.0.2:3000",
                    "https://machine.example",
                ]
                .map(str::to_owned)
            ),
            ["https://machine.example", "http://192.168.0.2:3000"]
        );
    }
}
