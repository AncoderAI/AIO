#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
mod windows_folder_picker;
mod workbench;
use std::{
    ffi::OsString,
    io::{Read, Write},
    path::PathBuf,
    process::{Command, Stdio},
    sync::{mpsc::SyncSender, Mutex},
    time::{Duration, Instant},
};
use tauri::{
    path::BaseDirectory,
    webview::{PageLoadEvent, WebviewBuilder},
    DragDropEvent, Emitter, LogicalPosition, LogicalSize, Manager, WebviewEvent, WebviewUrl,
    WindowEvent,
};
use workbench::{DesktopService, OpenFolderRequests};

fn folder_argument(mut args: impl Iterator<Item = OsString>) -> Option<String> {
    let path = PathBuf::from(args.next()?);
    if args.next().is_some() || !path.is_absolute() {
        return None;
    }
    path.into_os_string().into_string().ok()
}

fn notify_open_folder(app: &tauri::AppHandle) {
    let _ = app.emit_to(
        "main",
        "desktop-event",
        serde_json::json!({ "event": "app:open-folder" }),
    );
}

fn handle_folder_drop(app: &tauri::AppHandle, event: &DragDropEvent) {
    let DragDropEvent::Drop { paths, .. } = event else {
        return;
    };
    let paths = paths.clone();
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let queue = app.state::<OpenFolderRequests>();
        let mut queued = false;
        for path in paths {
            if !path.is_absolute()
                || !std::fs::symlink_metadata(&path).is_ok_and(|info| info.is_dir())
            {
                continue;
            }
            if let Ok(path) = path.into_os_string().into_string() {
                queue.push(path);
                queued = true;
            }
        }
        if queued {
            notify_open_folder(&app);
        }
    });
}

struct UiSmoke(bool);
struct SmokeDrop(Mutex<Option<Vec<PathBuf>>>);

/// Reads Unicode text from the Windows clipboard. The webview's ClipboardRead
/// permission is unavailable, so right-click and Ctrl+V paste use this instead.
#[cfg(windows)]
#[tauri::command]
fn desktop_paste_text() -> Result<String, String> {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, GetClipboardData, OpenClipboard,
    };
    use windows_sys::Win32::System::Memory::{GlobalLock, GlobalUnlock};
    use windows_sys::Win32::System::Ole::CF_UNICODETEXT;

    unsafe {
        let mut opened = false;
        for _ in 0..6 {
            if OpenClipboard(std::ptr::null_mut() as HWND) != 0 {
                opened = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        if !opened {
            return Err("The clipboard is busy".into());
        }
        let text = (|| {
            let handle = GetClipboardData(CF_UNICODETEXT as u32);
            if handle.is_null() {
                return Err("The clipboard has no text".into());
            }
            let chars = GlobalLock(handle) as *const u16;
            if chars.is_null() {
                return Err("The clipboard text is unavailable".into());
            }
            let mut length = 0usize;
            while *chars.add(length) != 0 {
                length += 1;
            }
            let text = String::from_utf16_lossy(std::slice::from_raw_parts(chars, length));
            GlobalUnlock(handle);
            Ok(text)
        })();
        CloseClipboard();
        text
    }
}

#[cfg(not(windows))]
#[tauri::command]
fn desktop_paste_text() -> Result<String, String> {
    Err("Native clipboard paste is unavailable".into())
}

#[tauri::command]
fn set_title_bar_theme(window: tauri::WebviewWindow, theme: String) -> Result<bool, String> {
    let theme = match theme.as_str() {
        "light" => tauri::Theme::Light,
        "dark" => tauri::Theme::Dark,
        _ => return Err("Invalid title bar theme".into()),
    };
    window
        .set_theme(Some(theme))
        .map_err(|error| error.to_string())?;
    Ok(true)
}

#[tauri::command]
fn desktop_ui_drop(app: tauri::AppHandle) -> Result<(), String> {
    let paths = app
        .state::<SmokeDrop>()
        .0
        .lock()
        .map_err(|err| err.to_string())?
        .take()
        .ok_or("No test drop is configured")?;
    handle_folder_drop(
        &app,
        &DragDropEvent::Drop {
            paths,
            position: tauri::PhysicalPosition::new(0.0, 0.0),
        },
    );
    Ok(())
}

#[tauri::command]
fn desktop_ui_ready(
    app: tauri::AppHandle,
    passed: bool,
    detail: Option<String>,
    timings: Option<Vec<u64>>,
) -> Result<(), String> {
    if !app.state::<UiSmoke>().0 {
        return Err("UI verification is not enabled".into());
    }
    if passed {
        println!("AIO React workbench and desktop bridge verified");
        if let Some(message) = detail.filter(|value| !value.is_empty()) {
            println!("{message}");
        }
        if let Some(samples) = timings {
            if samples.len() == 2 {
                println!("AIO first visible text ms: {},{}", samples[0], samples[1]);
            }
        }
    } else {
        eprintln!(
            "AIO React workbench did not initialize: {}",
            detail.unwrap_or_default()
        );
    }
    app.exit(if passed { 0 } else { 1 });
    Ok(())
}

#[tauri::command]
async fn check_pty(app: tauri::AppHandle) -> Result<String, String> {
    if cfg!(windows) {
        let response = run_sidecar(app, "./pty-probe.cjs", None).await?;
        if response["pty"]["implementation"] != "node-pty"
            || response["pty"]["columns"] != 100
            || response["pty"]["exitCode"] != 0
        {
            return Err("Windows node-pty was not verified".into());
        }
        Ok("Windows node-pty input, output, resize and exit verified".into())
    } else {
        check_terminal(false).await
    }
}

async fn check_terminal(use_test_child: bool) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || -> anyhow_result::Result<String> {
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        let size = PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        };
        let pair = native_pty_system().openpty(size)?;
        let command = if use_test_child {
            let mut command = CommandBuilder::new(std::env::current_exe()?);
            command.arg("--pty-child");
            command
        } else if cfg!(windows) {
            let system_root = std::env::var_os("SystemRoot").ok_or("Missing SystemRoot")?;
            let mut command =
                CommandBuilder::new(std::path::PathBuf::from(system_root).join("System32/cmd.exe"));
            command.args(["/d", "/q", "/c", "echo", "ancoder-pty-probe"]);
            command
        } else {
            let mut command = CommandBuilder::new("/bin/sh");
            command.args(["-c", "printf '%s\\n' ancoder-pty-probe"]);
            command
        };
        let mut reader = pair.master.try_clone_reader()?.take(4096);
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        std::thread::spawn(move || {
            let mut output = Vec::new();
            let _ = reader.read_to_end(&mut output);
            let _ = sender.send(output);
        });
        pair.master.resize(PtySize { cols: 100, ..size })?;
        let mut child = pair.slave.spawn_command(command)?;
        drop(pair.slave);
        let result = (|| -> anyhow_result::Result<String> {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                if let Some(status) = child.try_wait()? {
                    if !status.success() {
                        return Err("PTY child failed".into());
                    }
                    break;
                }
                if Instant::now() >= deadline {
                    return Err("PTY child timed out".into());
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            drop(pair.master);
            let output = receiver.recv_timeout(Duration::from_secs(2))?;
            if !String::from_utf8_lossy(&output).contains("ancoder-pty-probe") {
                return Err("PTY marker missing from output".into());
            }
            Ok("PTY output, resize and exit verified".into())
        })();
        if result.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        result
    })
    .await
    .map_err(|err| err.to_string())?
    .map_err(|err| err.to_string())
}

mod anyhow_result {
    pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
}

#[tauri::command]
async fn check_sidecar(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    run_sidecar(app, "./probe.cjs", None).await
}

async fn run_sidecar(
    app: tauri::AppHandle,
    script: &'static str,
    omp_probe: Option<(PathBuf, PathBuf)>,
) -> Result<serde_json::Value, String> {
    let resource = app
        .path()
        .resolve("probe-sidecar", BaseDirectory::Resource)
        .map_err(|err| err.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let node = resource.join(if cfg!(windows) { "node.exe" } else { "node" });
        let mut command = Command::new(node);
        command.current_dir(&resource).arg(script);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let timeout = if let Some((executable, sandbox)) = &omp_probe {
            command.arg("--omp-probe").arg(executable).arg(sandbox);
            Duration::from_secs(60)
        } else {
            Duration::from_secs(10)
        };
        let mut child = command
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|err| format!("Bundled Node could not start: {err}"))?;
        let result = (|| {
            child
                .stdin
                .take()
                .ok_or("Missing stdin")?
                .write_all(b"{\"id\":1,\"type\":\"handshake\"}\n")
                .map_err(|err| err.to_string())?;
            let deadline = Instant::now() + timeout;
            loop {
                if let Some(status) = child.try_wait().map_err(|err| err.to_string())? {
                    if !status.success() {
                        let mut diagnostic = String::new();
                        if let Some(stderr) = child.stderr.take() {
                            let _ = stderr.take(1024).read_to_string(&mut diagnostic);
                        }
                        return Err(format!("Sidecar exited: {status}: {}", diagnostic.trim()));
                    }
                    break;
                }
                if Instant::now() >= deadline {
                    return Err("Sidecar timed out".into());
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            let mut bytes = Vec::new();
            child
                .stdout
                .take()
                .ok_or("Missing stdout")?
                .take(4097)
                .read_to_end(&mut bytes)
                .map_err(|err| err.to_string())?;
            if bytes.len() > 4096 {
                return Err("Sidecar response exceeded 4096 bytes".into());
            }
            let response: serde_json::Value =
                serde_json::from_slice(&bytes).map_err(|err| err.to_string())?;
            if response["id"] != 1 || response["protocol"] != 1 {
                return Err("Invalid sidecar response".into());
            }
            if omp_probe.is_some() {
                let omp = &response["omp"];
                if omp["protocol"] != 2
                    || omp["ready"] != true
                    || omp["state"] != true
                    || omp["ephemeral"] != true
                {
                    return Err("Isolated OMP RPC v2 state was not verified".into());
                }
            }
            Ok(response)
        })();
        if result.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        result
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
async fn set_preview(app: tauri::AppHandle, visible: bool) -> Result<(), String> {
    if let Some(preview) = app.get_webview("preview") {
        return if visible {
            preview.show()
        } else {
            preview.hide()
        }
        .map_err(|err| err.to_string());
    }
    if visible {
        let url = "https://example.com/"
            .parse::<tauri::Url>()
            .map_err(|err| err.to_string())?;
        open_preview(&app, WebviewUrl::External(url), None)?;
    }
    Ok(())
}

fn open_preview(
    app: &tauri::AppHandle,
    url: WebviewUrl,
    fixture_loaded: Option<SyncSender<()>>,
) -> Result<(), String> {
    let fixture = fixture_loaded.is_some();
    let window = app.get_window("main").ok_or("Main window unavailable")?;
    window
        .add_child(
            WebviewBuilder::new("preview", url)
                .on_navigation(move |url| {
                    if fixture {
                        url.path() == "/preview-fixture.html"
                    } else {
                        url.scheme() == "https" && url.host_str() == Some("example.com")
                    }
                })
                .on_page_load(move |_webview, payload| {
                    if matches!(payload.event(), PageLoadEvent::Finished)
                        && payload.url().path() == "/preview-fixture.html"
                    {
                        if let Some(sender) = &fixture_loaded {
                            let _ = sender.try_send(());
                        }
                    }
                }),
            LogicalPosition::new(0, 155),
            LogicalSize::new(680, 400),
        )
        .map_err(|err| err.to_string())?;
    Ok(())
}

fn main() {
    let mut args = std::env::args_os().skip(1);
    let flag = args.next();
    let flag = flag.as_deref().and_then(|value| value.to_str());
    if cfg!(debug_assertions) && flag == Some("--pty-child") {
        println!("ancoder-pty-probe");
        return;
    }
    if cfg!(debug_assertions) && flag == Some("--pty-only") {
        let result = tauri::async_runtime::block_on(check_terminal(true));
        match result {
            Ok(report) => println!("{report}"),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
        return;
    }
    let omp_probe = if cfg!(debug_assertions) && flag == Some("--smoke-omp") {
        match (args.next(), args.next(), args.next()) {
            (Some(executable), Some(sandbox), None)
                if PathBuf::from(&executable).is_absolute()
                    && PathBuf::from(&sandbox).is_absolute() =>
            {
                Some((PathBuf::from(executable), PathBuf::from(sandbox)))
            }
            _ => {
                eprintln!(
                    "Usage: --smoke-omp <absolute OMP executable> <absolute isolated directory>"
                );
                std::process::exit(2);
            }
        }
    } else {
        None
    };
    let smoke = cfg!(debug_assertions) && flag == Some("--smoke");
    let live_provider = if cfg!(debug_assertions) {
        match flag {
            Some("--live-codex-ui") => Some("Codex"),
            Some("--live-claude-ui") => Some("Claude Code"),
            _ => None,
        }
    } else {
        None
    };
    let terminal_automation = cfg!(debug_assertions) && flag == Some("--terminal-automation");
    let workflow_verification = cfg!(debug_assertions)
        || std::env::var("AIO_WINDOWS_VERIFICATION").as_deref() == Ok("workflow08");
    let workflow_probe = workflow_verification && flag == Some("--smoke-workflow");
    // Never silently turn an unsupported verification invocation into the user's desktop.
    if !cfg!(debug_assertions)
        && !workflow_probe
        && matches!(
            flag,
            Some(
                "--smoke"
                    | "--smoke-ui"
                    | "--smoke-omp"
                    | "--smoke-workflow"
                    | "--terminal-automation"
                    | "--live-codex-ui"
                    | "--live-claude-ui"
            )
        )
    {
        eprintln!("This AIO build does not support the requested verification mode.");
        std::process::exit(2);
    }
    let ui_profile = if (cfg!(debug_assertions) || workflow_probe)
        && (flag == Some("--smoke-ui")
            || workflow_probe
            || live_provider.is_some()
            || terminal_automation)
    {
        let Some(path) = args
            .next()
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
        else {
            eprintln!(
                    "Usage: --smoke-ui <absolute test profile directory> or --terminal-automation <absolute profile> <absolute folder>"
                );
            std::process::exit(2);
        };
        Some(path)
    } else {
        None
    };
    let verify_ui = ui_profile.is_some() && !terminal_automation;
    let desktop = !smoke && omp_probe.is_none();
    let smoke_action = if verify_ui {
        args.next().and_then(|action| action.into_string().ok())
    } else {
        None
    };
    let (initial_folder, smoke_drop) = if terminal_automation {
        let folder = folder_argument(args);
        if folder.is_none() {
            eprintln!(
                "Usage: --terminal-automation <absolute profile directory> <absolute folder>"
            );
            std::process::exit(2);
        }
        (folder, None)
    } else if flag == Some("--open-folder") || smoke_action.as_deref() == Some("--open-folder") {
        (folder_argument(args), None)
    } else if smoke_action.as_deref() == Some("--drop-folder") {
        (None, Some(args.map(PathBuf::from).collect::<Vec<_>>()))
    } else {
        (None, None)
    };
    if flag == Some("--open-folder") && initial_folder.is_none() {
        eprintln!("Usage: --open-folder <absolute directory>");
        std::process::exit(2);
    }
    let smoke_folder_name = if verify_ui {
        initial_folder
            .as_deref()
            .map(std::path::Path::new)
            .or_else(|| {
                smoke_drop
                    .as_ref()
                    .and_then(|paths| paths.last())
                    .map(PathBuf::as_path)
            })
            .and_then(std::path::Path::file_name)
            .and_then(|name| name.to_str())
            .map(str::to_owned)
    } else {
        None
    };
    let verify_drop = smoke_drop.is_some();
    let builder = tauri::Builder::default()
        .manage(OpenFolderRequests::new(initial_folder))
        .manage(SmokeDrop(Mutex::new(smoke_drop)));
    #[cfg(windows)]
    let builder = if desktop && !verify_ui && !terminal_automation {
        builder.plugin(tauri_plugin_single_instance::init(|app, args, _| {
            let mut args = args.into_iter().skip(1);
            if args.next().as_deref() == Some("--open-folder") {
                if let Some(path) = folder_argument(args.map(OsString::from)) {
                    app.state::<OpenFolderRequests>().push(path);
                    notify_open_folder(app);
                }
            }
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
    } else {
        builder
    };
    builder
        .on_window_event(|window, event| {
            if window.label() == "main" {
                match event {
                    WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed => {
                        workbench::reset_project_window(window.app_handle());
                    }
                    WindowEvent::DragDrop(event) => handle_folder_drop(window.app_handle(), event),
                    _ => {}
                }
            }
        })
        .on_webview_event(|webview, event| {
            if webview.label() == "main" {
                if let WebviewEvent::DragDrop(event) = event {
                    handle_folder_drop(webview.app_handle(), event);
                }
            }
        })
        .manage(DesktopService::default())
        .manage(UiSmoke(verify_ui))
        .on_page_load(move |webview, payload| {
            if webview.label() == "main" && matches!(payload.event(), PageLoadEvent::Started) {
                workbench::reset_project_window(webview.app_handle());
            }
            if verify_ui && webview.label() == "main" && matches!(payload.event(), PageLoadEvent::Finished) {
                let script = r#"
                    (async () => {
                        const liveProvider = LIVE_PROVIDER_NAME;
                        const expectedFolder = SMOKE_FOLDER_NAME;
                        const verifyDrop = VERIFY_DROP;
                        let testDrop = verifyDrop;
                        let passed = false;
                        let detail;
                        const timings = [];
                        try {
                            for (let count = 0; count < (WORKFLOW_PROBE ? 400 : 120); count += 1) {
                                if (testDrop && document.querySelector('.app-shell[data-ready="true"]')) {
                                    testDrop = false;
                                    await window.__TAURI__.core.invoke('desktop_ui_drop');
                                }
                                if (expectedFolder && document.querySelector('.title-toolbar__identity strong')?.textContent !== expectedFolder) {
                                    await new Promise((resolve) => setTimeout(resolve, 100));
                                    continue;
                                }
                                if (verifyDrop) {
                                    const droppedProject = [...document.querySelectorAll('.auto-hide-panel--sidebar:not([inert]) .project-row__main')]
                                        .find((row) => row.textContent.trim() === expectedFolder);
                                    if (!droppedProject?.getClientRects().length) {
                                        await new Promise((resolve) => setTimeout(resolve, 100));
                                        continue;
                                    }
                                }
                                if (document.title === 'AIO'
                                    && document.querySelector('#root .app-shell[data-ready="true"] .workbench__content')
                                    && !document.querySelector('#sidecar, #pty, #show, #hide')) {
                                    const [meta, settings, projects, runtimes] = await Promise.all([
                                        window.prime.app.getMeta(), window.prime.settings.get(),
                                        window.prime.projects.listInitial('omp', true),
                                        window.prime.agent.list(),
                                    ]);
                                    const restoreEntries = await window.prime.terminal.listRestorable(projects.map(({ id }) => id));
                                    const restoreRows = restoreEntries && typeof restoreEntries === 'object'
                                        ? Object.values(restoreEntries).flat()
                                        : [];
                                    passed = meta.platform === 'win32' && settings.activeHarness === 'omp'
                                        && Array.isArray(projects) && projects.length <= 1 && Array.isArray(runtimes)
                                        && restoreEntries !== null && typeof restoreEntries === 'object'
                                        && !document.querySelector('.sidebar .session-row__archive');
                                    if (!passed) throw new Error('Workbench preflight state mismatch: ' + JSON.stringify({
                                        platform: meta.platform,
                                        harness: settings.activeHarness,
                                        projects: Array.isArray(projects) ? projects.length : typeof projects,
                                        runtimesArray: Array.isArray(runtimes),
                                        restores: restoreEntries === null ? 'null' : typeof restoreEntries,
                                        archive: Boolean(document.querySelector('.sidebar .session-row__archive')),
                                    }));
                                    if (restoreRows.length) {
                                        const projectIds = new Set(projects.map(({ id }) => id));
                                        if (!restoreRows.some((entry) => entry.branch?.startsWith('aio/smoke/'))
                                            || !restoreRows.every((entry) => projectIds.has(entry.ownerProjectId)
                                                && entry.projectId && entry.cwd && (entry.branch?.startsWith('aio/smoke/')
                                                    || (!entry.branch && entry.projectId === entry.ownerProjectId
                                                        && projects.some((p) => p.id === entry.projectId && p.primaryFolder === entry.cwd))))) {
                                            throw new Error('Isolated terminal restore metadata mismatch: ' + JSON.stringify(restoreRows));
                                        }
                                        detail = 'AIO isolated terminal restore metadata verified';
                                    }
                                    const workflowGoal = 'AIO Windows workflow restart smoke';
                                    const workflowWaitFor = async (check, description, attempts = 160) => {
                                        for (let attempt = 0; attempt < attempts; attempt += 1) {
                                            const result = await check();
                                            if (result) return result;
                                            await new Promise((resolve) => setTimeout(resolve, 50));
                                        }
                                        throw new Error(description);
                                    };
                                    const project = projects[0];
                                    if (WORKFLOW_PROBE && !project) throw new Error('Missing workflow smoke project');
                                    if (!liveProvider && !verifyDrop && project) {
                                        const tools = await workflowWaitFor(() => {
                                            const button = document.getElementById('workbench-project-tools-button');
                                            return button && !button.disabled ? button : null;
                                        }, 'Project tools were not available for workflow smoke');
                                        if (tools.getAttribute('aria-expanded') !== 'true') tools.click();
                                        await workflowWaitFor(() => document.querySelector('#workbench-project-tools [data-testid="workflow-panel"]'),
                                            'Workflow panel did not open in project tools');
                                        const existing = (await window.prime.workflows.list(project.id, project.path))
                                            .find((run) => run.prompt === workflowGoal);
                                        if (!existing) {
                                            const started = await window.prime.workflows.start(project.id, project.path, {
                                                prompt: workflowGoal,
                                                agent: 'codex',
                                            });
                                            const checkpoint = await workflowWaitFor(async () => {
                                                const run = (await window.prime.workflows.list(project.id, project.path))
                                                    .find((candidate) => candidate.id === started.id);
                                                return run?.status === 'ready' && run.stages[0]?.status === 'completed' ? run : null;
                                            }, 'Workflow plan stage did not reach a durable checkpoint');
                                            if (!checkpoint.workspace || checkpoint.workspace === project.path) {
                                                throw new Error('Workflow smoke did not provision an isolated managed worktree: ' + JSON.stringify(checkpoint));
                                            }
                                            await workflowWaitFor(() => {
                                                const row = document.querySelector('[data-workflow-id="' + checkpoint.id + '"]');
                                                return row?.querySelector('[data-stage-name="plan"][data-stage-status="completed"]')
                                                    && row.querySelector('[data-testid="workflow-continue"]');
                                            }, 'Workflow checkpoint was not visible in the WebView');
                                            if (WORKFLOW_PROBE) detail = 'AIO workflow checkpoint visible';
                                        } else {
                                            if (existing.status !== 'ready' || existing.stages[0]?.status !== 'completed'
                                                || !existing.stages[0].attemptId || existing.stages[1]?.status !== 'pending') {
                                                throw new Error('Workflow restart checkpoint mismatch: ' + JSON.stringify(existing));
                                            }
                                            const row = await workflowWaitFor(() => document.querySelector('[data-workflow-id="' + existing.id + '"]'),
                                                'Persisted workflow was not restored in the WebView');
                                            if (!row.querySelector('[data-stage-name="plan"][data-stage-status="completed"]')
                                                || !row.querySelector('[data-testid="workflow-continue"]')) {
                                                throw new Error('Restored workflow controls are incomplete');
                                            }
                                            if (!existing.workspace || existing.workspace === project.path) {
                                                throw new Error('Restored workflow lost its isolated managed worktree: ' + JSON.stringify(existing));
                                            }
                                            let advanced = existing;
                                            for (const [position, stageName] of ['develop', 'test', 'review'].entries()) {
                                                const stageIndex = position + 1;
                                                const cursor = advanced.stages[stageIndex - 1].attemptId;
                                                const currentRow = await workflowWaitFor(() => {
                                                    const candidate = document.querySelector('[data-workflow-id="' + existing.id + '"]');
                                                    return candidate?.querySelector('[data-testid="workflow-continue"]') ? candidate : null;
                                                }, 'Workflow continue control was not rendered for ' + stageName);
                                                currentRow.querySelector('[data-testid="workflow-continue"]').click();
                                                advanced = await workflowWaitFor(async () => {
                                                    const run = (await window.prime.workflows.list(project.id, project.path))
                                                        .find((candidate) => candidate.id === existing.id);
                                                    const expectedStatus = stageIndex === 3 ? 'completed' : 'ready';
                                                    return run?.status === expectedStatus && run.stages[stageIndex]?.status === 'completed' ? run : null;
                                                }, 'Workflow ' + stageName + ' stage did not complete after restart');
                                                const duplicate = await Promise.allSettled([window.prime.workflows.resume(
                                                    project.id, project.path, existing.id, { action: 'continue', attemptId: cursor },
                                                )]);
                                                if (duplicate[0].status !== 'rejected'
                                                    || advanced.stages.filter((stage) => stage.status === 'completed').length !== stageIndex + 1) {
                                                    throw new Error('Workflow stale continuation was accepted after ' + stageName);
                                                }
                                                await workflowWaitFor(() => document.querySelector('[data-workflow-id="' + existing.id + '"] '
                                                    + '[data-stage-name="' + stageName + '"][data-stage-status="completed"]'),
                                                'Completed workflow stage was not rendered: ' + stageName);
                                            }
                                            const attemptIds = advanced.stages.map((stage) => stage.attemptId);
                                            if (advanced.stages.length !== 4 || advanced.stages.some((stage) => stage.status !== 'completed' || !stage.summary)
                                                || new Set(attemptIds).size !== 4
                                                || advanced.stages.some((stage) => stage.attempts?.length !== 1
                                                    || stage.attempts[0].id !== stage.attemptId
                                                    || stage.attempts[0].status !== 'completed'
                                                    || !stage.summary.includes('AIO smoke workflow child completed: ' + stage.name))) {
                                                throw new Error('Workflow did not finish four durable stages exactly once: ' + JSON.stringify(advanced));
                                            }
                                            detail = [detail, 'AIO workflow checkpoint restored and all four stages completed exactly once'].filter(Boolean).join('\n');
                                        }
                                        if (!WORKFLOW_PROBE && tools.getAttribute('aria-expanded') === 'true') {
                                            tools.click();
                                            await workflowWaitFor(() => !document.getElementById('workbench-project-tools'),
                                                'Project tools did not close after workflow smoke');
                                        }
                                    }
                                    if (WORKFLOW_PROBE) break;
                                    const noHarnessClose = document.querySelector('.modal[role="dialog"] .modal__header button');
                                    if (!meta.harnesses.omp.path && noHarnessClose) {
                                        noHarnessClose.click();
                                        await new Promise((resolve) => setTimeout(resolve, 50));
                                    }
                                    const dualWorkspace = document.querySelector('[data-testid="dual-workspace"]');
                                    if (dualWorkspace) {
                                        const waitForDual = async (check, label) => {
                                            for (let attempt = 0; attempt < 120; attempt++) {
                                                const result = check();
                                                if (result) return result;
                                                await new Promise((resolve) => setTimeout(resolve, 50));
                                            }
                                            throw new Error(label);
                                        };
                                        const terminal = dualWorkspace.querySelector('[data-workspace-pane="terminal"]');
                                        const headless = dualWorkspace.querySelector('[data-workspace-pane="headless"]');
                                        if (!terminal || !headless || headless.getBoundingClientRect().right > terminal.getBoundingClientRect().left + 1) {
                                            throw new Error('Expected the Bot workspace to the left of the terminal workspace');
                                        }
                                        const terminalContent = terminal.querySelector('#dual-workspace-terminal-content');
                                        const headlessContent = headless.querySelector('#dual-workspace-headless-content');
                                        for (const [lane, content, other] of [['terminal', terminalContent, headlessContent], ['headless', headlessContent, terminalContent]]) {
                                            const toggle = dualWorkspace.querySelector('[data-testid="toggle-' + lane + '-workspace"]');
                                            toggle.click();
                                            await waitForDual(() => content.hidden && !other.hidden, 'Could not collapse only the ' + lane + ' workspace');
                                            toggle.click();
                                            await waitForDual(() => !content.hidden && !other.hidden, 'Could not restore the ' + lane + ' workspace');
                                        }
                                        const project = projects[0];
                                        if (project && liveProvider) {
                                            const pluginId = liveProvider === 'Codex' ? 'codex' : 'claude';
                                            const nonce = crypto.randomUUID();
                                            const expected = Array.from({ length: 8 }, (_, n) => 'AIO-' + (n + 1) + '-' + nonce).join('\n');
                                            const liveTurn = async (prompt, expectedText, resume) => {
                                                const start = performance.now();
                                                let firstTextMs;
                                                const task = await window.prime.headless.run({ pluginId, projectId: project.id, cwd: project.primaryFolder, prompt, resume }, (job) => {
                                                    if (job.text && firstTextMs === undefined) firstTextMs = performance.now() - start;
                                                });
                                                const result = await task.result;
                                                if (result.status !== 'completed' || result.text.trim().replaceAll('\r\n', '\n') !== expectedText) {
                                                    throw new Error(liveProvider + ' headless smoke did not return the expected text: ' + (result.error ?? result.status));
                                                }
                                                timings.push(Math.round(firstTextMs ?? performance.now() - start));
                                                return result.resume;
                                            };
                                            const resume = await liveTurn('Output exactly the following eight lines as plain text, without tools or code fences:\n' + expected, expected);
                                            if (!resume) throw new Error(liveProvider + ' did not return a resume token');
                                            await liveTurn('Repeat the same eight lines from your last reply, replacing only AIO with WARM. No tools or code fences.', expected.replaceAll('AIO-', 'WARM-'), resume);
                                        } else if (project) {
                                            const terminalPicker = terminal.querySelector('.terminal-workspace-input button[aria-haspopup="menu"]');
                                            terminalPicker.click();
                                            const omp = await waitForDual(() => [...terminal.querySelectorAll('[role="menuitemradio"]')].find((option) => option.textContent.trim() === 'OMP'), 'OMP terminal choice is missing');
                                            omp.click();
                                            const submitEdit = async () => {
                                                const checkbox = terminal.querySelector('.terminal-workspace-input__edit input');
                                                if (!checkbox.checked) checkbox.click();
                                                const editor = terminal.querySelector('[data-testid="terminal-workspace-draft"]');
                                                Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(editor, 'echo AIO edit-mode smoke');
                                                editor.dispatchEvent(new Event('input', { bubbles: true }));
                                                await waitForDual(() => !editor.form.querySelector('[type="submit"]').disabled, 'Editing did not enable terminal submission');
                                                editor.form.requestSubmit();
                                            };
                                            if (terminal.querySelector('.terminal-surface')) throw new Error('Selecting an agent opened a terminal before editing');
                                            await submitEdit();
                                            const firstSurface = await waitForDual(() => terminal.querySelector('.terminal-drawer:not([hidden]) .terminal-surface:not([hidden])'), 'The OMP terminal surface did not open');
                                            await waitForDual(() => terminal.querySelector('.terminal-live-dot.is-connected'), 'The OMP terminal did not connect');
                                            const firstTerminalCount = terminal.querySelectorAll('.terminal-drawer [role="tab"]').length;
                                            terminalPicker.click();
                                            const secondOmp = await waitForDual(() => [...terminal.querySelectorAll('[role="menuitemradio"]')].find((option) => option.textContent.trim() === 'OMP'), 'Second OMP terminal choice is missing');
                                            secondOmp.click();
                                            await waitForDual(() => !terminal.querySelector('[data-testid="terminal-workspace-draft"]').disabled, 'First edit submission did not settle');
                                            await submitEdit();
                                            await waitForDual(() => terminal.querySelectorAll('.terminal-drawer [role="tab"]').length === firstTerminalCount + 1, 'Selecting OMP again did not create an independent terminal tab');
                                            await waitForDual(() => terminal.querySelectorAll('.terminal-live-dot.is-connected').length >= 2, 'Both OMP terminal tabs are not connected');
                                            const surface = await waitForDual(() => {
                                                const active = terminal.querySelector('.terminal-drawer:not([hidden]) .terminal-surface:not([hidden])');
                                                return active && active !== firstSurface ? active : undefined;
                                            }, 'The second OMP terminal surface did not open');
                                            const terminalToggle = dualWorkspace.querySelector('[data-testid="toggle-terminal-workspace"]');
                                            terminalToggle.click();
                                            await waitForDual(() => terminalContent.hidden, 'The terminal pane did not fold');
                                            terminalToggle.click();
                                            await waitForDual(() => !terminalContent.hidden && terminal.querySelector('.terminal-drawer:not([hidden]) .terminal-surface:not([hidden])') === surface, 'Folding replaced the terminal surface');
                                            const newTerminalButton = document.querySelector('[data-testid="toolbar-new-terminal"]');
                                            terminalToggle.click();
                                            await waitForDual(() => terminalContent.hidden, 'The terminal pane did not fold before launching a shell');
                                            newTerminalButton.click();
                                            await waitForDual(() => !terminalContent.hidden
                                                && terminal.querySelectorAll('.terminal-drawer [role="tab"]').length === firstTerminalCount + 2,
                                                'The toolbar did not open a new terminal tab and reveal its workspace');
                                            for (const pluginId of ['omp', 'claude', 'codex']) {
                                                for (const role of [undefined, 'bot']) {
                                                    const marker = ['AIO dual-workspace smoke', pluginId, role ?? 'normal'].join(' ');
                                                    const task = await window.prime.headless.run({ pluginId, projectId: project.id, cwd: project.primaryFolder, role, prompt: marker });
                                                    const result = await task.result;
                                                    const expectedStatus = role === 'bot' ? 'idle' : 'completed';
                                                    if (result.status !== expectedStatus || !result.text.includes(marker)) throw new Error(pluginId + ' headless route did not complete: ' + (result.error ?? result.status));
                                                }
                                            }
                                            const headlessTabs = await waitForDual(() => headless.querySelector('[data-testid="headless-workspace-tabs"]'), 'Headless workspace tabs are missing');
                                            const createHeadlessTab = async (pluginId, role, prompt) => {
                                                const selector = '[data-headless-tab] [data-testid="headless-bot-workspace"][data-choice="' + pluginId + '"][data-role="' + role + '"]';
                                                const previousCount = headlessTabs.querySelectorAll(selector).length;
                                                const menu = headlessTabs.querySelector('[data-testid="' + (role === 'bot' ? 'headless-new-bot' : 'headless-new-runtime') + '"]');
                                                menu.querySelector('button').click();
                                                const name = ({ omp: 'OMP', claude: 'Claude Code', codex: 'Codex' })[pluginId] + (role === 'bot' ? ' Bot' : '');
                                                const option = await waitForDual(() => [...menu.querySelectorAll('[role="menuitemradio"]')].find((button) => button.textContent.trim() === name), 'Headless CLI choice is missing');
                                                option.click();
                                                await waitForDual(() => headlessTabs.querySelectorAll(selector).length === previousCount + 1, 'Headless tab was not created for ' + pluginId + ' ' + role);
                                                const page = await waitForDual(() => [...headlessTabs.querySelectorAll('[data-headless-tab]')].find((candidate) => !candidate.hidden
                                                    && candidate.querySelector('[data-testid="headless-bot-workspace"][data-choice="' + pluginId + '"][data-role="' + role + '"]')), 'Headless tab page is missing');
                                                const input = await waitForDual(() => page.querySelector('[data-testid="headless-bot-input"]:not(:disabled)'), 'Headless workspace did not become ready: ' + pluginId);
                                                Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, prompt);
                                                input.dispatchEvent(new Event('input', { bubbles: true }));
                                                const send = await waitForDual(() => input.form?.querySelector('button[type="submit"]:enabled'),
                                                    'Headless tab did not accept its draft for ' + prompt);
                                                send.click();
                                                await waitForDual(() => page.querySelector('.headless-bot-message.is-assistant')?.textContent.includes(prompt), 'Headless tab did not render its own result for ' + prompt);
                                            };
                                            await createHeadlessTab('claude', 'ordinary', 'AIO right Claude tab one');
                                            await createHeadlessTab('claude', 'ordinary', 'AIO right Claude tab two');
                                            if (headlessTabs.querySelectorAll('[data-headless-tab] [data-testid="headless-bot-workspace"][data-choice="claude"][data-role="ordinary"]').length < 2) {
                                                throw new Error('Two independent Claude headless tabs were not retained');
                                            }
                                            await createHeadlessTab('codex', 'bot', 'AIO right Codex Bot tab');
                                            const history = await window.prime.headless.listSessions(project.id);
                                            const claudeHistory = history.find((entry) => entry.title === 'AIO right Claude tab one');
                                            const savedClaude = claudeHistory ? await window.prime.headless.readSession(project.id, claudeHistory.id) : null;
                                            if (!savedClaude?.resume || !savedClaude.messages.some((message) => message.role === 'assistant' && message.text.includes('AIO right Claude tab one'))) {
                                                throw new Error('Headless history did not restore the Claude transcript and resume identity');
                                            }
                                            const interactiveRuntimeIds = (await window.prime.agent.list()).map((runtime) => runtime.runtimeId).sort().join(',');
                                            for (const pluginId of ['omp', 'claude', 'codex']) {
                                                const options = { pluginId, projectId: project.id, cwd: project.primaryFolder, prompt: 'AIO smoke wait for cancel' };
                                                const [firstTask, secondTask] = await Promise.all([
                                                    window.prime.headless.run(options),
                                                    window.prime.headless.run(options),
                                                ]);
                                                if (firstTask.id === secondTask.id) throw new Error(pluginId + ' concurrent headless jobs shared an identity');
                                                const visibleRuntimeIds = (await window.prime.agent.list()).map((runtime) => runtime.runtimeId).sort().join(',');
                                                if (pluginId === 'omp' && visibleRuntimeIds !== interactiveRuntimeIds) {
                                                    throw new Error('Unattended OMP runtime leaked into interactive discovery');
                                                }
                                                const cancelled = await Promise.all([firstTask.cancel(), secondTask.cancel()]);
                                                if (cancelled.some((value) => value !== true)) throw new Error(pluginId + ' concurrent headless cancellation failed');
                                                const results = await Promise.all([firstTask.result, secondTask.result]);
                                                if (results.some((result) => result.status !== 'cancelled')) throw new Error(pluginId + ' concurrent headless jobs did not settle independently');
                                            }
                                            for (const count of [5, 10, 15, 20]) {
                                                const work = Array.from({ length: count }, (_, index) => ({
                                                    pluginId: ['omp', 'claude', 'codex'][index % 3],
                                                    projectId: project.id,
                                                    cwd: project.primaryFolder,
                                                    role: index % 2 === 0 ? undefined : 'bot',
                                                    prompt: 'AIO Windows batch ' + count + ' index ' + index,
                                                }));
                                                const jobs = await Promise.all(work.map((options) => window.prime.headless.run(options)));
                                                if (new Set(jobs.map((task) => task.id)).size !== count) throw new Error('Duplicate native jobs in batch ' + count);
                                                const results = await Promise.all(jobs.map((task) => task.result));
                                                if (results.some((result, index) => result.status !== (work[index].role === 'bot' ? 'idle' : 'completed')
                                                    || !result.text.includes(work[index].prompt))) {
                                                    throw new Error('Native headless output mixed or failed in batch ' + count);
                                                }
                                            }
                                            const changed = await window.prime.settings.update({ locale: 'zh-CN' });
                                            const confirmed = await window.prime.settings.get();
                                            const failures = await Promise.allSettled([
                                                window.prime.settings.update({ locale: 'invalid-locale' }),
                                                window.__TAURI__.core.invoke('desktop_request', { channel: 'projects:add-selected', args: [meta.homeDir] }),
                                            ]);
                                            if (changed.locale !== 'zh-CN' || confirmed.locale !== 'zh-CN' || failures.some((result) => result.status !== 'rejected')) {
                                                throw new Error('Settings validation smoke mismatch');
                                            }
                                        }
                                        break;
                                    }
                                    const picker = document.querySelector('[data-testid="coding-runtime-select"]');
                                    const plus = picker?.previousElementSibling;
                                    const trigger = picker?.querySelector('button');
                                    if (!plus?.matches('[data-composer-menu-trigger]') || !trigger || trigger.textContent.trim() !== 'OMP'
                                        || trigger.getBoundingClientRect().left < plus.getBoundingClientRect().right) {
                                        throw new Error('The runtime menu is not immediately to the right of the composer + button');
                                    }
                                    const hitTest = (element, expected = element) => {
                                        const bounds = element.getBoundingClientRect();
                                        return bounds.width > 0 && bounds.height > 0
                                            && expected.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
                                    };
                                    if (!hitTest(trigger)) throw new Error('The runtime menu trigger is covered');
                                    trigger.click();
                                    await new Promise((resolve) => setTimeout(resolve, 100));
                                    const menu = picker.querySelector('[role="menu"]');
                                    const options = Array.from(picker.querySelectorAll('[role="menuitemradio"]'));
                                    if (trigger.getAttribute('aria-expanded') !== 'true'
                                        || !menu
                                        || options.map((option) => option.querySelector('span').firstChild.textContent).join(',') !== 'OMP,Claude Code,Codex'
                                        || !options.every((option) => hitTest(option, option.disabled ? menu : option))) {
                                        throw new Error('Clicking the runtime menu did not display three visible choices');
                                    }
                                    const agentTerminalOutputs = new Map();
                                    const stopAgentTerminalData = liveProvider ? null : window.prime.terminal.onData(({ terminalId, data }) => {
                                        agentTerminalOutputs.set(terminalId, (agentTerminalOutputs.get(terminalId) ?? '') + data);
                                    });
                                    if (liveProvider) trigger.click();
                                    else options[0].click();
                                    await new Promise((resolve) => setTimeout(resolve, 50));
                                    if (trigger.getAttribute('aria-expanded') !== 'false' || picker.querySelector('[role="menu"]')) {
                                        throw new Error('Selecting a runtime did not close the menu');
                                    }
                                    const availability = await window.__TAURI__.core.invoke('desktop_request', { channel: 'coding:status', args: [] });
                                    passed = passed && (liveProvider ? availability[liveProvider === 'Codex' ? 'codex' : 'claude'].available : availability.codex.available && availability.claude.available);
                                    if (!passed) throw new Error('Coding CLI smoke availability mismatch');
                                    const waitFor = async (check, description, attempts = 50) => {
                                        for (let attempt = 0; attempt < attempts; attempt += 1) {
                                            const result = check();
                                            if (result) return result;
                                            await new Promise((resolve) => setTimeout(resolve, 50));
                                        }
                                        throw new Error(description);
                                    };
                                    let checkedOmpComposerRoute = false;
                                    const verifyAgentTerminal = async (name, marker) => {
                                        const tab = await waitFor(() => {
                                            const active = document.querySelector('.terminal-drawer:not([hidden]) .terminal-tab.is-active');
                                            return active?.querySelector('[role="tab"]').textContent.trim().startsWith(name + ' ')
                                                && active.querySelector('.terminal-live-dot.is-connected') ? active : null;
                                        }, 'Runtime did not open a new terminal: ' + name, 160);
                                        const terminalId = marker ? await waitFor(() => [...agentTerminalOutputs]
                                            .find(([, output]) => output.includes('AIO-TERMINAL-' + marker))?.[0],
                                            'Incorrect process output for terminal: ' + name, 120) : undefined;
                                        const terminalOutput = () => agentTerminalOutputs.get(terminalId);
                                        if (marker === 'CLAUDE') {
                                            const keys = [];
                                            const stopKeyProbe = await window.__TAURI__.event.listen('desktop-event', ({ payload }) => {
                                                if (payload.event === 'smoke:terminal-key') keys.push(payload.payload);
                                            });
                                            try {
                                                const input = document.querySelector('.terminal-drawer:not([hidden]) .terminal-surface:not([hidden]) .xterm-helper-textarea');
                                                const tabButton = tab.querySelector('[role="tab"]');
                                                tabButton.focus();
                                                tabButton.click();
                                                if (document.activeElement !== input) throw new Error('Choosing the active terminal did not restore its keyboard focus');
                                                for (let i = 0; i < 2; i++) {
                                                    const target = document.activeElement;
                                                    const event = new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', keyCode: 9, shiftKey: true, bubbles: true, cancelable: true });
                                                    target.dispatchEvent(event);
                                                    if (!event.defaultPrevented || document.activeElement !== input) throw new Error('Shift+Tab escaped from the terminal');
                                                }
                                                input.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', keyCode: 75, ctrlKey: true, bubbles: true, cancelable: true }));
                                                await waitFor(() => keys.length >= 3, 'Terminal did not receive the keyboard shortcuts');
                                                if (keys.join('|') !== '\x1b[Z|\x1b[Z|\x0b' || document.querySelector('.command-palette')) {
                                                    throw new Error('AIO intercepted or duplicated terminal shortcuts');
                                                }
                                            } finally { stopKeyProbe(); }
                                        }
                                        if (marker === 'OMP' && !checkedOmpComposerRoute) {
                                            checkedOmpComposerRoute = true;
                                            let rpcCalls = 0;
                                            const stopRpcProbe = await window.__TAURI__.event.listen('desktop-event', ({ payload }) => {
                                                if (payload.event === 'smoke:omp-rpc') rpcCalls++;
                                            });
                                            const composer = document.querySelector('.composer');
                                            const input = composer.querySelector('textarea');
                                            const setDraft = (text) => {
                                                Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, text);
                                                input.dispatchEvent(new Event('input', { bubbles: true }));
                                            };
                                            const setCommand = async (text) => {
                                                setDraft(text);
                                                return waitFor(() => composer.querySelector('.send-button:not(:disabled)'), 'OMP composer cannot send');
                                            };
                                            const expectOutput = (marker) => waitFor(() => terminalOutput()?.includes(marker),
                                                'Composer input was not executed in the active OMP terminal: ' + marker, 120);
                                            await setCommand('echo AIO-%OS%-ENTER');
                                            input.focus();
                                            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
                                            await expectOutput('AIO-Windows_NT-ENTER');
                                            await waitFor(() => input.value === '', 'Keyboard delivery did not clear the draft');
                                            (await setCommand('echo AIO-%OS%-BUTTON')).click();
                                            await expectOutput('AIO-Windows_NT-BUTTON');
                                            await waitFor(() => input.value === '', 'Terminal delivery did not clear the draft');
                                            if (rpcCalls) {
                                                throw new Error('Terminal delivery also called OMP RPC');
                                            }
                                            const drawer = document.querySelector('.terminal-drawer');
                                            const toggle = document.querySelector('button[aria-label^="Toggle terminal"],button[aria-label^="\u5207\u6362\u7ec8\u7aef"]');
                                            toggle.click();
                                            await waitFor(() => drawer.hidden, 'Could not hide OMP terminal for fallback test');
                                            (await setCommand('AIO smoke ordinary composer')).click();
                                            await waitFor(() => rpcCalls === 1,
                                                'Hiding the OMP terminal did not return the composer to OMP RPC', 120);
                                            await waitFor(() => input.value === 'AIO smoke ordinary composer', 'Fallback did not finish restoring its test draft', 120);
                                            setDraft('');
                                            toggle.click();
                                            await waitFor(() => !drawer.hidden && tab.classList.contains('is-active'), 'Could not reopen the OMP terminal');
                                            stopRpcProbe();
                                        } else if (marker === 'CLAUDE' || marker === 'CODEX') {
                                            const key = marker.toLowerCase();
                                            const rpcPrompts = new Set();
                                            const stopRpcProbe = await window.__TAURI__.event.listen('coding-event', ({ payload }) => {
                                                if (payload.event !== 'coding:changed' || payload.payload.provider !== key) return;
                                                for (const message of payload.payload.messages) {
                                                    if (message.role === 'user') rpcPrompts.add(message.text);
                                                }
                                            });
                                            try {
                                                const panel = await waitFor(() => document.querySelector('.coding-cli-panel[aria-label="' + name + '"]'), 'Missing composer for ' + name);
                                                const input = panel.querySelector('textarea');
                                                const expectOutput = (suffix) => waitFor(() => terminalOutput()?.includes('AIO-Windows_NT-' + marker + '-' + suffix),
                                                    'Composer did not submit to the ' + name + ' terminal: ' + suffix, 120);
                                                const fill = async (prompt) => {
                                                    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, prompt);
                                                    input.dispatchEvent(new Event('input', { bubbles: true }));
                                                    return waitFor(() => panel.querySelector('button[type="submit"]:not(:disabled)'), 'Send unavailable: ' + name);
                                                };
                                                const keyboardPrompt = 'echo AIO-%OS%-' + marker + '-ENTER';
                                                const clickPrompt = 'echo AIO-%OS%-' + marker + '-CLICK';
                                                await fill(keyboardPrompt);
                                                input.focus();
                                                input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
                                                await expectOutput('ENTER');
                                                await waitFor(() => input.value === '', 'Keyboard delivery did not clear the ' + name + ' draft');
                                                (await fill(clickPrompt)).click();
                                                await expectOutput('CLICK');
                                                await waitFor(() => input.value === '', 'Click delivery did not clear the ' + name + ' draft');
                                                const drawer = document.querySelector('.terminal-drawer');
                                                const toggle = document.querySelector('button[aria-label^="Toggle terminal"],button[aria-label^="\u5207\u6362\u7ec8\u7aef"]');
                                                toggle.click();
                                                await waitFor(() => drawer.hidden, 'Could not hide the ' + name + ' terminal');
                                                const fallbackPrompt = 'AIO smoke RPC fallback ' + name;
                                                (await fill(fallbackPrompt)).click();
                                                await waitFor(() => rpcPrompts.has(fallbackPrompt) && panel.textContent.includes('AIO smoke reply: ' + fallbackPrompt),
                                                    'Hiding the terminal did not return the composer to ' + name + ' RPC', 120);
                                                if (rpcPrompts.has(keyboardPrompt) || rpcPrompts.has(clickPrompt)) {
                                                    throw new Error('Terminal delivery also used the ' + name + ' RPC');
                                                }
                                                toggle.click();
                                                await waitFor(() => !drawer.hidden && tab.classList.contains('is-active'), 'Could not reopen the ' + name + ' terminal');
                                            } finally { stopRpcProbe(); }
                                        }
                                        tab.querySelector('.terminal-tab__close').click();
                                        await waitFor(() => !tab.isConnected, 'Could not close the agent terminal: ' + name);
                                        agentTerminalOutputs.delete(terminalId);
                                    };
                                    if (!liveProvider) await verifyAgentTerminal('OMP', 'OMP');
                                    const sidebarPanel = document.querySelector('.auto-hide-panel--sidebar');
                                    if (sidebarPanel && !sidebarPanel.hasAttribute('data-collapsed')) {
                                        sidebarPanel.querySelector('button:has(.lucide-panel-left-close)')?.click();
                                    }
                                    await waitFor(() => !sidebarPanel || getComputedStyle(sidebarPanel).visibility === 'hidden', 'Sidebar did not finish hiding');
                                    const originalPane = document.querySelector('.conversation-pane').getBoundingClientRect();
                                    if (!liveProvider && expectedFolder) {
                                        const toggle = document.querySelector('button[aria-label^="Toggle terminal"],button[aria-label^="\u5207\u6362\u7ec8\u7aef"]');
                                        if (!toggle || !hitTest(toggle)) throw new Error('Terminal button is unavailable');
                                        const workspace = projects.find((project) => project.name === expectedFolder);
                                        if (!workspace) throw new Error('Terminal test workspace was not registered');
                                        const terminalOutputs = new Map();
                                        const exitedTerminals = new Set();
                                        const stopData = window.prime.terminal.onData(({ terminalId: id, data }) => {
                                            terminalOutputs.set(id, (terminalOutputs.get(id) ?? '') + data);
                                        });
                                        const stopExit = window.prime.terminal.onExit(({ terminalId: id }) => {
                                            exitedTerminals.add(id);
                                        });
                                        const terminalSurface = '.terminal-drawer:not([hidden]) .terminal-surface:not([hidden])';
                                        const runTerminalCommand = (command) => {
                                            const input = document.querySelector(terminalSurface + ' .xterm-helper-textarea');
                                            if (!input) throw new Error('Terminal input is missing');
                                            input.focus();
                                            const clipboardData = new DataTransfer();
                                            clipboardData.setData('text/plain', command);
                                            input.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
                                            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
                                        };
                                        try {
                                            toggle.click();
                                            await waitFor(() => document.querySelector('.terminal-drawer .terminal-live-dot.is-connected'),
                                                'Terminal did not connect', 120);
                                            const firstId = await waitFor(() => [...terminalOutputs].find(([, output]) => output.includes(expectedFolder + '>'))?.[0],
                                                'Terminal did not open in the project folder', 120);
                                            const drawer = document.querySelector('.terminal-drawer');
                                            terminalOutputs.set(firstId, '');
                                            runTerminalCommand('cd\nset AIO_SMOKE_VALUE=WORKBENCH\necho AIO-%AIO_SMOKE_VALUE%-PTY');
                                            await waitFor(() => terminalOutputs.get(firstId).includes('AIO-WORKBENCH-PTY'), 'Terminal command did not produce output', 120);
                                            const directoryOutput = terminalOutputs.get(firstId).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\r\n]/g, '');
                                            if (!directoryOutput.toLowerCase().includes(workspace.primaryFolder.toLowerCase())) {
                                                throw new Error('The shell working directory differs from the active workspace');
                                            }
                                            const firstSurface = document.querySelector(terminalSurface);
                                            drawer.querySelector('.terminal-tabs > .icon-button').click();
                                            const secondId = await waitFor(() => [...terminalOutputs].find(([id, output]) => id !== firstId && output.includes(expectedFolder + '>'))?.[0],
                                                'Second terminal did not connect', 120);
                                            runTerminalCommand('set AIO_SMOKE_VALUE=SECOND\necho AIO-%AIO_SMOKE_VALUE%-PTY');
                                            await waitFor(() => terminalOutputs.get(secondId)?.includes('AIO-SECOND-PTY'), 'Second terminal did not produce output', 120);
                                            const secondSurface = document.querySelector(terminalSurface);
                                            const tabs = [...drawer.querySelectorAll('[role="tab"]')];
                                            const botSelector = () => document.querySelector('[data-testid="bot-selector"]');
                                            const selectBot = (value) => {
                                                const select = botSelector();
                                                select.value = value;
                                                select.dispatchEvent(new Event('change', { bubbles: true }));
                                            };
                                            if (botSelector()?.value !== 'none' || Array.from(botSelector().options, o => o.value).join(',') !== 'none,omp,claude,codex') {
                                                throw new Error('Missing Bot choices or unexpected default');
                                            }
                                            selectBot('claude');
                                            const botId = await waitFor(() => [...terminalOutputs].find(([, output]) => output.includes('AIO-TERMINAL-CLAUDE'))?.[0],
                                                'Claude Bot did not start', 120);
                                            await waitFor(() => [...drawer.querySelectorAll('[role="tab"]')].some(tab => tab.textContent.includes('_Bot')), 'Missing Bot tab label');
                                            tabs[1].click();
                                            const botInput = document.querySelector('.composer textarea, .coding-cli-composer textarea');
                                            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(botInput, 'echo AIO-%OS%-BOT');
                                            botInput.dispatchEvent(new Event('input', { bubbles: true }));
                                            await waitFor(() => !botInput.closest('form, .composer, .coding-cli-composer')?.querySelector('.send-button')?.disabled, 'Bot composer is disabled');
                                            botInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
                                            await waitFor(() => terminalOutputs.get(botId)?.includes('AIO-Windows_NT-BOT'), 'Bot missed composer input while another tab was selected', 120);
                                            if (terminalOutputs.get(secondId)?.includes('AIO-Windows_NT-BOT')) throw new Error('Composer also submitted to the selected shell');
                                            selectBot('none');
                                            await waitFor(() => exitedTerminals.has(botId) && drawer.querySelectorAll('[role="tab"]').length === 2, 'Disabling the Bot did not release its terminal', 120);
                                            agentTerminalOutputs.delete(botId);
                                            tabs[1].click();
                                            toggle.click();
                                            await waitFor(() => drawer.isConnected && drawer.hidden, 'Terminal toggle unmounted the drawer instead of hiding it');
                                            toggle.click();
                                            await waitFor(() => secondSurface && document.querySelector(terminalSurface) === secondSurface, 'Reopening replaced the active terminal surface');
                                            const hide = drawer.querySelector('.terminal-actions button[aria-label="Hide terminal panel"], .terminal-actions button[aria-label="\u9690\u85cf\u7ec8\u7aef\u9762\u677f"]');
                                            hide.click();
                                            await waitFor(() => drawer.isConnected && drawer.hidden, 'The panel close button did not hide the drawer');
                                            toggle.click();
                                            await waitFor(() => !drawer.hidden && tabs[1]?.getAttribute('aria-selected') === 'true', 'The second tab was not preserved');
                                            runTerminalCommand('echo AIO-%AIO_SMOKE_VALUE%-RESUMED');
                                            await waitFor(() => terminalOutputs.get(secondId)?.includes('AIO-SECOND-RESUMED'), 'The second shell did not retain its state');
                                            tabs[0].click();
                                            await waitFor(() => firstSurface && document.querySelector(terminalSurface) === firstSurface, 'The first terminal surface was replaced');
                                            runTerminalCommand('echo AIO-%AIO_SMOKE_VALUE%-RESUMED');
                                            await waitFor(() => terminalOutputs.get(firstId)?.includes('AIO-WORKBENCH-RESUMED'), 'The first shell did not retain its state');
                                            if (drawer.querySelectorAll('[role="tab"]').length !== 2 || exitedTerminals.has(firstId) || exitedTerminals.has(secondId)) {
                                                throw new Error('Hiding the drawer changed its running terminals');
                                            }
                                            document.querySelector('[data-testid="coding-runtime-select"] button').click();
                                            const omp = await waitFor(() => [...document.querySelectorAll('[data-testid="coding-runtime-select"] [role="menuitemradio"]')]
                                                .find((item) => item.textContent.trim() === 'OMP'), 'Could not reselect OMP');
                                            omp.click();
                                            await verifyAgentTerminal('OMP', 'OMP');
                                            if (drawer.querySelectorAll('[role="tab"]').length !== 2 || exitedTerminals.has(firstId) || exitedTerminals.has(secondId)) {
                                                throw new Error('Launching an agent affected other terminal tabs');
                                            }
                                            tabs[0].nextElementSibling.click();
                                            await waitFor(() => exitedTerminals.has(firstId) && drawer.querySelectorAll('[role="tab"]').length === 1,
                                                'Closing the first tab did not stop only its shell', 120);
                                            if (exitedTerminals.has(secondId)) throw new Error('Closing the first tab also stopped the second shell');
                                            drawer.querySelector('.terminal-actions button[aria-label="Close terminal"], .terminal-actions button[aria-label="\u5173\u95ed\u7ec8\u7aef"]').click();
                                            await waitFor(() => exitedTerminals.has(secondId) && !drawer.isConnected, 'Closing the last tab did not stop its shell', 120);
                                        } finally {
                                            stopData();
                                            stopExit();
                                        }
                                    }
                                    const selectRuntime = async (name) => {
                                        document.querySelector('[data-testid="coding-runtime-select"] button').click();
                                        const option = await waitFor(() => [...document.querySelectorAll('[data-testid="coding-runtime-select"] [role="menuitemradio"]')]
                                            .find((item) => item.textContent.trim() === name && !item.disabled), 'Runtime unavailable: ' + name);
                                        if (!hitTest(option)) throw new Error('Runtime option covered: ' + name);
                                        option.click();
                                        await verifyAgentTerminal(name, liveProvider ? null : name === 'Claude Code' ? 'CLAUDE' : 'CODEX');
                                        return waitFor(() => {
                                            const panel = document.querySelector('.coding-cli-panel');
                                            return panel?.getAttribute('aria-label') === name ? panel : null;
                                        }, 'Missing runtime panel: ' + name);
                                    };
                                    const assertLayout = (panel) => {
                                        const pane = document.querySelector('.conversation-pane').getBoundingClientRect();
                                        const bounds = panel.getBoundingClientRect();
                                        const composer = panel.querySelector('.coding-cli-composer').getBoundingClientRect();
                                        if (Math.abs(pane.width - originalPane.width) > 1 || Math.abs(pane.height - originalPane.height) > 1
                                            || Math.abs(bounds.top - pane.top) > 1 || Math.abs(bounds.bottom - pane.bottom) > 1
                                            || composer.bottom > pane.bottom || pane.bottom - composer.bottom > 32) {
                                            throw new Error('Switching coding runtimes changed the workspace geometry: ' + JSON.stringify({ originalPane, pane, bounds, composer }));
                                        }
                                    };
                                    const clickSend = async (panel, prompt, expected, real = false) => {
                                        const textarea = panel.querySelector('textarea');
                                        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(textarea, prompt);
                                        textarea.dispatchEvent(new Event('input', { bubbles: true }));
                                        const send = await waitFor(() => panel.querySelector('button[type="submit"]:not(:disabled)'), 'Send button is disabled');
                                        if (!hitTest(send)) throw new Error('Send button is covered');
                                        const samples = new Set();
                                        const start = performance.now();
                                        let firstTextMs;
                                        const priorMessages = panel.querySelectorAll('.coding-cli-message.is-assistant').length;
                                        const observer = new MutationObserver(() => {
                                            const blocks = panel.querySelectorAll('.coding-cli-message.is-assistant p');
                                            const latest = blocks[blocks.length - 1]?.textContent;
                                            if (blocks.length > priorMessages && latest && panel.querySelector('.coding-cli-panel__status.is-running')) {
                                                samples.add(latest);
                                                firstTextMs ??= Math.round(performance.now() - start);
                                            }
                                        });
                                        if (real) observer.observe(panel, { subtree: true, characterData: true, childList: true });
                                        try {
                                        send.click();
                                        await waitFor(() => {
                                            if (!real) return panel.textContent.includes(expected);
                                            const alert = panel.querySelector('[role="alert"]');
                                            if (alert) throw new Error(alert.textContent.slice(0, 350));
                                            const responses = panel.querySelectorAll('.coding-cli-message.is-assistant p');
                                            return responses[responses.length - 1]?.textContent.trim() === expected
                                                && panel.querySelector('.coding-cli-panel__status.is-idle');
                                        }, 'Send did not display: ' + expected, real ? 3600 : 50);
                                        if (real && ![...samples].some(text => expected.startsWith(text) && text.length < expected.length)) {
                                            throw new Error('Final reply arrived but no visible partial reply was observed');
                                        }
                                        if (real) timings.push(firstTextMs);
                                        } finally { observer.disconnect(); }
                                        assertLayout(panel);
                                    };
                                    if (liveProvider) {
                                        const panel = await selectRuntime(liveProvider);
                                        const nonce = crypto.randomUUID();
                                        const expected = Array.from({ length: 8 }, (_, n) => 'AIO-' + (n + 1) + '-' + nonce).join('\n');
                                        await clickSend(panel, 'Output exactly the following eight lines as plain text, without tools or code fences:\n' + expected, expected, true);
                                        await clickSend(panel, 'Repeat the same eight lines from your last reply, replacing only AIO with WARM. No tools or code fences.', expected.replaceAll('AIO-', 'WARM-'), true);
                                        break;
                                    }
                                    const claudePanel = await selectRuntime('Claude Code');
                                    assertLayout(claudePanel);
                                    await clickSend(claudePanel, 'AIO smoke Claude', 'AIO smoke reply: AIO smoke Claude');
                                    await clickSend(claudePanel, 'AIO smoke login error', 'Claude Code: Not logged in');
                                    const codexPanel = await selectRuntime('Codex');
                                    assertLayout(codexPanel);
                                    await clickSend(codexPanel, 'AIO smoke Codex', 'AIO smoke reply: AIO smoke Codex');
                                    stopAgentTerminalData?.();
                                    const changed = await window.prime.settings.update({ locale: 'zh-CN' });
                                    const confirmed = await window.prime.settings.get();
                                    const failures = await Promise.allSettled([
                                        window.prime.settings.update({ locale: 'invalid-locale' }),
                                        window.__TAURI__.core.invoke('desktop_request', {
                                            channel: 'projects:add-selected', args: [meta.homeDir],
                                        }),
                                    ]);
                                    passed = passed && changed.locale === 'zh-CN' && confirmed.locale === 'zh-CN'
                                        && failures.every((result) => result.status === 'rejected');
                                    if (!passed) throw new Error('Settings validation smoke mismatch');
                                    break;
                                }
                                await new Promise((resolve) => setTimeout(resolve, 100));
                            }
                        } catch (error) {
                            passed = false;
                            detail = String(error);
                        }
                        if (!passed && !detail) detail = 'Workbench did not become ready for ' + expectedFolder;
                        await window.__TAURI__.core.invoke('desktop_ui_ready', { passed, detail, timings });
                    })().catch((error) => window.__TAURI__.core.invoke('desktop_ui_ready', {
                        passed: false, detail: 'UI probe failed: ' + String(error), timings: null,
                    }))
                "#.replace("LIVE_PROVIDER_NAME", &serde_json::json!(live_provider).to_string())
                  .replace("WORKFLOW_PROBE", if workflow_probe { "true" } else { "false" })
                  .replace("SMOKE_FOLDER_NAME", &serde_json::json!(smoke_folder_name).to_string())
                  .replace("VERIFY_DROP", if verify_drop { "true" } else { "false" });
                let _ = webview.eval(&script);
            }
        })
        .setup(move |app| {
            if desktop {
                let profile = match ui_profile {
                    Some(path) => path,
                    None => app.path().app_data_dir()?,
                };
                if live_provider.is_some() {
                    app.get_webview_window("main").ok_or("Main window unavailable")?.set_enabled(false)?;
                }
                let probe = if live_provider.is_some() { Some("--live-cli-ui") } else if verify_ui { Some("--smoke") } else { None };
                app.state::<DesktopService>().start(app.handle(), profile, probe)?;
                if verify_ui {
                    let app = app.handle().clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_secs(if live_provider.is_some() { 390 } else { 50 }));
                        eprintln!("AIO UI verification timed out");
                        app.exit(1);
                    });
                }
            }
            if smoke || omp_probe.is_some() {
                let app = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let result = if let Some(probe) = omp_probe {
                        run_sidecar(app.clone(), "./probe.cjs", Some(probe))
                            .await
                            .map(|result| println!("{result}"))
                    } else {
                        run_smoke(&app).await
                    };
                    let exit_code = match result {
                        Ok(()) => 0,
                        Err(error) => {
                            eprintln!("{error}");
                            1
                        }
                    };
                    app.exit(exit_code);
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            check_sidecar,
            set_preview,
            check_pty,
            workbench::desktop_request,
            desktop_paste_text,
            set_title_bar_theme,
            desktop_ui_ready,
            desktop_ui_drop
        ])
        .build(tauri::generate_context!())
        .expect("build AIO Tauri preview")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) { app.state::<DesktopService>().stop(); }
        });
}

async fn run_smoke(app: &tauri::AppHandle) -> Result<(), String> {
    println!("Bundled sidecar: {}", check_sidecar(app.clone()).await?);
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    open_preview(
        app,
        WebviewUrl::App("preview-fixture.html".into()),
        Some(sender),
    )?;
    tauri::async_runtime::spawn_blocking(move || receiver.recv_timeout(Duration::from_secs(10)))
        .await
        .map_err(|err| err.to_string())?
        .map_err(|err| format!("Preview fixture load failed: {err}"))?;
    set_preview(app.clone(), false).await?;
    set_preview(app.clone(), true).await?;
    println!("Child WebView loaded the fixture and survived hide/show");
    println!("{}", check_pty(app.clone()).await?);
    Ok(())
}
