#![cfg(windows)]

#[path = "../src/plugin_job.rs"]
mod plugin_job;

use plugin_job::{Outcome, PluginJob};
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
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use windows_sys::Win32::{
    Foundation::{LocalFree, GENERIC_WRITE, INVALID_HANDLE_VALUE},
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
        for name in ["probe.exe", "private"] {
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

fn check_token(process: &OwnedHandle, sid: PSID) {
    unsafe {
        let mut raw = null_mut();
        assert_ne!(
            OpenProcessToken(process.as_raw_handle(), TOKEN_QUERY, &mut raw),
            0,
            "{}",
            io::Error::last_os_error()
        );
        let token = OwnedHandle::from_raw_handle(raw);
        // Pointer-bearing results stay in the aligned buffer until inspected.
        let mut data = [0usize; 128];
        for class in [TokenIsAppContainer, TokenCapabilities, TokenAppContainerSid] {
            let mut size = 0;
            let ptr = data.as_mut_ptr();
            assert_ne!(
                GetTokenInformation(
                    token.as_raw_handle(),
                    class,
                    ptr.cast(),
                    size_of_val(&data) as u32,
                    &mut size
                ),
                0,
                "class {class}: {}",
                io::Error::last_os_error()
            );
            if class == TokenAppContainerSid {
                let actual = (*ptr.cast::<TOKEN_APPCONTAINER_INFORMATION>()).TokenAppContainer;
                assert!(!actual.is_null() && EqualSid(actual, sid) != 0);
            } else {
                // TokenCapabilities starts with TOKEN_GROUPS.GroupCount.
                assert_eq!(
                    *ptr.cast::<u32>(),
                    u32::from(class == TokenIsAppContainer),
                    "class {class}"
                );
            }
        }
    }
}

enum Probe<'a> {
    Loopback(SocketAddr),
    Project(&'a Path, &'a str),
}

fn run(exe: &Path, private: &Path, probe: Probe<'_>, sid: PSID) -> Outcome {
    let job = PluginJob::new(128 << 20, Duration::from_secs(45)).unwrap();
    let handle = job.handle().as_raw_handle();
    let caps = SECURITY_CAPABILITIES {
        AppContainerSid: sid,
        ..Default::default()
    };
    let mut args = wide("probe --exact probe --ignored --test-threads=1");
    let mut block: Vec<_> = "PROBE_FILE="
        .encode_utf16()
        .chain(private.as_os_str().encode_wide())
        .chain([0])
        .collect();
    match probe {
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
    let image = exe;
    let exe = wide(image);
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
            && UpdateProcThreadAttribute(
                list,
                0,
                PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES as usize,
                from_ref(&caps).cast(),
                size_of_val(&caps),
                null_mut(),
                null(),
            ) != 0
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
        let process = OwnedHandle::from_raw_handle(info.hProcess);
        let thread = OwnedHandle::from_raw_handle(info.hThread);
        check_token(&process, sid);
        job.check_launch(&process).unwrap();
        let unix_ms = || {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_millis()
        };
        let start = unix_ms();
        assert_eq!(ResumeThread(thread.as_raw_handle()), 1);
        let outcome = job.wait(&process).unwrap();
        if let Probe::Loopback(addr) = probe {
            eprintln!(
                "TCP {addr} pid={} image={image:?} sid={} window_unix_ms={start}..{} outcome={outcome:?}",
                info.dwProcessId, sid_string(sid), unix_ms()
            );
        }
        outcome
    }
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

#[test]
fn project_files_are_isolated_across_projects_and_identity_rotation() {
    let (a, dir_a, sid_a) = fixture("a");
    let (b, dir_b, sid_b) = fixture("b");
    assert_ne!(sid_a, sid_b);

    let sentinel = |dir: &Scratch, sid: &str, contents: &str| {
        let path = dir.0.join("private");
        create_file(&path, &format!("D:P(A;;FA;;;OW)(A;;GR;;;{sid})"))
            .write_all(contents.as_bytes())
            .unwrap();
        assert_eq!(fs::read(&path).unwrap(), contents.as_bytes());
        path
    };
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
