//! Machine-local Workspace registrations. Business files are only inspected.
use crate::{
    error::{AppError, AppResult},
    models::{Snapshot, Workspace},
    storage::{self, WorkspaceSession},
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, OpenOptions},
    io::ErrorKind,
    path::{Component, Path, PathBuf},
};
use uuid::Uuid;

const FILE_NAME: &str = "workspace-registry.json";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Registration {
    workspace_id: Uuid,
    workspace_name: String,
    root_path: PathBuf,
    last_opened_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LibraryEntry {
    #[serde(flatten)]
    registration: Registration,
    availability: Availability,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Availability {
    Available,
    Missing,
    IdentityChanged,
    Unavailable,
}

impl LibraryEntry {
    fn available(registration: Registration) -> Self {
        Self {
            registration,
            availability: Availability::Available,
        }
    }

    fn inspect(registration: Registration) -> Self {
        let availability = match WorkspaceSession::open(&registration.root_path) {
            Ok(session) if session.workspace_id != registration.workspace_id => {
                Availability::IdentityChanged
            }
            Ok(_) => Availability::Available,
            Err(error) if error.code == "NOT_FOUND_CONFIRMED" => Availability::Missing,
            Err(_) => Availability::Unavailable,
        };
        Self {
            registration,
            availability,
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Registry {
    schema_version: u32,
    registrations: Vec<Registration>,
}

pub(crate) fn config_file(default_dir: &Path) -> AppResult<PathBuf> {
    let directory = std::env::var_os("KG_LOCAL_CONFIG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| default_dir.to_owned());
    if !directory.is_absolute()
        || directory
            .components()
            .any(|part| matches!(part, Component::ParentDir))
    {
        return Err(AppError::new(
            "REGISTRY_PATH",
            "本机登记目录必须是固定的绝对路径",
            Some(&directory),
        ));
    }
    require_local_disk(&directory)?;
    Ok(directory.join(FILE_NAME))
}

fn require_local_disk(directory: &Path) -> AppResult<()> {
    #[cfg(windows)]
    if !matches!(directory.components().next(), Some(Component::Prefix(prefix))
        if matches!(prefix.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)))
    {
        return Err(AppError::new(
            "REGISTRY_PATH",
            "本机登记目录必须位于本地磁盘",
            Some(directory),
        ));
    }
    #[cfg(not(windows))]
    let _ = directory;
    Ok(())
}

/// Resolve the nearest existing directory before creating any missing config
/// directories. A junction into a Workspace cannot turn local config into a
/// library write.
fn safe_path(requested: &Path, create: bool) -> AppResult<PathBuf> {
    let directory = requested
        .parent()
        .expect("registry is stored in a directory");
    let mut missing = Vec::new();
    for ancestor in directory.ancestors() {
        match fs::canonicalize(ancestor) {
            Ok(mut current) if current.is_dir() => {
                require_local_disk(&current)?;
                storage::check_creation_ownership(&current)?;
                for name in missing.into_iter().rev() {
                    current.push(name);
                    if create {
                        match fs::create_dir(&current) {
                            Ok(()) => {}
                            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
                            Err(error) => return Err(AppError::io(error, &current)),
                        }
                        current = fs::canonicalize(&current)
                            .map_err(|error| AppError::io(error, &current))?;
                        require_local_disk(&current)?;
                        storage::check_creation_ownership(&current)?;
                    }
                }
                return Ok(current.join(FILE_NAME));
            }
            Ok(_) => {
                return Err(AppError::new(
                    "REGISTRY_PATH",
                    "本机登记目录被非目录对象占用",
                    Some(ancestor),
                ))
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                if let Some(name) = ancestor.file_name() {
                    missing.push(name);
                }
            }
            Err(error) => return Err(AppError::io(error, ancestor)),
        }
    }
    Err(AppError::new(
        "REGISTRY_PATH",
        "本机登记目录不可用",
        Some(directory),
    ))
}

fn ensure_regular_file(path: &Path) -> AppResult<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if !meta.is_file() || storage::is_reparse(path)? => Err(AppError::new(
            "REGISTRY_PATH",
            "本机登记配置必须使用普通文件",
            Some(path),
        )),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(AppError::io(error, path)),
    }
}

fn load(path: &Path) -> AppResult<Registry> {
    ensure_regular_file(path)?;
    let data = match fs::read(path) {
        Ok(data) => data,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Ok(Registry {
                schema_version: 1,
                registrations: Vec::new(),
            })
        }
        Err(error) => return Err(AppError::io(error, path)),
    };
    serde_json::from_slice::<Registry>(&data)
        .ok()
        .filter(|registry| registry.schema_version == 1)
        .ok_or_else(|| {
            AppError::new(
                "REGISTRY_FORMAT",
                "本机登记配置无法读取，已保留原件",
                Some(path),
            )
        })
}

fn acquire(path: &Path) -> AppResult<File> {
    let lock_path = path.with_extension("lock");
    ensure_regular_file(&lock_path)?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|error| AppError::io(error, &lock_path))?;
    // File::lock coordinates only the machine-local config, separately from
    // Workspace leases. Dropping the handle releases it if a process exits.
    lock.lock()
        .map_err(|error| AppError::io(error, &lock_path))?;
    Ok(lock)
}

fn update<T>(
    requested: &Path,
    apply: impl FnOnce(&mut Vec<Registration>) -> (T, bool),
) -> AppResult<T> {
    let path = safe_path(requested, true)?;
    let _lock = acquire(&path)?;
    let mut registry = load(&path)?;
    let (result, changed) = apply(&mut registry.registrations);
    if changed {
        let temporary = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
        let outcome = storage::write_new(&temporary, &registry).and_then(|()| {
            fs::rename(&temporary, &path).map_err(|error| AppError::io(error, &path))
        });
        if outcome.is_err() {
            let _ = fs::remove_file(&temporary);
        }
        outcome?;
    }
    Ok(result)
}

fn upsert(requested: &Path, mut record: Registration) -> AppResult<LibraryEntry> {
    update(requested, |registrations| {
        if let Some(old) = registrations
            .iter_mut()
            .find(|old| old.root_path == record.root_path)
        {
            if old.workspace_id == record.workspace_id && record.last_opened_at.is_none() {
                record.last_opened_at = old.last_opened_at;
            }
            *old = record.clone();
        } else {
            registrations.push(record.clone());
        }
        (LibraryEntry::available(record), true)
    })
}

pub(crate) fn list(config_file: &Path) -> AppResult<Vec<LibraryEntry>> {
    let mut registrations = load(&safe_path(config_file, false)?)?.registrations;
    registrations.sort_by(|left, right| {
        right
            .last_opened_at
            .cmp(&left.last_opened_at)
            .then_with(|| left.workspace_name.cmp(&right.workspace_name))
            .then_with(|| left.root_path.cmp(&right.root_path))
    });
    Ok(registrations
        .into_iter()
        .map(LibraryEntry::inspect)
        .collect())
}

pub(crate) fn remember(config_file: &Path, snapshot: &Snapshot) -> AppResult<LibraryEntry> {
    upsert(
        config_file,
        Registration {
            workspace_id: Uuid::parse_str(&snapshot.workspace.workspace_id)
                .map_err(|_| AppError::new("FORMAT_INVALID", "知识库标识不可登记", None))?,
            workspace_name: snapshot.workspace.workspace_name.clone(),
            root_path: PathBuf::from(&snapshot.root_path),
            last_opened_at: Some(Utc::now()),
        },
    )
}

pub(crate) fn register(config_file: &Path, root: &Path) -> AppResult<LibraryEntry> {
    let session = WorkspaceSession::open(root)?;
    let workspace_file = session.root.join("workspace.json");
    let workspace: Workspace = storage::read_json(&workspace_file, "Workspace")?;
    if Uuid::parse_str(&workspace.workspace_id).ok() != Some(session.workspace_id) {
        return Err(AppError::new(
            "PATH_CHANGED",
            "登记时知识库身份已变化，请重新选择",
            Some(&workspace_file),
        ));
    }
    upsert(
        config_file,
        Registration {
            workspace_id: session.workspace_id,
            workspace_name: workspace.workspace_name,
            root_path: session.root,
            last_opened_at: None,
        },
    )
}

pub(crate) fn forget(config_file: &Path, root: &Path) -> AppResult<()> {
    let canonical = fs::canonicalize(root).ok();
    update(config_file, |registrations| {
        let before = registrations.len();
        registrations.retain(|registration| {
            registration.root_path != root && canonical.as_ref() != Some(&registration.root_path)
        });
        ((), registrations.len() != before)
    })
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("kg-local-registry-{}", Uuid::new_v4()));
            fs::create_dir(&root).unwrap();
            Self(root)
        }

        fn path(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn registrations_keep_paths_separate_sort_recency_and_forget_without_deleting() {
        let fixture = Fixture::new();
        let config = fixture.path("profile").join(FILE_NAME);
        let original = WorkspaceSession::create(&fixture.path("原库"), "原库").unwrap();
        let copy = fixture.path("整库副本");
        fs::create_dir(&copy).unwrap();
        fs::copy(
            original.root.join("workspace.json"),
            copy.join("workspace.json"),
        )
        .unwrap();

        assert!(list(&config).unwrap().is_empty());
        assert!(!config.parent().unwrap().exists());
        register(&config, &copy).unwrap();
        remember(&config, &original.scan().unwrap()).unwrap();
        let entries = list(&config).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].registration.root_path, original.root);
        assert!(entries[0].registration.last_opened_at.is_some());
        assert!(entries[1].registration.last_opened_at.is_none());
        assert_eq!(
            entries[0].registration.workspace_id,
            entries[1].registration.workspace_id
        );

        forget(&config, &entries[1].registration.root_path).unwrap();
        assert_eq!(list(&config).unwrap().len(), 1);
        assert!(copy.join("workspace.json").is_file());
        fs::rename(&original.root, fixture.path("已迁移")).unwrap();
        assert_eq!(
            list(&config).unwrap()[0].availability,
            Availability::Missing
        );
    }

    #[test]
    fn config_cannot_be_created_below_a_workspace_even_when_directories_are_missing() {
        let fixture = Fixture::new();
        let workspace = WorkspaceSession::create(&fixture.path("受保护"), "受保护").unwrap();
        let config = workspace
            .root
            .join(".kg/drafts/profile/details")
            .join(FILE_NAME);
        let error = register(&config, &workspace.root).unwrap_err();
        assert_eq!(error.code, "WORKSPACE_NESTED");
        assert!(!workspace.root.join(".kg/drafts/profile").exists());
    }

    #[test]
    fn concurrent_registrations_preserve_both_records() {
        let fixture = Fixture::new();
        let config = fixture.path("profile").join(FILE_NAME);
        let first = WorkspaceSession::create(&fixture.path("first"), "first").unwrap();
        let second = WorkspaceSession::create(&fixture.path("second"), "second").unwrap();
        std::thread::scope(|scope| {
            scope.spawn(|| register(&config, &first.root).unwrap());
            scope.spawn(|| register(&config, &second.root).unwrap());
        });
        assert_eq!(list(&config).unwrap().len(), 2);
    }
}
