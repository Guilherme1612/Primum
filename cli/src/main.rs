use serde_json::{Value, json};
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const EXIT_UNREACHABLE: u8 = 3;
const WAIT_FOR_SERVER: Duration = Duration::from_secs(3);
const RUN_FILE_POLL: Duration = Duration::from_millis(200);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(1);
const REPLY_TIMEOUT: Duration = Duration::from_secs(120);
const HOOK_CONNECT_TIMEOUT: Duration = Duration::from_millis(250);
const HOOK_REPLY_TIMEOUT: Duration = Duration::from_secs(590);
const THREAD_TOKEN_VARIABLE: &str = "PRIMUM_THREAD_TOKEN";
const NOT_RUNNING: &str = "Primum is not running. Open Primum, then run this again.";
const BAD_THREAD_TOKEN: &str = "Primum does not know the thread token of this terminal (PRIMUM_THREAD_TOKEN): it is not a token Primum gives.";
const LOST: &str = "Primum stopped answering during this call, so it may not have finished. Open Primum, check, then run it again if needed.";

struct RunFile {
    raw: String,
    port: u16,
    token: String,
}

struct Reply {
    stdout: String,
    stderr: String,
    exit_code: u8,
}

enum CallError {
    Unreachable,
    Lost,
}

fn main() -> ExitCode {
    let argv: Vec<String> = std::env::args_os()
        .skip(1)
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    if let [word, agent, event] = argv.as_slice()
        && word == "hook"
    {
        return run_hook(agent, event);
    }
    if let [word] = argv.as_slice()
        && word == "--version"
    {
        println!("primum {}", env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }
    let Ok(token) = thread_token() else {
        eprintln!("{BAD_THREAD_TOKEN}");
        return ExitCode::from(1);
    };
    let cwd = shown_current_dir();
    let home = primum_home();
    let body = json!({ "argv": argv, "cwd": cwd }).to_string();

    let outcome = match &home {
        Some(home) => call_server(home, &body, token.as_deref()),
        None => Err(CallError::Unreachable),
    };
    match outcome {
        Ok(reply) => {
            let _ = io::stdout().write_all(reply.stdout.as_bytes());
            let _ = io::stderr().write_all(reply.stderr.as_bytes());
            ExitCode::from(reply.exit_code)
        }
        Err(error) => {
            let (event, message) = match error {
                CallError::Unreachable => ("server-unreachable", NOT_RUNNING),
                CallError::Lost => ("server-lost", LOST),
            };
            eprintln!("{message}");
            if let Some(home) = &home {
                write_log_line(home, event, argv.first());
            }
            ExitCode::from(EXIT_UNREACHABLE)
        }
    }
}

/// The folder as the shell shows it, links kept: the server counts a call as a Thread's when
/// this folder or its real path is inside the Thread worktree, so a link that leads out of a
/// worktree keeps the reach limit. A Unix shell keeps that form in PWD; Windows keeps it as the
/// current folder itself.
fn shown_current_dir() -> String {
    let Ok(dir) = std::env::current_dir() else {
        return String::new();
    };
    std::env::var_os("PWD")
        .map(PathBuf::from)
        .filter(|pwd| pwd.is_absolute() && same_folder(pwd, &dir))
        .unwrap_or(dir)
        .to_string_lossy()
        .into_owned()
}

fn same_folder(a: &Path, b: &Path) -> bool {
    matches!((fs::canonicalize(a), fs::canonicalize(b)), (Ok(a), Ok(b)) if a == b)
}

/// Never waits for a server, never logs, and never prints unless the server answers:
/// a hook runs on each Agent event, with Primum open or not.
fn run_hook(agent: &str, event: &str) -> ExitCode {
    match hook_reply(agent, event) {
        Some(reply) => {
            let _ = io::stdout().write_all(reply.stdout.as_bytes());
            let _ = io::stderr().write_all(reply.stderr.as_bytes());
            ExitCode::from(reply.exit_code)
        }
        None => ExitCode::SUCCESS,
    }
}

fn hook_reply(agent: &str, event: &str) -> Option<Reply> {
    let token = thread_token().ok()?;
    let run = read_run_file(&primum_home()?)?;
    let stream = connect(&run, HOOK_CONNECT_TIMEOUT).ok()?;
    let mut input = Vec::new();
    io::stdin().read_to_end(&mut input).ok()?;
    let body = json!({ "agent": agent, "event": event, "input": String::from_utf8_lossy(&input) });
    exchange(
        stream,
        &run,
        "/hook",
        &body.to_string(),
        token.as_deref(),
        HOOK_REPLY_TIMEOUT,
    )
    .ok()
}

fn primum_home() -> Option<PathBuf> {
    if let Some(home) = std::env::var_os("PRIMUM_HOME").filter(|home| !home.is_empty()) {
        return Some(PathBuf::from(home));
    }
    let user_home = if cfg!(windows) {
        std::env::var_os("USERPROFILE")
    } else {
        std::env::var_os("HOME")
    };
    user_home
        .filter(|home| !home.is_empty())
        .map(|home| PathBuf::from(home).join(".primum"))
}

fn call_server(home: &Path, body: &str, token: Option<&str>) -> Result<Reply, CallError> {
    let deadline = Instant::now() + WAIT_FOR_SERVER;
    let mut tried: Option<String> = None;
    loop {
        if let Some(run) = read_run_file(home) {
            if tried.as_deref() != Some(run.raw.as_str()) {
                match send(&run, body, token) {
                    Err(CallError::Unreachable) if tried.is_none() => tried = Some(run.raw),
                    other => return other,
                }
            }
        }
        if Instant::now() >= deadline {
            return Err(CallError::Unreachable);
        }
        thread::sleep(RUN_FILE_POLL);
    }
}

fn read_run_file(home: &Path) -> Option<RunFile> {
    let raw = fs::read_to_string(home.join("run.json")).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    if value["version"].as_u64() != Some(1) {
        return None;
    }
    let port = u16::try_from(value["port"].as_u64()?).ok()?;
    let token = value["token"].as_str()?.to_owned();
    if token.is_empty() || !token.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    Some(RunFile { raw, port, token })
}

fn send(run: &RunFile, body: &str, token: Option<&str>) -> Result<Reply, CallError> {
    let stream = connect(run, CONNECT_TIMEOUT)?;
    exchange(stream, run, "/cli", body, token, REPLY_TIMEOUT)
}

fn connect(run: &RunFile, timeout: Duration) -> Result<TcpStream, CallError> {
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, run.port));
    let stream =
        TcpStream::connect_timeout(&address, timeout).map_err(|_| CallError::Unreachable)?;
    let _ = stream.set_write_timeout(Some(CONNECT_TIMEOUT));
    Ok(stream)
}

fn exchange(
    mut stream: TcpStream,
    run: &RunFile,
    path: &str,
    body: &str,
    token: Option<&str>,
    reply_timeout: Duration,
) -> Result<Reply, CallError> {
    let _ = stream.set_read_timeout(Some(reply_timeout));
    let thread_token = token
        .map(|token| format!("X-Primum-Thread-Token: {token}\r\n"))
        .unwrap_or_default();
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\n{thread_token}Content-Type: application/json\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}",
        port = run.port,
        token = run.token,
        length = body.len(),
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|_| CallError::Unreachable)?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(|_| CallError::Lost)?;
    parse_reply(&raw)
}

/// `Ok(None)` when the variable is unset or empty, as for `PRIMUM_HOME`; `Err` when it holds
/// something that is no token, so the call fails rather than runs with the user's reach.
fn thread_token() -> Result<Option<String>, ()> {
    let Some(token) = std::env::var_os(THREAD_TOKEN_VARIABLE).filter(|token| !token.is_empty())
    else {
        return Ok(None);
    };
    match token.into_string() {
        Ok(token) if token.len() <= 128 && token.chars().all(|c| c.is_ascii_hexdigit()) => {
            Ok(Some(token))
        }
        _ => Err(()),
    }
}

fn parse_reply(raw: &[u8]) -> Result<Reply, CallError> {
    let split = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or(CallError::Lost)?;
    let head = std::str::from_utf8(&raw[..split]).map_err(|_| CallError::Lost)?;
    let status = head
        .split(' ')
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or(CallError::Lost)?;
    match status {
        200 => {}
        401 => return Err(CallError::Unreachable),
        _ => return Err(CallError::Lost),
    }
    let body: Value = serde_json::from_slice(&raw[split + 4..]).map_err(|_| CallError::Lost)?;
    let text = |key: &str| body[key].as_str().unwrap_or_default().to_owned();
    let exit_code = body["exitCode"]
        .as_u64()
        .and_then(|code| u8::try_from(code).ok())
        .ok_or(CallError::Lost)?;
    Ok(Reply {
        stdout: text("stdout"),
        stderr: text("stderr"),
        exit_code,
    })
}

fn write_log_line(home: &Path, event: &str, command: Option<&String>) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let (year, month, day) = civil_from_days((now.as_secs() / 86_400) as i64);
    let folder = home.join("logs");
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    if builder.create(&folder).is_err() {
        return;
    }
    let line =
        json!({ "t": now.as_millis() as u64, "event": event, "command": command }).to_string();
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    if let Ok(mut file) =
        options.open(folder.join(format!("primum-{year:04}-{month:02}-{day:02}.jsonl")))
    {
        let _ = file.write_all(format!("{line}\n").as_bytes());
    }
}

/// Days since 1970-01-01 to a UTC (year, month, day), after Howard Hinnant's `civil_from_days`.
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * month_index + 2) / 5 + 1) as u32;
    let month = if month_index < 10 {
        month_index + 3
    } else {
        month_index - 9
    } as u32;
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    (year, month, day)
}
