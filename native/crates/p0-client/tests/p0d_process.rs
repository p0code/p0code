//! A `p0d` this client spawned stops with its handle; an attached one is left running.
#![cfg(unix)]

use std::io::Write as _;
use std::os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _};
use std::path::{Path, PathBuf};
use std::time::Duration;

use hmac::{Hmac, Mac as _};
use p0_client::{P0dLaunchConfig, P0dProcess};
use sha2::Sha256;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpListener;

/// Answer the two probes the desktop client sends before it attaches over TCP.
async fn healthz(secret: String) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let mut request = [0u8; 1024];
            let Ok(n) = socket.read(&mut request).await else {
                continue;
            };
            let request = String::from_utf8_lossy(&request[..n]);
            let body =
                match request.split_whitespace().nth(1).and_then(|path| {
                    path.strip_prefix("/.well-known/t3/desktop-readiness?challenge=")
                }) {
                    Some(challenge) => {
                        let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
                        mac.update(format!("t3-desktop-readiness:{challenge}").as_bytes());
                        hex::encode(mac.finalize().into_bytes())
                    }
                    None => "ok".to_owned(),
                };
            let response = format!(
                "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = socket.write_all(response.as_bytes()).await;
        }
    });
    port
}

fn healthz_on_socket(path: &Path) {
    let listener = tokio::net::UnixListener::bind(path).unwrap();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut request = [0u8; 1024];
                let _ = socket.read(&mut request).await;
                let _ = socket
                    .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
                    .await;
            });
        }
    });
}

/// A shell script as the p0d binary: it records its PID, optionally reports ready, and waits.
fn fake_p0d(dir: &Path, ready_port: Option<u16>) -> (P0dLaunchConfig, PathBuf) {
    let home = dir.join("userdata");
    std::fs::create_dir_all(&home).unwrap();
    let mut cfg = P0dLaunchConfig::for_home(&home);
    // The fake daemon reports a network port; the socket case has its own test.
    cfg.socket = None;
    let pid_file = dir.join("pid");
    let ready = ready_port.map_or_else(String::new, |port| {
        format!(
            "printf '{{\"pid\":%d,\"port\":{port},\"url\":\"http://127.0.0.1:{port}\"}}' $$ > '{}'",
            cfg.ready_file.display()
        )
    });
    let binary = dir.join("p0d");
    std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .mode(0o755)
        .open(&binary)
        .unwrap()
        .write_all(
            format!(
                "#!/bin/sh\necho $$ > '{}'\n{ready}\nexec sleep 60\n",
                pid_file.display()
            )
            .as_bytes(),
        )
        .unwrap();
    cfg.configured_binary = Some(binary);
    (cfg, pid_file)
}

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("p0d-process-{name}-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Running, as opposed to gone or a zombie waiting to be reaped.
fn running(pid: u32) -> bool {
    let output = std::process::Command::new("ps")
        .args(["-o", "stat=", "-p", &pid.to_string()])
        .output()
        .unwrap();
    let stat = String::from_utf8_lossy(&output.stdout);
    !stat.trim().is_empty() && !stat.trim().starts_with('Z')
}

async fn wait_until_stopped(pid: u32) {
    tokio::time::timeout(Duration::from_secs(10), async {
        while running(pid) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the fake p0d kept running");
}

#[tokio::test]
async fn shutdown_stops_a_spawned_p0d_and_leaves_an_attached_one() {
    let dir = temp_dir("shutdown");
    let home = P0dLaunchConfig::for_home(dir.join("userdata"));
    let secret = p0_client::ensure_desktop_secret_file(&home.secret_file).unwrap();
    let (cfg, _) = fake_p0d(&dir, Some(healthz(secret).await));
    // A healthy listener for another home must not be adopted.
    let foreign = healthz("other home".to_owned()).await;
    std::fs::write(
        &cfg.ready_file,
        format!(r#"{{"pid":777,"port":{foreign},"url":"http://127.0.0.1:{foreign}"}}"#),
    )
    .unwrap();
    let mut spawned = P0dProcess::attach_or_spawn(cfg.clone()).await.unwrap();
    assert!(spawned.spawned());
    let pid = spawned.pid();

    let mut attached = P0dProcess::attach_or_spawn(cfg).await.unwrap();
    assert!(!attached.spawned());
    attached.shutdown().await;
    drop(attached);
    assert!(running(pid));

    spawned.shutdown().await;
    wait_until_stopped(pid).await;
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn a_p0d_on_a_socket_is_reached_without_a_port_or_secret() {
    let dir = temp_dir("sock");
    let (mut cfg, _) = fake_p0d(&dir, None);
    // Short, because a socket address is.
    let socket_dir = PathBuf::from(format!("/tmp/p0s-{}", std::process::id()));
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(&socket_dir)
        .unwrap();
    let socket = socket_dir.join("p0d.sock");
    healthz_on_socket(&socket);
    cfg.socket = Some(socket.clone());
    std::fs::write(
        &cfg.ready_file,
        format!(
            "{{\"pid\":{},\"port\":0,\"url\":\"\",\"socket\":\"{}\"}}",
            std::process::id(),
            socket.display()
        ),
    )
    .unwrap();

    let attached = P0dProcess::attach_or_spawn(cfg).await.unwrap();
    assert!(!attached.spawned());
    assert_eq!(attached.address().socket(), Some(socket.as_path()));
    assert_eq!(attached.bootstrap_secret(), None);
    std::fs::remove_dir_all(socket_dir).unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn abandoning_startup_stops_the_p0d_it_spawned() {
    let dir = temp_dir("abandon");
    let (cfg, pid_file) = fake_p0d(&dir, None);
    let startup = P0dProcess::attach_or_spawn(cfg);
    let started = async {
        loop {
            if let Ok(pid) = std::fs::read_to_string(&pid_file)
                && let Ok(pid) = pid.trim().parse::<u32>()
            {
                break pid;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    // What a quit signal during startup does: the startup future is dropped.
    let pid = tokio::select! {
        _ = startup => panic!("a p0d that never reports ready cannot start"),
        pid = started => pid,
    };
    wait_until_stopped(pid).await;
    std::fs::remove_dir_all(dir).unwrap();
}
