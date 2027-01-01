//! One unnamed job per trusted instance. This limits process lifetime and
//! aggregate committed memory only. It provides no file or network isolation.
use std::{
    io,
    mem::size_of,
    os::windows::io::{AsHandle, AsRawHandle, BorrowedHandle, FromRawHandle, OwnedHandle},
    ptr,
    sync::{mpsc, Arc, Mutex, Weak},
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::{
        JobObjects::{
            CreateJobObjectW, IsProcessInJob, JobObjectBasicAccountingInformation,
            JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
            TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_JOB_MEMORY,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
        Threading::{GetExitCodeProcess, WaitForSingleObject, INFINITE},
    },
};

/// The first terminal outcome recorded for a plugin instance.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// The root process exited with this Windows exit code.
    Exited(u32),
    /// The job reached its deadline.
    TimedOut,
    /// The host revoked the job before its deadline.
    Revoked,
}

/// A revocation handle that does not keep the job alive.
#[derive(Clone)]
pub struct PluginJobRevoker(Weak<Mutex<State>>);

impl PluginJobRevoker {
    /// Returns true only if this call resolved the job as [`Outcome::Revoked`].
    pub fn revoke(&self) -> io::Result<bool> {
        let Some(shared) = self.0.upgrade() else {
            return Ok(false);
        };
        let mut state = shared
            .lock()
            .map_err(|_| io::Error::other("job lock poisoned"))?;
        if state.result.is_some() {
            return Ok(false);
        }
        Ok(state.resolve(true)? == Some(Outcome::Revoked))
    }
}

struct State {
    job: Weak<OwnedHandle>,
    root: Option<OwnedHandle>,
    deadline: Instant,
    result: Option<Result<Outcome, i32>>,
}

impl State {
    // Serialize the zero-time exit probe, termination and publication. Never
    // hold this lock across a blocking process wait or a watchdog join.
    fn resolve(&mut self, revoke: bool) -> io::Result<Option<Outcome>> {
        if let Some(result) = self.result {
            return result.map(Some).map_err(io::Error::from_raw_os_error);
        }
        let Some(job) = self.job.upgrade() else {
            return Ok(None);
        };
        let mut exited = None;
        if let Some(root) = &self.root {
            let process = root.as_raw_handle();
            match unsafe { WaitForSingleObject(process, 0) } {
                WAIT_OBJECT_0 => {
                    let mut code = 0;
                    if unsafe { GetExitCodeProcess(process, &mut code) } == 0 {
                        return self.fail();
                    }
                    exited = Some(Outcome::Exited(code));
                }
                WAIT_TIMEOUT => (),
                _ => return self.fail(),
            }
        }
        let outcome = if let Some(exit) = exited {
            exit
        } else if Instant::now() >= self.deadline {
            Outcome::TimedOut
        } else if revoke {
            Outcome::Revoked
        } else {
            return Ok(None);
        };
        // A completed root may still have live descendants, even when the
        // watchdog is the first observer and the owner has not called wait.
        if unsafe { TerminateJobObject(job.as_raw_handle(), 1) } == 0 {
            return self.fail();
        }
        self.result = Some(Ok(outcome));
        Ok(Some(outcome))
    }

    fn fail(&mut self) -> io::Result<Option<Outcome>> {
        let error = io::Error::last_os_error();
        self.result = Some(Err(error.raw_os_error().unwrap()));
        Err(error)
    }
}

/// Owns a single instance's process tree. Dropping the last job handle kills
/// remaining processes. Job limits alone provide no file or network isolation.
pub struct PluginJob {
    job: Arc<OwnedHandle>,
    state: Arc<Mutex<State>>,
    stop: mpsc::Sender<()>,
    watchdog: Option<thread::JoinHandle<io::Result<()>>>,
    deadline: Instant,
}

impl PluginJob {
    /// Sets an aggregate committed-memory limit and starts the timeout now.
    pub fn new(memory_bytes: usize, timeout: Duration) -> io::Result<Self> {
        if memory_bytes == 0
            || timeout.is_zero()
            || timeout.as_nanos().div_ceil(1_000_000) >= u128::from(INFINITE)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid job limits",
            ));
        }
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags =
            JOB_OBJECT_LIMIT_JOB_MEMORY | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        limits.JobMemoryLimit = memory_bytes;
        Self::configure(limits, Instant::now() + timeout)
    }

    fn configure(
        limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        deadline: Instant,
    ) -> io::Result<Self> {
        // Unnamed and non-inheritable so the supervisor owns the last handle.
        let raw = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = unsafe { OwnedHandle::from_raw_handle(raw) };
        if unsafe {
            SetInformationJobObject(
                raw,
                JobObjectExtendedLimitInformation,
                ptr::from_ref(&limits).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        // Enforce the deadline independently of any caller waiting for completion.
        let job = Arc::new(job);
        let state = Arc::new(Mutex::new(State {
            job: Arc::downgrade(&job),
            root: None,
            deadline,
            result: None,
        }));
        let (stop, rx) = mpsc::channel();
        let timer = Arc::clone(&state);
        let watchdog = thread::Builder::new()
            .name("plugin-deadline".into())
            .spawn(move || {
                if let Err(mpsc::RecvTimeoutError::Timeout) =
                    rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
                {
                    timer
                        .lock()
                        .map_err(|_| io::Error::other("job lock poisoned"))?
                        .resolve(false)?;
                }
                Ok(())
            })?;
        Ok(Self {
            job,
            deadline,
            state,
            stop,
            watchdog: Some(watchdog),
        })
    }

    fn state(&self) -> io::Result<std::sync::MutexGuard<'_, State>> {
        self.state
            .lock()
            .map_err(|_| io::Error::other("job lock poisoned"))
    }

    /// Returns a weak handle for cancelling this instance.
    pub fn revoker(&self) -> PluginJobRevoker {
        PluginJobRevoker(Arc::downgrade(&self.state))
    }

    /// Borrow only for atomic assignment via PROC_THREAD_ATTRIBUTE_JOB_LIST.
    pub fn handle(&self) -> BorrowedHandle<'_> {
        self.job.as_ref().as_handle()
    }

    /// Only the creating supervisor may resume its own suspended child.
    pub(crate) fn check_launch(&self, root: &OwnedHandle) -> io::Result<()> {
        let mut state = self.state()?;
        match state.resolve(false)? {
            Some(Outcome::TimedOut) => {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "expired plugin job",
                ))
            }
            Some(_) => {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "closed plugin job",
                ))
            }
            None => (),
        }
        if state.root.is_some() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "plugin job already has a root",
            ));
        }
        self.check_member(root)?;
        state.root = Some(root.try_clone()?);
        Ok(())
    }

    fn check_member(&self, root: &OwnedHandle) -> io::Result<()> {
        let mut member = 0;
        if unsafe { IsProcessInJob(root.as_raw_handle(), self.job.as_raw_handle(), &mut member) }
            == 0
        {
            return Err(io::Error::last_os_error());
        }
        if member == 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "root outside instance job",
            ));
        }
        Ok(())
    }

    fn active_processes(&self) -> io::Result<u32> {
        let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        if unsafe {
            QueryInformationJobObject(
                self.job.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                (&mut info as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                ptr::null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(info.ActiveProcesses)
    }

    fn peak_bytes(&self) -> io::Result<usize> {
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        if unsafe {
            QueryInformationJobObject(
                self.job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&mut info as *mut JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                ptr::null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(info.PeakJobMemoryUsed)
    }

    // TerminateJobObject is asynchronous. Do not report completion while any
    // descendant can still hold files, pipes or the container profile open.
    fn drain(&self) -> io::Result<()> {
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            if self.active_processes()? == 0 {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "plugin process tree did not terminate",
                ));
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// Waits for the same root passed to the project scope and returns the
    /// aggregate peak committed memory observed by the job. Keep its
    /// registration alive through this call. Returning closes the job even on
    /// error.
    pub fn wait_with_peak(self, root: &OwnedHandle) -> io::Result<(Outcome, usize)> {
        self.check_member(root)?;
        let process = root.as_raw_handle();
        loop {
            {
                let mut state = self.state()?;
                if state.root.is_none() {
                    state.root = Some(root.try_clone()?);
                }
                if let Some(outcome) = state.resolve(false)? {
                    self.drain()?;
                    return Ok((outcome, self.peak_bytes()?));
                }
            }
            let remaining = self.deadline.saturating_duration_since(Instant::now());
            // A failed termination may leave the process unsignalled. Observe
            // that error promptly so dropping the owner closes the job.
            let millis = remaining.as_nanos().div_ceil(1_000_000).min(100) as u32;
            match unsafe { WaitForSingleObject(process, millis) } {
                WAIT_OBJECT_0 | WAIT_TIMEOUT => continue,
                _ => return Err(io::Error::last_os_error()),
            }
        }
    }

    /// Waits for the same root passed to the project scope. Keep its registration
    /// alive through this call. Returning closes the job even on error.
    pub fn wait(self, root: &OwnedHandle) -> io::Result<Outcome> {
        self.wait_with_peak(root).map(|(outcome, _)| outcome)
    }
}

impl Drop for PluginJob {
    fn drop(&mut self) {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).job = Weak::new();
        if let Some(worker) = self.watchdog.take() {
            let _ = self.stop.send(());
            let _ = worker.join();
        }
    }
}

#[test]
fn failed_termination_is_reported_and_blocks_launch() {
    use windows_sys::Win32::{Foundation::DuplicateHandle, System::Threading::GetCurrentProcess};

    let job = PluginJob::new(128 << 20, Duration::from_secs(15)).unwrap();
    let mut raw = ptr::null_mut();
    // Keep the owner intact but remove JOB_OBJECT_TERMINATE from the
    // handle used by the revoker to exercise a real Windows access denial.
    let current = unsafe { GetCurrentProcess() };
    assert_ne!(
        unsafe { DuplicateHandle(current, job.job.as_raw_handle(), current, &mut raw, 0, 0, 0) },
        0
    );
    let restricted = Arc::new(unsafe { OwnedHandle::from_raw_handle(raw) });
    job.state().unwrap().job = Arc::downgrade(&restricted);
    let revoker = job.revoker();
    let error = revoker.revoke().unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    assert!(!revoker.revoke().unwrap());
    assert_eq!(
        job.check_launch(&restricted).unwrap_err().raw_os_error(),
        error.raw_os_error()
    );
}

#[test]
fn windows_rejects_invalid_job_configuration() {
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = u32::MAX;
    let error = PluginJob::configure(limits, Instant::now()).err().unwrap();
    assert_eq!(
        error.raw_os_error(),
        Some(windows_sys::Win32::Foundation::ERROR_INVALID_PARAMETER as i32)
    );
}
