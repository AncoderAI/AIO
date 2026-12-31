//! One host-owned scope per project grant. Reauthorization creates a new scope.
use crate::plugin_job::{PluginJob, PluginJobRevoker};
use std::{
    collections::BTreeMap,
    io,
    os::windows::io::{AsRawHandle, OwnedHandle},
    sync::{Arc, Mutex, Weak},
};
use windows_sys::Win32::System::Threading::{GetProcessId, GetProcessIdOfThread, ResumeThread};

#[derive(Default)]
struct State {
    closed: bool,
    failure: Option<io::Error>,
    next_id: u64,
    jobs: BTreeMap<u64, PluginJobRevoker>,
}

pub(crate) struct ProjectScope(Arc<Mutex<State>>);

#[must_use = "keep the registration until the supervised job finishes"]
#[derive(Debug)]
pub(crate) struct Registration {
    scope: Weak<Mutex<State>>,
    id: u64,
}

impl ProjectScope {
    pub(crate) fn new() -> Self {
        Self(Arc::default())
    }

    pub(crate) fn close(&self) -> io::Result<()> {
        // Even after a panic, drain every registration before releasing the lock.
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.closed = true;
        for revoker in std::mem::take(&mut state.jobs).into_values() {
            if let Err(error) = revoker.revoke() {
                state.failure.get_or_insert(error);
            }
        }
        if let Some(error) = &state.failure {
            return Err(match error.raw_os_error() {
                Some(code) => io::Error::from_raw_os_error(code),
                None => io::Error::new(error.kind(), error.to_string()),
            });
        }
        Ok(())
    }

    /// The host supplies the original CREATE_SUSPENDED process/thread pair.
    pub(crate) fn resume(
        &self,
        job: &PluginJob,
        root: &OwnedHandle,
        thread: &OwnedHandle,
    ) -> io::Result<Registration> {
        let mut state = self.0.lock().unwrap_or_else(|error| {
            let mut state = error.into_inner();
            state.closed = true;
            state
        });
        match state.launch(job, root, thread) {
            Ok(id) => Ok(Registration {
                scope: Arc::downgrade(&self.0),
                id,
            }),
            Err(error) => {
                job.revoker().revoke()?;
                Err(error)
            }
        }
    }
}

impl State {
    fn launch(
        &mut self,
        job: &PluginJob,
        root: &OwnedHandle,
        thread: &OwnedHandle,
    ) -> io::Result<u64> {
        if self.closed {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "project scope closed",
            ));
        }
        let pid = unsafe { GetProcessId(root.as_raw_handle()) };
        if pid == 0 {
            return Err(io::Error::last_os_error());
        }
        let owner = unsafe { GetProcessIdOfThread(thread.as_raw_handle()) };
        if owner == 0 {
            return Err(io::Error::last_os_error());
        }
        if owner != pid {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "thread outside root process",
            ));
        }
        job.check_launch(root)?;
        let id = self.next_id;
        self.next_id = id
            .checked_add(1)
            .ok_or_else(|| io::Error::other("registration IDs exhausted"))?;
        self.jobs.insert(id, job.revoker());
        let error = match unsafe { ResumeThread(thread.as_raw_handle()) } {
            1 => return Ok(id),
            u32::MAX => io::Error::last_os_error(),
            _ => io::Error::new(io::ErrorKind::InvalidInput, "unexpected root suspend count"),
        };
        self.jobs.remove(&id);
        Err(error)
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        if let Some(scope) = self.scope.upgrade() {
            let mut state = scope.lock().unwrap_or_else(|e| e.into_inner());
            // An early drop must not leave a live job outside project supervision.
            if let Some(revoker) = state.jobs.remove(&self.id) {
                if let Err(error) = revoker.revoke() {
                    state.failure.get_or_insert(error);
                    state.closed = true;
                }
            }
        }
    }
}

impl Drop for ProjectScope {
    fn drop(&mut self) {
        let _ = self.close();
    }
}
