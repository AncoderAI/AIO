use std::{env, process};

#[cfg(windows)]
use std::{io, mem::size_of, ptr};

#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::HANDLE,
    System::{
        Console::{SetConsoleCtrlHandler, CTRL_BREAK_EVENT, CTRL_C_EVENT},
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
        Threading::GetCurrentProcess,
    },
};

#[cfg(windows)]
mod plugin_probe;
#[cfg(windows)]
mod plugin_review;
#[cfg(windows)]
mod plugin_run;

fn usage() -> ! {
    eprintln!("Usage: aio-terminal-host.exe <program> [args...]");
    process::exit(2)
}

#[cfg(windows)]
unsafe extern "system" fn console_control(control: u32) -> i32 {
    // Every process attached to the console receives Ctrl+C independently. Let
    // the CLI handle it, while keeping this owner alive until that CLI exits.
    i32::from(control == CTRL_C_EVENT || control == CTRL_BREAK_EVENT)
}

#[cfg(windows)]
fn create_kill_on_close_job() -> io::Result<HANDLE> {
    let job = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
    if job.is_null() {
        return Err(io::Error::last_os_error());
    }

    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let configured = unsafe {
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if configured == 0 {
        let error = io::Error::last_os_error();
        unsafe { windows_sys::Win32::Foundation::CloseHandle(job) };
        return Err(error);
    }
    Ok(job)
}

#[cfg(windows)]
fn run() -> Result<i32, String> {
    let mut args = env::args_os().skip(1);
    let program = args.next().unwrap_or_else(|| usage());

    if program == plugin_review::MODE || program == plugin_review::CHILD {
        if args.next().is_some() {
            usage();
        }
        return plugin_review::run(program == plugin_review::CHILD)
            .map(|()| 0)
            .map_err(|error| format!("Plugin review failed: {error}"));
    }

    if program == plugin_probe::MODE || program == plugin_probe::CHILD {
        if args.next().is_some() {
            usage();
        }
        return plugin_probe::run(program == plugin_probe::CHILD)
            .map(|()| 0)
            .map_err(|error| format!("Plugin probe failed: {error}"));
    }

    if program == plugin_run::MODE {
        if args.next().is_some() {
            usage();
        }
        return plugin_run::run()
            .map(|()| 0)
            .map_err(|error| format!("Plugin execution failed: {error}"));
    }
    if program.to_string_lossy().starts_with("--aio-plugin-") {
        usage();
    }

    let job = create_kill_on_close_job()
        .map_err(|error| format!("Could not create terminal process group: {error}"))?;
    if unsafe { SetConsoleCtrlHandler(Some(console_control), 1) } == 0 {
        return Err(format!(
            "Could not install terminal control handler: {}",
            io::Error::last_os_error()
        ));
    }
    if unsafe { AssignProcessToJobObject(job, GetCurrentProcess()) } == 0 {
        return Err(format!(
            "Could not isolate terminal process group: {}",
            io::Error::last_os_error()
        ));
    }

    // The child inherits this process's console, standard handles, environment,
    // working directory, and job membership. The job handle itself uses the
    // default non-inheritable security attributes and stays owned by this host.
    let status = match process::Command::new(program).args(args).status() {
        Ok(status) => status,
        Err(error) => {
            eprintln!("Could not launch terminal program: {error}");
            process::exit(1)
        }
    };

    // process::exit skips Rust destructors. Keeping `job` live through this call
    // makes Windows close the final handle during process teardown, atomically
    // terminating every process still in this terminal's private job.
    let _keep_job_open = job;
    process::exit(status.code().unwrap_or(1))
}

#[cfg(not(windows))]
fn run() -> Result<i32, String> {
    let _ = env::args_os();
    Err("aio-terminal-host is only available on Windows".into())
}

fn main() {
    match run() {
        Ok(code) => process::exit(code),
        Err(error) => {
            eprintln!("{error}");
            process::exit(1);
        }
    }
}
