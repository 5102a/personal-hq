//! M1-04 contract tests for `desktop.sqlite` open and `user_version` handling.
//!
//! Every case builds a synthetic database in a temporary directory. No user
//! database is opened, and no migration may destroy existing data.

use personal_hq_desktop_lib::desktop_db::{
    backup_path, open_or_migrate, open_readonly, read_user_version, DesktopDbError,
    DESKTOP_DB_SCHEMA_VERSION,
};
use rusqlite::Connection;
use std::fs;
use std::path::{Path, PathBuf};
use tempfile::TempDir;

fn directory_entries(directory: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(directory)
        .expect("read dir")
        .map(|entry| {
            entry
                .expect("entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    names.sort();
    names
}

fn create_v1_database(path: &Path) {
    let conn = Connection::open(path).expect("open");
    conn.execute_batch(
        "CREATE TABLE ui_preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL);
         INSERT INTO ui_preferences (key, value) VALUES ('theme', 'dark');
         PRAGMA user_version = 1;",
    )
    .expect("seed v1");
}

fn create_newer_database(path: &Path) {
    let conn = Connection::open(path).expect("open");
    conn.execute_batch(
        "CREATE TABLE ui_preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL);
         INSERT INTO ui_preferences (key, value) VALUES ('theme', 'light');
         PRAGMA user_version = 3;",
    )
    .expect("seed v3");
}

fn create_supported_database(path: &Path) {
    let conn = Connection::open(path).expect("open");
    conn.execute_batch(
        "CREATE TABLE ui_preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL);
         CREATE TABLE window_state (id INTEGER PRIMARY KEY CHECK (id = 1), x INTEGER, y INTEGER, width INTEGER, height INTEGER, maximized INTEGER NOT NULL DEFAULT 0);
         CREATE TABLE read_cursors (scope TEXT PRIMARY KEY, cursor TEXT NOT NULL);
         CREATE TABLE drafts (scope TEXT PRIMARY KEY, content TEXT NOT NULL, updated_at TEXT NOT NULL);
         CREATE TABLE snapshot_cache_meta (scope TEXT PRIMARY KEY, digest TEXT NOT NULL, fetched_at TEXT NOT NULL);
         INSERT INTO ui_preferences (key, value) VALUES ('theme', 'dark');
         PRAGMA user_version = 2;",
    )
    .expect("seed v2");
}

#[test]
fn fresh_database_is_created_at_the_supported_version() {
    let directory: TempDir = tempfile::tempdir().expect("tempdir");
    let path = directory.path().join("desktop.sqlite");

    let db = open_or_migrate(&path).expect("open or migrate");

    assert_eq!(db.user_version(), DESKTOP_DB_SCHEMA_VERSION);
    let tables = db.table_names().expect("tables");
    for expected in [
        "drafts",
        "read_cursors",
        "snapshot_cache_meta",
        "ui_preferences",
        "window_state",
    ] {
        assert!(
            tables.iter().any(|name| name == expected),
            "missing {expected}"
        );
    }
    assert!(!backup_path(&path, 0).exists(), "nothing to back up");
}

#[test]
fn older_database_is_backed_up_and_existing_rows_survive() {
    let directory: TempDir = tempfile::tempdir().expect("tempdir");
    let path = directory.path().join("desktop.sqlite");
    create_v1_database(&path);

    let db = open_or_migrate(&path).expect("open or migrate");

    assert_eq!(db.user_version(), DESKTOP_DB_SCHEMA_VERSION);
    assert_eq!(
        db.ui_preference("theme").expect("read preference"),
        Some("dark".to_owned())
    );
    assert_eq!(db.ui_preference("absent").expect("read preference"), None);

    let backup = backup_path(&path, 1);
    assert!(backup.exists(), "backup must exist before the upgrade");
    assert_eq!(
        read_user_version(&backup).expect("backup version"),
        1,
        "the backup must preserve the pre-upgrade version"
    );
    let backed_up = Connection::open(&backup).expect("open backup");
    let value: String = backed_up
        .query_row(
            "SELECT value FROM ui_preferences WHERE key = 'theme'",
            [],
            |row| row.get(0),
        )
        .expect("backup row");
    assert_eq!(value, "dark");
}

#[test]
fn supported_database_is_left_untouched() {
    let directory: TempDir = tempfile::tempdir().expect("tempdir");
    let path = directory.path().join("desktop.sqlite");
    create_supported_database(&path);
    let before = fs::read(&path).expect("read");
    let before_entries = directory_entries(directory.path());

    let db = open_or_migrate(&path).expect("open or migrate");

    assert_eq!(db.user_version(), DESKTOP_DB_SCHEMA_VERSION);
    assert_eq!(fs::read(&path).expect("read"), before);
    assert_eq!(directory_entries(directory.path()), before_entries);
}

#[test]
fn newer_database_fails_closed_without_any_write() {
    let directory: TempDir = tempfile::tempdir().expect("tempdir");
    let path = directory.path().join("desktop.sqlite");
    create_newer_database(&path);
    let before = fs::read(&path).expect("read");
    let before_entries = directory_entries(directory.path());

    let error = open_or_migrate(&path).expect_err("must fail");

    assert_eq!(
        error,
        DesktopDbError::VersionTooNew {
            found: 3,
            supported: DESKTOP_DB_SCHEMA_VERSION
        }
    );
    assert_eq!(error.code(), "DESKTOP_DB_VERSION_TOO_NEW");
    assert_eq!(fs::read(&path).expect("read"), before);
    assert_eq!(directory_entries(directory.path()), before_entries);
}

#[test]
fn read_only_open_never_creates_or_writes() {
    let directory: TempDir = tempfile::tempdir().expect("tempdir");
    let path = directory.path().join("desktop.sqlite");
    create_supported_database(&path);
    let before = fs::read(&path).expect("read");
    let before_entries = directory_entries(directory.path());

    let db = open_readonly(&path).expect("open read-only");

    assert_eq!(db.user_version(), DESKTOP_DB_SCHEMA_VERSION);
    assert_eq!(
        db.ui_preference("theme").expect("read preference"),
        Some("dark".to_owned())
    );
    assert_eq!(fs::read(&path).expect("read"), before);
    assert_eq!(directory_entries(directory.path()), before_entries);
}

#[test]
fn read_only_open_reports_a_missing_database_without_creating_it() {
    let directory: TempDir = tempfile::tempdir().expect("tempdir");
    let path = directory.path().join("desktop.sqlite");

    let error = open_readonly(&path).expect_err("must fail");

    assert_eq!(error, DesktopDbError::Missing);
    assert_eq!(error.code(), "DESKTOP_DB_MISSING");
    assert!(!path.exists());
    assert!(directory_entries(directory.path()).is_empty());
}

#[test]
fn read_only_open_rejects_a_newer_database() {
    let directory: TempDir = tempfile::tempdir().expect("tempdir");
    let path = directory.path().join("desktop.sqlite");
    create_newer_database(&path);
    let before = fs::read(&path).expect("read");

    let error = open_readonly(&path).expect_err("must fail");

    assert_eq!(
        error,
        DesktopDbError::VersionTooNew {
            found: 3,
            supported: DESKTOP_DB_SCHEMA_VERSION
        }
    );
    assert_eq!(fs::read(&path).expect("read"), before);
}

#[test]
fn corrupt_file_is_rejected_without_writes() {
    let directory: TempDir = tempfile::tempdir().expect("tempdir");
    let path: PathBuf = directory.path().join("desktop.sqlite");
    fs::write(&path, b"this is definitely not a sqlite database").expect("write");
    let before = fs::read(&path).expect("read");

    let error = open_readonly(&path).expect_err("must fail");

    assert_eq!(error, DesktopDbError::OpenFailed);
    assert_eq!(error.code(), "DESKTOP_DB_OPEN_FAILED");
    assert_eq!(fs::read(&path).expect("read"), before);
}

/// A header that cannot be read (empty file or truncated SQLite header) must
/// fail closed before SQLite is opened, returning a stable error and leaving
/// the store directory byte-identical (no `-wal`/`-shm`/`-journal` side files).
#[test]
fn unreadable_truncated_or_empty_header_fails_closed_without_side_effects() {
    let mut truncated_wal_marker = [0u8; 19];
    truncated_wal_marker[..16].copy_from_slice(b"SQLite format 3\0");
    truncated_wal_marker[18] = 2;
    let cases: [(&str, &[u8]); 3] = [
        ("empty", b""),
        ("partial_magic", b"SQLite format 3\0"),
        ("truncated_wal_marker", &truncated_wal_marker),
    ];
    for (label, bytes) in cases {
        let directory: TempDir = tempfile::tempdir().expect("tempdir");
        let path = directory.path().join("desktop.sqlite");
        fs::write(&path, bytes).expect("write fixture");
        let before = directory_state(directory.path());

        let error = open_readonly(&path).expect_err("unreadable header must fail closed");

        assert_eq!(error, DesktopDbError::OpenFailed, "case {label}");
        assert_eq!(error.code(), "DESKTOP_DB_OPEN_FAILED", "case {label}");
        assert_eq!(directory_state(directory.path()), before, "case {label}");
        assert_eq!(
            read_user_version(&path).expect_err("read_user_version must also fail closed"),
            DesktopDbError::OpenFailed,
            "case {label}"
        );
        assert_eq!(directory_state(directory.path()), before, "case {label}");
    }
}

/// A path whose header cannot be opened or read (here a directory) must fail
/// closed with the stable open error and leave the directory untouched.
#[test]
fn unreadable_store_path_fails_closed_without_side_effects() {
    let directory: TempDir = tempfile::tempdir().expect("tempdir");
    let store_path = directory.path().join("desktop.sqlite");
    fs::create_dir(&store_path).expect("mkdir fixture");
    fs::write(store_path.join("keep.txt"), b"keep").expect("write marker");
    let before_entries = directory_entries(directory.path());
    let before_marker = fs::read(store_path.join("keep.txt")).expect("read marker");

    let error = open_readonly(&store_path).expect_err("unreadable path must fail closed");

    assert_eq!(error, DesktopDbError::OpenFailed);
    assert_eq!(error.code(), "DESKTOP_DB_OPEN_FAILED");
    assert_eq!(directory_entries(directory.path()), before_entries);
    assert_eq!(
        fs::read(store_path.join("keep.txt")).expect("read marker"),
        before_marker
    );
}

#[cfg(windows)]
#[test]
fn exclusively_locked_header_fails_closed_without_touching_the_directory() {
    use std::os::windows::fs::OpenOptionsExt;

    let directory: TempDir = tempfile::tempdir().expect("tempdir");
    let path = directory.path().join("desktop.sqlite");
    create_supported_database(&path);
    let before = directory_state(directory.path());
    let before_entries = directory_entries(directory.path());
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(0)
        .open(&path)
        .expect("exclusive lock");

    let error = open_readonly(&path).expect_err("locked store must fail closed");

    assert_eq!(error, DesktopDbError::OpenFailed);
    assert_eq!(error.code(), "DESKTOP_DB_OPEN_FAILED");
    assert_eq!(directory_entries(directory.path()), before_entries);
    drop(lock);
    assert_eq!(directory_state(directory.path()), before);
}

#[test]
fn missing_table_is_reported_instead_of_returning_a_default() {
    let directory: TempDir = tempfile::tempdir().expect("tempdir");
    let path = directory.path().join("desktop.sqlite");
    let conn = Connection::open(&path).expect("open");
    conn.execute_batch("PRAGMA user_version = 2;")
        .expect("seed");
    drop(conn);

    let db = open_readonly(&path).expect("open read-only");

    assert_eq!(db.user_version(), 2);
    assert_eq!(
        db.ui_preference("theme").expect_err("must fail"),
        DesktopDbError::SchemaMissing
    );
}

#[test]
fn read_user_version_matches_the_opened_handle() {
    let directory: TempDir = tempfile::tempdir().expect("tempdir");
    let path = directory.path().join("desktop.sqlite");
    create_v1_database(&path);

    assert_eq!(read_user_version(&path).expect("version"), 1);
    assert_eq!(
        open_readonly(&path).expect("open").user_version(),
        1,
        "read-only open must not migrate"
    );
}
fn create_wal_database(path: &Path) {
    let conn = Connection::open(path).expect("open");
    let mode: String = conn
        .query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))
        .expect("enable wal");
    assert_eq!(mode, "wal", "the fixture must really be a WAL database");
    conn.execute_batch(
        "CREATE TABLE ui_preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL);
         CREATE TABLE window_state (id INTEGER PRIMARY KEY CHECK (id = 1), x INTEGER, y INTEGER, width INTEGER, height INTEGER, maximized INTEGER NOT NULL DEFAULT 0);
         CREATE TABLE read_cursors (scope TEXT PRIMARY KEY, cursor TEXT NOT NULL);
         CREATE TABLE drafts (scope TEXT PRIMARY KEY, content TEXT NOT NULL, updated_at TEXT NOT NULL);
         CREATE TABLE snapshot_cache_meta (scope TEXT PRIMARY KEY, digest TEXT NOT NULL, fetched_at TEXT NOT NULL);
         INSERT INTO ui_preferences (key, value) VALUES ('theme', 'dark');
         PRAGMA user_version = 2;",
    )
    .expect("seed wal v2");
}

/// Directory listing together with the exact bytes of every entry.
fn directory_state(directory: &Path) -> Vec<(String, Vec<u8>)> {
    let mut entries: Vec<(String, Vec<u8>)> = fs::read_dir(directory)
        .expect("read dir")
        .map(|entry| {
            let entry = entry.expect("entry");
            (
                entry.file_name().to_string_lossy().into_owned(),
                fs::read(entry.path()).expect("read entry"),
            )
        })
        .collect();
    entries.sort();
    entries
}

/// A read-only SQLite connection cannot read a WAL database without side
/// effects: it creates `-wal`/`-shm` in the store directory and writes read
/// locks into the wal-index. The store must therefore fail closed before SQLite
/// is asked to open it, leaving the user data directory byte-identical.
#[test]
fn read_only_open_of_a_wal_database_fails_closed_without_touching_the_directory() {
    let directory: TempDir = tempfile::tempdir().expect("tempdir");
    let path = directory.path().join("desktop.sqlite");
    create_wal_database(&path);
    assert_eq!(
        directory_entries(directory.path()),
        vec!["desktop.sqlite".to_owned()],
        "a cleanly closed WAL database starts without journal files"
    );
    let before = directory_state(directory.path());

    let error = open_readonly(&path).expect_err("a WAL store must not be opened read-only");

    assert_eq!(error, DesktopDbError::WalUnsupported);
    assert_eq!(error.code(), "DESKTOP_DB_WAL_UNSUPPORTED");
    assert_eq!(
        directory_state(directory.path()),
        before,
        "read-only open must not create -wal/-shm or rewrite the store"
    );
    assert_eq!(
        read_user_version(&path).expect_err("must fail"),
        DesktopDbError::WalUnsupported
    );
    assert_eq!(directory_state(directory.path()), before);
}

/// The same guarantee while another connection keeps `-wal`/`-shm` alive: a
/// read-only connection would otherwise write read locks into the wal-index.
#[test]
fn read_only_open_of_a_wal_database_with_a_live_writer_leaves_the_wal_index_untouched() {
    let directory: TempDir = tempfile::tempdir().expect("tempdir");
    let path = directory.path().join("desktop.sqlite");
    let writer = Connection::open(&path).expect("open");
    let mode: String = writer
        .query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))
        .expect("enable wal");
    assert_eq!(mode, "wal");
    writer
        .execute_batch(
            "CREATE TABLE ui_preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             INSERT INTO ui_preferences (key, value) VALUES ('theme', 'dark');
             PRAGMA user_version = 2;",
        )
        .expect("seed");
    let before = directory_state(directory.path());
    assert!(
        before.iter().any(|(name, _)| name == "desktop.sqlite-shm"),
        "the live writer must keep a wal-index on disk"
    );

    let error = open_readonly(&path).expect_err("a WAL store must not be opened read-only");

    assert_eq!(error, DesktopDbError::WalUnsupported);
    assert_eq!(
        directory_state(directory.path()),
        before,
        "the wal-index and WAL file must stay byte-identical"
    );
    drop(writer);
}
