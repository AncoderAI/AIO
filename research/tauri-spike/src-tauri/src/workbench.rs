use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    io::{BufRead, BufReader, Read, Write},
    path::PathBuf,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{
    path::BaseDirectory, webview::NewWindowResponse, Emitter, Manager, WebviewUrl,
    WebviewWindowBuilder,
};

type Reply = Result<Value, String>;
type Pending = Arc<Mutex<HashMap<u64, mpsc::Sender<Reply>>>>;
const MAX_FRAME: u64 = 32 * 1024 * 1024;
const MAX_REQUEST: usize = 2 * 1024 * 1024;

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
                    let channel = match event {
                        "coding:changed" | "coding:delta" | "coding:activity" | "coding:batch" => {
                            "coding-event"
                        }
                        _ => "desktop-event",
                    };
                    let _ = app.emit_to("main", channel, message);
                }
            }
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

#[tauri::command]
pub async fn desktop_request(
    app: tauri::AppHandle,
    channel: String,
    mut args: Vec<Value>,
) -> Reply {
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
            _ => Duration::from_secs(90),
        };
        let result = match response.recv_timeout(timeout) {
            Ok(reply) => reply,
            Err(err) => {
                pending.lock().expect("pending replies lock").remove(&id);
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
