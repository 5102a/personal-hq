//! `desktop.sqlite` open and `PRAGMA user_version` handling (M1-04).
//!
//! Scope (`ARCHITECTURE.md` §3.4): the desktop's own store holds UI
//! preferences, window geometry, last opened `factoryId`/`projectId`, read
//! cursors, read-only snapshot cache metadata, and uncommitted config drafts.
//! It never holds business-authoritative state.
//!
//! Rules implemented here:
//! - migrations are forward-only and auditable through `PRAGMA user_version`;
//! - an existing database is backed up to `desktop.sqlite.bak.<version>` before
//!   any upgrade, so a failed or unwanted migration never destroys user data;
//! - a database whose `user_version` is **higher** than this build supports is
//!   rejected fail-closed (`DESKTOP_DB_VERSION_TOO_NEW`) with **zero writes**,
//!   so an older desktop can never overwrite a newer database;
//! - [`open_readonly`] never creates, never writes, and never leaves journal
//!   files behind for a rollback-journal database;
//! - a **WAL-mode** database is rejected fail-closed
//!   (`DESKTOP_DB_WAL_UNSUPPORTED`) *before* SQLite is asked to open it. A
//!   read-only SQLite connection cannot read a WAL database without side
//!   effects: it creates `-wal`/`-shm` in the store directory and writes read
//!   locks into the wal-index. The read-only guarantee is therefore scoped to
//!   rollback-journal databases, which is what [`open_or_migrate`] creates;
//! - a header read failure (open error, empty file, truncated header) also
//!   fails closed with [`DesktopDbError::OpenFailed`] before SQLite is opened,
//!   so a short or unreadable file can never fall through to a SQLite open
//!   that might create side effects.
//!
//! ## Error codes
//!
//! | Code | Variant | Meaning |
//! | --- | --- | --- |
//! | `DESKTOP_DB_MISSING` | [`DesktopDbError::Missing`] | The store file does not exist; read-only open never creates it. |
//! | `DESKTOP_DB_OPEN_FAILED` | [`DesktopDbError::OpenFailed`] | The SQLite header could not be read, or SQLite could not open/query the file (including corrupt content). |
//! | `DESKTOP_DB_VERSION_TOO_NEW` | [`DesktopDbError::VersionTooNew`] | `user_version` is newer than this build supports; fail-closed with zero writes. |
//! | `DESKTOP_DB_WAL_UNSUPPORTED` | [`DesktopDbError::WalUnsupported`] | The store is in WAL journal mode. The read-only surface refuses it because a read-only SQLite connection would create `-wal`/`-shm` and write into the wal-index. Converting a WAL store back to rollback-journal mode (or checkpointing it) is a **write** operation and is out of scope for the read-only surface. |
//! | `DESKTOP_DB_SCHEMA_MISSING` | [`DesktopDbError::SchemaMissing`] | A table required by the requested read is absent. |
//! | `DESKTOP_DB_BACKUP_FAILED` | [`DesktopDbError::BackupFailed`] | The pre-upgrade backup could not be written. |
//! | `DESKTOP_DB_MIGRATION_FAILED` | [`DesktopDbError::MigrationFailed`] | A migration step failed; its transaction was rolled back. |
//!
//! ## Residual TOCTOU window
//!
//! WAL detection reads the first 20 header bytes and then opens SQLite in a
//! separate step. A concurrent process that swaps the file for a WAL-mode
//! database between those two steps can still make SQLite create `-wal`/`-shm`
//! or write wal-index locks. The library layer cannot close that window without
//! trusted filesystem locking or opening with `immutable=1` (which changes read
//! semantics), so it is documented here as a known residual risk rather than
//! claimed to be fixed.
//!
//! Errors carry static codes only: no path, no SQL text, and no SQLite message
//! is retained.

use rusqlite::{Connection, OpenFlags};
use std::fmt;
use std::io::Read;
use std::path::{Path, PathBuf};

/// Store file name.
pub const DESKTOP_DB_FILE_NAME: &str = "desktop.sqlite";
/// Highest `user_version` this build understands.
pub const DESKTOP_DB_SCHEMA_VERSION: i64 = 2;
/// Backup suffix prefix (`desktop.sqlite.bak.<version>`).
pub const DESKTOP_DB_BACKUP_SUFFIX: &str = ".bak.";

/// Leading bytes of the SQLite header that carry the magic string and the
/// file format versions at offsets 18 and 19.
const SQLITE_HEADER_PREFIX_LEN: usize = 20;
const SQLITE_MAGIC: &[u8; 16] = b"SQLite format 3\0";
const SQLITE_WAL_FORMAT_VERSION: u8 = 2;

const MIGRATION_TO_1: &str = "
CREATE TABLE ui_preferences (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE window_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    x INTEGER,
    y INTEGER,
    width INTEGER,
    height INTEGER,
    maximized INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE read_cursors (
    scope TEXT PRIMARY KEY,
    cursor TEXT NOT NULL
);
";

const MIGRATION_TO_2: &str = "
CREATE TABLE drafts (
    scope TEXT PRIMARY KEY,
    content TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE snapshot_cache_meta (
    scope TEXT PRIMARY KEY,
    digest TEXT NOT NULL,
    fetched_at TEXT NOT NULL
);
";

/// Ordered forward migrations: `(target user_version, SQL)`.
const MIGRATIONS: [(i64, &str); 2] = [(1, MIGRATION_TO_1), (2, MIGRATION_TO_2)];

/// Sanitized store failures. No path or SQLite message is retained.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DesktopDbError {
    /// The database file does not exist (read-only open never creates one).
    Missing,
    /// SQLite could not open or query the file (including a corrupt header).
    OpenFailed,
    /// The stored `user_version` is newer than this build supports.
    VersionTooNew { found: i64, supported: i64 },
    /// The file is a WAL-mode database, which cannot be read without side
    /// effects (`DESKTOP_DB_WAL_UNSUPPORTED`). Converting WAL back to
    /// rollback-journal mode is a write operation outside the read-only surface.
    WalUnsupported,
    /// A table required by the requested read is absent.
    SchemaMissing,
    /// The pre-upgrade backup could not be written.
    BackupFailed,
    /// A migration step failed; the transaction was rolled back.
    MigrationFailed,
}

impl DesktopDbError {
    /// Stable error code surfaced to the UI.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Missing => "DESKTOP_DB_MISSING",
            Self::OpenFailed => "DESKTOP_DB_OPEN_FAILED",
            Self::VersionTooNew { .. } => "DESKTOP_DB_VERSION_TOO_NEW",
            Self::WalUnsupported => "DESKTOP_DB_WAL_UNSUPPORTED",
            Self::SchemaMissing => "DESKTOP_DB_SCHEMA_MISSING",
            Self::BackupFailed => "DESKTOP_DB_BACKUP_FAILED",
            Self::MigrationFailed => "DESKTOP_DB_MIGRATION_FAILED",
        }
    }
}

impl fmt::Display for DesktopDbError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::VersionTooNew { found, supported } => write!(
                formatter,
                "{}: database user_version {} is newer than supported {}",
                self.code(),
                found,
                supported
            ),
            other => formatter.write_str(other.code()),
        }
    }
}

impl std::error::Error for DesktopDbError {}

/// Default store path inside the desktop's private data directory.
pub fn default_db_path(data_dir: &Path) -> PathBuf {
    data_dir.join(DESKTOP_DB_FILE_NAME)
}

/// Backup path for a database currently at `version`.
pub fn backup_path(path: &Path, version: i64) -> PathBuf {
    let mut os = path.as_os_str().to_owned();
    os.push(format!("{DESKTOP_DB_BACKUP_SUFFIX}{version}"));
    PathBuf::from(os)
}

fn query_user_version(conn: &Connection) -> Result<i64, DesktopDbError> {
    conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
        .map_err(|_| DesktopDbError::OpenFailed)
}

/// An opened `desktop.sqlite` handle.
pub struct DesktopDb {
    conn: Connection,
    path: PathBuf,
    user_version: i64,
}

impl DesktopDb {
    /// `PRAGMA user_version` observed at open time.
    pub fn user_version(&self) -> i64 {
        self.user_version
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Table names in the store, sorted.
    pub fn table_names(&self) -> Result<Vec<String>, DesktopDbError> {
        let mut statement = self
            .conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .map_err(|_| DesktopDbError::OpenFailed)?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|_| DesktopDbError::OpenFailed)?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|_| DesktopDbError::OpenFailed)
    }

    /// Reads one UI preference. `None` means the key is absent, never a default.
    pub fn ui_preference(&self, key: &str) -> Result<Option<String>, DesktopDbError> {
        let mut statement = self
            .conn
            .prepare("SELECT value FROM ui_preferences WHERE key = ?1")
            .map_err(|_| DesktopDbError::SchemaMissing)?;
        let mut rows = statement
            .query([key])
            .map_err(|_| DesktopDbError::SchemaMissing)?;
        match rows.next().map_err(|_| DesktopDbError::SchemaMissing)? {
            Some(row) => row
                .get::<_, String>(0)
                .map(Some)
                .map_err(|_| DesktopDbError::SchemaMissing),
            None => Ok(None),
        }
    }
}

impl fmt::Debug for DesktopDb {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("DesktopDb")
            .field("user_version", &self.user_version)
            .field("path", &"<redacted>")
            .finish()
    }
}

/// Inspects the first bytes of the SQLite header without opening a SQLite
/// connection.
///
/// Returns `Ok(true)` only for a real SQLite file whose format versions mark
/// WAL mode. A missing file maps to [`DesktopDbError::Missing`]; every other
/// header open/read failure (permission or sharing error, empty file, truncated
/// header) fails closed with [`DesktopDbError::OpenFailed`] so SQLite is never
/// asked to open a file whose header could not be classified. Foreign content
/// with a complete header returns `Ok(false)` and is left to SQLite, which
/// reports [`DesktopDbError::OpenFailed`] for corrupt databases.
///
/// This header check and the later `Connection::open_with_flags` are separate
/// filesystem operations; a concurrent replacement in between is a residual
/// TOCTOU window documented in the module docs.
fn detect_wal_mode(path: &Path) -> Result<bool, DesktopDbError> {
    let mut file = std::fs::File::open(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            DesktopDbError::Missing
        } else {
            DesktopDbError::OpenFailed
        }
    })?;
    let mut header = [0u8; SQLITE_HEADER_PREFIX_LEN];
    file.read_exact(&mut header)
        .map_err(|_| DesktopDbError::OpenFailed)?;
    Ok(header_marks_wal_mode(&header))
}

/// True when `header` starts with the SQLite magic string and carries a WAL
/// format version (offsets 18 and 19; `1` is the rollback journal).
fn header_marks_wal_mode(header: &[u8]) -> bool {
    header.len() >= SQLITE_HEADER_PREFIX_LEN
        && header[..SQLITE_MAGIC.len()] == SQLITE_MAGIC[..]
        && (header[18] == SQLITE_WAL_FORMAT_VERSION || header[19] == SQLITE_WAL_FORMAT_VERSION)
}

/// Opens the store read-only. Never creates, never writes.
///
/// A WAL-mode store fails closed with [`DesktopDbError::WalUnsupported`]: the
/// WAL format cannot be read without creating `-wal`/`-shm` and writing read
/// locks into the wal-index, so the file is inspected byte-wise first and
/// SQLite is never asked to open it. Header read failures fail closed with
/// [`DesktopDbError::OpenFailed`] for the same reason. Converting a WAL store
/// back to rollback-journal mode is a write operation outside this surface.
///
/// Residual risk: because header inspection and SQLite open are separate
/// operations, an external replacement of the file in between (TOCTOU) can
/// still introduce WAL side effects; see the module docs.
pub fn open_readonly(path: &Path) -> Result<DesktopDb, DesktopDbError> {
    if detect_wal_mode(path)? {
        return Err(DesktopDbError::WalUnsupported);
    }
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|_| DesktopDbError::OpenFailed)?;
    let user_version = query_user_version(&conn)?;
    if user_version > DESKTOP_DB_SCHEMA_VERSION {
        return Err(DesktopDbError::VersionTooNew {
            found: user_version,
            supported: DESKTOP_DB_SCHEMA_VERSION,
        });
    }
    Ok(DesktopDb {
        conn,
        path: path.to_path_buf(),
        user_version,
    })
}

/// Reads `PRAGMA user_version` without modifying the file.
///
/// Fails closed with [`DesktopDbError::WalUnsupported`] for a WAL-mode store,
/// exactly like [`open_readonly`].
pub fn read_user_version(path: &Path) -> Result<i64, DesktopDbError> {
    Ok(open_readonly(path)?.user_version())
}

/// Opens the desktop's own store, creating or migrating it forward.
///
/// A newer database is rejected before any write. An existing older database
/// is backed up to `desktop.sqlite.bak.<version>` before the migration runs.
pub fn open_or_migrate(path: &Path) -> Result<DesktopDb, DesktopDbError> {
    let existed = path.exists();
    let mut conn = Connection::open(path).map_err(|_| DesktopDbError::OpenFailed)?;
    let found = query_user_version(&conn)?;
    if found > DESKTOP_DB_SCHEMA_VERSION {
        return Err(DesktopDbError::VersionTooNew {
            found,
            supported: DESKTOP_DB_SCHEMA_VERSION,
        });
    }
    if found < DESKTOP_DB_SCHEMA_VERSION {
        if existed {
            std::fs::copy(path, backup_path(path, found))
                .map_err(|_| DesktopDbError::BackupFailed)?;
        }
        apply_migrations(&mut conn, found)?;
    }
    let user_version = query_user_version(&conn)?;
    Ok(DesktopDb {
        conn,
        path: path.to_path_buf(),
        user_version,
    })
}

fn apply_migrations(conn: &mut Connection, found: i64) -> Result<(), DesktopDbError> {
    let transaction = conn
        .transaction()
        .map_err(|_| DesktopDbError::MigrationFailed)?;
    for (target, sql) in MIGRATIONS {
        if target <= found {
            continue;
        }
        transaction
            .execute_batch(sql)
            .map_err(|_| DesktopDbError::MigrationFailed)?;
        transaction
            .execute_batch(&format!("PRAGMA user_version = {target};"))
            .map_err(|_| DesktopDbError::MigrationFailed)?;
    }
    transaction
        .commit()
        .map_err(|_| DesktopDbError::MigrationFailed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_codes_are_stable() {
        assert_eq!(DesktopDbError::Missing.code(), "DESKTOP_DB_MISSING");
        assert_eq!(DesktopDbError::OpenFailed.code(), "DESKTOP_DB_OPEN_FAILED");
        assert_eq!(
            DesktopDbError::VersionTooNew {
                found: 9,
                supported: DESKTOP_DB_SCHEMA_VERSION
            }
            .code(),
            "DESKTOP_DB_VERSION_TOO_NEW"
        );
        assert_eq!(
            DesktopDbError::WalUnsupported.code(),
            "DESKTOP_DB_WAL_UNSUPPORTED"
        );
        assert_eq!(
            DesktopDbError::SchemaMissing.code(),
            "DESKTOP_DB_SCHEMA_MISSING"
        );
        assert_eq!(
            DesktopDbError::BackupFailed.code(),
            "DESKTOP_DB_BACKUP_FAILED"
        );
        assert_eq!(
            DesktopDbError::MigrationFailed.code(),
            "DESKTOP_DB_MIGRATION_FAILED"
        );
    }

    #[test]
    fn wal_mode_is_detected_from_the_header_without_opening_sqlite() {
        let mut legacy = [0u8; SQLITE_HEADER_PREFIX_LEN];
        legacy[..SQLITE_MAGIC.len()].copy_from_slice(SQLITE_MAGIC);
        legacy[18] = 1;
        legacy[19] = 1;
        assert!(!header_marks_wal_mode(&legacy));

        let mut wal = legacy;
        wal[18] = SQLITE_WAL_FORMAT_VERSION;
        wal[19] = SQLITE_WAL_FORMAT_VERSION;
        assert!(header_marks_wal_mode(&wal));

        let mut read_only_wal = legacy;
        read_only_wal[19] = SQLITE_WAL_FORMAT_VERSION;
        assert!(header_marks_wal_mode(&read_only_wal));

        assert!(!header_marks_wal_mode(
            b"this is definitely not a sqlite database"
        ));
        assert!(!header_marks_wal_mode(&[]));
    }

    #[test]
    fn version_too_new_display_names_both_versions_without_paths() {
        let rendered = DesktopDbError::VersionTooNew {
            found: 7,
            supported: DESKTOP_DB_SCHEMA_VERSION,
        }
        .to_string();
        assert!(rendered.contains("DESKTOP_DB_VERSION_TOO_NEW"));
        assert!(rendered.contains('7'));
        assert!(rendered.contains(&DESKTOP_DB_SCHEMA_VERSION.to_string()));
    }

    #[test]
    fn backup_path_appends_the_observed_version() {
        let path = Path::new("/synthetic/desktop.sqlite");
        assert_eq!(
            backup_path(path, 1),
            Path::new("/synthetic/desktop.sqlite.bak.1")
        );
        assert_eq!(
            backup_path(path, 0),
            Path::new("/synthetic/desktop.sqlite.bak.0")
        );
    }

    #[test]
    fn default_path_uses_the_documented_file_name() {
        assert_eq!(
            default_db_path(Path::new("/synthetic/data")),
            Path::new("/synthetic/data/desktop.sqlite")
        );
    }

    #[test]
    fn migrations_are_forward_only_and_contiguous() {
        assert_eq!(MIGRATIONS.len() as i64, DESKTOP_DB_SCHEMA_VERSION);
        for (index, (target, sql)) in MIGRATIONS.iter().enumerate() {
            assert_eq!(*target, index as i64 + 1);
            assert!(sql.contains("CREATE TABLE"));
        }
    }
}
