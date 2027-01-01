#![cfg(windows)]
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    process::{self, Command, Stdio},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE},
    Security::{GetTokenInformation, TokenCapabilities, TokenIsAppContainer, TOKEN_QUERY},
    System::Threading::{GetCurrentProcess, OpenProcessToken},
};

fn package_root() -> PathBuf {
    env::current_exe().unwrap().parent().unwrap().to_path_buf()
}

fn fixture_base() -> PathBuf {
    package_root()
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn assert_container() {
    let mut token: HANDLE = std::ptr::null_mut();
    assert_ne!(
        unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) },
        0
    );
    let mut is_container = 0u32;
    let mut len = 0u32;
    assert_ne!(
        unsafe {
            GetTokenInformation(
                token,
                TokenIsAppContainer,
                (&mut is_container as *mut u32).cast(),
                size_of::<u32>() as u32,
                &mut len,
            )
        },
        0
    );
    assert_eq!(is_container, 1, "plugin must run as an AppContainer");
    let mut capabilities = [0u64; 8];
    assert_ne!(
        unsafe {
            GetTokenInformation(
                token,
                TokenCapabilities,
                capabilities.as_mut_ptr().cast(),
                size_of_val(&capabilities) as u32,
                &mut len,
            )
        },
        0
    );
    assert_eq!(
        capabilities[0] as u32, 0,
        "plugin must have zero capabilities"
    );
    unsafe { CloseHandle(token) };
}

fn read_fixture(relative: &str) -> Result<String, std::io::Error> {
    fs::read_to_string(fixture_base().join(relative))
}

#[test]
#[ignore]
fn fixture_echo() {
    assert_container();
    println!("EVENT one");
    println!("EVENT two");
    let allowed = read_fixture("readonly/authorized.txt").expect("authorized read path");
    assert_eq!(allowed, "authorized\n");
    let private = read_fixture("private.txt");
    assert!(private.is_err(), "private file must be unreadable");
    assert_eq!(
        private.err().map(|error| error.raw_os_error()),
        Some(Some(5)),
        "private read must be access denied"
    );
    assert!(fs::write(package_root().join("write.txt"), b"x").is_err());
    assert!(fs::write(fixture_base().join("readonly/authorized.txt"), b"x").is_err());
    eprintln!("stderr event");
}

#[test]
#[ignore]
fn fixture_exit() {
    process::exit(7);
}

#[test]
#[ignore]
fn fixture_sleep() {
    std::thread::sleep(Duration::from_secs(30));
}

#[test]
#[ignore]
#[allow(clippy::zombie_processes)]
fn fixture_child() {
    let pid = process::id();
    let _child = Command::new(env::current_exe().unwrap())
        .args(["--exact", "fixture_sleep", "--ignored", "--test-threads=1"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn child");
    println!("PARENT {pid} spawned child");
    std::thread::sleep(Duration::from_secs(30));
}

#[test]
#[ignore]
fn fixture_output() {
    for index in 0..250 {
        println!("EVENT {index}");
        eprintln!("ERR {index}");
    }
}

#[test]
#[ignore]
fn fixture_overflow() {
    for index in 0..300 {
        println!("OVERFLOW {index:04} {}", "x".repeat(64));
    }
}

struct Fixture {
    base: PathBuf,
    root: PathBuf,
    entry: PathBuf,
    readonly: PathBuf,
}

impl Fixture {
    fn image_name(&self) -> String {
        self.entry
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned()
    }

    fn new() -> Self {
        let base = env::temp_dir().join(format!(
            "aio-plugin-run-test-{}-{}",
            process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let root = base.join("packages").join("demo");
        let readonly = base.join("readonly");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&readonly).unwrap();
        fs::write(base.join("private.txt"), "private\n").unwrap();
        fs::write(readonly.join("authorized.txt"), "authorized\n").unwrap();
        let entry = root.join(format!(
            "plugin-{}-{}.exe",
            process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::copy(env::current_exe().unwrap(), &entry).unwrap();
        Self {
            base,
            root,
            entry,
            readonly,
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}

fn hex(text: &str) -> String {
    text.as_bytes()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn frame(fixture: &Fixture, name: &str, args: &[String], timeout_ms: u64, extra: &Path) -> String {
    let mut lines = Vec::new();
    lines.push(format!(
        "RUN\t{timeout_ms}\t{}\t{}\t{}",
        64 << 20,
        1 + args.len(),
        if extra.as_os_str().is_empty() { 0 } else { 1 }
    ));
    lines.push(hex(&fixture.root.to_string_lossy()));
    lines.push(hex(&fixture.entry.to_string_lossy()));
    lines.push(hex(name));
    for arg in args {
        lines.push(hex(arg));
    }
    if !extra.as_os_str().is_empty() {
        lines.push(hex(&extra.to_string_lossy()));
    }
    lines.push(String::new());
    let mut text = lines.join("\n");
    text.push('\n');
    text
}

fn test_args(name: &str, nocapture: bool) -> Vec<String> {
    let mut args = vec![
        "--exact".to_string(),
        name.to_string(),
        "--ignored".to_string(),
        "--test-threads=1".to_string(),
    ];
    if nocapture {
        args.push("--nocapture".to_string());
    }
    args
}

fn run_frame(text: &str) -> (i32, String, String) {
    let host = Path::new(env!("CARGO_BIN_EXE_aio-terminal-host"));
    let mut child = Command::new(host)
        .arg("--aio-plugin-run-v1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(text.as_bytes()).unwrap();
    let output = child.wait_with_output().unwrap();
    drop(stdin);
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    (
        output.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr,
    )
}

fn valid_run(fixture: &Fixture, name: &str, timeout_ms: u64) -> String {
    let text = frame(
        fixture,
        name,
        &test_args(name, true),
        timeout_ms,
        &fixture.readonly,
    );
    let (code, stdout, stderr) = run_frame(&text);
    assert_eq!(code, 0, "host failed: {stderr}");
    assert!(stdout.starts_with("RESULT "), "unexpected stdout: {stdout}");
    stdout
}

#[test]
fn controlled_run_reads_package_and_authorized_path_only() {
    let fixture = Fixture::new();
    let stdout = valid_run(&fixture, "fixture_echo", 4000);
    assert!(stdout.contains("\"status\":\"exited\""), "{stdout}");
    assert!(stdout.contains("\"exitCode\":0"), "{stdout}");
    assert!(extract_number(&stdout, "eventCount") >= 4.0, "{stdout}");
    assert!(stdout.contains("\"stderrBytes\":"), "{stdout}");
    assert!(!fixture.base.join("private.txt").join("x").exists());
}

#[test]
fn controlled_run_reports_exit_code_and_metrics() {
    let fixture = Fixture::new();
    let stdout = valid_run(&fixture, "fixture_exit", 4000);
    assert!(stdout.contains("\"status\":\"exited\""), "{stdout}");
    assert!(stdout.contains("\"exitCode\":7"), "{stdout}");
    let peak = extract_number(&stdout, "peakCommitBytes");
    assert!(
        peak > 0.0,
        "peak committed memory must be reported: {stdout}"
    );
    assert!(extract_number(&stdout, "durationMs") > 0.0);
}

fn extract_number(stdout: &str, key: &str) -> f64 {
    let marker = format!("\"{key}\":");
    let start = stdout.find(&marker).unwrap() + marker.len();
    let tail = &stdout[start..];
    let end = tail
        .find(|ch: char| !(ch.is_ascii_digit() || ch == '.' || ch == '-'))
        .unwrap_or(tail.len());
    tail[..end].parse().unwrap()
}

#[test]
fn controlled_run_timeout_revokes_tree() {
    let fixture = Fixture::new();
    let stdout = valid_run(&fixture, "fixture_sleep", 400);
    assert!(stdout.contains("\"status\":\"timed_out\""), "{stdout}");
    let run = extract_number(&stdout, "runMs");
    assert!(
        (350.0..2500.0).contains(&run),
        "runtime timeout was not enforced: {stdout}"
    );
    assert!(extract_number(&stdout, "peakCommitBytes") > 0.0);
}

#[test]
fn closing_stdin_revokes_child_process_tree() {
    let fixture = Fixture::new();
    let text = frame(
        &fixture,
        "fixture_child",
        &test_args("fixture_child", true),
        4000,
        &fixture.readonly,
    );
    let host = Path::new(env!("CARGO_BIN_EXE_aio-terminal-host"));
    let mut child = Command::new(host)
        .arg("--aio-plugin-run-v1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(text.as_bytes()).unwrap();
    std::thread::sleep(Duration::from_millis(350));
    let started = Instant::now();
    drop(stdin);
    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(0));
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("\"status\":\"revoked\""), "{stdout}");
    assert!(started.elapsed() < Duration::from_secs(3));
}

#[test]
fn explicit_cancel_revokes_running_plugin() {
    let fixture = Fixture::new();
    let text = frame(
        &fixture,
        "fixture_sleep",
        &test_args("fixture_sleep", true),
        4000,
        &fixture.readonly,
    );
    let host = Path::new(env!("CARGO_BIN_EXE_aio-terminal-host"));
    let mut child = Command::new(host)
        .arg("--aio-plugin-run-v1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(text.as_bytes()).unwrap();
    std::thread::sleep(Duration::from_millis(250));
    stdin.write_all(b"CANCEL\n").unwrap();
    let started = Instant::now();
    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(0));
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("\"status\":\"revoked\""), "{stdout}");
    assert!(started.elapsed() < Duration::from_secs(3));
}

#[test]
fn event_and_output_counts_are_reported() {
    let fixture = Fixture::new();
    let stdout = valid_run(&fixture, "fixture_output", 4000);
    assert!(stdout.contains("\"status\":\"exited\""), "{stdout}");
    assert!(extract_number(&stdout, "eventCount") >= 250.0, "{stdout}");
    assert!(extract_number(&stdout, "outputBytes") > 0.0, "{stdout}");
    assert!(
        extract_number(&stdout, "stderrBytes") >= 250.0 * 5.0,
        "{stdout}"
    );
}

#[test]
fn overflow_stdout_is_counted_without_being_forwarded() {
    let fixture = Fixture::new();
    let stdout = valid_run(&fixture, "fixture_overflow", 4000);
    assert!(stdout.contains("\"status\":\"exited\""), "{stdout}");
    assert!(stdout.contains("\"exitCode\":0"), "{stdout}");
    assert!(
        extract_number(&stdout, "stdoutBytes") > 8192.0,
        "{stdout}"
    );
    assert_eq!(
        stdout.lines().count(),
        1,
        "host must emit only one RESULT line: {stdout}"
    );
    assert!(
        stdout.len() < 8192,
        "host result must stay under the bridge limit: {stdout}"
    );
}

#[test]
fn host_kill_reclaims_process_tree() {
    let fixture = Fixture::new();
    let image = fixture.image_name();
    let text = frame(
        &fixture,
        "fixture_child",
        &test_args("fixture_child", true),
        4000,
        &fixture.readonly,
    );
    let host = Path::new(env!("CARGO_BIN_EXE_aio-terminal-host"));
    let mut child = Command::new(host)
        .arg("--aio-plugin-run-v1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(text.as_bytes()).unwrap();
    std::thread::sleep(Duration::from_millis(600));
    child.kill().unwrap();
    let _ = child.wait();
    drop(stdin);
    let deadline = Instant::now() + Duration::from_secs(4);
    loop {
        let output = Command::new("tasklist")
            .args(["/FI", &format!("IMAGENAME eq {image}"), "/NH"])
            .output()
            .unwrap();
        let listing = String::from_utf8_lossy(&output.stdout).to_lowercase();
        if !listing.contains(&image.to_lowercase()) {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "job tree survived host kill: {listing}"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[test]
fn unknown_plugin_mode_is_rejected_without_spawning() {
    let host = Path::new(env!("CARGO_BIN_EXE_aio-terminal-host"));
    let output = Command::new(host)
        .args(["--aio-plugin-unknown-v1", "cmd", "/c", "echo", "unsafe"])
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("Usage:"));
}
