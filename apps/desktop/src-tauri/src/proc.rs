//! Zero-popup silent subprocess manager (`CREATE_NO_WINDOW` and JobObject cleanup).
//!
//! Safety properties:
//! - Windows child processes are created with `CREATE_NO_WINDOW` and no
//!   inherited standard input; stdout/stderr are captured in bounded memory.
//! - A caller may opt into a bounded stdin payload ([`ProcessSpec::stdin_bytes`]).
//!   Without one the child still receives `Stdio::null()`, so existing callers
//!   keep their exact previous behaviour. The payload is written once, the pipe
//!   is always closed, and its bytes never reach `Debug`, errors, or logs.
//! - Each child is assigned to a dedicated Job Object with
//!   `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, so timeout, cancellation, normal exit,
//!   or a dropped manager tears down the complete process tree.
//! - The caller's environment is never inherited wholesale: only the normalized
//!   pairs in [`ProcessSpec`] are passed to the child.
//! - Errors and `Debug` output never include raw endpoints, environment values,
//!   captured output, or filesystem paths.

use crate::env::normalize_env_vars;
use crate::logging::redact_sensitive;
use std::ffi::OsString;
use std::fmt;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::watch;

/// Windows `CREATE_NO_WINDOW` process creation flag.
pub const WINDOWS_CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// Default maximum captured bytes for each of stdout and stderr.
pub const DEFAULT_MAX_OUTPUT_BYTES: usize = 1024 * 1024;
/// Maximum total bytes accepted by [`ProcessSpec::max_output_bytes`].
const HARD_MAX_OUTPUT_BYTES: usize = 16 * 1024 * 1024;
/// Maximum bytes accepted by [`ProcessSpec::stdin_bytes`].
const HARD_MAX_STDIN_BYTES: usize = 16 * 1024 * 1024;

/// Returns the creation flags applied to Windows child processes.
pub fn windows_creation_flags() -> u32 {
    WINDOWS_CREATE_NO_WINDOW
}

/// Creation flags used for the initial suspended spawn before the process is
/// attached to the Job Object.
#[cfg(windows)]
pub(crate) fn windows_spawn_creation_flags() -> u32 {
    windows_creation_flags() | windows_sys::Win32::System::Threading::CREATE_SUSPENDED
}

/// Sanitized process manager errors. No raw OS message or input is retained.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcError {
    EmptyProgram,
    SpawnFailed,
    JobSetupFailed,
    OutputReadFailed,
    WaitFailed,
    Cancelled,
    InvalidTimeout,
}

impl fmt::Display for ProcError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let code = match self {
            Self::EmptyProgram => "empty program",
            Self::SpawnFailed => "spawn failed",
            Self::JobSetupFailed => "job setup failed",
            Self::OutputReadFailed => "output read failed",
            Self::WaitFailed => "wait failed",
            Self::Cancelled => "cancelled",
            Self::InvalidTimeout => "invalid timeout",
        };
        formatter.write_str(code)
    }
}

impl std::error::Error for ProcError {}

/// Why the root process ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Termination {
    Exited,
    TimedOut,
    Cancelled,
}

/// Cooperative cancellation token shared by process callers and manager.
#[derive(Debug, Clone)]
pub struct CancellationToken {
    sender: watch::Sender<bool>,
}

impl CancellationToken {
    pub fn new() -> Self {
        let (sender, _) = watch::channel(false);
        Self { sender }
    }

    /// Request cancellation. Idempotent and safe to call from any thread.
    pub fn cancel(&self) {
        self.sender.send_replace(true);
    }

    pub fn is_cancelled(&self) -> bool {
        *self.sender.borrow()
    }

    pub fn subscribe(&self) -> watch::Receiver<bool> {
        self.sender.subscribe()
    }
}

impl Default for CancellationToken {
    fn default() -> Self {
        Self::new()
    }
}

/// Fully specified child process request.
///
/// `Debug` intentionally omits all strings because arguments and environment
/// values routinely carry tokens or local paths.
pub struct ProcessSpec {
    program: PathBuf,
    args: Vec<OsString>,
    cwd: Option<PathBuf>,
    env: Vec<(String, String)>,
    timeout: Option<Duration>,
    max_output_bytes: usize,
    stdin: Option<Vec<u8>>,
}

impl fmt::Debug for ProcessSpec {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ProcessSpec")
            .field("program", &"<redacted>")
            .field("arg_count", &self.args.len())
            .field("cwd_configured", &self.cwd.is_some())
            .field("env_count", &self.env.len())
            .field("timeout", &self.timeout)
            .field("max_output_bytes", &self.max_output_bytes)
            .field("stdin_configured", &self.stdin.is_some())
            .field("stdin_bytes", &self.stdin.as_ref().map_or(0, Vec::len))
            .finish()
    }
}

impl ProcessSpec {
    pub fn new(program: impl Into<PathBuf>) -> Self {
        Self {
            program: program.into(),
            args: Vec::new(),
            cwd: None,
            env: Vec::new(),
            timeout: None,
            max_output_bytes: DEFAULT_MAX_OUTPUT_BYTES,
            stdin: None,
        }
    }

    /// Supply a bounded stdin payload for the child.
    ///
    /// The payload is written once and the pipe is closed afterwards. Payloads
    /// larger than the hard limit are rejected by [`run_process`] before any
    /// process is spawned, and the bytes are never rendered by `Debug`.
    pub fn stdin_bytes(mut self, payload: impl Into<Vec<u8>>) -> Self {
        self.stdin = Some(payload.into());
        self
    }

    pub fn arg(mut self, argument: impl Into<OsString>) -> Self {
        self.args.push(argument.into());
        self
    }

    pub fn args<I, S>(mut self, arguments: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<OsString>,
    {
        self.args.extend(arguments.into_iter().map(Into::into));
        self
    }

    pub fn current_dir(mut self, directory: impl Into<PathBuf>) -> Self {
        self.cwd = Some(directory.into());
        self
    }

    pub fn env(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.push((key.into(), value.into()));
        self
    }

    pub fn envs<I, K, V>(mut self, variables: I) -> Self
    where
        I: IntoIterator<Item = (K, V)>,
        K: Into<String>,
        V: Into<String>,
    {
        self.env.extend(
            variables
                .into_iter()
                .map(|(key, value)| (key.into(), value.into())),
        );
        self
    }

    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = Some(timeout);
        self
    }

    pub fn max_output_bytes(mut self, limit: usize) -> Self {
        self.max_output_bytes = limit;
        self
    }

    pub fn program(&self) -> &std::path::Path {
        &self.program
    }

    pub fn configured_timeout(&self) -> Option<Duration> {
        self.timeout
    }

    pub fn output_limit(&self) -> usize {
        self.max_output_bytes
    }

    /// Configured stdin payload length, or `None` when the child gets no input.
    pub fn stdin_len(&self) -> Option<usize> {
        self.stdin.as_ref().map(Vec::len)
    }
}

/// Result of a completed child process execution.
///
/// Output bytes are retained for the calling adapter to parse, but this manual
/// `Debug` implementation never emits them.
pub struct ProcessOutcome {
    pub termination: Termination,
    pub exit_code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
    pub duration: Duration,
    pub tree_cleaned: bool,
}

impl fmt::Debug for ProcessOutcome {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ProcessOutcome")
            .field("termination", &self.termination)
            .field("exit_code", &self.exit_code)
            .field("stdout_bytes", &self.stdout.len())
            .field("stderr_bytes", &self.stderr.len())
            .field("stdout_truncated", &self.stdout_truncated)
            .field("stderr_truncated", &self.stderr_truncated)
            .field("duration", &self.duration)
            .field("tree_cleaned", &self.tree_cleaned)
            .finish()
    }
}

/// Stateless manager for silently launched, tree-cleaned child processes.
#[derive(Debug, Default, Clone, Copy)]
pub struct SilentProcessManager;

impl SilentProcessManager {
    pub fn new() -> Self {
        Self
    }

    /// Run one process to completion, timeout, or cancellation.
    pub async fn run(
        &self,
        spec: ProcessSpec,
        cancellation: Option<&CancellationToken>,
    ) -> Result<ProcessOutcome, ProcError> {
        run_process(spec, cancellation).await
    }
}

/// Convenience function for running one process without instantiating a manager.
pub async fn run_process(
    mut spec: ProcessSpec,
    cancellation: Option<&CancellationToken>,
) -> Result<ProcessOutcome, ProcError> {
    if spec.program.as_os_str().is_empty() {
        return Err(ProcError::EmptyProgram);
    }
    if spec.timeout.is_some_and(|timeout| timeout.is_zero()) {
        return Err(ProcError::InvalidTimeout);
    }
    if spec.max_output_bytes > HARD_MAX_OUTPUT_BYTES {
        return Err(ProcError::OutputReadFailed);
    }
    if spec
        .stdin
        .as_ref()
        .is_some_and(|payload| payload.len() > HARD_MAX_STDIN_BYTES)
    {
        return Err(ProcError::OutputReadFailed);
    }

    if cancellation.is_some_and(CancellationToken::is_cancelled) {
        return Err(ProcError::Cancelled);
    }

    let started = Instant::now();
    let normalized_env = normalize_env_vars(&spec.env, cfg!(windows));
    #[cfg(windows)]
    let mut job_tree = WindowsJobTree::create()?;

    let mut command = Command::new(&spec.program);
    command
        .args(&spec.args)
        .env_clear()
        .envs(
            normalized_env
                .iter()
                .map(|(key, value)| (key.as_str(), value.as_str())),
        )
        .stdin(if spec.stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(directory) = &spec.cwd {
        command.current_dir(directory);
    }
    #[cfg(windows)]
    {
        command.creation_flags(windows_spawn_creation_flags());
    }

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(_) => return Err(ProcError::SpawnFailed),
    };
    #[cfg(windows)]
    {
        // The job already exists and the root is still suspended, so no
        // descendant can be created outside the job before it is assigned.
        if let Err(error) = job_tree.assign_process(&child) {
            let _ = job_tree.terminate();
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            let _ = job_tree.cleanup();
            return Err(error);
        }
        if let Err(error) = WindowsJobTree::resume_main_thread(&child) {
            let _ = job_tree.terminate();
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            let _ = job_tree.cleanup();
            return Err(error);
        }
    }
    #[cfg(windows)]
    let mut tree = job_tree;
    #[cfg(not(windows))]
    let mut tree = PortableTree::new();

    // The stdin payload is written by a detached task so a child that never
    // drains its pipe can never deadlock the wait below. The task owns the only
    // pipe handle, so dropping it closes the pipe after the payload is written;
    // every write error (early exit, full pipe, killed tree) is ignored because
    // the caller decides success from the exit code and captured output.
    if let Some(payload) = spec.stdin.take() {
        let mut stdin_pipe = child.stdin.take();
        tokio::spawn(async move {
            if let Some(pipe) = stdin_pipe.as_mut() {
                let _ = pipe.write_all(&payload).await;
                let _ = pipe.flush().await;
                let _ = pipe.shutdown().await;
            }
            drop(stdin_pipe);
        });
    }

    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();
    let output_limit = spec.max_output_bytes;
    let stdout_task = tokio::spawn(async move {
        let mut buffer = Vec::new();
        let mut truncated = false;
        if let Some(pipe) = stdout_pipe.as_mut() {
            let _ = read_bounded(pipe, output_limit, &mut buffer, &mut truncated).await;
        }
        (buffer, truncated)
    });
    let stderr_task = tokio::spawn(async move {
        let mut buffer = Vec::new();
        let mut truncated = false;
        if let Some(pipe) = stderr_pipe.as_mut() {
            let _ = read_bounded(pipe, output_limit, &mut buffer, &mut truncated).await;
        }
        (buffer, truncated)
    });

    let mut cancel_rx = cancellation.map(CancellationToken::subscribe);
    if let Some(receiver) = cancel_rx.as_ref() {
        if *receiver.borrow() {
            terminate_tree(&mut child, &mut tree);
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            return Ok(finish_outcome(
                Termination::Cancelled,
                None,
                &mut tree,
                stdout_task,
                stderr_task,
                started,
            )
            .await?);
        }
    }

    let selection = {
        let wait_future = child.wait();
        tokio::pin!(wait_future);
        match spec.timeout {
            Some(timeout) => {
                let sleep = tokio::time::sleep(timeout);
                tokio::pin!(sleep);
                if let Some(receiver) = cancel_rx.as_mut() {
                    tokio::select! {
                        result = &mut wait_future => (Termination::Exited, Some(result)),
                        _ = &mut sleep => (Termination::TimedOut, None),
                        _ = receiver.changed() => (Termination::Cancelled, None),
                    }
                } else {
                    tokio::select! {
                        result = &mut wait_future => (Termination::Exited, Some(result)),
                        _ = &mut sleep => (Termination::TimedOut, None),
                    }
                }
            }
            None => {
                if let Some(receiver) = cancel_rx.as_mut() {
                    tokio::select! {
                        result = &mut wait_future => (Termination::Exited, Some(result)),
                        _ = receiver.changed() => (Termination::Cancelled, None),
                    }
                } else {
                    let result = wait_future.await;
                    (Termination::Exited, Some(result))
                }
            }
        }
    };

    let (termination, exit_code) = match selection {
        (Termination::Exited, Some(Ok(status))) => (Termination::Exited, status.code()),
        (Termination::Exited, Some(Err(_))) => {
            terminate_tree(&mut child, &mut tree);
            let _ = tree.cleanup();
            return Err(ProcError::WaitFailed);
        }
        (Termination::Exited, None) => (Termination::Exited, None),
        (termination, _) => {
            // The wait future is no longer borrowing `child` here, so the Job
            // termination can run before we reap the root handle.
            terminate_tree(&mut child, &mut tree);
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            (termination, None)
        }
    };

    finish_outcome(
        termination,
        exit_code,
        &mut tree,
        stdout_task,
        stderr_task,
        started,
    )
    .await
}

async fn finish_outcome(
    termination: Termination,
    exit_code: Option<i32>,
    tree: &mut impl TreeCleanup,
    stdout_task: tokio::task::JoinHandle<(Vec<u8>, bool)>,
    stderr_task: tokio::task::JoinHandle<(Vec<u8>, bool)>,
    started: Instant,
) -> Result<ProcessOutcome, ProcError> {
    finish_outcome_with_reader_timeout(
        termination,
        exit_code,
        tree,
        stdout_task,
        stderr_task,
        started,
        Duration::from_secs(2),
    )
    .await
}

async fn finish_outcome_with_reader_timeout(
    termination: Termination,
    exit_code: Option<i32>,
    tree: &mut impl TreeCleanup,
    stdout_task: tokio::task::JoinHandle<(Vec<u8>, bool)>,
    stderr_task: tokio::task::JoinHandle<(Vec<u8>, bool)>,
    started: Instant,
    reader_timeout: Duration,
) -> Result<ProcessOutcome, ProcError> {
    // Closing the job or terminating it before joining the pipe readers ensures
    // descendants that inherited stdout/stderr handles cannot keep the readers
    // alive after the root exits. Any reader that still does not finish is
    // explicitly aborted and awaited so no detached task survives the call.
    let tree_cleaned = tree.cleanup();

    let (stdout_result, stderr_result) = tokio::join!(
        finish_reader(stdout_task, reader_timeout),
        finish_reader(stderr_task, reader_timeout),
    );
    let (stdout, stdout_truncated) = stdout_result;
    let (stderr, stderr_truncated) = stderr_result;

    Ok(ProcessOutcome {
        termination,
        exit_code,
        stdout,
        stderr,
        stdout_truncated,
        stderr_truncated,
        duration: started.elapsed(),
        tree_cleaned,
    })
}

async fn finish_reader(
    mut task: tokio::task::JoinHandle<(Vec<u8>, bool)>,
    timeout: Duration,
) -> (Vec<u8>, bool) {
    match tokio::time::timeout(timeout, &mut task).await {
        Ok(Ok((buffer, truncated))) => (buffer, truncated),
        Ok(Err(_)) => (Vec::new(), true),
        Err(_) => {
            task.abort();
            let _ = task.await;
            (Vec::new(), true)
        }
    }
}

async fn read_bounded<R>(
    reader: &mut R,
    limit: usize,
    buffer: &mut Vec<u8>,
    truncated: &mut bool,
) -> std::io::Result<()>
where
    R: AsyncRead + Unpin,
{
    let mut chunk = [0u8; 8192];
    loop {
        let read = reader.read(&mut chunk).await?;
        if read == 0 {
            break;
        }
        let remaining = limit.saturating_sub(buffer.len());
        let keep = remaining.min(read);
        buffer.extend_from_slice(&chunk[..keep]);
        if keep < read {
            *truncated = true;
        }
    }
    Ok(())
}

trait TreeCleanup {
    fn terminate(&mut self) -> Result<(), ()>;
    fn cleanup(&mut self) -> bool;
}

fn terminate_tree<C: TreeCleanup>(child: &mut tokio::process::Child, tree: &mut C) {
    if tree.terminate().is_err() {
        let _ = child.start_kill();
    }
}

#[cfg(not(windows))]
struct PortableTree;

#[cfg(not(windows))]
impl PortableTree {
    fn new() -> Self {
        Self
    }
}

#[cfg(not(windows))]
impl TreeCleanup for PortableTree {
    fn terminate(&mut self) -> Result<(), ()> {
        // Non-Windows has no Job Object here; signal the fallback in
        // `terminate_tree` so the root process is actually killed.
        Err(())
    }

    fn cleanup(&mut self) -> bool {
        true
    }
}

#[cfg(windows)]
struct WindowsJobTree {
    handle: windows_sys::Win32::Foundation::HANDLE,
    cleaned: bool,
}

#[cfg(windows)]
unsafe impl Send for WindowsJobTree {}

#[cfg(windows)]
impl WindowsJobTree {
    fn create() -> Result<Self, ProcError> {
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_BASIC_LIMIT_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        use windows_sys::Win32::System::Threading::IO_COUNTERS;

        let job = unsafe {
            CreateJobObjectW(
                std::ptr::null::<windows_sys::Win32::Security::SECURITY_ATTRIBUTES>(),
                std::ptr::null::<u16>(),
            )
        };
        if job.is_null() {
            return Err(ProcError::JobSetupFailed);
        }
        let tree = Self {
            handle: job,
            cleaned: false,
        };

        let limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
            BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION {
                PerProcessUserTimeLimit: 0,
                PerJobUserTimeLimit: 0,
                LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                MinimumWorkingSetSize: 0,
                MaximumWorkingSetSize: 0,
                ActiveProcessLimit: 0,
                Affinity: 0,
                PriorityClass: 0,
                SchedulingClass: 0,
            },
            IoInfo: IO_COUNTERS {
                ReadOperationCount: 0,
                WriteOperationCount: 0,
                OtherOperationCount: 0,
                ReadTransferCount: 0,
                WriteTransferCount: 0,
                OtherTransferCount: 0,
            },
            ProcessMemoryLimit: 0,
            JobMemoryLimit: 0,
            PeakProcessMemoryUsed: 0,
            PeakJobMemoryUsed: 0,
        };
        let set_ok = unsafe {
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if set_ok == 0 {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(job);
            }
            return Err(ProcError::JobSetupFailed);
        }
        Ok(tree)
    }

    /// Assign a newly spawned suspended process to the already configured Job.
    fn assign_process(&self, child: &tokio::process::Child) -> Result<(), ProcError> {
        use windows_sys::Win32::Foundation::HANDLE;
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;

        let Some(raw_handle) = child.raw_handle() else {
            return Err(ProcError::JobSetupFailed);
        };
        let process_handle: HANDLE = raw_handle as HANDLE;
        let assigned = unsafe { AssignProcessToJobObject(self.handle, process_handle) };
        if assigned == 0 {
            Err(ProcError::JobSetupFailed)
        } else {
            Ok(())
        }
    }

    fn resume_main_thread(child: &tokio::process::Child) -> Result<(), ProcError> {
        use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
        use windows_sys::Win32::System::Threading::{
            OpenThread, ResumeThread, THREAD_SUSPEND_RESUME,
        };

        const TH32CS_SNAPTHREAD: u32 = 0x0000_0004;
        const INVALID_HANDLE_VALUE: HANDLE = -1isize as HANDLE;
        #[repr(C)]
        struct ThreadEntry32 {
            dw_size: u32,
            cnt_usage: u32,
            th32_thread_id: u32,
            th32_owner_process_id: u32,
            tp_base_pri: i32,
            tp_delta_pri: i32,
            dw_flags: u32,
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn CreateToolhelp32Snapshot(flags: u32, process_id: u32) -> HANDLE;
            fn Thread32First(snapshot: HANDLE, entry: *mut ThreadEntry32) -> i32;
            fn Thread32Next(snapshot: HANDLE, entry: *mut ThreadEntry32) -> i32;
        }

        let Some(pid) = child.id() else {
            return Err(ProcError::JobSetupFailed);
        };
        let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
        if snapshot.is_null() || snapshot == INVALID_HANDLE_VALUE {
            return Err(ProcError::JobSetupFailed);
        }
        let mut entry = ThreadEntry32 {
            dw_size: std::mem::size_of::<ThreadEntry32>() as u32,
            cnt_usage: 0,
            th32_thread_id: 0,
            th32_owner_process_id: 0,
            tp_base_pri: 0,
            tp_delta_pri: 0,
            dw_flags: 0,
        };
        let mut thread_id = None;
        let mut ok = unsafe { Thread32First(snapshot, &mut entry) };
        while ok != 0 {
            if entry.th32_owner_process_id == pid {
                thread_id = Some(entry.th32_thread_id);
                break;
            }
            entry.dw_size = std::mem::size_of::<ThreadEntry32>() as u32;
            ok = unsafe { Thread32Next(snapshot, &mut entry) };
        }
        unsafe {
            CloseHandle(snapshot);
        }
        let Some(thread_id) = thread_id else {
            return Err(ProcError::JobSetupFailed);
        };
        let thread_handle: HANDLE = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, thread_id) };
        if thread_handle.is_null() {
            return Err(ProcError::JobSetupFailed);
        }
        let resumed = unsafe { ResumeThread(thread_handle) };
        unsafe {
            CloseHandle(thread_handle);
        }
        if resumed == u32::MAX {
            Err(ProcError::JobSetupFailed)
        } else {
            Ok(())
        }
    }
}

#[cfg(windows)]
impl TreeCleanup for WindowsJobTree {
    fn terminate(&mut self) -> Result<(), ()> {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        if self.handle.is_null() {
            return Err(());
        }
        let result = unsafe { TerminateJobObject(self.handle, 1) };
        if result == 0 {
            Err(())
        } else {
            Ok(())
        }
    }

    fn cleanup(&mut self) -> bool {
        if self.cleaned {
            return true;
        }
        if self.handle.is_null() {
            self.cleaned = true;
            return true;
        }
        let result = unsafe { windows_sys::Win32::Foundation::CloseHandle(self.handle) };
        self.handle = std::ptr::null_mut();
        self.cleaned = true;
        result != 0
    }
}

#[cfg(windows)]
impl Drop for WindowsJobTree {
    fn drop(&mut self) {
        let _ = self.cleanup();
    }
}

/// True when the Windows process creation flag includes `CREATE_NO_WINDOW`.
pub fn has_create_no_window(flags: u32) -> bool {
    flags & WINDOWS_CREATE_NO_WINDOW == WINDOWS_CREATE_NO_WINDOW
}

/// Manual sanitized error text used by adapters that must report a failure
/// without exposing the raw request or OS error.
pub fn sanitized_error(error: ProcError) -> String {
    redact_sensitive(&error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env::{normalize_env_vars, WINDOWS_DEFAULT_PATHEXT};

    #[test]
    fn create_no_window_flag_value_and_check() {
        assert_eq!(WINDOWS_CREATE_NO_WINDOW, 0x0800_0000);
        assert_eq!(windows_creation_flags(), 0x0800_0000);
        assert!(has_create_no_window(windows_creation_flags()));
        assert!(!has_create_no_window(0));
        assert!(!has_create_no_window(0x0000_0100));
    }

    #[cfg(windows)]
    #[test]
    fn spawn_creation_flags_include_no_window_and_suspended() {
        let flags = windows_spawn_creation_flags();
        assert!(has_create_no_window(flags));
        assert_ne!(
            flags & windows_sys::Win32::System::Threading::CREATE_SUSPENDED,
            0
        );
    }

    #[test]
    fn process_spec_debug_omits_program_args_and_env_values() {
        let spec = ProcessSpec::new("C:\\secret\\runner.exe")
            .arg("--token=my-secret-token")
            .env("API_KEY", "environment-secret")
            .current_dir("C:\\secret\\dir");
        let rendered = format!("{spec:?}");
        assert!(!rendered.contains("runner.exe"));
        assert!(!rendered.contains("my-secret-token"));
        assert!(!rendered.contains("environment-secret"));
        assert!(!rendered.contains("secret"));
        assert!(rendered.contains("arg_count: 1"));
        assert!(rendered.contains("cwd_configured: true"));
    }

    #[test]
    fn process_outcome_debug_omits_output() {
        let outcome = ProcessOutcome {
            termination: Termination::Exited,
            exit_code: Some(0),
            stdout: b"Bearer secret-stdout".to_vec(),
            stderr: b"api_key=secret-stderr".to_vec(),
            stdout_truncated: false,
            stderr_truncated: false,
            duration: Duration::from_millis(1),
            tree_cleaned: true,
        };
        let rendered = format!("{outcome:?}");
        assert!(!rendered.contains("secret-stdout"));
        assert!(!rendered.contains("secret-stderr"));
        assert!(rendered.contains("stdout_bytes: 20"));
        assert!(rendered.contains("stderr_bytes: 21"));
    }

    #[test]
    fn error_display_and_sanitized_error_never_leak_input() {
        let error = ProcError::SpawnFailed;
        assert_eq!(error.to_string(), "spawn failed");
        assert_eq!(sanitized_error(error), "spawn failed");
    }

    #[test]
    fn empty_program_is_rejected_without_spawning() {
        let result = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime")
            .block_on(run_process(ProcessSpec::new(""), None));
        assert!(matches!(result, Err(ProcError::EmptyProgram)));
    }

    #[test]
    fn zero_timeout_is_rejected() {
        let result = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime")
            .block_on(run_process(
                ProcessSpec::new("cmd.exe").timeout(Duration::ZERO),
                None,
            ));
        assert!(matches!(result, Err(ProcError::InvalidTimeout)));
    }

    #[test]
    fn pre_cancelled_token_prevents_spawn() {
        let token = CancellationToken::new();
        token.cancel();
        let result = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime")
            .block_on(run_process(ProcessSpec::new("cmd.exe"), Some(&token)));
        assert!(matches!(result, Err(ProcError::Cancelled)));
    }

    struct RecordingTreeCleanup {
        cleanup_calls: usize,
    }

    impl TreeCleanup for RecordingTreeCleanup {
        fn terminate(&mut self) -> Result<(), ()> {
            Err(())
        }

        fn cleanup(&mut self) -> bool {
            self.cleanup_calls += 1;
            true
        }
    }

    #[test]
    fn leaked_reader_handle_is_aborted_and_awaited_at_timeout() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        struct DropGuard(Arc<AtomicBool>);
        impl Drop for DropGuard {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }

        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        runtime.block_on(async {
            let (_writer, reader) = tokio::io::duplex(64);
            let reader_dropped = Arc::new(AtomicBool::new(false));
            let guard = DropGuard(reader_dropped.clone());
            let stdout_task = tokio::spawn(async move {
                let _guard = guard;
                let mut reader = reader;
                let mut bytes = Vec::new();
                let mut truncated = false;
                let _ = read_bounded(&mut reader, 64, &mut bytes, &mut truncated).await;
                (bytes, truncated)
            });
            let (_stderr_writer, stderr_reader) = tokio::io::duplex(64);
            let stderr_task = tokio::spawn(async move {
                let mut reader = stderr_reader;
                let mut bytes = Vec::new();
                let mut truncated = false;
                let _ = read_bounded(&mut reader, 64, &mut bytes, &mut truncated).await;
                (bytes, truncated)
            });
            let mut cleanup = RecordingTreeCleanup { cleanup_calls: 0 };
            let started = Instant::now();
            let outcome = finish_outcome_with_reader_timeout(
                Termination::TimedOut,
                None,
                &mut cleanup,
                stdout_task,
                stderr_task,
                started,
                Duration::from_millis(40),
            )
            .await
            .expect("finish outcome");

            // Keeping the write half alive simulates a leaked pipe handle: the
            // reader never reaches EOF, so the manager must abort and await it.
            assert!(reader_dropped.load(Ordering::SeqCst));
            assert!(outcome.stdout.is_empty());
            assert!(outcome.stdout_truncated);
            assert!(outcome.stderr.is_empty());
            assert!(outcome.stderr_truncated);
            assert!(outcome.tree_cleaned);
            assert_eq!(cleanup.cleanup_calls, 1);
            assert!(started.elapsed() < Duration::from_millis(500));
        });
    }

    #[test]
    fn env_normalization_keeps_user_settings_in_process_spec() {
        let spec = ProcessSpec::new("runner")
            .env("Path", "C:\\Tools;C:\\Windows\\System32")
            .env("PATHEXT", ".PY;.EXE")
            .env("ComSpec", "C:\\Windows\\System32\\cmd.exe")
            .env("SystemRoot", "C:\\Windows");
        let normalized = normalize_env_vars(&spec.env, true);
        let lower: std::collections::HashMap<String, String> = normalized
            .iter()
            .map(|(key, value)| (key.to_ascii_lowercase(), value.clone()))
            .collect();
        assert_eq!(
            lower.get("pathext").map(String::as_str),
            Some(".PY;.EXE;.COM;.BAT;.CMD")
        );
        assert_eq!(spec.output_limit(), DEFAULT_MAX_OUTPUT_BYTES);
    }

    #[test]
    fn stdin_payload_never_appears_in_debug_and_reports_its_length() {
        let payload = b"{\"op\":\"brief\",\"token\":\"stdin-secret-value\"}".to_vec();
        let spec = ProcessSpec::new("runner").stdin_bytes(payload.clone());
        assert_eq!(spec.stdin_len(), Some(payload.len()));
        let rendered = format!("{spec:?}");
        assert!(!rendered.contains("stdin-secret-value"));
        assert!(!rendered.contains("brief"));
        assert!(rendered.contains("stdin_configured: true"));
        assert!(rendered.contains(&format!("stdin_bytes: {}", payload.len())));
    }

    #[test]
    fn spec_without_stdin_keeps_the_null_stdin_default() {
        let spec = ProcessSpec::new("runner");
        assert_eq!(spec.stdin_len(), None);
        let rendered = format!("{spec:?}");
        assert!(rendered.contains("stdin_configured: false"));
        assert!(rendered.contains("stdin_bytes: 0"));
    }

    #[test]
    fn oversized_stdin_payload_is_rejected_before_spawning() {
        let payload = vec![b'a'; HARD_MAX_STDIN_BYTES + 1];
        let result = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime")
            .block_on(run_process(
                ProcessSpec::new("cmd.exe").stdin_bytes(payload),
                None,
            ));
        assert_eq!(result.err(), Some(ProcError::OutputReadFailed));
    }

    #[cfg(windows)]
    mod windows_tests {
        use super::*;
        use std::fs;
        use std::path::Path;
        use tempfile::tempdir;
        use windows_sys::Win32::Foundation::{CloseHandle, WAIT_TIMEOUT};
        use windows_sys::Win32::System::Threading::{
            OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
            PROCESS_SYNCHRONIZE,
        };

        fn test_runtime() -> tokio::runtime::Runtime {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("runtime")
        }

        fn windows_command(program: &str) -> ProcessSpec {
            ProcessSpec::new(program)
        }

        fn windows_system_env() -> Vec<(String, String)> {
            let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
            let root = root.trim_end_matches(['\\', '/']);
            vec![
                ("SystemRoot".into(), root.to_string()),
                ("ComSpec".into(), format!("{root}\\System32\\cmd.exe")),
                ("PATHEXT".into(), WINDOWS_DEFAULT_PATHEXT.into()),
                ("PATH".into(), format!("{root}\\System32")),
            ]
        }

        fn pid_file_from_env() -> Option<PathBuf> {
            std::env::var_os("PHQ_PROC_TEST_PIDFILE").map(PathBuf::from)
        }

        fn write_pid_file(path: &Path, pids: &[u32]) {
            let content = pids
                .iter()
                .map(|pid| pid.to_string())
                .collect::<Vec<_>>()
                .join(",");
            let _ = fs::write(path, content);
        }

        #[test]
        fn helper_root_spawns_child_and_waits() {
            let Some(pidfile) = pid_file_from_env() else {
                return;
            };
            let child_program = std::env::var("PHQ_PROC_CHILD_PROGRAM").expect("child program");
            let child_pidfile = std::env::var("PHQ_PROC_CHILD_PIDFILE").expect("child pidfile");
            let mode = std::env::var("PHQ_PROC_MODE").unwrap_or_default();
            let mut child_command = std::process::Command::new(&child_program);
            child_command
                .args([
                    "--exact",
                    "proc::tests::windows_tests::helper_leaf_sleeps",
                    "--ignored",
                    "--nocapture",
                    "--test-threads=1",
                ])
                .env("PHQ_PROC_TEST_PIDFILE", &child_pidfile);
            {
                use std::os::windows::process::CommandExt;
                child_command.creation_flags(WINDOWS_CREATE_NO_WINDOW);
            }
            let child = child_command.spawn().expect("spawn leaf");
            write_pid_file(&pidfile, &[std::process::id(), child.id()]);
            if mode == "exit_immediately" {
                std::process::exit(0);
            }
            let deadline = Instant::now() + Duration::from_secs(10);
            while !Path::new(&child_pidfile).exists() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
            std::thread::sleep(Duration::from_millis(5000));
        }

        #[test]
        #[ignore]
        fn helper_leaf_sleeps() {
            if let Some(pidfile) = pid_file_from_env() {
                write_pid_file(&pidfile, &[std::process::id()]);
            }
            std::thread::sleep(Duration::from_secs(30));
        }

        fn process_is_alive(pid: u32) -> bool {
            let handle = unsafe {
                OpenProcess(
                    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                    0,
                    pid,
                )
            };
            if handle.is_null() {
                return false;
            }
            let wait = unsafe { WaitForSingleObject(handle, 0) };
            unsafe {
                CloseHandle(handle);
            }
            wait == WAIT_TIMEOUT
        }

        fn wait_until_dead(pids: &[u32]) {
            let deadline = Instant::now() + Duration::from_secs(4);
            loop {
                if pids.iter().all(|pid| !process_is_alive(*pid)) {
                    return;
                }
                assert!(
                    Instant::now() < deadline,
                    "process tree remained alive: {:?}",
                    pids.iter()
                        .filter(|pid| process_is_alive(**pid))
                        .collect::<Vec<_>>()
                );
                std::thread::sleep(Duration::from_millis(25));
            }
        }

        fn read_pids(path: &Path) -> Vec<u32> {
            let deadline = Instant::now() + Duration::from_secs(4);
            loop {
                if let Ok(content) = fs::read_to_string(path) {
                    if content.contains(',') {
                        return content
                            .split(',')
                            .filter_map(|part| part.trim().parse::<u32>().ok())
                            .collect();
                    }
                }
                if Instant::now() >= deadline {
                    panic!("pid file was not populated");
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }

        fn helper_spec(pidfile: &Path, mode: &str) -> ProcessSpec {
            let child_pidfile = pidfile.with_extension("child");
            ProcessSpec::new(std::env::current_exe().expect("current exe"))
                .args([
                    "--exact",
                    "proc::tests::windows_tests::helper_root_spawns_child_and_waits",
                    "--nocapture",
                    "--test-threads=1",
                ])
                .env("PHQ_PROC_TEST_PIDFILE", pidfile.to_string_lossy())
                .env("PHQ_PROC_CHILD_PIDFILE", child_pidfile.to_string_lossy())
                .env(
                    "PHQ_PROC_CHILD_PROGRAM",
                    std::env::current_exe()
                        .expect("current exe")
                        .to_string_lossy(),
                )
                .env("PHQ_PROC_MODE", mode)
                .envs(windows_system_env())
        }

        fn stdin_helper_spec(mode: &str) -> ProcessSpec {
            ProcessSpec::new(std::env::current_exe().expect("current exe"))
                .args([
                    "--exact",
                    "proc::tests::windows_tests::helper_stdin_probe",
                    "--nocapture",
                    "--test-threads=1",
                ])
                .env("PHQ_PROC_STDIN_MODE", mode)
                .envs(windows_system_env())
        }

        /// Child fixture for the stdin tests. It is a no-op unless the parent
        /// sets `PHQ_PROC_STDIN_MODE`, so the normal test run is unaffected.
        #[test]
        fn helper_stdin_probe() {
            let Some(mode) = std::env::var_os("PHQ_PROC_STDIN_MODE") else {
                return;
            };
            let mode = mode.to_string_lossy().to_string();
            if mode == "exit" {
                std::process::exit(0);
            }
            if mode == "sleep" {
                std::thread::sleep(Duration::from_secs(30));
                return;
            }
            let mut input = Vec::new();
            std::io::Read::read_to_end(&mut std::io::stdin(), &mut input).expect("read stdin");
            let mut out = std::io::stdout();
            if mode == "echo" {
                std::io::Write::write_all(&mut out, b"PHQ_STDIN_BEGIN\n").expect("begin marker");
                std::io::Write::write_all(&mut out, &input).expect("payload");
                std::io::Write::write_all(&mut out, b"\nPHQ_STDIN_END\n").expect("end marker");
            } else {
                std::io::Write::write_all(
                    &mut out,
                    format!("PHQ_STDIN_BYTES={}\n", input.len()).as_bytes(),
                )
                .expect("length line");
            }
            std::io::Write::flush(&mut out).expect("flush");
        }

        #[test]
        fn stdin_payload_reaches_the_child() {
            let runtime = test_runtime();
            let payload = b"{\"op\":\"brief\"}".to_vec();
            let outcome = runtime
                .block_on(run_process(
                    stdin_helper_spec("echo").stdin_bytes(payload.clone()),
                    None,
                ))
                .expect("run stdin helper");
            assert_eq!(outcome.termination, Termination::Exited);
            assert_eq!(outcome.exit_code, Some(0));
            assert!(outcome.tree_cleaned);
            let stdout = String::from_utf8_lossy(&outcome.stdout);
            let begin = stdout.find("PHQ_STDIN_BEGIN\n").expect("begin marker");
            let end = stdout.find("\nPHQ_STDIN_END").expect("end marker");
            let echoed = &stdout[begin + "PHQ_STDIN_BEGIN\n".len()..end];
            assert_eq!(echoed.as_bytes(), payload.as_slice());
        }

        #[test]
        fn large_stdin_payload_is_written_completely() {
            let runtime = test_runtime();
            let payload = vec![b'a'; 2 * 1024 * 1024];
            let outcome = runtime
                .block_on(run_process(
                    stdin_helper_spec("length").stdin_bytes(payload.clone()),
                    None,
                ))
                .expect("run stdin helper");
            assert_eq!(outcome.termination, Termination::Exited);
            assert_eq!(outcome.exit_code, Some(0));
            assert!(!outcome.stdout_truncated);
            let stdout = String::from_utf8_lossy(&outcome.stdout);
            assert!(
                stdout.contains(&format!("PHQ_STDIN_BYTES={}", payload.len())),
                "unexpected stdout: {stdout}"
            );
        }

        #[test]
        fn child_that_exits_without_reading_stdin_still_completes() {
            let runtime = test_runtime();
            let outcome = runtime
                .block_on(run_process(
                    stdin_helper_spec("exit").stdin_bytes(vec![b'x'; 2 * 1024 * 1024]),
                    None,
                ))
                .expect("run stdin helper");
            assert_eq!(outcome.termination, Termination::Exited);
            assert_eq!(outcome.exit_code, Some(0));
            assert!(outcome.tree_cleaned);
        }

        #[test]
        fn stdin_payload_does_not_block_timeout_termination() {
            let runtime = test_runtime();
            let started = Instant::now();
            let outcome = runtime
                .block_on(run_process(
                    stdin_helper_spec("sleep")
                        .stdin_bytes(vec![b'y'; 2 * 1024 * 1024])
                        .timeout(Duration::from_millis(400)),
                    None,
                ))
                .expect("run stdin helper");
            assert_eq!(outcome.termination, Termination::TimedOut);
            assert!(outcome.tree_cleaned);
            assert!(started.elapsed() < Duration::from_secs(6));
        }

        #[test]
        fn stdin_payload_does_not_block_cancellation() {
            let runtime = test_runtime();
            let token = CancellationToken::new();
            let cancel_token = token.clone();
            let canceler = std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(250));
                cancel_token.cancel();
            });
            let outcome = runtime
                .block_on(run_process(
                    stdin_helper_spec("sleep")
                        .stdin_bytes(vec![b'z'; 2 * 1024 * 1024])
                        .timeout(Duration::from_secs(15)),
                    Some(&token),
                ))
                .expect("run stdin helper");
            canceler.join().expect("canceler");
            assert_eq!(outcome.termination, Termination::Cancelled);
            assert!(outcome.tree_cleaned);
        }

        #[test]
        fn normal_exit_returns_output_and_code() {
            let runtime = test_runtime();
            let outcome = runtime
                .block_on(run_process(
                    windows_command("cmd.exe")
                        .args(["/C", "echo stdout-value& echo stderr-value 1>&2& exit /b 7"])
                        .envs(windows_system_env()),
                    None,
                ))
                .expect("run cmd");
            assert_eq!(outcome.termination, Termination::Exited);
            assert_eq!(outcome.exit_code, Some(7));
            assert_eq!(
                String::from_utf8_lossy(&outcome.stdout).trim(),
                "stdout-value"
            );
            assert!(String::from_utf8_lossy(&outcome.stderr).contains("stderr-value"));
            assert!(outcome.tree_cleaned);
            assert!(!outcome.stdout_truncated);
            assert!(!outcome.stderr_truncated);
        }

        #[test]
        fn explicit_environment_is_not_inherited_wholesale() {
            let runtime = test_runtime();
            let parent_profile = std::env::var("USERPROFILE").ok();
            let outcome = runtime
                .block_on(run_process(
                    windows_command("cmd.exe")
                        .args(["/C", "echo %PHQ_ONLY_EXPLICIT% ^| %USERPROFILE%"])
                        .env("PHQ_ONLY_EXPLICIT", "visible")
                        .envs(windows_system_env()),
                    None,
                ))
                .expect("run cmd");
            let stdout = String::from_utf8_lossy(&outcome.stdout);
            assert!(stdout.contains("visible"));
            assert!(stdout.contains("%USERPROFILE%"));
            if let Some(profile) = parent_profile {
                assert!(!stdout.contains(&profile));
            }
        }

        #[test]
        fn output_limit_truncates_and_marks_truncated() {
            let runtime = test_runtime();
            let outcome = runtime
                .block_on(run_process(
                    windows_command("cmd.exe")
                        .args([
                            "/C",
                            "for /L %i in (1,1,300) do @echo 012345678901234567890123456789",
                        ])
                        .envs(windows_system_env())
                        .max_output_bytes(32),
                    None,
                ))
                .expect("run cmd");
            assert!(outcome.stdout.len() <= 32);
            assert!(outcome.stdout_truncated);
            assert_eq!(outcome.termination, Termination::Exited);
        }

        #[test]
        fn timeout_terminates_root_and_descendant_tree() {
            let runtime = test_runtime();
            let directory = tempdir().expect("tempdir");
            let pidfile = directory.path().join("timeout.pids");
            let spec = helper_spec(&pidfile, "wait").timeout(Duration::from_millis(900));
            let start = Instant::now();
            let outcome = runtime
                .block_on(run_process(spec, None))
                .expect("run helper");
            assert_eq!(outcome.termination, Termination::TimedOut);
            assert!(outcome.tree_cleaned);
            assert!(start.elapsed() < Duration::from_secs(6));
            let pids = read_pids(&pidfile);
            assert_eq!(pids.len(), 2);
            wait_until_dead(&pids);
        }

        #[test]
        fn immediate_descendant_is_cleaned_on_timeout() {
            let runtime = test_runtime();
            let directory = tempdir().expect("tempdir");
            let pidfile = directory.path().join("immediate.pids");
            // The helper spawns its child as soon as it starts. The root is
            // suspended until after it joins the Job, so even an immediate
            // descendant must remain inside the job and be cleaned up on timeout.
            let spec = helper_spec(&pidfile, "wait").timeout(Duration::from_millis(250));
            let outcome = runtime
                .block_on(run_process(spec, None))
                .expect("run helper");
            assert_eq!(outcome.termination, Termination::TimedOut);
            assert!(outcome.tree_cleaned);
            let pids = read_pids(&pidfile);
            assert_eq!(pids.len(), 2);
            wait_until_dead(&pids);
        }

        #[test]
        fn cancellation_terminates_root_and_descendant_tree() {
            let runtime = test_runtime();
            let directory = tempdir().expect("tempdir");
            let pidfile = directory.path().join("cancel.pids");
            let token = CancellationToken::new();
            let cancel_token = token.clone();
            let spec = helper_spec(&pidfile, "wait").timeout(Duration::from_secs(15));
            let cancel_pidfile = pidfile.clone();
            let canceler = std::thread::spawn(move || {
                let pids = read_pids(&cancel_pidfile);
                assert_eq!(pids.len(), 2);
                cancel_token.cancel();
                pids
            });
            let outcome = runtime
                .block_on(run_process(spec, Some(&token)))
                .expect("run helper");
            let pids = canceler.join().expect("canceler");
            assert_eq!(outcome.termination, Termination::Cancelled);
            assert!(outcome.tree_cleaned);
            wait_until_dead(&pids);
        }

        #[test]
        fn normal_root_exit_cleans_background_descendant() {
            let runtime = test_runtime();
            let directory = tempdir().expect("tempdir");
            let pidfile = directory.path().join("exit.pids");
            let spec = helper_spec(&pidfile, "exit_immediately").timeout(Duration::from_secs(8));
            let outcome = runtime
                .block_on(run_process(spec, None))
                .expect("run helper");
            assert_eq!(outcome.termination, Termination::Exited);
            assert_eq!(outcome.exit_code, Some(0));
            assert!(outcome.tree_cleaned);
            let pids = read_pids(&pidfile);
            wait_until_dead(&pids);
        }

        #[test]
        fn missing_program_returns_sanitized_spawn_error() {
            let runtime = test_runtime();
            let directory = tempdir().expect("tempdir");
            let missing = directory.path().join("missing-secret-name.exe");
            let error = runtime
                .block_on(run_process(
                    ProcessSpec::new(&missing).envs(windows_system_env()),
                    None,
                ))
                .expect_err("spawn must fail");
            assert_eq!(error, ProcError::SpawnFailed);
            let rendered = format!("{error} {error:?}");
            assert!(!rendered.contains("missing-secret-name"));
            assert!(!rendered.contains(&directory.path().display().to_string()));
        }
    }
}
