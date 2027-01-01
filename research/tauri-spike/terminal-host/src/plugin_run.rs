//! Controlled execution of a host-authorized plugin package.
//!
//! The workbench host sends one strict frame naming an existing package root,
//! entry and explicit read-only paths. Every run creates a fresh AppContainer
//! identity and profile (deleted on completion), grants only package
//! read/execute plus the explicit read-only paths, runs under a
//! kill-on-close job, and emits structured metrics on stdout.
use aio_terminal_host::{
    parse_container_sid, AppContainerGrant, Outcome, PluginJob, ProjectScope, Registration,
};
use std::{
    ffi::{c_void, OsStr},
    io::{self, BufRead, BufReader, Read, Write},
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, IntoRawHandle, OwnedHandle},
    },
    path::{Component, Path, PathBuf},
    ptr::from_ref,
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc::{self, RecvTimeoutError},
        Arc,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use windows_sys::Win32::{
    Foundation::{
        CloseHandle, LocalFree, SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT, HLOCAL,
    },
    Security::{
        Authorization::ConvertSidToStringSidW,
        FreeSid,
        Isolation::{CreateAppContainerProfile, DeleteAppContainerProfile},
        PSID, SECURITY_CAPABILITIES,
    },
    System::{
        Pipes::CreatePipe,
        Threading::{
            CreateProcessW, DeleteProcThreadAttributeList, InitializeProcThreadAttributeList,
            UpdateProcThreadAttribute, CREATE_NO_WINDOW, CREATE_SUSPENDED,
            CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT, PROCESS_INFORMATION,
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_JOB_LIST,
            PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, STARTF_USESTDHANDLES, STARTUPINFOEXW,
        },
    },
};

pub const MODE: &str = "--aio-plugin-run-v1";
const REQUEST_LIMIT: usize = 256 * 1024;
const LINE_LIMIT: usize = 2 * MAX_PATH_BYTES;
const HEADER_LIMIT: usize = 256;
const MAX_ARGS: usize = 32;
const MAX_ARG_BYTES: usize = 4_096;
const MAX_READ_ONLY: usize = 16;
const MAX_PATH_BYTES: usize = 32_768;
const MIN_TIMEOUT_MS: u64 = 100;
const MAX_TIMEOUT_MS: u64 = 4_000;
const MIN_MEMORY: usize = 4 << 20;
const MAX_MEMORY: usize = 1 << 30;
const REQUEST_LIMIT_DURATION: Duration = Duration::from_secs(15);

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

struct Request {
    timeout_ms: u64,
    memory_bytes: usize,
    root: PathBuf,
    entry: PathBuf,
    args: Vec<String>,
    read_only: Vec<PathBuf>,
}

fn line<R: BufRead>(reader: &mut R, total: &mut usize, limit: usize) -> io::Result<Vec<u8>> {
    let mut buffer = Vec::new();
    let read = reader
        .by_ref()
        .take((limit + 1) as u64)
        .read_until(b'\n', &mut buffer)?;
    if read == 0 {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "unexpected end of request",
        ));
    }
    if buffer.len() > limit || buffer.last() != Some(&b'\n') {
        return Err(invalid("request line too long"));
    }
    *total += buffer.len();
    if *total > REQUEST_LIMIT {
        return Err(invalid("request too large"));
    }
    buffer.pop();
    if buffer.last() == Some(&b'\r') {
        return Err(invalid("request must use LF line endings"));
    }
    Ok(buffer)
}

fn parse_decimal(bytes: &[u8], limit: usize) -> io::Result<usize> {
    if bytes.is_empty() || bytes.len() > 20 || !bytes.iter().all(u8::is_ascii_digit) {
        return Err(invalid("invalid decimal field"));
    }
    let value = std::str::from_utf8(bytes)
        .map_err(|_| invalid("invalid decimal field"))?
        .parse::<usize>()
        .map_err(|_| invalid("invalid decimal field"))?;
    if value > limit {
        return Err(invalid("decimal field out of range"));
    }
    Ok(value)
}

fn decode_hex(bytes: &[u8], max_bytes: usize) -> io::Result<Vec<u8>> {
    if !bytes.len().is_multiple_of(2) || bytes.len() / 2 > max_bytes {
        return Err(invalid("invalid hex field"));
    }
    let nibble = |byte: u8| match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    };
    let mut output = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.as_chunks::<2>().0 {
        let high = nibble(pair[0]).ok_or_else(|| invalid("invalid hex field"))?;
        let low = nibble(pair[1]).ok_or_else(|| invalid("invalid hex field"))?;
        output.push((high << 4) | low);
    }
    Ok(output)
}

fn decode_text(bytes: &[u8], max_bytes: usize) -> io::Result<String> {
    let raw = decode_hex(bytes, max_bytes)?;
    if raw.contains(&0) {
        return Err(invalid("field contains NUL"));
    }
    String::from_utf8(raw).map_err(|_| invalid("field is not UTF-8"))
}

fn parse_request<R: BufRead>(reader: &mut R) -> io::Result<Request> {
    let mut total = 0usize;
    let header = line(reader, &mut total, HEADER_LIMIT)?;
    let fields: Vec<&[u8]> = header.split(|byte| *byte == b'\t').collect();
    if fields.len() != 5 || fields[0] != b"RUN" {
        return Err(invalid("invalid run header"));
    }
    let timeout_ms = parse_decimal(fields[1], MAX_TIMEOUT_MS as usize)? as u64;
    if timeout_ms < MIN_TIMEOUT_MS {
        return Err(invalid("timeout out of range"));
    }
    let memory_bytes = parse_decimal(fields[2], MAX_MEMORY)?;
    if memory_bytes < MIN_MEMORY {
        return Err(invalid("memory limit out of range"));
    }
    let arg_count = parse_decimal(fields[3], MAX_ARGS)?;
    let read_only_count = parse_decimal(fields[4], MAX_READ_ONLY)?;
    let root_text = decode_text(&line(reader, &mut total, LINE_LIMIT)?, MAX_PATH_BYTES)?;
    let entry_text = decode_text(&line(reader, &mut total, LINE_LIMIT)?, MAX_PATH_BYTES)?;
    let root = PathBuf::from(root_text);
    let entry = PathBuf::from(entry_text);
    if !root.is_absolute() || !entry.is_absolute() {
        return Err(invalid("paths must be absolute"));
    }
    let mut args = Vec::with_capacity(arg_count);
    for _ in 0..arg_count {
        let arg = decode_text(&line(reader, &mut total, LINE_LIMIT)?, MAX_ARG_BYTES)?;
        if arg.is_empty() {
            return Err(invalid("empty argument"));
        }
        args.push(arg);
    }
    let mut read_only = Vec::with_capacity(read_only_count);
    for _ in 0..read_only_count {
        let path = decode_text(&line(reader, &mut total, LINE_LIMIT)?, MAX_PATH_BYTES)?;
        let path = PathBuf::from(path);
        if !path.is_absolute() {
            return Err(invalid("read-only path must be absolute"));
        }
        read_only.push(path);
    }
    let end = line(reader, &mut total, 1)?;
    if !end.is_empty() {
        return Err(invalid("request terminator missing"));
    }
    Ok(Request {
        timeout_ms,
        memory_bytes,
        root,
        entry,
        args,
        read_only,
    })
}

fn canonical_dir(path: &Path, label: &'static str) -> io::Result<PathBuf> {
    let canonical = std::fs::canonicalize(path)?;
    if !std::fs::metadata(&canonical)?.is_dir() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, label));
    }
    Ok(canonical)
}

fn canonical_relative_file(root: &Path, entry: &Path) -> io::Result<PathBuf> {
    let candidate = std::fs::canonicalize(entry)?;
    let relative = candidate
        .strip_prefix(root)
        .map_err(|_| invalid("entry must be inside the package root"))?;
    if relative.as_os_str().is_empty()
        || !relative
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
    {
        return Err(invalid(
            "entry must be a relative path inside the package root",
        ));
    }
    if !std::fs::metadata(&candidate)?.is_file() {
        return Err(invalid("entry is not a file"));
    }
    Ok(candidate)
}

fn wide(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain(Some(0)).collect()
}

struct Profile {
    name: Vec<u16>,
    sid: Vec<u8>,
    sid_text: String,
    live: bool,
}

impl Profile {
    fn create() -> io::Result<Self> {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| io::Error::other("system time before epoch"))?
            .as_nanos();
        let pid = std::process::id();
        let name = format!("aio.run.{pid}.{stamp}");
        let name_wide = wide(OsStr::new(&name));
        let display = wide(OsStr::new("AIO plugin execution"));
        let description = wide(OsStr::new("Per-run AppContainer profile"));
        let mut raw_sid: PSID = std::ptr::null_mut();
        let result = unsafe {
            CreateAppContainerProfile(
                name_wide.as_ptr(),
                display.as_ptr(),
                description.as_ptr(),
                std::ptr::null(),
                0,
                &mut raw_sid,
            )
        };
        if result < 0 {
            return Err(io::Error::from_raw_os_error(result));
        }
        let mut sid_ptr: *mut u16 = std::ptr::null_mut();
        let ok = unsafe { ConvertSidToStringSidW(raw_sid, &mut sid_ptr) };
        unsafe { FreeSid(raw_sid) };
        if ok == 0 {
            unsafe { DeleteAppContainerProfile(name_wide.as_ptr()) };
            return Err(io::Error::last_os_error());
        }
        let mut length = 0usize;
        unsafe {
            while *sid_ptr.add(length) != 0 {
                length += 1;
            }
        }
        let sid_text =
            String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(sid_ptr, length) });
        unsafe { LocalFree(sid_ptr as HLOCAL) };
        let sid = match parse_container_sid(&sid_text) {
            Ok(sid) => sid,
            Err(error) => {
                unsafe { DeleteAppContainerProfile(name_wide.as_ptr()) };
                return Err(error);
            }
        };
        Ok(Self {
            name: name_wide,
            sid,
            sid_text,
            live: true,
        })
    }
}

impl Drop for Profile {
    fn drop(&mut self) {
        if self.live {
            self.live = false;
            unsafe { DeleteAppContainerProfile(self.name.as_ptr()) };
        }
    }
}

#[derive(Default)]
struct OutputStats {
    stdout_bytes: AtomicU64,
    stderr_bytes: AtomicU64,
    events: AtomicU64,
}

fn count_stream<R: Read>(mut reader: R, stats: &OutputStats, stdout: bool) {
    let target = if stdout {
        &stats.stdout_bytes
    } else {
        &stats.stderr_bytes
    };
    let mut buffer = [0u8; 16 * 1024];
    loop {
        let count = match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        target.fetch_add(count as u64, Ordering::Relaxed);
        if stdout {
            let lines = buffer[..count]
                .iter()
                .filter(|byte| **byte == b'\n')
                .count() as u64;
            stats.events.fetch_add(lines, Ordering::Relaxed);
        }
    }
}

fn make_pipe() -> io::Result<(OwnedHandle, HANDLE)> {
    let mut read: HANDLE = std::ptr::null_mut();
    let mut write: HANDLE = std::ptr::null_mut();
    let ok = unsafe { CreatePipe(&mut read, &mut write, std::ptr::null(), 0) };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((unsafe { OwnedHandle::from_raw_handle(read as _) }, write))
}

fn inherit(handle: HANDLE) -> io::Result<()> {
    if unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn environment_block(root: &Path) -> Vec<u16> {
    let windows = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());
    let system32 = format!("{windows}\\System32");
    let local = root.to_string_lossy().into_owned();
    let entries = [
        ("APPDATA", local.clone()),
        ("LOCALAPPDATA", local.clone()),
        (
            "PATH",
            format!("{system32};{system32}\\WindowsPowerShell\\v1.0"),
        ),
        ("SystemDrive", "C:".to_string()),
        ("SystemRoot", windows.clone()),
        ("TEMP", local.clone()),
        ("TMP", local.clone()),
        ("USERPROFILE", local),
        ("windir", windows),
    ];
    let mut block = Vec::new();
    for (key, value) in entries {
        block.extend(key.encode_utf16());
        block.push(b'=' as u16);
        block.extend(value.encode_utf16());
        block.push(0);
    }
    block.push(0);
    block
}

fn command_line(entry: &Path, args: &[String]) -> Vec<u16> {
    let mut command = format!("\"{}\"", entry.display());
    for arg in args {
        command.push(' ');
        if arg.contains([' ', '\t', '"']) {
            command.push('"');
            for ch in arg.chars() {
                if ch == '"' {
                    command.push('\\');
                }
                command.push(ch);
            }
            command.push('"');
        } else {
            command.push_str(arg);
        }
    }
    command.encode_utf16().chain(Some(0)).collect()
}

struct LaunchResult {
    root: OwnedHandle,
    registration: Registration,
    stdout: OwnedHandle,
    stderr: OwnedHandle,
}

type WindowsHandle = HANDLE;

fn launch(
    entry: &Path,
    working_dir: &Path,
    args: &[String],
    profile: &Profile,
    scope: &Arc<ProjectScope>,
    job: &PluginJob,
) -> io::Result<LaunchResult> {
    let nul = std::fs::OpenOptions::new().read(true).open("NUL")?;
    let nul_handle = nul.as_raw_handle() as WindowsHandle;
    inherit(nul_handle)?;
    let (stdout_read, stdout_write) = make_pipe()?;
    let (stderr_read, stderr_write) = make_pipe()?;
    inherit(stdout_write)?;
    inherit(stderr_write)?;
    let stdout_read_handle = stdout_read.as_raw_handle() as WindowsHandle;
    let stderr_read_handle = stderr_read.as_raw_handle() as WindowsHandle;
    if unsafe { SetHandleInformation(stdout_read_handle, HANDLE_FLAG_INHERIT, 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if unsafe { SetHandleInformation(stderr_read_handle, HANDLE_FLAG_INHERIT, 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let handles = [nul_handle, stdout_write, stderr_write];
    let job_handle = job.handle().as_raw_handle();
    let security = SECURITY_CAPABILITIES {
        AppContainerSid: profile.sid.as_ptr() as PSID,
        Capabilities: std::ptr::null_mut(),
        CapabilityCount: 0,
        Reserved: 0,
    };
    let attribute_count = 3;
    let mut attr_size = 0usize;
    unsafe {
        InitializeProcThreadAttributeList(std::ptr::null_mut(), attribute_count, 0, &mut attr_size);
    }
    if attr_size == 0 {
        return Err(io::Error::last_os_error());
    }
    let words = attr_size.div_ceil(size_of::<usize>());
    let mut attr_storage = vec![0usize; words];
    let attr_list = attr_storage.as_mut_ptr().cast::<c_void>();
    if unsafe {
        InitializeProcThreadAttributeList(attr_list.cast(), attribute_count, 0, &mut attr_size)
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    struct AttrGuard(*mut c_void);
    impl Drop for AttrGuard {
        fn drop(&mut self) {
            unsafe { DeleteProcThreadAttributeList(self.0.cast()) };
        }
    }
    let guard = AttrGuard(attr_list);
    let updated = unsafe {
        UpdateProcThreadAttribute(
            attr_list.cast(),
            0,
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
            handles.as_ptr().cast::<c_void>(),
            size_of_val(&handles),
            std::ptr::null_mut(),
            std::ptr::null(),
        ) != 0
            && UpdateProcThreadAttribute(
                attr_list.cast(),
                0,
                PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
                from_ref(&job_handle).cast::<c_void>(),
                size_of_val(&job_handle),
                std::ptr::null_mut(),
                std::ptr::null(),
            ) != 0
            && UpdateProcThreadAttribute(
                attr_list.cast(),
                0,
                PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES as usize,
                from_ref(&security).cast::<c_void>(),
                size_of_val(&security),
                std::ptr::null_mut(),
                std::ptr::null(),
            ) != 0
    };
    if !updated {
        let error = io::Error::last_os_error();
        drop(guard);
        return Err(io::Error::new(
            error.kind(),
            format!("attribute list: {error}"),
        ));
    }
    let mut startup: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = nul_handle;
    startup.StartupInfo.hStdOutput = stdout_write;
    startup.StartupInfo.hStdError = stderr_write;
    startup.lpAttributeList = attr_list.cast();
    let mut command = command_line(entry, args);
    let exe = wide(entry.as_os_str());
    let mut cwd = wide(working_dir.as_os_str());
    let env = environment_block(working_dir);
    let mut process = PROCESS_INFORMATION::default();
    let created = unsafe {
        CreateProcessW(
            exe.as_ptr(),
            command.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
            CREATE_SUSPENDED
                | CREATE_NO_WINDOW
                | CREATE_UNICODE_ENVIRONMENT
                | EXTENDED_STARTUPINFO_PRESENT,
            env.as_ptr().cast(),
            cwd.as_mut_ptr(),
            &startup.StartupInfo,
            &mut process,
        )
    };
    if created == 0 {
        let error = io::Error::last_os_error();
        drop(guard);
        return Err(io::Error::new(
            error.kind(),
            format!("create process: {error}"),
        ));
    }
    drop(guard);
    let root = unsafe { OwnedHandle::from_raw_handle(process.hProcess as _) };
    let thread = unsafe { OwnedHandle::from_raw_handle(process.hThread as _) };
    unsafe {
        CloseHandle(stdout_write);
        CloseHandle(stderr_write);
    }
    let reg = scope
        .resume(job, &root, &thread)
        .map_err(|error| io::Error::new(error.kind(), format!("resume: {error}")))?;
    drop(thread);
    drop(nul);
    Ok(LaunchResult {
        root,
        registration: reg,
        stdout: stdout_read,
        stderr: stderr_read,
    })
}

enum Event {
    Request(io::Result<Request>),
    Line(io::Result<Vec<u8>>),
    Eof,
    Job(io::Result<(Outcome, usize)>),
}

fn read_control<R: BufRead>(reader: &mut R, total: &mut usize, sender: &mpsc::Sender<Event>) {
    loop {
        match line(reader, total, LINE_LIMIT) {
            Ok(line) => {
                if sender.send(Event::Line(Ok(line))).is_err() {
                    return;
                }
            }
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => {
                let _ = sender.send(Event::Eof);
                return;
            }
            Err(error) => {
                let _ = sender.send(Event::Line(Err(error)));
                return;
            }
        }
    }
}

fn json_escape(message: &str) -> String {
    message
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace(['\r', '\n', '\t'], " ")
}

pub fn run() -> io::Result<()> {
    let (sender, receiver) = mpsc::channel::<Event>();
    let stdin_sender = sender.clone();
    thread::spawn(move || {
        let stdin = io::stdin();
        let mut reader = BufReader::new(stdin.lock());
        let mut total = 0usize;
        let request = parse_request(&mut reader);
        let valid = request.is_ok();
        if stdin_sender.send(Event::Request(request)).is_err() {
            return;
        }
        if valid {
            read_control(&mut reader, &mut total, &stdin_sender);
        }
    });

    let request = match receiver.recv_timeout(REQUEST_LIMIT_DURATION) {
        Ok(Event::Request(Ok(request))) => request,
        Ok(Event::Request(Err(error))) => return Err(error),
        Ok(_) => return Err(invalid("missing request")),
        Err(RecvTimeoutError::Timeout) => {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "request timed out"))
        }
        Err(RecvTimeoutError::Disconnected) => return Err(invalid("request channel closed")),
    };
    let started = Instant::now();
    let root_canonical = canonical_dir(&request.root, "package root is not a directory")?;
    let entry_canonical = canonical_relative_file(&root_canonical, &request.entry)?;
    let mut read_only = Vec::new();
    for path in &request.read_only {
        let canonical = std::fs::canonicalize(path)?;
        if canonical != root_canonical {
            read_only.push(canonical);
        }
    }

    let profile = Profile::create()?;
    let mut grants = Vec::new();
    grants.push(AppContainerGrant::grant(
        &profile.sid_text,
        &root_canonical,
        true,
    )?);
    for path in &read_only {
        grants.push(AppContainerGrant::grant(&profile.sid_text, path, false)?);
    }
    let setup_done = Instant::now();
    let job = PluginJob::new(
        request.memory_bytes,
        Duration::from_millis(request.timeout_ms) + Duration::from_secs(10),
    )?;
    let scope = Arc::new(ProjectScope::new(&profile.sid_text)?);
    let launch_started = Instant::now();
    let launched = launch(
        &entry_canonical,
        &root_canonical,
        &request.args,
        &profile,
        &scope,
        &job,
    )?;
    let launched_at = Instant::now();
    let prepare_ms = setup_done.duration_since(started).as_secs_f64() * 1000.0;
    let launch_ms = launched_at.duration_since(launch_started).as_secs_f64() * 1000.0;
    let mut registration = Some(launched.registration);
    let root = launched.root;
    let stats = Arc::new(OutputStats::default());
    let stdout_thread = {
        let handle = launched.stdout;
        let stats = stats.clone();
        thread::spawn(move || {
            let file = unsafe { std::fs::File::from_raw_handle(handle.into_raw_handle() as _) };
            count_stream(file, &stats, true);
        })
    };
    let stderr_thread = {
        let handle = launched.stderr;
        let stats = stats.clone();
        thread::spawn(move || {
            let file = unsafe { std::fs::File::from_raw_handle(handle.into_raw_handle() as _) };
            count_stream(file, &stats, false);
        })
    };
    let job_sender = sender.clone();
    thread::spawn(move || {
        let result = job.wait_with_peak(&root);
        let _ = job_sender.send(Event::Job(result));
    });
    drop(sender);

    let run_deadline = launched_at + Duration::from_millis(request.timeout_ms);
    let mut runtime_timeout = false;
    let mut job_result: Option<io::Result<(Outcome, usize)>> = None;
    let mut control_error: Option<String> = None;
    let mut closed = false;
    let mut run_ms = 0.0f64;
    while job_result.is_none() {
        let wait = run_deadline
            .saturating_duration_since(Instant::now())
            .min(Duration::from_millis(50));
        match receiver.recv_timeout(wait) {
            Ok(Event::Job(result)) => {
                run_ms = launched_at.elapsed().as_secs_f64() * 1000.0;
                job_result = Some(result);
            }
            Ok(Event::Line(Ok(line))) => {
                if line == b"CANCEL" {
                    if !closed {
                        let _ = scope.close();
                        closed = true;
                    }
                } else if !line.is_empty() {
                    control_error.get_or_insert_with(|| "invalid control frame".to_string());
                    if !closed {
                        let _ = scope.close();
                        closed = true;
                    }
                }
            }
            Ok(Event::Line(Err(error))) => {
                control_error.get_or_insert_with(|| error.to_string());
                if !closed {
                    let _ = scope.close();
                    closed = true;
                }
            }
            Ok(Event::Eof) => {
                if !closed {
                    let _ = scope.close();
                    closed = true;
                }
            }
            Ok(Event::Request(_)) => {}
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => {
                if !closed {
                    let _ = scope.close();
                    closed = true;
                }
            }
        }
        if Instant::now() >= run_deadline && job_result.is_none() {
            runtime_timeout = true;
            if !closed {
                let _ = scope.close();
                closed = true;
            }
            match receiver.recv_timeout(Duration::from_millis(700)) {
                Ok(Event::Job(result)) => {
                    run_ms = launched_at.elapsed().as_secs_f64() * 1000.0;
                    job_result = Some(result);
                }
                _ => {
                    job_result = Some(Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "plugin process tree did not exit after revocation",
                    )));
                }
            }
        }
    }
    let cleanup_started = Instant::now();
    if !closed {
        let _ = scope.close();
    }
    drop(registration.take());
    let _ = stdout_thread.join();
    let _ = stderr_thread.join();
    let mut cleanup_error = control_error;
    for grant in grants.into_iter().rev() {
        if let Err(error) = grant.revoke() {
            cleanup_error.get_or_insert(format!("revoke grant: {error}"));
        }
    }
    drop(profile);
    let cleanup_ms = cleanup_started.elapsed().as_secs_f64() * 1000.0;
    let duration_ms = started.elapsed().as_secs_f64() * 1000.0;

    let (status, exit_code, peak, outcome_error) = match job_result {
        Some(Ok((Outcome::Exited(code), peak))) => ("exited", Some(code), peak, None),
        Some(Ok((Outcome::TimedOut, peak))) => ("timed_out", None, peak, None),
        Some(Ok((Outcome::Revoked, peak))) if runtime_timeout => ("timed_out", None, peak, None),
        Some(Ok((Outcome::Revoked, peak))) => ("revoked", None, peak, None),
        Some(Err(error)) => ("failed", None, 0, Some(error.to_string())),
        None => ("failed", None, 0, Some("missing job outcome".to_string())),
    };
    let status = if cleanup_error.is_some() {
        "failed"
    } else {
        status
    };
    let error_message = cleanup_error.or(outcome_error);
    let stdout_bytes = stats.stdout_bytes.load(Ordering::Relaxed);
    let stderr_bytes = stats.stderr_bytes.load(Ordering::Relaxed);
    let output = format!(
        "{{\"schemaVersion\":1,\"status\":\"{status}\",\"exitCode\":{},\"durationMs\":{duration_ms:.2},\"prepareMs\":{prepare_ms:.2},\"launchMs\":{launch_ms:.2},\"runMs\":{run_ms:.2},\"cleanupMs\":{cleanup_ms:.2},\"peakCommitBytes\":{peak},\"outputBytes\":{},\"stdoutBytes\":{stdout_bytes},\"stderrBytes\":{stderr_bytes},\"eventCount\":{}{}}}",
        exit_code
            .map(|code| code.to_string())
            .unwrap_or_else(|| "null".to_string()),
        stdout_bytes + stderr_bytes,
        stats.events.load(Ordering::Relaxed),
        error_message
            .map(|message| format!(",\"error\":\"{}\"", json_escape(&message)))
            .unwrap_or_default(),
    );
    let stdout = io::stdout();
    let mut lock = stdout.lock();
    writeln!(lock, "RESULT {output}")?;
    lock.flush()?;
    Ok(())
}
