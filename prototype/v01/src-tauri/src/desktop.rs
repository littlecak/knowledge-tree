use crate::{
    conflict::{self, Choice, LocalDraft},
    document::{DocumentDto, Fingerprint},
    error::{AppError, AppResult},
    models::{NodeKind, Snapshot},
    permission::{WorkspaceAccess, WorkspaceRole},
    registry::{self, LibraryEntry},
    storage::WorkspaceSession,
    sync::SyncEngine,
    watcher::{EventStream, Monitor, Shared},
};
use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, MutexGuard, TryLockError,
    },
};
use tauri::{Emitter, Manager, State};

#[derive(Default)]
struct Active {
    state: Shared,
    monitor: Mutex<Option<Monitor>>,
    transition: Mutex<()>,
    transitioning: Arc<AtomicBool>,
}

struct Transition<'a> {
    _serial: MutexGuard<'a, ()>,
    transitioning: &'a AtomicBool,
}

impl Drop for Transition<'_> {
    fn drop(&mut self) {
        self.transitioning.store(false, Ordering::Release);
    }
}

fn phase_blocked() -> AppError {
    let mut error = AppError::new(
        "PHASE_BLOCKED",
        "知识库正在打开、扫描或关闭，请等待当前操作完成",
        None,
    );
    error.retryable = true;
    error
}

fn inactive() -> AppError {
    AppError::new("SESSION_EXPIRED", "会话已关闭或切换，请刷新", None)
}

fn restricted(mut error: AppError) -> AppError {
    error.details["phase"] = serde_json::json!("Restricted");
    error
}

impl Active {
    fn begin_transition(&self) -> AppResult<Transition<'_>> {
        let serial = self.transition.try_lock().map_err(|error| match error {
            TryLockError::WouldBlock => phase_blocked(),
            TryLockError::Poisoned(_) => AppError::new("IO_ERROR", "会话切换锁异常", None),
        })?;
        self.transitioning.store(true, Ordering::Release);
        let transition = Transition {
            _serial: serial,
            transitioning: &self.transitioning,
        };
        // Drain any in-flight IPC or monitor operation. New work checks the phase under this lock.
        drop(self.lock_state()?);
        Ok(transition)
    }

    fn lock_state(&self) -> AppResult<MutexGuard<'_, Option<SyncEngine>>> {
        self.state
            .lock()
            .map_err(|_| AppError::new("IO_ERROR", "活动会话锁异常", None))
    }

    fn stop(&self) {
        if let Ok(mut slot) = self.monitor.lock() {
            drop(slot.take());
        }
    }

    fn retire(&self) -> AppResult<()> {
        // Invalidate old IDs before joining the monitor, but retain its lease until it ends.
        let previous = self.lock_state()?.take();
        self.stop();
        drop(previous);
        Ok(())
    }

    fn open(
        &self,
        app: tauri::AppHandle,
        root: &Path,
        name: Option<&str>,
        expected_workspace_id: Option<&str>,
    ) -> AppResult<Snapshot> {
        let _transition = self.begin_transition()?;
        let opened = std::time::Instant::now();
        progress(&app, None, "Opening");
        let (session, access) = if let Some(name) = name {
            WorkspaceSession::create_with_access(root, name).map_err(restricted)?
        } else {
            let session = WorkspaceSession::open(root).map_err(restricted)?;
            if expected_workspace_id
                .is_some_and(|id| uuid::Uuid::parse_str(id).ok() != Some(session.workspace_id))
            {
                return Err(AppError::new(
                    "REGISTRY_IDENTITY_CHANGED",
                    "登记路径的知识库身份已改变，请核对实际位置后重新登记",
                    Some(&session.root),
                ));
            }
            let access = {
                let current = self.lock_state()?;
                if current.as_ref().is_some_and(|old| {
                    old.session.root == session.root
                        && old.session.workspace_id != session.workspace_id
                }) {
                    return Err(restricted(AppError::new(
                        "MANAGED_EXTERNAL",
                        "活动根目录的知识库身份已变化",
                        Some(&session.root),
                    )));
                }
                if let Some(old) = current
                    .as_ref()
                    .filter(|old| old.session.workspace_id == session.workspace_id)
                {
                    if old.access().role() == WorkspaceRole::Reader {
                        return Err(AppError::new(
                            "REOPEN_REQUIRED",
                            "请先关闭当前只读会话，再重新打开以申请写权限",
                            Some(&session.root),
                        ));
                    }
                    // Reopen the same Writer identity without creating a gap in OS mutex ownership.
                    old.access().clone()
                } else {
                    WorkspaceAccess::acquire(session.workspace_id)
                }
            };
            (session, access)
        };

        let stream = EventStream::open(&session.root).map_err(restricted)?;
        let scan_started = std::time::Instant::now();
        let scanning_id = session.session_id.clone();
        let discovered = |count: usize| {
            let _ = app.emit(
                "sync-progress",
                serde_json::json!({
                    "sessionId": scanning_id, "phase": "Scanning", "discoveredNodes": count
                }),
            );
        };
        discovered(0);
        #[cfg(all(feature = "d1-01-test", debug_assertions))]
        initialization_barrier(&session.session_id).map_err(restricted)?;
        let mut engine = SyncEngine::prepare_open_with_progress(session, access, discovered)
            .map_err(restricted)?;
        let read_scan_ms = scan_started.elapsed().as_millis() as u64;

        // Every fallible open probe has completed. Only the replacement starts active write work.
        self.retire()?;
        let id = engine.session.session_id.clone();
        if engine.access().role() == WorkspaceRole::Writer {
            progress(&app, Some(&id), "Initializing");
        }
        if !engine.fixture_mode {
            stream.clear_before_full_scan();
        }
        engine.finish_open();
        let scan_and_initialization_ms = scan_started.elapsed().as_millis() as u64;
        progress(&app, Some(&id), "Indexing");
        let indexing = std::time::Instant::now();
        engine.project_index();
        let index_ms = indexing.elapsed().as_millis() as u64;
        let snapshot = engine.snapshot();
        let monitor_id = id.clone();
        *self.lock_state()? = Some(engine);
        let monitor = Monitor::start_guarded(
            stream,
            self.state.clone(),
            monitor_id,
            self.transitioning.clone(),
            {
                let app = app.clone();
                move |event| {
                    let _ = app.emit("sync-update", event);
                }
            },
        );
        *self.monitor.lock().unwrap() = Some(monitor);
        let _ = app.emit(
            "sync-progress",
            serde_json::json!({
                "sessionId": id, "phase": snapshot.phase, "finalNodes": snapshot.nodes.len(),
                "readScanMs": read_scan_ms, "scanAndInitializationMs": scan_and_initialization_ms,
                "indexMs": index_ms, "elapsedMs": opened.elapsed().as_millis() as u64
            }),
        );
        Ok(snapshot)
    }

    fn close(&self, app: &tauri::AppHandle, session_id: &str) -> AppResult<()> {
        let _transition = self.begin_transition()?;
        if !self
            .lock_state()?
            .as_ref()
            .is_some_and(|active| active.session.session_id == session_id)
        {
            return Err(inactive());
        }
        progress(app, Some(session_id), "Closing");
        self.retire()?;
        progress(app, None, "Closed");
        Ok(())
    }
}

fn progress(app: &tauri::AppHandle, session: Option<&str>, phase: &str) {
    let _ = app.emit(
        "sync-progress",
        serde_json::json!({"sessionId":session,"phase":phase}),
    );
}

#[cfg(all(feature = "d1-01-test", debug_assertions))]
fn initialization_barrier(session_id: &str) -> AppResult<()> {
    use std::{
        fs, thread,
        time::{Duration, Instant},
    };
    let Some(directory) = std::env::var_os("KG_D1_01_TEST_INIT_BARRIER") else {
        return Ok(());
    };
    let directory = std::path::PathBuf::from(directory);
    let arm = directory.join("arm");
    if !arm.is_file() {
        return Ok(());
    }
    fs::remove_file(&arm).map_err(|error| AppError::io(error, &arm))?;
    let ready = directory.join("ready");
    let release = directory.join("release");
    let status = serde_json::json!({"sessionId":session_id,"phase":"Scanning"});
    fs::write(&ready, status.to_string()).map_err(|error| AppError::io(error, &ready))?;
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        match fs::read_to_string(&release) {
            Ok(action) => {
                fs::remove_file(&release).map_err(|error| AppError::io(error, &release))?;
                return if action.trim() == "fail" {
                    Err(AppError::new(
                        "D1_TEST_INIT_FAILED",
                        "D1-01 隔离测试注入初始化失败",
                        Some(&directory),
                    ))
                } else {
                    Ok(())
                };
            }
            Err(error)
                if error.kind() == std::io::ErrorKind::NotFound && Instant::now() < deadline =>
            {
                thread::sleep(Duration::from_millis(20));
            }
            Err(error) => return Err(AppError::io(error, &release)),
        }
    }
}
impl Drop for Active {
    fn drop(&mut self) {
        self.stop();
    }
}
fn engine<T>(
    state: &Active,
    id: &str,
    op: impl FnOnce(&mut SyncEngine) -> AppResult<T>,
) -> AppResult<T> {
    if state.transitioning.load(Ordering::Acquire) {
        return Err(phase_blocked());
    }
    let mut guard = state.lock_state()?;
    if state.transitioning.load(Ordering::Acquire) {
        return Err(phase_blocked());
    }
    let s = guard
        .as_mut()
        .filter(|active| active.session.session_id == id)
        .ok_or_else(inactive)?;
    op(s)
}
fn node<T>(
    state: &Active,
    sid: &str,
    id: &str,
    op: impl FnOnce(&WorkspaceSession) -> AppResult<T>,
) -> AppResult<T> {
    engine(state, sid, |e| {
        e.check_managed(Some(id))?;
        op(&e.session)
    })
}
#[tauri::command]
async fn workspace_create(
    state: State<'_, Active>,
    app: tauri::AppHandle,
    root_path: String,
    workspace_name: String,
) -> AppResult<Snapshot> {
    let snapshot = state.open(
        app.clone(),
        Path::new(&root_path),
        Some(&workspace_name),
        None,
    )?;
    remember_workspace(&app, &snapshot);
    Ok(snapshot)
}
#[tauri::command]
async fn workspace_open(
    state: State<'_, Active>,
    app: tauri::AppHandle,
    root_path: String,
    expected_workspace_id: Option<String>,
) -> AppResult<Snapshot> {
    let snapshot = state.open(
        app.clone(),
        Path::new(&root_path),
        None,
        expected_workspace_id.as_deref(),
    )?;
    remember_workspace(&app, &snapshot);
    Ok(snapshot)
}
fn registry_file(app: &tauri::AppHandle) -> AppResult<std::path::PathBuf> {
    let app_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| AppError::new("LOCAL_CONFIG_UNAVAILABLE", error.to_string(), None))?;
    registry::config_file(&app_dir)
}

fn remember_workspace(app: &tauri::AppHandle, snapshot: &Snapshot) {
    if let Err(error) = registry_file(app).and_then(|file| registry::remember(&file, snapshot)) {
        let _ = app.emit("workspace-registry-error", error);
    }
}

#[tauri::command]
async fn workspace_registry_list(app: tauri::AppHandle) -> AppResult<Vec<LibraryEntry>> {
    registry::list(&registry_file(&app)?)
}

#[tauri::command]
async fn workspace_registry_add(
    app: tauri::AppHandle,
    root_path: String,
) -> AppResult<LibraryEntry> {
    registry::register(&registry_file(&app)?, Path::new(&root_path))
}

#[tauri::command]
async fn workspace_registry_remove(app: tauri::AppHandle, root_path: String) -> AppResult<()> {
    registry::forget(&registry_file(&app)?, Path::new(&root_path))
}

#[tauri::command]
async fn workspace_close(
    state: State<'_, Active>,
    app: tauri::AppHandle,
    session_id: String,
) -> AppResult<()> {
    state.close(&app, &session_id)
}
#[tauri::command]
async fn scanner_refresh(state: State<'_, Active>, session_id: String) -> AppResult<Snapshot> {
    engine(&state, &session_id, |e| {
        if e.fixture_mode {
            return e.session.scan().map(|mut snapshot| {
                snapshot.role = e.snapshot().role;
                snapshot
            });
        }
        e.full("manual")?;
        e.project_index();
        Ok(e.snapshot())
    })
}
#[tauri::command]
async fn node_create(
    state: State<'_, Active>,
    session_id: String,
    parent_id: Option<String>,
    name: String,
    node_kind: NodeKind,
) -> AppResult<Snapshot> {
    engine(&state, &session_id, |e| {
        e.authorize(parent_id.as_deref())?;
        let s = e.run_recorded(|session, before| {
            session.create_node_recorded(parent_id.as_deref(), &name, node_kind, before)
        })?;
        if e.fixture_mode {
            e.snapshot = s;
            return Ok(e.snapshot());
        }
        e.full("app-create")?;
        e.project_index();
        Ok(e.snapshot())
    })
}
#[tauri::command]
async fn node_rename(
    state: State<'_, Active>,
    session_id: String,
    node_id: String,
    name: String,
) -> AppResult<Snapshot> {
    engine(&state, &session_id, |e| {
        e.authorize(Some(&node_id))?;
        let s = e.run_recorded(|session, before| {
            session.rename_node_recorded(&node_id, &name, before)
        })?;
        if e.fixture_mode {
            e.snapshot = s;
            return Ok(e.snapshot());
        }
        e.full("app-rename")?;
        e.project_index();
        Ok(e.snapshot())
    })
}
#[tauri::command]
async fn node_move(
    state: State<'_, Active>,
    session_id: String,
    node_id: String,
    parent_id: Option<String>,
) -> AppResult<Snapshot> {
    engine(&state, &session_id, |e| {
        e.move_node(&node_id, parent_id.as_deref())
    })
}

#[tauri::command]
async fn node_change_kind(
    state: State<'_, Active>,
    session_id: String,
    node_id: String,
    node_kind: NodeKind,
) -> AppResult<Snapshot> {
    engine(&state, &session_id, |e| {
        e.change_node_kind(&node_id, node_kind)
    })
}

#[tauri::command]
async fn node_trash(
    state: State<'_, Active>,
    session_id: String,
    node_id: String,
) -> AppResult<Snapshot> {
    engine(&state, &session_id, |e| e.trash_node(&node_id))
}

#[tauri::command]
async fn node_restore(
    state: State<'_, Active>,
    session_id: String,
    trash_id: String,
) -> AppResult<Snapshot> {
    engine(&state, &session_id, |e| e.restore_node(&trash_id))
}

#[tauri::command]
async fn workspace_set_view(
    state: State<'_, Active>,
    session_id: String,
    default_layout: Option<crate::models::LayoutMode>,
    view_state: Option<crate::models::WorkspaceViewState>,
) -> AppResult<Snapshot> {
    engine(&state, &session_id, |e| {
        e.set_workspace_view(default_layout, view_state)
    })
}

#[tauri::command]
async fn node_set_view(
    state: State<'_, Active>,
    session_id: String,
    updates: Vec<crate::sync::NodeViewUpdate>,
) -> AppResult<Snapshot> {
    engine(&state, &session_id, |e| e.set_node_view(updates))
}

#[tauri::command]
async fn node_set_order(
    state: State<'_, Active>,
    session_id: String,
    parent_id: Option<String>,
    orders: Vec<crate::sync::NodeOrderItem>,
) -> AppResult<Snapshot> {
    engine(&state, &session_id, |e| {
        e.set_node_order(parent_id.as_deref(), orders)
    })
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn node_set_style(
    state: State<'_, Active>,
    session_id: String,
    node_id: String,
    style: Option<serde_json::Value>,
    reset_style: Option<bool>,
    style_inheritance: Option<serde_json::Value>,
    child_style_defaults: Option<serde_json::Value>,
    clear_child_style_defaults: Option<bool>,
) -> AppResult<Snapshot> {
    engine(&state, &session_id, |e| {
        e.set_node_style(
            &node_id,
            style,
            reset_style,
            style_inheritance,
            child_style_defaults,
            clear_child_style_defaults,
        )
    })
}

#[tauri::command]
async fn node_apply_styles(
    state: State<'_, Active>,
    session_id: String,
    node_ids: Vec<String>,
    style: serde_json::Value,
    include_dimensions: Option<bool>,
    replace_existing: Option<bool>,
) -> AppResult<crate::sync::StyleApplyResult> {
    engine(&state, &session_id, |e| {
        e.apply_node_styles(node_ids, style, include_dimensions, replace_existing)
    })
}

#[tauri::command]
async fn node_trash_list(
    state: State<'_, Active>,
    session_id: String,
) -> AppResult<Vec<crate::sync::TrashEntry>> {
    engine(&state, &session_id, |e| e.list_trash())
}

#[tauri::command]
async fn node_duplicate_candidates(
    state: State<'_, Active>,
    session_id: String,
) -> AppResult<Vec<crate::sync::DuplicateCandidate>> {
    engine(&state, &session_id, |e| e.duplicate_candidates())
}

#[tauri::command]
async fn node_regenerate_ids(
    state: State<'_, Active>,
    session_id: String,
    handle: String,
    confirmed_paths: Vec<String>,
) -> AppResult<crate::sync::RegenerationResult> {
    engine(&state, &session_id, |e| {
        e.regenerate_ids(&handle, &confirmed_paths)
    })
}

#[tauri::command]
async fn document_load(
    state: State<'_, Active>,
    session_id: String,
    node_id: String,
) -> AppResult<crate::document::DocumentDto> {
    node(&state, &session_id, &node_id, |s| s.load_document(&node_id))
}
#[tauri::command]
async fn document_save(
    state: State<'_, Active>,
    session_id: String,
    node_id: String,
    loaded_fingerprint: Fingerprint,
    edit_revision: u64,
    content: serde_json::Value,
    base: Option<DocumentDto>,
    markdown: Option<String>,
) -> AppResult<crate::document::DocumentDto> {
    let result = engine(&state, &session_id, |e| {
        e.authorize(Some(&node_id))?;
        if let Some(record) = conflict::recovery(e, &node_id)? {
            let mut error = AppError::new("CONFLICT_EXTERNAL", "请先处理正文冲突", None);
            error.details["conflict"] = serde_json::json!(record);
            return Err(error);
        }
        let result = e.session.save_document(
            &node_id,
            &loaded_fingerprint,
            edit_revision,
            content.clone(),
        );
        match (result, base) {
            (Err(mut error), Some(base))
                if error.code == "CONFLICT_EXTERNAL"
                    && base.fingerprint.sha256 == loaded_fingerprint.sha256
                    && base.fingerprint.size == loaded_fingerprint.size =>
            {
                let local = LocalDraft {
                    content,
                    edit_revision,
                    markdown,
                    markdown_valid: true,
                };
                match conflict::protect(e, &node_id, base, local, Some(&error)) {
                    Ok(Some(record)) => error.details["conflict"] = serde_json::json!(record),
                    Ok(None) => {}
                    Err(protection) => {
                        error.details["protectionError"] = serde_json::json!(protection);
                        error
                            .message
                            .push_str("；临时冲突材料保护失败，请保留当前窗口");
                    }
                }
                Err(error)
            }
            (result, _) => result,
        }
    });
    #[cfg(all(feature = "v06-test", debug_assertions))]
    if result.is_ok() {
        if let Some(ms) = std::env::var("KG_V06_TEST_SAVE_RESPONSE_MS")
            .ok()
            .and_then(|value| value.parse::<u64>().ok())
            .filter(|ms| *ms <= 5_000)
        {
            std::thread::sleep(std::time::Duration::from_millis(ms));
        }
    }
    result
}

#[tauri::command]
async fn document_conflict_load(
    state: State<'_, Active>,
    session_id: String,
    node_id: String,
) -> AppResult<Option<conflict::Conflict>> {
    engine(&state, &session_id, |e| conflict::recovery(e, &node_id))
}

#[tauri::command]
async fn document_conflict_protect(
    state: State<'_, Active>,
    session_id: String,
    node_id: String,
    base: DocumentDto,
    local: LocalDraft,
) -> AppResult<Option<conflict::Conflict>> {
    engine(&state, &session_id, |e| {
        conflict::protect(e, &node_id, base, local, None)
    })
}

#[tauri::command]
async fn document_conflict_resolve(
    state: State<'_, Active>,
    session_id: String,
    node_id: String,
    conflict_id: uuid::Uuid,
    generation: u64,
    choice: Choice,
    manual: Option<serde_json::Value>,
) -> AppResult<DocumentDto> {
    engine(&state, &session_id, |e| {
        conflict::resolve(e, &node_id, conflict_id, generation, choice, manual)
    })
}

#[tauri::command]
async fn resource_read_image(
    state: State<'_, Active>,
    session_id: String,
    node_id: String,
    resource_id: String,
) -> AppResult<String> {
    node(&state, &session_id, &node_id, |s| {
        s.read_document_image(&node_id, &resource_id)
    })
}
#[tauri::command]
async fn resource_list(
    state: State<'_, Active>,
    session_id: String,
    node_id: String,
) -> AppResult<crate::resource::ResourceManifestDto> {
    node(&state, &session_id, &node_id, |s| {
        s.list_resources(&node_id)
    })
}
#[tauri::command]
async fn resource_resolve(
    state: State<'_, Active>,
    session_id: String,
    node_id: String,
    resource_id: String,
) -> AppResult<crate::resource::ResolvedResource> {
    node(&state, &session_id, &node_id, |s| {
        s.resolve_resource(&node_id, &resource_id)
    })
}
#[tauri::command]
async fn resource_import(
    state: State<'_, Active>,
    session_id: String,
    node_id: String,
    source_path: String,
    resource_type: String,
) -> AppResult<crate::resource::Resource> {
    engine(&state, &session_id, |e| {
        e.authorize(Some(&node_id))?;
        let r = e.run_recorded(|session, before| {
            session.import_resource_recorded(
                &node_id,
                Path::new(&source_path),
                &resource_type,
                before,
            )
        })?;
        e.publish_after_scan();
        e.project_index();
        Ok(r)
    })
}
#[tauri::command]
async fn resource_pick_file(
    window: tauri::WebviewWindow,
    resource_type: String,
) -> AppResult<Option<String>> {
    #[cfg(windows)]
    let owner = window
        .hwnd()
        .map_err(|e| AppError::new("IO_ERROR", e.to_string(), None))?
        .0 as usize;
    #[cfg(not(windows))]
    let owner = {
        let _ = window;
        0usize
    };
    tauri::async_runtime::spawn_blocking(move || {
        crate::file_picker::pick_file(&resource_type, owner)
    })
    .await
    .map_err(|e| AppError::new("IO_ERROR", e.to_string(), None))?
}
#[tauri::command]
async fn sync_current(state: State<'_, Active>, session_id: String) -> AppResult<Snapshot> {
    engine(&state, &session_id, |e| Ok(e.snapshot()))
}
#[tauri::command]
async fn sync_status(
    state: State<'_, Active>,
    session_id: String,
) -> AppResult<crate::sync::Diagnostics> {
    engine(&state, &session_id, |e| Ok(e.diagnostics.clone()))
}
#[tauri::command]
async fn sync_select(
    state: State<'_, Active>,
    session_id: String,
    node_id: Option<String>,
) -> AppResult<()> {
    engine(&state, &session_id, |e| {
        e.selected = node_id;
        Ok(())
    })
}
#[cfg(all(feature = "v05-test", debug_assertions))]
#[tauri::command]
async fn v05_test_loss(state: State<'_, Active>, session_id: String) -> AppResult<()> {
    engine(&state, &session_id, |_| Ok(()))?;
    if let Some(m) = state.monitor.lock().unwrap().as_ref() {
        m.signal_loss();
    }
    Ok(())
}
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceStatistics {
    resource_count: usize,
    index_state: String,
}

#[tauri::command]
async fn workspace_statistics(
    state: State<'_, Active>,
    session_id: String,
) -> AppResult<WorkspaceStatistics> {
    engine(&state, &session_id, |e| {
        let error = match crate::index::status(&e.session) {
            Ok(status) => {
                return Ok(WorkspaceStatistics {
                    resource_count: status.resource_count as usize,
                    index_state: "ready".into(),
                })
            }
            Err(error) => error,
        };
        let resource_count = e
            .snapshot
            .nodes
            .iter()
            .filter(|node| node.availability == "available")
            .filter_map(|node| e.session.node_path(node).ok())
            .filter_map(|dir| crate::resource::read_manifest(&dir).ok())
            .map(|(manifest, _)| manifest.resources.len())
            .sum();
        Ok(WorkspaceStatistics {
            resource_count,
            index_state: error.code,
        })
    })
}

#[tauri::command]
async fn index_status(
    state: State<'_, Active>,
    session_id: String,
) -> AppResult<crate::index::IndexStatus> {
    engine(&state, &session_id, |e| crate::index::status(&e.session))
}

#[tauri::command]
async fn index_refresh(state: State<'_, Active>, session_id: String) -> AppResult<()> {
    engine(&state, &session_id, |e| e.refresh_index(true))
}

pub fn run() {
    let builder = tauri::Builder::default().manage(Active::default());
    #[cfg(all(feature = "v05-test", debug_assertions))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        workspace_create,
        workspace_open,
        workspace_close,
        workspace_set_view,
        workspace_registry_list,
        workspace_registry_add,
        workspace_registry_remove,
        scanner_refresh,
        node_create,
        node_rename,
        node_move,
        node_change_kind,
        node_set_view,
        node_set_order,
        node_set_style,
        node_apply_styles,
        node_trash,
        node_restore,
        node_trash_list,
        node_duplicate_candidates,
        node_regenerate_ids,
        document_load,
        document_save,
        document_conflict_load,
        document_conflict_protect,
        document_conflict_resolve,
        resource_read_image,
        resource_list,
        resource_resolve,
        resource_import,
        resource_pick_file,
        sync_status,
        sync_current,
        index_status,
        workspace_statistics,
        index_refresh,
        sync_select,
        v05_test_loss
    ]);
    #[cfg(not(all(feature = "v05-test", debug_assertions)))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        workspace_create,
        workspace_open,
        workspace_close,
        workspace_set_view,
        workspace_registry_list,
        workspace_registry_add,
        workspace_registry_remove,
        scanner_refresh,
        node_create,
        node_rename,
        node_move,
        node_change_kind,
        node_set_view,
        node_set_order,
        node_set_style,
        node_apply_styles,
        node_trash,
        node_restore,
        node_trash_list,
        node_duplicate_candidates,
        node_regenerate_ids,
        document_load,
        document_save,
        document_conflict_load,
        document_conflict_protect,
        document_conflict_resolve,
        resource_read_image,
        resource_list,
        resource_resolve,
        resource_import,
        resource_pick_file,
        sync_status,
        sync_current,
        index_status,
        workspace_statistics,
        index_refresh,
        sync_select
    ]);
    builder
        .run(tauri::generate_context!())
        .expect("Tauri启动失败");
}
