//! Rebuildable SQLite index. Stage one projects nodes and resources into the six-table schema.
use crate::{
    error::{AppError, AppResult},
    models::NodeKind,
    storage::{self, WorkspaceSession},
    sync::SyncEngine,
};
use serde::Serialize;
use std::{
    io::Read,
    path::{Path, PathBuf},
};

pub(crate) const PATH: &str = ".kg/index.sqlite";
const BUSY_MS: i32 = 1000;
const APPLICATION_ID: i64 = i32::from_be_bytes(*b"KGT1") as i64;
const INDEX_VERSION: i64 = 2;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Access {
    ReadOnly,
    ReadWrite,
    Create,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IndexStatus {
    node_count: i64,
    pub(crate) resource_count: i64,
    read_only: bool,
    query_only: bool,
    busy_timeout_ms: i32,
}

impl SyncEngine {
    pub(crate) fn refresh_index(&mut self, force: bool) -> AppResult<()> {
        self.authorize(None)?;
        let key = self.index_key();
        if !force && self.index_projection.as_ref() == Some(&key) {
            return Ok(());
        }
        rebuild(self)?;
        self.index_projection = Some(key);
        Ok(())
    }

    pub(crate) fn update_index_metadata(
        &mut self,
        updates: &[(String, f64, String)],
    ) -> AppResult<()> {
        self.authorize(None)?;
        if updates.is_empty() {
            return Ok(());
        }
        if self.index_projection.is_none() {
            return self.refresh_index(false);
        }
        if try_patch_nodes_metadata(self, updates)? {
            self.index_projection = Some(self.index_key());
            return Ok(());
        }
        self.refresh_index(false)
    }
}

fn database(session: &WorkspaceSession, writer: bool) -> AppResult<(PathBuf, Access)> {
    let path = session.root.join(PATH);
    let parent = path.parent().expect("internal database has a parent");
    if storage::is_reparse(parent)? || !parent.is_dir() {
        return Err(unavailable("索引目录不可用", &path));
    }
    let access = match std::fs::symlink_metadata(&path) {
        Ok(_) => {
            if storage::is_reparse(&path)? || !path.is_file() {
                return Err(unavailable("索引不是可读取的普通文件", &path));
            }
            // Guard against opening a WAL database with SQLite's optional sidecar creation.
            let mut header = [0; 20];
            std::fs::File::open(&path)
                .and_then(|mut file| file.read_exact(&mut header))
                .map_err(|e| unavailable(e.to_string(), &path))?;
            if &header[..16] != b"SQLite format 3\0" || header[18..20] != [1, 1] {
                return Err(unavailable("索引文件损坏或使用了非回滚日志格式", &path));
            }
            if writer {
                Access::ReadWrite
            } else {
                Access::ReadOnly
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && writer => Access::Create,
        Err(e) => return Err(unavailable(e.to_string(), &path)),
    };
    Ok((path, access))
}

fn unavailable(message: impl Into<String>, path: &Path) -> AppError {
    AppError::new("INDEX_UNAVAILABLE", message, Some(path))
}

pub(crate) fn status(session: &WorkspaceSession) -> AppResult<IndexStatus> {
    let (path, access) = database(session, false)?;
    let connection = sqlite::Connection::open(&path, access)?;
    // The version and both counts must refer to one committed snapshot.
    connection.exec("BEGIN;")?;
    verify_projection(&connection, &path, access)?;
    let status = IndexStatus {
        node_count: connection.scalar("SELECT count(*) FROM nodes_index")?,
        resource_count: connection.scalar("SELECT count(*) FROM resources_index")?,
        read_only: connection.read_only(),
        query_only: connection.scalar("PRAGMA query_only")? == 1,
        busy_timeout_ms: connection.scalar("PRAGMA busy_timeout")? as i32,
    };
    connection.exec("COMMIT;")?;
    Ok(status)
}

const BASE_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS nodes_index (
  node_id TEXT PRIMARY KEY, node_kind TEXT NOT NULL CHECK(node_kind IN ('category','topic')),
  parent_id TEXT REFERENCES nodes_index(node_id), title TEXT NOT NULL,
  relative_path TEXT NOT NULL, path_key TEXT NOT NULL UNIQUE, sort_order REAL NOT NULL,
  metadata_hash TEXT NOT NULL, content_hash TEXT, availability TEXT NOT NULL,
  scan_generation INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS nodes_parent_sort ON nodes_index(parent_id, sort_order, title);
CREATE TABLE IF NOT EXISTS resources_index (
  node_id TEXT NOT NULL REFERENCES nodes_index(node_id) ON DELETE CASCADE,
  resource_id TEXT NOT NULL, resource_type TEXT NOT NULL, display_name TEXT NOT NULL,
  relative_path TEXT, url TEXT, size_bytes INTEGER, modified_at TEXT, availability TEXT NOT NULL,
  PRIMARY KEY(node_id, resource_id)
);
CREATE INDEX IF NOT EXISTS resources_name ON resources_index(display_name);
"#;

const STAGE_ONE_SCHEMA: &str = r#"
CREATE TABLE tags (
  tag_id INTEGER PRIMARY KEY,
  tag_name TEXT NOT NULL UNIQUE
);
CREATE TABLE node_tags (
  node_id TEXT NOT NULL REFERENCES nodes_index(node_id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(tag_id) ON DELETE CASCADE,
  PRIMARY KEY(node_id, tag_id)
);
CREATE VIRTUAL TABLE search_fts USING fts5(
  node_id UNINDEXED,
  resource_id UNINDEXED,
  entity_type UNINDEXED,
  title,
  content,
  tags,
  raw_title UNINDEXED,
  raw_content UNINDEXED,
  source_hash UNINDEXED,
  tokenize='unicode61'
);
CREATE TABLE recent_items (
  node_id TEXT PRIMARY KEY REFERENCES nodes_index(node_id) ON DELETE CASCADE,
  access_time TEXT NOT NULL
);
"#;

// FTS5 owns these five internal tables. Recognize their actual definitions,
// not an unrestricted search_fts_* prefix that could hide an unrelated table.
const FTS5_SHADOW_SCHEMA: &str = r#"
CREATE TABLE 'search_fts_data'(id INTEGER PRIMARY KEY, block BLOB);
CREATE TABLE 'search_fts_idx'(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID;
CREATE TABLE 'search_fts_content'(id INTEGER PRIMARY KEY, c0, c1, c2, c3, c4, c5, c6, c7, c8);
CREATE TABLE 'search_fts_docsize'(id INTEGER PRIMARY KEY, sz BLOB);
CREATE TABLE 'search_fts_config'(k PRIMARY KEY, v) WITHOUT ROWID;
"#;

/// Return whether Writer should initialize or upgrade this projection.
/// V06/D1-02 used an unstamped two-table layout. D1-03 stamped it as version 1.
fn verify_projection(
    connection: &sqlite::Connection<'_>,
    path: &Path,
    access: Access,
) -> AppResult<bool> {
    let id = connection.scalar("PRAGMA application_id")?;
    let version = connection.scalar("PRAGMA user_version")?;
    let legacy = match (id, version) {
        (0, 0) | (APPLICATION_ID, 1) => true,
        (APPLICATION_ID, INDEX_VERSION) => false,
        _ => {
            return Err(unavailable(
                format!("索引应用标识或版本不兼容 ({id}, {version})"),
                path,
            ))
        }
    };
    let objects = connection
        .scalar("SELECT count(*) FROM sqlite_master WHERE substr(name, 1, 7) <> 'sqlite_'")?;
    if access == Access::Create && (id, version) == (0, 0) && objects == 0 {
        return Ok(true);
    }
    let mut definitions = schema_definitions(BASE_SCHEMA).collect::<Vec<_>>();
    if !legacy {
        definitions.extend(schema_definitions(STAGE_ONE_SCHEMA));
        definitions.extend(schema_definitions(FTS5_SHADOW_SCHEMA));
    }
    let matching = connection.scalar(&format!(
        "SELECT count(*) FROM sqlite_master WHERE sql IN ({})",
        definitions.join(",")
    ))?;
    if matching != definitions.len() as i64 || objects != matching {
        return Err(unavailable("索引投影结构不兼容", path));
    }
    Ok(legacy)
}

fn schema_definitions(schema: &str) -> impl Iterator<Item = String> + '_ {
    schema
        .split(';')
        .map(str::trim)
        .filter(|line| !line.is_empty())
        // SQLite stores the declaration without IF NOT EXISTS.
        .map(|line| literal(&line.replacen(" IF NOT EXISTS ", " ", 1)))
}

fn verify_existing_before_write(path: &Path) -> AppResult<()> {
    // An existing unknown or hot index must not be implicitly repaired by a
    // read-write open. Verify again inside BEGIN IMMEDIATE before changing it.
    let connection = sqlite::Connection::open(path, Access::ReadOnly)?;
    connection.exec("BEGIN;")?;
    verify_projection(&connection, path, Access::ReadOnly)?;
    connection.exec("COMMIT;")
}

fn initialize_projection(connection: &sqlite::Connection<'_>) -> AppResult<()> {
    connection.exec(BASE_SCHEMA)?;
    connection.exec(STAGE_ONE_SCHEMA)?;
    connection.exec(&format!(
        "PRAGMA application_id={APPLICATION_ID}; PRAGMA user_version={INDEX_VERSION};"
    ))
}

fn literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}
fn nullable(value: Option<&str>) -> String {
    value.map(literal).unwrap_or_else(|| "NULL".into())
}

fn try_patch_nodes_metadata(
    engine: &SyncEngine,
    updates: &[(String, f64, String)],
) -> AppResult<bool> {
    let (path, access) = database(&engine.session, true)?;
    if access != Access::ReadWrite {
        return Ok(false);
    }
    verify_existing_before_write(&path)?;
    let connection = sqlite::Connection::open(&path, Access::ReadWrite)?;
    connection.exec("BEGIN IMMEDIATE;")?;
    let legacy = match verify_projection(&connection, &path, Access::ReadWrite) {
        Ok(legacy) => legacy,
        Err(err) => {
            let _ = connection.exec("ROLLBACK;");
            return Err(err);
        }
    };
    if legacy {
        let _ = connection.exec("ROLLBACK;");
        return Ok(false);
    }
    let id_list = updates
        .iter()
        .map(|(id, _, _)| literal(id))
        .collect::<Vec<_>>()
        .join(",");
    let matched = match connection.scalar(&format!(
        "SELECT count(*) FROM nodes_index WHERE node_id IN ({id_list});"
    )) {
        Ok(count) => count,
        Err(err) => {
            let _ = connection.exec("ROLLBACK;");
            return Err(err);
        }
    };
    if matched != updates.len() as i64 {
        let _ = connection.exec("ROLLBACK;");
        return Ok(false);
    }
    use std::fmt::Write;
    let mut sql = String::new();
    for (id, sort_order, metadata_hash) in updates {
        writeln!(
            sql,
            "UPDATE nodes_index SET sort_order={}, metadata_hash={}, scan_generation={} WHERE node_id={};",
            sort_order,
            literal(metadata_hash),
            engine.snapshot.epoch,
            literal(id)
        )
        .expect("String formatting");
    }
    sql.push_str("COMMIT;");
    if let Err(err) = connection.exec(&sql) {
        let _ = connection.exec("ROLLBACK;");
        return Err(err);
    }
    Ok(true)
}

fn rebuild(engine: &SyncEngine) -> AppResult<()> {
    let session = &engine.session;
    let (path, access) = database(session, true)?;
    if access == Access::ReadWrite {
        verify_existing_before_write(&path)?;
    }
    let mut nodes: Vec<_> = engine
        .snapshot
        .nodes
        .iter()
        .filter(|node| {
            node.availability == "available"
                && engine.check_managed(Some(&node.node.node_id)).is_ok()
        })
        .collect();
    nodes.sort_by_key(|node| node.relative_path.matches('/').count());
    let ids: std::collections::HashSet<_> = nodes
        .iter()
        .map(|node| node.node.node_id.as_str())
        .collect();
    let mut sql = String::from(
        "PRAGMA defer_foreign_keys=ON; DELETE FROM resources_index; DELETE FROM nodes_index;\n",
    );
    use std::fmt::Write;
    for node in nodes {
        let id = &node.node.node_id;
        let kind = match node.node.node_kind {
            NodeKind::Category => "'category'",
            NodeKind::Topic => "'topic'",
        };
        let parent = node.parent_id.as_deref().filter(|p| ids.contains(p));
        writeln!(
            sql,
            "INSERT INTO nodes_index VALUES ({},{kind},{},{},{},{},{},{},NULL,'available',{});",
            literal(id),
            nullable(parent),
            literal(&node.node.title),
            literal(&node.relative_path),
            literal(&node.relative_path.to_lowercase()),
            node.node.sort_order,
            literal(engine.metadata_hash(id)),
            engine.snapshot.epoch
        )
        .expect("String formatting");
        if let Ok(manifest) = session.list_resources(id) {
            for resource in manifest.manifest.resources {
                writeln!(
                    sql,
                    "INSERT INTO resources_index VALUES ({},{},{},{},{},{},NULL,NULL,'available');",
                    literal(id),
                    literal(&resource.resource_id.to_ascii_lowercase()),
                    literal(&resource.resource_type),
                    literal(&resource.display_name),
                    nullable(resource.relative_path.as_deref()),
                    nullable(resource.url.as_deref())
                )
                .expect("String formatting");
            }
        }
    }
    let connection = sqlite::Connection::open(&path, access)?;
    connection.exec("BEGIN IMMEDIATE;")?;
    if verify_projection(&connection, &path, access)? {
        initialize_projection(&connection)?;
        verify_projection(&connection, &path, Access::ReadOnly)?;
    }
    sql.push_str("COMMIT;");
    connection.exec(&sql)
}

#[cfg(windows)]
mod sqlite {
    use super::*;
    use std::{
        ffi::{c_char, c_int, c_void, CStr, CString},
        ptr,
    };

    #[link(name = "winsqlite3")]
    extern "C" {
        fn sqlite3_open_v2(
            name: *const c_char,
            db: *mut *mut c_void,
            flags: c_int,
            vfs: *const c_char,
        ) -> c_int;
        fn sqlite3_close(db: *mut c_void) -> c_int;
        fn sqlite3_errmsg(db: *mut c_void) -> *const c_char;
        fn sqlite3_extended_errcode(db: *mut c_void) -> c_int;
        fn sqlite3_busy_timeout(db: *mut c_void, ms: c_int) -> c_int;
        fn sqlite3_db_readonly(db: *mut c_void, name: *const c_char) -> c_int;
        fn sqlite3_exec(
            db: *mut c_void,
            sql: *const c_char,
            callback: Option<
                unsafe extern "C" fn(
                    *mut c_void,
                    c_int,
                    *mut *mut c_char,
                    *mut *mut c_char,
                ) -> c_int,
            >,
            data: *mut c_void,
            error: *mut *mut c_char,
        ) -> c_int;
    }
    const OPEN_READONLY: i32 = 1;
    const OPEN_READWRITE: i32 = 2;
    const OPEN_CREATE: i32 = 4;
    const OPEN_URI: i32 = 0x40;

    fn read_only_uri(path: &str) -> String {
        use std::fmt::Write;
        let mut filename = String::from("file:");
        // Preserve verbatim Windows paths, including the \\?\ prefix, through URI decoding.
        for byte in path.bytes() {
            if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
                filename.push(char::from(byte));
            } else {
                write!(filename, "%{byte:02X}").expect("String formatting");
            }
        }
        filename.push_str("?mode=ro");
        filename
    }

    pub(super) struct Connection<'a> {
        handle: *mut c_void,
        path: &'a Path,
    }

    impl<'a> Connection<'a> {
        pub(super) fn open(path: &'a Path, access: Access) -> AppResult<Self> {
            let name = path
                .to_str()
                .ok_or_else(|| unavailable("索引路径无法编码为 UTF-8", path))?;
            let uri;
            let (filename, flags) = match access {
                Access::ReadOnly => {
                    uri = read_only_uri(name);
                    (uri.as_str(), OPEN_READONLY | OPEN_URI)
                }
                Access::ReadWrite => (name, OPEN_READWRITE),
                Access::Create => (name, OPEN_READWRITE | OPEN_CREATE),
            };
            let filename =
                CString::new(filename).map_err(|_| unavailable("索引路径含有无效空字符", path))?;
            let mut handle = ptr::null_mut();
            let code =
                unsafe { sqlite3_open_v2(filename.as_ptr(), &mut handle, flags, ptr::null()) };
            if handle.is_null() {
                return Err(unavailable(format!("SQLite 打开失败 ({code})"), path));
            }
            let connection = Self { handle, path };
            connection.check(code)?;
            connection.check(unsafe { sqlite3_busy_timeout(handle, BUSY_MS) })?;
            if connection.read_only() != (access == Access::ReadOnly) {
                return Err(unavailable("实际连接权限与请求不一致", path));
            }
            if access == Access::ReadOnly {
                connection.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")?;
            } else {
                connection.exec("PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;")?;
            }
            Ok(connection)
        }

        pub(super) fn read_only(&self) -> bool {
            unsafe { sqlite3_db_readonly(self.handle, c"main".as_ptr()) == 1 }
        }

        fn check(&self, code: i32) -> AppResult<()> {
            if code == 0 {
                return Ok(());
            }
            let text = unsafe { CStr::from_ptr(sqlite3_errmsg(self.handle)) }.to_string_lossy();
            let busy = matches!(code & 255, 5 | 6);
            let mut error = if busy {
                AppError::new("INDEX_BUSY", text, Some(self.path))
            } else {
                unavailable(text, self.path)
            };
            error.retryable = busy;
            error.details["sqliteCode"] = serde_json::json!(code);
            error.details["sqliteExtendedCode"] =
                serde_json::json!(unsafe { sqlite3_extended_errcode(self.handle) });
            Err(error)
        }

        fn run(&self, sql: &str, result: Option<&mut i64>) -> AppResult<()> {
            let sql =
                CString::new(sql).map_err(|_| unavailable("索引输入包含无效空字符", self.path))?;
            unsafe extern "C" fn integer(
                data: *mut c_void,
                count: c_int,
                values: *mut *mut c_char,
                _: *mut *mut c_char,
            ) -> c_int {
                if count != 1 || (*values).is_null() {
                    return 1;
                }
                let value = CStr::from_ptr(*values)
                    .to_str()
                    .ok()
                    .and_then(|text| text.parse::<i64>().ok());
                match value {
                    Some(value) => {
                        *data.cast::<i64>() = value;
                        0
                    }
                    None => 1,
                }
            }
            let (callback, data): (Option<unsafe extern "C" fn(_, _, _, _) -> _>, _) = match result
            {
                Some(value) => (Some(integer), (value as *mut i64).cast()),
                None => (None, ptr::null_mut()),
            };
            self.check(unsafe {
                sqlite3_exec(self.handle, sql.as_ptr(), callback, data, ptr::null_mut())
            })
        }

        pub(super) fn exec(&self, sql: &str) -> AppResult<()> {
            self.run(sql, None)
        }
        pub(super) fn scalar(&self, sql: &str) -> AppResult<i64> {
            let mut value = 0;
            self.run(sql, Some(&mut value))?;
            Ok(value)
        }
    }

    impl Drop for Connection<'_> {
        fn drop(&mut self) {
            unsafe {
                sqlite3_close(self.handle);
            }
        }
    }
}

#[cfg(not(windows))]
mod sqlite {
    use super::*;
    pub(super) struct Connection<'a>(std::marker::PhantomData<&'a Path>);
    impl<'a> Connection<'a> {
        pub(super) fn open(path: &'a Path, _: Access) -> AppResult<Self> {
            Err(unavailable("当前平台没有 Windows SQLite", path))
        }
        pub(super) fn read_only(&self) -> bool {
            true
        }
        pub(super) fn exec(&self, _: &str) -> AppResult<()> {
            unreachable!()
        }
        pub(super) fn scalar(&self, _: &str) -> AppResult<i64> {
            unreachable!()
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::fs;
    use uuid::Uuid;

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("kg-index-stage-one-{}", Uuid::new_v4()));
            fs::create_dir(&root).unwrap();
            Self(root)
        }

        fn index(&self) -> PathBuf {
            self.0.join("Index 中文 # 100%.sqlite")
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_file(self.index());
            let _ = fs::remove_dir(&self.0);
        }
    }

    #[test]
    fn new_schema_has_six_empty_projections_and_recognized_fts5_shadows() {
        let fixture = Fixture::new();
        let path = fixture.index();
        let writer = sqlite::Connection::open(&path, Access::Create).unwrap();
        writer.exec("BEGIN IMMEDIATE;").unwrap();
        assert!(verify_projection(&writer, &path, Access::Create).unwrap());
        initialize_projection(&writer).unwrap();
        assert!(!verify_projection(&writer, &path, Access::ReadOnly).unwrap());
        writer.exec("COMMIT;").unwrap();
        drop(writer);

        let before = fs::read(&path).unwrap();
        let reader = sqlite::Connection::open(&path, Access::ReadOnly).unwrap();
        assert!(reader.read_only());
        for table in [
            "nodes_index",
            "resources_index",
            "tags",
            "node_tags",
            "search_fts",
            "recent_items",
        ] {
            assert_eq!(
                reader
                    .scalar(&format!("SELECT count(*) FROM {table}"))
                    .unwrap(),
                0
            );
        }
        assert_eq!(
            reader.scalar("PRAGMA application_id").unwrap(),
            APPLICATION_ID
        );
        assert_eq!(reader.scalar("PRAGMA user_version").unwrap(), 2);
        assert!(reader.exec("CREATE TABLE should_not_exist(x);").is_err());
        drop(reader);
        assert_eq!(fs::read(&path).unwrap(), before);
    }

    #[test]
    fn only_the_known_legacy_schema_can_be_upgraded() {
        for (id, version) in [(0, 0), (APPLICATION_ID, 1)] {
            let fixture = Fixture::new();
            let path = fixture.index();
            let writer = sqlite::Connection::open(&path, Access::Create).unwrap();
            writer.exec(BASE_SCHEMA).unwrap();
            writer
                .exec(&format!(
                    "PRAGMA application_id={id}; PRAGMA user_version={version};"
                ))
                .unwrap();
            drop(writer);

            let before = fs::read(&path).unwrap();
            verify_existing_before_write(&path).unwrap();
            assert_eq!(fs::read(&path).unwrap(), before);
            let writer = sqlite::Connection::open(&path, Access::ReadWrite).unwrap();
            writer.exec("BEGIN IMMEDIATE;").unwrap();
            assert!(verify_projection(&writer, &path, Access::ReadWrite).unwrap());
            initialize_projection(&writer).unwrap();
            writer.exec("COMMIT;").unwrap();
            drop(writer);

            let reader = sqlite::Connection::open(&path, Access::ReadOnly).unwrap();
            assert!(!verify_projection(&reader, &path, Access::ReadOnly).unwrap());
            assert_eq!(reader.scalar("PRAGMA user_version").unwrap(), 2);
        }
    }

    #[test]
    fn unrelated_v0_schema_and_extra_shadow_named_tables_are_not_adopted() {
        let fixture = Fixture::new();
        let path = fixture.index();
        let writer = sqlite::Connection::open(&path, Access::Create).unwrap();
        writer.exec("CREATE TABLE unrelated(data);").unwrap();
        drop(writer);
        let unrelated = fs::read(&path).unwrap();
        assert_eq!(
            verify_existing_before_write(&path).unwrap_err().code,
            "INDEX_UNAVAILABLE"
        );
        assert_eq!(fs::read(&path).unwrap(), unrelated);

        let fixture = Fixture::new();
        let path = fixture.index();
        let writer = sqlite::Connection::open(&path, Access::Create).unwrap();
        initialize_projection(&writer).unwrap();
        writer.exec("CREATE TABLE search_fts_extra(data);").unwrap();
        drop(writer);
        let unknown = fs::read(&path).unwrap();
        assert_eq!(
            verify_existing_before_write(&path).unwrap_err().code,
            "INDEX_UNAVAILABLE"
        );
        assert_eq!(fs::read(&path).unwrap(), unknown);
    }
}
