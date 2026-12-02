// Windows starts only a real `.exe` without a shell, so a test script cannot stand in for a CLI by itself.

use std::env;
use std::fs;
use std::process::{Command, ExitCode};

fn main() -> ExitCode {
    match run() {
        Ok(code) => code,
        Err(problem) => {
            eprintln!("test-launcher: {problem}");
            ExitCode::from(125)
        }
    }
}

fn run() -> Result<ExitCode, String> {
    let exe = env::current_exe().map_err(|error| format!("cannot find its own path: {error}"))?;
    let launch = exe.with_extension("launch");
    let text = fs::read_to_string(&launch).map_err(|error| format!("cannot read {}: {error}", launch.display()))?;
    let mut lines = text.lines().filter(|line| !line.is_empty());
    let program = lines.next().ok_or_else(|| format!("{} names no program", launch.display()))?;
    let status = Command::new(program)
        .args(lines)
        .args(env::args_os().skip(1))
        .status()
        .map_err(|error| format!("cannot start {program}: {error}"))?;
    Ok(match status.code() {
        Some(code) => ExitCode::from(u8::try_from(code).unwrap_or(1)),
        None => ExitCode::from(1),
    })
}
