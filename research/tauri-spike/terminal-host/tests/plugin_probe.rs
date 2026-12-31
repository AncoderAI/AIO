#![cfg(windows)]

use std::{
    env, fs,
    io::{BufRead, BufReader, Read, Write},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

const EXE: &str = env!("CARGO_BIN_EXE_aio-terminal-host");
const MODE: &str = "--aio-plugin-probe-v1";

fn start() -> Child {
    Command::new(EXE)
        .arg(MODE)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap()
}

#[test]
fn rejects_arguments_and_unrestricted_child() {
    for args in [
        vec![MODE, "cmd.exe"],
        vec![MODE, ""],
        vec!["--aio-plugin-probe-child-v1"],
    ] {
        let output = Command::new(EXE).args(args).output().unwrap();
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
    }
}

fn scratch(pid: u32) -> Option<std::path::PathBuf> {
    let prefix = format!("aio.probe.{}.", pid);
    fs::read_dir(env::temp_dir())
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|p| {
            p.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(&prefix)
        })
}

fn stop(byte: Option<u8>) {
    let mut child = start();
    let mut out = BufReader::new(child.stdout.take().unwrap());
    let mut line = String::new();
    out.read_line(&mut line).unwrap();
    assert_eq!(line, "READY\n");
    let dir = scratch(child.id()).unwrap();
    let file = fs::File::open(dir.join("running.lock")).unwrap();
    assert!(matches!(file.try_lock(), Err(fs::TryLockError::WouldBlock)));
    drop(file);
    let started = Instant::now();
    let mut input = child.stdin.take().unwrap();
    if let Some(b) = byte {
        input.write_all(&[b]).unwrap();
    } else {
        drop(input);
    }
    line.clear();
    out.read_line(&mut line).unwrap();
    assert_eq!(line, "STOPPED\n");
    assert!(!dir.try_exists().unwrap());
    assert!(child.wait().unwrap().success());
    assert!(started.elapsed() < Duration::from_secs(5));
    assert_eq!(out.read_to_end(&mut Vec::new()).unwrap(), 0);
}

#[test]
fn eof_after_ready() {
    stop(None);
}

#[test]
fn binary_byte_without_newline_or_eof() {
    stop(Some(0xff));
}

#[test]
fn startup_eof() {
    let started = Instant::now();
    let mut child = start();
    drop(child.stdin.take());
    let pid = child.id();
    let output = child.wait_with_output().unwrap();
    assert!(scratch(pid).is_none(), "scratch directory leaked");
    assert!(output.status.success(), "{output:?}");
    assert_eq!(output.stdout, b"STOPPED\n");
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[test]
fn open_stdin_times_out_without_success() {
    let started = Instant::now();
    let mut child = start();
    let _input = child.stdin.take().unwrap();
    let pid = child.id();
    let output = child.wait_with_output().unwrap();
    assert!(scratch(pid).is_none(), "scratch directory leaked");
    assert!(!output.status.success());
    assert_eq!(output.stdout, b"READY\n");
    assert!((Duration::from_secs(14)..Duration::from_secs(20)).contains(&started.elapsed()));
}
