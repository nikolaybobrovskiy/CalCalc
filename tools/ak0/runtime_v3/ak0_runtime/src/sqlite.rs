//! Dedicated blocking SQLite writer worker (`BEGIN IMMEDIATE`, panic-isolated, async bounded queue),
//! bounded multi-connection read pool (`BEGIN DEFERRED`), startup schema fingerprint & canonical
//! timestamp guards, rollback-only error poisoning, cancellation state machine, and optional test
//! fault injection.

use std::cell::RefCell;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use ak0_compat::sqlite_codecs::CodecError;
use ak0_compat::types::is_canonical_utc_ticks_text_trimmed;
use rusqlite::config::DbConfig;
use rusqlite::functions::FunctionFlags;
use rusqlite::types::ValueRef;
use rusqlite::{Connection, ErrorCode, OpenFlags, Transaction, TransactionBehavior};
use sha2::{Digest, Sha256};
use tokio::sync::{mpsc, Semaphore};

use crate::auth::AuthenticatedUser;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DbError {
    Busy,
    Constraint(String),
    CorruptData(String),
    CommitFailed,
    Cancelled,
    Io,
}

impl From<CodecError> for DbError {
    fn from(e: CodecError) -> Self {
        DbError::CorruptData(e.0)
    }
}

pub fn map_rusqlite_err(err: rusqlite::Error) -> DbError {
    match &err {
        rusqlite::Error::SqliteFailure(ffi, msg) => match ffi.code {
            ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked => DbError::Busy,
            ErrorCode::ConstraintViolation => DbError::Constraint(
                msg.clone()
                    .unwrap_or_else(|| format!("{}", ffi.extended_code)),
            ),
            _ => DbError::Io,
        },
        rusqlite::Error::QueryReturnedNoRows => {
            DbError::CorruptData("Expected 1 row, got 0".into())
        }
        _ => DbError::Io,
    }
}

/// Control-flow outcome inside a `transaction(read | write)` closure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TxOutcome<T> {
    Commit(T),
    Rollback(T),
}

#[repr(u8)]
#[derive(Clone, Copy)]
enum TxPhase {
    Running,
    Cancelled,
    Committing,
    Committed,
}

// One per write, not per request: a handler can execute multiple transactions.
struct WriteState(AtomicU8);

impl WriteState {
    fn new() -> Self {
        Self(AtomicU8::new(TxPhase::Running as u8))
    }

    fn claim(&self, next: TxPhase) -> bool {
        self.0
            .compare_exchange(
                TxPhase::Running as u8,
                next as u8,
                Ordering::SeqCst,
                Ordering::SeqCst,
            )
            .is_ok()
    }

    fn check(&self, flag: &AtomicBool) -> Result<(), DbError> {
        if flag.load(Ordering::SeqCst) {
            self.claim(TxPhase::Cancelled);
        }
        if self.0.load(Ordering::SeqCst) == TxPhase::Cancelled as u8 {
            return Err(DbError::Cancelled);
        }
        Ok(())
    }

    fn begin_commit(&self, flag: &AtomicBool) -> Result<(), DbError> {
        if flag.load(Ordering::SeqCst) {
            self.claim(TxPhase::Cancelled);
        }
        self.claim(TxPhase::Committing)
            .then_some(())
            .ok_or(DbError::Cancelled)
    }

    fn commit(&self, tx: Transaction<'_>, flag: &AtomicBool) -> Result<(), DbError> {
        self.begin_commit(flag)?;
        tx.commit().map_err(|_| DbError::CommitFailed)?;
        self.0.store(TxPhase::Committed as u8, Ordering::SeqCst);
        Ok(())
    }
}

// Dropping the waiting future (including HTTP disconnect) races the writer
// on the SAME atomic, rather than signalling a second flag after a final load.
struct CancelOnDrop(Arc<WriteState>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.claim(TxPhase::Cancelled);
    }
}

#[cfg(feature = "fault-injection")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FaultPoint {
    BeforeQuery(String),
    AfterQuery(String),
    BeforeCommit,
}

#[cfg(feature = "fault-injection")]
pub trait FaultHook: Send + Sync + 'static {
    fn check(&self, point: FaultPoint) -> Result<(), DbError>;
}

/// Borrowed transaction handle passed exclusively by generated AK0 Rust code.
/// Enforces runtime rollback-only poisoning after any recorded `DbError` (defense-in-depth).
pub struct TxContext<'conn> {
    tx: &'conn Transaction<'conn>,
    user: Option<AuthenticatedUser>,
    cancelled: Arc<AtomicBool>,
    poisoned: RefCell<Option<DbError>>,
    #[cfg(feature = "fault-injection")]
    fault: Option<Arc<dyn FaultHook>>,
}

impl<'conn> TxContext<'conn> {
    pub fn principal(&self) -> Option<AuthenticatedUser> {
        self.user
    }

    pub fn conn(&self) -> &Transaction<'conn> {
        self.tx
    }

    /// Records a database/codec/cancellation error on this transaction, marking it rollback-only.
    pub fn record_err(&self, err: DbError) -> DbError {
        let mut slot = self.poisoned.borrow_mut();
        if slot.is_none() {
            *slot = Some(err.clone());
        }
        err
    }

    fn take_poisoned(&self) -> Option<DbError> {
        self.poisoned.borrow_mut().take()
    }

    pub fn tenant_user(&self) -> Result<ak0_compat::Uuid, DbError> {
        self.user.map(|u| u.user_id()).ok_or_else(|| {
            self.record_err(DbError::CorruptData(
                "Missing AuthenticatedUser in tenant query".into(),
            ))
        })
    }

    pub fn check_before_query(&self, _query_name: &str) -> Result<(), DbError> {
        if self.cancelled.load(Ordering::SeqCst) {
            return Err(self.record_err(DbError::Cancelled));
        }
        #[cfg(feature = "fault-injection")]
        if let Some(ref f) = self.fault {
            if let Err(e) = f.check(FaultPoint::BeforeQuery(_query_name.to_string())) {
                return Err(self.record_err(e));
            }
        }
        Ok(())
    }

    pub fn check_after_query(&self, _query_name: &str) -> Result<(), DbError> {
        #[cfg(feature = "fault-injection")]
        if let Some(ref f) = self.fault {
            if let Err(e) = f.check(FaultPoint::AfterQuery(_query_name.to_string())) {
                return Err(self.record_err(e));
            }
        }
        if self.cancelled.load(Ordering::SeqCst) {
            return Err(self.record_err(DbError::Cancelled));
        }
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct SqliteRuntimeConfig {
    pub db_path: PathBuf,
    pub busy_timeout_ms: u32,
    pub writer_queue_capacity: usize,
    pub read_pool_size: usize,
    pub expected_sqlite_version: Option<String>,
    pub expected_schema_fingerprint: Option<String>,
    pub expected_tables: Vec<String>,
    pub canonical_utc_columns: Vec<(String, String)>,
}

impl SqliteRuntimeConfig {
    pub fn new(db_path: impl Into<PathBuf>) -> Self {
        Self {
            db_path: db_path.into(),
            busy_timeout_ms: 5000,
            writer_queue_capacity: 256,
            read_pool_size: 4,
            expected_sqlite_version: None,
            expected_schema_fingerprint: None,
            expected_tables: Vec::new(),
            canonical_utc_columns: Vec::new(),
        }
    }
}

// Return true if the connection must be discarded before the next job.
type WriteJob = Box<dyn FnOnce(&mut Connection) -> bool + Send + 'static>;

pub struct SqliteRuntime {
    db_path: PathBuf,
    busy_timeout_ms: u32,
    writer_tx: mpsc::Sender<WriteJob>,
    read_sem: Arc<Semaphore>,
    read_pool: Arc<Mutex<Vec<Connection>>>,
    #[cfg(feature = "fault-injection")]
    fault: Option<Arc<dyn FaultHook>>,
}

/// Configure the SQL dialect identically for the verifier, readers and every writer open.
pub fn configure_checked_sql(conn: &Connection) -> rusqlite::Result<()> {
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_DQS_DML, false)?;
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_DQS_DDL, false)?;
    // SQLite promotes overflowing integer operations to REAL. Check the actual
    // result *before* column affinity or a parent expression can coerce it.
    conn.create_scalar_function(
        "ak0_require_i64",
        1,
        FunctionFlags::SQLITE_UTF8
            | FunctionFlags::SQLITE_DETERMINISTIC
            | FunctionFlags::SQLITE_DIRECTONLY,
        |ctx| match ctx.get_raw(0) {
            ValueRef::Null => Ok(None),
            ValueRef::Integer(n) => Ok(Some(n)),
            _ => Err(rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CONSTRAINT_FUNCTION),
                None,
            )),
        },
    )
}

fn configure_connection(conn: &Connection, busy_timeout_ms: u32) -> Result<(), rusqlite::Error> {
    configure_checked_sql(conn)?;
    conn.execute_batch(&format!(
        "PRAGMA foreign_keys = ON; PRAGMA busy_timeout = {busy_timeout_ms};"
    ))?;
    Ok(())
}

fn open_writer_connection(
    db_path: &Path,
    busy_timeout_ms: u32,
) -> Result<Connection, rusqlite::Error> {
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
    )?;
    configure_connection(&conn, busy_timeout_ms)?;
    Ok(conn)
}

fn open_reader_connection(
    db_path: &Path,
    busy_timeout_ms: u32,
) -> Result<Connection, rusqlite::Error> {
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    configure_connection(&conn, busy_timeout_ms)?;
    Ok(conn)
}

/// Computes the exact literal-preserving, length-framed SHA-256 schema fingerprint matching Python's `compute_schema_fingerprint`.
pub fn compute_schema_fingerprint(
    conn: &Connection,
    tables: &[String],
) -> Result<String, rusqlite::Error> {
    let mut sorted_tables = tables.to_vec();
    sorted_tables.sort();
    sorted_tables.dedup();
    if sorted_tables.is_empty() {
        let digest = Sha256::digest(b"");
        return Ok(hex::encode(digest));
    }
    let placeholders = vec!["?"; sorted_tables.len()].join(",");
    let sql = format!(
        "SELECT type, name, tbl_name, COALESCE(sql, '') \
         FROM sqlite_master \
         WHERE tbl_name IN ({placeholders}) \
           AND type IN ('table', 'index', 'trigger') \
         ORDER BY type, tbl_name, name"
    );
    let mut stmt = conn.prepare(&sql)?;
    let params: Vec<&dyn rusqlite::ToSql> = sorted_tables
        .iter()
        .map(|s| s as &dyn rusqlite::ToSql)
        .collect();
    let rows = stmt.query_map(params.as_slice(), |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
        ))
    })?;
    let mut lines = Vec::new();
    for r in rows {
        let (t, n, tbl, ddl) = r?;
        lines.push(format!(
            "{}:{t}|{}:{n}|{}:{tbl}|{}:{ddl}",
            t.len(),
            n.len(),
            tbl.len(),
            ddl.len()
        ));
    }
    let canonical = lines.join("\n");
    Ok(hex::encode(Sha256::digest(canonical.as_bytes())))
}

/// Verifies at startup that all existing non-null `utc_ticks_text_trimmed` rows are canonical,
/// guaranteeing exact SQLite BINARY TEXT comparison semantics.
fn verify_canonical_utc_columns(
    conn: &Connection,
    columns: &[(String, String)],
) -> Result<(), String> {
    for (table, col) in columns {
        let esc_t = table.replace('"', "\"\"");
        let esc_c = col.replace('"', "\"\"");
        let sql = format!(r#"SELECT "{esc_c}" FROM "{esc_t}" WHERE "{esc_c}" IS NOT NULL"#);
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("Failed to scan canonical timestamp column {table}.{col}: {e}"))?;
        let mut rows = stmt.query([]).map_err(|e| {
            format!("Failed to query canonical timestamp column {table}.{col}: {e}")
        })?;
        while let Some(row) = rows
            .next()
            .map_err(|e| format!("Failed reading {table}.{col}: {e}"))?
        {
            let s: String = row.get(0).map_err(|e| {
                format!("Non-TEXT value in utc_ticks_text_trimmed column {table}.{col}: {e}")
            })?;
            if !is_canonical_utc_ticks_text_trimmed(&s) {
                return Err(format!(
                    "Non-canonical utc_ticks_text_trimmed value '{s}' found in {table}.{col} at startup"
                ));
            }
        }
    }
    Ok(())
}

impl SqliteRuntime {
    fn verified_writer(cfg: &SqliteRuntimeConfig) -> Result<Connection, String> {
        if let Some(expected) = &cfg.expected_sqlite_version {
            let actual = rusqlite::version();
            if expected != actual {
                return Err(format!(
                    "SQLite version mismatch: expected {expected}, actual {actual}"
                ));
            }
        }
        let writer_conn = open_writer_connection(&cfg.db_path, cfg.busy_timeout_ms)
            .map_err(|e| format!("Failed to open/configure SQLite writer connection: {e}"))?;

        // Enable and verify WAL mode on disk-backed databases
        let mode: String = writer_conn
            .query_row("PRAGMA journal_mode = WAL;", [], |r| r.get(0))
            .map_err(|e| format!("Failed to set PRAGMA journal_mode=WAL: {e}"))?;
        if !mode.eq_ignore_ascii_case("wal") {
            return Err(format!("Expected SQLite WAL journal_mode, got '{mode}'"));
        }

        // Startup trusted schema fingerprint guard
        if let Some(ref expected_fp) = cfg.expected_schema_fingerprint {
            let actual_fp = compute_schema_fingerprint(&writer_conn, &cfg.expected_tables)
                .map_err(|e| format!("Failed to compute startup schema fingerprint: {e}"))?;
            if actual_fp != *expected_fp {
                return Err(format!(
                    "SQLite schema fingerprint drift detected at startup: expected {expected_fp}, actual {actual_fp}"
                ));
            }
        }

        // Startup canonical timestamp verification for utc_ticks_text_trimmed columns
        verify_canonical_utc_columns(&writer_conn, &cfg.canonical_utc_columns)?;
        Ok(writer_conn)
    }

    pub fn open(cfg: SqliteRuntimeConfig) -> Result<Arc<Self>, String> {
        let mut writer_conn = Self::verified_writer(&cfg)?;
        let pool_size = cfg.read_pool_size.max(1);
        let mut readers = Vec::with_capacity(pool_size);
        for _ in 0..pool_size {
            let rc = open_reader_connection(&cfg.db_path, cfg.busy_timeout_ms)
                .map_err(|e| format!("Failed to open SQLite reader connection: {e}"))?;
            readers.push(rc);
        }

        let (writer_tx, mut writer_rx) =
            mpsc::channel::<WriteJob>(cfg.writer_queue_capacity.max(1));
        let worker_cfg = cfg.clone();
        thread::Builder::new()
            .name("ak0-sqlite-writer".into())
            .spawn(move || {
                while let Some(job) = writer_rx.blocking_recv() {
                    let discard =
                        catch_unwind(AssertUnwindSafe(|| job(&mut writer_conn))).unwrap_or(true);
                    if discard || !writer_conn.is_autocommit() {
                        drop(writer_conn);
                        // Fail closed: dropping the receiver also resolves queued callers with Io.
                        writer_conn = match Self::verified_writer(&worker_cfg) {
                            Ok(fresh) => fresh,
                            Err(_) => break,
                        };
                    }
                }
            })
            .map_err(|e| format!("Failed to spawn SQLite writer worker: {e}"))?;

        Ok(Arc::new(Self {
            db_path: cfg.db_path,
            busy_timeout_ms: cfg.busy_timeout_ms,
            writer_tx,
            read_sem: Arc::new(Semaphore::new(pool_size)),
            read_pool: Arc::new(Mutex::new(readers)),
            #[cfg(feature = "fault-injection")]
            fault: None,
        }))
    }

    #[cfg(feature = "fault-injection")]
    pub fn open_with_fault(
        cfg: SqliteRuntimeConfig,
        hook: Arc<dyn FaultHook>,
    ) -> Result<Arc<Self>, String> {
        let rt = Self::open(cfg)?;
        let mut inner = Arc::try_unwrap(rt).ok().expect("fresh Arc");
        inner.fault = Some(hook);
        Ok(Arc::new(inner))
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    /// Executes an entire `transaction(write)` synchronously on the dedicated panic-isolated writer worker
    /// using `BEGIN IMMEDIATE`. Automatically rolls back on error, recorded poison error, explicit
    /// `TxOutcome::Rollback`, cancellation (checked before enqueue, before BEGIN, between queries,
    /// and immediately after BeforeCommit prior to COMMIT), or panic (`Drop` guard).
    pub async fn run_write_tx<T, F>(
        &self,
        user: Option<AuthenticatedUser>,
        cancelled: Arc<AtomicBool>,
        body: F,
    ) -> Result<T, DbError>
    where
        T: Send + 'static,
        F: FnOnce(&TxContext<'_>) -> Result<TxOutcome<T>, DbError> + Send + 'static,
    {
        let state = Arc::new(WriteState::new());
        state.check(&cancelled)?;
        let guard = CancelOnDrop(Arc::clone(&state));
        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<Result<T, DbError>>();
        #[cfg(feature = "fault-injection")]
        let fault = self.fault.clone();

        let job: WriteJob = Box::new(move |conn: &mut Connection| {
            let outcome: Result<T, DbError> = (|| {
                state.check(&cancelled)?;
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(map_rusqlite_err)?;
                state.check(&cancelled)?;
                let ctx = TxContext {
                    tx: &tx,
                    user,
                    cancelled: Arc::clone(&cancelled),
                    poisoned: RefCell::new(None),
                    #[cfg(feature = "fault-injection")]
                    fault: fault.clone(),
                };
                let body_res = body(&ctx);
                state.check(&cancelled)?;
                // Defense-in-depth: if any DbError was recorded inside this transaction, force rollback!
                if let Some(poison_err) = ctx.take_poisoned() {
                    let _ = tx.rollback();
                    return Err(poison_err);
                }
                match body_res? {
                    TxOutcome::Rollback(val) => {
                        tx.rollback().map_err(map_rusqlite_err)?;
                        Ok(val)
                    }
                    TxOutcome::Commit(val) => {
                        #[cfg(feature = "fault-injection")]
                        if let Some(ref f) = fault {
                            let result = f.check(FaultPoint::BeforeCommit);
                            state.check(&cancelled)?;
                            result?;
                        }
                        state.commit(tx, &cancelled)?;
                        Ok(val)
                    }
                }
            })();
            let discard = matches!(outcome, Err(DbError::Io | DbError::CommitFailed));
            let _ = done_tx.send(outcome);
            discard
        });

        self.writer_tx.try_send(job).map_err(|e| match e {
            mpsc::error::TrySendError::Full(_) => DbError::Busy,
            mpsc::error::TrySendError::Closed(_) => DbError::Io,
        })?;
        let result = done_rx.await.map_err(|_| DbError::Io)?;
        drop(guard);
        result
    }

    /// Executes a `transaction(read)` using `BEGIN DEFERRED` on a connection from the bounded read pool.
    pub async fn run_read_tx<T, F>(
        self: &Arc<Self>,
        user: Option<AuthenticatedUser>,
        cancelled: Arc<AtomicBool>,
        body: F,
    ) -> Result<T, DbError>
    where
        T: Send + 'static,
        F: FnOnce(&TxContext<'_>) -> Result<TxOutcome<T>, DbError> + Send + 'static,
    {
        let flag = Arc::clone(&cancelled);
        let check = move || {
            if flag.load(Ordering::SeqCst) {
                Err(DbError::Cancelled)
            } else {
                Ok(())
            }
        };
        check()?;
        let permit = self
            .read_sem
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| DbError::Io)?;
        check()?;
        let this = Arc::clone(self);
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let mut conn = {
                let mut pool = this.read_pool.lock().map_err(|_| DbError::Io)?;
                match pool.pop() {
                    Some(c) => c,
                    None => open_reader_connection(&this.db_path, this.busy_timeout_ms)
                        .map_err(map_rusqlite_err)?,
                }
            };
            let res = catch_unwind(AssertUnwindSafe(|| {
                check()?;
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Deferred)
                    .map_err(map_rusqlite_err)?;
                let ctx = TxContext {
                    tx: &tx,
                    user,
                    cancelled,
                    poisoned: RefCell::new(None),
                    #[cfg(feature = "fault-injection")]
                    fault: this.fault.clone(),
                };
                check()?;
                let body_res = body(&ctx);
                check()?;
                if let Some(poison_err) = ctx.take_poisoned() {
                    let _ = tx.rollback();
                    return Err(poison_err);
                }
                match body_res? {
                    TxOutcome::Rollback(val) => {
                        tx.rollback().map_err(map_rusqlite_err)?;
                        Ok(val)
                    }
                    TxOutcome::Commit(val) => {
                        tx.commit().map_err(|_| DbError::CommitFailed)?;
                        Ok(val)
                    }
                }
            }));

            match res {
                Ok(val) => {
                    if let Ok(mut pool) = this.read_pool.lock() {
                        pool.push(conn);
                    }
                    val
                }
                Err(_) => {
                    // Recover pool slot cleanly if read closure panicked
                    if !conn.is_autocommit() {
                        let _ = conn.execute_batch("ROLLBACK");
                    }
                    if conn.is_autocommit() {
                        if let Ok(mut pool) = this.read_pool.lock() {
                            pool.push(conn);
                        }
                    } else if let Ok(fresh) =
                        open_reader_connection(&this.db_path, this.busy_timeout_ms)
                    {
                        if let Ok(mut pool) = this.read_pool.lock() {
                            pool.push(fresh);
                        }
                    }
                    Err(DbError::Io)
                }
            }
        })
        .await
        .map_err(|_| DbError::Io)?
    }

    pub fn busy_timeout_ms(&self) -> u32 {
        self.busy_timeout_ms
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_db(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "ak0_rt_unit_{tag}_{}_{:?}.db",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_file(&p);
        p
    }

    #[test]
    fn arithmetic_guard_checks_storage_class_without_casting() {
        let conn = Connection::open_in_memory().unwrap();
        configure_checked_sql(&conn).unwrap();
        let checked = |expr: &str| {
            conn.query_row(&format!("SELECT ak0_require_i64({expr})"), [], |row| {
                row.get::<_, Option<i64>>(0)
            })
            .map_err(map_rusqlite_err)
        };
        assert_eq!(checked("NULL + 1"), Ok(None));
        assert_eq!(checked("1 / 0"), Ok(None));
        assert_eq!(checked("9223372036854775806 + 1"), Ok(Some(i64::MAX)));
        assert_eq!(checked("-9223372036854775808"), Ok(Some(i64::MIN)));
        for expr in [
            "1.0",
            "'42'",
            "9223372036854775807 + 1",
            "9223372036854775807 * 2",
            "-9223372036854775808 - 1",
            "-(-9223372036854775808)",
            "-9223372036854775808 / -1",
        ] {
            assert!(
                matches!(checked(expr), Err(DbError::Constraint(_))),
                "{expr}"
            );
        }
    }

    #[test]
    fn fingerprint_preserves_string_literal_whitespace() {
        let c1 = Connection::open_in_memory().unwrap();
        c1.execute_batch("CREATE TABLE T (Id INTEGER PRIMARY KEY, V TEXT NOT NULL DEFAULT 'a b');")
            .unwrap();
        let c2 = Connection::open_in_memory().unwrap();
        c2.execute_batch(
            "CREATE TABLE T (Id INTEGER PRIMARY KEY, V TEXT NOT NULL DEFAULT 'a  b');",
        )
        .unwrap();
        let f1 = compute_schema_fingerprint(&c1, &["T".to_string()]).unwrap();
        let f2 = compute_schema_fingerprint(&c2, &["T".to_string()]).unwrap();
        assert_ne!(f1, f2);
    }

    #[tokio::test]
    async fn writer_recovers_after_panic_and_rolls_back_poisoned_tx() {
        let path = temp_db("panic_poison");
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch("CREATE TABLE A (X INTEGER PRIMARY KEY);")
                .unwrap();
        }
        let rt = SqliteRuntime::open(SqliteRuntimeConfig::new(&path)).unwrap();
        let flag = Arc::new(AtomicBool::new(false));

        // 1. Panic inside write tx -> rollback AND next write succeeds!
        let r_panic: Result<(), DbError> = rt
            .run_write_tx(None, Arc::clone(&flag), |ctx| {
                ctx.conn().execute("INSERT INTO A VALUES (1)", []).unwrap();
                panic!("simulated panic");
            })
            .await;
        assert_eq!(r_panic, Err(DbError::Io));

        let r_next = rt
            .run_write_tx(None, Arc::clone(&flag), |ctx| {
                ctx.conn().execute("INSERT INTO A VALUES (2)", []).unwrap();
                Ok(TxOutcome::Commit(()))
            })
            .await;
        assert_eq!(r_next, Ok(()));

        // 2. Poisoned tx (recorded DbError swallowed by closure) MUST still roll back!
        let r_poison = rt
            .run_write_tx(None, Arc::clone(&flag), |ctx| {
                ctx.conn().execute("INSERT INTO A VALUES (3)", []).unwrap();
                let err = ctx
                    .conn()
                    .execute("INSERT INTO A VALUES (2)", [])
                    .unwrap_err();
                let _swallowed = ctx.record_err(map_rusqlite_err(err));
                Ok(TxOutcome::Commit(99))
            })
            .await;
        assert!(matches!(r_poison, Err(DbError::Constraint(_))));

        // Only row 2 should exist in A!
        let c = Connection::open(&path).unwrap();
        let vals: Vec<i64> = c
            .prepare("SELECT X FROM A ORDER BY X")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(vals, vec![2]);
        let _ = std::fs::remove_file(&path);
    }

    #[cfg(feature = "fault-injection")]
    #[tokio::test]
    async fn cancel_during_before_commit_rolls_back() {
        struct CancelInBeforeCommit(Arc<AtomicBool>);
        impl FaultHook for CancelInBeforeCommit {
            fn check(&self, point: FaultPoint) -> Result<(), DbError> {
                if point == FaultPoint::BeforeCommit {
                    self.0.store(true, Ordering::SeqCst);
                }
                Ok(())
            }
        }
        let path = temp_db("cancel_bc");
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch("CREATE TABLE A (X INTEGER PRIMARY KEY);")
                .unwrap();
        }
        let flag = Arc::new(AtomicBool::new(false));
        let rt = SqliteRuntime::open_with_fault(
            SqliteRuntimeConfig::new(&path),
            Arc::new(CancelInBeforeCommit(Arc::clone(&flag))),
        )
        .unwrap();
        let res = rt
            .run_write_tx(None, Arc::clone(&flag), |ctx| {
                ctx.conn().execute("INSERT INTO A VALUES (1)", []).unwrap();
                Ok(TxOutcome::Commit(()))
            })
            .await;
        assert_eq!(res, Err(DbError::Cancelled));
        let c = Connection::open(&path).unwrap();
        let count: i64 = c
            .query_row("SELECT COUNT(*) FROM A", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn startup_rejects_mismatched_sqlite_version() {
        let mut cfg = SqliteRuntimeConfig::new(temp_db("version"));
        cfg.expected_sqlite_version = Some(format!("{}.0", rusqlite::version()));
        let error = SqliteRuntime::open(cfg).err().unwrap();
        assert!(error.contains("SQLite version mismatch"));
    }

    #[tokio::test]
    async fn read_tx_respects_cancellation_flag() {
        let mut cfg = SqliteRuntimeConfig::new(temp_db("read_cancel"));
        cfg.read_pool_size = 1;
        let rt = SqliteRuntime::open(cfg).unwrap();
        let permit = rt.read_sem.acquire().await.unwrap();
        let flag = Arc::new(AtomicBool::new(true));
        let read = || rt.run_read_tx(None, flag.clone(), |_| Ok(TxOutcome::Commit(1)));
        let mut first = std::pin::pin!(read());
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        use std::future::Future;
        use std::task::Poll;
        assert_eq!(
            first.as_mut().poll(&mut cx),
            Poll::Ready(Err(DbError::Cancelled))
        );
        flag.store(false, Ordering::SeqCst);
        let mut waiting = std::pin::pin!(read());
        assert!(waiting.as_mut().poll(&mut cx).is_pending());
        flag.store(true, Ordering::SeqCst);
        drop(permit);
        assert_eq!(waiting.await, Err(DbError::Cancelled));
        flag.store(false, Ordering::SeqCst);
        let inside = flag.clone();
        assert_eq!(
            rt.run_read_tx(None, flag.clone(), move |ctx| {
                inside.store(true, Ordering::SeqCst);
                ctx.check_after_query("read")?;
                Ok(TxOutcome::Commit(()))
            })
            .await,
            Err(DbError::Cancelled)
        );
    }

    #[tokio::test]
    async fn writer_queue_saturation_returns_busy_or_backpressure() {
        use std::future::Future;
        let mut cfg = SqliteRuntimeConfig::new(temp_db("queue"));
        cfg.writer_queue_capacity = 1;
        let rt = SqliteRuntime::open(cfg).unwrap();
        let (entered, ready) = tokio::sync::oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let db = rt.clone();
        let active = tokio::spawn(async move {
            db.run_write_tx(None, Default::default(), move |_| {
                entered.send(()).unwrap();
                wait.recv_timeout(std::time::Duration::from_secs(5))
                    .unwrap();
                Ok(TxOutcome::Commit(()))
            })
            .await
        });
        ready.await.unwrap();
        let submit = || rt.run_write_tx(None, Default::default(), |_| Ok(TxOutcome::Commit(7)));
        let mut queued = std::pin::pin!(submit());
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        assert!(queued.as_mut().poll(&mut cx).is_pending());
        assert_eq!(submit().await, Err(DbError::Busy));
        release.send(()).unwrap();
        assert_eq!(active.await.unwrap(), Ok(()));
        assert_eq!(queued.await, Ok(7));
    }

    #[tokio::test]
    async fn dropped_waiter_cancels_running_writer() {
        let path = temp_db("drop");
        let c = Connection::open(&path).unwrap();
        c.execute_batch("CREATE TABLE T (Id INTEGER PRIMARY KEY)")
            .unwrap();
        let rt = SqliteRuntime::open(SqliteRuntimeConfig::new(path)).unwrap();
        let (entered, ready) = tokio::sync::oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let db = rt.clone();
        let active = tokio::spawn(async move {
            db.run_write_tx(None, Default::default(), move |ctx| {
                ctx.conn().execute("INSERT INTO T VALUES (1)", []).unwrap();
                entered.send(()).unwrap();
                wait.recv_timeout(std::time::Duration::from_secs(5))
                    .unwrap();
                Ok(TxOutcome::Commit(()))
            })
            .await
        });
        ready.await.unwrap();
        active.abort();
        assert!(active.await.unwrap_err().is_cancelled());
        release.send(()).unwrap();
        // A subsequent write is a barrier: rollback must already be visible.
        let count = rt
            .run_write_tx(None, Default::default(), |ctx| {
                let n: i64 = ctx
                    .conn()
                    .query_row("SELECT count(*) FROM T", [], |r| r.get(0))
                    .unwrap();
                Ok(TxOutcome::Commit(n))
            })
            .await;
        assert_eq!(count, Ok(0));
    }

    #[tokio::test]
    async fn write_tx_state_machine_and_reopen_rechecks_schema() {
        let flag = AtomicBool::new(false);
        let state = Arc::new(WriteState::new());
        drop(CancelOnDrop(state.clone()));
        assert_eq!(state.begin_commit(&flag), Err(DbError::Cancelled));
        let state = Arc::new(WriteState::new());
        state.begin_commit(&flag).unwrap();
        drop(CancelOnDrop(state.clone()));
        assert_eq!(state.0.load(Ordering::SeqCst), TxPhase::Committing as u8);
        let mut c = Connection::open_in_memory().unwrap();
        let state = Arc::new(WriteState::new());
        state.commit(c.transaction().unwrap(), &flag).unwrap();
        drop(CancelOnDrop(state.clone()));
        assert_eq!(state.0.load(Ordering::SeqCst), TxPhase::Committed as u8);

        for drift in [
            "ALTER TABLE T ADD COLUMN Extra TEXT",
            "INSERT INTO T VALUES ('invalid')",
        ] {
            let path = temp_db("reopen");
            let c = Connection::open(&path).unwrap();
            c.execute_batch("CREATE TABLE T (At TEXT NOT NULL)")
                .unwrap();
            let mut cfg = SqliteRuntimeConfig::new(&path);
            cfg.expected_tables = vec!["T".into()];
            cfg.expected_schema_fingerprint =
                Some(compute_schema_fingerprint(&c, &cfg.expected_tables).unwrap());
            cfg.expected_sqlite_version = Some(rusqlite::version().into());
            cfg.canonical_utc_columns = vec![("T".into(), "At".into())];
            let rt = SqliteRuntime::open(cfg).unwrap();
            c.execute_batch(drift).unwrap();
            let panic_result: Result<(), _> = rt
                .run_write_tx(None, Default::default(), |_| {
                    panic!("discard writer");
                })
                .await;
            assert_eq!(panic_result, Err(DbError::Io));
            let next = rt
                .run_write_tx(None, Default::default(), |_| Ok(TxOutcome::Commit(1)))
                .await;
            assert_eq!(next, Err(DbError::Io));
        }
    }

    #[test]
    fn startup_rejects_non_canonical_utc_ticks_text() {
        let path = temp_db("non_canon_ts");
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(
                "CREATE TABLE E (Id INTEGER PRIMARY KEY, Ts TEXT NOT NULL);
                 INSERT INTO E VALUES (1, '2026-01-01 00:00:00.500');",
            )
            .unwrap();
        }
        let mut cfg = SqliteRuntimeConfig::new(&path);
        cfg.canonical_utc_columns = vec![("E".into(), "Ts".into())];
        let res = SqliteRuntime::open(cfg);
        assert!(res.is_err());
        let _ = std::fs::remove_file(&path);
    }
}
