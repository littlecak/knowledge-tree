//! Holds the WorkspaceId mutex on the thread that acquired it.
use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use std::{
    path::Path,
    sync::{mpsc, Arc},
    thread,
};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum WorkspaceRole {
    Writer,
    Reader,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LockStatus {
    pub name: String,
    pub process_id: u32,
    pub owner_thread_id: Option<u32>,
    pub wait_result: Option<u32>,
    pub os_error: Option<i32>,
}

#[derive(Clone)]
pub(crate) struct WorkspaceAccess {
    writer: Option<Arc<WriterLease>>,
    pub workspace_id: Uuid,
    pub status: LockStatus,
}

struct WriterLease {
    release: Option<mpsc::Sender<()>>,
    worker: Option<thread::JoinHandle<()>>,
}

impl Drop for WriterLease {
    fn drop(&mut self) {
        drop(self.release.take());
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

impl WorkspaceAccess {
    pub fn acquire(id: Uuid) -> Self {
        let name = format!(r"Global\KnowledgeTree.Workspace.{id}");
        let (release, stop) = mpsc::channel();
        let (ready, result) = mpsc::sync_channel(1);
        let mutex_name = name.clone();
        let worker = thread::Builder::new()
            .name("workspace-mutex".into())
            .spawn(move || hold_mutex(&mutex_name, ready, stop));
        let (status, writer) = match worker {
            Ok(worker) => {
                let outcome = result.recv().unwrap_or((None, None, None));
                let writer = if outcome.0.is_some() {
                    Some(Arc::new(WriterLease {
                        release: Some(release),
                        worker: Some(worker),
                    }))
                } else {
                    let _ = worker.join();
                    None
                };
                (outcome, writer)
            }
            Err(error) => ((None, None, error.raw_os_error()), None),
        };
        Self {
            writer,
            workspace_id: id,
            status: LockStatus {
                name,
                process_id: std::process::id(),
                owner_thread_id: status.0,
                wait_result: status.1,
                os_error: status.2,
            },
        }
    }

    pub fn role(&self) -> WorkspaceRole {
        if self.writer.is_some() {
            WorkspaceRole::Writer
        } else {
            WorkspaceRole::Reader
        }
    }

    pub fn require_writer(&self, root: &Path) -> AppResult<()> {
        if self.writer.is_none() {
            return Err(AppError::new(
                "READ_ONLY",
                "当前知识库会话为只读；请关闭并重新打开以申请写权限",
                Some(root),
            ));
        }
        Ok(())
    }
}

type LockOutcome = (Option<u32>, Option<u32>, Option<i32>);

#[cfg(windows)]
fn hold_mutex(name: &str, ready: mpsc::SyncSender<LockOutcome>, stop: mpsc::Receiver<()>) {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    extern "system" {
        fn CreateMutexW(
            attributes: *const c_void,
            initial_owner: i32,
            name: *const u16,
        ) -> *mut c_void;
        fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
        fn ReleaseMutex(handle: *mut c_void) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
        fn GetCurrentThreadId() -> u32;
    }
    const WAIT_OBJECT_0: u32 = 0;
    const WAIT_ABANDONED: u32 = 0x80;
    const WAIT_FAILED: u32 = u32::MAX;

    let wide: Vec<u16> = name.encode_utf16().chain([0]).collect();
    // Default access follows the current Windows account's security descriptor.
    unsafe {
        let handle = CreateMutexW(std::ptr::null(), 0, wide.as_ptr());
        if handle.is_null() {
            let _ = ready.send((None, None, std::io::Error::last_os_error().raw_os_error()));
            return;
        }
        let waited = WaitForSingleObject(handle, 0);
        if matches!(waited, WAIT_OBJECT_0 | WAIT_ABANDONED) {
            if ready
                .send((Some(GetCurrentThreadId()), Some(waited), None))
                .is_ok()
            {
                let _ = stop.recv();
            }
            ReleaseMutex(handle);
        } else {
            let error = (waited == WAIT_FAILED)
                .then(|| std::io::Error::last_os_error().raw_os_error())
                .flatten();
            let _ = ready.send((None, Some(waited), error));
        }
        CloseHandle(handle);
    }
}

#[cfg(not(windows))]
fn hold_mutex(_: &str, ready: mpsc::SyncSender<LockOutcome>, _: mpsc::Receiver<()>) {
    let _ = ready.send((None, None, None));
}
