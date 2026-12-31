//! One unnamed job per trusted instance. This limits process lifetime and
//! aggregate committed memory only. It provides no file or network isolation.
use std::{
    io,
    mem::size_of,
    os::windows::io::{AsHandle, AsRawHandle, BorrowedHandle, FromRawHandle, OwnedHandle},
    ptr,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc,
    },
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::{
        JobObjects::{
            CreateJobObjectW, IsProcessInJob, JobObjectExtendedLimitInformation,
            SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_JOB_MEMORY, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
        Threading::{GetExitCodeProcess, WaitForSingleObject, INFINITE},
    },
};

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Outcome {
    Exited(u32),
    TimedOut,
}

pub(crate) struct PluginJob {
    job: Arc<OwnedHandle>,
    expired: Arc<AtomicBool>,
    stop: mpsc::Sender<()>,
    watchdog: Option<thread::JoinHandle<io::Result<()>>>,
    deadline: Instant,
}

impl PluginJob {
    pub(crate) fn new(memory_bytes: usize, timeout: Duration) -> io::Result<Self> {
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
        let expired = Arc::new(AtomicBool::new(false));
        let (stop, rx) = mpsc::channel();
        let handle = Arc::clone(&job);
        let flag = Arc::clone(&expired);
        let watchdog = thread::Builder::new()
            .name("plugin-deadline".into())
            .spawn(move || {
                if let Err(mpsc::RecvTimeoutError::Timeout) =
                    rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
                {
                    flag.store(true, Ordering::Release);
                    if unsafe { TerminateJobObject(handle.as_raw_handle(), 1) } == 0 {
                        return Err(io::Error::last_os_error());
                    }
                }
                Ok(())
            })?;
        Ok(Self {
            job,
            deadline,
            expired,
            stop,
            watchdog: Some(watchdog),
        })
    }

    /// Borrow only for atomic assignment via PROC_THREAD_ATTRIBUTE_JOB_LIST.
    pub(crate) fn handle(&self) -> BorrowedHandle<'_> {
        self.job.as_ref().as_handle()
    }

    /// Only the creating supervisor may resume its own suspended child.
    pub(crate) fn check_launch(&self, root: &OwnedHandle) -> io::Result<()> {
        if Instant::now() >= self.deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "expired plugin job",
            ));
        }
        self.check_member(root)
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

    /// Call immediately after creation. Consuming the owner closes the job
    /// on every return path, including normal root exit and wait errors.
    pub(crate) fn wait(mut self, root: &OwnedHandle) -> io::Result<Outcome> {
        self.check_member(root)?;
        let process = root.as_raw_handle();
        loop {
            let remaining = self.deadline.saturating_duration_since(Instant::now());
            let millis = remaining.as_nanos().div_ceil(1_000_000) as u32;
            match unsafe { WaitForSingleObject(process, millis) } {
                WAIT_OBJECT_0 => {
                    self.finish_timer()?;
                    if self.expired.load(Ordering::Acquire) {
                        return Ok(Outcome::TimedOut);
                    }
                    let mut code = 0;
                    if unsafe { GetExitCodeProcess(process, &mut code) } == 0 {
                        return Err(io::Error::last_os_error());
                    }
                    return Ok(Outcome::Exited(code));
                }
                WAIT_TIMEOUT if Instant::now() >= self.deadline => return Ok(Outcome::TimedOut),
                WAIT_TIMEOUT => continue,
                _ => return Err(io::Error::last_os_error()),
            }
        }
    }
    fn finish_timer(&mut self) -> io::Result<()> {
        if let Some(worker) = self.watchdog.take() {
            let _ = self.stop.send(());
            worker
                .join()
                .map_err(|_| io::Error::other("job watchdog failed"))??;
        }
        Ok(())
    }
}

impl Drop for PluginJob {
    fn drop(&mut self) {
        let _ = self.finish_timer();
    }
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
