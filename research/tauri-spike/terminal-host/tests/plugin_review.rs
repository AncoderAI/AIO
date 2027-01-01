#![cfg(windows)]

use std::{
    env, fs,
    io::Write,
    process::{Command, Output, Stdio},
    time::{Duration, Instant},
};

const EXE: &str = env!("CARGO_BIN_EXE_aio-terminal-host");
const MODE: &str = "--aio-plugin-review-v1";

fn invoke(bytes: &[u8], eof: bool) -> Output {
    let mut child = Command::new(EXE)
        .arg(MODE)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let prefix = format!("aio.probe.{}.", child.id());
    let mut pipe = child.stdin.take().unwrap();
    pipe.write_all(bytes).unwrap();
    if eof {
        drop(pipe);
    }
    let output = child.wait_with_output().unwrap();
    assert!(!fs::read_dir(env::temp_dir()).unwrap().any(|e| {
        e.unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(&prefix)
    }));
    output
}

fn success(frame: &str, expected: &str) {
    let output = invoke(frame.as_bytes(), false);
    assert!(output.status.success(), "{output:?}");
    assert_eq!(output.stdout, expected.as_bytes());
}

fn failure(bytes: &[u8], eof: bool) {
    let output = invoke(bytes, eof);
    assert!(!output.status.success(), "{output:?}");
    assert!(output.stdout.is_empty());
}

#[test]
fn isolated_review() {
    let mut frame = String::new();
    for (a, d, path) in [
        (0, 0, ".env.local"),
        (1, 498, "package.json"),
        (250, 250, "src/test.spec.ts"),
        (12, 0, "中文/文件.rs"),
        (0, 0, "中文\\foo.test.ts"),
        (i32::MAX, i32::MAX, "tests/Cargo.lock"),
        (500, 0, "tests/.env"),
    ] {
        let hex: String = path.bytes().map(|b| format!("{b:02x}")).collect();
        frame.push_str(&format!("{a}\t{d}\t{hex}\n"));
    }
    frame.push('\n');
    success(&frame, "REVIEW 12c08ed\n");
    success("\n", "REVIEW \n");
}

#[test]
fn limits_include_terminator() {
    let rows = "0\t0\t61\n".repeat(200);
    success(
        &format!("{rows}\n"),
        &format!("REVIEW {}\n", "0".repeat(200)),
    );
    failure(format!("{rows}0\t0\t61\n\n").as_bytes(), false);
    let path = "61".repeat((65536 - 6) / 2);
    success(&format!("0\t0\t{path}\n\n"), "REVIEW 0\n");
    failure(format!("10\t0\t{path}\n\n").as_bytes(), false);
}

#[test]
fn rejects_invalid_frames_and_cancellation() {
    for row in [
        "+1\t0\t61",
        "-1\t0\t61",
        "1\t2147483648\t61",
        "\t0\t61",
        "0\t0",
        "0\t0\t",
        "0\t0\t6",
        "0\t0\t6A",
        "0\t0\tzz",
        "0\t0\tff",
        "0\t0\t00",
        "0\t0\t61\t",
        "0\t0\t61\r",
    ] {
        failure(format!("{row}\n\n").as_bytes(), false);
    }
    failure(b"\nextra", false);
    failure(b"0\t0\t61\n", true);
    failure(b"0\t0\t61\n\n", true);
    for args in [vec![MODE, "cmd.exe"], vec!["--aio-plugin-review-child-v1"]] {
        let output = Command::new(EXE).args(args).output().unwrap();
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
    }
}

#[test]
fn stalled_input_times_out() {
    let start = Instant::now();
    failure(b"0\t", false);
    assert!((Duration::from_secs(14)..Duration::from_secs(20)).contains(&start.elapsed()));
}
