//! V05 notify Windows events; bounded queue and deterministic shutdown.
use crate::{
    error::{AppError, AppResult},
    models::Snapshot,
    sync::{SyncEngine, INTERVAL_MS},
};
use notify::{Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, SyncSender},
        Arc, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncUpdate {
    pub session_id: String,
    pub snapshot: Snapshot,
    pub reason: String,
    pub changed_node_ids: Vec<String>,
}
pub type Shared = Arc<Mutex<Option<SyncEngine>>>;
pub struct EventStream {
    watcher: RecommendedWatcher,
    rx: Receiver<notify::Result<Event>>,
    lost: Arc<AtomicBool>,
}
impl EventStream {
    pub fn open(root: &Path) -> AppResult<Self> {
        let (tx, rx): (SyncSender<notify::Result<Event>>, _) = mpsc::sync_channel(8192);
        let lost = Arc::new(AtomicBool::new(false));
        let l = lost.clone();
        let mut watcher = notify::recommended_watcher(move |event: notify::Result<Event>| {
            if matches!(&event, Ok(e) if matches!(e.kind, EventKind::Access(_))) {
                return;
            }
            if tx.try_send(event).is_err() {
                l.store(true, Ordering::Release);
            }
        })
        .map_err(|e| AppError::new("WATCH_ERROR", e.to_string(), Some(root)))?;
        watcher
            .configure(Config::default().with_follow_symlinks(false))
            .map_err(|e| AppError::new("WATCH_ERROR", e.to_string(), Some(root)))?;
        watcher
            .watch(root, RecursiveMode::Recursive)
            .map_err(|e| AppError::new("WATCH_ERROR", e.to_string(), Some(root)))?;
        Ok(Self { watcher, rx, lost })
    }

    pub fn clear_before_full_scan(&self) {
        while self.rx.try_recv().is_ok() {}
        self.lost.store(false, Ordering::Release);
    }
}
pub struct Monitor {
    _watcher: RecommendedWatcher,
    lost: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}
impl Monitor {
    pub fn signal_loss(&self) {
        self.lost.store(true, Ordering::Release);
    }
    pub fn start(
        stream: EventStream,
        shared: Shared,
        session_id: String,
        publish: impl Fn(SyncUpdate) + Send + 'static,
    ) -> Self {
        Self::start_guarded(
            stream,
            shared,
            session_id,
            Arc::new(AtomicBool::new(false)),
            publish,
        )
    }

    pub(crate) fn start_guarded(
        stream: EventStream,
        shared: Shared,
        session_id: String,
        transitioning: Arc<AtomicBool>,
        publish: impl Fn(SyncUpdate) + Send + 'static,
    ) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let s = stop.clone();
        let EventStream { watcher, rx, lost } = stream;
        let signal = lost.clone();
        let handle = thread::spawn(move || {
            #[cfg(all(feature = "v05-test", debug_assertions))]
            let interval = std::env::var("KG_V05_TEST_INTERVAL_MS")
                .ok()
                .and_then(|v| v.parse::<u64>().ok())
                .map(Duration::from_millis)
                .unwrap_or(Duration::from_millis(INTERVAL_MS));
            #[cfg(not(all(feature = "v05-test", debug_assertions)))]
            let interval = Duration::from_millis(INTERVAL_MS);
            let mut tick = Instant::now();
            let mut paths = vec![];
            let (mut first, mut last) = (None::<Instant>, None::<Instant>);
            let mut raw = 0;
            while !s.load(Ordering::Acquire) {
                let mut full = lost.swap(false, Ordering::AcqRel);
                match rx.recv_timeout(Duration::from_millis(50)) {
                    Ok(Ok(e)) => {
                        if !matches!(e.kind, EventKind::Access(_)) {
                            raw += 1;
                            if e.need_rescan() {
                                full = true
                            } else {
                                paths.extend(e.paths);
                            }
                            let now = Instant::now();
                            first.get_or_insert(now);
                            last = Some(now);
                        }
                    }
                    Ok(Err(_)) => full = true,
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        full = true;
                        s.store(true, Ordering::Release);
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                }
                if paths.len() > 8192 {
                    full = true;
                    paths.clear();
                }
                if full {
                    lost.store(true, Ordering::Release);
                }
                let due = last.is_some_and(|t| t.elapsed() >= Duration::from_millis(250))
                    || first.is_some_and(|t| t.elapsed() >= Duration::from_secs(2));
                if !full && !due && tick.elapsed() < interval {
                    continue;
                }
                // Never wait on session state while shutdown joins this worker.
                let Ok(mut guard) = shared.try_lock() else {
                    continue;
                };
                if transitioning.load(Ordering::Acquire) || s.load(Ordering::Acquire) {
                    continue;
                }
                let Some(engine) = guard.as_mut() else { break };
                if engine.session.session_id != session_id {
                    break;
                }
                if engine.fixture_mode {
                    paths.clear();
                    raw = 0;
                    first = None;
                    last = None;
                    tick = Instant::now();
                    lost.store(false, Ordering::Release);
                    continue;
                }
                let reason;
                let mut changed = vec![];
                if lost.swap(false, Ordering::AcqRel) {
                    reason = "loss-full-scan";
                    if let Err(e) = engine.full(reason) {
                        engine.snapshot.issues.push(crate::models::Issue {
                            code: e.code,
                            path: e.path.unwrap_or_default(),
                            message: e.message,
                        });
                    }
                    changed = engine
                        .snapshot
                        .nodes
                        .iter()
                        .map(|n| n.node.node_id.clone())
                        .collect();
                    paths.clear();
                    raw = 0;
                    first = None;
                    last = None;
                } else if due {
                    reason = "events";
                    paths.sort();
                    paths.dedup();
                    match engine.reconcile(&paths, raw) {
                        Ok(v) => changed = v,
                        Err(e) => engine.snapshot.issues.push(crate::models::Issue {
                            code: e.code,
                            path: e.path.unwrap_or_default(),
                            message: e.message,
                        }),
                    };
                    paths.clear();
                    raw = 0;
                    first = None;
                    last = None;
                } else {
                    reason = "light";
                    let _ = engine.light();
                    tick = Instant::now();
                }
                if reason != "light" {
                    engine.project_index();
                }
                let update = SyncUpdate {
                    session_id: session_id.clone(),
                    snapshot: engine.snapshot(),
                    reason: reason.into(),
                    changed_node_ids: changed,
                };
                drop(guard);
                publish(update);
            }
        });
        Self {
            _watcher: watcher,
            lost: signal,
            stop,
            thread: Some(handle),
        }
    }
}
impl Drop for Monitor {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}
