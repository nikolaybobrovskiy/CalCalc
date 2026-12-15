# AK0/0.3 — Service Profile Reference (`profile service;`)

Extends `profile data;` with SQLite schemas, allowlisted parameterized SQL queries, compile-time tenant isolation, capability-bounded handlers, static transactions, and named HTTP routes. May `import` `core` or `data` modules (`M.fn(args)`).

## 1. Schema & SQLite Storage Mapping
At most **one** `schema` declaration per module in Stage 1.
```text
schema db_name (sqlite) {
    table SharedTbl (shared) { Id: i64 pk, Uid: Uuid @codec(uuid_text_upper_d) unique }
    table TenantTbl (tenant: UserId) {
        UserId: Uuid @codec(uuid_text_upper_d),
        ItemId: i64,
        Flag: bool @codec(sqlite_bool_int),
        At: Instant @codec(utc_ticks_text_trimmed),
        Note: Option<string>,
        pk (UserId, ItemId),
        triggers (TrigInsert, TrigUpdate),
    }
}
```
- **Type -> SQLite affinity -> required codec:**
  - `i64` -> `INTEGER` (no codec)
  - `string` -> `TEXT` (no codec)
  - `Date` -> `TEXT` (`@codec(date_iso)`, `YYYY-MM-DD`)
  - `decimal96` (`Decimal`) -> `BLOB` (`@codec(decimal96_blob)`, 16 bytes: little-endian `lo, mid, hi, flags`, validated decimal96 parts; not a numeric SQL sort key)
  - `Bytes` -> `BLOB` (no codec)
  - `bool` -> `INTEGER` (`@codec(sqlite_bool_int)`, `0`/`1` only)
  - `Uuid` -> `TEXT` (`@codec(uuid_text_lower_d)` for strict RFC 4122 lowercase or `@codec(uuid_text_upper_d)` for uppercase writes and case-insensitive D reads; JSON always writes lowercase)
  - `Instant` -> `TEXT` (`@codec(utc_ticks_text_trimmed)`, canonical `yyyy-MM-dd HH:mm:ss[.FFFFFFF]` trimmed, **BINARY** collation, verified on startup)
- **Nullability & physical verification:** `Option<T>` permits SQL `NULL` and requires the same column codec as `T`. Non-`Option` columns require `NOT NULL` or a real rowid alias (not inline `INTEGER PRIMARY KEY DESC` or `WITHOUT ROWID`). `pk (...)` verifies exact column order; `unique` verifies a real non-partial UNIQUE key without extra expressions; `triggers(...)` is checked bidirectionally against `sqlite_master`. On `(tenant: C)` tables, `C` MUST be non-null `Uuid` with either UUID codec. All bindings of `:tenant_user` in a query must agree.
- All listed codecs are mandatory on their schema types. `text_enum` is recognized but unsupported in Stage 1. Query parameter annotations may disambiguate, never override conflicting bindings. A build with schema requires trusted DDL or a reference DB and the DQS=0 verifier. Startup and writer reopen check exact verifier SQLite version, schema fingerprint and canonical UTC rows.

## 2. Allowlisted SQL Queries & Tenant Isolation
```text
query (read | write) name([@codec(...)] p: Type, ...) -> (one<T> | optional<T> | many<T> | affected_rows | unit)
on db_name(Table1, ...) scope(shared | tenant)
sql """ ... """
```
- Return expression types: `one<T> -> Result<T, DbError>`, `optional<T> -> Result<Option<T>, DbError>`, `many<T> -> Result<List<T>, DbError>`, `affected_rows -> Result<i64, DbError>`, `unit -> Result<unit, DbError>`.
- **Closed Stage-1 SQL subset:**
  - Single `SELECT` (`FROM`, `INNER JOIN ... ON`, `WHERE`, `GROUP BY`, `HAVING`, `ORDER BY`, `LIMIT`, `OFFSET`, `SELECT EXISTS(SELECT ...)`) with explicit column projections (`SELECT *` forbidden).
  - Single-row `INSERT INTO T (cols) VALUES (...) [ON CONFLICT (cols) DO NOTHING | DO UPDATE SET ... [WHERE ...]] [RETURNING cols]`.
  - Direct `UPDATE T SET ... [WHERE ...] [RETURNING cols]` and `DELETE FROM T [WHERE ...] [RETURNING cols]`.
  - **Allowed SQL functions ONLY:** `COUNT`, `COALESCE`, `MIN`, `MAX`, `SUM`, `LOWER`, `UPPER`, `LENGTH`, `ABS`, `IFNULL`, `NULLIF`.
  - `SELECT`, `RETURNING`, `VALUES`, and `SET` (including UPSERT) require provable logical types. `NULL` fits only nullable targets. Scalar operations propagate nullability; `/`, `%`, scalar subqueries, `NULLIF`, `SUM` and aggregate `MIN`/`MAX` are nullable. `COUNT` is non-null. `COALESCE`/`IFNULL` require compatible arguments and are nullable only if all inputs are nullable. `NULLIF` also requires compatible arguments. `CASE WHEN` results must agree, and are nullable if any branch is nullable or `ELSE` is absent.
  - To assign a codec column use a typed parameter (codec inferred from direct binding or explicitly annotated), a compatible column with the identical codec, or literal `NULL` for `Option<T>`. No raw string/number literals or computed writes to these columns.
  - **Projection & parameter typing:** projection column count and logical types must match `T` (1 column for scalars, exact field count & types for structs). Parameters `:name` are type-checked against bound columns; `RETURNING` requires `one`/`optional`/`many`, requires `db.read(T)` + `db.write(T)`, and is forbidden on tables with `triggers(...)`.
- **Forbidden:** multiple statements, `?`/`$p`/`@p` params, `WITH` CTE, `LEFT`/`RIGHT`/`FULL`/`CROSS`/`NATURAL` joins, implicit comma joins, `INSERT ... SELECT`, multi-row `VALUES`, `UPDATE ... FROM`, `REPLACE`, `SELECT *`, `RETURNING *`, arbitrary SQLite functions.
- **Tenant isolation:** any query touching a `(tenant: C)` table MUST declare `scope(tenant)` (implicitly injecting non-spoofable `:tenant_user: Uuid`; never declare `tenant_user` as a parameter!). Every `FROM`/`JOIN` relation of a tenant table is verified independently by relation identity (after aliasing `FROM T a`, qualify as `a.C`, never `T.C`) for a top-level `AND`-conjunct `C = :tenant_user` (never under `OR`/`NOT`). `INSERT` must set `C` to `:tenant_user`; `ON CONFLICT` must target a declared PK/unique index containing `C`; `UPDATE`/`DO UPDATE` may never mutate `C`.

## 3. Capabilities, Handlers & Transactions
```text
handler name(p: Type, ...) -> RetType [in transaction(read | write)]
caps(auth.user, clock.utc, db.read(T1, ...), db.write(T2, ...)) { ... }
```
- `clock_utc_now() -> Instant` requires `clock.utc` (allowed inside transactions).
- `db.write(T)` authorizes modifying `T` and local conflict/WHERE predicates on `T`; reading via `SELECT` or `RETURNING` requires `db.read(T)`.
- **Transactions:** `transaction(read | write) { ... }` ALWAYS evaluates to `Result<T, DbError>`.
  - `Result::Ok(v)` commits; `Result::Err(e)` or `?` rolls back; `rollback(v)` (allowed ONLY lexically inside the owning `transaction` block, type `Never`) rolls back and returns `Result::Ok(v)` (unifying `T` with `typeof(v)`).
  - **Strict `DbError` propagation:** inside any transaction or `in transaction(...)` helper, a `Result<_, DbError>` MUST either be immediately propagated with `?` OR be returned directly as the tail expression of the `transaction(...)` block / `in transaction` helper (never bound in `let`, passed as an argument, or matched). The runtime additionally enforces rollback-only transaction poisoning on any `DbError`.
  - Write queries require `transaction(write)` or `in transaction(write)`. Nested `transaction(...)` is forbidden.
  - Helper handlers with `in transaction(mode)` run synchronously on the caller's single SQLite transaction connection and cannot be route targets.
  - Full writer queue → `Busy`. Reads share the request cancellation flag. Dropping the waiting write future races `Running → Committing` atomically; cancellation wins only from `Running`. Never report cancellation for a committed write.

## 4. Named HTTP Routes, Ordering & Responses
```text
route route_name (GET|POST|PUT|PATCH|DELETE) "/path/{id:int}" auth(user | public)
    [body(req: BodyDto) on_body_error(err_fn)]
    -> handler_name(args...)
```
- Axum 0.8 paths start with `/`; at most 26 whole typed segments: `{x:int}` (Int32 -> `i64`), `{x:i64}`, `{x:Uuid}`, `{x:string}`. Reject `/:legacy`, any segment starting with `:` or `*`, catch-alls, malformed braces or unnamed parameters. Lower `{x:int}` to `{x}` and validate the constraint separately.
- **Route uniqueness:** route paths are normalized by replacing `{param:constraint}` with `{}`; overlapping `(method, shape)` routes or differing parameter names on the same path shape are compile-time errors.
- **Request lifecycle:** (1) validate path constraints (404 on mismatch) -> (2) enforce `auth(user)` (401 on failure; default generated server uses `DenyAllAuth` — production deployments supply their own `AuthProvider`) -> (3) decode JSON body (default max 2 MiB; failures invoke pure `on_body_error(err: BodyDecodeError) -> HttpResponse`) -> (4) invoke handler with drop-based cancellation guard.
- `BodyDecodeError` variants: `BodyDecodeError::NullBody`, `BodyDecodeError::Malformed(jerr: JsonError)`.
- `DbError` variants: `DbError::Busy`, `DbError::Constraint(code: string)`, `DbError::CorruptData(detail: string)`, `DbError::CommitFailed`, `DbError::Cancelled`, `DbError::Io`.
- Application-agnostic responses: `HttpResponse::Empty(status)` and `HttpResponse::Json(status, content_type, json_encode(dto))`.
