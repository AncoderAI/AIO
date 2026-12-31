#![cfg(windows)]

#[path = "../src/plugin_job.rs"]
mod plugin_job;
#[path = "../src/plugin_scope.rs"]
mod plugin_scope;

use plugin_job::{Outcome, PluginJob};
use plugin_scope::{ProjectScope, Registration};
use std::{
    env, fs, io,
    io::Write,
    mem::size_of,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener, TcpStream},
    os::windows::{
        ffi::OsStrExt,
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    process,
    ptr::{from_ref, null, null_mut},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use windows_sys::Win32::{
    Foundation::{LocalFree, GENERIC_WRITE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT},
    Security::{
        Authorization::*,
        Isolation::{CreateAppContainerProfile, DeleteAppContainerProfile},
        *,
    },
    Storage::FileSystem::*,
    System::Threading::*,
};

const DENIED: u32 = 73;
const SOCKET_TIMEOUT: u32 = 74;
const ISOLATED: u32 = 75;

#[test]
#[ignore = "only run by the supervised AppContainer test"]
fn probe() {
    let Some(path) = env::var_os("PROBE_FILE") else {
        return;
    };
    assert!(fs::File::open(env::current_exe().unwrap()).is_ok());
    if env::var_os("PROBE_HOLD").is_some() {
        let held = fs::File::open(&path).unwrap();
        held.lock().unwrap();
        thread::sleep(Duration::from_secs(60));
        panic!("fixture outlived its job");
    }
    if let Some(own) = env::var_os("PROBE_OWN") {
        let expected = env::var("PROBE_EXPECTED").unwrap();
        assert_eq!(fs::read(&own).unwrap(), expected.as_bytes());
        for access in [GENERIC_WRITE, DELETE] {
            let request = fs::OpenOptions::new().access_mode(access).open(&own);
            assert_eq!(request.unwrap_err().raw_os_error(), Some(5));
        }
    }
    let read = fs::File::open(&path);
    let write = fs::OpenOptions::new().write(true).open(&path);
    for (result, base) in [(read, 10000), (write, 20000)] {
        match result {
            Ok(_) => process::exit(base),
            Err(e) if e.raw_os_error() == Some(5) => {} // ERROR_ACCESS_DENIED
            Err(e) => process::exit(base + e.raw_os_error().unwrap_or(999)),
        }
    }
    let delete = fs::OpenOptions::new().access_mode(DELETE).open(&path);
    assert_eq!(delete.unwrap_err().raw_os_error(), Some(5));
    if env::var_os("PROBE_OWN").is_some() {
        process::exit(ISOLATED as i32);
    }
    let addr: SocketAddr = env::var("PROBE_ADDR").unwrap().parse().unwrap();
    assert!(addr.ip().is_loopback());
    // Wait for Winsock itself. The job watchdog timing out is always a failure.
    match TcpStream::connect(addr) {
        Ok(_) => process::exit(30000),
        Err(e) => process::exit(match e.raw_os_error() {
            Some(10013) => DENIED as i32,         // WSAEACCES
            Some(10060) => SOCKET_TIMEOUT as i32, // WSAETIMEDOUT
            code => 30000 + code.unwrap_or(999),
        }),
    }
}

fn wide(value: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
    value.as_ref().encode_wide().chain([0]).collect()
}

struct Container(PSID, Vec<u16>);
impl Drop for Container {
    fn drop(&mut self) {
        unsafe {
            FreeSid(self.0);
            let hr = DeleteAppContainerProfile(self.1.as_ptr());
            if !std::thread::panicking() {
                assert_eq!(hr, 0);
            }
        }
    }
}

struct Scratch(PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        for name in ["probe.exe", "private", "second"] {
            let _ = fs::remove_file(self.0.join(name));
        }
        let result = fs::remove_dir(&self.0);
        if !std::thread::panicking() {
            result.unwrap();
        }
    }
}

fn sid_string(sid: PSID) -> String {
    let mut sid_text = null_mut();
    unsafe {
        assert_ne!(ConvertSidToStringSidW(sid, &mut sid_text), 0);
        let mut len = 0;
        while *sid_text.add(len) != 0 {
            len += 1;
        }
        let sid = String::from_utf16_lossy(std::slice::from_raw_parts(sid_text, len));
        LocalFree(sid_text.cast());
        sid
    }
}

// Grant read/execute only on a new copy of this test binary, never on Cargo outputs.
fn copy_fixture(path: &Path, sid: &str) {
    let mut copy = create_file(path, &format!("D:P(A;;FA;;;OW)(A;;GRGX;;;{sid})"));
    io::copy(
        &mut fs::File::open(env::current_exe().unwrap()).unwrap(),
        &mut copy,
    )
    .unwrap();
}

fn create_file(path: &Path, acl: &str) -> fs::File {
    let mut descriptor = null_mut();
    unsafe {
        assert_ne!(
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                wide(acl).as_ptr(),
                SDDL_REVISION_1,
                &mut descriptor,
                null_mut()
            ),
            0
        );
        let attrs = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor,
            bInheritHandle: 0,
        };
        let raw = CreateFileW(
            wide(path).as_ptr(),
            GENERIC_WRITE,
            0,
            &attrs,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            null_mut(),
        );
        let error = io::Error::last_os_error();
        LocalFree(descriptor);
        assert_ne!(raw, INVALID_HANDLE_VALUE, "{error}");
        fs::File::from_raw_handle(raw)
    }
}

enum Probe<'a> {
    Loopback(SocketAddr),
    Project(&'a Path, &'a str),
    Hold,
    UnexpectedCapability,
}

// Drop the kill-on-close job before waiting for the image to be released,
// including when a launch check or test assertion panics.
struct Running {
    registration: Option<Registration>,
    job: PluginJob,
    root: Root,
}

struct Root(OwnedHandle);

impl Drop for Root {
    fn drop(&mut self) {
        let status = unsafe { WaitForSingleObject(self.0.as_raw_handle(), 5000) };
        if !thread::panicking() {
            assert_eq!(status, WAIT_OBJECT_0);
        }
    }
}

impl Running {
    fn wait(self) -> Outcome {
        self.job.wait(&self.root.0).unwrap()
    }
}

fn start(
    scope: &ProjectScope,
    exe: &Path,
    private: &Path,
    probe: &Probe<'_>,
    sid: PSID,
) -> io::Result<Running> {
    let job = PluginJob::new(128 << 20, Duration::from_secs(45)).unwrap();
    let handle = job.handle().as_raw_handle();
    // Synthetic capability SID S-1-15-3-314159265. No fixture grants it access.
    let mut synthetic = [0x201u32, 15u32.to_be(), 3, 314159265];
    let mut capability = SID_AND_ATTRIBUTES {
        Sid: synthetic.as_mut_ptr().cast(),
        Attributes: 4, // SE_GROUP_ENABLED
    };
    let mut caps = SECURITY_CAPABILITIES {
        AppContainerSid: sid,
        ..Default::default()
    };
    if matches!(probe, Probe::UnexpectedCapability) {
        caps.Capabilities = &mut capability;
        caps.CapabilityCount = 1;
    }
    let mut args = wide("probe --exact probe --ignored --test-threads=1");
    let mut block: Vec<_> = "PROBE_FILE="
        .encode_utf16()
        .chain(private.as_os_str().encode_wide())
        .chain([0])
        .collect();
    match probe {
        Probe::Hold | Probe::UnexpectedCapability => block.extend(wide("PROBE_HOLD=1")),
        Probe::Loopback(addr) => block.extend(wide(format!("PROBE_ADDR={addr}"))),
        Probe::Project(own, expected) => {
            block.extend("PROBE_OWN=".encode_utf16());
            block.extend(wide(own));
            block.extend(wide(format!("PROBE_EXPECTED={expected}")));
        }
    }
    let dir = exe.parent().unwrap();
    for key in ["LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "USERPROFILE"] {
        block.extend(format!("{key}=").encode_utf16());
        block.extend(wide(dir));
    }
    let mut root = [0u16; 261];
    let n = unsafe {
        windows_sys::Win32::System::SystemInformation::GetWindowsDirectoryW(
            root.as_mut_ptr(),
            root.len() as u32,
        )
    } as usize;
    assert!(n > 0 && n < root.len());
    block.extend("SystemRoot=".encode_utf16());
    block.extend_from_slice(&root[..=n]);
    block.push(0);
    let exe = wide(exe);
    let cwd = wide(dir);
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    let mut info = PROCESS_INFORMATION::default();
    let mut bytes = 0;
    unsafe {
        InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut bytes);
        assert!(bytes > 0);
        let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        let list = storage.as_mut_ptr().cast();
        startup.lpAttributeList = list;
        assert_ne!(InitializeProcThreadAttributeList(list, 2, 0, &mut bytes), 0);
        let ok = UpdateProcThreadAttribute(
            list,
            0,
            PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
            from_ref(&handle).cast(),
            size_of_val(&handle),
            null_mut(),
            null(),
        ) != 0
            && (sid.is_null()
                || UpdateProcThreadAttribute(
                    list,
                    0,
                    PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES as usize,
                    from_ref(&caps).cast(),
                    size_of_val(&caps),
                    null_mut(),
                    null(),
                ) != 0)
            && CreateProcessW(
                exe.as_ptr(),
                args.as_mut_ptr(),
                null(),
                null(),
                0,
                EXTENDED_STARTUPINFO_PRESENT
                    | CREATE_NO_WINDOW
                    | CREATE_SUSPENDED
                    | CREATE_UNICODE_ENVIRONMENT,
                block.as_ptr().cast(),
                cwd.as_ptr(),
                &startup.StartupInfo,
                &mut info,
            ) != 0;
        let error = io::Error::last_os_error();
        DeleteProcThreadAttributeList(list);
        assert!(ok, "create supervised AppContainer: {error}");
        let mut running = Running {
            registration: None,
            job,
            root: Root(OwnedHandle::from_raw_handle(info.hProcess)),
        };
        let thread = OwnedHandle::from_raw_handle(info.hThread);

        running.registration = Some(scope.resume(&running.job, &running.root.0, &thread)?);
        Ok(running)
    }
}

fn run(exe: &Path, private: &Path, probe: Probe<'_>, sid: PSID) -> Outcome {
    let unix_ms = || {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis()
    };
    let begin = unix_ms();
    let scope = ProjectScope::new(&sid_string(sid)).unwrap();
    let running = start(&scope, exe, private, &probe, sid).unwrap();
    let pid = unsafe { GetProcessId(running.root.0.as_raw_handle()) };
    let outcome = running.wait();
    if let Probe::Loopback(addr) = probe {
        eprintln!(
            "TCP {addr} pid={pid} image={exe:?} sid={} window_unix_ms={begin}..{} outcome={outcome:?}",
            sid_string(sid), unix_ms()
        );
    }
    outcome
}

#[test]
fn private_file_denied_and_ipv4_loopback_unreachable() {
    check_isolation(Ipv4Addr::LOCALHOST.into());
}

#[test]
fn private_file_denied_and_ipv6_loopback_unreachable() {
    check_isolation(Ipv6Addr::LOCALHOST.into());
}

fn fixture(label: &str) -> (Container, Scratch, String) {
    let name = format!(
        "aio.probe.{label}.{}.{}",
        process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    );
    let mut sid = null_mut();
    let profile = wide(&name);
    assert_eq!(
        unsafe {
            CreateAppContainerProfile(
                profile.as_ptr(),
                profile.as_ptr(),
                profile.as_ptr(),
                null(),
                0,
                &mut sid,
            )
        },
        0
    );
    let container = Container(sid, profile);
    let dir = env::temp_dir().join(name);
    fs::create_dir(&dir).unwrap();
    let scratch = Scratch(dir);
    let sid = sid_string(container.0);
    copy_fixture(&scratch.0.join("probe.exe"), &sid);
    (container, scratch, sid)
}

fn check_isolation(ip: IpAddr) {
    let (container, scratch, _) = fixture(if ip.is_ipv4() { "4" } else { "6" });
    let exe = scratch.0.join("probe.exe");
    let private = scratch.0.join("private");
    create_file(&private, "D:P(A;;FA;;;OW)")
        .write_all(b"host")
        .unwrap();
    assert_eq!(fs::read(&private).unwrap(), b"host");
    let listener = TcpListener::bind((ip, 0)).unwrap();
    let addr = listener.local_addr().unwrap();
    let host_connect = || {
        let client = TcpStream::connect_timeout(&addr, Duration::from_secs(3)).unwrap();
        assert_eq!(listener.accept().unwrap().1, client.local_addr().unwrap());
    };
    host_connect();
    let result = run(&exe, &private, Probe::Loopback(addr), container.0);
    listener.set_nonblocking(true).unwrap();
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );
    host_connect();
    assert_eq!(fs::read(&private).unwrap(), b"host");
    // Non-connectivity alone does not establish the cause or authorize network access.
    match result {
        Outcome::Exited(DENIED) => eprintln!("{ip}: WSAEACCES (10013)"),
        Outcome::Exited(SOCKET_TIMEOUT) => {
            eprintln!("{ip}: WSAETIMEDOUT (10060), policy unconfirmed")
        }
        _ => panic!("{result:?}, exit bases: read 10000, write 20000, connect 30000 + OS error"),
    }
}

fn sentinel(dir: &Scratch, sid: &str, contents: &str) -> PathBuf {
    named_sentinel(dir, "private", sid, contents)
}

fn named_sentinel(dir: &Scratch, name: &str, sid: &str, contents: &str) -> PathBuf {
    let path = dir.0.join(name);
    create_file(&path, &format!("D:P(A;;FA;;;OW)(A;;GR;;;{sid})"))
        .write_all(contents.as_bytes())
        .unwrap();
    assert_eq!(fs::read(&path).unwrap(), contents.as_bytes());
    path
}

fn assert_running(instance: &Running, path: &Path) {
    // Only the resumed fixture locks this instance-specific file.
    let deadline = Instant::now() + Duration::from_secs(10);
    let file = fs::File::open(path).unwrap();
    loop {
        match file.try_lock() {
            Ok(()) => file.unlock().unwrap(),
            Err(fs::TryLockError::WouldBlock) => break,
            Err(e) => panic!("check {path:?}: {e}"),
        }
        assert!(Instant::now() < deadline, "fixture never held {path:?}");
        assert_eq!(
            unsafe { WaitForSingleObject(instance.root.0.as_raw_handle(), 10) },
            WAIT_TIMEOUT,
            "fixture exited before holding {path:?}"
        );
    }
    assert_eq!(
        unsafe { WaitForSingleObject(instance.root.0.as_raw_handle(), 0) },
        WAIT_TIMEOUT
    );
}

#[test]
fn revoking_a_running_container_leaves_the_other_running() {
    let (a, dir_a, sid_a) = fixture("revokeA");
    let (b, dir_b, sid_b) = fixture("revokeB");
    assert_ne!(sid_a, sid_b);
    let file_a = sentinel(&dir_a, &sid_a, "A");
    let file_b = sentinel(&dir_b, &sid_b, "B");
    let scope_a = ProjectScope::new(&sid_a).unwrap();
    let scope_b = ProjectScope::new(&sid_b).unwrap();
    let first = start(
        &scope_a,
        &dir_a.0.join("probe.exe"),
        &file_a,
        &Probe::Hold,
        a.0,
    )
    .unwrap();
    let second = start(
        &scope_b,
        &dir_b.0.join("probe.exe"),
        &file_b,
        &Probe::Hold,
        b.0,
    )
    .unwrap();
    assert_running(&first, &file_a);
    assert_running(&second, &file_b);

    let revoke_a = first.job.revoker();
    let revoke_a = thread::spawn(move || {
        assert!(revoke_a.revoke().unwrap());
        assert!(!revoke_a.revoke().unwrap());
        revoke_a
    })
    .join()
    .unwrap();
    assert_revoked(first);
    assert!(!revoke_a.revoke().unwrap());
    assert_eq!(fs::read(&file_a).unwrap(), b"A");
    assert_running(&second, &file_b);

    let revoke_b = second.job.revoker();
    assert!(revoke_b.revoke().unwrap());
    assert_eq!(second.wait(), Outcome::Revoked);
    assert!(!revoke_b.revoke().unwrap());
    assert_eq!(fs::read(&file_b).unwrap(), b"B");
}

#[test]
fn project_grant_rejects_wrong_container_and_unrestricted_process_before_resume() {
    for invalid in ["", "S-1-5-18", "S-1-15-2-1", "S-1-15-2-123\0suffix"] {
        assert!(ProjectScope::new(invalid).is_err());
    }
    let (_other, _other_dir, other_sid) = fixture("wrongGrant");
    let (owner, dir, sid) = fixture("identity");
    let exe = dir.0.join("probe.exe");
    let file = sentinel(&dir, &sid, "identity");
    let scope = ProjectScope::new(&sid).unwrap();
    let wrong = ProjectScope::new(&other_sid).unwrap();
    // A null SID omits the security attribute only for this negative control.
    for (grant, actual) in [(&wrong, owner.0), (&scope, null_mut())] {
        let error = start(grant, &exe, &file, &Probe::Hold, actual)
            .err()
            .expect("unexpected process identity admitted");
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    }
    let error = start(&scope, &exe, &file, &Probe::UnexpectedCapability, owner.0)
        .err()
        .expect("unexpected capability admitted");
    assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    let valid = start(&scope, &exe, &file, &Probe::Hold, owner.0).unwrap();
    assert_running(&valid, &file);
    scope.close().unwrap();
    assert_revoked(valid);
}

#[test]
fn dropping_a_live_registration_revokes_only_that_instance() {
    let (container, dir, sid) = fixture("earlyDrop");
    let exe = dir.0.join("probe.exe");
    let file = sentinel(&dir, &sid, "first");
    let scope = ProjectScope::new(&sid).unwrap();
    let mut first = start(&scope, &exe, &file, &Probe::Hold, container.0).unwrap();
    assert_running(&first, &file);
    drop(first.registration.take().unwrap());
    assert_revoked(first);
    let next = start(&scope, &exe, &file, &Probe::Hold, container.0).unwrap();
    assert_running(&next, &file);
    scope.close().unwrap();
    assert_revoked(next);
}

#[test]
fn closing_a_project_revokes_all_instances_but_preserves_other_grants() {
    let (a, dir_a, sid_a) = fixture("scopeA");
    let (b, dir_b, sid_b) = fixture("scopeB");
    assert_ne!(sid_a, sid_b);
    let exe_a = dir_a.0.join("probe.exe");
    let exe_b = dir_b.0.join("probe.exe");
    let file_a = sentinel(&dir_a, &sid_a, "A");
    let file_a2 = named_sentinel(&dir_a, "second", &sid_a, "A2");
    let file_b = sentinel(&dir_b, &sid_b, "B");
    let old = ProjectScope::new(&sid_a).unwrap();
    let other = ProjectScope::new(&sid_b).unwrap();
    let first = start(&old, &exe_a, &file_a, &Probe::Hold, a.0).unwrap();
    let second = start(&old, &exe_a, &file_a2, &Probe::Hold, a.0).unwrap();
    let peer = start(&other, &exe_b, &file_b, &Probe::Hold, b.0).unwrap();
    assert_running(&first, &file_a);
    assert_running(&second, &file_a2);
    assert_running(&peer, &file_b);

    old.close().unwrap();
    assert_revoked(first);
    assert_revoked(second);
    assert_running(&peer, &file_b);

    let renewed = ProjectScope::new(&sid_a).unwrap();
    let replacement = start(&renewed, &exe_a, &file_a, &Probe::Hold, a.0).unwrap();
    assert_running(&replacement, &file_a);
    old.close().unwrap();
    let denied = start(&old, &exe_a, &file_a2, &Probe::Hold, a.0)
        .err()
        .expect("closed scope resumed a new instance");
    assert_eq!(denied.kind(), io::ErrorKind::PermissionDenied);
    drop(old);
    assert_running(&replacement, &file_a);
    assert_running(&peer, &file_b);

    drop(renewed);
    assert_revoked(replacement);
    assert_running(&peer, &file_b);
    drop(other);
    assert_revoked(peer);
}

fn assert_revoked(instance: Running) {
    // Observe termination while the job owner and registration are still alive.
    assert_eq!(
        unsafe { WaitForSingleObject(instance.root.0.as_raw_handle(), 5000) },
        WAIT_OBJECT_0
    );
    assert_eq!(instance.wait(), Outcome::Revoked);
}

#[test]
fn project_files_are_isolated_across_projects_and_identity_rotation() {
    let (a, dir_a, sid_a) = fixture("a");
    let (b, dir_b, sid_b) = fixture("b");
    assert_ne!(sid_a, sid_b);

    let check = |container: &Container, own: &Path, expected: &str, other: &Path| {
        let exe = own.with_file_name("probe.exe");
        assert_eq!(
            run(&exe, other, Probe::Project(own, expected), container.0),
            Outcome::Exited(ISOLATED),
            "{expected} probing {other:?}"
        );
    };
    let file_a = sentinel(&dir_a, &sid_a, "project A");
    let file_b = sentinel(&dir_b, &sid_b, "project B");
    check(&a, &file_a, "project A", &file_b);
    check(&b, &file_b, "project B", &file_a);

    // Leave the original file and its grant intact after deleting A's profile.
    drop(a);
    let (next, dir_next, sid_next) = fixture("a2");
    assert_ne!(sid_next, sid_a);
    assert_ne!(sid_next, sid_b);
    let file_next = sentinel(&dir_next, &sid_next, "new A");
    check(&next, &file_next, "new A", &file_a);
    check(&next, &file_next, "new A", &file_b);
    check(&b, &file_b, "project B", &file_next);

    assert_eq!(fs::read(file_a).unwrap(), b"project A");
    assert_eq!(fs::read(file_b).unwrap(), b"project B");
    assert_eq!(fs::read(file_next).unwrap(), b"new A");
}
