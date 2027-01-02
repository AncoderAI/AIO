use crate::plugin_review;
use aio_terminal_host::{Outcome, PluginJob, ProjectScope};
use std::{
    env, fs,
    io::{self, Read, Write},
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    ptr::{from_ref, null, null_mut},
    sync::mpsc::{self, Receiver, RecvTimeoutError},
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

pub const MODE: &str = "--aio-plugin-probe-v1";
pub const CHILD: &str = "--aio-plugin-probe-child-v1";
pub const LIMIT: Duration = Duration::from_secs(15);
const IMAGE: &str = "probe.exe";
const LOCK: &str = "running.lock";
const CLEAN_BUDGET: Duration = Duration::from_millis(500);
const CLEAN_RETRY_DELAY: Duration = Duration::from_millis(10);

fn wide(value: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
    value.as_ref().encode_wide().chain([0]).collect()
}

pub fn require_container() -> io::Result<()> {
    // Direct invocation outside the sandbox must not lock a caller's file.
    let mut raw = null_mut();
    unsafe {
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw) == 0 {
            return Err(io::Error::last_os_error());
        }
        let token = OwnedHandle::from_raw_handle(raw);
        let mut isolated = 0u32;
        let mut len = 0;
        if GetTokenInformation(
            token.as_raw_handle(),
            TokenIsAppContainer,
            (&mut isolated as *mut u32).cast(),
            4,
            &mut len,
        ) == 0
            || isolated != 1
        {
            return Err(io::Error::other("expected AppContainer"));
        }
    }
    Ok(())
}

fn hold_lock() -> io::Result<()> {
    require_container()?;
    let file = fs::File::open(env::current_exe()?.with_file_name(LOCK))?;
    file.lock()?;
    thread::sleep(LIMIT);
    Err(io::Error::other("probe outlived supervisor"))
}

// A derived SID alone fails CreateProcessW with ERROR_FILE_NOT_FOUND on
// Windows hosts that require the package profile. Never reuse an existing one.
struct Sid(PSID, Vec<u16>);
impl Drop for Sid {
    fn drop(&mut self) {
        unsafe {
            FreeSid(self.0);
        }
    }
}

impl Sid {
    fn create(name: &str) -> io::Result<Self> {
        let mut sid = null_mut();
        let name = wide(name);
        let hr = unsafe {
            CreateAppContainerProfile(
                name.as_ptr(),
                name.as_ptr(),
                name.as_ptr(),
                null(),
                0,
                &mut sid,
            )
        };
        if hr != 0 {
            return Err(io::Error::other(format!("create AppContainer: {hr:#x}")));
        }
        Ok(Self(sid, name))
    }

    fn text(&self) -> io::Result<String> {
        let mut text = null_mut();
        unsafe {
            if ConvertSidToStringSidW(self.0, &mut text) == 0 {
                return Err(io::Error::last_os_error());
            }
            let mut len = 0;
            while *text.add(len) != 0 {
                len += 1;
            }
            let value = String::from_utf16_lossy(std::slice::from_raw_parts(text, len));
            LocalFree(text.cast());
            Ok(value)
        }
    }
}

struct Acl(SECURITY_ATTRIBUTES);
impl Drop for Acl {
    fn drop(&mut self) {
        unsafe {
            LocalFree(self.0.lpSecurityDescriptor);
        }
    }
}

impl Acl {
    fn new(sddl: &str) -> io::Result<Self> {
        let mut attrs = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            ..Default::default()
        };
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                wide(sddl).as_ptr(),
                SDDL_REVISION_1,
                &mut attrs.lpSecurityDescriptor,
                null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(attrs))
    }
}

struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> io::Result<Self> {
        let dir = env::temp_dir().join(name);
        let acl = Acl::new("D:P(A;;FA;;;OW)")?;
        if unsafe { CreateDirectoryW(wide(&dir).as_ptr(), &acl.0) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(dir))
    }

    fn create(&self, name: &str, sid: &str, access: &str) -> io::Result<fs::File> {
        let acl = Acl::new(&format!("D:P(A;;FA;;;OW)(A;;{access};;;{sid})"))?;
        let handle = unsafe {
            CreateFileW(
                wide(self.0.join(name)).as_ptr(),
                GENERIC_WRITE,
                0,
                &acl.0,
                CREATE_NEW,
                FILE_ATTRIBUTE_NORMAL,
                null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        Ok(unsafe { fs::File::from_raw_handle(handle) })
    }

    fn clean(&self) -> io::Result<()> {
        let deadline = Instant::now() + CLEAN_BUDGET;
        let mut first = None;
        for name in [plugin_review::INPUT, LOCK, IMAGE] {
            if let Err(error) = remove(&self.0.join(name), false, deadline) {
                first.get_or_insert(error);
            }
        }
        if let Err(error) = remove(&self.0, true, deadline) {
            first.get_or_insert(error);
        }
        first.map_or(Ok(()), Err)
    }
}

fn remove(path: &Path, dir: bool, deadline: Instant) -> io::Result<()> {
    loop {
        let result = if dir {
            fs::remove_dir(path)
        } else {
            fs::remove_file(path)
        };
        match result {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error)
                if matches!(error.raw_os_error(), Some(32 | 33)) && Instant::now() < deadline =>
            {
                thread::sleep(CLEAN_RETRY_DELAY);
            }
            Err(error) => {
                return Err(io::Error::new(
                    error.kind(),
                    format!("remove {}: {error}", path.display()),
                ));
            }
        }
    }
}

fn launch(
    dir: &Path,
    sid: &Sid,
    job: &PluginJob,
    output: Option<io::PipeWriter>,
) -> io::Result<(OwnedHandle, OwnedHandle)> {
    let child = if output.is_some() {
        plugin_review::CHILD
    } else {
        CHILD
    };
    let handle = job.handle().as_raw_handle();
    let caps = SECURITY_CAPABILITIES {
        AppContainerSid: sid.0,
        ..Default::default()
    };
    let exe = wide(dir.join(IMAGE));
    let cwd = wide(dir);
    let mut args = wide(format!("{IMAGE} {child}"));
    let mut root = [0u16; 261];
    let n = unsafe {
        windows_sys::Win32::System::SystemInformation::GetWindowsDirectoryW(
            root.as_mut_ptr(),
            root.len() as u32,
        )
    } as usize;
    if n == 0 || n >= root.len() {
        return Err(io::Error::other("invalid Windows directory"));
    }
    let mut environment = Vec::new();
    for key in [
        "APPDATA",
        "LOCALAPPDATA",
        "SystemRoot",
        "TEMP",
        "TMP",
        "USERPROFILE",
    ] {
        environment.extend(format!("{key}=").encode_utf16());
        if key == "SystemRoot" {
            environment.extend_from_slice(&root[..=n]);
        } else {
            environment.extend(wide(dir));
        }
    }
    environment.push(0);
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    let mut info = PROCESS_INFORMATION::default();
    let mut bytes = 0;
    unsafe {
        // Only the review pipe writer may cross the process boundary.
        let writer = output
            .as_ref()
            .map_or(null_mut(), AsRawHandle::as_raw_handle);
        let count = 2 + u32::from(output.is_some());
        if output.is_some() {
            use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
            if SetHandleInformation(writer, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) == 0 {
                return Err(io::Error::last_os_error());
            }
            startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            startup.StartupInfo.hStdOutput = writer;
        }
        InitializeProcThreadAttributeList(null_mut(), count, 0, &mut bytes);
        if bytes == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        let list = storage.as_mut_ptr().cast();
        startup.lpAttributeList = list;
        if InitializeProcThreadAttributeList(list, count, 0, &mut bytes) == 0 {
            return Err(io::Error::last_os_error());
        }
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
            && (output.is_none()
                || UpdateProcThreadAttribute(
                    list,
                    0,
                    PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                    from_ref(&writer).cast(),
                    size_of_val(&writer),
                    null_mut(),
                    null(),
                ) != 0)
            && CreateProcessW(
                exe.as_ptr(),
                args.as_mut_ptr(),
                null(),
                null(),
                i32::from(output.is_some()),
                EXTENDED_STARTUPINFO_PRESENT
                    | CREATE_NO_WINDOW
                    | CREATE_SUSPENDED
                    | CREATE_UNICODE_ENVIRONMENT,
                environment.as_ptr().cast(),
                cwd.as_ptr(),
                &startup.StartupInfo,
                &mut info,
            ) != 0;
        let error = io::Error::last_os_error();
        DeleteProcThreadAttributeList(list);
        if !ok {
            return Err(io::Error::other(format!(
                "create AppContainer process: {error}"
            )));
        }
        Ok((
            OwnedHandle::from_raw_handle(info.hProcess),
            OwnedHandle::from_raw_handle(info.hThread),
        ))
    }
}

fn publish(line: &[u8]) -> io::Result<()> {
    let mut out = io::stdout().lock();
    out.write_all(line)?;
    out.flush()
}

pub type Input = Receiver<io::Result<usize>>;

fn cancelled(input: &Input, wait: Duration) -> io::Result<bool> {
    match input.recv_timeout(wait) {
        Ok(result) => result.map(|_| true),
        Err(RecvTimeoutError::Timeout) => Ok(false),
        Err(RecvTimeoutError::Disconnected) => Err(io::Error::other("stdin reader failed")),
    }
}

fn monitor(
    input: &Input,
    root: &OwnedHandle,
    lock: &fs::File,
    deadline: Instant,
) -> io::Result<()> {
    let mut ready = false;
    loop {
        if cancelled(input, Duration::from_millis(5))? {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(io::ErrorKind::TimedOut.into());
        }
        let held = if ready {
            false
        } else {
            match lock.try_lock() {
                Ok(()) => {
                    lock.unlock()?;
                    false
                }
                Err(fs::TryLockError::WouldBlock) => true,
                Err(e) => return Err(e.into()),
            }
        };
        if unsafe { WaitForSingleObject(root.as_raw_handle(), 0) } != WAIT_TIMEOUT {
            return Err(io::Error::other("probe exited unexpectedly"));
        }
        if held {
            publish(b"READY\n")?;
            ready = true;
        }
    }
}

fn supervise(
    dir: &Scratch,
    sid: &Sid,
    input: &Input,
    deadline: Instant,
    review: Option<&plugin_review::Request>,
) -> io::Result<Vec<u8>> {
    let text = sid.text()?;
    let scope = ProjectScope::new(&text)?;
    io::copy(
        &mut fs::File::open(env::current_exe()?)?,
        &mut dir.create(IMAGE, &text, "GRGX")?,
    )?;
    let (reader, writer, lock) = if let Some(request) = review {
        dir.create(plugin_review::INPUT, &text, "GR")?
            .write_all(&request.bytes)?;
        let (reader, writer) = io::pipe()?;
        (Some(reader), Some(writer), None)
    } else {
        drop(dir.create(LOCK, &text, "GR")?);
        (None, None, Some(fs::File::open(dir.0.join(LOCK))?))
    };
    if cancelled(input, Duration::ZERO)? {
        scope.close()?;
        return stopped(review);
    }
    // TerminateJobObject is asynchronous. Reserve time for the process to
    // signal and release its mapped image before deleting the scratch files.
    let run_deadline = deadline - Duration::from_millis(500);
    let job = PluginJob::new(
        128 << 20,
        run_deadline.saturating_duration_since(Instant::now()),
    )?;
    let (root, primary) = launch(&dir.0, sid, &job, writer)?;
    // Even cancellation during CreateProcess must reap the suspended root.
    let mut registration = None;
    let result = (|| {
        match cancelled(input, Duration::ZERO) {
            Ok(false) => (),
            stop => {
                job.revoker().revoke()?;
                return stop.map(|_| ());
            }
        }
        registration = Some(scope.resume(&job, &root, &primary)?);
        if let Some(lock) = &lock {
            return monitor(input, &root, lock, run_deadline);
        }
        loop {
            if cancelled(input, Duration::from_millis(5))? {
                return Err(io::ErrorKind::Interrupted.into());
            }
            match unsafe { WaitForSingleObject(root.as_raw_handle(), 0) } {
                WAIT_OBJECT_0 => return Ok(()),
                WAIT_TIMEOUT if Instant::now() < run_deadline => (),
                WAIT_TIMEOUT => return Err(io::ErrorKind::TimedOut.into()),
                _ => return Err(io::Error::last_os_error()),
            }
        }
    })();
    let closed = scope.close();
    drop(primary);
    let outcome = job.wait(&root);
    drop(registration);
    let remaining = deadline.saturating_duration_since(Instant::now());
    if unsafe { WaitForSingleObject(root.as_raw_handle(), remaining.as_millis() as u32) }
        != WAIT_OBJECT_0
    {
        return Err(io::Error::other("probe did not terminate"));
    }
    result?;
    closed?;
    let outcome = outcome?;
    if let Some(request) = review {
        if outcome != Outcome::Exited(0) {
            return Err(io::Error::other(format!("review child: {outcome:?}")));
        }
        return request.response(reader.ok_or_else(|| io::Error::other("missing review pipe"))?);
    }
    if outcome != Outcome::Revoked {
        return Err(io::Error::other("unexpected probe outcome"));
    }
    if let Some(lock) = lock {
        lock.try_lock()?;
    }
    stopped(review)
}

fn stopped(review: Option<&plugin_review::Request>) -> io::Result<Vec<u8>> {
    if review.is_some() {
        return Err(io::ErrorKind::Interrupted.into());
    }
    Ok(b"STOPPED\n".to_vec())
}

pub fn run(child: bool) -> io::Result<()> {
    if child {
        return hold_lock();
    }
    let deadline = Instant::now() + LIMIT;
    let (tx, input) = mpsc::channel();
    thread::Builder::new().spawn(move || {
        let _ = tx.send(io::stdin().read(&mut [0]));
    })?;
    sandbox(&input, deadline, None)
}

pub fn sandbox(
    input: &Input,
    deadline: Instant,
    review: Option<&plugin_review::Request>,
) -> io::Result<()> {
    let name = format!(
        "aio.probe.{}.{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(io::Error::other)?
            .as_nanos()
    );
    let sid = Sid::create(&name)?;
    let result = Scratch::new(&name).and_then(|dir| {
        let result = supervise(&dir, &sid, input, deadline, review);
        match (result, dir.clean()) {
            (Ok(line), Ok(())) => Ok(line),
            (Err(primary), Ok(())) => Err(primary),
            (Ok(_), Err(cleanup)) => Err(cleanup),
            (Err(primary), Err(cleanup)) => Err(io::Error::new(
                primary.kind(),
                format!("{primary}; cleanup failed: {cleanup}"),
            )),
        }
    });
    let hr = unsafe { DeleteAppContainerProfile(sid.1.as_ptr()) };
    let result = match (result, hr) {
        (result, 0) => result,
        (Ok(_), hr) => Err(io::Error::other(format!("delete AppContainer: {hr:#x}"))),
        (Err(primary), hr) => Err(io::Error::new(
            primary.kind(),
            format!("{primary}; delete AppContainer: {hr:#x}"),
        )),
    };
    let line = result?;
    if review.is_some() && cancelled(input, Duration::ZERO)? {
        return Err(io::ErrorKind::Interrupted.into());
    }
    if Instant::now() >= deadline {
        return Err(io::ErrorKind::TimedOut.into());
    }
    publish(&line)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::{
        os::windows::fs::OpenOptionsExt,
        sync::atomic::{AtomicU64, Ordering},
    };

    fn scratch() -> Scratch {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let name = format!(
            "aio.probe.test.{}.{}.{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        Scratch::new(&name).unwrap()
    }

    fn exclusive(path: &Path) -> fs::File {
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .share_mode(0)
            .open(path)
            .unwrap()
    }

    #[test]
    fn clean_retries_sharing_violation_until_handle_closes() {
        let dir = scratch();
        let path = dir.0.join(LOCK);
        let handle = exclusive(&path);
        let releaser = thread::spawn(move || {
            thread::sleep(Duration::from_millis(50));
            drop(handle);
        });

        dir.clean().unwrap();
        releaser.join().unwrap();
        assert!(!path.try_exists().unwrap());
        assert!(!dir.0.try_exists().unwrap());
    }

    #[test]
    fn clean_reports_persistent_sharing_violation_with_path() {
        let dir = scratch();
        let path = dir.0.join(LOCK);
        let handle = exclusive(&path);
        let started = Instant::now();

        let error = dir.clean().unwrap_err();
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "cleanup retry budget exceeded: {:?}",
            started.elapsed()
        );
        assert!(
            error.to_string().contains(path.to_string_lossy().as_ref()),
            "error does not name {path:?}: {error}"
        );

        drop(handle);
        dir.clean().unwrap();
        assert!(!dir.0.try_exists().unwrap());
    }
}
