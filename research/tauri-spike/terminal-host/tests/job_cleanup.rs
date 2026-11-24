#![cfg(windows)]

use std::{
    fs,
    path::Path,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use windows_sys::Win32::{
    Foundation::{CloseHandle, STILL_ACTIVE},
    System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
};

fn process_is_alive(pid: u32) -> bool {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return false;
    }
    let mut exit_code = 0;
    let queried = unsafe { GetExitCodeProcess(handle, &mut exit_code) };
    unsafe { CloseHandle(handle) };
    queried != 0 && exit_code == STILL_ACTIVE as u32
}

fn wait_for_pid(path: &Path) -> u32 {
    let started = Instant::now();
    loop {
        if let Ok(value) = fs::read_to_string(path) {
            if let Ok(pid) = value.trim().parse() {
                return pid;
            }
        }
        assert!(
            started.elapsed() < Duration::from_secs(8),
            "fixture did not publish its pid"
        );
        thread::sleep(Duration::from_millis(30));
    }
}

fn wait_for_exit(pid: u32) {
    let started = Instant::now();
    while process_is_alive(pid) {
        assert!(
            started.elapsed() < Duration::from_secs(8),
            "process {pid} was left running"
        );
        thread::sleep(Duration::from_millis(30));
    }
}

struct HostedTerminal(Child);

impl HostedTerminal {
    fn close(&mut self) {
        self.0.kill().expect("close terminal host");
        self.0.wait().expect("wait for terminal host");
    }

    fn wait(&mut self) {
        let status = self.0.wait().expect("wait for terminal host");
        assert!(status.success(), "terminal program failed: {status}");
    }
}

impl Drop for HostedTerminal {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn launch_host(script: &Path, pid_file: &Path) -> HostedTerminal {
    HostedTerminal(
        Command::new(env!("CARGO_BIN_EXE_aio-terminal-host"))
            .arg("node.exe")
            .arg(script)
            .arg(pid_file)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("launch terminal host"),
    )
}

#[test]
fn propagates_the_terminal_program_exit_code() {
    let status = Command::new(env!("CARGO_BIN_EXE_aio-terminal-host"))
        .args(["cmd.exe", "/D", "/C", "exit", "37"])
        .status()
        .expect("launch terminal host");
    assert_eq!(status.code(), Some(37));
}

#[test]
fn closing_one_terminal_kills_its_detached_tree_and_preserves_its_sibling() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let fixture_dir = std::env::temp_dir().join(format!("aio-terminal-host-{unique}"));
    fs::create_dir(&fixture_dir).unwrap();
    let script = fixture_dir.join("detached-child.cjs");
    fs::write(
        &script,
        r#"
const fs = require('node:fs')
const child = require('node:child_process').spawn(
  process.execPath,
  ['-e', 'setInterval(() => {}, 1000)'],
  { detached: true, stdio: 'ignore', windowsHide: true },
)
fs.writeFileSync(process.argv[2], String(child.pid))
setInterval(() => {}, 1000)
"#,
    )
    .unwrap();

    let first_pid_file = fixture_dir.join("first.pid");
    let second_pid_file = fixture_dir.join("second.pid");
    let mut first = launch_host(&script, &first_pid_file);
    let mut second = launch_host(&script, &second_pid_file);
    let first_descendant = wait_for_pid(&first_pid_file);
    let second_descendant = wait_for_pid(&second_pid_file);
    assert!(process_is_alive(first_descendant));
    assert!(process_is_alive(second_descendant));

    first.close();
    wait_for_exit(first_descendant);
    assert!(
        process_is_alive(second_descendant),
        "closing one terminal affected its sibling"
    );

    second.close();
    wait_for_exit(second_descendant);
    fs::remove_dir_all(fixture_dir).unwrap();
}

#[test]
fn cleans_up_a_detached_descendant_after_the_intermediate_program_exits() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let fixture_dir = std::env::temp_dir().join(format!("aio-terminal-host-exit-{unique}"));
    fs::create_dir(&fixture_dir).unwrap();
    let script = fixture_dir.join("orphan-child.cjs");
    fs::write(
        &script,
        r#"
const fs = require('node:fs')
const child = require('node:child_process').spawn(
  process.execPath,
  ['-e', 'setInterval(() => {}, 1000)'],
  { detached: true, stdio: 'ignore', windowsHide: true },
)
fs.writeFileSync(process.argv[2], String(child.pid))
child.unref()
"#,
    )
    .unwrap();

    let pid_file = fixture_dir.join("orphan.pid");
    let mut host = launch_host(&script, &pid_file);
    let descendant = wait_for_pid(&pid_file);
    host.wait();
    wait_for_exit(descendant);
    fs::remove_dir_all(fixture_dir).unwrap();
}
