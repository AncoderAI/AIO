use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    io::{BufRead, BufReader, Read, Write},
    path::PathBuf,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Arc, Mutex, TryLockError,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{
    path::BaseDirectory, webview::NewWindowResponse, Emitter, Manager, WebviewUrl,
    WebviewWindowBuilder,
};

type Reply = Result<Value, String>;
type Pending = Arc<Mutex<HashMap<u64, mpsc::Sender<Reply>>>>;
const MAX_FRAME: u64 = 32 * 1024 * 1024;
const MAX_REQUEST: usize = 2 * 1024 * 1024;
const PROJECT_WAIT: Duration = Duration::from_secs(5);
const CAPABILITIES: &str = "plugins:project-capabilities";
const CONFIRM: &str = "plugins:project-confirm";
const GRANTS: &str = "plugins:project-grants";
const STATIC: &str = "plugins:static-packages";
const DISTRIBUTION: &str = "plugins:distribution-v1";
const ARTIFACTS: &str = "plugins:project-artifacts";

// Project notifications are invalidation hints only. Strip even service-only
// fields (including windowId) before the message reaches a webview.
fn desktop_event(event: &str, message: &Value) -> Option<Value> {
    let data = &message["payload"];
    match event {
        "plugins:static-packages-invalidated" | "plugins:distribution-invalidated" => {
            Some(json!({"event": event, "payload": {}}))
        }
        "plugins:project-grants-invalidated"
        | "plugins:static-packages-changed"
        | "plugins:distribution-changed"
        | "plugins:project-artifacts-changed"
        | "plugins:project-artifacts-invalidated" => {
            let id = data["projectId"].as_str()?;
            if id.trim().is_empty() || id.encode_utf16().count() > 256 || id.contains('\0') {
                return None;
            }
            let mut payload = json!({"projectId": id});
            if matches!(
                event,
                "plugins:static-packages-changed" | "plugins:distribution-changed"
            ) {
                let epoch = data["epoch"].as_u64()?;
                if epoch > 9_007_199_254_740_991 {
                    return None;
                }
                payload["epoch"] = json!(epoch);
            }
            Some(json!({"event": event, "payload": payload}))
        }
        _ => None,
    }
}

#[derive(Default)]
pub struct DesktopService(Mutex<Option<Transport>>);

pub struct OpenFolderRequests(Mutex<VecDeque<String>>);

impl OpenFolderRequests {
    pub fn new(initial: Option<String>) -> Self {
        Self(Mutex::new(initial.into_iter().collect()))
    }

    pub fn push(&self, path: String) {
        let mut queue = self.0.lock().expect("open folder queue lock");
        if !queue.contains(&path) {
            queue.push_back(path);
        }
    }

    fn take(&self) -> Option<String> {
        self.0.lock().expect("open folder queue lock").pop_front()
    }
}

struct Transport {
    child: Child,
    input: Option<ChildStdin>,
    pending: Pending,
    next_id: u64,
}

#[cfg(windows)]
fn trusted_system_root() -> Option<PathBuf> {
    use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;

    let mut buffer = [0u16; 260];
    // SAFETY: The writable buffer holds exactly the supplied number of UTF-16 units.
    let len = unsafe { GetSystemDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
    if len == 0 || len >= buffer.len() {
        return None;
    }
    let directory = String::from_utf16(&buffer[..len]).ok()?;
    let (root, name) = directory.rsplit_once('\\')?;
    let (drive, path) = root.split_once(":\\")?;
    if !name.eq_ignore_ascii_case("System32")
        || drive.len() != 1
        || !drive.as_bytes()[0].is_ascii_alphabetic()
        || path.contains(['/', ':', '\0'])
        || path
            .split('\\')
            .any(|part| part.is_empty() || part.ends_with(['.', ' ']))
    {
        return None;
    }
    Some(PathBuf::from(root))
}

#[cfg(not(windows))]
fn trusted_system_root() -> Option<PathBuf> {
    None
}

impl Transport {
    fn launch(
        app: &tauri::AppHandle,
        profile: PathBuf,
        probe: Option<&str>,
    ) -> Result<Self, String> {
        let resource = app
            .path()
            .resolve("probe-sidecar", BaseDirectory::Resource)
            .map_err(|err| err.to_string())?;
        std::fs::create_dir_all(&profile).map_err(|err| err.to_string())?;
        let node = resource.join(if cfg!(windows) { "node.exe" } else { "node" });
        let mut command = Command::new(node);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        command
            .current_dir(&resource)
            .arg("./workbench-service.cjs")
            .arg(profile)
            .arg(&resource);
        if let Some(flag) = probe {
            command.arg(flag);
        }
        command.env_remove("AIO_SYSTEM_ROOT");
        if let Some(root) = trusted_system_root() {
            command.env("AIO_SYSTEM_ROOT", root);
        }
        let mut child = command
            .env("AIO_VERSION", app.package_info().version.to_string())
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|err| format!("Could not launch AIO service: {err}"))?;
        let output = child.stdout.take().ok_or("Service stdout unavailable")?;
        let input = child.stdin.take().ok_or("Service stdin unavailable")?;
        let pending: Pending = Arc::default();
        let responses = pending.clone();
        let app = app.clone();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(output);
            loop {
                let mut bytes = Vec::new();
                match reader
                    .by_ref()
                    .take(MAX_FRAME + 1)
                    .read_until(b'\n', &mut bytes)
                {
                    Ok(0) | Err(_) => break,
                    Ok(size) if size as u64 > MAX_FRAME => break,
                    Ok(_) => {}
                }
                let Ok(message) = serde_json::from_slice::<Value>(&bytes) else {
                    break;
                };
                if let Some(id) = message["id"].as_u64() {
                    let response = message["error"]
                        .as_str()
                        .map_or_else(|| Ok(message["result"].clone()), |err| Err(err.to_owned()));
                    if let Some(sender) =
                        responses.lock().expect("pending replies lock").remove(&id)
                    {
                        let _ = sender.send(response);
                    }
                } else if let Some(event) = message["event"].as_str() {
                    if event.starts_with("plugins:project-grants-")
                        || event.starts_with("plugins:static-packages-")
                        || event.starts_with("plugins:distribution-")
                        || event.starts_with("plugins:project-artifacts-")
                    {
                        if let Some(hint) = desktop_event(event, &message) {
                            let _ = app.emit_to("main", "desktop-event", hint);
                        }
                        continue;
                    }
                    let channel = match event {
                        "coding:changed" | "coding:delta" | "coding:activity" | "coding:batch" => {
                            "coding-event"
                        }
                        _ => "desktop-event",
                    };
                    let _ = app.emit_to("main", channel, message);
                }
            }
            invalidate_project_window();
            for (_, sender) in responses.lock().expect("pending replies lock").drain() {
                let _ = sender.send(Err("AIO service disconnected".into()));
            }
        });
        Ok(Self {
            child,
            input: Some(input),
            pending,
            next_id: 1,
        })
    }

    fn send(
        &mut self,
        channel: &str,
        args: Vec<Value>,
    ) -> Result<(u64, mpsc::Receiver<Reply>), String> {
        let id = self.next_id;
        self.next_id += 1;
        let mut request =
            serde_json::to_vec(&json!({ "id": id, "channel": channel, "args": args }))
                .map_err(|err| err.to_string())?;
        // 12 MiB of skill files expand to 16 MiB in base64, plus paths and JSON.
        let limit = if channel == "plugins:import-skills" {
            17 * 1024 * 1024
        } else {
            MAX_REQUEST
        };
        if request.len() > limit {
            if matches!(channel, GRANTS | STATIC | ARTIFACTS | CONFIRM) {
                return Err("too_large".into());
            }
            return Err("Desktop request exceeds the frame limit".into());
        }
        request.push(b'\n');
        let (sender, receiver) = mpsc::channel();
        self.pending
            .lock()
            .expect("pending replies lock")
            .insert(id, sender);
        let delivery = self
            .input
            .as_mut()
            .ok_or("Desktop service is stopping")?
            .write_all(&request);
        if let Err(err) = delivery {
            self.pending
                .lock()
                .expect("pending replies lock")
                .remove(&id);
            return Err(err.to_string());
        }
        Ok((id, receiver))
    }
}

impl DesktopService {
    pub fn start(
        &self,
        app: &tauri::AppHandle,
        profile: PathBuf,
        probe: Option<&str>,
    ) -> Result<(), String> {
        *self.0.lock().map_err(|err| err.to_string())? =
            Some(Transport::launch(app, profile, probe)?);
        Ok(())
    }

    pub fn stop(&self) {
        let Some(mut transport) = self.0.lock().expect("desktop service lock").take() else {
            return;
        };
        drop(transport.input.take());
        let deadline = Instant::now() + Duration::from_secs(9);
        while Instant::now() < deadline {
            if matches!(transport.child.try_wait(), Ok(Some(_))) {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = transport.child.kill();
        let _ = transport.child.wait();
    }
}

// The renderer supplies exactly [request]. No caller, approval or authority
// fields are accepted. Nested data is parsed again by the service contracts.
fn project_action(channel: &str, request: &Value) -> Result<bool, String> {
    let data = request.as_object().ok_or("invalid")?;
    let action = request["action"].as_str().ok_or("invalid")?;
    let fields: &[&str] = match (channel, action) {
        (GRANTS, "request") => &["operations", "artifactScope"],
        (GRANTS, "revoke") => &[],
        (DISTRIBUTION, "preview") => &["sourceId", "releaseDigest", "unbind", "select"],
        (DISTRIBUTION, "repair") => &["sourceId", "unbind"],
        (DISTRIBUTION, "confirm") => &["planId"],
        (DISTRIBUTION, "apply" | "promote" | "rollback") => &["planId", "expectedEpoch", "opId"],
        (DISTRIBUTION, "status" | "reconcile") => &["opId"],
        (DISTRIBUTION, "list") => &["cursor"],
        (DISTRIBUTION, "openPanel" | "runCommand" | "readSkill") => &["handle"],
        (STATIC, "preview") => &["sourceId", "rawJson", "unbind", "select"],
        (STATIC, "apply") => &["planId", "expectedEpoch", "opId"],
        (STATIC, "status") | (ARTIFACTS, "appendStatus") => &["opId"],
        (STATIC, "list") => &["cursor"],
        (STATIC, "openPanel" | "runCommand" | "readSkill") => &["handle"],
        (ARTIFACTS, "list") => &["artifactId", "cursor"],
        (ARTIFACTS, "get" | "verify") => &["artifactId", "revision"],
        (ARTIFACTS, "export") => &["artifactId", "revision", "expectedDigest", "format"],
        (ARTIFACTS, "previewAppend") => &["draft"],
        (ARTIFACTS, "append") => &["planId", "opId"],
        _ => return Err("invalid".into()),
    };
    if request["v"].as_u64() != Some(1)
        || ["projectId", "projectPath"].iter().any(|key| {
            request[*key]
                .as_str()
                .is_none_or(|s| s.trim().is_empty() || s.contains('\0'))
        })
        || (action != "request" && request["grantId"].as_str().is_none_or(str::is_empty))
        || data.keys().any(|key| match key.as_str() {
            "v" | "projectId" | "projectPath" | "action" => false,
            "grantId" => action == "request",
            other => !fields.contains(&other),
        })
    {
        return Err("invalid".into());
    }
    Ok(matches!(
        action,
        "request" | "apply" | "export" | "append" | "confirm" | "promote" | "rollback" | "repair"
    ))
}

// Registered only by an independent identity provider shared with the sidecar.
// A webview label authenticates the transport, never a distribution principal.
#[derive(PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Principal {
    pub(crate) identity_domain: String,
    pub(crate) subject_id: String,
    pub(crate) session: String,
    pub(crate) window: String,
    pub(crate) strength: String,
    pub(crate) expires_at: u64,
    pub(crate) auth_epoch: u64,
}

pub(crate) trait DistributionIdentity: Send + Sync {
    fn resolve_principal(&self, caller: &tauri::Webview) -> Option<Principal>;
    fn check_grant(&self, principal: &Principal, scope: &Value, auth_epoch: u64) -> bool;
    // Bind the independent authentication to the sidecar's one-use plan challenge.
    fn reauthenticate(&self, principal: &Principal, scope: &Value, challenge: &str) -> bool;
    fn on_revoked(&self, callback: fn(&str, u64)) -> bool;
}

pub(crate) type IdentityProvider = Arc<dyn DistributionIdentity>;

fn distribution_principal(
    app: &tauri::AppHandle,
    view: &tauri::Webview,
    scope: &Value,
) -> Result<Principal, String> {
    let generation = PROJECT_GENERATION.load(Ordering::SeqCst);
    if generation == 0 || DISTRIBUTION_GENERATION.load(Ordering::SeqCst) != generation {
        return Err("denied".into());
    }
    let provider = app.try_state::<IdentityProvider>().ok_or("denied")?;
    let p = provider.resolve_principal(view).ok_or("denied")?;
    if p.window != project_window(view)?
        || p.identity_domain.is_empty()
        || p.subject_id.is_empty()
        || p.subject_id == "tauri:main"
        || p.session.is_empty()
        || p.strength.is_empty()
        || p.expires_at <= unix_ms()?
        || !provider.check_grant(&p, scope, p.auth_epoch)
    {
        return Err("denied".into());
    }
    Ok(p)
}

fn unix_ms() -> Result<u64, String> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .map_err(|_| "unavailable".into())
}

// The main window can also host a child preview. Authenticate both labels
// and the bundled page, never just the parent window or a renderer argument.
fn project_window(view: &tauri::Webview) -> Result<String, String> {
    let url = view.url().map_err(|_| "denied")?;
    let window = view.window();
    if !cfg!(windows)
        || view.label() != "main"
        || window.label() != "main"
        || url.origin().ascii_serialization() != "http://tauri.localhost"
        || !matches!(url.path(), "/" | "/index.html")
    {
        return Err("unavailable".into());
    }
    Ok(window.label().to_owned())
}

struct Approval {
    principal: Option<Principal>,
    generation: u64,
    window: String,
    channel: String,
    request: Value,
    challenge: String,
    expires: u64,
}

// Single main window. A challenge is never returned to JS. The service must
// issue a fresh random challenge for an authenticated, policy-checked snapshot,
// bind it to session, caller, instance/root, policy epoch, target and complete
// request (including plan hash/operation limits), and atomically consume it
// in consumeConfirmation after revalidation. Missing/stale records deny.
static APPROVAL: Mutex<Option<Approval>> = Mutex::new(None);
static PROJECT_GENERATION: AtomicU64 = AtomicU64::new(0);
// Direct IPC must not bypass the negotiated revocation subscription.
static DISTRIBUTION_GENERATION: AtomicU64 = AtomicU64::new(0);

// A native prompt can hold the slot across navigation or disconnect.
// Invalidate its proof even when the event thread cannot take the lock.
fn invalidate_project_window() -> u64 {
    let generation = PROJECT_GENERATION
        .fetch_add(1, Ordering::SeqCst)
        .wrapping_add(1);
    if let Ok(mut slot) = APPROVAL.try_lock() {
        *slot = None;
    }
    generation
}

pub fn reset_project_window(app: &tauri::AppHandle) {
    let generation = invalidate_project_window();
    let end = Instant::now() + PROJECT_WAIT;
    let Ok(now) = unix_ms() else { return };
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let caller = json!({
            "windowId": "main", "subject": "tauri:main",
            "source": "tauri-workbench", "deadline": now + PROJECT_WAIT.as_millis() as u64,
        });
        let _ = project_rpc(app, CAPABILITIES.into(), vec![caller], end, generation);
    });
}

#[cfg(windows)]
fn native_approval(view: &tauri::Webview, prompt: &str) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        MessageBoxW, IDYES, MB_DEFBUTTON2, MB_ICONWARNING, MB_YESNO,
    };
    let Ok(owner) = view.window().hwnd() else {
        return false;
    };
    let title: Vec<_> = "AIO — 项目授权确认".encode_utf16().chain([0]).collect();
    let text: Vec<_> = prompt.encode_utf16().chain([0]).collect();
    unsafe {
        MessageBoxW(
            owner.0.cast(),
            text.as_ptr(),
            title.as_ptr(),
            MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2,
        ) == IDYES
    }
}

#[cfg(not(windows))]
fn native_approval(_: &tauri::Webview, _: &str) -> bool {
    false
}

// The outer wait includes pipe backpressure. A blocked write cannot extend
// the caller's budget. The service must reject expired frames before dispatch.
fn project_rpc(
    app: tauri::AppHandle,
    channel: String,
    args: Vec<Value>,
    end: Instant,
    generation: u64,
) -> Reply {
    let (tx, rx) = mpsc::channel();
    tauri::async_runtime::spawn_blocking(move || {
        let send = || -> Reply {
            let service = app.try_state::<DesktopService>().ok_or("unavailable")?;
            let (id, response, pending) = {
                let mut state = loop {
                    match service.0.try_lock() {
                        Ok(state) => break state,
                        Err(TryLockError::WouldBlock)
                            if channel == CAPABILITIES && Instant::now() < end =>
                        {
                            std::thread::sleep(Duration::from_millis(1));
                        }
                        Err(_) => return Err("busy".into()),
                    }
                };
                let transport = state.as_mut().ok_or("unavailable")?;
                // Check under the writer lock so delayed cleanup cannot follow
                // a newer renderer's capability negotiation on the pipe.
                if generation != PROJECT_GENERATION.load(Ordering::SeqCst) {
                    return Err("denied".into());
                }
                if Instant::now() >= end {
                    return Err("timeout".into());
                }
                let (id, response) = transport.send(&channel, args)?;
                (id, response, transport.pending.clone())
            };
            match response.recv_timeout(end.saturating_duration_since(Instant::now())) {
                Ok(reply) => reply,
                Err(_) => {
                    pending.lock().expect("pending replies lock").remove(&id);
                    Err("timeout".into())
                }
            }
        };
        let _ = tx.send(send());
    });
    let result = rx
        .recv_timeout(end.saturating_duration_since(Instant::now()))
        .map_err(|_| "timeout")?;
    if Instant::now() >= end {
        return Err("timeout".into());
    }
    result
}

fn attach_project_request_id(caller: &mut Value, trailing: &[Value]) -> Result<(), String> {
    let id = match trailing {
        [] => return Ok(()),
        [value] => value.as_str().ok_or("invalid")?,
        _ => return Err("invalid".into()),
    };
    if id.len() != 36
        || !id.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
    {
        return Err("invalid".into());
    }
    caller["requestId"] = json!(id);
    Ok(())
}

fn project_request(
    app: tauri::AppHandle,
    view: tauri::Webview,
    channel: String,
    args: Vec<Value>,
    end: Instant,
    deadline: u64,
    generation: u64,
) -> Reply {
    let window = project_window(&view)?;
    let mut caller = json!({
        "windowId": window, "subject": format!("tauri:{}", view.label()),
        "source": "tauri-workbench", "deadline": deadline,
    });
    match (channel.as_str(), args.as_slice()) {
        (CAPABILITIES, []) => {
            // A fresh renderer must never inherit a pending approval.
            let next = generation.wrapping_add(1);
            {
                let mut slot = APPROVAL.try_lock().map_err(|_| "busy")?;
                PROJECT_GENERATION
                    .compare_exchange(generation, next, Ordering::SeqCst, Ordering::SeqCst)
                    .map_err(|_| "denied")?;
                *slot = None;
            }
            let identity = app.try_state::<IdentityProvider>().and_then(|provider| {
                if !provider.on_revoked(|_, _| {
                    invalidate_project_window();
                }) {
                    return None;
                }
                provider.resolve_principal(&view).filter(|p| {
                    p.window == window
                        && !p.subject_id.trim().is_empty()
                        && p.subject_id != "tauri:main"
                        && !p.session.trim().is_empty()
                        && !p.identity_domain.trim().is_empty()
                        && !p.strength.trim().is_empty()
                        && p.expires_at > deadline
                })
            });
            if let Some(p) = &identity {
                caller["nativePrincipal"] = json!(p);
            }
            let caps = project_rpc(app.clone(), channel, vec![caller], end, next)?;
            let identity_ready = identity.is_some()
                && next == PROJECT_GENERATION.load(Ordering::SeqCst)
                && app
                    .try_state::<IdentityProvider>()
                    .and_then(|provider| provider.resolve_principal(&view))
                    == identity;
            if caps["v"] != 1 || caps["projectGrants"] != true || caps["nativeConfirmation"] != true
            {
                return Err("unavailable".into());
            }
            let distribution = identity_ready && caps["distributionV1"] == true;
            if distribution {
                DISTRIBUTION_GENERATION.store(next, Ordering::SeqCst);
            }
            Ok(json!({"v": 1, "nativeBridge": true, "projectGrants": true,
                "distributionV1": distribution,
                "staticPackages": caps["staticPackages"] == true,
                "projectArtifacts": caps["projectArtifacts"] == true}))
        }
        (CONFIRM, [target, request, trailing @ ..]) => {
            attach_project_request_id(&mut caller, trailing)?;
            let target = target.as_str().ok_or("invalid")?;
            if target == DISTRIBUTION && caller["requestId"].is_null() {
                return Err("denied".into());
            }
            if !project_action(target, request)? {
                return Err("invalid".into());
            }
            let principal = (target == DISTRIBUTION)
                .then(|| distribution_principal(&app, &view, request))
                .transpose()?;
            if let Some(p) = &principal {
                caller["nativePrincipal"] = json!(p);
            }
            let mut slot = APPROVAL.try_lock().map_err(|_| "busy")?;
            if generation != PROJECT_GENERATION.load(Ordering::SeqCst) {
                return Err("denied".into());
            }
            *slot = None;
            // Preparation is a bounded, non-mutating RPC. Only the service
            // supplies the complete, escaped disclosure. Never truncate it.
            let prepared = project_rpc(
                app.clone(),
                channel,
                vec![request.clone(), caller, json!(target)],
                end,
                generation,
            )?;
            let prompt = prepared["prompt"].as_str().ok_or("unavailable")?;
            let challenge = prepared["challenge"].as_str().ok_or("unavailable")?;
            let expires = prepared["expiresAt"].as_u64().ok_or("unavailable")?;
            if prompt.trim().is_empty()
                || prompt.encode_utf16().count() > 768
                || prompt.lines().count() > 16
                || prompt.chars().any(|c| {
                    (c.is_control() && c != '\n')
                        || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
                })
                || !(32..=128).contains(&challenge.len())
                || expires <= unix_ms()?
                || expires > unix_ms()? + 60_000
                || generation != PROJECT_GENERATION.load(Ordering::SeqCst)
                || project_window(&view)? != window
                || !native_approval(&view, prompt)
                || project_window(&view)? != window
                || expires <= unix_ms()?
                || generation != PROJECT_GENERATION.load(Ordering::SeqCst)
            {
                return Err("denied".into());
            }
            if let Some(p) = &principal {
                if (request["action"] == "rollback"
                    && !app
                        .try_state::<IdentityProvider>()
                        .ok_or("denied")?
                        .reauthenticate(p, request, challenge))
                    || distribution_principal(&app, &view, request)? != *p
                    || generation != PROJECT_GENERATION.load(Ordering::SeqCst)
                    || expires <= unix_ms()?
                {
                    return Err("denied".into());
                }
            }
            *slot = Some(Approval {
                principal,
                generation,
                window,
                channel: target.into(),
                request: request.clone(),
                challenge: challenge.into(),
                expires,
            });
            Ok(Value::Null)
        }
        (GRANTS | STATIC | ARTIFACTS | DISTRIBUTION, [request, trailing @ ..]) => {
            attach_project_request_id(&mut caller, trailing)?;
            let confirm = project_action(&channel, request)?;
            if channel == DISTRIBUTION && caller["requestId"].is_null() {
                return Err("denied".into());
            }
            let principal = (channel == DISTRIBUTION)
                .then(|| distribution_principal(&app, &view, request))
                .transpose()?;
            if let Some(p) = &principal {
                caller["nativePrincipal"] = json!(p);
            }
            if confirm {
                let mut slot = APPROVAL.try_lock().map_err(|_| "busy")?;
                if generation != PROJECT_GENERATION.load(Ordering::SeqCst) {
                    return Err("denied".into());
                }
                let proof = slot.take().ok_or("denied")?;
                if proof.generation != generation
                    || proof.principal != principal
                    || proof.window != window
                    || proof.channel != channel
                    || proof.request != *request
                    || proof.expires <= unix_ms()?
                {
                    return Err("denied".into());
                }
                caller["confirmation"] = json!(proof.challenge);
            }
            // Sidecar wire args: [strictRequest, desktopCaller]. Never merge.
            let result = project_rpc(
                app.clone(),
                channel,
                vec![request.clone(), caller],
                end,
                generation,
            )?;
            if let Some(p) = principal {
                if distribution_principal(&app, &view, request)? != p
                    || generation != PROJECT_GENERATION.load(Ordering::SeqCst)
                {
                    return Err("denied".into());
                }
            }
            Ok(result)
        }
        _ => Err("invalid".into()),
    }
}

// Mirror platform-workflows.requireKey and PLATFORM_LIMITS.key for timeout references.
fn platform_key(value: &Value) -> Option<&str> {
    let key = value.as_str()?;
    let mut bytes = key.bytes();
    if key.len() > 128 || !bytes.next()?.is_ascii_alphanumeric() {
        return None;
    }
    bytes
        .all(|b| b.is_ascii_alphanumeric() || b"._:@+-".contains(&b))
        .then_some(key)
}

fn platform_operation(channel: &str, action: &str, input: &Value) -> Option<Value> {
    let project = platform_key(&input["projectId"])?;
    let mut operation = json!({"channel": channel, "action": action, "projectId": project});
    if channel == "workflows" {
        operation["runId"] = json!(platform_key(&input["runId"])?);
        operation["nodeId"] = json!(platform_key(&input["nodeId"])?);
        if action == "refreshAttempt" {
            let attempt = input["attempt"].as_f64()?;
            if attempt.fract() != 0.0
                || !(1.0..=9_007_199_254_740_991.0).contains(&attempt)
                || input.get("reconcile").is_some_and(|v| !v.is_boolean())
            {
                return None;
            }
            operation["attempt"] = json!(attempt as u64);
        }
    } else if action == "startWrite" {
        operation["operationId"] = json!(platform_key(&input["operationId"])?);
    }
    Some(operation)
}

fn platform_timeout(channel: &str, args: &[Value]) -> Option<Value> {
    let input = args.first()?;
    let action = input.get("action")?.as_str()?;
    let channel = match (channel, action) {
        ("plugins:workflows", "dispatchNode" | "refreshAttempt") => "workflows",
        ("plugins:connectors", "startWrite" | "reconcilePending" | "reconcile") => "connectors",
        _ => return None,
    };
    let mut timeout = json!({"ok": false, "code": "timeout"});
    if let Some(operation) = platform_operation(channel, action, input) {
        timeout["operation"] = operation;
    }
    Some(timeout)
}

#[tauri::command]
pub async fn desktop_request(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    channel: String,
    mut args: Vec<Value>,
) -> Reply {
    if matches!(
        channel.as_str(),
        GRANTS | STATIC | ARTIFACTS | DISTRIBUTION | CAPABILITIES | CONFIRM
    ) {
        let generation = PROJECT_GENERATION.load(Ordering::SeqCst);
        let end = Instant::now() + PROJECT_WAIT;
        let deadline = unix_ms()? + PROJECT_WAIT.as_millis() as u64;
        return tauri::async_runtime::spawn_blocking(move || {
            project_request(app, webview, channel, args, end, deadline, generation)
        })
        .await
        .map_err(|_| "unavailable".to_owned())?;
    }
    tauri::async_runtime::spawn_blocking(move || {
        let routed_channel = match channel.as_str() {
            "app:take-open-folder" => {
                if !args.is_empty() {
                    return Err("Invalid open folder request".into());
                }
                let Some(path) = app.state::<OpenFolderRequests>().take() else {
                    return Ok(Value::Null);
                };
                args = vec![json!(path)];
                "projects:add-selected"
            }
            "projects:add-selected" => {
                return Err("Select a project folder through the desktop dialog".into())
            }
            "projects:add" => {
                let Some(path) = pick_folder(&app)? else {
                    return Ok(Value::Null);
                };
                args = vec![json!(path)];
                "projects:add-selected"
            }
            "coding-plugins:choose-executable" => {
                if !args.is_empty() {
                    return Err("Invalid executable picker request".into());
                }
                return pick_executable().map(|path| json!(path));
            }
            other => other,
        };
        let platform_reply = platform_timeout(routed_channel, &args);
        let service = app.state::<DesktopService>();
        let (id, response, pending) = {
            let mut state = service.0.lock().map_err(|err| err.to_string())?;
            let transport = state.as_mut().ok_or("AIO service is unavailable")?;
            let (id, response) = transport.send(routed_channel, args)?;
            (id, response, transport.pending.clone())
        };
        let timeout = match routed_channel {
            "terminal:switch-model" | "terminal:submit-task" => Duration::from_secs(920),
            "coding-plugins:install-cli" => Duration::from_secs(480),
            "usage:query" => Duration::from_secs(300),
            _ if platform_reply.is_some() => Duration::from_secs(5),
            _ => Duration::from_secs(90),
        };
        let result = match response.recv_timeout(timeout) {
            Ok(reply) => reply,
            Err(err) => {
                pending.lock().expect("pending replies lock").remove(&id);
                if let (mpsc::RecvTimeoutError::Timeout, Some(reply)) = (err, platform_reply) {
                    return Ok(reply);
                }
                Err(format!("No response from AIO service: {err}"))
            }
        }?;
        if routed_channel == "projects:open-folder" {
            open_default_path(result.as_str().ok_or("Missing project folder path")?)?;
            return Ok(Value::Null);
        }
        if routed_channel == "app:reveal-path" {
            open_default_path(result.as_str().ok_or("Missing reveal folder path")?)?;
            return Ok(Value::Bool(true));
        }
        if routed_channel == "app:open-document" {
            let opened = result
                .as_str()
                .is_some_and(|path| open_default_path(path).is_ok());
            return Ok(Value::Bool(opened));
        }
        if routed_channel == "projects:preview-html" {
            let path = PathBuf::from(result.as_str().ok_or("Missing HTML preview path")?);
            let url = tauri::Url::from_file_path(&path).map_err(|_| "Invalid HTML preview path")?;
            let title = path
                .file_name()
                .ok_or("Missing HTML filename")?
                .to_string_lossy();
            WebviewWindowBuilder::new(
                &app,
                format!("html-preview-{id}"),
                WebviewUrl::External(url.clone()),
            )
            .title(format!("{title} · AIO"))
            .inner_size(1050.0, 740.0)
            .on_navigation(move |candidate| {
                let mut candidate = candidate.clone();
                candidate.set_fragment(None);
                candidate == url
            })
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .build()
            .map_err(|error| error.to_string())?;
            return Ok(Value::Null);
        }
        Ok(result)
    })
    .await
    .map_err(|err| err.to_string())?
}

#[cfg(windows)]
fn open_default_path(path: &str) -> Result<(), String> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        System::Com::{
            CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
        },
        UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
    };

    let path: Vec<_> = path.encode_utf16().chain([0]).collect();
    let initialized = unsafe {
        CoInitializeEx(
            null(),
            (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32,
        )
    };
    if initialized < 0 {
        return Err(format!(
            "Could not initialize Windows Shell ({initialized:#x})"
        ));
    }
    let result = unsafe {
        let result = ShellExecuteW(
            null_mut(),
            null(),
            path.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        );
        CoUninitialize();
        result
    };
    if result as usize <= 32 {
        return Err(format!(
            "Could not open the path (Windows Shell error {})",
            result as usize
        ));
    }
    Ok(())
}

#[cfg(not(windows))]
fn open_default_path(path: &str) -> Result<(), String> {
    let opener = if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    let status = Command::new(opener)
        .arg(path)
        .status()
        .map_err(|error| error.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("Could not open the path ({status})"))
    }
}

#[cfg(windows)]
fn pick_folder(app: &tauri::AppHandle) -> Result<Option<String>, String> {
    let owner = app
        .get_webview_window("main")
        .and_then(|window| window.hwnd().ok())
        .map_or(std::ptr::null_mut(), |handle| handle.0);
    crate::windows_folder_picker::pick(owner)
}

#[cfg(windows)]
fn pick_executable() -> Result<Option<String>, String> {
    pick_windows_path(
        concat!(
            "$picker = New-Object System.Windows.Forms.OpenFileDialog; ",
            "$picker.Filter = 'Windows executables (*.exe)|*.exe'; ",
            "$picker.CheckFileExists = $true; ",
            "try { if ($picker.ShowDialog() -eq 'OK') { [Console]::Write($picker.FileName) } } ",
            "finally { $picker.Dispose() }"
        ),
        "The executable file dialog could not open",
    )
}

#[cfg(windows)]
fn pick_windows_path(script: &str, failure: &str) -> Result<Option<String>, String> {
    use std::os::windows::process::CommandExt;
    let root = std::env::var_os("SystemRoot").ok_or("Windows system directory is unavailable")?;
    let command = format!(
        "Add-Type -AssemblyName System.Windows.Forms; [Console]::OutputEncoding = [Text.Encoding]::UTF8; {script}"
    );
    let output =
        Command::new(PathBuf::from(root).join("System32/WindowsPowerShell/v1.0/powershell.exe"))
            .args(["-NoProfile", "-STA", "-Command", &command])
            .creation_flags(0x08000000)
            .output()
            .map_err(|err| err.to_string())?;
    if !output.status.success() {
        return Err(failure.into());
    }
    let path = String::from_utf8(output.stdout).map_err(|err| err.to_string())?;
    Ok((!path.is_empty()).then_some(path))
}

#[cfg(target_os = "macos")]
fn macos_picker(script: &str) -> Result<Option<String>, String> {
    let output = Command::new("/usr/bin/osascript")
        .args(["-e", script])
        .output()
        .map_err(|err| err.to_string())?;
    if output.status.success() {
        let path = String::from_utf8(output.stdout).map_err(|err| err.to_string())?;
        let path = path.trim_end_matches(['\r', '\n']);
        return Ok((!path.is_empty()).then(|| path.to_owned()));
    }
    let error = String::from_utf8_lossy(&output.stderr);
    if error.contains("-128") || error.contains("User canceled") {
        return Ok(None);
    }
    Err(error.trim().to_owned())
}

#[cfg(target_os = "macos")]
fn pick_folder(_app: &tauri::AppHandle) -> Result<Option<String>, String> {
    macos_picker("POSIX path of (choose folder)")
}

#[cfg(target_os = "macos")]
fn pick_executable() -> Result<Option<String>, String> {
    macos_picker("POSIX path of (choose file)")
}

#[cfg(all(not(windows), not(target_os = "macos")))]
fn pick_folder(_app: &tauri::AppHandle) -> Result<Option<String>, String> {
    Err("Project selection is unavailable on this platform".into())
}

#[cfg(all(not(windows), not(target_os = "macos")))]
fn pick_executable() -> Result<Option<String>, String> {
    Err("Executable selection is unavailable on this platform".into())
}
