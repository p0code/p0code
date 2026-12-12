//! Long-lived deploy streams kept off the UI thread: a provider CLI sign-in and deployment logs.
//! Each callback only records what arrived; `changed` wakes the window to repaint.

use p0_protocol::{DeployCliLoginEvent, DeployCliLoginInput, DeployLogsInput};

use super::AppBridge;
use super::StreamTask;
use super::sharing::server_message;

impl AppBridge {
    /// `deploy.cliLogin`: `on_event` runs for each step and `on_error` once if it fails.
    pub fn subscribe_deploy_cli_login(
        &self,
        input: DeployCliLoginInput,
        on_event: impl Fn(DeployCliLoginEvent) + Send + 'static,
        on_error: impl Fn(String) + Send + 'static,
    ) -> StreamTask {
        let client = self.client.clone();
        let changed = self.changed.clone();
        StreamTask(self.rt.spawn(async move {
            match client.deploy_cli_login(&input).await {
                Ok(mut subscription) => {
                    while let Some(event) = subscription.recv().await {
                        match event {
                            Ok(event) => {
                                on_event(event);
                                changed.notify_one();
                            }
                            Err(err) => {
                                on_error(server_message(&err));
                                break;
                            }
                        }
                    }
                }
                Err(err) => on_error(server_message(&err)),
            }
            changed.notify_one();
        }))
    }

    /// `deploy.logs`: `on_line` runs for each line or chunk the provider sends.
    pub fn subscribe_deploy_logs(
        &self,
        input: DeployLogsInput,
        on_line: impl Fn(String) + Send + 'static,
        on_error: impl Fn(String) + Send + 'static,
    ) -> StreamTask {
        let client = self.client.clone();
        let changed = self.changed.clone();
        StreamTask(self.rt.spawn(async move {
            match client.deploy_logs(&input).await {
                Ok(mut subscription) => {
                    while let Some(line) = subscription.recv().await {
                        match line {
                            Ok(line) => {
                                on_line(line);
                                changed.notify_one();
                            }
                            Err(err) => {
                                on_error(server_message(&err));
                                break;
                            }
                        }
                    }
                }
                Err(err) => on_error(server_message(&err)),
            }
            changed.notify_one();
        }))
    }
}
