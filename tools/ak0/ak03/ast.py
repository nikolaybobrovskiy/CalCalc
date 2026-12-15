"""Immutable AST dataclasses and type representation for AK0/0.3."""

from __future__ import annotations

from dataclasses import dataclass, field

from ak_syntax import Diagnostic, Token

LANGUAGE_V3 = "AK0/0.3"

PROFILES = ("core", "data", "service")
SCALARS = ("i64", "bool", "decimal96")
DATA_PRIMS = ("unit", "string", "Uuid", "Date", "Instant", "Bytes", "JsonValue")
MAP_KEYS = ("string", "Uuid", "i64", "Date")
BUILTIN_GENERIC_TYPES = ("Option", "Result", "List", "Map")
BUILTIN_ADT_NAMES = ("Option", "Result", "TimeError", "JsonErrorKind", "BodyDecodeError", "DbError", "HttpResponse", "PasswordVerify")
BUILTIN_STRUCT_NAMES = ("JsonError", "HttpReply", "Upload")
VALID_CODECS = ("uuid_text_upper_d", "uuid_text_lower_d", "utc_ticks_text_trimmed", "sqlite_bool_int", "date_iso", "decimal96_blob", "decimal96_text", "text_enum")
VALID_STRUCT_JSON_OPTS = ("camel_case", "snake_case", "omit_null", "stj_strict", "quoted_numbers")
VALID_ENUM_JSON_OPTS = ("string_enum", "stj_strict")
VALID_HTTP_METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE")
VALID_AUTH_POLICIES = ("user", "public", "admin", "optional", "bearer")
REQUEST_CAPS = frozenset({"auth.session", "http.request", "rate.limit"})
SERVICE_CAPS = REQUEST_CAPS | {"auth.admin", "auth.optional", "auth.lookup", "crypto.password", "config.read", "db.probe", "clock.local"}


@dataclass(frozen=True)
class TypeRef:
    name: str
    args: tuple["TypeRef", ...] = ()
    site: Token | None = field(default=None, compare=False, repr=False)

    def __str__(self) -> str:
        if not self.args:
            return self.name
        return f"{self.name}<{', '.join(str(a) for a in self.args)}>"


T_I64 = TypeRef("i64")
T_BOOL = TypeRef("bool")
T_DEC96 = TypeRef("decimal96")
T_UNIT = TypeRef("unit")
T_STRING = TypeRef("string")
T_UUID = TypeRef("Uuid")
T_DATE = TypeRef("Date")
T_INSTANT = TypeRef("Instant")
T_BYTES = TypeRef("Bytes")
T_JSON = TypeRef("JsonValue")
T_TIME_ERR = TypeRef("TimeError")
T_JSON_ERR_KIND = TypeRef("JsonErrorKind")
T_JSON_ERR = TypeRef("JsonError")
T_BODY_DECODE_ERR = TypeRef("BodyDecodeError")
T_DB_ERR = TypeRef("DbError")
T_HTTP_RESP = TypeRef("HttpResponse")


def t_option(inner: TypeRef) -> TypeRef:
    return TypeRef("Option", (inner,))


def t_result(ok: TypeRef, err: TypeRef) -> TypeRef:
    return TypeRef("Result", (ok, err))


def t_list(inner: TypeRef) -> TypeRef:
    return TypeRef("List", (inner,))


def t_map(key: TypeRef, val: TypeRef) -> TypeRef:
    return TypeRef("Map", (key, val))


@dataclass(frozen=True)
class StructField:
    name: Token
    ty: TypeRef
    json_name: str | None = None
    json_decode: str | None = None


@dataclass(frozen=True)
class StructDecl:
    name: Token
    fields: tuple[StructField, ...]
    json_attrs: tuple[str, ...] = ()
    span: tuple[int, int] = (0, 0)
    doc: str = ""


@dataclass(frozen=True)
class VariantField:
    name: Token
    ty: TypeRef


@dataclass(frozen=True)
class VariantDecl:
    name: Token
    fields: tuple[VariantField, ...] = ()


@dataclass(frozen=True)
class EnumDecl:
    name: Token
    variants: tuple[VariantDecl, ...]
    json_attrs: tuple[str, ...] = ()
    span: tuple[int, int] = (0, 0)
    doc: str = ""

    @property
    def is_unit_enum(self) -> bool:
        return all(len(v.fields) == 0 for v in self.variants)


@dataclass(frozen=True)
class Param:
    name: Token
    ty: TypeRef
    codec: str | None = None


@dataclass(frozen=True)
class FnDecl:
    name: Token
    exported: bool
    params: tuple[Param, ...]
    ret_type: TypeRef
    requires: tuple["Expr", ...]
    body: "Block"
    span: tuple[int, int] = (0, 0)
    body_span: tuple[int, int] = (0, 0)
    doc: str = ""


@dataclass(frozen=True)
class ColumnDecl:
    name: Token
    ty: TypeRef
    codec: str | None = None
    is_pk: bool = False
    is_unique: bool = False


@dataclass(frozen=True)
class TableDecl:
    name: Token
    scope: str  # "shared" or "tenant"
    tenant_col: Token | None
    columns: tuple[ColumnDecl, ...]
    composite_pk: tuple[Token, ...] = ()
    triggers: tuple[Token, ...] = ()
    identity: tuple[Token, ...] = ()  # unique key, credential, stamp, enabled, admin, [display fields]

    @property
    def pk_columns(self) -> tuple[str, ...]:
        if self.composite_pk:
            return tuple(t.text for t in self.composite_pk)
        return tuple(c.name.text for c in self.columns if c.is_pk)

    @property
    def unique_column_sets(self) -> tuple[tuple[str, ...], ...]:
        sets: list[tuple[str, ...]] = []
        pk = self.pk_columns
        if pk:
            sets.append(pk)
        for c in self.columns:
            if c.is_unique:
                sets.append((c.name.text,))
        return tuple(sets)


@dataclass(frozen=True)
class SchemaDecl:
    name: Token
    dialect: str  # "sqlite"
    tables: tuple[TableDecl, ...]
    span: tuple[int, int] = (0, 0)
    doc: str = ""


@dataclass(frozen=True)
class QueryRet:
    kind: str  # "one" | "optional" | "many" | "affected_rows" | "unit"
    inner: TypeRef | None = None
    site: Token | None = None

    def expr_type(self) -> TypeRef:
        if self.kind == "one":
            assert self.inner is not None
            return t_result(self.inner, T_DB_ERR)
        if self.kind == "optional":
            assert self.inner is not None
            return t_result(t_option(self.inner), T_DB_ERR)
        if self.kind == "many":
            assert self.inner is not None
            return t_result(t_list(self.inner), T_DB_ERR)
        if self.kind == "affected_rows":
            return t_result(T_I64, T_DB_ERR)
        if self.kind == "unit":
            return t_result(T_UNIT, T_DB_ERR)
        raise AssertionError(f"Unknown query_ret kind: {self.kind}")


@dataclass(frozen=True)
class QueryDecl:
    mode: str  # "read" | "write"
    name: Token
    params: tuple[Param, ...]
    ret: QueryRet
    schema_name: Token
    tables: tuple[Token, ...]
    scope: str  # shared | tenant | key_conflict | admin | login | session
    sql: str
    sql_token: Token
    span: tuple[int, int] = (0, 0)
    doc: str = ""


@dataclass(frozen=True)
class CapSpec:
    kind: str  # Simple or target-qualified capability
    targets: tuple[Token, ...] = ()
    site: Token | None = None


@dataclass(frozen=True)
class HandlerDecl:
    name: Token
    params: tuple[Param, ...]
    ret_type: TypeRef
    in_tx: str | None  # None | "read" | "write"
    caps: tuple[CapSpec, ...]
    body: "Block"
    span: tuple[int, int] = (0, 0)
    body_span: tuple[int, int] = (0, 0)
    doc: str = ""


@dataclass(frozen=True)
class RouteParam:
    name: str
    constraint: str  # "int" | "i64" | "Uuid" | "guid" | "string"


@dataclass(frozen=True)
class RouteDecl:
    name: Token
    method: str
    path: str
    path_token: Token
    path_params: tuple[RouteParam, ...]
    auth: str  # VALID_AUTH_POLICIES
    body_param: Token | None
    body_type: TypeRef | None
    on_body_error: Token | None
    target_handler: Token
    target_args: tuple["Expr", ...]
    query_params: tuple[Param, ...] = ()
    trace_param: Token | None = None
    on_path_error: Token | None = None
    span: tuple[int, int] = (0, 0)
    doc: str = ""


@dataclass(frozen=True)
class Pattern:
    kind: str  # "wildcard" | "bool" | "int" | "string" | "variant" | "bind"
    token: Token
    type_name: Token | None = None
    variant_name: Token | None = None
    args: tuple["Pattern", ...] = ()
    value: object = None


@dataclass(frozen=True)
class MatchArm:
    pattern: Pattern
    body: "Expr | Block"


@dataclass(frozen=True)
class Stmt:
    kind: str  # "let" | "do" | "do_for"
    token: Token
    name: Token | None = None
    ty: TypeRef | None = None
    expr: "Expr | None" = None
    iter_var: Token | None = None
    iter_expr: "Expr | None" = None
    body: "Block | None" = None


@dataclass(frozen=True)
class Block:
    stmts: tuple[Stmt, ...]
    tail: "Expr"
    token: Token


@dataclass(frozen=True)
class Expr:
    kind: str
    token: Token
    value: object = None
    op: str | None = None
    args: tuple["Expr", ...] = ()
    names: tuple[Token, ...] = ()
    fields: tuple[tuple[Token, "Expr"], ...] = ()
    blocks: tuple[Block, ...] = ()
    arms: tuple[MatchArm, ...] = ()
    # For `for x in xs [fold acc = init] block`
    iter_var: Token | None = None
    fold_var: Token | None = None
    tx_mode: str | None = None


@dataclass(frozen=True)
class ImportDecl:
    name: Token
    span: tuple[int, int] = (0, 0)


@dataclass(frozen=True)
class ModuleAST:
    profile: str  # "core" | "data" | "service"
    imports: tuple[ImportDecl, ...]
    structs: tuple[StructDecl, ...]
    enums: tuple[EnumDecl, ...]
    functions: tuple[FnDecl, ...]
    schemas: tuple[SchemaDecl, ...]
    queries: tuple[QueryDecl, ...]
    handlers: tuple[HandlerDecl, ...]
    routes: tuple[RouteDecl, ...]
    decl_order: tuple[tuple[str, str, tuple[int, int]], ...]
    source: str


__all__ = [
    "BUILTIN_ADT_NAMES",
    "BUILTIN_GENERIC_TYPES",
    "BUILTIN_STRUCT_NAMES",
    "Block",
    "CapSpec",
    "ColumnDecl",
    "DATA_PRIMS",
    "Diagnostic",
    "EnumDecl",
    "Expr",
    "FnDecl",
    "HandlerDecl",
    "ImportDecl",
    "LANGUAGE_V3",
    "MAP_KEYS",
    "MatchArm",
    "ModuleAST",
    "PROFILES",
    "Param",
    "Pattern",
    "QueryDecl",
    "QueryRet",
    "RouteDecl",
    "RouteParam",
    "SCALARS",
    "SchemaDecl",
    "Stmt",
    "StructDecl",
    "StructField",
    "T_BODY_DECODE_ERR",
    "T_BOOL",
    "T_BYTES",
    "T_DATE",
    "T_DB_ERR",
    "T_DEC96",
    "T_HTTP_RESP",
    "T_I64",
    "T_INSTANT",
    "T_JSON",
    "T_JSON_ERR",
    "T_JSON_ERR_KIND",
    "T_STRING",
    "T_TIME_ERR",
    "T_UNIT",
    "T_UUID",
    "TableDecl",
    "Token",
    "TypeRef",
    "VALID_AUTH_POLICIES",
    "VALID_CODECS",
    "VALID_ENUM_JSON_OPTS",
    "VALID_HTTP_METHODS",
    "VALID_STRUCT_JSON_OPTS",
    "VariantDecl",
    "VariantField",
    "t_list",
    "t_map",
    "t_option",
    "t_result",
]
