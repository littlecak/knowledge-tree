"""D1-03 runtime probes through the SQLite C ABI on Windows x64.

All databases are created under a fresh temporary directory. The output JSON
records raw SQLite codes; it does not substitute for the app's Rust IPC checks.
"""
import argparse
from contextlib import contextmanager
import ctypes as c
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile
import time
import traceback
import winreg

OPEN_READONLY = 0x01
OPEN_READWRITE = 0x02
OPEN_CREATE = 0x04
OPEN_URI = 0x40
BUSY_MS = 1000
SQLITE_BUSY = 5
SQLITE_READONLY_ROLLBACK = 776
JOURNAL_MAGIC = bytes.fromhex("d9d505f920a163d7")
TRANSIENT = c.c_void_p(-1)


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def inventory(directory):
    entries = []
    for path in [directory, *sorted(directory.rglob("*"))]:
        stat = path.stat()
        entry = {"path": path.relative_to(directory).as_posix(),
                 "kind": "directory" if path.is_dir() else "file",
                 "size": stat.st_size, "mtimeNs": stat.st_mtime_ns}
        if path.is_file():
            entry["sha256"] = sha256(path)
        entries.append(entry)
    return entries


def unchanged(directory, before):
    after = inventory(directory)
    assert after == before, (before, after)
    return {"before": before, "after": after}


class SQLiteError(RuntimeError):
    def __init__(self, primary, extended, message):
        super().__init__(message)
        self.primary = primary
        self.extended = extended

    def result(self):
        return {"primaryCode": self.primary, "extendedCode": self.extended,
                "message": str(self)}


class SQLite:
    def __init__(self, dll):
        self.dll = c.CDLL(str(dll))
        pointer = c.c_void_p
        int_ = c.c_int
        text = c.c_char_p
        for name, result, args in (
            ("libversion", text, []),
            ("sourceid", text, []),
            ("compileoption_get", text, [int_]),
            ("compileoption_used", int_, [text]),
            ("open_v2", int_, [text, c.POINTER(pointer), int_, text]),
            ("close", int_, [pointer]),
            ("errmsg", text, [pointer]),
            ("extended_errcode", int_, [pointer]),
            ("busy_timeout", int_, [pointer, int_]),
            ("db_readonly", int_, [pointer, text]),
            ("get_autocommit", int_, [pointer]),
            ("exec", int_, [pointer, text, pointer, pointer, pointer]),
            ("prepare_v2", int_, [pointer, text, int_, c.POINTER(pointer), pointer]),
            ("bind_text", int_, [pointer, int_, text, int_, pointer]),
            ("step", int_, [pointer]),
            ("column_count", int_, [pointer]),
            ("column_type", int_, [pointer, int_]),
            ("column_int64", c.c_int64, [pointer, int_]),
            ("column_text", text, [pointer, int_]),
            ("finalize", int_, [pointer]),
        ):
            fn = getattr(self.dll, "sqlite3_" + name)
            fn.restype = result
            fn.argtypes = args
            setattr(self, name, fn)

    def runtime(self):
        kernel = c.WinDLL("kernel32", use_last_error=True)
        module_file_name = kernel.GetModuleFileNameW
        module_file_name.argtypes = [c.c_void_p, c.c_wchar_p, c.c_uint]
        module_file_name.restype = c.c_uint
        buffer = c.create_unicode_buffer(32768)
        count = module_file_name(self.dll._handle, buffer, len(buffer))
        if not 0 < count < len(buffer):
            raise c.WinError(c.get_last_error())
        options = []
        while option := self.compileoption_get(len(options)):
            options.append(option.decode())
        return {"path": buffer.value, "sha256": sha256(Path(buffer.value)),
                "version": self.libversion().decode(), "sourceId": self.sourceid().decode(),
                "compileOptions": options,
                "enableFts5": bool(self.compileoption_used(b"ENABLE_FTS5"))}


class Connection:
    def __init__(self, api, path, writer=False, create=False):
        self.api = api
        self.handle = c.c_void_p()
        if writer:
            self.flags = OPEN_READWRITE | (OPEN_CREATE if create else 0)
            filename = str(path)
        else:
            assert not create
            self.flags = OPEN_READONLY | OPEN_URI
            filename = path.resolve().as_uri() + "?mode=ro"
        try:
            self.check(api.open_v2(filename.encode(), c.byref(self.handle), self.flags, None))
            self.check(api.busy_timeout(self.handle, BUSY_MS))
            assert self.read_only == (not writer)
            self.exec("PRAGMA trusted_schema=OFF;")
            if writer:
                self.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;")
            else:
                self.exec("PRAGMA query_only=ON;")
        except BaseException:
            if self.handle.value:
                api.close(self.handle)
            raise

    def check(self, code):
        if code:
            if not self.handle.value:
                raise SQLiteError(code & 255, code, "sqlite3_open_v2 returned a null handle")
            raise SQLiteError(code & 255, self.api.extended_errcode(self.handle),
                              self.api.errmsg(self.handle).decode())

    @property
    def read_only(self):
        return self.api.db_readonly(self.handle, b"main") == 1

    def exec(self, sql):
        self.check(self.api.exec(self.handle, sql.encode(), None, None, None))

    def query(self, sql, *values):
        statement = c.c_void_p()
        self.check(self.api.prepare_v2(self.handle, sql.encode(), -1, c.byref(statement), None))
        try:
            for index, value in enumerate(values, 1):
                raw = value.encode()
                self.check(self.api.bind_text(statement, index, raw, len(raw), TRANSIENT))
            rows = []
            while (code := self.api.step(statement)) == 100:
                row = []
                for column in range(self.api.column_count(statement)):
                    type_ = self.api.column_type(statement, column)
                    if type_ == 1:
                        row.append(self.api.column_int64(statement, column))
                    elif type_ == 3:
                        row.append(self.api.column_text(statement, column).decode())
                    elif type_ == 5:
                        row.append(None)
                    else:
                        raise AssertionError(f"Unexpected SQLite result type {type_}")
                rows.append(row)
            if code != 101:
                self.check(code)
            return rows
        finally:
            self.api.finalize(statement)

    def scalar(self, sql):
        return self.query(sql)[0][0]

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.check(self.api.close(self.handle))


def rejected(operation, expected):
    start = time.monotonic()
    try:
        operation()
    except SQLiteError as error:
        assert error.primary == expected, error.result()
        return {**error.result(), "elapsedMs": round((time.monotonic() - start) * 1000, 2)}
    raise AssertionError("SQLite call unexpectedly succeeded")


def fts(api, directory):
    path = directory / "检索 #% · unicode61.sqlite"
    term = "液压系统"
    words = [("word", "w" + term.encode().hex()),
             ("single", "u" + format(ord(term[0]), "06x")),
             ("bigram", "b" + "".join(format(ord(char), "06x") for char in term[:2]))]
    records = [("Métaux pump; O'Reilly C++ 100%", " ".join(token for _, token in words)),
               ('needle OR marker; "quoted" * ; DROP TABLE search;', ""),
               ("needle marker pump", "")]
    probes = [
        ("accent-insensitive", "raw", "metaux", [1]),
        ("punctuation", "raw", "O'Reilly C++ 100%", [1]),
        ("operators-literal", "raw", "needle OR marker", [2]),
        ("quotes-literal", "raw", '"quoted" * ; DROP TABLE search;', [2]),
        ("no-token", "raw", "*", []),
        *[(label, "tokens", token, [1]) for label, token in words],
    ]

    def verify(connection):
        results = []
        for label, column, token, expected in probes:
            # Bound values keep SQL syntax fixed. Phrase quoting also prevents
            # the FTS5 parser from treating user operators as query syntax.
            literal = '"' + token.replace('"', '""') + '"'
            hits = [row[0] for row in connection.query(
                f"SELECT rowid FROM search WHERE {column} MATCH ? ORDER BY rowid", literal)]
            assert hits == expected, (label, hits, expected)
            results.append({"test": label, "input": token, "boundMatch": literal,
                            "expectedRowIds": expected, "actualRowIds": hits})
        assert connection.scalar("SELECT count(*) FROM search") == 3
        return results

    with Connection(api, path, writer=True, create=True) as writer:
        writer.exec("CREATE VIRTUAL TABLE search USING fts5(raw,tokens,tokenize='unicode61');")
        writer.exec("BEGIN IMMEDIATE")
        for raw, tokens in records:
            writer.query("INSERT INTO search(raw,tokens) VALUES (?,?)", raw, tokens)
        writer.exec("COMMIT")
        initial = verify(writer)
    before = inventory(directory)
    with Connection(api, path) as reader:
        assert reader.scalar("PRAGMA query_only") == 1
        reopened = verify(reader)
    assert reopened == initial
    return {"beforeClose": initial, "afterReadOnlyReopen": reopened,
            "rowCount": 3, "tokenizer": "unicode61", "zeroWrite": unchanged(directory, before)}


def config(writer):
    values = {name: writer.scalar("PRAGMA " + name) for name in (
        "journal_mode", "synchronous", "foreign_keys", "busy_timeout")}
    assert values == {"journal_mode": "delete", "synchronous": 2,
                      "foreign_keys": 1, "busy_timeout": BUSY_MS}
    return {"flags": writer.flags, **values}


def concurrency(api, directory):
    path = directory / "concurrency.sqlite"
    transaction = """
        UPDATE nodes_index SET name='after' WHERE id=1;
        UPDATE resources_index SET name='after' WHERE node_id=1 AND resource_id='a';
    """
    counts = """
        SELECT nodes_index.name,resources_index.name
        FROM nodes_index JOIN resources_index ON resources_index.node_id=nodes_index.id ORDER BY id
    """
    with Connection(api, path, writer=True, create=True) as writer:
        modes = config(writer)
        writer.exec("""
            BEGIN IMMEDIATE;
            CREATE TABLE nodes_index(id INTEGER PRIMARY KEY,name TEXT);
            CREATE TABLE resources_index(node_id INTEGER REFERENCES nodes_index(id),
                resource_id TEXT, name TEXT, PRIMARY KEY(node_id,resource_id));
            INSERT INTO nodes_index VALUES(1,'before'),(2,'before');
            INSERT INTO resources_index VALUES(1,'a','before'),(2,'a','before');
            COMMIT;
        """)
        unique_denial = rejected(
            lambda: writer.exec("INSERT INTO resources_index VALUES(1,'a','duplicate')"), 19)
    before = inventory(directory)
    created_state = [["before", "before"], ["before", "before"]]
    after_commit = [["after", "after"], ["before", "before"]]
    with Connection(api, path, writer=True) as writer, Connection(api, path) as reader:
        existing_modes = config(writer)
        assert reader.scalar("PRAGMA query_only") == 1
        assert reader.scalar("PRAGMA busy_timeout") == BUSY_MS
        assert reader.query(counts) == created_state
        writer.exec("BEGIN IMMEDIATE; " + transaction)
        reader_snapshot = reader.query(counts)
        assert reader_snapshot == created_state
        writer.exec("ROLLBACK")
        writer.exec("BEGIN EXCLUSIVE")
        while_exclusive = inventory(directory)
        timed_read = rejected(lambda: reader.query(counts), SQLITE_BUSY)
        lock_zero_write = unchanged(directory, while_exclusive)
        assert 800 <= timed_read["elapsedMs"] <= 5000, timed_read
        writer.exec("COMMIT")
        assert reader.query(counts) == created_state

        reader.exec("BEGIN")
        assert reader.query(counts) == created_state
        writer.exec("BEGIN IMMEDIATE; " + transaction)
        timed_commit = rejected(lambda: writer.exec("COMMIT"), SQLITE_BUSY)
        assert 800 <= timed_commit["elapsedMs"] <= 5000, timed_commit
        assert not api.get_autocommit(writer.handle)
        after_busy_reader = reader.query(counts)
        assert after_busy_reader == created_state
        reader.exec("COMMIT")
        writer.exec("COMMIT")
        after_retry = reader.query(counts)
        assert after_retry == after_commit
    assert sorted(entry["path"] for entry in inventory(directory)) == [".", path.name]
    with Connection(api, path) as reader:
        after_reopen = reader.query(counts)
        assert after_reopen == after_commit
        assert reader.scalar("PRAGMA quick_check") == "ok"
    return {"writerCreate": modes, "writerExisting": existing_modes,
            "reader": {"flags": OPEN_READONLY | OPEN_URI, "mode": "ro",
                       "queryOnly": 1, "busyTimeoutMs": BUSY_MS},
            "jointKeyConstraint": unique_denial, "beginImmediateReader": reader_snapshot,
            "beginExclusiveReaderBusy": timed_read, "readerLockWriterCommitBusy": timed_commit,
            "readerLockZeroWrite": lock_zero_write,
            "afterBusyReader": after_busy_reader, "afterCommitRetry": after_retry,
            "afterReopen": after_reopen, "before": before, "after": inventory(directory)}


def denied_mutations(api, directory):
    path = directory / "read-only.sqlite"
    with Connection(api, path, writer=True, create=True) as writer:
        writer.exec("CREATE TABLE data(id INTEGER PRIMARY KEY); INSERT INTO data VALUES (1);")
    before = inventory(directory)
    with Connection(api, path) as reader:
        assert reader.read_only and reader.scalar("PRAGMA query_only") == 1
        assert reader.query("SELECT * FROM data") == [[1]]
        denied = {
            sql: rejected(lambda: reader.exec(sql), 8)
            for sql in ("CREATE TABLE new_table(x)", "INSERT INTO data VALUES(2)",
                        "VACUUM", "PRAGMA journal_mode=WAL")
        }
        # On this isolated connection, prove SQLite's open flags are the
        # backstop even if its supplementary query_only setting is absent.
        reader.exec("PRAGMA query_only=OFF")
        assert reader.read_only
        read_only_backstop = rejected(lambda: reader.exec("DELETE FROM data"), 8)
        reader.exec("PRAGMA query_only=ON")
        assert reader.scalar("PRAGMA journal_mode") == "delete"
    return {"denied": denied, "withoutQueryOnly": read_only_backstop,
            **unchanged(directory, before)}


def abnormal_read_only(api, directory):
    missing = directory / "missing.sqlite"
    corrupt = directory / "corrupt.sqlite"
    corrupt.write_bytes(b"This is not a SQLite database.")
    unrelated = directory / "mismatch.sqlite"
    with Connection(api, unrelated, writer=True, create=True) as writer:
        writer.exec("PRAGMA user_version=999; CREATE TABLE unrelated(x)")
    before = inventory(directory)

    def missing_read():
        with Connection(api, missing):
            raise AssertionError("Readonly unexpectedly opened a missing file")

    def corrupt_read():
        with Connection(api, corrupt) as reader:
            reader.query("SELECT * FROM sqlite_schema")

    missing_error = rejected(missing_read, 14)
    corrupt_error = rejected(corrupt_read, 26)
    with Connection(api, unrelated) as reader:
        found_version = reader.scalar("PRAGMA user_version")
        assert found_version == 999
    return {"missing": missing_error, "corrupt": corrupt_error,
            "incompatibleVersionVisibleToApp": found_version,
            **unchanged(directory, before)}


def crash_writer(api, path):
    assert not path.exists(), "Crash fixture must be a newly created database"
    with Connection(api, path, writer=True, create=True) as writer:
        writer.exec("""
            PRAGMA page_size=1024;
            CREATE TABLE data(id INTEGER PRIMARY KEY, value BLOB);
            WITH RECURSIVE rows(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM rows WHERE i<400)
            INSERT INTO data SELECT i,zeroblob(800) FROM rows;
            PRAGMA cache_size=8;
            BEGIN IMMEDIATE;
            UPDATE data SET value=randomblob(800);
        """)
        # Bypass Connection.__exit__, preserving the rollback journal that
        # SQLite actually wrote after spilling dirty pages to the main file.
        os._exit(0)


def hot_journal(api, dll, directory):
    path = directory / "crashed-WRITER.sqlite"
    subprocess.run([sys.executable, __file__, "--dll", str(dll),
                    "--crash-fixture", str(path)], check=True, timeout=30)
    journal = Path(str(path) + "-journal")
    assert journal.read_bytes().startswith(JOURNAL_MAGIC)
    before = inventory(directory)

    def read_locked():
        with Connection(api, path) as reader:
            reader.query("SELECT count(*) FROM data")

    error = rejected(read_locked, SQLITE_READONLY_ROLLBACK & 255)
    assert error["extendedCode"] == SQLITE_READONLY_ROLLBACK, error
    proof = unchanged(directory, before)
    # Only the separate initialized Writer demonstration may perform rollback.
    with Connection(api, path, writer=True) as writer:
        assert writer.scalar("SELECT count(*) FROM data WHERE value=zeroblob(800)") == 400
    assert not journal.exists()
    assert sorted(entry["path"] for entry in inventory(directory)) == [".", path.name]
    return {"magic": JOURNAL_MAGIC.hex(), "error": error,
            "readerZeroWrite": proof, "explicitWriterRollbackRestoredRows": 400,
            "afterWriterRollback": inventory(directory)}


def windows_metadata():
    with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows NT\CurrentVersion") as key:
        def read(name):
            try:
                return winreg.QueryValueEx(key, name)[0]
            except FileNotFoundError:
                return None
        return {**{name: read(name) for name in (
            "CurrentBuildNumber", "UBR", "DisplayVersion", "EditionID", "InstallationType")},
            "architecture": platform.machine(), "python": platform.python_version(),
            "pythonPointerBits": 8 * c.sizeof(c.c_void_p)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, help="The JSON evidence path")
    parser.add_argument("--dll", type=Path,
                        default=Path(os.environ["SystemRoot"], "System32", "winsqlite3.dll"),
                        help="An absolute path to a Windows SQLite DLL")
    parser.add_argument("--crash-fixture", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    dll = args.dll.resolve()
    assert c.sizeof(c.c_void_p) == 8, "Run with Windows x64 Python"
    if args.crash_fixture:
        crash_writer(SQLite(dll), args.crash_fixture)
        return 0
    if not args.output:
        parser.error("--output is required")
    result = {"environment": windows_metadata(), "requestedDll": str(dll), "tests": {}}
    try:
        api = SQLite(dll)
        result["runtime"] = api.runtime()
        with tempfile.TemporaryDirectory(prefix="kg-d1-03-runtime-") as temporary:
            result["temporaryRoot"] = temporary
            for label, run in (
                ("fts5", fts),
                ("concurrency", concurrency),
                ("deniedMutations", denied_mutations),
                ("abnormalReadOnly", abnormal_read_only),
                ("hotJournal", lambda api, folder: hot_journal(api, dll, folder)),
            ):
                folder = Path(temporary, label)
                folder.mkdir()
                try:
                    result["tests"][label] = {"passed": True, **run(api, folder)}
                except (Exception, AssertionError):
                    result["tests"][label] = {"passed": False, "error": traceback.format_exc()}
    except (Exception, AssertionError):
        result["error"] = traceback.format_exc()
    result["passed"] = (
        "error" not in result and len(result["tests"]) == 5
        and result["runtime"]["enableFts5"]
        and all(test["passed"] for test in result["tests"].values())
    )
    raw = json.dumps(result, ensure_ascii=False, indent=2)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(raw + "\n", encoding="utf-8")
    for label, test in result["tests"].items():
        print(label, "PASS" if test["passed"] else test["error"])
    if "error" in result:
        print(result["error"])
    return 0 if result["passed"] else 1


if __name__ == "__main__":
    sys.exit(main())
