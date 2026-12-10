use std::env;
use std::ffi::OsStr;
use std::io;
use std::mem::{size_of, zeroed};
use std::os::windows::process::CommandExt;
use std::process::{Command, ExitCode};
use std::ptr::null_mut;
use windows_sys::Win32::System::JobObjects::{
    IsProcessInJob, JobObjectBasicLimitInformation, QueryInformationJobObject,
    JOBOBJECT_BASIC_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
    JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, CREATE_BREAKAWAY_FROM_JOB};

// The workflow skips the acceptance test only on this exit code.
const SKIP: u8 = 77;

fn main() -> io::Result<ExitCode> {
    let mut in_job = 0;
    if unsafe { IsProcessInJob(GetCurrentProcess(), null_mut(), &mut in_job) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if in_job == 0 {
        return Ok(ExitCode::SUCCESS);
    }
    if env::args_os().nth(1).as_deref() == Some(OsStr::new("--check-child")) {
        println!("::warning::Skipping standalone allow_breakaway_survives_job_close: an enclosing Windows job retained the probe child.");
        return Ok(ExitCode::from(SKIP));
    }

    let mut limits: JOBOBJECT_BASIC_LIMIT_INFORMATION = unsafe { zeroed() };
    if unsafe {
        QueryInformationJobObject(
            null_mut(),
            JobObjectBasicLimitInformation,
            (&mut limits as *mut JOBOBJECT_BASIC_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_BASIC_LIMIT_INFORMATION>() as u32,
            null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    if limits.LimitFlags & (JOB_OBJECT_LIMIT_BREAKAWAY_OK | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK)
        == 0
    {
        println!("::warning::Skipping standalone allow_breakaway_survives_job_close: the runner's Windows job does not allow breakaway.");
        return Ok(ExitCode::from(SKIP));
    }

    // The query describes only the immediate job. Check that a child can leave its ancestors too.
    let status = Command::new(env::current_exe()?)
        .arg("--check-child")
        .creation_flags(CREATE_BREAKAWAY_FROM_JOB)
        .status()?;
    match status.code() {
        Some(0) => Ok(ExitCode::SUCCESS),
        Some(code) if code == i32::from(SKIP) => Ok(ExitCode::from(SKIP)),
        _ => Err(io::Error::other(format!(
            "breakaway probe child failed: {status}"
        ))),
    }
}
