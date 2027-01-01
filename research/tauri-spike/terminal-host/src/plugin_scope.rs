//! One host-owned scope per project grant. Reauthorization creates a new scope.
use crate::plugin_job::{PluginJob, PluginJobRevoker};
use std::{
    collections::BTreeMap,
    io,
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    sync::{Arc, Mutex, Weak},
};
use windows_sys::Win32::{
    Foundation::{LocalFree, ERROR_INSUFFICIENT_BUFFER, HLOCAL},
    Security::{
        Authorization::{
            GetNamedSecurityInfoW, SetEntriesInAclW, SetNamedSecurityInfoW, EXPLICIT_ACCESS_W,
            GRANT_ACCESS, SE_FILE_OBJECT, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
        },
        GetTokenInformation, TokenAppContainerSid, TokenCapabilities, TokenIsAppContainer, ACL,
        DACL_SECURITY_INFORMATION, NO_INHERITANCE, PSECURITY_DESCRIPTOR,
        SUB_CONTAINERS_AND_OBJECTS_INHERIT, TOKEN_INFORMATION_CLASS, TOKEN_QUERY,
    },
    Storage::FileSystem::{FILE_GENERIC_EXECUTE, FILE_GENERIC_READ},
    System::Threading::{GetProcessId, GetProcessIdOfThread, OpenProcessToken, ResumeThread},
};

pub fn parse_container_sid(text: &str) -> io::Result<Vec<u8>> {
    let invalid = || io::Error::new(io::ErrorKind::InvalidInput, "invalid AppContainer SID");
    let suffix = text.strip_prefix("S-1-15-2-").ok_or_else(invalid)?;
    // winnt.h: parent and child package SIDs have 8 and 12 RIDs respectively,
    // including the package base RID. Built-in package groups have only two.
    let count = match suffix.split('-').count() {
        7 => 8,
        11 => 12,
        _ => return Err(invalid()),
    };
    let mut sid = vec![1, count, 0, 0, 0, 0, 0, 15];
    sid.extend_from_slice(&2u32.to_le_bytes());
    for field in suffix.split('-') {
        let rid = field.parse::<u32>().map_err(|_| invalid())?;
        if field != rid.to_string() {
            return Err(invalid());
        }
        sid.extend_from_slice(&rid.to_le_bytes());
    }
    Ok(sid)
}

fn container_sid_bytes(text: &str) -> io::Result<Vec<u8>> {
    parse_container_sid(text)
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}

fn security_error(code: u32) -> io::Error {
    io::Error::from_raw_os_error(code as i32)
}

/// Adds one read/execute ACE for a single AppContainer SID and restores the
/// exact original DACL on revocation. The host owns the file; the package
/// never receives write, delete or directory-modify rights.
#[derive(Debug)]
pub struct AppContainerGrant {
    path: Vec<u16>,
    old_dacl: Vec<u8>,
    restored: bool,
}

impl AppContainerGrant {
    pub fn grant(sid_text: &str, path: &Path, execute: bool) -> io::Result<Self> {
        let sid = container_sid_bytes(sid_text)?;
        let is_dir = std::fs::metadata(path)?.is_dir();
        let name = wide(path);
        let mut dacl: *mut ACL = std::ptr::null_mut();
        let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        let code = unsafe {
            GetNamedSecurityInfoW(
                name.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut dacl,
                std::ptr::null_mut(),
                &mut descriptor,
            )
        };
        if code != 0 {
            return Err(security_error(code));
        }
        let old_dacl = if dacl.is_null() {
            unsafe { LocalFree(descriptor as HLOCAL) };
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "refusing to modify an object without a DACL",
            ));
        } else {
            let bytes = unsafe {
                std::slice::from_raw_parts(dacl.cast::<u8>(), (*dacl).AclSize as usize).to_vec()
            };
            bytes
        };
        let mask = if execute {
            FILE_GENERIC_READ | FILE_GENERIC_EXECUTE
        } else {
            FILE_GENERIC_READ
        };
        let entry = EXPLICIT_ACCESS_W {
            grfAccessPermissions: mask,
            grfAccessMode: GRANT_ACCESS,
            grfInheritance: if is_dir {
                SUB_CONTAINERS_AND_OBJECTS_INHERIT
            } else {
                NO_INHERITANCE
            },
            Trustee: TRUSTEE_W {
                pMultipleTrustee: std::ptr::null_mut(),
                MultipleTrusteeOperation: 0,
                TrusteeForm: TRUSTEE_IS_SID,
                TrusteeType: TRUSTEE_IS_UNKNOWN,
                ptstrName: sid.as_ptr() as *mut u16,
            },
        };
        let mut new_dacl: *mut ACL = std::ptr::null_mut();
        let code =
            unsafe { SetEntriesInAclW(1, &entry, old_dacl.as_ptr().cast::<ACL>(), &mut new_dacl) };
        if code != 0 {
            unsafe { LocalFree(descriptor as HLOCAL) };
            return Err(security_error(code));
        }
        let code = unsafe {
            SetNamedSecurityInfoW(
                name.as_ptr() as *mut u16,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                new_dacl,
                std::ptr::null_mut(),
            )
        };
        unsafe {
            LocalFree(new_dacl as HLOCAL);
            LocalFree(descriptor as HLOCAL);
        }
        if code != 0 {
            return Err(security_error(code));
        }
        Ok(Self {
            path: name,
            old_dacl,
            restored: false,
        })
    }

    fn restore(&mut self) -> io::Result<()> {
        if self.restored {
            return Ok(());
        }
        let code = unsafe {
            SetNamedSecurityInfoW(
                self.path.as_ptr() as *mut u16,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                self.old_dacl.as_ptr().cast::<ACL>(),
                std::ptr::null_mut(),
            )
        };
        if code != 0 {
            return Err(security_error(code));
        }
        self.restored = true;
        Ok(())
    }

    /// Explicitly removes the grant so the caller can observe failures.
    pub fn revoke(mut self) -> io::Result<()> {
        self.restore()
    }
}

impl Drop for AppContainerGrant {
    fn drop(&mut self) {
        let _ = self.restore();
    }
}

fn denied() -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        "unexpected AppContainer token",
    )
}

// Enough for a pointer plus any Windows SID, or a zero-group TOKEN_GROUPS.
#[repr(align(8))]
struct TokenBuffer([u8; 128]);

impl TokenBuffer {
    fn query(&mut self, token: &OwnedHandle, class: TOKEN_INFORMATION_CLASS) -> io::Result<&[u8]> {
        let mut len = 0;
        let ok = unsafe {
            GetTokenInformation(
                token.as_raw_handle(),
                class,
                self.0.as_mut_ptr().cast(),
                self.0.len() as u32,
                &mut len,
            )
        };
        if ok == 0 {
            let error = io::Error::last_os_error();
            // A capability list too large to fit cannot be empty.
            if class == TokenCapabilities
                && error.raw_os_error() == Some(ERROR_INSUFFICIENT_BUFFER as i32)
            {
                return Err(denied());
            }
            return Err(error);
        }
        self.0.get(..len as usize).ok_or_else(denied)
    }
}

fn check_token(root: &OwnedHandle, expected: &[u8]) -> io::Result<()> {
    let mut raw = std::ptr::null_mut();
    if unsafe { OpenProcessToken(root.as_raw_handle(), TOKEN_QUERY, &mut raw) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // OpenProcessToken transfers ownership on success.
    let token = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut buffer = TokenBuffer([0; 128]);
    // TokenCapabilities starts with TOKEN_GROUPS.GroupCount.
    if buffer.query(&token, TokenIsAppContainer)? != 1u32.to_ne_bytes()
        || !buffer
            .query(&token, TokenCapabilities)?
            .starts_with(&0u32.to_ne_bytes())
    {
        return Err(denied());
    }
    // TOKEN_APPCONTAINER_INFORMATION starts with a PSID into this same buffer.
    // Use it only as an offset, never dereference an unchecked pointer. The
    // binary comparison includes the SID revision and subauthority count.
    let data = buffer.query(&token, TokenAppContainerSid)?;
    let address = usize::from_ne_bytes(*data.first_chunk().ok_or_else(denied)?);
    let offset = address
        .checked_sub(data.as_ptr().addr())
        .ok_or_else(denied)?;
    if offset < size_of::<usize>()
        || !data
            .get(offset..)
            .is_some_and(|sid| sid.starts_with(expected))
    {
        return Err(denied());
    }
    Ok(())
}

#[derive(Default)]
struct State {
    expected_sid: Vec<u8>,
    closed: bool,
    failure: Option<io::Error>,
    next_id: u64,
    jobs: BTreeMap<u64, PluginJobRevoker>,
}

/// Supervises one project grant. Dropping the scope closes it.
pub struct ProjectScope(Arc<Mutex<State>>);

/// Keep this guard through [`PluginJob::wait`]. Dropping it early revokes the job.
#[must_use = "keep the registration until the supervised job finishes"]
#[derive(Debug)]
pub struct Registration {
    scope: Weak<Mutex<State>>,
    id: u64,
}

impl ProjectScope {
    /// Binds the grant to the host's expected AppContainer SID in string form.
    pub fn new(expected_sid: &str) -> io::Result<Self> {
        Ok(Self(Arc::new(Mutex::new(State {
            expected_sid: parse_container_sid(expected_sid)?,
            ..State::default()
        }))))
    }

    /// Permanently blocks new launches and revokes all registered jobs.
    /// Call explicitly to observe the first revocation error.
    pub fn close(&self) -> io::Result<()> {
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

    /// Validates job membership, thread ownership and the capability-free
    /// AppContainer token, then registers the job before resuming the thread.
    /// Supply the original CREATE_SUSPENDED process and primary thread handles.
    /// On failure the scope attempts to revoke the job.
    pub fn resume(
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
        check_token(root, &self.expected_sid)?;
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
