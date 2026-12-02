use serde_json::{Value, json};
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::thread;
use std::time::{Duration, Instant};

fn temp_home(test: &str) -> PathBuf {
    let home = std::env::temp_dir().join(format!("primum ç home {test} {}", std::process::id()));
    let _ = fs::remove_dir_all(&home);
    fs::create_dir_all(&home).unwrap();
    home
}

fn write_run_file(home: &Path, port: u16, token: &str) {
    let run = json!({ "version": 1, "pid": 1, "port": port, "token": token, "startedAt": "2026-12-01T00:00:00.000Z" });
    fs::write(home.join("run.json"), run.to_string()).unwrap();
}

fn primum(home: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_primum"));
    command
        .args(args)
        .current_dir(home)
        .env("PRIMUM_HOME", home)
        .env_remove("PRIMUM_THREAD_TOKEN");
    command
}

fn closed_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn fake_server(reply: Value) -> (u16, thread::JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut raw = Vec::new();
        let mut buffer = [0u8; 4096];
        loop {
            let read = stream.read(&mut buffer).unwrap();
            raw.extend_from_slice(&buffer[..read]);
            let text = String::from_utf8_lossy(&raw).into_owned();
            if let Some(split) = text.find("\r\n\r\n") {
                let length: usize = text
                    .lines()
                    .find_map(|line| line.strip_prefix("Content-Length: "))
                    .map(|value| value.trim().parse().unwrap())
                    .unwrap_or(0);
                if raw.len() >= split + 4 + length || read == 0 {
                    break;
                }
            }
        }
        let body = reply.to_string();
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        stream.write_all(response.as_bytes()).unwrap();
        String::from_utf8(raw).unwrap()
    });
    (port, handle)
}

fn text(output: &Output) -> (String, String) {
    (
        String::from_utf8(output.stdout.clone()).unwrap(),
        String::from_utf8(output.stderr.clone()).unwrap(),
    )
}

#[test]
fn sends_argv_and_cwd_with_the_run_file_token_and_prints_the_reply() {
    let home = temp_home("reads");
    let (port, server) =
        fake_server(json!({ "stdout": "out ç\n", "stderr": "err\n", "exitCode": 2 }));
    write_run_file(&home, port, "abc123");

    let output = primum(&home, &["project", "add", "my repo"])
        .env("PRIMUM_THREAD_TOKEN", "c0ffee")
        .output()
        .unwrap();

    assert_eq!(text(&output), ("out ç\n".to_owned(), "err\n".to_owned()));
    assert_eq!(output.status.code(), Some(2));
    let request = server.join().unwrap();
    assert!(request.starts_with("POST /cli HTTP/1.1\r\n"));
    assert!(request.contains("\r\nAuthorization: Bearer abc123\r\n"));
    assert!(request.contains("\r\nX-Primum-Thread-Token: c0ffee\r\n"));
    let body: Value = serde_json::from_str(request.split("\r\n\r\n").nth(1).unwrap()).unwrap();
    assert_eq!(body["argv"], json!(["project", "add", "my repo"]));
    assert!(
        body["cwd"]
            .as_str()
            .unwrap()
            .ends_with(home.file_name().unwrap().to_str().unwrap())
    );
    fs::remove_dir_all(&home).unwrap();
}

#[test]
fn retries_once_when_the_run_file_changes_to_a_restarted_server() {
    let home = temp_home("retries");
    write_run_file(&home, closed_port(), "dead00");

    let child = primum(&home, &["project", "list"])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    thread::sleep(Duration::from_millis(500));
    let (port, server) =
        fake_server(json!({ "stdout": "restarted\n", "stderr": "", "exitCode": 0 }));
    write_run_file(&home, port, "beef01");
    let output = child.wait_with_output().unwrap();

    assert_eq!(text(&output), ("restarted\n".to_owned(), String::new()));
    assert_eq!(output.status.code(), Some(0));
    let request = server.join().unwrap();
    assert!(request.contains("Authorization: Bearer beef01"));
    fs::remove_dir_all(&home).unwrap();
}

#[test]
fn a_thread_token_that_is_no_token_fails_at_once_and_calls_nothing() {
    let home = temp_home("bad-token");
    let too_long = "a".repeat(129);

    for token in ["zz", "ab ", too_long.as_str(), "not hex\r\nX: 1"] {
        let output = primum(&home, &["project", "list"])
            .env("PRIMUM_THREAD_TOKEN", token)
            .output()
            .unwrap();

        assert_eq!(output.status.code(), Some(1), "{token:?}");
        assert_eq!(
            text(&output),
            (
                String::new(),
                "Primum does not know the thread token of this terminal (PRIMUM_THREAD_TOKEN): it is not a token Primum gives.\n".to_owned()
            ),
            "{token:?}"
        );
    }
    assert!(!home.join("logs").exists());
    fs::remove_dir_all(&home).unwrap();
}

#[test]
fn an_empty_thread_token_counts_as_unset() {
    let home = temp_home("empty-token");
    let (port, server) = fake_server(json!({ "stdout": "listed\n", "stderr": "", "exitCode": 0 }));
    write_run_file(&home, port, "abc123");

    let output = primum(&home, &["project", "list"])
        .env("PRIMUM_THREAD_TOKEN", "")
        .output()
        .unwrap();

    assert_eq!(text(&output), ("listed\n".to_owned(), String::new()));
    assert_eq!(output.status.code(), Some(0));
    assert!(!server.join().unwrap().contains("X-Primum-Thread-Token"));
    fs::remove_dir_all(&home).unwrap();
}

#[test]
fn version_prints_the_version_with_no_server() {
    let home = temp_home("version");

    let output = primum(&home, &["--version"]).output().unwrap();

    assert_eq!(
        text(&output),
        (
            format!("primum {}\n", env!("CARGO_PKG_VERSION")),
            String::new()
        )
    );
    assert_eq!(output.status.code(), Some(0));
    assert!(!home.join("logs").exists());
    fs::remove_dir_all(&home).unwrap();
}

#[test]
fn logs_one_line_and_exits_3_when_no_server_answers() {
    let home = temp_home("unreachable");
    let started = Instant::now();

    let output = primum(&home, &["project", "add", "secret-folder"])
        .output()
        .unwrap();

    assert_eq!(output.status.code(), Some(3));
    assert_eq!(
        text(&output),
        (
            String::new(),
            "Primum is not running. Open Primum, then run this again.\n".to_owned()
        )
    );
    assert!(started.elapsed() >= Duration::from_millis(2_800));
    let logs: Vec<PathBuf> = fs::read_dir(home.join("logs"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    assert_eq!(logs.len(), 1);
    let name = logs[0].file_name().unwrap().to_str().unwrap().to_owned();
    assert!(
        name.starts_with("primum-") && name.ends_with(".jsonl"),
        "{name}"
    );
    let content = fs::read_to_string(&logs[0]).unwrap();
    assert_eq!(content.lines().count(), 1);
    let line: Value = serde_json::from_str(content.trim()).unwrap();
    assert_eq!(line["event"], "server-unreachable");
    assert_eq!(line["command"], "project");
    assert!(line["t"].as_u64().unwrap() > 0);
    assert!(!content.contains("secret-folder"));
    fs::remove_dir_all(&home).unwrap();
}

fn hook(home: &Path, input: &str) -> (Output, Duration) {
    let _ = hook_once(home, input);
    hook_once(home, input)
}

fn hook_once(home: &Path, input: &str) -> (Output, Duration) {
    let started = Instant::now();
    let mut child = primum(home, &["hook", "fake", "Stop"])
        .env("PRIMUM_THREAD_TOKEN", "ab12")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let _ = child.stdin.take().unwrap().write_all(input.as_bytes());
    let output = child.wait_with_output().unwrap();
    (output, started.elapsed())
}

#[test]
fn a_hook_with_no_run_file_exits_0_at_once_and_prints_and_logs_nothing() {
    let home = temp_home("hook-no-run-file");

    let (output, took) = hook(&home, "{\"secret\":\"words\"}");

    assert_eq!(output.status.code(), Some(0));
    assert_eq!(text(&output), (String::new(), String::new()));
    assert!(took < Duration::from_millis(500), "{took:?}");
    assert!(!home.join("logs").exists());
    fs::remove_dir_all(&home).unwrap();
}

#[test]
fn a_hook_whose_server_is_gone_exits_0_at_once_and_prints_and_logs_nothing() {
    let home = temp_home("hook-dead-port");
    write_run_file(&home, closed_port(), "dead00");

    let (output, took) = hook(&home, "{}");

    assert_eq!(output.status.code(), Some(0));
    assert_eq!(text(&output), (String::new(), String::new()));
    assert!(took < Duration::from_millis(500), "{took:?}");
    assert!(!home.join("logs").exists());
    fs::remove_dir_all(&home).unwrap();
}

#[test]
fn a_hook_sends_its_input_with_the_thread_token_and_prints_the_reply() {
    let home = temp_home("hook-sends");
    let (port, server) = fake_server(json!({ "stdout": "", "stderr": "", "exitCode": 0 }));
    write_run_file(&home, port, "abc123");

    let (output, _) = hook_once(&home, "{\"prompt\":\"ç\"}");

    assert_eq!(output.status.code(), Some(0));
    assert_eq!(text(&output), (String::new(), String::new()));
    let request = server.join().unwrap();
    assert!(request.starts_with("POST /hook HTTP/1.1\r\n"));
    assert!(request.contains("\r\nAuthorization: Bearer abc123\r\n"));
    assert!(request.contains("\r\nX-Primum-Thread-Token: ab12\r\n"));
    let body: Value = serde_json::from_str(request.split("\r\n\r\n").nth(1).unwrap()).unwrap();
    assert_eq!(
        body,
        json!({ "agent": "fake", "event": "Stop", "input": "{\"prompt\":\"ç\"}" })
    );
    fs::remove_dir_all(&home).unwrap();
}

fn sent_cwd(home: &Path, folder: &Path, pwd: Option<&Path>) -> String {
    let (port, server) = fake_server(json!({ "stdout": "", "stderr": "", "exitCode": 0 }));
    write_run_file(home, port, "abc123");
    let mut command = primum(home, &["project", "list"]);
    command.current_dir(folder).env_remove("PWD");
    if let Some(pwd) = pwd {
        command.env("PWD", pwd);
    }
    let output = command.output().unwrap();
    assert_eq!(output.status.code(), Some(0));
    let request = server.join().unwrap();
    let body: Value = serde_json::from_str(request.split("\r\n\r\n").nth(1).unwrap()).unwrap();
    body["cwd"].as_str().unwrap().to_owned()
}

fn link_folder(link: &Path, target: &Path) {
    #[cfg(windows)]
    {
        let made = Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .unwrap();
        assert!(
            made.status.success(),
            "{}",
            String::from_utf8_lossy(&made.stdout)
        );
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
}

fn same_folder(a: &str, b: &Path) -> bool {
    fs::canonicalize(a).unwrap() == fs::canonicalize(b).unwrap()
}

#[test]
fn a_linked_folder_is_sent_as_the_shell_shows_it_not_where_it_leads() {
    let home = temp_home("link");
    let worktree = home.join("wt");
    let outside = home.join("outside");
    fs::create_dir_all(&worktree).unwrap();
    fs::create_dir_all(&outside).unwrap();
    let link = worktree.join("link out");
    link_folder(&link, &outside);

    assert_eq!(sent_cwd(&home, &link, Some(&link)), link.to_string_lossy());
    fs::remove_dir_all(&home).unwrap();
}

#[test]
fn a_pwd_that_is_relative_or_names_another_folder_is_not_sent() {
    let home = temp_home("pwd");
    let worktree = home.join("wt");
    let outside = home.join("outside");
    fs::create_dir_all(&worktree).unwrap();
    fs::create_dir_all(&outside).unwrap();

    for pwd in [outside.as_path(), Path::new("wt")] {
        let sent = sent_cwd(&home, &worktree, Some(pwd));
        assert!(same_folder(&sent, &worktree), "{sent}");
    }
    fs::remove_dir_all(&home).unwrap();
}

#[test]
fn with_no_pwd_the_current_folder_is_sent_whole_with_a_space_and_a_cedilla() {
    let home = temp_home("space");

    let sent = sent_cwd(&home, &home, None);

    assert!(same_folder(&sent, &home), "{sent}");
    assert!(sent.contains("primum ç home space"), "{sent}");
    fs::remove_dir_all(&home).unwrap();
}
