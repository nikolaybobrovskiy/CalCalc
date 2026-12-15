//! Exact-runtime SQLite (DQS_DML=0, DQS_DDL=0) build-time query & schema verifier for AK0/0.3.

use std::collections::BTreeSet;
use std::io::{self, Read};

use ak0_runtime::compute_schema_fingerprint;
use ak0_runtime::sqlite::configure_checked_sql;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
struct VerifyRequest {
    ddl_sql: Option<String>,
    db_path: Option<String>,
    tables: Vec<String>,
    queries: Vec<VerifyQuery>,
}

#[derive(Deserialize)]
struct VerifyQuery {
    name: String,
    sql: String,
    params: Vec<String>,
    projection: Vec<String>,
}

// SQLite §3.1: order matters (e.g. TEXTINT has INTEGER affinity).
fn affinity(declared: &str) -> &'static str {
    let ty = declared.to_ascii_uppercase();
    if ty.contains("INT") {
        "INTEGER"
    } else if ty.contains("CHAR") || ty.contains("CLOB") || ty.contains("TEXT") {
        "TEXT"
    } else if ty.is_empty() || ty.contains("BLOB") {
        "BLOB"
    } else if ty.contains("REAL") || ty.contains("FLOA") || ty.contains("DOUB") {
        "REAL"
    } else {
        "NUMERIC"
    }
}

#[derive(Serialize)]
struct VerifyResponse {
    ok: bool,
    dqs_zero: bool,
    sqlite_version: String,
    schema_fingerprint: String,
}

fn main() {
    if let Err(msg) = run() {
        eprintln!("{msg}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), String> {
    let mut input = String::new();
    io::stdin()
        .read_to_string(&mut input)
        .map_err(|e| format!("Failed to read stdin: {e}"))?;
    let req: VerifyRequest =
        serde_json::from_str(&input).map_err(|e| format!("Invalid JSON request: {e}"))?;

    let conn = if let Some(ref path) = req.db_path {
        Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| format!("Failed to open reference DB '{path}': {e}"))?
    } else {
        Connection::open_in_memory().map_err(|e| format!("open_in_memory failed: {e}"))?
    };
    // DQS must already be disabled when applying the reference DDL.
    configure_checked_sql(&conn).map_err(|e| format!("Failed to configure checked SQL: {e}"))?;
    if req.db_path.is_none() {
        if let Some(ref ddl) = req.ddl_sql {
            conn.execute_batch(ddl)
                .map_err(|e| format!("Failed to apply DDL: {e}"))?;
        }
    }

    for q in &req.queries {
        let stmt = conn
            .prepare(&q.sql)
            .map_err(|e| format!("Query '{}' failed SQLite prepare (DQS=0): {e}", q.name))?;

        if stmt.column_count() != q.projection.len() {
            return Err(format!(
                "Query '{}' projection count: expected {}, got {}",
                q.name,
                q.projection.len(),
                stmt.column_count()
            ));
        }
        // SQLite exposes decltype for source columns, not arbitrary expressions.
        // Expression types and nullability are proved on the compiler AST.
        for (i, (col, expected)) in stmt.columns().iter().zip(&q.projection).enumerate() {
            if let Some(declared) = col.decl_type() {
                if affinity(declared) != expected {
                    return Err(format!(
                        "Query '{}' projection #{}: expected {expected}, got {declared}",
                        q.name,
                        i + 1
                    ));
                }
            }
        }

        let mut actual_params: BTreeSet<String> = BTreeSet::new();
        for idx in 1..=stmt.parameter_count() {
            let pname = stmt.parameter_name(idx).ok_or_else(|| {
                format!(
                    "Query '{}' contains unnamed positional parameter at index {idx}",
                    q.name
                )
            })?;
            let stripped = pname.strip_prefix(':').ok_or_else(|| {
                format!(
                    "Query '{}' parameter '{pname}' must use ':name' syntax",
                    q.name
                )
            })?;
            actual_params.insert(stripped.to_string());
        }
        let expected_params: BTreeSet<String> = q.params.iter().cloned().collect();
        if actual_params != expected_params {
            return Err(format!(
                "Query '{}' SQLite parameter mismatch: expected {:?}, actual {:?}",
                q.name, expected_params, actual_params
            ));
        }
    }

    let fp = compute_schema_fingerprint(&conn, &req.tables)
        .map_err(|e| format!("Failed to compute schema fingerprint: {e}"))?;

    let resp = VerifyResponse {
        ok: true,
        dqs_zero: true,
        sqlite_version: conn
            .query_row("SELECT sqlite_version()", [], |r| r.get(0))
            .map_err(|e| format!("Failed to read verifier SQLite version: {e}"))?,
        schema_fingerprint: fp,
    };
    println!("{}", serde_json::to_string(&resp).unwrap());
    Ok(())
}
