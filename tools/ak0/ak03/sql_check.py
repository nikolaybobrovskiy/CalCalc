"""Stage-1 SQL allowlist AST parser, compile-time tenant isolation verifier, and SQLite DDL verification."""

from __future__ import annotations

import hashlib
import json
import sqlite3
import subprocess
from dataclasses import dataclass, replace
from pathlib import Path

from ak03.ast import (
    LANGUAGE_V3,
    T_BOOL,
    T_BYTES,
    T_DATE,
    T_DEC96,
    T_I64,
    T_INSTANT,
    T_STRING,
    T_UUID,
    ColumnDecl,
    Diagnostic,
    QueryDecl,
    SchemaDecl,
    TableDecl,
    Token,
    TypeRef,
    t_option,
)

# SQL keywords forbidden in Stage 1 allowlist
FORBIDDEN_SQL_KEYWORDS = frozenset(
    {
        "WITH",
        "UNION",
        "INTERSECT",
        "EXCEPT",
        "REPLACE",
        "PRAGMA",
        "ATTACH",
        "DETACH",
        "CREATE",
        "DROP",
        "ALTER",
        "VACUUM",
        "REINDEX",
        "SAVEPOINT",
        "RELEASE",
        "BEGIN",
        "COMMIT",
        "ROLLBACK",
        "EXPLAIN",
    }
)

FORBIDDEN_JOIN_PREFIXES = frozenset({"RIGHT", "FULL", "OUTER", "CROSS", "NATURAL"})

# Strict positive allowlist of pure, side-effect-free Stage-1 SQL functions
ALLOWED_SQL_FUNCTIONS = frozenset(
    {
        "COUNT",
        "COALESCE",
        "MIN",
        "MAX",
        "SUM",
        "LOWER",
        "UPPER",
        "LENGTH",
        "INSTR",
        "ABS",
        "IFNULL",
        "NULLIF",
    }
)


_LOWER = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")
_UPPER = str.maketrans("abcdefghijklmnopqrstuvwxyz", "ABCDEFGHIJKLMNOPQRSTUVWXYZ")


def _fold(name: str) -> str:
    return name.translate(_LOWER)  # SQLite NOCASE is ASCII only.


SQL_NULL = TypeRef("<SQL NULL>")  # polymorphic bottom, only assignable to Option<T>
SQL_AFFINITY = {
    T_I64: "INTEGER", T_BOOL: "INTEGER", T_BYTES: "BLOB", T_DEC96: "BLOB",
    T_STRING: "TEXT", T_UUID: "TEXT", T_INSTANT: "TEXT", T_DATE: "TEXT",
}
SQL_CODECS = {
    T_UUID: ("uuid_text_upper_d", "uuid_text_lower_d"), T_INSTANT: ("utc_ticks_text_trimmed",),
    T_DATE: ("date_iso",), T_DEC96: ("decimal96_blob", "decimal96_text"), T_BOOL: ("sqlite_bool_int",),
}


def _storage(ty: TypeRef, codec: str | None) -> str:
    if codec in ("decimal96_text", "text_enum"):
        return "TEXT"
    return SQL_AFFINITY.get(_unwrap_opt(ty)[1], "NULL")


def validate_codec_for_type(codec: str | None, ty: TypeRef, site: Token | None, *,
                            column: bool = False, text_enums: frozenset[str] = frozenset()) -> None:
    _, base = _unwrap_opt(ty)
    if base.name in text_enums:
        expected = ("text_enum",)
    elif base not in SQL_AFFINITY:
        raise Diagnostic("SQL_UNSUPPORTED_FORM", f"No SQLite representation for '{ty}'", site, language=LANGUAGE_V3)
    else:
        expected = SQL_CODECS.get(base, ())
    if codec is None:
        if column and expected:
            choices = " or ".join(f"@codec({c})" for c in expected)
            raise Diagnostic("SQL_CODEC_REQUIRED", f"Column of type '{ty}' requires {choices}", site, language=LANGUAGE_V3)
    elif codec == "text_enum" and codec not in expected:
        raise Diagnostic("UNSUPPORTED_CODEC", "text_enum requires an @json(string_enum) unit enum", site, language=LANGUAGE_V3)
    elif codec not in expected:
        raise Diagnostic("SQL_TYPE_MISMATCH", f"Codec '{codec}' is incompatible with '{ty}'", site, language=LANGUAGE_V3)


def _unwrap_opt(ty: TypeRef) -> tuple[bool, TypeRef]:
    if ty == SQL_NULL:
        return True, SQL_NULL
    if ty.name == "Option" and len(ty.args) == 1:
        return True, ty.args[0]
    return False, ty


def _sql_types_compatible(param_ty: TypeRef, col_ty: TypeRef, *, is_write_assign: bool) -> bool:
    p_opt, p_base = _unwrap_opt(param_ty)
    c_opt, c_base = _unwrap_opt(col_ty)
    if p_base != c_base:
        return False
    if is_write_assign and p_opt and not c_opt:
        return False
    return True


@dataclass(frozen=True)
class SqlTok:
    kind: str  # "ID" | "QID" | "PARAM" | "BAD_PARAM" | "STR" | "NUM" | "SYM" | "EOF"
    text: str
    value: str
    pos: int


def tokenize_sql(sql: str, tok: Token | None) -> list[SqlTok]:
    out: list[SqlTok] = []
    i = 0
    n = len(sql)
    while i < n:
        ch = sql[i]
        if ch in " \t\r\n":
            i += 1
            continue
        # Line comment --
        if ch == "-" and i + 1 < n and sql[i + 1] == "-":
            while i < n and sql[i] != "\n":
                i += 1
            continue
        # Block comment /* ... */
        if ch == "/" and i + 1 < n and sql[i + 1] == "*":
            end = sql.find("*/", i + 2)
            if end < 0:
                raise Diagnostic("SQL_SYNTAX", "Unterminated SQL block comment", tok, language=LANGUAGE_V3)
            i = end + 2
            continue
        # Double-quoted identifier "..."
        if ch == '"':
            start = i
            i += 1
            buf: list[str] = []
            while i < n:
                if sql[i] == '"':
                    if i + 1 < n and sql[i + 1] == '"':
                        buf.append('"')
                        i += 2
                    else:
                        i += 1
                        break
                else:
                    buf.append(sql[i])
                    i += 1
            else:
                raise Diagnostic("SQL_SYNTAX", "Unterminated double-quoted SQL identifier", tok, language=LANGUAGE_V3)
            out.append(SqlTok("QID", sql[start:i], "".join(buf), start))
            continue
        # Bracket-quoted or backtick-quoted identifier (in DDL introspection)
        if ch in ("[", "`"):
            close = "]" if ch == "[" else "`"
            start = i
            i += 1
            buf = []
            while i < n and sql[i] != close:
                buf.append(sql[i])
                i += 1
            if i >= n:
                raise Diagnostic("SQL_SYNTAX", "Unterminated quoted SQL identifier", tok, language=LANGUAGE_V3)
            i += 1
            out.append(SqlTok("QID", sql[start:i], "".join(buf), start))
            continue
        # Single-quoted SQL string literal '...'
        if ch == "'":
            start = i
            i += 1
            buf = []
            while i < n:
                if sql[i] == "'":
                    if i + 1 < n and sql[i + 1] == "'":
                        buf.append("'")
                        i += 2
                    else:
                        i += 1
                        break
                else:
                    buf.append(sql[i])
                    i += 1
            else:
                raise Diagnostic("SQL_SYNTAX", "Unterminated SQL string literal", tok, language=LANGUAGE_V3)
            out.append(SqlTok("STR", sql[start:i], "".join(buf), start))
            continue
        # Named parameter :name
        if ch == ":" and i + 1 < n and (sql[i + 1].isalpha() or sql[i + 1] == "_"):
            start = i
            i += 1
            while i < n and (sql[i].isalnum() or sql[i] == "_"):
                i += 1
            name = sql[start + 1 : i]
            out.append(SqlTok("PARAM", sql[start:i], name, start))
            continue
        # Forbidden positional / alternate parameters (?, ?1, $x, @x)
        if ch in ("?", "$", "@"):
            start = i
            i += 1
            while i < n and (sql[i].isalnum() or sql[i] == "_"):
                i += 1
            out.append(SqlTok("BAD_PARAM", sql[start:i], sql[start:i], start))
            continue
        # Two-char operators
        two = sql[i : i + 2]
        if two in ("<=", ">=", "!=", "<>", "||"):
            out.append(SqlTok("SYM", two, two, i))
            i += 2
            continue
        if ch in "(),.;=<>+-*/%":
            out.append(SqlTok("SYM", ch, ch, i))
            i += 1
            continue
        if ch.isdigit():
            start = i
            while i < n and (sql[i].isdigit() or sql[i] == "."):
                i += 1
            out.append(SqlTok("NUM", sql[start:i], sql[start:i], start))
            continue
        if ch.isalpha() or ch == "_":
            start = i
            while i < n and (sql[i].isalnum() or sql[i] == "_"):
                i += 1
            word = sql[start:i]
            out.append(SqlTok("ID", word, word, start))
            continue
        raise Diagnostic("SQL_SYNTAX", f"Unexpected SQL character {ch!r}", tok, language=LANGUAGE_V3)
    out.append(SqlTok("EOF", "", "", n))
    return out


# Lightweight SQL expression AST for tenant-predicate, effect, & typed projection analysis
@dataclass(frozen=True)
class SqlExpr:
    kind: str  # "and" | "or" | "not" | "cmp" | "col" | "param" | "lit" | "exists" | "subquery" | "call" | "other"
    op: str = ""
    args: tuple["SqlExpr", ...] = ()
    table: str | None = None
    column: str | None = None
    name: str | None = None
    subquery: "SelectStmt | None" = None


@dataclass(frozen=True)
class TableRef:
    table_name: str
    alias: str
    explicit_alias: bool = False
    relation_id: int = 0
    null_extended: bool = False


@dataclass(frozen=True)
class SelectStmt:
    select_exprs: tuple[SqlExpr, ...]
    select_aliases: tuple[str | None, ...]
    from_tables: tuple[TableRef, ...]
    join_ons: tuple[SqlExpr, ...]
    where: SqlExpr | None
    group_by: tuple[SqlExpr, ...] = ()
    having: SqlExpr | None = None
    order_by: tuple[SqlExpr, ...] = ()
    limit: SqlExpr | None = None
    offset: SqlExpr | None = None


@dataclass(frozen=True)
class OnConflictClause:
    target_cols: tuple[str, ...]
    updates: tuple[tuple[str, SqlExpr], ...]
    where: SqlExpr | None


@dataclass(frozen=True)
class InsertStmt:
    table_name: str
    columns: tuple[str, ...]
    values: tuple[SqlExpr, ...]
    on_conflict: OnConflictClause | None
    returning_exprs: tuple[SqlExpr, ...] = ()

    @property
    def has_returning(self) -> bool:
        return len(self.returning_exprs) > 0


@dataclass(frozen=True)
class UpdateStmt:
    table: TableRef
    updates: tuple[tuple[str, SqlExpr], ...]
    where: SqlExpr | None
    returning_exprs: tuple[SqlExpr, ...] = ()

    @property
    def has_returning(self) -> bool:
        return len(self.returning_exprs) > 0


@dataclass(frozen=True)
class DeleteStmt:
    table: TableRef
    where: SqlExpr | None
    returning_exprs: tuple[SqlExpr, ...] = ()

    @property
    def has_returning(self) -> bool:
        return len(self.returning_exprs) > 0


@dataclass(frozen=True)
class ProjectedColumn:
    table_name: str | None
    col_name: str | None
    expr_kind: str
    logical_type: TypeRef
    codec: str | None


@dataclass(frozen=True)
class CheckedSql:
    stmt_kind: str  # "SELECT" | "INSERT" | "UPDATE" | "DELETE"
    executable_sql: str  # same lowered text for the exact-runtime verifier and Rust emitter
    omitted_codecs: frozenset[tuple[str, str]]  # nullable omissions still need a physical DEFAULT check
    read_tables: frozenset[str]
    write_tables: frozenset[str]
    params_used: frozenset[str]
    uses_tenant_user: bool
    param_codecs: dict[str, str | None]
    projected_columns: tuple[ProjectedColumn, ...]
    has_returning: bool


class _SqlParser:
    def __init__(self, tokens: list[SqlTok], site: Token):
        self.tokens = tokens
        self.pos = 0
        self.site = site
        self.params_used: set[str] = set()
        self.selects: list[SelectStmt] = []  # postorder, including nested SELECTs
        self._guards: list[tuple[int, str]] = []
        self._next_rel_id = 0

    def _alloc_rel_id(self) -> int:
        rid = self._next_rel_id
        self._next_rel_id += 1
        return rid

    def peek(self, k: int = 0) -> SqlTok:
        idx = self.pos + k
        return self.tokens[idx] if idx < len(self.tokens) else self.tokens[-1]

    def bump(self) -> SqlTok:
        t = self.peek()
        if t.kind != "EOF":
            self.pos += 1
        return t

    def at_kw(self, kw: str, k: int = 0) -> bool:
        t = self.peek(k)
        return t.kind == "ID" and t.value.translate(_UPPER) == kw

    def at_sym(self, sym: str, k: int = 0) -> bool:
        t = self.peek(k)
        return t.kind == "SYM" and t.value == sym

    def expect_kw(self, kw: str) -> SqlTok:
        if not self.at_kw(kw):
            raise Diagnostic(
                "SQL_SYNTAX", f"Expected SQL keyword '{kw}', found {self.peek().text!r}", self.site, language=LANGUAGE_V3
            )
        return self.bump()

    def expect_sym(self, sym: str) -> SqlTok:
        if not self.at_sym(sym):
            raise Diagnostic(
                "SQL_SYNTAX", f"Expected SQL '{sym}', found {self.peek().text!r}", self.site, language=LANGUAGE_V3
            )
        return self.bump()

    def expect_ident(self) -> str:
        t = self.peek()
        if t.kind in ("ID", "QID"):
            self.bump()
            return t.value
        raise Diagnostic("SQL_SYNTAX", f"Expected SQL identifier, found {t.text!r}", self.site, language=LANGUAGE_V3)

    def _scan_global_restrictions(self) -> None:
        non_eof = [t for t in self.tokens if t.kind != "EOF"]
        if not non_eof:
            raise Diagnostic("SQL_SYNTAX", "SQL query cannot be empty", self.site, language=LANGUAGE_V3)
        for idx, t in enumerate(non_eof):
            if t.kind == "BAD_PARAM":
                raise Diagnostic(
                    "SQL_PARAMETER_MISMATCH",
                    f"Unsupported SQL parameter syntax {t.text!r}; only named ':param' parameters are allowed",
                    self.site,
                    language=LANGUAGE_V3,
                )
            if t.kind == "QID" and t.text.startswith(("[", "`")):
                raise Diagnostic(
                    "SQL_SYNTAX",
                    f"Use standard double-quoted SQL identifiers instead of {t.text!r}",
                    self.site,
                    language=LANGUAGE_V3,
                )
            if t.kind == "SYM" and t.value == ";":
                if idx != len(non_eof) - 1:
                    raise Diagnostic(
                        "SQL_MULTIPLE_STATEMENTS",
                        "Multiple SQL statements in one query literal are forbidden",
                        self.site,
                        language=LANGUAGE_V3,
                    )
            if t.kind == "ID":
                up = t.value.translate(_UPPER)
                if up in FORBIDDEN_SQL_KEYWORDS:
                    raise Diagnostic(
                        "SQL_UNSUPPORTED_FORM",
                        f"SQL keyword '{up}' is not in the Stage-1 provable SQL allowlist",
                        self.site,
                        language=LANGUAGE_V3,
                    )
                if up in FORBIDDEN_JOIN_PREFIXES:
                    raise Diagnostic(
                        "SQL_UNSUPPORTED_FORM",
                        f"Join modifier '{up}' is not supported in Stage-1 SQL allowlist (use INNER JOIN)",
                        self.site,
                        language=LANGUAGE_V3,
                    )

    def parse_stmt(self):
        self._scan_global_restrictions()
        t = self.peek()
        if t.kind != "ID":
            raise Diagnostic("SQL_UNSUPPORTED_FORM", f"Unsupported SQL start token {t.text!r}", self.site, language=LANGUAGE_V3)
        kw = t.value.translate(_UPPER)
        if kw == "SELECT":
            stmt = self._parse_select()
        elif kw == "INSERT":
            stmt = self._parse_insert()
        elif kw == "UPDATE":
            stmt = self._parse_update()
        elif kw == "DELETE":
            stmt = self._parse_delete()
        else:
            raise Diagnostic("SQL_UNSUPPORTED_FORM", f"Unsupported SQL statement '{kw}'", self.site, language=LANGUAGE_V3)
        if self.at_sym(";"):
            self.bump()
        if self.peek().kind != "EOF":
            raise Diagnostic(
                "SQL_MULTIPLE_STATEMENTS",
                f"Unexpected trailing SQL tokens starting at {self.peek().text!r}",
                self.site,
                language=LANGUAGE_V3,
            )
        return stmt

    def _parse_table_ref(self, *, null_extended: bool = False) -> TableRef:
        tname = self.expect_ident()
        if self.at_sym("."):
            raise Diagnostic(
                "SQL_UNSUPPORTED_FORM",
                "Attached/schema-qualified table names (db.table) are forbidden",
                self.site,
                language=LANGUAGE_V3,
            )
        alias = tname
        explicit_alias = False
        if self.at_kw("AS"):
            self.bump()
            alias = self.expect_ident()
            explicit_alias = True
        elif self.peek().kind in ("ID", "QID") and self.peek().value.translate(_UPPER) not in (
            "WHERE",
            "JOIN",
            "INNER",
            "LEFT",
            "ON",
            "SET",
            "ORDER",
            "GROUP",
            "LIMIT",
            "OFFSET",
            "HAVING",
            "VALUES",
            "RETURNING",
        ):
            alias = self.expect_ident()
            explicit_alias = True
        return TableRef(tname, alias, explicit_alias=explicit_alias, relation_id=self._alloc_rel_id(), null_extended=null_extended)

    def _parse_returning(self) -> tuple[SqlExpr, ...]:
        if not self.at_kw("RETURNING"):
            return ()
        self.bump()
        exprs: list[SqlExpr] = []
        while True:
            if self.at_sym("*"):
                raise Diagnostic(
                    "SQL_UNSUPPORTED_FORM",
                    "RETURNING * is not supported in Stage 1; list returned columns explicitly",
                    self.site,
                    language=LANGUAGE_V3,
                )
            e = self._parse_expr()
            if self.at_kw("AS"):
                self.bump()
                self.expect_ident()
            exprs.append(e)
            if self.at_sym(","):
                self.bump()
            else:
                break
        return tuple(exprs)

    def _parse_select(self) -> SelectStmt:
        self.expect_kw("SELECT")
        if self.at_kw("DISTINCT") or self.at_kw("ALL"):
            self.bump()
        select_exprs: list[SqlExpr] = []
        select_aliases: list[str | None] = []
        while True:
            if self.at_sym("*"):
                raise Diagnostic(
                    "SQL_UNSUPPORTED_FORM",
                    "SELECT * is not supported in Stage 1; list projected columns explicitly",
                    self.site,
                    language=LANGUAGE_V3,
                )
            expr = self._parse_expr()
            sel_alias: str | None = None
            if self.at_kw("AS"):
                self.bump()
                sel_alias = self.expect_ident()
            select_exprs.append(expr)
            select_aliases.append(sel_alias)
            if self.at_sym(","):
                self.bump()
            else:
                break

        from_tables: list[TableRef] = []
        join_ons: list[SqlExpr] = []
        if self.at_kw("FROM"):
            self.bump()
            from_tables.append(self._parse_table_ref())
            if self.at_sym(","):
                raise Diagnostic(
                    "SQL_UNSUPPORTED_FORM",
                    "Implicit comma joins are not allowed; use explicit INNER JOIN ... ON",
                    self.site,
                    language=LANGUAGE_V3,
                )
            while self.at_kw("INNER") or self.at_kw("JOIN") or self.at_kw("LEFT"):
                left = self.at_kw("LEFT")
                if left or self.at_kw("INNER"):
                    self.bump()
                self.expect_kw("JOIN")
                from_tables.append(self._parse_table_ref(null_extended=left))
                self.expect_kw("ON")
                join_ons.append(self._parse_expr())

        where: SqlExpr | None = None
        if self.at_kw("WHERE"):
            self.bump()
            where = self._parse_expr()

        group_by: list[SqlExpr] = []
        if self.at_kw("GROUP"):
            self.bump()
            self.expect_kw("BY")
            while True:
                group_by.append(self._parse_expr())
                if self.at_sym(","):
                    self.bump()
                else:
                    break

        having: SqlExpr | None = None
        if self.at_kw("HAVING"):
            self.bump()
            having = self._parse_expr()

        order_by: list[SqlExpr] = []
        if self.at_kw("ORDER"):
            self.bump()
            self.expect_kw("BY")
            while True:
                order_by.append(self._parse_expr())
                if self.at_kw("ASC") or self.at_kw("DESC"):
                    self.bump()
                if self.at_sym(","):
                    self.bump()
                else:
                    break

        limit: SqlExpr | None = None
        offset: SqlExpr | None = None
        if self.at_kw("LIMIT"):
            self.bump()
            limit = self._parse_expr()
            if self.at_kw("OFFSET"):
                self.bump()
                offset = self._parse_expr()

        stmt = SelectStmt(
            select_exprs=tuple(select_exprs),
            select_aliases=tuple(select_aliases),
            from_tables=tuple(from_tables),
            join_ons=tuple(join_ons),
            where=where,
            group_by=tuple(group_by),
            having=having,
            order_by=tuple(order_by),
            limit=limit,
            offset=offset,
        )
        self.selects.append(stmt)
        return stmt

    def _parse_insert(self) -> InsertStmt:
        self.expect_kw("INSERT")
        if self.at_kw("OR"):
            raise Diagnostic(
                "SQL_UNSUPPORTED_FORM",
                "INSERT OR <conflict-action> is not allowed in Stage 1 (use explicit ON CONFLICT)",
                self.site,
                language=LANGUAGE_V3,
            )
        self.expect_kw("INTO")
        tname = self.expect_ident()
        if self.at_sym("."):
            raise Diagnostic(
                "SQL_UNSUPPORTED_FORM",
                "Attached/schema-qualified table names are forbidden",
                self.site,
                language=LANGUAGE_V3,
            )
        if not self.at_sym("("):
            raise Diagnostic(
                "SQL_UNSUPPORTED_FORM",
                "INSERT must specify an explicit column list",
                self.site,
                language=LANGUAGE_V3,
            )
        self.expect_sym("(")
        cols: list[str] = []
        while not self.at_sym(")"):
            cols.append(self.expect_ident())
            if self.at_sym(","):
                self.bump()
            else:
                break
        self.expect_sym(")")

        if self.at_kw("SELECT"):
            raise Diagnostic(
                "SQL_UNSUPPORTED_FORM",
                "INSERT ... SELECT is not supported in Stage-1 SQL allowlist",
                self.site,
                language=LANGUAGE_V3,
            )
        self.expect_kw("VALUES")
        self.expect_sym("(")
        vals: list[SqlExpr] = []
        while not self.at_sym(")"):
            vals.append(self._parse_expr())
            if self.at_sym(","):
                self.bump()
            else:
                break
        self.expect_sym(")")
        if self.at_sym(","):
            raise Diagnostic(
                "SQL_UNSUPPORTED_FORM",
                "Multi-row INSERT VALUES is not supported in Stage-1 SQL allowlist",
                self.site,
                language=LANGUAGE_V3,
            )
        if len(cols) != len(vals):
            raise Diagnostic(
                "SQL_SYNTAX",
                f"INSERT column count ({len(cols)}) does not match VALUES count ({len(vals)})",
                self.site,
                language=LANGUAGE_V3,
            )

        on_conflict: OnConflictClause | None = None
        if self.at_kw("ON"):
            self.bump()
            self.expect_kw("CONFLICT")
            if not self.at_sym("("):
                raise Diagnostic(
                    "SQL_UNSUPPORTED_FORM",
                    "ON CONFLICT must declare an explicit conflict target column list",
                    self.site,
                    language=LANGUAGE_V3,
                )
            self.expect_sym("(")
            target_cols: list[str] = []
            while not self.at_sym(")"):
                target_cols.append(self.expect_ident())
                if self.at_sym(","):
                    self.bump()
                else:
                    break
            self.expect_sym(")")
            if self.at_kw("WHERE"):
                raise Diagnostic(
                    "SQL_UNSUPPORTED_FORM",
                    "Partial-index ON CONFLICT ... WHERE target is not supported in Stage 1",
                    self.site,
                    language=LANGUAGE_V3,
                )
            self.expect_kw("DO")
            if self.at_kw("NOTHING"):
                self.bump()
                on_conflict = OnConflictClause(tuple(target_cols), (), None)
            else:
                self.expect_kw("UPDATE")
                self.expect_kw("SET")
                updates = self._parse_assignments()
                c_where: SqlExpr | None = None
                if self.at_kw("WHERE"):
                    self.bump()
                    c_where = self._parse_expr()
                on_conflict = OnConflictClause(tuple(target_cols), updates, c_where)
            if self.at_kw("ON"):
                raise Diagnostic(
                    "SQL_UNSUPPORTED_FORM",
                    "Multiple ON CONFLICT clauses are not supported in Stage 1",
                    self.site,
                    language=LANGUAGE_V3,
                )

        ret_exprs = self._parse_returning()
        return InsertStmt(tname, tuple(cols), tuple(vals), on_conflict, ret_exprs)

    def _parse_update(self) -> UpdateStmt:
        self.expect_kw("UPDATE")
        if self.at_kw("OR"):
            raise Diagnostic("SQL_UNSUPPORTED_FORM", "UPDATE OR <action> is not allowed in Stage 1", self.site, language=LANGUAGE_V3)
        table = self._parse_table_ref()
        self.expect_kw("SET")
        updates = self._parse_assignments()
        if self.at_kw("FROM"):
            raise Diagnostic(
                "SQL_UNSUPPORTED_FORM", "UPDATE ... FROM is not supported in Stage-1 SQL allowlist", self.site, language=LANGUAGE_V3
            )
        where: SqlExpr | None = None
        if self.at_kw("WHERE"):
            self.bump()
            where = self._parse_expr()
        ret_exprs = self._parse_returning()
        return UpdateStmt(table, updates, where, ret_exprs)

    def _parse_delete(self) -> DeleteStmt:
        self.expect_kw("DELETE")
        self.expect_kw("FROM")
        table = self._parse_table_ref()
        where: SqlExpr | None = None
        if self.at_kw("WHERE"):
            self.bump()
            where = self._parse_expr()
        ret_exprs = self._parse_returning()
        return DeleteStmt(table, where, ret_exprs)

    def _parse_assignments(self) -> tuple[tuple[str, SqlExpr], ...]:
        assigns: list[tuple[str, SqlExpr]] = []
        while True:
            col = self.expect_ident()
            self.expect_sym("=")
            val = self._parse_expr()
            assigns.append((col, val))
            if self.at_sym(","):
                self.bump()
            else:
                break
        return tuple(assigns)

    def _parse_expr(self) -> SqlExpr:
        return self._parse_or()

    def _parse_or(self) -> SqlExpr:
        left = self._parse_and()
        while self.at_kw("OR"):
            self.bump()
            right = self._parse_and()
            left = SqlExpr("or", "OR", (left, right))
        return left

    def _parse_and(self) -> SqlExpr:
        left = self._parse_not()
        while self.at_kw("AND"):
            self.bump()
            right = self._parse_not()
            left = SqlExpr("and", "AND", (left, right))
        return left

    def _parse_not(self) -> SqlExpr:
        if self.at_kw("NOT"):
            self.bump()
            return SqlExpr("not", "NOT", (self._parse_not(),))
        return self._parse_cmp()

    def _parse_cmp(self) -> SqlExpr:
        left = self._parse_add()
        if self.at_kw("IS"):
            self.bump()
            neg = False
            if self.at_kw("NOT"):
                self.bump()
                neg = True
            right = self._parse_add()
            return SqlExpr("cmp", "IS NOT" if neg else "IS", (left, right))
        if self.peek().kind == "SYM" and self.peek().value in ("=", "!=", "<>", "<", "<=", ">", ">="):
            op = self.bump().value
            right = self._parse_add()
            return SqlExpr("cmp", op, (left, right))
        return left

    def _arithmetic(self, start: int, op: str, *args: SqlExpr) -> SqlExpr:
        # Record the exact operand span, including grouping, but not trailing
        # comments. Guard *each* intermediate, even in a predicate or subquery.
        last = self.tokens[self.pos - 1]
        self._guards.append((start, " ak0_require_i64("))
        self._guards.append((last.pos + len(last.text), ")"))
        return SqlExpr("other", op, args)

    def executable_sql(self, sql: str) -> str:
        # Insert only at parser boundaries. Equal offsets (left-associative
        # chains or nested negation) always insert identical delimiters.
        parts = []
        cursor = 0
        for pos, text in sorted(self._guards):
            parts.extend((sql[cursor:pos], text))
            cursor = pos
        parts.append(sql[cursor:])
        return "".join(parts)

    def _parse_add(self) -> SqlExpr:
        start = self.peek().pos
        left = self._parse_mul()
        while self.peek().kind == "SYM" and self.peek().value in ("+", "-"):
            op = self.bump().value
            right = self._parse_mul()
            left = self._arithmetic(start, op, left, right)
        return left

    def _parse_mul(self) -> SqlExpr:
        start = self.peek().pos
        left = self._parse_concat()
        while self.peek().kind == "SYM" and self.peek().value in ("*", "/", "%"):
            op = self.bump().value
            right = self._parse_concat()
            left = self._arithmetic(start, op, left, right)
        return left

    def _parse_concat(self) -> SqlExpr:
        left = self._parse_primary()
        while self.at_sym("||"):
            self.bump()
            left = SqlExpr("other", "||", (left, self._parse_primary()))
        return left

    def _parse_primary(self) -> SqlExpr:
        t = self.peek()
        if t.kind == "SYM" and t.value == "(":
            self.bump()
            if self.at_kw("SELECT"):
                sub = self._parse_select()
                self.expect_sym(")")
                return SqlExpr("subquery", "SUBQUERY", subquery=sub)
            inner = self._parse_expr()
            self.expect_sym(")")
            return inner
        if self.at_kw("EXISTS") and self.at_sym("(", 1):
            self.bump()
            self.expect_sym("(")
            sub = self._parse_select()
            self.expect_sym(")")
            return SqlExpr("exists", "EXISTS", subquery=sub)
        if self.at_kw("NULL"):
            self.bump()
            return SqlExpr("lit", "NULL")
        if self.at_kw("CASE"):
            self.bump()
            args: list[SqlExpr] = []
            if not self.at_kw("WHEN"):
                raise Diagnostic("SQL_UNSUPPORTED_FORM", "Use CASE WHEN ... THEN ... END", self.site, language=LANGUAGE_V3)
            while self.at_kw("WHEN"):
                self.bump()
                args.append(self._parse_expr())
                self.expect_kw("THEN")
                args.append(self._parse_expr())
            if self.at_kw("ELSE"):
                self.bump()
                args.append(self._parse_expr())
            else:
                args.append(SqlExpr("lit", "NULL"))
            self.expect_kw("END")
            return SqlExpr("other", "CASE", tuple(args))
        if t.kind == "PARAM":
            self.bump()
            self.params_used.add(t.value)
            return SqlExpr("param", name=t.value)
        if t.kind in ("NUM", "STR"):
            self.bump()
            return SqlExpr("lit", t.kind, name=t.value)
        if t.kind == "SYM" and t.value == "-":
            self.bump()
            return self._arithmetic(t.pos, "-", self._parse_primary())
        if t.kind in ("ID", "QID"):
            first = self.bump()
            # Positive allowlisted SQL function calls (COUNT, COALESCE, MIN, MAX, SUM, etc.)
            if first.kind == "ID" and self.at_sym("("):
                fn_name = first.value.translate(_UPPER)
                if fn_name not in ALLOWED_SQL_FUNCTIONS:
                    raise Diagnostic(
                        "SQL_UNSUPPORTED_FORM",
                        f"SQL function '{fn_name}' is not in the Stage-1 SQL function allowlist",
                        self.site,
                        language=LANGUAGE_V3,
                    )
                self.bump()
                cargs: list[SqlExpr] = []
                if fn_name == "COUNT" and self.at_kw("DISTINCT"):
                    self.bump()
                while not self.at_sym(")"):
                    if fn_name == "COUNT" and self.at_sym("*"):
                        self.bump()
                        cargs.append(SqlExpr("lit", "*"))
                    else:
                        cargs.append(self._parse_expr())
                    if self.at_sym(","):
                        self.bump()
                    else:
                        break
                self.expect_sym(")")
                return SqlExpr("call", fn_name, tuple(cargs))
            if self.at_sym("."):
                self.bump()
                if self.at_sym("*"):
                    raise Diagnostic(
                        "SQL_UNSUPPORTED_FORM",
                        "Wildcard 'table.*' is not supported in Stage 1; list columns explicitly",
                        self.site,
                        language=LANGUAGE_V3,
                    )
                col = self.expect_ident()
                return SqlExpr("col", table=first.value, column=col)
            return SqlExpr("col", table=None, column=first.value)
        raise Diagnostic("SQL_SYNTAX", f"Unexpected SQL expression token {t.text!r}", self.site, language=LANGUAGE_V3)


def _split_and_conjuncts(expr: SqlExpr | None) -> list[SqlExpr]:
    if expr is None:
        return []
    if expr.kind == "and":
        return _split_and_conjuncts(expr.args[0]) + _split_and_conjuncts(expr.args[1])
    return [expr]


def _find_col(tbl: TableDecl, cname: str) -> ColumnDecl | None:
    cl = _fold(cname)
    for c in tbl.columns:
        if _fold(c.name.text) == cl:
            return c
    return None


def _matches_tenant_eq(
    expr: SqlExpr,
    table_ref: TableRef,
    tenant_col: str,
    alias_to_rel: dict[str, tuple[TableRef, TableDecl]],
    unique_owner: bool,
) -> bool:
    if expr.kind != "cmp" or expr.op != "=":
        return False
    lhs, rhs = expr.args
    tcol_l = _fold(tenant_col)
    for col_e, param_e in ((lhs, rhs), (rhs, lhs)):
        if col_e.kind == "col" and param_e.kind == "param" and param_e.name == "tenant_user":
            if col_e.column is None or _fold(col_e.column) != tcol_l:
                continue
            if col_e.table is None:
                if unique_owner:
                    return True
                continue
            resolved = alias_to_rel.get(_fold(col_e.table))
            if resolved is not None and resolved[0].relation_id == table_ref.relation_id:
                return True
    return False


def _expr_contains_tenant_eq(
    expr: SqlExpr | None,
    table_ref: TableRef,
    tenant_col: str,
    alias_to_rel: dict[str, tuple[TableRef, TableDecl]],
    unique_owner: bool,
) -> bool:
    if expr is None:
        return False
    if _matches_tenant_eq(expr, table_ref, tenant_col, alias_to_rel, unique_owner):
        return True
    return any(_expr_contains_tenant_eq(a, table_ref, tenant_col, alias_to_rel, unique_owner) for a in expr.args)


def _resolve_col_decl(
    col_expr: SqlExpr,
    alias_to_rel: dict[str, tuple[TableRef, TableDecl]],
    *,
    excluded_table: TableDecl | None = None,
) -> tuple[TableDecl | None, ColumnDecl | None]:
    if col_expr.kind != "col" or col_expr.column is None:
        return None, None
    if col_expr.table is not None:
        if _fold(col_expr.table) == "excluded":
            if excluded_table is not None:
                return excluded_table, _find_col(excluded_table, col_expr.column)
            return None, None
        resolved = alias_to_rel.get(_fold(col_expr.table))
        if resolved is None:
            return None, None
        tbl = resolved[1]
        return tbl, _find_col(tbl, col_expr.column)
    found: list[tuple[TableDecl, ColumnDecl]] = []
    for _ref, tbl in alias_to_rel.values():
        c = _find_col(tbl, col_expr.column)
        if c is not None:
            found.append((tbl, c))
    return found[0] if len(found) == 1 else (None, None)


def _bind_col_param(
    col_expr: SqlExpr,
    param_expr: SqlExpr,
    alias_to_rel: dict[str, tuple[TableRef, TableDecl]],
    param_bindings: dict[str, set[tuple[TypeRef, str | None, bool]]],
    *,
    excluded_table: TableDecl | None = None,
) -> None:
    if col_expr.kind == "col" and param_expr.kind == "param" and param_expr.name is not None:
        _tbl, cdecl = _resolve_col_decl(col_expr, alias_to_rel, excluded_table=excluded_table)
        if cdecl is not None:
            param_bindings.setdefault(param_expr.name, set()).add((cdecl.ty, cdecl.codec, False))


def _collect_expr_refs(
    expr: SqlExpr | None,
    alias_to_rel: dict[str, tuple[TableRef, TableDecl]],
    schema_tables: dict[str, TableDecl],
    declared_tables: set[str],
    read_tables: set[str],
    param_bindings: dict[str, set[tuple[TypeRef, str | None, bool]]],
    site: Token,
    scope: str,
    *,
    excluded_table: TableDecl | None = None,
    select_aliases: set[str] | None = None,
) -> None:
    if expr is None:
        return
    if expr.kind == "col":
        assert expr.column is not None
        if expr.table is not None:
            if _fold(expr.table) == "excluded":
                if excluded_table is None:
                    raise Diagnostic(
                        "SQL_UNKNOWN_COLUMN",
                        "'excluded' qualifier is only valid in ON CONFLICT DO UPDATE",
                        site,
                        language=LANGUAGE_V3,
                    )
                if _find_col(excluded_table, expr.column) is None:
                    raise Diagnostic(
                        "SQL_UNKNOWN_COLUMN",
                        f"Column '{expr.column}' does not exist on excluded '{excluded_table.name.text}'",
                        site,
                        language=LANGUAGE_V3,
                    )
                return
            resolved = alias_to_rel.get(_fold(expr.table))
            if resolved is None:
                raise Diagnostic(
                    "SQL_UNKNOWN_COLUMN",
                    f"Unknown table alias '{expr.table}' in SQL expression",
                    site,
                    language=LANGUAGE_V3,
                )
            tbl = resolved[1]
            if _find_col(tbl, expr.column) is None:
                raise Diagnostic(
                    "SQL_UNKNOWN_COLUMN",
                    f"Column '{expr.column}' does not exist on table '{tbl.name.text}'",
                    site,
                    language=LANGUAGE_V3,
                )
        else:
            matches = [tbl for _ref, tbl in alias_to_rel.values() if _find_col(tbl, expr.column) is not None]
            if not matches:
                if select_aliases and _fold(expr.column) in select_aliases:
                    return
                raise Diagnostic(
                    "SQL_UNKNOWN_COLUMN",
                    f"Column '{expr.column}' does not exist on any referenced table",
                    site,
                    language=LANGUAGE_V3,
                )
            if len(matches) > 1:
                raise Diagnostic(
                    "SQL_AMBIGUOUS_COLUMN",
                    f"Column '{expr.column}' is ambiguous across referenced tables; qualify it",
                    site,
                    language=LANGUAGE_V3,
                )
        return
    if expr.kind == "cmp" and len(expr.args) == 2:
        lhs, rhs = expr.args
        _bind_col_param(lhs, rhs, alias_to_rel, param_bindings, excluded_table=excluded_table)
        _bind_col_param(rhs, lhs, alias_to_rel, param_bindings, excluded_table=excluded_table)
    if expr.subquery is not None:
        _check_select_block(expr.subquery, schema_tables, declared_tables, read_tables, param_bindings, site, scope)
    for a in expr.args:
        _collect_expr_refs(
            a,
            alias_to_rel,
            schema_tables,
            declared_tables,
            read_tables,
            param_bindings,
            site,
            scope,
            excluded_table=excluded_table,
            select_aliases=select_aliases,
        )


def _has_aggregate(expr: SqlExpr) -> bool:
    if expr.kind == "call" and (expr.op in ("COUNT", "SUM") or
                                (expr.op in ("MIN", "MAX") and len(expr.args) == 1)):
        return True
    return any(_has_aggregate(a) for a in expr.args)


class _SqlTypes:
    """Infer logical types only after names, tenant predicates and codecs are resolved."""

    def __init__(self, query: QueryDecl, codecs: dict[str, str | None]):
        self.site = query.sql_token
        self.params = {p.name.text: p.ty for p in query.params}
        self.params["tenant_user"] = T_UUID
        self.codecs = codecs
        self.projections: dict[int, list[ProjectedColumn]] = {}

    def select(self, stmt: SelectStmt, tables: dict[str, TableDecl]) -> None:
        aliases = {_fold(t.alias): (t, tables[t.table_name]) for t in stmt.from_tables}
        # A global aggregate emits a row even for an empty input. Bare columns
        # in that row are NULL regardless of their declared nullability.
        nullable = not stmt.group_by and any(_has_aggregate(e) for e in stmt.select_exprs)
        columns = [self.infer(e, aliases, nullable_cols=nullable) for e in stmt.select_exprs]
        self.projections[id(stmt)] = columns
        outputs: dict[str, ProjectedColumn] = {}
        for name, col in zip(stmt.select_aliases, columns):
            if name is not None:
                outputs.setdefault(_fold(name), col)
        for expr in stmt.join_ons:
            self.predicate(expr, aliases)
        self.predicate(stmt.where, aliases)
        self.predicate(stmt.having, aliases, outputs=outputs)
        for expr in (*stmt.group_by, *stmt.order_by):
            self.infer(expr, aliases, outputs=outputs)
        for expr in (stmt.limit, stmt.offset):
            if expr is not None and self.infer(expr, aliases).logical_type != T_I64:
                raise Diagnostic("SQL_TYPE_MISMATCH", "LIMIT/OFFSET requires non-null i64", self.site, language=LANGUAGE_V3)

    def predicate(self, expr: SqlExpr | None, aliases: dict[str, tuple[TableRef, TableDecl]],
                  excluded: TableDecl | None = None, outputs: dict[str, ProjectedColumn] | None = None) -> None:
        if expr is not None:
            ty = self.infer(expr, aliases, excluded, outputs=outputs).logical_type
            if _unwrap_opt(ty)[1] not in (T_BOOL, T_I64, SQL_NULL):
                raise Diagnostic("SQL_TYPE_MISMATCH", f"Expected bool or i64 predicate, got '{ty}'",
                                 self.site, language=LANGUAGE_V3)

    def infer(self, expr: SqlExpr, aliases: dict[str, tuple[TableRef, TableDecl]],
              excluded: TableDecl | None = None, nullable_cols: bool = False,
              outputs: dict[str, ProjectedColumn] | None = None) -> ProjectedColumn:
        op = expr.op

        inherited: dict[TypeRef, str | None] = {}

        def result(base: TypeRef, nullable: bool = False) -> ProjectedColumn:
            ty = t_option(base) if nullable and base != SQL_NULL else base
            codec = inherited.get(base, SQL_CODECS.get(base, (None,))[0])
            return ProjectedColumn(None, None, _fold(op) or expr.kind, ty, codec)

        def mismatch(detail: str) -> Diagnostic:
            return Diagnostic("SQL_TYPE_MISMATCH", f"{op}: {detail}", self.site, language=LANGUAGE_V3)

        if expr.kind == "col":
            assert expr.column is not None
            tbl, col = _resolve_col_decl(expr, aliases, excluded_table=excluded)
            if tbl is None or col is None:
                if outputs and expr.table is None and _fold(expr.column) in outputs:
                    return outputs[_fold(expr.column)]
                raise Diagnostic("SQL_UNKNOWN_COLUMN", f"No source for '{expr.column}'", self.site, language=LANGUAGE_V3)
            # Null extension belongs to a relation instance, not to its table
            # (a self-join may have only one nullable side).
            if expr.table is not None:
                relation = aliases.get(_fold(expr.table))
                outer = relation is not None and relation[0].null_extended
            else:
                outer = any(ref.null_extended and table is tbl for ref, table in aliases.values())
            ty = t_option(col.ty) if (nullable_cols or outer) and col.ty.name != "Option" else col.ty
            return ProjectedColumn(tbl.name.text, col.name.text, "col", ty, col.codec)
        if expr.kind == "param":
            assert expr.name is not None
            return ProjectedColumn(None, None, "param", self.params[expr.name], self.codecs[expr.name])
        if expr.kind == "exists":
            return result(T_BOOL)
        if expr.kind == "subquery":
            cols = self.projections[id(expr.subquery)]
            if len(cols) != 1:
                raise mismatch("scalar subquery must project one column")
            inherited[_unwrap_opt(cols[0].logical_type)[1]] = cols[0].codec
            return result(_unwrap_opt(cols[0].logical_type)[1], True)
        if expr.kind == "lit":
            if op == "NULL":
                return result(SQL_NULL)
            if op == "STR":
                return result(T_STRING)
            if op == "NUM" and expr.name and expr.name.isascii() and expr.name.isdigit():
                digits = expr.name.lstrip("0") or "0"
                if len(digits) <= 19 and int(digits) < 1 << 63:
                    return result(T_I64)
            raise Diagnostic("SQL_UNSUPPORTED_FORM", f"Unsupported SQL literal {expr.name!r}", self.site, language=LANGUAGE_V3)
        if op == "-" and len(expr.args) == 1 and expr.args[0].op == "NUM" and expr.args[0].name == str(1 << 63):
            return result(T_I64)
        if op == "COUNT" and expr.args == (SqlExpr("lit", "*"),):
            return result(T_I64)

        operands = [self.infer(a, aliases, excluded, nullable_cols, outputs) for a in expr.args]
        args = [_unwrap_opt(a.logical_type) for a in operands]
        for operand, (_, base) in zip(operands, args):
            if base in (T_UUID, T_DEC96) or operand.codec == "text_enum":
                if inherited.setdefault(base, operand.codec) != operand.codec:
                    raise mismatch(f"incompatible {base} storage codecs")

        def common(values: list[tuple[bool, TypeRef]], allowed: tuple[TypeRef, ...] = ()) -> TypeRef:
            bases = {base for _, base in values if base != SQL_NULL}
            if len(bases) > 1 or (allowed and not bases.issubset(allowed)):
                raise mismatch(f"incompatible argument types {', '.join(str(t) for _, t in values)}")
            return next(iter(bases), SQL_NULL)

        nullable = any(opt for opt, _ in args)
        if op == "CASE":
            for cond in args[:-1:2]:
                common([cond], (T_BOOL, T_I64))
            branches = args[1::2] + args[-1:]
            return result(common(branches), any(opt for opt, _ in branches))
        if expr.kind == "cmp":
            common(args)
            return result(T_BOOL, nullable and op not in ("IS", "IS NOT"))
        if expr.kind in ("and", "or", "not"):
            common(args, (T_BOOL,))
            return result(T_BOOL, nullable)
        if op in ("+", "-", "*", "/", "%"):
            common(args, (T_I64,))
            return result(T_I64, nullable or op in ("/", "%"))
        if op == "||":
            common(args, (T_STRING,))
            return result(T_STRING, nullable)
        if op == "COUNT" and len(args) <= 1:
            return result(T_I64)
        if op in ("MIN", "MAX") and args:
            return result(common(args), nullable or len(args) == 1)
        if (op == "COALESCE" and len(args) >= 2) or (op == "IFNULL" and len(args) == 2):
            return result(common(args), all(opt for opt, _ in args))
        if op == "NULLIF" and len(args) == 2:
            return result(common(args), True)
        if op == "INSTR" and len(args) == 2:
            common(args, (T_STRING,))
            return result(T_I64, nullable)
        if len(args) == 1:
            if op in ("SUM", "ABS"):
                common(args, (T_I64,))
                return result(T_I64, nullable or op == "SUM")
            if op in ("UPPER", "LOWER", "LENGTH"):
                common(args, (T_STRING, T_BYTES) if op == "LENGTH" else (T_STRING,))
                return result(T_I64 if op == "LENGTH" else T_STRING, nullable)
        raise Diagnostic("SQL_UNSUPPORTED_FORM", f"Unsupported SQL form or arity: {op}/{len(args)}", self.site, language=LANGUAGE_V3)

    def assign(self, col: ColumnDecl, expr: SqlExpr, aliases: dict[str, tuple[TableRef, TableDecl]],
               excluded: TableDecl | None = None) -> None:
        rhs = self.infer(expr, aliases, excluded)
        if expr.kind == "lit" and expr.op == "NULL":
            valid = col.ty.name == "Option"
        else:
            valid = _sql_types_compatible(rhs.logical_type, col.ty, is_write_assign=True)
            if col.codec:
                # CASE can select stored values, not manufacture encoded values.
                choices = (*expr.args[1::2], expr.args[-1]) if expr.op == "CASE" else (expr,)
                valid = valid and all(
                    branch.kind in ("col", "param") and self.infer(branch, aliases, excluded).codec == col.codec
                    for branch in choices
                )
        if not valid:
            raise Diagnostic("SQL_TYPE_MISMATCH", f"Cannot assign {rhs.expr_kind} of type '{rhs.logical_type}' "
                             f"to '{col.name.text}: {col.ty}' (codec: {col.codec})", self.site, language=LANGUAGE_V3)


def _check_select_block(
    stmt: SelectStmt,
    schema_tables: dict[str, TableDecl],
    declared_tables: set[str],
    read_tables: set[str],
    param_bindings: dict[str, set[tuple[TypeRef, str | None, bool]]],
    site: Token,
    scope: str,
) -> dict[str, tuple[TableRef, TableDecl]]:
    alias_to_rel: dict[str, tuple[TableRef, TableDecl]] = {}
    for tref in stmt.from_tables:
        if tref.table_name not in schema_tables:
            raise Diagnostic(
                "SQL_UNKNOWN_TABLE", f"Table '{tref.table_name}' is not declared in schema", site, language=LANGUAGE_V3
            )
        if tref.table_name not in declared_tables:
            raise Diagnostic(
                "CAP_MISSING",
                f"SQL references table '{tref.table_name}' which is not listed in query on(...)",
                site,
                language=LANGUAGE_V3,
            )
        akey = _fold(tref.alias)
        if akey in alias_to_rel:
            raise Diagnostic(
                "TENANT_ALIAS_UNVERIFIED",
                f"Duplicate table alias '{tref.alias}' in SQL query",
                site,
                language=LANGUAGE_V3,
            )
        tbl = schema_tables[tref.table_name]
        alias_to_rel[akey] = (tref, tbl)
        read_tables.add(tref.table_name)

    # Check tenant isolation for EVERY tenant table relation_id in this SELECT block
    conjuncts = _split_and_conjuncts(stmt.where)
    for index, tref in enumerate(stmt.from_tables):
        tbl = alias_to_rel[_fold(tref.alias)][1]
        if tbl.scope == "tenant":
            assert tbl.tenant_col is not None
            tcol = tbl.tenant_col.text
            if scope == "key_conflict":
                # The entire statement has already been checked against the closed template.
                continue
            if scope != "tenant":
                raise Diagnostic(
                    "TENANT_SCOPE_REQUIRED",
                    f"Query touching tenant table '{tbl.name.text}' must declare scope(tenant)",
                    site,
                    language=LANGUAGE_V3,
                )
            owners = [t for t in stmt.from_tables if _find_col(alias_to_rel[_fold(t.alias)][1], tcol) is not None]
            unique_owner = len(owners) == 1
            if tref.null_extended:
                # Constrain the actual nullable relation BEFORE null extension.
                # A WHERE or another join's predicate is not a substitute.
                on = _split_and_conjuncts(stmt.join_ons[index - 1])
                if not any(_matches_tenant_eq(c, tref, tcol, alias_to_rel, False) for c in on):
                    raise Diagnostic("SQL_UNSUPPORTED_FORM", "Tenant LEFT JOIN requires a qualified tenant equality in its own ON",
                                     site, language=LANGUAGE_V3)
                continue
            if not any(_matches_tenant_eq(c, tref, tcol, alias_to_rel, unique_owner) for c in conjuncts):
                if _expr_contains_tenant_eq(stmt.where, tref, tcol, alias_to_rel, unique_owner):
                    raise Diagnostic(
                        "TENANT_OR_BYPASS",
                        f"Tenant filter on '{tref.alias}.{tcol} = :tenant_user' must be a top-level AND conjunct, never under OR/NOT",
                        site,
                        language=LANGUAGE_V3,
                    )
                if len(stmt.from_tables) > 1:
                    raise Diagnostic(
                        "TENANT_ALIAS_UNVERIFIED",
                        f"Tenant table alias '{tref.alias}' is missing required top-level WHERE predicate '{tref.alias}.{tcol} = :tenant_user'",
                        site,
                        language=LANGUAGE_V3,
                    )
                raise Diagnostic(
                    "TENANT_FILTER_MISSING",
                    f"Query on tenant table '{tbl.name.text}' must include top-level WHERE '{tcol} = :tenant_user'",
                    site,
                    language=LANGUAGE_V3,
                )

    sel_aliases = {_fold(a) for a in stmt.select_aliases if a is not None}

    # Walk EVERY child expression of the SELECT statement (zero dropped AST subtrees!)
    for se in stmt.select_exprs:
        _collect_expr_refs(se, alias_to_rel, schema_tables, declared_tables, read_tables, param_bindings, site, scope)
    for je in stmt.join_ons:
        _collect_expr_refs(je, alias_to_rel, schema_tables, declared_tables, read_tables, param_bindings, site, scope)
    _collect_expr_refs(stmt.where, alias_to_rel, schema_tables, declared_tables, read_tables, param_bindings, site, scope)
    for ge in stmt.group_by:
        _collect_expr_refs(
            ge, alias_to_rel, schema_tables, declared_tables, read_tables, param_bindings, site, scope, select_aliases=sel_aliases
        )
    _collect_expr_refs(
        stmt.having, alias_to_rel, schema_tables, declared_tables, read_tables, param_bindings, site, scope, select_aliases=sel_aliases
    )
    for oe in stmt.order_by:
        _collect_expr_refs(
            oe, alias_to_rel, schema_tables, declared_tables, read_tables, param_bindings, site, scope, select_aliases=sel_aliases
        )
    if stmt.limit is not None:
        if stmt.limit.kind == "param" and stmt.limit.name is not None:
            param_bindings.setdefault(stmt.limit.name, set()).add((T_I64, None, False))
        _collect_expr_refs(stmt.limit, alias_to_rel, schema_tables, declared_tables, read_tables, param_bindings, site, scope)
    if stmt.offset is not None:
        if stmt.offset.kind == "param" and stmt.offset.name is not None:
            param_bindings.setdefault(stmt.offset.name, set()).add((T_I64, None, False))
        _collect_expr_refs(stmt.offset, alias_to_rel, schema_tables, declared_tables, read_tables, param_bindings, site, scope)

    return alias_to_rel


def _check_key_conflict(query: QueryDecl, tables: dict[str, TableDecl], tokens: list[SqlTok]) -> str:
    """Only one bit for a globally unique, client-supplied UUID. No caller expressions."""
    error = Diagnostic("TENANT_KEY_CONFLICT_INVALID", "Expected a single UUID primary-key collision probe",
                       query.sql_token, language=LANGUAGE_V3)
    if (query.mode != "read" or query.ret.kind != "one" or query.ret.inner != T_BOOL
            or len(query.tables) != 1 or len(query.params) != 1 or query.params[0].ty != T_UUID):
        raise error
    tbl = tables[query.tables[0].text]
    if tbl.scope != "tenant" or tbl.tenant_col is None or len(tbl.pk_columns) != 1:
        raise error
    pk = tbl.pk_columns[0]
    col = _find_col(tbl, pk)
    if col is None or col.ty != T_UUID or _fold(pk) == _fold(tbl.tenant_col.text):
        raise error
    template = (f"SELECT EXISTS(SELECT 1 FROM {tbl.name.text} WHERE {pk} = :{query.params[0].name.text} "
                f"AND {tbl.tenant_col.text} <> :tenant_user)")
    # Compare token kinds AND spellings, ignoring only whitespace and comments.
    if [(t.kind, t.text) for t in tokens] != [(t.kind, t.text) for t in tokenize_sql(template, query.sql_token)]:
        raise error
    # Execute only the canonical template, never caller-provided SQL in this scope.
    return template


def _identity_view(q: QueryDecl, tables: dict[str, TableDecl], tokens: list[SqlTok], stmt) -> str | None:
    """Narrow the per-statement catalog, never the schema used for physical checks.

    The only cross-principal projections are a closed credential probe and the
    explicit identity columns of one admin table. No other tenant payload.
    """
    error = Diagnostic("IDENTITY_SCOPE_INVALID", "Invalid identity query or protected column access",
                       q.sql_token, language=LANGUAGE_V3)
    if q.scope not in ("login", "admin", "session"):
        for token in q.tables:
            t = tables[token.text]
            if not t.identity:
                continue
            names = [_fold(f.text) for f in t.identity]
            # Hide credentials/stamps even from a tenant reading its own row.
            if any(tok.kind in ("ID", "QID") and _fold(tok.value) in names[1:3] for tok in tokens):
                raise error
            if isinstance(stmt, UpdateStmt) and stmt.table.table_name == token.text:
                if any(_fold(col) in names for col, _ in stmt.updates):
                    raise error
            elif ((isinstance(stmt, InsertStmt) and stmt.table_name == token.text)
                  or (isinstance(stmt, DeleteStmt) and stmt.table.table_name == token.text)):
                raise error
        return None
    if len(q.tables) != 1 or not (t := tables[q.tables[0].text]).identity or not t.tenant_col:
        raise error
    pk = t.tenant_col.text
    fields = [f.text for f in t.identity]
    key, credential, stamp, enabled, admin = fields[:5]
    if q.scope == "session":
        if q.params:
            raise error
        template = (f"SELECT {stamp}, {enabled}, {admin} FROM {t.name.text} "
                    f"WHERE {pk} = :tenant_user AND {credential} IS NOT NULL")
    else:
        allowed = {pk, *fields}
        # Also exclude alias shadowing in ORDER BY/GROUP BY (SQLite's source
        # columns can win resolution over identically named result aliases).
        forbidden = {_fold(c.name.text) for c in t.columns if c.name.text not in allowed}
        if any(tok.kind in ("ID", "QID") and _fold(tok.value) in forbidden for tok in tokens):
            raise error
        tables[t.name.text] = replace(t, scope="identity", columns=tuple(c for c in t.columns if c.name.text in allowed))
        if q.scope == "admin":
            if (isinstance(stmt, UpdateStmt) and any(_fold(c) == _fold(pk) for c, _ in stmt.updates)
                    or isinstance(stmt, InsertStmt) and stmt.on_conflict is not None
                    or isinstance(stmt, DeleteStmt)):
                raise error
            return None
        if len(q.params) != 1 or q.params[0].ty != T_STRING:
            raise error
        template = f"SELECT {', '.join([pk, *fields])} FROM {t.name.text} WHERE {key} = :{q.params[0].name.text}"
    if (q.mode != "read" or q.ret.kind != "optional" or
            [(t.kind, t.text) for t in tokens] != [(t.kind, t.text) for t in tokenize_sql(template, q.sql_token)]):
        raise error
    return template


def check_query_sql(query: QueryDecl, schema: SchemaDecl, *, text_enums: frozenset[str] = frozenset()) -> CheckedSql:
    schema_tables = {t.name.text: t for t in schema.tables}
    declared_tables = {t.text for t in query.tables}
    for t_tok in query.tables:
        if t_tok.text not in schema_tables:
            raise Diagnostic(
                "SQL_UNKNOWN_TABLE",
                f"Table '{t_tok.text}' is not declared in schema '{schema.name.text}'",
                t_tok,
                language=LANGUAGE_V3,
            )

    # Disallow explicit param named `tenant_user` or duplicate param names
    declared_params = {}
    for p in query.params:
        if p.name.text == "tenant_user":
            raise Diagnostic(
                "TENANT_USER_RESERVED",
                "Parameter 'tenant_user' is implicitly injected by scope(tenant) and cannot be declared explicitly",
                p.name,
                language=LANGUAGE_V3,
            )
        if p.name.text in declared_params:
            raise Diagnostic(
                "DUPLICATE",
                f"Duplicate parameter '{p.name.text}' in query '{query.name.text}'",
                p.name,
                language=LANGUAGE_V3,
            )
        validate_codec_for_type(p.codec, p.ty, p.name, text_enums=text_enums)
        declared_params[p.name.text] = p

    sql_tokens = tokenize_sql(query.sql, query.sql_token)
    probe = _check_key_conflict(query, schema_tables, sql_tokens) if query.scope == "key_conflict" else None
    parser = _SqlParser(sql_tokens, query.sql_token)
    stmt = parser.parse_stmt()
    probe = probe or _identity_view(query, schema_tables, sql_tokens, stmt)

    read_tables: set[str] = set()
    write_tables: set[str] = set()
    param_bindings_raw: dict[str, set[tuple[TypeRef, str | None, bool]]] = {}
    assignments: list[tuple[ColumnDecl, SqlExpr, TableDecl | None]] = []
    omitted_codecs: set[tuple[str, str]] = set()
    has_returning = False

    if isinstance(stmt, SelectStmt):
        if query.mode != "read":
            raise Diagnostic(
                "SQL_MODE_MISMATCH",
                "query write cannot execute a SELECT statement",
                query.sql_token,
                language=LANGUAGE_V3,
            )
        stmt_kind = "SELECT"
        alias_to_rel = _check_select_block(
            stmt, schema_tables, declared_tables, read_tables, param_bindings_raw, query.sql_token,
            "tenant" if query.scope == "session" else query.scope
        )


    elif isinstance(stmt, InsertStmt):
        if query.mode != "write":
            raise Diagnostic(
                "SQL_MODE_MISMATCH",
                "query read cannot execute an INSERT statement",
                query.sql_token,
                language=LANGUAGE_V3,
            )
        stmt_kind = "INSERT"
        has_returning = stmt.has_returning
        if stmt.table_name not in schema_tables:
            raise Diagnostic(
                "SQL_UNKNOWN_TABLE", f"Table '{stmt.table_name}' is not declared in schema", query.sql_token, language=LANGUAGE_V3
            )
        if stmt.table_name not in declared_tables:
            raise Diagnostic(
                "CAP_MISSING",
                f"SQL inserts into '{stmt.table_name}' which is not listed in query on(...)",
                query.sql_token,
                language=LANGUAGE_V3,
            )
        tbl = schema_tables[stmt.table_name]
        write_tables.add(tbl.name.text)
        tref = TableRef(tbl.name.text, tbl.name.text, explicit_alias=False, relation_id=0)
        alias_to_rel = {_fold(tbl.name.text): (tref, tbl)}

        col_map = {_fold(c.name.text): c for c in tbl.columns}
        seen_cols: set[str] = set()
        for cname, vexpr in zip(stmt.columns, stmt.values):
            cl = _fold(cname)
            if cl not in col_map:
                raise Diagnostic(
                    "SQL_UNKNOWN_COLUMN",
                    f"Column '{cname}' does not exist on table '{tbl.name.text}'",
                    query.sql_token,
                    language=LANGUAGE_V3,
                )
            if cl in seen_cols:
                raise Diagnostic(
                    "SQL_SYNTAX",
                    f"Duplicate column '{cname}' in INSERT column list",
                    query.sql_token,
                    language=LANGUAGE_V3,
                )
            seen_cols.add(cl)
            cdecl = col_map[cl]
            assignments.append((cdecl, vexpr, None))
            if vexpr.kind == "param" and vexpr.name is not None:
                param_bindings_raw.setdefault(vexpr.name, set()).add((cdecl.ty, cdecl.codec, True))
            _collect_expr_refs(
                vexpr, alias_to_rel, schema_tables, declared_tables, read_tables, param_bindings_raw, query.sql_token, query.scope
            )

        if tbl.scope == "tenant":
            assert tbl.tenant_col is not None
            tcol = tbl.tenant_col.text
            if query.scope != "tenant":
                raise Diagnostic(
                    "TENANT_SCOPE_REQUIRED",
                    f"INSERT into tenant table '{tbl.name.text}' must declare scope(tenant)",
                    query.sql_token,
                    language=LANGUAGE_V3,
                )
            matching_idx = [i for i, c in enumerate(stmt.columns) if _fold(c) == _fold(tcol)]
            if not matching_idx:
                raise Diagnostic(
                    "TENANT_INSERT_WRONG_USER",
                    f"INSERT into tenant table '{tbl.name.text}' must explicitly set '{tcol}' to :tenant_user",
                    query.sql_token,
                    language=LANGUAGE_V3,
                )
            tval = stmt.values[matching_idx[0]]
            if not (tval.kind == "param" and tval.name == "tenant_user"):
                raise Diagnostic(
                    "TENANT_INSERT_WRONG_USER",
                    f"INSERT into tenant table '{tbl.name.text}' must set '{tcol}' to literal :tenant_user",
                    query.sql_token,
                    language=LANGUAGE_V3,
                )

        for key, col in col_map.items():
            if col.codec is None or key in seen_cols:
                continue
            if col.ty.name != "Option":
                raise Diagnostic(
                    "SQL_CODEC_REQUIRED",
                    f"INSERT must supply '{tbl.name.text}.{col.name.text}' explicitly; "
                    f"a DEFAULT cannot prove @codec({col.codec})",
                    query.sql_token,
                    language=LANGUAGE_V3,
                )
            omitted_codecs.add((tbl.name.text, col.name.text))

        if stmt.on_conflict is not None:
            oc = stmt.on_conflict
            for tc in oc.target_cols:
                if _fold(tc) not in col_map:
                    raise Diagnostic(
                        "SQL_UNKNOWN_COLUMN",
                        f"ON CONFLICT column '{tc}' does not exist on '{tbl.name.text}'",
                        query.sql_token,
                        language=LANGUAGE_V3,
                    )
            if tbl.scope == "tenant":
                assert tbl.tenant_col is not None
                tcol = tbl.tenant_col.text
                target_set = {_fold(c) for c in oc.target_cols}
                valid_unique_sets = [{_fold(c) for c in s} for s in tbl.unique_column_sets]
                if _fold(tcol) not in target_set or target_set not in valid_unique_sets:
                    raise Diagnostic(
                        "TENANT_CONFLICT_TARGET_INVALID",
                        f"ON CONFLICT ({', '.join(oc.target_cols)}) on tenant table '{tbl.name.text}' must match a declared PK/unique index containing '{tcol}'",
                        query.sql_token,
                        language=LANGUAGE_V3,
                    )
            for ucol, uexpr in oc.updates:
                ul = _fold(ucol)
                if ul not in col_map:
                    raise Diagnostic(
                        "SQL_UNKNOWN_COLUMN",
                        f"UPDATE column '{ucol}' does not exist on '{tbl.name.text}'",
                        query.sql_token,
                        language=LANGUAGE_V3,
                    )
                if tbl.scope == "tenant" and tbl.tenant_col is not None and ul == _fold(tbl.tenant_col.text):
                    raise Diagnostic(
                        "TENANT_COLUMN_MUTATION",
                        f"ON CONFLICT DO UPDATE cannot mutate tenant column '{ucol}'",
                        query.sql_token,
                        language=LANGUAGE_V3,
                    )
                cdecl = col_map[ul]
                if uexpr.kind == "param" and uexpr.name is not None:
                    param_bindings_raw.setdefault(uexpr.name, set()).add((cdecl.ty, cdecl.codec, True))
                assignments.append((cdecl, uexpr, tbl))
                _collect_expr_refs(
                    uexpr,
                    alias_to_rel,
                    schema_tables,
                    declared_tables,
                    read_tables,
                    param_bindings_raw,
                    query.sql_token,
                    query.scope,
                    excluded_table=tbl,
                )
            _collect_expr_refs(
                oc.where,
                alias_to_rel,
                schema_tables,
                declared_tables,
                read_tables,
                param_bindings_raw,
                query.sql_token,
                query.scope,
                excluded_table=tbl,
            )

        if has_returning:
            if tbl.triggers:
                raise Diagnostic(
                    "RETURNING_ON_TRIGGER_TABLE",
                    f"RETURNING is forbidden on table '{tbl.name.text}' with triggers ({', '.join(t.text for t in tbl.triggers)})",
                    query.sql_token,
                    language=LANGUAGE_V3,
                )
            read_tables.add(tbl.name.text)
            for re_expr in stmt.returning_exprs:
                _collect_expr_refs(
                    re_expr, alias_to_rel, schema_tables, declared_tables, read_tables, param_bindings_raw, query.sql_token, query.scope
                )

    elif isinstance(stmt, (UpdateStmt, DeleteStmt)):
        if query.mode != "write":
            raise Diagnostic(
                "SQL_MODE_MISMATCH",
                f"query read cannot execute {'UPDATE' if isinstance(stmt, UpdateStmt) else 'DELETE'}",
                query.sql_token,
                language=LANGUAGE_V3,
            )
        stmt_kind = "UPDATE" if isinstance(stmt, UpdateStmt) else "DELETE"
        has_returning = stmt.has_returning
        tref = stmt.table
        if tref.table_name not in schema_tables:
            raise Diagnostic(
                "SQL_UNKNOWN_TABLE", f"Table '{tref.table_name}' is not declared in schema", query.sql_token, language=LANGUAGE_V3
            )
        if tref.table_name not in declared_tables:
            raise Diagnostic(
                "CAP_MISSING",
                f"SQL modifies '{tref.table_name}' which is not listed in query on(...)",
                query.sql_token,
                language=LANGUAGE_V3,
            )
        tbl = schema_tables[tref.table_name]
        write_tables.add(tbl.name.text)
        alias_to_rel = {_fold(tref.alias): (tref, tbl)}
        col_map = {_fold(c.name.text): c for c in tbl.columns}
        if isinstance(stmt, UpdateStmt):
            for ucol, uexpr in stmt.updates:
                ul = _fold(ucol)
                if ul not in col_map:
                    raise Diagnostic(
                        "SQL_UNKNOWN_COLUMN",
                        f"Column '{ucol}' does not exist on '{tbl.name.text}'",
                        query.sql_token,
                        language=LANGUAGE_V3,
                    )
                if tbl.scope == "tenant" and tbl.tenant_col is not None and ul == _fold(tbl.tenant_col.text):
                    raise Diagnostic(
                        "TENANT_COLUMN_MUTATION",
                        f"UPDATE cannot mutate tenant column '{ucol}'",
                        query.sql_token,
                        language=LANGUAGE_V3,
                    )
                cdecl = col_map[ul]
                if uexpr.kind == "param" and uexpr.name is not None:
                    param_bindings_raw.setdefault(uexpr.name, set()).add((cdecl.ty, cdecl.codec, True))
                assignments.append((cdecl, uexpr, None))
                _collect_expr_refs(
                    uexpr, alias_to_rel, schema_tables, declared_tables, read_tables, param_bindings_raw, query.sql_token, query.scope
                )
        if tbl.scope == "tenant":
            assert tbl.tenant_col is not None
            tcol = tbl.tenant_col.text
            if query.scope != "tenant":
                raise Diagnostic(
                    "TENANT_SCOPE_REQUIRED",
                    f"{stmt_kind} on tenant table '{tbl.name.text}' must declare scope(tenant)",
                    query.sql_token,
                    language=LANGUAGE_V3,
                )
            conjuncts = _split_and_conjuncts(stmt.where)
            if not any(_matches_tenant_eq(c, tref, tcol, alias_to_rel, True) for c in conjuncts):
                if _expr_contains_tenant_eq(stmt.where, tref, tcol, alias_to_rel, True):
                    raise Diagnostic(
                        "TENANT_OR_BYPASS",
                        f"Tenant filter on '{tcol} = :tenant_user' must be a top-level AND conjunct",
                        query.sql_token,
                        language=LANGUAGE_V3,
                    )
                raise Diagnostic(
                    "TENANT_FILTER_MISSING",
                    f"{stmt_kind} on tenant table '{tbl.name.text}' must include top-level WHERE '{tcol} = :tenant_user'",
                    query.sql_token,
                    language=LANGUAGE_V3,
                )
        _collect_expr_refs(
            stmt.where, alias_to_rel, schema_tables, declared_tables, read_tables, param_bindings_raw, query.sql_token, query.scope
        )
        if has_returning:
            if tbl.triggers:
                raise Diagnostic(
                    "RETURNING_ON_TRIGGER_TABLE",
                    f"RETURNING is forbidden on table '{tbl.name.text}' with triggers",
                    query.sql_token,
                    language=LANGUAGE_V3,
                )
            read_tables.add(tbl.name.text)
            for re_expr in stmt.returning_exprs:
                _collect_expr_refs(
                    re_expr, alias_to_rel, schema_tables, declared_tables, read_tables, param_bindings_raw, query.sql_token, query.scope
                )
    else:
        raise AssertionError("Unhandled SQL statement")

    # Verify exact parameter set matching
    used = set(parser.params_used)
    uses_tenant = "tenant_user" in used
    if uses_tenant and query.scope not in ("tenant", "key_conflict", "session"):
        raise Diagnostic(
            "SQL_PARAMETER_MISMATCH",
            "':tenant_user' can only be used in scope(tenant) queries",
            query.sql_token,
            language=LANGUAGE_V3,
        )
    used_explicit = used - {"tenant_user"}
    declared_set = set(declared_params.keys())
    if used_explicit != declared_set:
        missing = sorted(declared_set - used_explicit)
        extra = sorted(used_explicit - declared_set)
        raise Diagnostic(
            "SQL_PARAMETER_MISMATCH",
            f"SQL parameters mismatch: undeclared={extra}, unused={missing}",
            query.sql_token,
            language=LANGUAGE_V3,
        )

    # Resolve & type-check parameter codecs and logical types
    resolved_codecs: dict[str, str | None] = {}
    for pname, pdecl in declared_params.items():
        bindings = param_bindings_raw.get(pname, set())
        for col_ty, col_codec, is_write in bindings:
            if not _sql_types_compatible(pdecl.ty, col_ty, is_write_assign=is_write):
                raise Diagnostic(
                    "SQL_TYPE_MISMATCH",
                    f"Query parameter ':{pname}' has type '{pdecl.ty}', incompatible with SQL column type '{col_ty}'",
                    pdecl.name,
                    language=LANGUAGE_V3,
                )
            if pdecl.codec is not None and col_codec is not None and pdecl.codec != col_codec:
                raise Diagnostic(
                    "SQL_TYPE_MISMATCH",
                    f"Query parameter ':{pname}' @codec({pdecl.codec}) conflicts with column codec '{col_codec}'",
                    pdecl.name,
                    language=LANGUAGE_V3,
                )

        if pdecl.codec is not None:
            resolved_codecs[pname] = pdecl.codec
            continue

        codecs = {c for _, c, _ in bindings}
        if len(codecs) > 1:
            raise Diagnostic(
                "SQL_CODEC_AMBIGUOUS",
                f"Parameter ':{pname}' binds to columns with conflicting codecs: {sorted(str(c) for c in codecs)}",
                pdecl.name,
                language=LANGUAGE_V3,
            )
        if len(codecs) == 1:
            resolved_codecs[pname] = next(iter(codecs))
        else:
            _, p_base = _unwrap_opt(pdecl.ty)
            if p_base in SQL_CODECS or p_base.name in text_enums:
                raise Diagnostic(
                    "SQL_CODEC_AMBIGUOUS",
                    f"Cannot infer SQLite codec for parameter ':{pname}: {pdecl.ty}'; annotate with @codec(...)",
                    pdecl.name,
                    language=LANGUAGE_V3,
                )
            resolved_codecs[pname] = None

    if uses_tenant:
        t_bindings = param_bindings_raw.get("tenant_user", set())
        for col_ty, _col_codec, _is_w in t_bindings:
            if not _sql_types_compatible(T_UUID, col_ty, is_write_assign=False):
                raise Diagnostic(
                    "SQL_TYPE_MISMATCH",
                    f"':tenant_user' (Uuid) cannot bind to column of type '{col_ty}'",
                    query.sql_token,
                    language=LANGUAGE_V3,
                )
        t_codecs = {c for _, c, _ in t_bindings}
        if len(t_codecs) != 1 or next(iter(t_codecs)) not in SQL_CODECS[T_UUID]:
            raise Diagnostic(
                "SQL_CODEC_AMBIGUOUS",
                f"Cannot resolve unique UUID codec for ':tenant_user' (found {sorted(str(c) for c in t_codecs)})",
                query.sql_token,
                language=LANGUAGE_V3,
            )
        resolved_codecs["tenant_user"] = next(iter(t_codecs))

    types = _SqlTypes(query, resolved_codecs)
    for select in parser.selects:
        types.select(select, schema_tables)
    for column, rhs, excluded in assignments:
        # VALUES has no source row; only DO UPDATE can see excluded.*.
        sources = {} if isinstance(stmt, InsertStmt) and excluded is None else alias_to_rel
        types.assign(column, rhs, sources, excluded)
    if isinstance(stmt, SelectStmt):
        projected_columns = types.projections[id(stmt)]
    else:
        if isinstance(stmt, (UpdateStmt, DeleteStmt)):
            types.predicate(stmt.where, alias_to_rel)
        elif stmt.on_conflict is not None:
            types.predicate(stmt.on_conflict.where, alias_to_rel, excluded=schema_tables[stmt.table_name])
        projected_columns = [types.infer(e, alias_to_rel) for e in stmt.returning_exprs]

    # Check query_ret vs query mode/statement/RETURNING
    if query.mode == "read" and query.ret.kind in ("affected_rows", "unit"):
        raise Diagnostic(
            "QUERY_CARDINALITY_MISMATCH",
            f"query read '{query.name.text}' cannot return '{query.ret.kind}'",
            query.ret.site or query.name,
            language=LANGUAGE_V3,
        )
    if query.mode == "write" and not has_returning and query.ret.kind not in ("affected_rows", "unit"):
        raise Diagnostic(
            "QUERY_CARDINALITY_MISMATCH",
            f"query write '{query.name.text}' without RETURNING can only return 'affected_rows' or 'unit'",
            query.ret.site or query.name,
            language=LANGUAGE_V3,
        )
    if query.mode == "write" and has_returning and query.ret.kind in ("affected_rows", "unit"):
        raise Diagnostic(
            "QUERY_CARDINALITY_MISMATCH",
            f"query write '{query.name.text}' with RETURNING must return one<T>, optional<T>, or many<T> (not '{query.ret.kind}')",
            query.ret.site or query.name,
            language=LANGUAGE_V3,
        )

    return CheckedSql(
        stmt_kind=stmt_kind,
        executable_sql=probe if probe is not None else parser.executable_sql(query.sql),
        omitted_codecs=frozenset(omitted_codecs),
        read_tables=frozenset(read_tables),
        write_tables=frozenset(write_tables),
        params_used=frozenset(used),
        uses_tenant_user=uses_tenant,
        param_codecs=resolved_codecs,
        projected_columns=tuple(projected_columns),
        has_returning=has_returning,
    )


# ---------------------------------------------------------------------------
# Real-SQLite DDL verification & trusted schema fingerprint
# ---------------------------------------------------------------------------
def compute_schema_fingerprint(con: sqlite3.Connection, table_names: list[str]) -> str:
    """Deterministic, literal-preserving, length-framed SHA-256 over CREATE TABLE/INDEX/TRIGGER SQL."""
    sorted_tables = sorted(set(table_names))
    if not sorted_tables:
        return hashlib.sha256(b"").hexdigest()
    placeholders = ",".join("?" for _ in sorted_tables)
    rows = con.execute(
        f"""
        SELECT type, name, tbl_name, COALESCE(sql, '')
        FROM sqlite_master
        WHERE tbl_name IN ({placeholders})
          AND type IN ('table', 'index', 'trigger')
        ORDER BY type, tbl_name, name
        """,
        sorted_tables,
    ).fetchall()
    parts: list[str] = []
    for row in rows:
        parts.append("|".join(f"{len(s.encode('utf-8'))}:{s}" for s in row))
    canonical = "\n".join(parts)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _column_collations_from_ddl(ddl_sql: str) -> dict[str, str]:
    """Tokenize CREATE TABLE (...) and extract explicit COLLATE clauses per column (quoted or unquoted)."""
    collations: dict[str, str] = {}
    if not ddl_sql:
        return collations
    toks = tokenize_sql(ddl_sql, None)
    # Find outermost '(' of CREATE TABLE ... ( ... )
    start = None
    for i, t in enumerate(toks):
        if t.kind == "SYM" and t.value == "(":
            start = i + 1
            break
    if start is None:
        return collations
    # Split top-level comma-separated items inside (...)
    depth = 0
    items: list[list[SqlTok]] = []
    cur: list[SqlTok] = []
    for t in toks[start:]:
        if t.kind == "EOF":
            break
        if t.kind == "SYM" and t.value == "(":
            depth += 1
            cur.append(t)
        elif t.kind == "SYM" and t.value == ")":
            if depth == 0:
                if cur:
                    items.append(cur)
                break
            depth -= 1
            cur.append(t)
        elif t.kind == "SYM" and t.value == "," and depth == 0:
            if cur:
                items.append(cur)
                cur = []
        else:
            cur.append(t)
    table_constraint_kw = {"CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK", "FOREIGN"}
    for item in items:
        if not item:
            continue
        first = item[0]
        if first.kind == "ID" and first.value.translate(_UPPER) in table_constraint_kw:
            continue
        if first.kind not in ("ID", "QID", "STR"):
            continue
        col_key = _fold(first.value)
        depth = 0
        for j in range(1, len(item) - 1):
            if item[j].kind == "SYM":
                depth += (item[j].value == "(") - (item[j].value == ")")
            if not depth and item[j].kind == "ID" and _fold(item[j].value) == "collate":
                if item[j + 1].kind in ("ID", "QID", "STR"):
                    collations[col_key] = item[j + 1].value.translate(_UPPER)
    return collations


def _is_without_rowid(ddl_sql: str) -> bool:
    if not ddl_sql:
        return False
    try:
        toks = tokenize_sql(ddl_sql, None)
    except Diagnostic:
        return False
    # Look for WITHOUT ROWID after the closing ')' of CREATE TABLE
    depth = 0
    after_close = False
    for i, t in enumerate(toks):
        if t.kind == "SYM" and t.value == "(":
            depth += 1
        elif t.kind == "SYM" and t.value == ")":
            depth -= 1
            if depth == 0:
                after_close = True
        elif after_close and t.kind == "ID" and t.value.upper() == "WITHOUT":
            if i + 1 < len(toks) and toks[i + 1].kind == "ID" and toks[i + 1].value.upper() == "ROWID":
                return True
    return False


def _sqlite_affinity(declared: str) -> str:
    ty = declared.translate(_UPPER)
    if "INT" in ty:
        return "INTEGER"
    if any(k in ty for k in ("CHAR", "CLOB", "TEXT")):
        return "TEXT"
    if not ty or "BLOB" in ty:
        return "BLOB"
    if any(k in ty for k in ("REAL", "FLOA", "DOUB")):
        return "REAL"
    return "NUMERIC"


def verify_schema_and_queries_sqlite(
    schema: SchemaDecl,
    queries: list[tuple[QueryDecl, CheckedSql]],
    *,
    ddl_sql: str | None = None,
    db_path: Path | None = None,
    verifier_bin: Path | None = None,
    require_dqs_zero: bool = False,
) -> dict:
    """Verify declared schema, types, NOT NULL, PK order, unique indexes, triggers, codecs, and queries."""
    if ddl_sql is None and db_path is None:
        raise ValueError("Provide either ddl_sql or db_path")

    if require_dqs_zero and (verifier_bin is None or not verifier_bin.exists()):
        raise Diagnostic(
            "SQL_VERIFIER_MISSING",
            "Exact-runtime SQLite (DQS=0) verifier binary 'ak0_sql_verify' is required for service builds; build runtime_v3 first",
            schema.name,
            language=LANGUAGE_V3,
        )

    if db_path is not None:
        con = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
    else:
        con = sqlite3.connect(":memory:")
        assert ddl_sql is not None
        con.executescript(ddl_sql)

    try:
        table_names = sorted(t.name.text for t in schema.tables)
        omitted_codecs = {key for _, checked in queries for key in checked.omitted_codecs}
        # Inspect PRAGMA table_list to distinguish ordinary tables from views and virtual tables
        table_kinds: dict[str, str] = {}
        try:
            for r in con.execute("PRAGMA table_list").fetchall():
                # (schema, name, type, ncol, wr, strict)
                if r[0] == "main":
                    table_kinds[r[1]] = r[2]
        except sqlite3.Error:
            pass

        for tbl in schema.tables:
            tname = tbl.name.text
            row = con.execute(
                "SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (tname,)
            ).fetchone()
            if row is None:
                raise Diagnostic(
                    "SCHEMA_MISMATCH",
                    f"Table '{tname}' does not exist in verified SQLite schema",
                    tbl.name,
                    language=LANGUAGE_V3,
                )
            tbl_ddl = row[0] or ""
            if table_kinds.get(tname) not in (None, "table") or tbl_ddl.lstrip().upper().startswith("CREATE VIRTUAL TABLE"):
                raise Diagnostic(
                    "SCHEMA_MISMATCH",
                    f"Object '{tname}' must be a regular SQLite table (views and virtual tables are unsupported)",
                    tbl.name,
                    language=LANGUAGE_V3,
                )
            without_rowid = _is_without_rowid(tbl_ddl)
            col_collations = (_column_collations_from_ddl(tbl_ddl)
                              if any(c.codec == "utc_ticks_text_trimmed" for c in tbl.columns) else {})
            idx_list = con.execute(f'PRAGMA index_list("{tname}")').fetchall()

            xinfo = con.execute(f'PRAGMA table_xinfo("{tname}")').fetchall()
            phys_cols = {
                r[1]: {"type": (r[2] or "").translate(_UPPER), "notnull": bool(r[3]), "default": r[4], "pk": r[5]}
                for r in xinfo
            }
            phys_pk = tuple(r[1] for r in sorted((r for r in xinfo if r[5] > 0), key=lambda r: r[5]))

            for col in tbl.columns:
                cname = col.name.text
                if cname not in phys_cols:
                    raise Diagnostic(
                        "SCHEMA_MISMATCH",
                        f"Column '{cname}' missing on SQLite table '{tname}'",
                        col.name,
                        language=LANGUAGE_V3,
                    )
                pcol = phys_cols[cname]
                if _sqlite_affinity(pcol["type"]) != _storage(col.ty, col.codec):
                    raise Diagnostic(
                        "SCHEMA_MISMATCH",
                        f"Column '{tname}.{cname}' (AK0 type '{col.ty}') has incompatible SQLite affinity '{pcol['type']}'",
                        col.name,
                        language=LANGUAGE_V3,
                    )
                is_opt = col.ty.name == "Option"
                # Option in AK0 doesn't prove an omitted column becomes NULL:
                # the physical schema may be stricter or supply a non-NULL default.
                if (tname, cname) in omitted_codecs:
                    default = pcol["default"]
                    if pcol["notnull"] or (default is not None and _fold(default.strip()) != "null"):
                        raise Diagnostic("SQL_CODEC_REQUIRED", f"INSERT must supply '{tname}.{cname}' explicitly; "
                                         "omission requires a nullable column with no default or DEFAULT NULL",
                                         col.name, language=LANGUAGE_V3)
                # Inline INTEGER PRIMARY KEY DESC has a separate pk index; a real
                # rowid alias (including table-level PRIMARY KEY(Id DESC)) does not.
                is_rowid_alias = (
                    not without_rowid
                    and not any(idx[3] == "pk" for idx in idx_list)
                    and len(phys_pk) == 1
                    and phys_pk[0] == cname
                    and pcol["type"].strip() == "INTEGER"
                )
                if not is_opt and not pcol["notnull"] and not is_rowid_alias:
                    raise Diagnostic(
                        "SCHEMA_MISMATCH",
                        f"Non-Option column '{tname}.{cname}' is nullable in SQLite DDL (add NOT NULL)",
                        col.name,
                        language=LANGUAGE_V3,
                    )
                if col.codec == "utc_ticks_text_trimmed":
                    coll = col_collations.get(_fold(cname), "BINARY")
                    if coll != "BINARY":
                        raise Diagnostic(
                            "SCHEMA_MISMATCH",
                            f"utc_ticks_text_trimmed column '{tname}.{cname}' requires BINARY collation, found {coll}",
                            col.name,
                            language=LANGUAGE_V3,
                        )

            # Verify declared PK matches SQLite PK in EXACT column order
            if tbl.pk_columns and tuple(tbl.pk_columns) != phys_pk:
                raise Diagnostic(
                    "SCHEMA_MISMATCH",
                    f"Declared PK {tbl.pk_columns} on '{tname}' does not match SQLite PK {phys_pk} (exact order required)",
                    tbl.name,
                    language=LANGUAGE_V3,
                )

            # Verify every declared unique column constraint exists as a real non-partial SQLite unique index or PK
            phys_unique_sets: set[frozenset[str]] = set()
            if phys_pk:
                phys_unique_sets.add(frozenset(phys_pk))
            for idx_row in idx_list:
                # (seq, name, unique, origin, partial)
                idx_name = idx_row[1]
                is_unique_idx = bool(idx_row[2])
                is_partial = bool(idx_row[4])
                xcols = con.execute('SELECT * FROM pragma_index_xinfo(?)', (idx_name,)).fetchall()
                # Also verify no index on a utc_ticks_text_trimmed column uses non-BINARY collation
                for xc in xcols:
                    # (seqno, cid, name, desc, coll, key)
                    xc_name = xc[2]
                    xc_coll = (xc[4] or "BINARY").upper()
                    if xc_name is not None and xc_coll != "BINARY":
                        matched_col = _find_col(tbl, xc_name)
                        if matched_col is not None and matched_col.codec == "utc_ticks_text_trimmed":
                            raise Diagnostic(
                                "SCHEMA_MISMATCH",
                                f"Index '{idx_name}' on utc_ticks_text_trimmed column '{tname}.{xc_name}' uses non-BINARY collation '{xc_coll}'",
                                matched_col.name,
                                language=LANGUAGE_V3,
                            )
                if is_unique_idx and not is_partial:
                    keys = [r for r in xcols if r[5]]
                    if keys and all(r[1] >= 0 and r[2] is not None for r in keys):
                        phys_unique_sets.add(frozenset(r[2] for r in keys))

            for col in tbl.columns:
                if col.is_unique and frozenset({col.name.text}) not in phys_unique_sets:
                    raise Diagnostic(
                        "SCHEMA_MISMATCH",
                        f"Column '{tname}.{col.name.text}' is declared unique in AK0 schema, but no non-partial UNIQUE index exists in SQLite",
                        col.name,
                        language=LANGUAGE_V3,
                    )

            # Verify triggers BIDIRECTIONALLY (every declared trigger exists AND every physical trigger is declared)
            phys_triggers = {
                r[0]: r[1]
                for r in con.execute(
                    "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name=?", (tname,)
                ).fetchall()
            }
            declared_trigs = {tr.text for tr in tbl.triggers}
            for trig in tbl.triggers:
                if trig.text not in phys_triggers:
                    raise Diagnostic(
                        "SCHEMA_MISMATCH",
                        f"Declared trigger '{trig.text}' does not exist on SQLite table '{tname}'",
                        trig,
                        language=LANGUAGE_V3,
                    )
            undeclared_trigs = sorted(set(phys_triggers.keys()) - declared_trigs)
            if undeclared_trigs:
                raise Diagnostic(
                    "SCHEMA_MISMATCH",
                    f"SQLite table '{tname}' has undeclared physical triggers {undeclared_trigs}; declare them in triggers(...)",
                    tbl.name,
                    language=LANGUAGE_V3,
                )

        # Check the original spelling here. The exact-runtime verifier below
        # prepares the lowered statement with the runtime's scalar functions.
        for q, _csql in queries:
            dummy_params = {p.name.text: 0 for p in q.params}
            if _csql.uses_tenant_user:
                dummy_params["tenant_user"] = "00000000-0000-0000-0000-000000000000"
            try:
                con.execute(f"EXPLAIN {q.sql}", dummy_params)
            except sqlite3.Error as exc:
                raise Diagnostic(
                    "SQL_PREPARE_FAILED",
                    f"SQLite failed to prepare query '{q.name.text}': {exc}",
                    q.sql_token,
                    language=LANGUAGE_V3,
                )

        fingerprint = compute_schema_fingerprint(con, table_names)
    finally:
        con.close()

    # Exact-runtime Rust DQS=0 verifier (mandatory when require_dqs_zero=True)
    dqs_zero_verified = False
    sqlite_version: str | None = None
    if verifier_bin is not None and verifier_bin.exists():
        payload = {
            "ddl_sql": ddl_sql,
            "db_path": str(db_path) if db_path is not None else None,
            "tables": sorted(t.name.text for t in schema.tables),
            "queries": [
                {
                    "name": q.name.text,
                    "sql": checked.executable_sql,
                    "params": sorted(checked.params_used),
                    "projection": [_storage(c.logical_type, c.codec) for c in checked.projected_columns],
                }
                for q, checked in queries
            ],
        }
        proc = subprocess.run(
            [str(verifier_bin)],
            input=json.dumps(payload).encode("utf-8"),
            capture_output=True,
            check=False,
        )
        if proc.returncode != 0:
            err_msg = proc.stderr.decode("utf-8", errors="replace").strip() or proc.stdout.decode("utf-8", errors="replace").strip()
            raise Diagnostic(
                "SQL_PREPARE_FAILED",
                f"Runtime SQLite (DQS=0) verifier rejected query/schema: {err_msg}",
                schema.name,
                language=LANGUAGE_V3,
            )
        try:
            res = json.loads(proc.stdout.decode("utf-8"))
        except Exception as exc:
            raise Diagnostic(
                "SQL_PREPARE_FAILED",
                f"Runtime SQLite (DQS=0) verifier returned invalid JSON: {exc}",
                schema.name,
                language=LANGUAGE_V3,
            )
        if not (isinstance(res, dict) and res.get("ok") is True and res.get("dqs_zero") is True and isinstance(res.get("schema_fingerprint"), str)):
            raise Diagnostic(
                "SQL_PREPARE_FAILED",
                f"Runtime SQLite (DQS=0) verifier did not confirm ok=true and dqs_zero=true: {res!r}",
                schema.name,
                language=LANGUAGE_V3,
            )
        sqlite_version = res.get("sqlite_version")
        if not isinstance(sqlite_version, str) or not sqlite_version or fingerprint != res["schema_fingerprint"]:
            raise Diagnostic("SQL_PREPARE_FAILED", "Missing SQLite version or inconsistent schema fingerprint", schema.name, language=LANGUAGE_V3)
        dqs_zero_verified = True

    return {
        "schema_verified": True,
        "dqs_zero_verified": dqs_zero_verified,
        "schema_fingerprint": fingerprint,
        "sqlite_version": sqlite_version,
    }
