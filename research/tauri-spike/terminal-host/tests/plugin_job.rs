#![cfg(windows)]

// These low-level tests exercise the crate-private check_launch directly.
#[path = "../src/plugin_job.rs"]
mod plugin_job;

use plugin_job::{Outcome, PluginJob};
use std::{
    env, fs, io,
    mem::size_of,
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::PathBuf,
    process::{self, Command},
    ptr::{null, null_mut},
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::Threading::*,
};

const MIB: usize = 1024 * 1024;
const LONG: Duration = Duration::from_secs(15);

// Only this test binary and fixed libtest cases can be started. Associate the
// job at creation so even the first instruction runs under the memory cap.
fn marker_namespace() -> &'static str {
    static KEY: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    KEY.get_or_init(|| {
        env::args()
            .find(|arg| arg.starts_with("fixture_guard_"))
            .unwrap_or_else(|| {
                let nonce = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos();
                format!("fixture_guard_{}_{nonce}", process::id())
            })
    })
}

fn start(job: &PluginJob, case: &'static str) -> (OwnedHandle, u32) {
    let exe: Vec<u16> = env::current_exe()
        .unwrap()
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect();
    let mut args: Vec<u16> = format!(
        "fixture --exact {case} --ignored --skip {}\0",
        marker_namespace()
    )
    .encode_utf16()
    .collect();
    let mut bytes = 0;
    unsafe { InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut bytes) };
    assert!(bytes > 0);
    let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    let list = storage.as_mut_ptr().cast();
    startup.lpAttributeList = list;
    let handle = job.handle().as_raw_handle();
    let mut info = PROCESS_INFORMATION::default();
    // The aligned backing store and job handle outlive the attribute list.
    unsafe {
        assert_ne!(InitializeProcThreadAttributeList(list, 1, 0, &mut bytes), 0);
        let ok = UpdateProcThreadAttribute(
            list,
            0,
            PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
            std::ptr::from_ref(&handle).cast(),
            size_of_val(&handle),
            null_mut(),
            null(),
        ) != 0
            && CreateProcessW(
                exe.as_ptr(),
                args.as_mut_ptr(),
                null(),
                null(),
                0,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_SUSPENDED,
                null(),
                null(),
                &startup.StartupInfo,
                &mut info,
            ) != 0;
        let error = io::Error::last_os_error();
        DeleteProcThreadAttributeList(list);
        assert!(ok, "{error}");
        let thread = OwnedHandle::from_raw_handle(info.hThread);
        let process = OwnedHandle::from_raw_handle(info.hProcess);
        // Only terminate the process returned by this CreateProcess call, never an unrelated handle.
        if job.check_launch(&process).is_err() || ResumeThread(thread.as_raw_handle()) == u32::MAX {
            TerminateProcess(process.as_raw_handle(), 1);
            WaitForSingleObject(process.as_raw_handle(), 5000);
            panic!("failed to start supervised fixture");
        }
        (process, info.dwProcessId)
    }
}

fn marker(pid: u32) -> PathBuf {
    env::temp_dir().join(format!("aio-plugin-job-{}-{pid}.ready", marker_namespace()))
}

fn child(case: &str) -> process::Child {
    Command::new(env::current_exe().unwrap())
        .args(["--exact", case, "--ignored", "--skip", marker_namespace()])
        .spawn()
        .unwrap()
}

fn fixture() -> bool {
    env::args().any(|arg| arg.starts_with("fixture_guard_"))
}

#[test]
#[ignore]
fn leaf() {
    if fixture() {
        thread::sleep(LONG * 2);
    }
}

#[test]
#[ignore]
fn middle() {
    if fixture() {
        let mut leaf = child("leaf");
        fs::write(marker(process::id()), leaf.id().to_string()).unwrap();
        leaf.wait().unwrap();
    }
}

fn tree(exit: bool) {
    if fixture() {
        let mut middle = child("middle");
        fs::write(marker(process::id()), middle.id().to_string()).unwrap();
        if exit {
            while !marker(middle.id()).exists() {
                thread::sleep(Duration::from_millis(5));
            }
            process::exit(37);
        }
        middle.wait().unwrap();
    }
}

#[test]
#[ignore]
fn live_tree() {
    tree(false);
}

#[test]
#[ignore]
fn exiting_tree() {
    tree(true);
}

fn descendant(pid: u32) -> (OwnedHandle, u32) {
    let path = marker(pid);
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(id) = fs::read_to_string(&path).ok().and_then(|s| s.parse().ok()) {
            fs::remove_file(path).unwrap();
            let raw = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, id) };
            assert!(!raw.is_null());
            return (unsafe { OwnedHandle::from_raw_handle(raw) }, id);
        }
        assert!(Instant::now() < deadline, "missing child of {pid}");
        thread::sleep(Duration::from_millis(10));
    }
}

fn check(processes: &[&OwnedHandle], exited: bool) {
    for p in processes {
        let result =
            unsafe { WaitForSingleObject(p.as_raw_handle(), if exited { 5000 } else { 0 }) };
        assert_eq!(result, if exited { WAIT_OBJECT_0 } else { WAIT_TIMEOUT });
    }
}

#[test]
fn timeout_reaps_only_its_own_tree() {
    let other = PluginJob::new(128 * MIB, LONG).unwrap();
    let retained = other.revoker();
    let (sibling, id) = start(&other, "live_tree");
    let (child, id) = descendant(id);
    let (leaf, _) = descendant(id);
    let timeout = Duration::from_secs(2);
    let begin = Instant::now();
    let job = PluginJob::new(128 * MIB, timeout).unwrap();
    let (root, id) = start(&job, "live_tree");
    let (a, id) = descendant(id);
    let (b, _) = descendant(id);
    check(&[&root, &a, &b], false);
    let unrelated = PluginJob::new(128 * MIB, LONG).unwrap();
    assert_eq!(
        unrelated.wait(&root).unwrap_err().kind(),
        io::ErrorKind::InvalidInput
    );
    check(&[&root, &a, &b], false);
    assert_eq!(job.wait(&root).unwrap(), Outcome::TimedOut);
    assert!(begin.elapsed() >= timeout && begin.elapsed() < LONG);
    check(&[&root, &a, &b], true);
    check(&[&sibling, &child, &leaf], false);
    drop(other);
    check(&[&sibling, &child, &leaf], true);
    assert!(!retained.revoke().unwrap());
}

#[test]
fn a_job_cannot_register_a_second_launch() {
    let job = PluginJob::new(128 * MIB, LONG).unwrap();
    let (root, id) = start(&job, "live_tree");
    let (child, id) = descendant(id);
    let (leaf, _) = descendant(id);
    assert_eq!(
        job.check_launch(&root).unwrap_err().kind(),
        io::ErrorKind::AlreadyExists
    );
    assert!(job.revoker().revoke().unwrap());
    assert_eq!(job.wait(&root).unwrap(), Outcome::Revoked);
    check(&[&root, &child, &leaf], true);
}

#[test]
fn revoke_interrupts_wait_and_spares_sibling_and_replacement() {
    let other = PluginJob::new(128 * MIB, LONG).unwrap();
    let (sibling, id) = start(&other, "live_tree");
    let (child, id) = descendant(id);
    let (leaf, _) = descendant(id);
    let job = PluginJob::new(128 * MIB, LONG).unwrap();
    let revoker = job.revoker();
    let second = job.revoker();
    let (root, id) = start(&job, "live_tree");
    let begin = Instant::now();
    thread::scope(|scope| {
        let waiter = scope.spawn(|| job.wait(&root));
        let (a, id) = descendant(id);
        let (b, _) = descendant(id);
        check(&[&root, &a, &b], false);
        assert!(!waiter.is_finished());
        assert!(revoker.revoke().unwrap());
        assert!(!second.revoke().unwrap());
        assert_eq!(waiter.join().unwrap().unwrap(), Outcome::Revoked);
        check(&[&root, &a, &b], true);
    });
    assert!(begin.elapsed() < LONG);
    let replacement = PluginJob::new(128 * MIB, LONG).unwrap();
    let (next, id) = start(&replacement, "live_tree");
    let (a, id) = descendant(id);
    let (b, _) = descendant(id);
    assert!(!revoker.revoke().unwrap());
    check(&[&next, &a, &b, &sibling, &child, &leaf], false);
    drop(replacement);
    check(&[&next, &a, &b], true);
    drop(other);
    check(&[&sibling, &child, &leaf], true);
}

#[test]
fn revoke_before_launch_is_final() {
    let job = PluginJob::new(128 * MIB, LONG).unwrap();
    let revoker = job.revoker();
    assert!(revoker.revoke().unwrap());
    assert!(!revoker.revoke().unwrap());
    let current = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, process::id()) };
    assert!(!current.is_null());
    let current = unsafe { OwnedHandle::from_raw_handle(current) };
    assert_eq!(
        job.check_launch(&current).unwrap_err().kind(),
        io::ErrorKind::PermissionDenied
    );
}

#[test]
fn deadline_reaps_descendants_even_after_root_exit_without_wait() {
    let job = PluginJob::new(128 * MIB, Duration::from_secs(2)).unwrap();
    let (root, id) = start(&job, "exiting_tree");
    check(&[&root], true);
    let (a, id) = descendant(id);
    let (b, _) = descendant(id);
    check(&[&a, &b], true);
    assert!(!job.revoker().revoke().unwrap());
    assert_eq!(job.wait(&root).unwrap(), Outcome::Exited(37));
}

#[test]
fn root_exit_preserves_code_and_reaps_descendants() {
    let job = PluginJob::new(128 * MIB, LONG).unwrap();
    let (root, id) = start(&job, "exiting_tree");
    // The root reads the middle process's marker before we remove it.
    check(&[&root], true);
    let (a, id) = descendant(id);
    let (b, _) = descendant(id);
    check(&[&a, &b], false);
    let revoker = job.revoker();
    assert!(!revoker.revoke().unwrap());
    assert_eq!(job.wait(&root).unwrap(), Outcome::Exited(37));
    assert!(!revoker.revoke().unwrap());
    check(&[&root, &a, &b], true);
}

#[test]
#[ignore]
fn owner() {
    if fixture() {
        let job = PluginJob::new(128 * MIB, LONG).unwrap();
        let (root, id) = start(&job, "live_tree");
        fs::write(marker(process::id()), id.to_string()).unwrap();
        job.wait(&root).unwrap();
    }
}

#[test]
fn forced_owner_exit_closes_the_last_job_handle() {
    let mut owner = child("owner");
    let (root, id) = descendant(owner.id());
    let (middle, id) = descendant(id);
    let (leaf, _) = descendant(id);
    check(&[&root, &middle, &leaf], false);
    owner.kill().unwrap();
    owner.wait().unwrap();
    check(&[&root, &middle, &leaf], true);
}

fn allocate() -> Vec<u8> {
    let mut bytes = Vec::new();
    if bytes.try_reserve_exact(48 * MIB).is_ok() {
        bytes.resize(48 * MIB, 1);
    }
    bytes
}

#[test]
#[ignore]
fn memory_child() {
    if fixture() {
        process::exit(if allocate().is_empty() { 42 } else { 0 });
    }
}

#[test]
#[ignore]
fn memory_root() {
    if fixture() {
        let held = allocate();
        assert!(!held.is_empty());
        let code = child("memory_child").wait().unwrap().code().unwrap();
        std::hint::black_box(held);
        process::exit(code);
    }
}

#[test]
fn aggregate_commit_is_enforced_across_processes() {
    for (limit, expected) in [(160, 0), (80, 42)] {
        let job = PluginJob::new(limit * MIB, LONG).unwrap();
        let (root, _) = start(&job, "memory_root");
        assert_eq!(job.wait(&root).unwrap(), Outcome::Exited(expected));
    }
}

#[test]
fn invalid_limits_are_rejected() {
    assert!(PluginJob::new(0, LONG).is_err());
    assert!(PluginJob::new(MIB, Duration::ZERO).is_err());
    assert!(PluginJob::new(MIB, Duration::MAX).is_err());
    let rounded = Duration::from_millis(INFINITE.into()) - Duration::from_nanos(1);
    assert!(PluginJob::new(MIB, rounded).is_err());
}

#[test]
fn deadline_is_enforced_before_the_owner_waits() {
    let job = PluginJob::new(128 * MIB, Duration::from_secs(2)).unwrap();
    let revoker = job.revoker();
    let (root, id) = start(&job, "live_tree");
    let (middle, id) = descendant(id);
    let (leaf, _) = descendant(id);
    check(&[&root, &middle, &leaf], true);
    assert!(!revoker.revoke().unwrap());
    assert_eq!(job.wait(&root).unwrap(), Outcome::TimedOut);
    assert!(!revoker.revoke().unwrap());
}
