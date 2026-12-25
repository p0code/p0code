//! One terminal shown in the drawer: a `terminal.attach` stream that is attached again after
//! every reconnect, and one ordered queue for what the user types into it.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use p0_client::{ClientError, ConnectionState, EnvKey, RpcClient, wait_until_connected};
use p0_terminal::TerminalEngine as _;
use p0_terminal::rpc::{
    TERMINAL_ATTACH, TERMINAL_RESIZE, TERMINAL_WRITE, TERMINAL_WRITE_MAX_LENGTH,
    TerminalAttachInput, TerminalAttachStreamEvent, TerminalResizeInput, TerminalWriteInput,
};
use serde_json::Value;
use tokio::sync::{Notify, mpsc};

use super::{AppBridge, StreamTask};
use crate::terminal::{
    Sessions, SharedTerminal, TerminalLink, TerminalShared, ThreadKey, apply_event, new_shared,
};

const INPUT_QUEUE: usize = 512;
const RETRY_BASE: Duration = Duration::from_millis(250);
const RETRY_MAX: Duration = Duration::from_secs(10);

enum Input {
    Typed(String),
    Mouse(String),
    /// The engine's answer to a terminal query.
    Reply(String),
    Resize(u16, u16),
}

/// Dropping it detaches; the session keeps running on the server.
pub struct AttachedTerminal {
    shared: SharedTerminal,
    input: mpsc::Sender<Input>,
    _task: Option<StreamTask>,
}

impl AttachedTerminal {
    pub fn shared(&self) -> &SharedTerminal {
        &self.shared
    }

    /// Queues typed text. Refused while the drawer shows that the terminal is not attached.
    pub fn write(&self, data: String) {
        if !data.is_empty() {
            self.enqueue(Input::Typed(data));
        }
    }

    pub fn write_mouse(&self, data: String) {
        self.enqueue(Input::Mouse(data));
    }

    fn enqueue(&self, input: Input) {
        let mut term = self.shared.lock().unwrap();
        if term.link.takes_input() {
            term.bottom();
            term.input_lost = self.input.try_send(input).is_err();
        }
    }

    pub fn resize(&self, cols: u16, rows: u16) {
        let mut term = self.shared.lock().unwrap();
        term.clear_selection();
        term.engine.resize(cols, rows);
        // Attaching again sends the size of the moment.
        if term.link.takes_input() {
            let _ = self.input.try_send(Input::Resize(cols, rows));
        }
    }
}

impl AppBridge {
    pub(crate) fn watch_terminals(
        &self,
        thread: &ThreadKey,
        sessions: Arc<Mutex<Sessions>>,
    ) -> Option<StreamTask> {
        let client = self.client_for("Terminal", &thread.0)?;
        let thread_id = thread.1.clone();
        let changed = self.changed.clone();
        let failed = changed.clone();
        let fallback = sessions.clone();
        Some(StreamTask(self.rt.spawn(p0_client::run_durable_stream(
            client,
            "subscribeTerminalMetadata",
            || serde_json::json!({}),
            move |event: Value| {
                let id = |item: &Value| {
                    if item["threadId"] == thread_id {
                        item["terminalId"].as_str().map(str::to_owned)
                    } else {
                        None
                    }
                };
                let mut state = sessions.lock().unwrap();
                match event["type"].as_str() {
                    Some("snapshot") => {
                        // Added to, not replaced: a restarted server lists none of the terminals
                        // that attaching again is about to bring back.
                        let listed = event["terminals"].as_array().into_iter().flatten();
                        state.ids.extend(listed.filter_map(id));
                        state.ready = true;
                        state.unavailable = false;
                    }
                    Some("upsert") => {
                        if !id(&event["terminal"]).is_some_and(|id| state.ids.insert(id)) {
                            return;
                        }
                    }
                    Some("remove") => {
                        if !id(&event).is_some_and(|id| state.ids.remove(&id)) {
                            return;
                        }
                    }
                    _ => return,
                }
                changed.notify_one();
            },
            move |err| {
                if err.is_rejection() {
                    fallback.lock().unwrap().unavailable = true;
                    failed.notify_one();
                }
            },
        ))))
    }

    pub(crate) fn close_terminal(
        &self,
        thread: &ThreadKey,
        id: String,
        sessions: Arc<Mutex<Sessions>>,
    ) {
        let Some(client) = self.client_for("Terminal", &thread.0) else {
            return;
        };
        let input = p0_terminal::rpc::TerminalCloseInput {
            thread_id: thread.1.clone(),
            terminal_id: Some(id.clone()),
            delete_history: Some(true),
        };
        self.run(
            "Terminal",
            async move {
                client
                    .request::<_, Value>(p0_terminal::rpc::TERMINAL_CLOSE, &input)
                    .await
            },
            move |_| {
                let mut sessions = sessions.lock().unwrap();
                if sessions.unavailable {
                    sessions.ids.remove(&id);
                }
            },
        );
    }

    /// Attaches the selected terminal (opening it in `cwd` when it is not running).
    pub fn attach_terminal(
        &self,
        env: &EnvKey,
        thread_id: String,
        terminal_id: String,
        cwd: String,
        (cols, rows): (u16, u16),
    ) -> AttachedTerminal {
        let shared = new_shared(cols, rows);
        let (input, queue) = mpsc::channel(INPUT_QUEUE);
        let Some(client) = self.client_for("Terminal", env) else {
            shared
                .lock()
                .unwrap()
                .end("that environment is not connected".to_owned());
            return AttachedTerminal {
                shared,
                input,
                _task: None,
            };
        };
        if client.connection_state() != ConnectionState::Connected {
            shared.lock().unwrap().link = TerminalLink::Reconnecting;
        }
        let session = Session {
            client,
            thread_id,
            terminal_id,
            cwd,
            shared: shared.clone(),
            replies: input.clone(),
            changed: self.changed.clone(),
        };
        AttachedTerminal {
            shared,
            input,
            _task: Some(StreamTask(self.rt.spawn(session.run(queue)))),
        }
    }
}

struct Session {
    client: RpcClient,
    thread_id: String,
    terminal_id: String,
    cwd: String,
    shared: SharedTerminal,
    replies: mpsc::Sender<Input>,
    changed: Arc<Notify>,
}

impl Session {
    async fn run(self, mut queue: mpsc::Receiver<Input>) {
        let mut failures: u32 = 0;
        loop {
            if !wait_until_connected(&self.client).await {
                self.update(|term| term.end(ClientError::Closed.to_string()));
                return;
            }
            let ended = self.attach(&mut queue).await;
            let was_open = self.shared.lock().unwrap().link == TerminalLink::Open;
            match ended {
                Ok(true) => return self.update(|term| term.link = TerminalLink::Ended),
                Err(err) if err.is_rejection() => {
                    return self.update(|term| term.end(err.to_string()));
                }
                // Keys typed for the screen that was there must not reach what comes next.
                Ok(false) | Err(_) => self.update(|term| {
                    term.link = TerminalLink::Reconnecting;
                    while let Ok(input) = queue.try_recv() {
                        term.input_lost |= matches!(input, Input::Typed(_));
                    }
                }),
            }
            failures = if was_open { 0 } else { failures + 1 };
            let delay = RETRY_BASE.saturating_mul(1 << failures.min(6));
            tokio::time::sleep(delay.min(RETRY_MAX)).await;
        }
    }

    /// One attachment: `true` once the terminal was closed, `false` when only the stream ended.
    async fn attach(&self, queue: &mut mpsc::Receiver<Input>) -> Result<bool, ClientError> {
        let (cols, rows) = self.shared.lock().unwrap().engine.size();
        let input = TerminalAttachInput {
            thread_id: self.thread_id.clone(),
            terminal_id: self.terminal_id.clone(),
            cwd: Some(self.cwd.clone()),
            resume: Some(self.shared.lock().unwrap().link == TerminalLink::Reconnecting),
            cols: Some(cols),
            rows: Some(rows),
            ..TerminalAttachInput::default()
        };
        let mut stream = self
            .client
            .subscribe::<_, TerminalAttachStreamEvent>(TERMINAL_ATTACH, &input)
            .await?;
        let opened = Notify::new();
        let read = async {
            while let Some(event) = stream.recv().await {
                let event = event?;
                let closed = matches!(event, TerminalAttachStreamEvent::Closed { .. });
                let snapshot = matches!(event, TerminalAttachStreamEvent::Snapshot { .. });
                let reply = self.update(|term| {
                    if snapshot {
                        term.link = TerminalLink::Open;
                    }
                    apply_event(term, event)
                });
                if snapshot {
                    opened.notify_one();
                }
                if !reply.is_empty() {
                    let reply = String::from_utf8_lossy(&reply).into_owned();
                    let _ = self.replies.try_send(Input::Reply(reply));
                }
                if closed {
                    return Ok(true);
                }
            }
            Ok(false)
        };
        let typing = AtomicBool::new(false);
        let write = async {
            opened.notified().await;
            self.send(queue, &typing).await
        };
        let ended = tokio::select! {
            ended = read => ended,
            Err(err) = write => Err(err),
        };
        // It may have arrived; the user has to look before typing it again.
        if typing.load(Ordering::Relaxed) {
            self.update(|term| term.input_lost = true);
        }
        ended
    }

    /// Sends the queue in order, joining what was typed during the last round trip. `typing` is
    /// set while typed text is on its way. Ends only with a lost connection.
    async fn send(
        &self,
        queue: &mut mpsc::Receiver<Input>,
        typing: &AtomicBool,
    ) -> Result<(), ClientError> {
        let mut next = None;
        loop {
            let input = match next.take() {
                Some(input) => input,
                None => match queue.recv().await {
                    Some(input) => input,
                    None => return Ok(()),
                },
            };
            let binary = matches!(input, Input::Mouse(_)).then_some(true);
            let (data, reply) = match input {
                Input::Typed(mut data) => {
                    while let Ok(input) = queue.try_recv() {
                        match input {
                            Input::Typed(more)
                                if data.len() + more.len() <= TERMINAL_WRITE_MAX_LENGTH =>
                            {
                                data.push_str(&more);
                            }
                            other => {
                                next = Some(other);
                                break;
                            }
                        }
                    }
                    (data, None)
                }
                Input::Mouse(data) => (data, None),
                Input::Reply(data) => (data, Some(true)),
                Input::Resize(cols, rows) => {
                    let resize = TerminalResizeInput {
                        thread_id: self.thread_id.clone(),
                        terminal_id: self.terminal_id.clone(),
                        cols,
                        rows,
                    };
                    self.request(TERMINAL_RESIZE, &resize).await?;
                    continue;
                }
            };
            let write = TerminalWriteInput {
                thread_id: self.thread_id.clone(),
                terminal_id: self.terminal_id.clone(),
                data,
                reply,
                binary,
            };
            typing.store(
                reply.is_none() || matches!(next, Some(Input::Typed(_))),
                Ordering::Relaxed,
            );
            let written = if write.data.len() > TERMINAL_WRITE_MAX_LENGTH {
                self.send_chunks(&write.data).await?
            } else {
                self.request(TERMINAL_WRITE, &write).await?
            };
            typing.store(matches!(next, Some(Input::Typed(_))), Ordering::Relaxed);
            if !written && reply.is_none() {
                self.update(|term| term.input_lost = true);
            }
        }
    }

    // Like the web input writer, hold the server's paste ownership across RPCs.
    async fn send_chunks(&self, data: &str) -> Result<bool, ClientError> {
        let bracketed = data.starts_with("\x1b[200~") && data.ends_with("\x1b[201~");
        let field = if bracketed {
            "bracketedPaste"
        } else {
            "plainWrite"
        };
        let payload = |chunk: &str, phase: &str| {
            serde_json::json!({
                "threadId":self.thread_id,"terminalId":self.terminal_id,"data":chunk,(field):phase,
            })
        };
        let mut start = 0;
        while start < data.len() {
            let mut end =
                data.floor_char_boundary((start + TERMINAL_WRITE_MAX_LENGTH).min(data.len()));
            if bracketed && end < data.len() {
                end = end.min(data.len() - 6);
            }
            let phase = if start == 0 {
                "start"
            } else if end == data.len() {
                "end"
            } else {
                "continue"
            };
            if !self
                .request(TERMINAL_WRITE, &payload(&data[start..end], phase))
                .await?
            {
                if start != 0 {
                    let abort = payload(if bracketed { "\x1b[201~" } else { "" }, "abort");
                    self.request(TERMINAL_WRITE, &abort).await?;
                }
                return Ok(false);
            }
            start = end;
        }
        Ok(true)
    }

    /// Whether the server took it; an error only when the connection is gone.
    async fn request(&self, tag: &str, input: &impl serde::Serialize) -> Result<bool, ClientError> {
        match self.client.request::<_, Value>(tag, input).await {
            Ok(_) => Ok(true),
            Err(err @ (ClientError::Transport(_) | ClientError::Closed)) => Err(err),
            Err(err) => {
                tracing::warn!(error = %err, "{tag} failed");
                Ok(false)
            }
        }
    }

    fn update<T>(&self, change: impl FnOnce(&mut TerminalShared) -> T) -> T {
        let result = change(&mut self.shared.lock().unwrap());
        self.changed.notify_one();
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terminal::DEFAULT_TERMINAL_ID;
    use futures_util::{SinkExt as _, StreamExt as _};
    use p0_client::{AuthMode, ClientConfig};
    use serde_json::json;
    use tokio::net::{TcpListener, TcpStream};
    use tokio_tungstenite::{WebSocketStream, accept_async, tungstenite::Message};

    struct Server {
        listener: TcpListener,
        socket: WebSocketStream<TcpStream>,
    }

    impl Server {
        async fn accept(&mut self) {
            let (stream, _) = self.listener.accept().await.unwrap();
            self.socket = accept_async(stream).await.unwrap();
        }

        async fn next(&mut self, tag: &str) -> Value {
            let frame = async {
                loop {
                    let Some(Ok(Message::Text(text))) = self.socket.next().await else {
                        panic!("the socket closed before {tag}");
                    };
                    let frame: Value = serde_json::from_str(&text).unwrap();
                    if frame["tag"] == tag {
                        return frame;
                    }
                }
            };
            tokio::time::timeout(Duration::from_secs(5), frame)
                .await
                .unwrap_or_else(|_| panic!("no {tag}"))
        }

        async fn send(&mut self, frame: Value) {
            self.socket
                .send(Message::Text(frame.to_string().into()))
                .await
                .unwrap();
        }

        async fn snapshot(&mut self, attach: &Value, history: &str) {
            self.send(json!({
                "_tag": "Chunk", "requestId": attach["id"],
                "values": [{ "type": "snapshot", "snapshot": {
                    "threadId": "t", "terminalId": DEFAULT_TERMINAL_ID, "cwd": "/w",
                    "worktreePath": null, "status": "running", "pid": 1, "history": history,
                    "exitCode": null, "exitSignal": null, "label": "sh",
                    "updatedAt": "2026-01-01T00:00:00.000Z"
                }}]
            }))
            .await;
        }

        async fn succeed(&mut self, request: &Value) {
            self.send(json!({
                "_tag": "Exit", "requestId": request["id"],
                "exit": { "_tag": "Success", "value": null }
            }))
            .await;
        }
    }

    struct Drawer {
        terminal: AttachedTerminal,
        changed: Arc<Notify>,
    }

    impl Drawer {
        fn term(&self) -> std::sync::MutexGuard<'_, TerminalShared> {
            self.terminal.shared.lock().unwrap()
        }

        async fn until(&self, done: impl Fn(&TerminalShared) -> bool) {
            let wait = async {
                while !done(&self.term()) {
                    self.changed.notified().await;
                }
            };
            tokio::time::timeout(Duration::from_secs(5), wait)
                .await
                .expect("the terminal never got there");
        }

        async fn linked(&self, link: TerminalLink) {
            self.until(|term| term.link == link).await;
        }
    }

    async fn attached() -> (Server, Drawer) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = RpcClient::connect(ClientConfig::new(
            format!("http://{}", listener.local_addr().unwrap()),
            AuthMode::BearerToken("token".to_owned()),
        ));
        let (stream, _) = listener.accept().await.unwrap();
        let socket = accept_async(stream).await.unwrap();
        let shared = new_shared(20, 4);
        let changed = Arc::new(Notify::new());
        let (input, queue) = mpsc::channel(INPUT_QUEUE);
        let session = Session {
            client,
            thread_id: "t".to_owned(),
            terminal_id: DEFAULT_TERMINAL_ID.to_owned(),
            cwd: "/w".to_owned(),
            shared: shared.clone(),
            replies: input.clone(),
            changed: changed.clone(),
        };
        let terminal = AttachedTerminal {
            shared,
            input,
            _task: Some(StreamTask(tokio::spawn(session.run(queue)))),
        };
        (Server { listener, socket }, Drawer { terminal, changed })
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn typed_text_arrives_in_order_and_waits_for_the_first_screen() {
        let (mut server, drawer) = attached().await;
        let attach = server.next(TERMINAL_ATTACH).await;
        let expected: String = (0..300).map(|n| format!("{n},")).collect();
        for n in 0..300 {
            drawer.terminal.write(format!("{n},"));
        }
        server.snapshot(&attach, "$ ").await;
        let mut got = String::new();
        while got.len() < expected.len() {
            let write = server.next(TERMINAL_WRITE).await;
            got.push_str(write["payload"]["data"].as_str().unwrap());
            server.succeed(&write).await;
        }
        assert_eq!(got, expected);
        assert!(!drawer.term().input_lost);
    }

    #[tokio::test]
    async fn long_bracketed_paste_keeps_utf8_and_the_end_marker_intact() {
        let (mut server, drawer) = attached().await;
        let attach = server.next(TERMINAL_ATTACH).await;
        server.snapshot(&attach, "").await;
        let data = format!(
            "\x1b[200~{}界\x1b[201~",
            "x".repeat(TERMINAL_WRITE_MAX_LENGTH - 7)
        );
        drawer.terminal.write(data.clone());
        let mut received = String::new();
        for phase in ["start", "end"] {
            let write = server.next(TERMINAL_WRITE).await;
            let payload = &write["payload"];
            assert_eq!(payload["bracketedPaste"], phase);
            let chunk = payload["data"].as_str().unwrap();
            assert!(chunk.len() <= TERMINAL_WRITE_MAX_LENGTH);
            received.push_str(chunk);
            server.succeed(&write).await;
        }
        assert_eq!(received, data);
    }

    #[tokio::test]
    async fn a_dropped_socket_attaches_again_and_takes_no_input_until_then() {
        let (mut server, drawer) = attached().await;
        let attach = server.next(TERMINAL_ATTACH).await;
        server.snapshot(&attach, "one").await;
        drawer.linked(TerminalLink::Open).await;

        server.socket.close(None).await.unwrap();
        drawer.linked(TerminalLink::Reconnecting).await;
        drawer.terminal.write("refused".to_owned());
        assert!(!drawer.term().input_lost);

        server.accept().await;
        let attach = server.next(TERMINAL_ATTACH).await;
        assert_eq!(attach["payload"]["terminalId"], DEFAULT_TERMINAL_ID);
        assert_eq!(attach["payload"]["resume"], true);
        server.snapshot(&attach, "two").await;
        drawer.linked(TerminalLink::Open).await;
        assert_eq!(drawer.term().engine.snapshot().row_text(0), "two");
        drawer.terminal.write("ls".to_owned());
        let write = server.next(TERMINAL_WRITE).await;
        assert_eq!(write["payload"]["data"], "ls");
    }

    #[tokio::test]
    async fn text_cut_off_by_a_dropped_socket_is_reported_and_not_sent_again() {
        let (mut server, drawer) = attached().await;
        server.next(TERMINAL_ATTACH).await;
        drawer.terminal.write("queued".to_owned());
        server.socket.close(None).await.unwrap();
        drawer.linked(TerminalLink::Reconnecting).await;
        assert!(drawer.term().input_lost);

        server.accept().await;
        let attach = server.next(TERMINAL_ATTACH).await;
        server.snapshot(&attach, "").await;
        drawer.linked(TerminalLink::Open).await;
        drawer.terminal.write("sent".to_owned());
        assert!(!drawer.term().input_lost);
        let write = server.next(TERMINAL_WRITE).await;
        assert_eq!(write["payload"]["data"], "sent");
        server.socket.close(None).await.unwrap();
        drawer.linked(TerminalLink::Reconnecting).await;
        assert!(drawer.term().input_lost);

        server.accept().await;
        let attach = server.next(TERMINAL_ATTACH).await;
        server.snapshot(&attach, "").await;
        drawer.linked(TerminalLink::Open).await;
        drawer.terminal.write("new".to_owned());
        assert!(!drawer.term().input_lost);
        let write = server.next(TERMINAL_WRITE).await;
        assert_eq!(write["payload"]["data"], "new");
    }

    #[tokio::test]
    async fn a_write_the_server_refuses_is_reported_and_the_screen_stays_live() {
        let (mut server, drawer) = attached().await;
        let attach = server.next(TERMINAL_ATTACH).await;
        server.snapshot(&attach, "").await;
        drawer.linked(TerminalLink::Open).await;
        drawer.terminal.write("x".to_owned());
        let write = server.next(TERMINAL_WRITE).await;
        server
            .send(json!({
                "_tag": "Exit", "requestId": write["id"],
                "exit": { "_tag": "Failure", "cause": [
                    { "_tag": "Fail", "error": { "message": "not running" } }
                ]}
            }))
            .await;
        drawer.until(|term| term.input_lost).await;
        server.snapshot(&attach, "still here").await;
        drawer
            .until(|term| term.engine.snapshot().row_text(0) == "still here")
            .await;
        assert_eq!(drawer.term().link, TerminalLink::Open);
    }
}
