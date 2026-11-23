#![cfg_attr(windows, windows_subsystem = "windows")]

mod workbench;
use std::{
    io::{Read, Write},
    path::PathBuf,
    process::{Command, Stdio},
    sync::mpsc::SyncSender,
    time::{Duration, Instant},
};
use tauri::{
    path::BaseDirectory,
    webview::{PageLoadEvent, WebviewBuilder},
    LogicalPosition, LogicalSize, Manager, WebviewUrl,
};
use workbench::DesktopService;

struct UiSmoke(bool);

#[tauri::command]
fn desktop_ui_ready(
    app: tauri::AppHandle,
    passed: bool,
    detail: Option<String>,
) -> Result<(), String> {
    if !app.state::<UiSmoke>().0 {
        return Err("UI verification is not enabled".into());
    }
    if passed {
        println!("AIO React workbench and desktop bridge verified");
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
    let ui_profile = if cfg!(debug_assertions) && flag == Some("--smoke-ui") {
        let Some(path) = args
            .next()
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
        else {
            eprintln!("Usage: --smoke-ui <absolute test profile directory>");
            std::process::exit(2);
        };
        Some(path)
    } else {
        None
    };
    let verify_ui = ui_profile.is_some();
    let desktop = !smoke && omp_probe.is_none();
    tauri::Builder::default()
        .manage(DesktopService::default())
        .manage(UiSmoke(verify_ui))
        .on_page_load(move |webview, payload| {
            if verify_ui && webview.label() == "main" && matches!(payload.event(), PageLoadEvent::Finished) {
                let _ = webview.eval(r#"
                    (async () => {
                        let passed = false;
                        let detail;
                        try {
                            for (let count = 0; count < 120; count += 1) {
                                if (document.title === 'AIO'
                                    && document.querySelector('#root .app-shell[data-ready="true"] .workbench__content')
                                    && !document.querySelector('#sidecar, #pty, #show, #hide')) {
                                    const [meta, settings, projects, sessions, runtimes] = await Promise.all([
                                        window.prime.app.getMeta(), window.prime.settings.get(),
                                        window.prime.projects.list('omp'),
                                        window.prime.sessions.list(undefined, true, 'omp'),
                                        window.prime.agent.list(),
                                    ]);
                                    passed = meta.platform === 'win32' && settings.activeHarness === 'omp'
                                        && [projects, sessions, runtimes].every(Array.isArray);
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
                                    break;
                                }
                                await new Promise((resolve) => setTimeout(resolve, 100));
                            }
                        } catch (error) {
                            passed = false;
                            detail = String(error);
                        }
                        await window.__TAURI__.core.invoke('desktop_ui_ready', { passed, detail });
                    })()
                "#);
            }
        })
        .setup(move |app| {
            if desktop {
                let profile = match ui_profile {
                    Some(path) => path,
                    None => app.path().app_data_dir()?,
                };
                app.state::<DesktopService>().start(app.handle(), profile, verify_ui)?;
                if verify_ui {
                    let app = app.handle().clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_secs(35));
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
            desktop_ui_ready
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
