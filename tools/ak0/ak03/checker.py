"""AK0/0.3 static semantic checker: profiles, bidirectional types, exhaustiveness, caps, tx, and SQL."""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field
from pathlib import Path

from ak_check import Program as ProgramV2
from ak_syntax import Diagnostic, decimal_parts
from ak03.ast import (
    DATA_PRIMS,
    LANGUAGE_V3,
    MAP_KEYS,
    REQUEST_CAPS,
    SERVICE_CAPS,
    SCALARS,
    T_BODY_DECODE_ERR,
    T_BOOL,
    T_BYTES,
    T_DATE,
    T_DB_ERR,
    T_DEC96,
    T_HTTP_RESP,
    T_I64,
    T_INSTANT,
    T_JSON,
    T_JSON_ERR,
    T_JSON_ERR_KIND,
    T_STRING,
    T_TIME_ERR,
    T_UNIT,
    T_UUID,
    Block,
    EnumDecl,
    Expr,
    FnDecl,
    HandlerDecl,
    ModuleAST,
    Pattern,
    QueryDecl,
    RouteDecl,
    SchemaDecl,
    StructDecl,
    StructField,
    Token,
    TypeRef,
    t_list,
    t_map,
    t_option,
    t_result,
)
from ak03.parser import ROUTE_PARAM_RE, is_v3_source, parse_module, tokenize
from ak03.sql_check import (
    SQL_NULL,
    SQL_AFFINITY,
    CheckedSql,
    check_query_sql,
    validate_codec_for_type,
    verify_schema_and_queries_sqlite,
)

PROFILE_RANK = {"core": 0, "data": 1, "service": 2}
MIN_I64 = -(1 << 63)
MAX_I64 = (1 << 63) - 1


def _ascii_lower(s: str) -> str:
    return "".join(chr(ord(c) + 32) if "A" <= c <= "Z" else c for c in s)


def _to_camel_case(name: str) -> str:
    parts = [p for p in name.split("_") if p]
    if not parts:
        return name
    return parts[0] + "".join(p[:1].upper() + p[1:] for p in parts[1:])


def wire_field_name(field_name: str, explicit: str | None, struct_attrs: tuple[str, ...]) -> str:
    if explicit is not None:
        return explicit
    if "camel_case" in struct_attrs:
        return _to_camel_case(field_name)
    return field_name


def normalize_axum_route_path(path: str) -> str:
    """Convert AK0 typed route `{id:int}` -> Axum 0.8 `{id}`."""
    return re.sub(r"\{([A-Za-z_][A-Za-z0-9_]*):[A-Za-z0-9_]+\}", r"{\1}", path)


def normalize_route_shape(path: str) -> str:
    """Convert AK0 route `/v1/foods/{id:int}` -> structural shape `/v1/foods/{}` for overlap detection."""
    return re.sub(r"\{[^}]+\}", "{}", path)


def _projection_type_matches(proj_ty: TypeRef, target_ty: TypeRef) -> bool:
    if proj_ty == SQL_NULL:
        return target_ty.name == "Option" and target_ty.args[0] in SQL_AFFINITY
    if proj_ty == target_ty:
        return True
    if target_ty.name == "Option" and len(target_ty.args) == 1 and proj_ty == target_ty.args[0]:
        return True
    return False


@dataclass(frozen=True)
class ImportedCoreFn:
    name: str
    params: tuple[tuple[str, TypeRef], ...]
    ret: TypeRef


@dataclass(frozen=True)
class ImportedModule:
    name: str
    profile: str
    source_path: Path | None
    revision: str
    dependency_fingerprint: str
    exported_fns: dict[str, ImportedCoreFn]
    structs: dict[str, StructDecl]
    enums: dict[str, EnumDecl]
    source: str
    is_v2_core: bool = False
    checked_v3: "CheckedProgram | None" = field(default=None, compare=False, repr=False)
    transitive_files: tuple[tuple[Path, str], ...] = ()


@dataclass(frozen=True)
class CapSet:
    auth_user: bool = False
    clock_utc: bool = False
    rand_uuid: bool = False
    db_read: frozenset[str] = frozenset()
    db_write: frozenset[str] = frozenset()
    http_client: frozenset[str] = frozenset()
    effects: frozenset[str] = frozenset()

    @classmethod
    def for_query(cls, q: QueryDecl, sql: CheckedSql) -> CapSet:
        effect = {"admin": "auth.admin", "login": "auth.lookup"}.get(q.scope)
        return cls(auth_user=q.scope in ("tenant", "key_conflict"),
                   effects=frozenset([effect]) if effect else frozenset(),
                   db_read=sql.read_tables, db_write=sql.write_tables)

    def is_superset_of(self, other: "CapSet") -> bool:
        if other.auth_user and not self.auth_user:
            return False
        if other.clock_utc and not self.clock_utc:
            return False
        if other.rand_uuid and not self.rand_uuid:
            return False
        if not other.db_read.issubset(self.db_read):
            return False
        if not other.db_write.issubset(self.db_write):
            return False
        if not other.http_client.issubset(self.http_client):
            return False
        return self.effects.issuperset(other.effects)

    def union(self, other: "CapSet") -> "CapSet":
        return CapSet(
            auth_user=self.auth_user or other.auth_user,
            clock_utc=self.clock_utc or other.clock_utc,
            rand_uuid=self.rand_uuid or other.rand_uuid,
            db_read=self.db_read | other.db_read,
            db_write=self.db_write | other.db_write,
            http_client=self.http_client | other.http_client,
            effects=self.effects | other.effects,
        )

    def to_list(self) -> list[str]:
        out: list[str] = []
        if self.auth_user:
            out.append("auth.user")
        if self.clock_utc:
            out.append("clock.utc")
        if self.rand_uuid:
            out.append("rand.uuid")
        out.extend(sorted(self.effects))
        if self.db_read:
            out.append(f"db.read({', '.join(sorted(self.db_read))})")
        if self.db_write:
            out.append(f"db.write({', '.join(sorted(self.db_write))})")
        for hc in sorted(self.http_client):
            out.append(f"http.client({hc})")
        return out


@dataclass
class CheckedProgram:
    ast: ModuleAST
    revision: str
    dependency_fingerprint: str
    imports: dict[str, ImportedModule]
    structs: dict[str, StructDecl]
    enums: dict[str, EnumDecl]
    functions: dict[str, FnDecl]
    schemas: dict[str, SchemaDecl]
    queries: dict[str, QueryDecl]
    checked_sql: dict[str, CheckedSql]
    handlers: dict[str, HandlerDecl]
    handler_caps: dict[str, CapSet]
    handler_used_caps: dict[str, CapSet]
    handler_txs: dict[str, list[dict]]
    routes: dict[str, RouteDecl]
    direct_callees: dict[str, set[str]]
    type_uses: dict[str, set[str]]
    expr_types: dict[int, TypeRef]
    schema_verified: bool = False
    dqs_zero_verified: bool = False
    schema_fingerprint: str | None = None
    sqlite_version: str | None = None
    dependency_files: tuple[tuple[Path, str], ...] = ()


def _builtin_variants(ty: TypeRef, profile: str) -> dict[str, tuple[TypeRef, ...]] | None:
    if profile == "core":
        return None
    if ty.name == "Option" and len(ty.args) == 1:
        return {"None": (), "Some": (ty.args[0],)}
    if ty.name == "Result" and len(ty.args) == 2:
        return {"Ok": (ty.args[0],), "Err": (ty.args[1],)}
    if ty.name == "TimeError" and not ty.args:
        return {"OutOfRange": ()}
    if ty.name == "JsonErrorKind" and not ty.args:
        return {
            "Syntax": (),
            "TypeMismatch": (),
            "InvalidEnum": (),
            "InvalidGuid": (),
            "InvalidInstant": (),
            "MissingRequired": (),
            "DuplicateKey": (),
        }
    if profile == "service":
        if ty.name == "PasswordVerify" and not ty.args:
            return {"Valid": (), "ValidNeedsRehash": (), "Invalid": ()}
        if ty.name == "BodyDecodeError" and not ty.args:
            return {"NullBody": (), "Malformed": (T_JSON_ERR,)}
        if ty.name == "DbError" and not ty.args:
            return {
                "Busy": (),
                "Constraint": (T_STRING,),
                "CorruptData": (T_STRING,),
                "CommitFailed": (),
                "Cancelled": (),
                "Io": (),
            }
        if ty.name == "HttpResponse" and not ty.args:
            return {
                "Empty": (T_I64,),
                "Json": (T_I64, T_STRING, T_STRING),
                "Created": (T_STRING, T_STRING, T_STRING),
                "Headers": (T_I64, t_option(T_STRING), T_STRING, t_map(T_STRING, t_list(T_STRING))),
            }
    return None


def _builtin_struct_fields(name: str, profile: str) -> dict[str, TypeRef] | None:
    if name == "HttpReply" and profile == "service":
        return {"status": T_I64, "body": T_STRING}
    if name == "Upload" and profile == "service":
        return {"content_type": T_STRING, "bytes": T_BYTES}
    if name == "JsonError" and profile in ("data", "service"):
        return {"path": T_STRING, "kind": T_JSON_ERR_KIND}
    return None


def _qualified(mod_name: str, ty: TypeRef, structs, enums) -> TypeRef:
    name = ty.name
    if name in structs or name in enums or "." in name:
        name = f"{mod_name}.{name}"
    return TypeRef(name, tuple(_qualified(mod_name, a, structs, enums) for a in ty.args), ty.site)


def _load_imported_module(
    mod_name: str,
    site: Token,
    caller_profile: str,
    search_paths: list[Path],
    in_progress: set[str],
) -> ImportedModule:
    if mod_name in in_progress:
        raise Diagnostic("IMPORT_CYCLE", f"Cyclic import involving module '{mod_name}'", site, language=LANGUAGE_V3)

    found_path: Path | None = None
    for base in search_paths:
        cand = base / f"{mod_name}.ak0"
        if cand.exists():
            found_path = cand.resolve()
            break
    if found_path is None:
        raise Diagnostic(
            "IMPORT_NOT_FOUND",
            f"Cannot find imported module '{mod_name}.ak0' in search paths {[str(p) for p in search_paths]}",
            site,
            language=LANGUAGE_V3,
        )

    src = found_path.read_bytes().decode("utf-8-sig")
    rev = hashlib.sha256(src.encode("utf-8")).hexdigest()
    in_progress.add(mod_name)
    try:
        if not is_v3_source(src):
            prog = ProgramV2(src)
            if not prog.is_v2:
                raise Diagnostic(
                    "PROFILE_VIOLATION",
                    f"Imported module '{mod_name}' must be AK0/0.21 core or AK0/0.3",
                    site,
                    language=LANGUAGE_V3,
                )
            exp_fns: dict[str, ImportedCoreFn] = {}

            def v2_ty(ty) -> TypeRef:
                return TypeRef(ty.name if ty.name in SCALARS else f"{mod_name}.{ty.name}")

            for fname, fn in prog.functions.items():
                if fn.exported:
                    params = tuple((p.text, v2_ty(ty)) for p, ty in fn.params)
                    exp_fns[fname] = ImportedCoreFn(fname, params, v2_ty(fn.result))
            return ImportedModule(
                name=mod_name,
                profile="core",
                source_path=found_path,
                revision=rev,
                dependency_fingerprint=rev,
                exported_fns=exp_fns,
                structs={
                    name: StructDecl(decl.name, tuple(StructField(f, TypeRef(t.name)) for f, t in decl.members))
                    for name, decl in prog.types.items()
                },
                enums={},
                source=src,
                is_v2_core=True,
                checked_v3=None,
                transitive_files=((found_path, rev),),
            )

        checked = check_source(
            src,
            search_paths=[found_path.parent, *search_paths],
            _in_progress=in_progress,
        )
        if PROFILE_RANK[checked.ast.profile] > PROFILE_RANK[caller_profile]:
            raise Diagnostic(
                "PROFILE_VIOLATION",
                f"Module with profile '{caller_profile}' cannot import higher-profile module '{mod_name}' ('{checked.ast.profile}')",
                site,
                language=LANGUAGE_V3,
            )
        def exported_ty(ty: TypeRef) -> TypeRef:
            return _qualified(mod_name, ty, checked.structs, checked.enums)

        exp_fns = {
            fname: ImportedCoreFn(fname, tuple((p.name.text, exported_ty(p.ty)) for p in fn.params), exported_ty(fn.ret_type))
            for fname, fn in checked.functions.items()
            if fn.exported
        }
        # Merkle-style transitive fingerprint combining this module's revision + all its dependencies
        merkle = hashlib.sha256(f"{rev}\n{checked.dependency_fingerprint}".encode("utf-8")).hexdigest()
        all_files: dict[Path, str] = {found_path: rev}
        for fp_path, fp_hash in checked.dependency_files:
            all_files[fp_path] = fp_hash
        return ImportedModule(
            name=mod_name,
            profile=checked.ast.profile,
            source_path=found_path,
            revision=rev,
            dependency_fingerprint=merkle,
            exported_fns=exp_fns,
            structs=dict(checked.structs),
            enums=dict(checked.enums),
            source=src,
            is_v2_core=False,
            checked_v3=checked,
            transitive_files=tuple(sorted(all_files.items(), key=lambda kv: str(kv[0]))),
        )
    finally:
        in_progress.discard(mod_name)


class _Checker:
    def __init__(
        self,
        ast: ModuleAST,
        *,
        search_paths: list[Path],
        ddl_sql: str | None = None,
        db_path: Path | None = None,
        verifier_bin: Path | None = None,
        require_dqs_zero: bool = False,
        in_progress: set[str] | None = None,
    ):
        self.ast = ast
        self.profile = ast.profile
        self.search_paths = search_paths
        self.ddl_sql = ddl_sql
        self.db_path = db_path
        self.verifier_bin = verifier_bin
        self.require_dqs_zero = require_dqs_zero
        self.in_progress = set(in_progress or ())

        self.imports: dict[str, ImportedModule] = {}
        self.structs: dict[str, StructDecl] = {}
        self.enums: dict[str, EnumDecl] = {}
        self.functions: dict[str, FnDecl] = {}
        self.schemas: dict[str, SchemaDecl] = {}
        self.queries: dict[str, QueryDecl] = {}
        self.checked_sql: dict[str, CheckedSql] = {}
        self.handlers: dict[str, HandlerDecl] = {}
        self.handler_caps: dict[str, CapSet] = {}
        self.handler_used_caps: dict[str, CapSet] = {}
        self.handler_txs: dict[str, list[dict]] = {}
        self.routes: dict[str, RouteDecl] = {}
        self.direct_callees: dict[str, set[str]] = {}
        self.type_uses: dict[str, set[str]] = {}
        self.expr_types: dict[int, TypeRef] = {}
        self.schema_verified = False
        self.dqs_zero_verified = False
        self.schema_fingerprint: str | None = None
        self.sqlite_version: str | None = None

    def check(self) -> CheckedProgram:
        if "__ak0_" in self.ast.source:
            for tok in tokenize(self.ast.source):
                if tok.kind == "ID" and tok.text.startswith("__ak0_"):
                    raise Diagnostic("RESERVED_IDENTIFIER", "Prefix '__ak0_' is reserved for generated Rust", tok.to_token(), language=LANGUAGE_V3)
        self._check_profile_declarations()
        self._load_imports()
        self._register_declarations()
        self._check_type_definitions_and_cycles()
        self._check_json_wire_collisions()
        self._check_schemas_and_queries()
        self._check_handler_headers()
        self._check_all_bodies()
        self._check_call_cycles()
        self._check_routes()
        self._run_sqlite_verification()

        rev = hashlib.sha256(self.ast.source.encode("utf-8")).hexdigest()
        dep_parts = [
            f"import:{name}:{mod.revision}:{mod.dependency_fingerprint}"
            for name, mod in sorted(self.imports.items())
        ]
        if self.schema_fingerprint:
            dep_parts.append(f"schema:{self.schema_fingerprint}")
        elif self.ddl_sql is not None:
            dep_parts.append(f"ddl:{hashlib.sha256(self.ddl_sql.encode('utf-8')).hexdigest()}")
        dep_fp = hashlib.sha256("\n".join(dep_parts).encode("utf-8")).hexdigest()

        dep_files: dict[Path, str] = {}
        for mod in self.imports.values():
            for p, h in mod.transitive_files:
                dep_files[p] = h

        return CheckedProgram(
            ast=self.ast,
            revision=rev,
            dependency_fingerprint=dep_fp,
            imports=self.imports,
            structs=self.structs,
            enums=self.enums,
            functions=self.functions,
            schemas=self.schemas,
            queries=self.queries,
            checked_sql=self.checked_sql,
            handlers=self.handlers,
            handler_caps=self.handler_caps,
            handler_used_caps=self.handler_used_caps,
            handler_txs=self.handler_txs,
            routes=self.routes,
            direct_callees=self.direct_callees,
            type_uses=self.type_uses,
            expr_types=self.expr_types,
            schema_verified=self.schema_verified,
            dqs_zero_verified=self.dqs_zero_verified,
            schema_fingerprint=self.schema_fingerprint,
            sqlite_version=self.sqlite_version,
            dependency_files=tuple(sorted(dep_files.items(), key=lambda kv: str(kv[0]))),
        )

    def _check_profile_declarations(self) -> None:
        if self.profile == "core":
            if self.ast.enums or self.ast.schemas or self.ast.queries or self.ast.handlers or self.ast.routes:
                raise Diagnostic(
                    "PROFILE_VIOLATION",
                    "profile core allows only flat structs and pure functions",
                    language=LANGUAGE_V3,
                )
        elif self.profile == "data":
            if self.ast.schemas or self.ast.queries or self.ast.handlers or self.ast.routes:
                raise Diagnostic(
                    "PROFILE_VIOLATION",
                    "profile data cannot declare schema, query, handler, or route",
                    language=LANGUAGE_V3,
                )
        if len(self.ast.schemas) > 1:
            raise Diagnostic(
                "MULTI_SCHEMA_UNSUPPORTED",
                "Stage 1 supports at most one schema declaration per module",
                self.ast.schemas[1].name,
                language=LANGUAGE_V3,
            )

    def _load_imports(self) -> None:
        for imp in self.ast.imports:
            if imp.name.text in self.imports:
                raise Diagnostic("DUPLICATE", f"Duplicate import '{imp.name.text}'", imp.name, language=LANGUAGE_V3)
            self.imports[imp.name.text] = _load_imported_module(
                imp.name.text, imp.name, self.profile, self.search_paths, self.in_progress
            )

    def _register_declarations(self) -> None:
        all_names: set[str] = set()

        def reg(tok: Token, kind: str) -> None:
            if tok.text in all_names:
                raise Diagnostic("DUPLICATE", f"Duplicate declaration '{tok.text}'", tok, language=LANGUAGE_V3)
            all_names.add(tok.text)

        for s in self.ast.structs:
            reg(s.name, "struct")
            self.structs[s.name.text] = s
        for e in self.ast.enums:
            reg(e.name, "enum")
            self.enums[e.name.text] = e
        for fn in self.ast.functions:
            reg(fn.name, "fn")
            self.functions[fn.name.text] = fn
            self.direct_callees[fn.name.text] = set()
            self.type_uses[fn.name.text] = set()
        for sc in self.ast.schemas:
            reg(sc.name, "schema")
            self.schemas[sc.name.text] = sc
        for q in self.ast.queries:
            reg(q.name, "query")
            self.queries[q.name.text] = q
        for h in self.ast.handlers:
            reg(h.name, "handler")
            self.handlers[h.name.text] = h
            self.direct_callees[h.name.text] = set()
            self.type_uses[h.name.text] = set()
            self.handler_txs[h.name.text] = []
        for r in self.ast.routes:
            reg(r.name, "route")
            self.routes[r.name.text] = r

    def _struct_fields(self, name: str) -> dict[str, TypeRef] | None:
        if name in self.structs:
            return {f.name.text: f.ty for f in self.structs[name].fields}
        prefix, _, local = name.rpartition(".")
        imports = self.imports
        mod = None
        for segment in prefix.split("."):
            mod = imports.get(segment)
            if mod is None:
                return None
            # A v2 core has records but cannot itself import another module.
            imports = mod.checked_v3.imports if mod.checked_v3 is not None else {}
        if mod is None or local not in mod.structs:
            return None
        return {f.name.text: _qualified(prefix, f.ty, mod.structs, mod.enums) for f in mod.structs[local].fields}

    def _validate_type(self, ty: TypeRef) -> None:
        if "." in ty.name:
            prefix, local = ty.name.split(".", 1)
            mod = self.imports.get(prefix)
            if mod and (local in mod.structs or local in mod.enums):
                return
        if ty.name in SCALARS:
            return
        if self.profile == "core":
            if ty.name in self.structs:
                return
            raise Diagnostic(
                "PROFILE_VIOLATION",
                f"Type '{ty}' is not allowed in profile core",
                ty.site,
                language=LANGUAGE_V3,
            )
        if ty.name in DATA_PRIMS:
            return
        if ty.name in ("TimeError", "JsonErrorKind", "JsonError"):
            return
        if ty.name in ("BodyDecodeError", "DbError", "HttpResponse", "PasswordVerify", "HttpReply", "Upload"):
            if self.profile != "service":
                raise Diagnostic(
                    "PROFILE_VIOLATION",
                    f"Type '{ty.name}' is only available in profile service",
                    ty.site,
                    language=LANGUAGE_V3,
                )
            return
        if ty.name in ("Option", "List"):
            self._validate_type(ty.args[0])
            return
        if ty.name == "Result":
            self._validate_type(ty.args[0])
            self._validate_type(ty.args[1])
            return
        if ty.name == "Map":
            if ty.args[0].name not in MAP_KEYS:
                raise Diagnostic("INVALID_MAP_KEY", f"Unsupported Map key type '{ty.args[0]}'", ty.site, language=LANGUAGE_V3)
            self._validate_type(ty.args[1])
            return
        if ty.name in self.structs or ty.name in self.enums:
            return
        raise Diagnostic("UNKNOWN_TYPE", f"Unknown type '{ty}'", ty.site, language=LANGUAGE_V3)

    def _check_type_definitions_and_cycles(self) -> None:
        type_deps: dict[str, set[str]] = {}

        def collect_deps(ty: TypeRef, out: set[str]) -> None:
            if ty.name in self.structs or ty.name in self.enums:
                out.add(ty.name)
            for a in ty.args:
                collect_deps(a, out)

        for s in self.structs.values():
            if "camel_case" in s.json_attrs and "snake_case" in s.json_attrs:
                raise Diagnostic(
                    "JSON_INVALID_ATTR",
                    f"Struct '{s.name.text}' cannot combine @json(camel_case) and @json(snake_case)",
                    s.name,
                    language=LANGUAGE_V3,
                )
            seen_f: set[str] = set()
            deps: set[str] = set()
            for f in s.fields:
                if f.name.text in seen_f:
                    raise Diagnostic("DUPLICATE", f"Duplicate field '{f.name.text}' in struct '{s.name.text}'", f.name, language=LANGUAGE_V3)
                seen_f.add(f.name.text)
                self._validate_type(f.ty)
                if self.profile == "core" and f.ty.name not in SCALARS:
                    raise Diagnostic("PROFILE_VIOLATION", "profile core structs must be flat (scalar fields only)", f.name, language=LANGUAGE_V3)
                collect_deps(f.ty, deps)
            type_deps[s.name.text] = deps

        for e in self.enums.values():
            seen_v: set[str] = set()
            deps = set()
            for v in e.variants:
                if v.name.text in seen_v:
                    raise Diagnostic("DUPLICATE", f"Duplicate variant '{v.name.text}' in enum '{e.name.text}'", v.name, language=LANGUAGE_V3)
                seen_v.add(v.name.text)
                seen_vf: set[str] = set()
                for vf in v.fields:
                    if vf.name.text in seen_vf:
                        raise Diagnostic("DUPLICATE", f"Duplicate variant field '{vf.name.text}'", vf.name, language=LANGUAGE_V3)
                    seen_vf.add(vf.name.text)
                    self._validate_type(vf.ty)
                    collect_deps(vf.ty, deps)
            if e.json_attrs and "string_enum" not in e.json_attrs:
                raise Diagnostic(
                    "JSON_INVALID_ATTR",
                    f"@json on enum '{e.name.text}' requires string_enum; stj_strict only modifies matching",
                    e.name,
                    language=LANGUAGE_V3,
                )
            if "string_enum" in e.json_attrs and not e.is_unit_enum:
                raise Diagnostic(
                    "JSON_INVALID_ATTR",
                    f"@json(string_enum) is only valid on unit enums, not ADT '{e.name.text}'",
                    e.name,
                    language=LANGUAGE_V3,
                )
            type_deps[e.name.text] = deps

        # Detect cycles (RECURSIVE_TYPE)
        state: dict[str, int] = {}

        def dfs(name: str) -> None:
            state[name] = 1
            for nxt in type_deps.get(name, ()):
                st = state.get(nxt, 0)
                if st == 1:
                    site = self.structs[name].name if name in self.structs else self.enums[name].name
                    raise Diagnostic(
                        "RECURSIVE_TYPE",
                        f"Recursive user type cycle involving '{name}' -> '{nxt}' is forbidden in AK0/0.3",
                        site,
                        language=LANGUAGE_V3,
                    )
                if st == 0:
                    dfs(nxt)
            state[name] = 2

        for name in type_deps:
            if state.get(name, 0) == 0:
                dfs(name)

    def _check_json_wire_collisions(self) -> None:
        for s in self.structs.values():
            if not s.json_attrs and not any(f.json_name is not None or f.json_decode for f in s.fields):
                continue
            ci = "stj_strict" in s.json_attrs
            seen: dict[str, str] = {}
            for f in s.fields:
                if f.json_decode and (not s.json_attrs or
                        (f.json_decode == "int32" and f.ty not in (T_I64, t_option(T_I64))) or
                        (f.json_decode == "default_false" and f.ty != T_BOOL)):
                    raise Diagnostic("TYPE_MISMATCH", f"Invalid @json({f.json_decode}) on '{f.name.text}: {f.ty}'",
                                     f.name, language=LANGUAGE_V3)
                wname = wire_field_name(f.name.text, f.json_name, s.json_attrs)
                key = _ascii_lower(wname) if ci else wname
                if key in seen:
                    raise Diagnostic(
                        "JSON_FIELD_COLLISION",
                        f"JSON wire name '{wname}' on field '{f.name.text}' collides with '{seen[key]}' in struct '{s.name.text}'",
                        f.name,
                        language=LANGUAGE_V3,
                    )
                seen[key] = wname
        for e in self.enums.values():
            if not e.json_attrs:
                continue
            ci = "stj_strict" in e.json_attrs
            seen_v: dict[str, str] = {}
            for v in e.variants:
                key = _ascii_lower(v.name.text) if ci else v.name.text
                if key in seen_v:
                    raise Diagnostic(
                        "JSON_FIELD_COLLISION",
                        f"JSON enum variant '{v.name.text}' collides case-insensitively with '{seen_v[key]}' in enum '{e.name.text}'",
                        v.name,
                        language=LANGUAGE_V3,
                    )
                seen_v[key] = v.name.text

    def _check_schemas_and_queries(self) -> None:
        text_enums = frozenset(n for n, e in self.enums.items() if e.is_unit_enum and "string_enum" in e.json_attrs)
        for sc in self.schemas.values():
            seen_t: set[str] = set()
            for tbl in sc.tables:
                if tbl.name.text in seen_t:
                    raise Diagnostic("DUPLICATE", f"Duplicate table '{tbl.name.text}' in schema '{sc.name.text}'", tbl.name, language=LANGUAGE_V3)
                seen_t.add(tbl.name.text)
                col_map: dict[str, ColumnDecl] = {}
                for c in tbl.columns:
                    if c.name.text in col_map:
                        raise Diagnostic("DUPLICATE", f"Duplicate column '{c.name.text}' in table '{tbl.name.text}'", c.name, language=LANGUAGE_V3)
                    col_map[c.name.text] = c
                    self._validate_type(c.ty)
                    validate_codec_for_type(c.codec, c.ty, c.name, column=True, text_enums=text_enums)
                if tbl.scope == "tenant":
                    assert tbl.tenant_col is not None
                    if tbl.tenant_col.text not in col_map:
                        raise Diagnostic(
                            "SCHEMA_MISMATCH",
                            f"Tenant column '{tbl.tenant_col.text}' is not a column of table '{tbl.name.text}'",
                            tbl.tenant_col,
                            language=LANGUAGE_V3,
                        )
                    tcol_decl = col_map[tbl.tenant_col.text]
                    if tbl.identity:
                        fields = [t.text for t in tbl.identity]
                        required = [T_STRING, t_option(T_STRING), T_STRING, T_BOOL, T_BOOL]
                        if (tbl.pk_columns != (tbl.tenant_col.text,) or len(set(fields)) != len(fields)
                                or tbl.tenant_col.text in fields or any(f not in col_map for f in fields)
                                or [col_map[f].ty for f in fields[:5]] != required
                                or not col_map[fields[0]].is_unique):
                            raise Diagnostic("SCHEMA_MISMATCH", "identity requires the tenant UUID primary key and "
                                             "distinct unique key, credential, stamp, enabled, admin columns",
                                             tbl.name, language=LANGUAGE_V3)
                    # Column validation above has already required a compatible UUID codec.
                    if tcol_decl.ty != T_UUID:
                        raise Diagnostic(
                            "SCHEMA_MISMATCH",
                            f"Tenant column '{tbl.name.text}.{tbl.tenant_col.text}' must be non-null Uuid, got '{tcol_decl.ty}'",
                            tcol_decl.name,
                            language=LANGUAGE_V3,
                        )
                for pkc in tbl.composite_pk:
                    if pkc.text not in col_map:
                        raise Diagnostic(
                            "SCHEMA_MISMATCH",
                            f"PK column '{pkc.text}' is not a column of table '{tbl.name.text}'",
                            pkc,
                            language=LANGUAGE_V3,
                        )

        session_reader = None
        for q in self.queries.values():
            if q.schema_name.text not in self.schemas:
                raise Diagnostic("UNKNOWN_SCHEMA", f"Unknown schema '{q.schema_name.text}'", q.schema_name, language=LANGUAGE_V3)
            for p in q.params:
                self._validate_type(p.ty)
            if q.ret.inner is not None:
                self._validate_type(q.ret.inner)
            sc = self.schemas[q.schema_name.text]
            csql = check_query_sql(q, sc, text_enums=text_enums)
            self._check_query_projection(q, csql)
            if q.scope == "session":
                assert q.ret.inner is not None
                fields = self.structs[q.ret.inner.name].fields
                if session_reader or [f.ty for f in fields] != [T_STRING, T_BOOL, T_BOOL]:
                    raise Diagnostic("IDENTITY_SCOPE_INVALID", "Expected one session reader with stamp and two flags",
                                     q.name, language=LANGUAGE_V3)
                session_reader = q
            self.checked_sql[q.name.text] = csql

    def _check_query_projection(self, q: QueryDecl, csql: CheckedSql) -> None:
        if q.ret.kind not in ("one", "optional", "many"):
            return
        assert q.ret.inner is not None
        inner = q.ret.inner
        pcols = csql.projected_columns
        if inner.name in self.structs:
            st = self.structs[inner.name]
            if len(pcols) != len(st.fields):
                raise Diagnostic(
                    "SQL_PROJECTION_MISMATCH",
                    f"Query '{q.name.text}' projects {len(pcols)} column(s), but struct '{st.name.text}' has {len(st.fields)} field(s)",
                    q.sql_token,
                    language=LANGUAGE_V3,
                )
            for idx, (pcol, fld) in enumerate(zip(pcols, st.fields)):
                if not _projection_type_matches(pcol.logical_type, fld.ty):
                    raise Diagnostic(
                        "SQL_TYPE_MISMATCH",
                        f"Query '{q.name.text}' projected column #{idx + 1} has type '{pcol.logical_type}', incompatible with field '{st.name.text}.{fld.name.text}: {fld.ty}'",
                        q.sql_token,
                        language=LANGUAGE_V3,
                    )
        else:
            if len(pcols) != 1:
                raise Diagnostic(
                    "SQL_PROJECTION_MISMATCH",
                    f"Query '{q.name.text}' returning '{q.ret.kind}<{inner}>' must project exactly 1 column, got {len(pcols)}",
                    q.sql_token,
                    language=LANGUAGE_V3,
                )
            pcol = pcols[0]
            if not _projection_type_matches(pcol.logical_type, inner):
                raise Diagnostic(
                    "SQL_TYPE_MISMATCH",
                    f"Query '{q.name.text}' projected column has type '{pcol.logical_type}', incompatible with '{q.ret.kind}<{inner}>'",
                    q.sql_token,
                    language=LANGUAGE_V3,
                )

    def _check_param_uniqueness(self, params, decl_kind: str, decl_name: str) -> None:
        seen: set[str] = set()
        for p in params:
            if p.name.text in seen:
                raise Diagnostic(
                    "DUPLICATE",
                    f"Duplicate parameter '{p.name.text}' in {decl_kind} '{decl_name}'",
                    p.name,
                    language=LANGUAGE_V3,
                )
            if p.name.text in self.imports:
                raise Diagnostic(
                    "SHADOW_IMPORT",
                    f"Parameter '{p.name.text}' cannot shadow imported module",
                    p.name,
                    language=LANGUAGE_V3,
                )
            seen.add(p.name.text)

    def _check_handler_headers(self) -> None:
        for fn in self.functions.values():
            self._check_param_uniqueness(fn.params, "fn", fn.name.text)
            for p in fn.params:
                self._validate_type(p.ty)
            self._validate_type(fn.ret_type)

        known_tables: set[str] = {t.name.text for sc in self.schemas.values() for t in sc.tables}
        for h in self.handlers.values():
            self._check_param_uniqueness(h.params, "handler", h.name.text)
            for p in h.params:
                self._validate_type(p.ty)
            self._validate_type(h.ret_type)
            auth_user = False
            clock_utc = False
            rand_uuid = False
            db_read: set[str] = set()
            db_write: set[str] = set()
            http_client: set[str] = set()
            for cap in h.caps:
                if cap.kind == "auth.user":
                    auth_user = True
                elif cap.kind == "clock.utc":
                    clock_utc = True
                elif cap.kind == "rand.uuid":
                    rand_uuid = True
                elif cap.kind == "db.read":
                    for t in cap.targets:
                        if t.text not in known_tables:
                            raise Diagnostic("SQL_UNKNOWN_TABLE", f"Unknown table '{t.text}' in db.read(...)", t, language=LANGUAGE_V3)
                        db_read.add(t.text)
                elif cap.kind == "db.write":
                    for t in cap.targets:
                        if t.text not in known_tables:
                            raise Diagnostic("SQL_UNKNOWN_TABLE", f"Unknown table '{t.text}' in db.write(...)", t, language=LANGUAGE_V3)
                        db_write.add(t.text)
                elif cap.kind == "http.client":
                    for t in cap.targets:
                        http_client.add(t.text)
            self.handler_caps[h.name.text] = CapSet(
                auth_user=auth_user,
                clock_utc=clock_utc,
                rand_uuid=rand_uuid,
                db_read=frozenset(db_read),
                db_write=frozenset(db_write),
                http_client=frozenset(http_client),
                effects=frozenset(cap.kind for cap in h.caps if cap.kind in SERVICE_CAPS),
            )
            self.handler_used_caps[h.name.text] = CapSet()

    def _check_all_bodies(self) -> None:
        for fn in self.functions.values():
            env = {p.name.text: p.ty for p in fn.params}
            for req in fn.requires:
                rty = self._check_expr(req, env, expected=T_BOOL, owner=fn.name.text, is_handler=False, tx_ctx=None, tx_owner=False, ret_type=fn.ret_type)
                if rty != T_BOOL:
                    raise Diagnostic("TYPE_MISMATCH", f"requires condition must be bool, got '{rty}'", req.token, language=LANGUAGE_V3)
            body_ty = self._check_block(fn.body, env, expected=fn.ret_type, owner=fn.name.text, is_handler=False, tx_ctx=None, tx_owner=False, ret_type=fn.ret_type)
            if body_ty != fn.ret_type:
                raise Diagnostic(
                    "TYPE_MISMATCH",
                    f"Function '{fn.name.text}' declared return type '{fn.ret_type}', got '{body_ty}'",
                    fn.name,
                    language=LANGUAGE_V3,
                )

        for h in self.handlers.values():
            env = {p.name.text: p.ty for p in h.params}
            # Direct tail of an `in transaction(...)` helper returning Result<_, DbError> may directly return Result<_, DbError>
            allow_tail_db = (
                h.in_tx is not None
                and h.ret_type.name == "Result"
                and len(h.ret_type.args) == 2
                and h.ret_type.args[1] == T_DB_ERR
            )
            body_ty = self._check_block(
                h.body,
                env,
                expected=h.ret_type,
                owner=h.name.text,
                is_handler=True,
                tx_ctx=h.in_tx,
                tx_owner=False,
                ret_type=h.ret_type,
                allow_db_result=allow_tail_db,
            )
            if body_ty != h.ret_type:
                raise Diagnostic(
                    "TYPE_MISMATCH",
                    f"Handler '{h.name.text}' declared return type '{h.ret_type}', got '{body_ty}'",
                    h.name,
                    language=LANGUAGE_V3,
                )

    def _check_block(
        self,
        block: Block,
        env: dict[str, TypeRef],
        *,
        expected: TypeRef | None,
        owner: str,
        is_handler: bool,
        tx_ctx: str | None,
        tx_owner: bool,
        ret_type: TypeRef,
        in_pure_only: bool = False,
        tx_ok_cell: list[TypeRef | None] | None = None,
        allow_db_result: bool = False,
    ) -> TypeRef:
        local = dict(env)
        declared: set[str] = set()
        for stmt in block.stmts:
            if stmt.kind == "let":
                assert stmt.name is not None and stmt.expr is not None
                if stmt.name.text in declared:
                    raise Diagnostic("DUPLICATE", f"Duplicate let '{stmt.name.text}' in this block", stmt.name, language=LANGUAGE_V3)
                declared.add(stmt.name.text)
                if stmt.name.text in self.imports:
                    raise Diagnostic(
                        "SHADOW_IMPORT",
                        f"Local variable '{stmt.name.text}' cannot shadow imported module",
                        stmt.name,
                        language=LANGUAGE_V3,
                    )
                if stmt.ty is not None:
                    self._validate_type(stmt.ty)
                vty = self._check_expr(
                    stmt.expr,
                    local,
                    expected=stmt.ty,
                    owner=owner,
                    is_handler=is_handler,
                    tx_ctx=tx_ctx,
                    tx_owner=tx_owner,
                    ret_type=ret_type,
                    in_pure_only=in_pure_only,
                    tx_ok_cell=tx_ok_cell,
                    allow_db_result=False,
                )
                if stmt.ty is not None and vty != stmt.ty and vty.name != "Never":
                    raise Diagnostic(
                        "TYPE_MISMATCH",
                        f"let '{stmt.name.text}' annotated '{stmt.ty}', got '{vty}'",
                        stmt.name,
                        language=LANGUAGE_V3,
                    )
                local[stmt.name.text] = stmt.ty if (stmt.ty is not None and vty.name == "Never") else vty
            elif stmt.kind == "do":
                assert stmt.expr is not None
                ety = self._check_expr(
                    stmt.expr,
                    local,
                    expected=T_UNIT,
                    owner=owner,
                    is_handler=is_handler,
                    tx_ctx=tx_ctx,
                    tx_owner=tx_owner,
                    ret_type=ret_type,
                    in_pure_only=in_pure_only,
                    tx_ok_cell=tx_ok_cell,
                    allow_db_result=False,
                )
                if ety != T_UNIT and ety.name != "Never":
                    if ety.name == "Result" and ety.args[1] == T_DB_ERR:
                        raise Diagnostic(
                            "TX_ERROR_SWALLOWED",
                            "Cannot discard Result<_, DbError> with 'do'; propagate with '?'",
                            stmt.token,
                            language=LANGUAGE_V3,
                        )
                    raise Diagnostic(
                        "TYPE_MISMATCH",
                        f"'do' statement requires expression of type 'unit', got '{ety}'",
                        stmt.token,
                        language=LANGUAGE_V3,
                    )
            elif stmt.kind == "do_for":
                assert stmt.iter_var is not None and stmt.iter_expr is not None and stmt.body is not None
                if stmt.iter_var.text in self.imports:
                    raise Diagnostic(
                        "SHADOW_IMPORT",
                        f"Loop variable '{stmt.iter_var.text}' cannot shadow imported module",
                        stmt.iter_var,
                        language=LANGUAGE_V3,
                    )
                ity = self._check_expr(
                    stmt.iter_expr,
                    local,
                    expected=None,
                    owner=owner,
                    is_handler=is_handler,
                    tx_ctx=tx_ctx,
                    tx_owner=tx_owner,
                    ret_type=ret_type,
                    in_pure_only=in_pure_only,
                    tx_ok_cell=tx_ok_cell,
                    allow_db_result=False,
                )
                if ity.name != "List":
                    raise Diagnostic("TYPE_MISMATCH", f"do for requires List<T>, got '{ity}'", stmt.token, language=LANGUAGE_V3)
                loop_env = dict(local)
                loop_env[stmt.iter_var.text] = ity.args[0]
                bty = self._check_block(
                    stmt.body,
                    loop_env,
                    expected=T_UNIT,
                    owner=owner,
                    is_handler=is_handler,
                    tx_ctx=tx_ctx,
                    tx_owner=tx_owner,
                    ret_type=ret_type,
                    in_pure_only=in_pure_only,
                    tx_ok_cell=tx_ok_cell,
                    allow_db_result=False,
                )
                if bty != T_UNIT and bty.name != "Never":
                    raise Diagnostic("TYPE_MISMATCH", f"do for body must have type 'unit', got '{bty}'", stmt.token, language=LANGUAGE_V3)
        return self._check_expr(
            block.tail,
            local,
            expected=expected,
            owner=owner,
            is_handler=is_handler,
            tx_ctx=tx_ctx,
            tx_owner=tx_owner,
            ret_type=ret_type,
            in_pure_only=in_pure_only,
            tx_ok_cell=tx_ok_cell,
            allow_db_result=allow_db_result,
        )

    def _require_cap(
        self,
        owner: str,
        needed: CapSet,
        site: Token,
        *,
        is_handler: bool,
        in_pure_only: bool,
        record_direct_use: bool = True,
    ) -> None:
        if not is_handler or in_pure_only:
            raise Diagnostic(
                "PROFILE_VIOLATION",
                "Effectful operation is forbidden in pure function or try_overflow block",
                site,
                language=LANGUAGE_V3,
            )
        declared = self.handler_caps[owner]
        if not declared.is_superset_of(needed):
            raise Diagnostic(
                "CAP_MISSING",
                f"Handler '{owner}' lacks required capability {needed.to_list()} (declared: {declared.to_list()})",
                site,
                language=LANGUAGE_V3,
            )
        if record_direct_use:
            self.handler_used_caps[owner] = self.handler_used_caps[owner].union(needed)

    def _check_expr(
        self,
        expr: Expr,
        env: dict[str, TypeRef],
        *,
        expected: TypeRef | None,
        owner: str,
        is_handler: bool,
        tx_ctx: str | None,
        tx_owner: bool,
        ret_type: TypeRef,
        in_pure_only: bool = False,
        tx_ok_cell: list[TypeRef | None] | None = None,
        allow_db_result: bool = False,
    ) -> TypeRef:
        ty = self._check_expr_inner(
            expr,
            env,
            expected=expected,
            owner=owner,
            is_handler=is_handler,
            tx_ctx=tx_ctx,
            tx_owner=tx_owner,
            ret_type=ret_type,
            in_pure_only=in_pure_only,
            tx_ok_cell=tx_ok_cell,
            allow_db_result=allow_db_result,
        )
        # Profile core guard on inferred expression types (prevents unannotated Option/Result/List/Map in core)
        if self.profile == "core" and ty.name != "Never":
            self._validate_type(ty)
        # Strict static TX_ERROR_SWALLOWED rule: inside ANY transaction context, a Result<_, DbError>
        # MUST be immediately consumed by `?` or returned directly from the transaction / tx-helper tail!
        if (
            tx_ctx is not None
            and not allow_db_result
            and ty.name == "Result"
            and len(ty.args) == 2
            and ty.args[1] == T_DB_ERR
        ):
            raise Diagnostic(
                "TX_ERROR_SWALLOWED",
                "Inside a transaction, Result<_, DbError> must be immediately propagated with '?' or returned directly from the transaction",
                expr.token,
                language=LANGUAGE_V3,
            )
        self.expr_types[id(expr)] = ty
        return ty

    def _check_expr_inner(
        self,
        expr: Expr,
        env: dict[str, TypeRef],
        *,
        expected: TypeRef | None,
        owner: str,
        is_handler: bool,
        tx_ctx: str | None,
        tx_owner: bool,
        ret_type: TypeRef,
        in_pure_only: bool,
        tx_ok_cell: list[TypeRef | None] | None,
        allow_db_result: bool,
    ) -> TypeRef:
        k = expr.kind
        if k == "int":
            assert isinstance(expr.value, int)
            if expr.value > MAX_I64:
                raise Diagnostic("INT_OVERFLOW", "Integer literal exceeds i64 range", expr.token, language=LANGUAGE_V3)
            return T_I64
        if k == "dec":
            decimal_parts(expr.token)
            return T_DEC96
        if k == "str":
            if self.profile == "core":
                raise Diagnostic("PROFILE_VIOLATION", "Strings are not allowed in profile core", expr.token, language=LANGUAGE_V3)
            return T_STRING
        if k == "bool":
            return T_BOOL
        if k == "unit":
            if self.profile == "core":
                raise Diagnostic("PROFILE_VIOLATION", "unit is not allowed in profile core", expr.token, language=LANGUAGE_V3)
            return T_UNIT
        if k == "var":
            name = expr.names[0].text
            if name not in env:
                raise Diagnostic("UNKNOWN_VAR", f"Undefined identifier '{name}'", expr.token, language=LANGUAGE_V3)
            return env[name]
        if k == "list":
            if self.profile == "core":
                raise Diagnostic("PROFILE_VIOLATION", "List literals are not allowed in profile core", expr.token, language=LANGUAGE_V3)
            if not expr.args:
                if expected is not None and expected.name == "List":
                    return expected
                raise Diagnostic(
                    "TYPE_ANNOTATION_REQUIRED",
                    "Empty list literal '[]' requires a type annotation",
                    expr.token,
                    language=LANGUAGE_V3,
                )
            elem_exp = expected.args[0] if (expected is not None and expected.name == "List") else None
            first_ty = self._check_expr(expr.args[0], env, expected=elem_exp, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
            for item in expr.args[1:]:
                ity = self._check_expr(item, env, expected=first_ty, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
                if ity != first_ty:
                    raise Diagnostic("TYPE_MISMATCH", f"List element type mismatch: expected '{first_ty}', got '{ity}'", item.token, language=LANGUAGE_V3)
            return t_list(first_ty)
        if k == "unary":
            # Support exact MIN_I64 literal (-9223372036854775808) without false positive INT_OVERFLOW
            if expr.op == "-" and expr.args[0].kind == "int":
                assert isinstance(expr.args[0].value, int)
                neg_val = -expr.args[0].value
                if neg_val < MIN_I64:
                    raise Diagnostic("INT_OVERFLOW", "Negative integer literal exceeds i64 range", expr.token, language=LANGUAGE_V3)
                self.expr_types[id(expr.args[0])] = T_I64
                return T_I64
            sub_ty = self._check_expr(expr.args[0], env, expected=expected, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
            if expr.op == "!":
                if sub_ty != T_BOOL:
                    raise Diagnostic("TYPE_MISMATCH", f"Operator '!' requires bool, got '{sub_ty}'", expr.token, language=LANGUAGE_V3)
                return T_BOOL
            if sub_ty not in (T_I64, T_DEC96):
                raise Diagnostic("TYPE_MISMATCH", f"Unary '-' requires i64 or decimal96, got '{sub_ty}'", expr.token, language=LANGUAGE_V3)
            return sub_ty
        if k == "binop":
            op = expr.op
            lt = self._check_expr(expr.args[0], env, expected=None, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
            rt = self._check_expr(expr.args[1], env, expected=lt, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
            if op in ("&&", "||"):
                if lt != T_BOOL or rt != T_BOOL:
                    raise Diagnostic("TYPE_MISMATCH", f"Operator '{op}' requires bool operands", expr.token, language=LANGUAGE_V3)
                return T_BOOL
            if lt != rt:
                raise Diagnostic("TYPE_MISMATCH", f"Operator '{op}' operand type mismatch: '{lt}' vs '{rt}'", expr.token, language=LANGUAGE_V3)
            if op in ("==", "!="):
                base = lt.args[0] if lt.name == "Option" else lt
                if base.name not in ("i64", "bool", "decimal96", "string", "Uuid", "Date", "Instant") and base.name not in self.enums:
                    raise Diagnostic("TYPE_MISMATCH", f"Equality not supported on type '{lt}'", expr.token, language=LANGUAGE_V3)
                return T_BOOL
            if op in ("<", "<=", ">", ">="):
                if lt not in (T_I64, T_DEC96, T_INSTANT, T_DATE, T_STRING):
                    raise Diagnostic("TYPE_MISMATCH", f"Ordering operator '{op}' not supported on '{lt}'", expr.token, language=LANGUAGE_V3)
                return T_BOOL
            if op in ("+", "-", "*", "/", "%"):
                if op == "%" and lt == T_DEC96:
                    raise Diagnostic("TYPE_MISMATCH", "Remainder '%' is not supported on decimal96", expr.token, language=LANGUAGE_V3)
                if lt not in (T_I64, T_DEC96):
                    raise Diagnostic("TYPE_MISMATCH", f"Arithmetic operator '{op}' requires i64 or decimal96, got '{lt}'", expr.token, language=LANGUAGE_V3)
                return lt
        if k == "field":
            base_ty = self._check_expr(expr.args[0], env, expected=None, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
            fname = expr.names[0].text
            bfields = _builtin_struct_fields(base_ty.name, self.profile)
            if bfields is not None:
                if fname not in bfields:
                    raise Diagnostic("UNKNOWN_FIELD", f"Struct '{base_ty.name}' has no field '{fname}'", expr.names[0], language=LANGUAGE_V3)
                return bfields[fname]
            fields = self._struct_fields(base_ty.name)
            if fields is None:
                raise Diagnostic("TYPE_MISMATCH", f"Cannot access field '{fname}' on non-struct type '{base_ty}'", expr.names[0], language=LANGUAGE_V3)
            if fname in fields:
                return fields[fname]
            raise Diagnostic("UNKNOWN_FIELD", f"Struct '{base_ty.name}' has no field '{fname}'", expr.names[0], language=LANGUAGE_V3)
        if k == "try_op":
            inner_ty = self._check_expr(
                expr.args[0],
                env,
                expected=None,
                owner=owner,
                is_handler=is_handler,
                tx_ctx=tx_ctx,
                tx_owner=tx_owner,
                ret_type=ret_type,
                in_pure_only=in_pure_only,
                tx_ok_cell=tx_ok_cell,
                allow_db_result=True,
            )
            if inner_ty.name != "Result":
                raise Diagnostic("TYPE_MISMATCH", f"Operator '?' requires Result<T, E>, got '{inner_ty}'", expr.token, language=LANGUAGE_V3)
            if ret_type.name != "Result" or ret_type.args[1] != inner_ty.args[1]:
                raise Diagnostic(
                    "TYPE_MISMATCH",
                    f"Cannot propagate error type '{inner_ty.args[1]}' with '?' inside function/block returning '{ret_type}'",
                    expr.token,
                    language=LANGUAGE_V3,
                )
            return inner_ty.args[0]
        if k == "struct_lit":
            sname = expr.names[0].text
            bfields = _builtin_struct_fields(sname, self.profile)
            if bfields is not None:
                expected_fields = bfields
            elif (fields := self._struct_fields(sname)) is not None:
                expected_fields = fields
                self.type_uses[owner].add(sname)
            else:
                raise Diagnostic("UNKNOWN_TYPE", f"Unknown struct '{sname}'", expr.token, language=LANGUAGE_V3)
            provided: dict[str, TypeRef] = {}
            for fn_tok, fval in expr.fields:
                if fn_tok.text in provided:
                    raise Diagnostic("DUPLICATE", f"Duplicate field '{fn_tok.text}' in '{sname}' literal", fn_tok, language=LANGUAGE_V3)
                if fn_tok.text not in expected_fields:
                    raise Diagnostic("UNKNOWN_FIELD", f"Struct '{sname}' has no field '{fn_tok.text}'", fn_tok, language=LANGUAGE_V3)
                fty = self._check_expr(fval, env, expected=expected_fields[fn_tok.text], owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
                if fty != expected_fields[fn_tok.text]:
                    raise Diagnostic(
                        "TYPE_MISMATCH",
                        f"Field '{sname}.{fn_tok.text}' expects '{expected_fields[fn_tok.text]}', got '{fty}'",
                        fn_tok,
                        language=LANGUAGE_V3,
                    )
                provided[fn_tok.text] = fty
            missing = set(expected_fields) - set(provided)
            if missing:
                raise Diagnostic("MISSING_FIELDS", f"Missing fields in '{sname}' literal: {sorted(missing)}", expr.token, language=LANGUAGE_V3)
            return TypeRef(sname, ())
        if k == "variant":
            return self._check_variant_ctor(expr, env, expected=expected, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
        if k == "mod_call":
            return self._check_mod_call(expr, env, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
        if k == "call":
            return self._check_call(expr, env, expected=expected, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
        if k == "if":
            cty = self._check_expr(expr.args[0], env, expected=T_BOOL, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
            if cty != T_BOOL:
                raise Diagnostic("TYPE_MISMATCH", f"if condition must be bool, got '{cty}'", expr.token, language=LANGUAGE_V3)
            t1 = self._check_block(expr.blocks[0], env, expected=expected, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell, allow_db_result=allow_db_result)
            exp2 = expected if expected is not None else (t1 if t1.name != "Never" else None)
            t2 = self._check_block(expr.blocks[1], env, expected=exp2, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell, allow_db_result=allow_db_result)
            if t1 != t2:
                if t1.name == "Never":
                    return t2
                if t2.name == "Never":
                    return t1
                raise Diagnostic("TYPE_MISMATCH", f"if branches have incompatible types '{t1}' vs '{t2}'", expr.token, language=LANGUAGE_V3)
            return t1
        if k == "match":
            return self._check_match(expr, env, expected=expected, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell, allow_db_result=allow_db_result)
        if k == "for":
            return self._check_for(expr, env, expected=expected, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
        if k == "transaction":
            return self._check_transaction(expr, env, expected=expected, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, in_pure_only=in_pure_only)
        if k == "rollback":
            if not tx_owner or tx_ctx is None:
                raise Diagnostic(
                    "TX_ROLLBACK_OUTSIDE",
                    "rollback(...) is only allowed lexically inside an owning transaction(...) block",
                    expr.token,
                    language=LANGUAGE_V3,
                )
            cur_ok = tx_ok_cell[0] if tx_ok_cell is not None else None
            vty = self._check_expr(expr.args[0], env, expected=cur_ok, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
            if tx_ok_cell is not None:
                if tx_ok_cell[0] is None:
                    tx_ok_cell[0] = vty
                elif vty != tx_ok_cell[0]:
                    raise Diagnostic("TYPE_MISMATCH", f"rollback(...) expects '{tx_ok_cell[0]}', got '{vty}'", expr.token, language=LANGUAGE_V3)
            return TypeRef("Never", ())
        if k == "try_overflow":
            t1 = self._check_block(expr.blocks[0], env, expected=expected, owner=owner, is_handler=is_handler, tx_ctx=None, tx_owner=False, ret_type=ret_type, in_pure_only=True, tx_ok_cell=None)
            t2 = self._check_block(expr.blocks[1], env, expected=expected or t1, owner=owner, is_handler=is_handler, tx_ctx=None, tx_owner=False, ret_type=ret_type, in_pure_only=True, tx_ok_cell=None)
            if t1 != t2:
                raise Diagnostic("TYPE_MISMATCH", f"try_overflow branches mismatch: '{t1}' vs '{t2}'", expr.token, language=LANGUAGE_V3)
            return t1
        raise AssertionError(f"Unhandled expr kind {k}")

    def _check_variant_ctor(
        self, expr: Expr, env: dict[str, TypeRef], *, expected: TypeRef | None, owner: str, is_handler: bool, tx_ctx: str | None, tx_owner: bool, ret_type: TypeRef, in_pure_only: bool, tx_ok_cell: list[TypeRef | None] | None
    ) -> TypeRef:
        if self.profile == "core":
            raise Diagnostic("PROFILE_VIOLATION", "Enum/ADT constructors are not allowed in profile core", expr.token, language=LANGUAGE_V3)
        tname = expr.names[0].text
        vname = expr.names[1].text
        if tname == "Option":
            if vname == "None":
                if expr.args:
                    raise Diagnostic("ARITY", "Option::None takes 0 arguments", expr.token, language=LANGUAGE_V3)
                if expected is not None and expected.name == "Option":
                    return expected
                raise Diagnostic("TYPE_ANNOTATION_REQUIRED", "Option::None requires an expected Option<T> type", expr.token, language=LANGUAGE_V3)
            if vname == "Some":
                if len(expr.args) != 1:
                    raise Diagnostic("ARITY", "Option::Some takes 1 argument", expr.token, language=LANGUAGE_V3)
                inner_exp = expected.args[0] if (expected is not None and expected.name == "Option") else None
                ity = self._check_expr(expr.args[0], env, expected=inner_exp, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
                return t_option(ity)
            raise Diagnostic("UNKNOWN_VARIANT", f"Unknown variant Option::{vname}", expr.token, language=LANGUAGE_V3)

        if tname == "Result":
            if vname == "Ok":
                if len(expr.args) != 1:
                    raise Diagnostic("ARITY", "Result::Ok takes 1 argument", expr.token, language=LANGUAGE_V3)
                ok_exp = expected.args[0] if (expected is not None and expected.name == "Result" and expected.args[0].name != "?") else None
                if ok_exp is None and tx_ok_cell is not None and tx_ok_cell[0] is not None and expected is not None and expected.name == "Result" and expected.args[1] == T_DB_ERR:
                    ok_exp = tx_ok_cell[0]
                ok_ty = self._check_expr(expr.args[0], env, expected=ok_exp, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
                if expected is not None and expected.name == "Result":
                    if expected.args[0].name == "?":
                        if tx_ok_cell is not None and expected.args[1] == T_DB_ERR:
                            if tx_ok_cell[0] is None:
                                tx_ok_cell[0] = ok_ty
                            elif ok_ty != tx_ok_cell[0]:
                                raise Diagnostic("TYPE_MISMATCH", f"Result::Ok expects '{tx_ok_cell[0]}', got '{ok_ty}'", expr.token, language=LANGUAGE_V3)
                        return t_result(ok_ty, expected.args[1])
                    if ok_ty != expected.args[0]:
                        raise Diagnostic("TYPE_MISMATCH", f"Result::Ok expects '{expected.args[0]}', got '{ok_ty}'", expr.token, language=LANGUAGE_V3)
                    return expected
                raise Diagnostic("TYPE_ANNOTATION_REQUIRED", "Result::Ok requires an expected Result<T, E> error type", expr.token, language=LANGUAGE_V3)
            if vname == "Err":
                if len(expr.args) != 1:
                    raise Diagnostic("ARITY", "Result::Err takes 1 argument", expr.token, language=LANGUAGE_V3)
                err_exp = expected.args[1] if (expected is not None and expected.name == "Result") else None
                err_ty = self._check_expr(expr.args[0], env, expected=err_exp, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
                if expected is not None and expected.name == "Result":
                    if err_ty != expected.args[1]:
                        raise Diagnostic("TYPE_MISMATCH", f"Result::Err expects '{expected.args[1]}', got '{err_ty}'", expr.token, language=LANGUAGE_V3)
                    if expected.args[0].name != "?":
                        return expected
                    if tx_ok_cell is not None and tx_ok_cell[0] is not None and expected.args[1] == T_DB_ERR:
                        return t_result(tx_ok_cell[0], T_DB_ERR)
                raise Diagnostic("TYPE_ANNOTATION_REQUIRED", "Result::Err requires an expected Result<T, E> ok type", expr.token, language=LANGUAGE_V3)
            raise Diagnostic("UNKNOWN_VARIANT", f"Unknown variant Result::{vname}", expr.token, language=LANGUAGE_V3)

        bvars = _builtin_variants(TypeRef(tname, ()), self.profile)
        if bvars is not None:
            if vname not in bvars:
                raise Diagnostic("UNKNOWN_VARIANT", f"Unknown variant '{tname}::{vname}'", expr.token, language=LANGUAGE_V3)
            ftypes = bvars[vname]
            if len(expr.args) != len(ftypes):
                raise Diagnostic("ARITY", f"'{tname}::{vname}' expects {len(ftypes)} args, got {len(expr.args)}", expr.token, language=LANGUAGE_V3)
            for arg, fty in zip(expr.args, ftypes):
                aty = self._check_expr(arg, env, expected=fty, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
                if aty != fty:
                    raise Diagnostic("TYPE_MISMATCH", f"'{tname}::{vname}' arg expects '{fty}', got '{aty}'", arg.token, language=LANGUAGE_V3)
            return TypeRef(tname, ())

        if tname not in self.enums:
            raise Diagnostic("UNKNOWN_TYPE", f"Unknown enum '{tname}'", expr.names[0], language=LANGUAGE_V3)
        ed = self.enums[tname]
        self.type_uses[owner].add(tname)
        vdecl = next((v for v in ed.variants if v.name.text == vname), None)
        if vdecl is None:
            raise Diagnostic("UNKNOWN_VARIANT", f"Unknown variant '{tname}::{vname}'", expr.token, language=LANGUAGE_V3)
        if len(expr.args) != len(vdecl.fields):
            raise Diagnostic("ARITY", f"'{tname}::{vname}' expects {len(vdecl.fields)} args, got {len(expr.args)}", expr.token, language=LANGUAGE_V3)
        for arg, vf in zip(expr.args, vdecl.fields):
            aty = self._check_expr(arg, env, expected=vf.ty, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
            if aty != vf.ty:
                raise Diagnostic("TYPE_MISMATCH", f"'{tname}::{vname}' field '{vf.name.text}' expects '{vf.ty}', got '{aty}'", arg.token, language=LANGUAGE_V3)
        return TypeRef(tname, ())

    def _check_mod_call(
        self, expr: Expr, env: dict[str, TypeRef], *, owner: str, is_handler: bool, tx_ctx: str | None, tx_owner: bool, ret_type: TypeRef, in_pure_only: bool, tx_ok_cell: list[TypeRef | None] | None
    ) -> TypeRef:
        mname = expr.names[0].text
        fname = expr.names[1].text
        if mname not in self.imports:
            raise Diagnostic("UNKNOWN_MODULE", f"Module '{mname}' is not imported", expr.names[0], language=LANGUAGE_V3)
        mod = self.imports[mname]
        if fname not in mod.exported_fns:
            raise Diagnostic("UNKNOWN_FN", f"Exported function '{mname}.{fname}' not found", expr.names[1], language=LANGUAGE_V3)
        fn = mod.exported_fns[fname]
        if len(expr.args) != len(fn.params):
            raise Diagnostic("ARITY", f"'{mname}.{fname}' expects {len(fn.params)} args, got {len(expr.args)}", expr.token, language=LANGUAGE_V3)
        for arg, (_, pty) in zip(expr.args, fn.params):
            aty = self._check_expr(arg, env, expected=pty, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
            if aty != pty:
                raise Diagnostic("TYPE_MISMATCH", f"'{mname}.{fname}' expects '{pty}', got '{aty}'", arg.token, language=LANGUAGE_V3)
        self.direct_callees[owner].add(f"{mname}.{fname}")
        return fn.ret

    def _check_call(
        self, expr: Expr, env: dict[str, TypeRef], *, expected: TypeRef | None, owner: str, is_handler: bool, tx_ctx: str | None, tx_owner: bool, ret_type: TypeRef, in_pure_only: bool, tx_ok_cell: list[TypeRef | None] | None
    ) -> TypeRef:
        name = expr.names[0].text

        # Explicitly ban unsafe unwrap escape hatches!
        if name in ("option_unwrap_checked", "unwrap", "expect"):
            raise Diagnostic(
                "UNSAFE_UNWRAP_FORBIDDEN",
                f"'{name}' is forbidden in AK0/0.3; use exhaustive 'match' or a validated struct",
                expr.token,
                language=LANGUAGE_V3,
            )

        # 1. User pure functions
        if name in self.functions:
            fn = self.functions[name]
            if len(expr.args) != len(fn.params):
                raise Diagnostic("ARITY", f"Function '{name}' expects {len(fn.params)} args, got {len(expr.args)}", expr.token, language=LANGUAGE_V3)
            for arg, p in zip(expr.args, fn.params):
                aty = self._check_expr(arg, env, expected=p.ty, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
                if aty != p.ty:
                    raise Diagnostic("TYPE_MISMATCH", f"Function '{name}' param '{p.name.text}' expects '{p.ty}', got '{aty}'", arg.token, language=LANGUAGE_V3)
            self.direct_callees[owner].add(name)
            return fn.ret_type

        # 2. Queries
        if name in self.queries:
            q = self.queries[name]
            csql = self.checked_sql[name]
            if q.mode == "write":
                if tx_ctx is None:
                    raise Diagnostic(
                        "TX_REQUIRED",
                        f"Write query '{name}' must execute inside transaction(write) or an 'in transaction(write)' handler",
                        expr.token,
                        language=LANGUAGE_V3,
                    )
                if tx_ctx != "write":
                    raise Diagnostic(
                        "TX_WRONG_MODE",
                        f"Write query '{name}' cannot execute inside transaction(read)",
                        expr.token,
                        language=LANGUAGE_V3,
                    )
            if q.scope == "session":
                raise Diagnostic("IDENTITY_SCOPE_INVALID", "Session reader is private to the host", expr.token, language=LANGUAGE_V3)
            needed = CapSet.for_query(q, csql)
            self._require_cap(owner, needed, expr.token, is_handler=is_handler, in_pure_only=in_pure_only, record_direct_use=True)
            if len(expr.args) != len(q.params):
                raise Diagnostic("ARITY", f"Query '{name}' expects {len(q.params)} args, got {len(expr.args)}", expr.token, language=LANGUAGE_V3)
            for arg, p in zip(expr.args, q.params):
                aty = self._check_expr(arg, env, expected=p.ty, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
                if aty != p.ty:
                    raise Diagnostic("TYPE_MISMATCH", f"Query '{name}' param '{p.name.text}' expects '{p.ty}', got '{aty}'", arg.token, language=LANGUAGE_V3)
            self.direct_callees[owner].add(name)
            return q.ret.expr_type()

        # 3. Handlers (and tx-helpers)
        if name in self.handlers:
            callee = self.handlers[name]
            callee_caps = self.handler_caps[name]
            if callee.in_tx is None:
                if tx_ctx is not None:
                    raise Diagnostic(
                        "TX_NESTED",
                        f"Non-tx handler '{name}' cannot be called inside an active transaction({tx_ctx})",
                        expr.token,
                        language=LANGUAGE_V3,
                    )
            else:
                if tx_ctx is None:
                    raise Diagnostic(
                        "TX_REQUIRED",
                        f"Handler '{name}' requires 'in transaction({callee.in_tx})' context",
                        expr.token,
                        language=LANGUAGE_V3,
                    )
                if callee.in_tx == "write" and tx_ctx != "write":
                    raise Diagnostic(
                        "TX_WRONG_MODE",
                        f"Handler '{name}' requires transaction(write), but caller is in transaction(read)",
                        expr.token,
                        language=LANGUAGE_V3,
                    )
            if tx_ctx is not None and callee_caps.http_client:
                raise Diagnostic(
                    "TX_FORBIDDEN_EFFECT",
                    f"Cannot call handler '{name}' with http.client capability inside transaction({tx_ctx})",
                    expr.token,
                    language=LANGUAGE_V3,
                )
            # Check caller's declared caps >= callee's declared caps, WITHOUT inflating caller's direct_used_caps!
            self._require_cap(owner, callee_caps, expr.token, is_handler=is_handler, in_pure_only=in_pure_only, record_direct_use=False)
            if len(expr.args) != len(callee.params):
                raise Diagnostic("ARITY", f"Handler '{name}' expects {len(callee.params)} args, got {len(expr.args)}", expr.token, language=LANGUAGE_V3)
            for arg, p in zip(expr.args, callee.params):
                aty = self._check_expr(arg, env, expected=p.ty, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
                if aty != p.ty:
                    raise Diagnostic("TYPE_MISMATCH", f"Handler '{name}' param '{p.name.text}' expects '{p.ty}', got '{aty}'", arg.token, language=LANGUAGE_V3)
            self.direct_callees[owner].add(name)
            return callee.ret_type

        # 4. Built-in functions
        return self._check_builtin_call(name, expr, env, expected=expected, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)

    def _check_builtin_call(
        self, name: str, expr: Expr, env: dict[str, TypeRef], *, expected: TypeRef | None, owner: str, is_handler: bool, tx_ctx: str | None, tx_owner: bool, ret_type: TypeRef, in_pure_only: bool, tx_ok_cell: list[TypeRef | None] | None
    ) -> TypeRef:
        def chk(i: int, exp: TypeRef | None = None) -> TypeRef:
            return self._check_expr(expr.args[i], env, expected=exp, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)

        def arity(n: int) -> None:
            if len(expr.args) != n:
                raise Diagnostic("ARITY", f"Builtin '{name}' expects {n} args, got {len(expr.args)}", expr.token, language=LANGUAGE_V3)

        # Core builtins
        if name == "decimal_from_i64":
            arity(1)
            if chk(0, T_I64) != T_I64:
                raise Diagnostic("TYPE_MISMATCH", "decimal_from_i64 expects i64", expr.token, language=LANGUAGE_V3)
            return T_DEC96
        if name == "has_max_decimals":
            arity(2)
            if chk(0, T_DEC96) != T_DEC96 or chk(1, T_I64) != T_I64:
                raise Diagnostic("TYPE_MISMATCH", "has_max_decimals expects (decimal96, i64)", expr.token, language=LANGUAGE_V3)
            return T_BOOL
        if name == "round":
            arity(3)
            if chk(0, T_DEC96) != T_DEC96 or chk(1, T_I64) != T_I64:
                raise Diagnostic("TYPE_MISMATCH", "round expects (decimal96, i64, mode)", expr.token, language=LANGUAGE_V3)
            if expr.args[2].kind != "var" or expr.args[2].names[0].text not in ("to_even", "away_from_zero"):
                raise Diagnostic("TYPE_MISMATCH", "round mode must be 'to_even' or 'away_from_zero'", expr.args[2].token, language=LANGUAGE_V3)
            return T_DEC96

        # Effectful service builtins
        effects = {
            "auth_current_user": ("auth.optional", (), t_option(T_UUID)),
            "caller_is_admin": ("auth.admin", (), T_BOOL),
            "config_flag": ("config.read", (T_STRING, T_BOOL), T_BOOL),
            "config_string": ("config.read", (T_STRING, T_STRING), T_STRING),
            "config_int": ("config.read", (T_STRING, T_I64), T_I64),
            "upstream_enabled": ("config.read", (T_STRING,), T_BOOL),
            "bearer_enabled": ("config.read", (), T_BOOL),
            "clock_local_today": ("clock.local", (), T_DATE),
            "request_header": ("http.request", (T_STRING,), t_option(T_STRING)),
            "request_accepts": ("http.request", (T_STRING,), T_BOOL),
            "request_body": ("http.request", (), t_result(T_BYTES, T_STRING)),
            "multipart_file": ("http.request", (T_STRING, T_I64), t_result(TypeRef("Upload"), T_STRING)),
            "credential_active": ("db.probe", (), T_BOOL),
            "config_api_version": ("config.read", (T_I64,), T_I64),
            "database_available": ("db.probe", (), T_BOOL),
            "client_ip": ("http.request", (), T_STRING),
            "password_hash_pbkdf2": ("crypto.password", (T_STRING,), T_STRING),
            "password_verify_pbkdf2": ("crypto.password", (T_STRING, T_STRING), TypeRef("PasswordVerify")),
            "session_issue_cookie": ("auth.session", (T_HTTP_RESP, T_UUID, T_STRING), T_HTTP_RESP),
            "session_clear_cookie": ("auth.session", (T_HTTP_RESP,), T_HTTP_RESP),
            "rate_limit_check": ("rate.limit", (T_STRING, T_STRING), T_BOOL),
            "rate_limit_record_failure": ("rate.limit", (), T_UNIT),
            "rate_limit_reset": ("rate.limit", (), T_UNIT),
        }
        if name in effects:
            cap, params, result = effects[name]
            arity(len(params))
            self._require_cap(owner, CapSet(effects=frozenset([cap])), expr.token,
                              is_handler=is_handler, in_pure_only=in_pure_only)
            if tx_ctx and cap in REQUEST_CAPS | {"crypto.password", "db.probe"}:
                raise Diagnostic("TX_FORBIDDEN_EFFECT", f"{name} forbidden inside transaction", expr.token, language=LANGUAGE_V3)
            for i, ty in enumerate(params):
                if chk(i, ty) != ty:
                    raise Diagnostic("TYPE_MISMATCH", f"{name} argument {i+1} expects {ty}", expr.token, language=LANGUAGE_V3)
            return result
        if name == "http_header" and self.profile == "service":
            arity(3)
            if (chk(0, T_HTTP_RESP), chk(1, T_STRING), chk(2, T_STRING)) != (T_HTTP_RESP, T_STRING, T_STRING):
                raise Diagnostic("TYPE_MISMATCH", "http_header expects response, name, value", expr.token, language=LANGUAGE_V3)
            return T_HTTP_RESP
        if name == "uuid_new_v4":
            if self.profile != "service":
                raise Diagnostic("PROFILE_VIOLATION", "uuid_new_v4() requires profile service", expr.token, language=LANGUAGE_V3)
            arity(0)
            self._require_cap(owner, CapSet(rand_uuid=True), expr.token, is_handler=is_handler, in_pure_only=in_pure_only, record_direct_use=True)
            return T_UUID
        if name == "clock_utc_now":
            if self.profile != "service":
                raise Diagnostic("PROFILE_VIOLATION", "clock_utc_now() is only available in profile service", expr.token, language=LANGUAGE_V3)
            arity(0)
            self._require_cap(owner, CapSet(clock_utc=True), expr.token, is_handler=is_handler, in_pure_only=in_pure_only, record_direct_use=True)
            return T_INSTANT

        if name in ("http_request", "http_probe"):
            params = ((T_STRING, T_STRING, T_STRING, t_map(T_STRING, T_STRING), T_STRING, T_I64)
                      if name == "http_request" else (T_STRING, T_STRING, T_I64))
            arity(len(params))
            endpoint = expr.args[0]
            if endpoint.kind != "str" or not isinstance(endpoint.value, str):
                raise Diagnostic("TYPE_MISMATCH", "Expected a literal upstream name", endpoint.token, language=LANGUAGE_V3)
            if tx_ctx is not None:
                raise Diagnostic("TX_FORBIDDEN_EFFECT", "Outbound HTTP forbidden in transaction", expr.token, language=LANGUAGE_V3)
            self._require_cap(owner, CapSet(http_client=frozenset({endpoint.value})), expr.token,
                              is_handler=is_handler, in_pure_only=in_pure_only)
            for i, ty in enumerate(params):
                if chk(i, ty) != ty:
                    raise Diagnostic("TYPE_MISMATCH", f"{name} argument {i+1} expects {ty}", expr.token, language=LANGUAGE_V3)
            return t_result(TypeRef("HttpReply"), T_STRING)
        if name == "http_call":
            if self.profile != "service":
                raise Diagnostic("PROFILE_VIOLATION", "http_call is only available in profile service", expr.token, language=LANGUAGE_V3)
            if tx_ctx is not None:
                raise Diagnostic(
                    "TX_FORBIDDEN_EFFECT",
                    f"Outbound HTTP call is forbidden inside transaction({tx_ctx})",
                    expr.token,
                    language=LANGUAGE_V3,
                )
            arity(2)
            if expr.args[0].kind != "str" or not isinstance(expr.args[0].value, str):
                raise Diagnostic("TYPE_MISMATCH", "http_call first arg must be endpoint string literal", expr.token, language=LANGUAGE_V3)
            body_ty = chk(1, T_STRING)
            if body_ty != T_STRING:
                raise Diagnostic("TYPE_MISMATCH", f"http_call second arg expects 'string', got '{body_ty}'", expr.args[1].token, language=LANGUAGE_V3)
            self._require_cap(owner, CapSet(http_client=frozenset({expr.args[0].value})), expr.token, is_handler=is_handler, in_pure_only=in_pure_only, record_direct_use=True)
            raise Diagnostic("HTTP_CLIENT_UNSUPPORTED_STAGE1", "http_call is not supported in Stage 1", expr.token, language=LANGUAGE_V3)

        if self.profile == "core":
            raise Diagnostic("UNKNOWN_FN", f"Unknown function '{name}' in profile core", expr.token, language=LANGUAGE_V3)

        # Fixed-signature data builtins
        fixed: dict[str, tuple[tuple[TypeRef, ...], TypeRef]] = {
            "base64_encode": ((T_BYTES,), T_STRING),
            "bytes_utf8": ((T_BYTES,), t_option(T_STRING)),
            "bytes_match_hex": ((T_BYTES, T_I64, T_STRING), T_BOOL),
            "str_take_utf16": ((T_STRING, T_I64), T_STRING),
            "str_len": ((T_STRING,), T_I64),
            "decimal_parse": ((T_STRING,), t_option(T_DEC96)),
            "date_shift": ((T_DATE, T_I64), T_DATE),
            "instant_to_string": ((T_INSTANT,), T_STRING),
            "json_field": ((T_JSON, T_STRING), T_JSON),
            "json_unique_keys": ((T_JSON,), T_BOOL),
            "json_is_number": ((T_JSON,), T_BOOL),
            "json_is_null": ((T_JSON,), T_BOOL),
            "json_null": ((), T_JSON),
            "str_index_of_ci": ((T_STRING, T_STRING), t_option(T_I64)),
            "str_starts_with": ((T_STRING, T_STRING), T_BOOL),
            "str_ends_with": ((T_STRING, T_STRING), T_BOOL),
            "str_contains": ((T_STRING, T_STRING), T_BOOL),
            "str_slice_from": ((T_STRING, T_I64), T_STRING),
            "str_slice": ((T_STRING, T_I64, T_I64), T_STRING),
            "str_ascii_digits": ((T_STRING,), t_option(t_list(T_I64))),
            "int32_parse": ((T_STRING,), t_option(T_I64)),
            "int64_parse": ((T_STRING,), t_option(T_I64)),
            "list_sort_i64": ((t_list(T_I64),), t_list(T_I64)),
            "uuid_to_string": ((T_UUID,), T_STRING),
            "decimal_to_string": ((T_DEC96,), T_STRING),
            "str_concat": ((T_STRING, T_STRING), T_STRING),
            "str_trim": ((T_STRING,), T_STRING),
            "str_collapse_whitespace": ((T_STRING,), T_STRING),
            "str_to_lower": ((T_STRING,), T_STRING),
            "str_to_upper": ((T_STRING,), T_STRING),
            "str_has_control": ((T_STRING,), T_BOOL),
            "str_replace": ((T_STRING, T_STRING, T_STRING), T_STRING),
            "str_utf16_len": ((T_STRING,), T_I64),
            "date_parse_iso": ((T_STRING,), t_result(T_DATE, T_TIME_ERR)),
            "date_to_iso": ((T_DATE,), T_STRING),
            "date_day_number": ((T_DATE,), T_I64),
            "i64_to_string": ((T_I64,), T_STRING),
            "uuid_parse_d": ((T_STRING,), t_option(T_UUID)),
            "uuid_is_empty": ((T_UUID,), T_BOOL),
            "instant_to_ticks": ((T_INSTANT,), T_I64),
            "instant_from_ticks": ((T_I64,), t_result(T_INSTANT, T_TIME_ERR)),
            "json_is_object": ((T_JSON,), T_BOOL),
            "json_get_ci_first": ((T_JSON, T_STRING), t_option(T_JSON)),
            "json_as_string": ((T_JSON,), t_option(T_STRING)),
            "map_append_list": ((t_map(T_STRING, t_list(T_STRING)), T_STRING, T_STRING), t_map(T_STRING, t_list(T_STRING))),
        }
        if name in fixed:
            ptypes, rty = fixed[name]
            arity(len(ptypes))
            for i, pty in enumerate(ptypes):
                aty = chk(i, pty)
                if aty != pty:
                    raise Diagnostic("TYPE_MISMATCH", f"Builtin '{name}' arg {i + 1} expects '{pty}', got '{aty}'", expr.args[i].token, language=LANGUAGE_V3)
            return rty

        # Polymorphic data builtins (bidirectional checking)
        if name in ("option_is_some", "option_or"):
            arity(1 if name == "option_is_some" else 2)
            opt = chk(0)
            if opt.name != "Option":
                raise Diagnostic("TYPE_MISMATCH", f"{name} expects Option<T>", expr.token, language=LANGUAGE_V3)
            if name == "option_is_some":
                return T_BOOL
            if chk(1, opt.args[0]) != opt.args[0]:
                raise Diagnostic("TYPE_MISMATCH", f"Expected fallback of type '{opt.args[0]}'", expr.token, language=LANGUAGE_V3)
            return opt.args[0]
        if name in ("list_len", "list_indices", "list_get"):
            arity(2 if name == "list_get" else 1)
            lty = chk(0)
            if lty.name != "List":
                raise Diagnostic("TYPE_MISMATCH", f"{name} expects List<T>, got '{lty}'", expr.token, language=LANGUAGE_V3)
            if name == "list_get":
                if chk(1, T_I64) != T_I64:
                    raise Diagnostic("TYPE_MISMATCH", "list_get expects an i64 index", expr.args[1].token, language=LANGUAGE_V3)
                return t_option(lty.args[0])
            return T_I64 if name == "list_len" else t_list(T_I64)
        if name in ("list_push", "list_concat"):
            arity(2)
            lty = chk(0, expected if (expected and expected.name == "List") else None)
            if lty.name != "List":
                raise Diagnostic("TYPE_MISMATCH", f"{name} expects List<T>, got '{lty}'", expr.token, language=LANGUAGE_V3)
            value = lty if name == "list_concat" else lty.args[0]
            vty = chk(1, value)
            if vty != value:
                raise Diagnostic("TYPE_MISMATCH", f"{name} expects '{value}', got '{vty}'", expr.args[1].token, language=LANGUAGE_V3)
            return lty
        if name == "map_empty":
            arity(0)
            if expected is not None and expected.name == "Map":
                return expected
            raise Diagnostic("TYPE_ANNOTATION_REQUIRED", "map_empty() requires a Map<K, V> type annotation", expr.token, language=LANGUAGE_V3)
        if name in ("map_is_empty", "map_values"):
            arity(1)
            mty = chk(0)
            if mty.name != "Map":
                raise Diagnostic("TYPE_MISMATCH", f"{name} expects Map<K, V>, got '{mty}'", expr.token, language=LANGUAGE_V3)
            return T_BOOL if name == "map_is_empty" else t_list(mty.args[1])
        if name == "map_contains":
            arity(2)
            mty = chk(0)
            if mty.name != "Map":
                raise Diagnostic("TYPE_MISMATCH", f"map_contains expects Map<K, V>, got '{mty}'", expr.token, language=LANGUAGE_V3)
            kty = chk(1, mty.args[0])
            if kty != mty.args[0]:
                raise Diagnostic("TYPE_MISMATCH", f"map_contains key expects '{mty.args[0]}', got '{kty}'", expr.args[1].token, language=LANGUAGE_V3)
            return T_BOOL
        if name == "map_get":
            arity(2)
            mty = chk(0)
            if mty.name != "Map":
                raise Diagnostic("TYPE_MISMATCH", f"map_get expects Map<K, V>, got '{mty}'", expr.token, language=LANGUAGE_V3)
            kty = chk(1, mty.args[0])
            if kty != mty.args[0]:
                raise Diagnostic("TYPE_MISMATCH", f"map_get key expects '{mty.args[0]}', got '{kty}'", expr.args[1].token, language=LANGUAGE_V3)
            return t_option(mty.args[1])
        if name == "map_set":
            arity(3)
            mty = chk(0, expected if (expected and expected.name == "Map") else None)
            if mty.name != "Map":
                raise Diagnostic("TYPE_MISMATCH", f"map_set expects Map<K, V>, got '{mty}'", expr.token, language=LANGUAGE_V3)
            kty = chk(1, mty.args[0])
            vty = chk(2, mty.args[1])
            if kty != mty.args[0] or vty != mty.args[1]:
                raise Diagnostic("TYPE_MISMATCH", f"map_set expects ({mty.args[0]}, {mty.args[1]}), got ({kty}, {vty})", expr.token, language=LANGUAGE_V3)
            return mty
        if name == "json_encode":
            arity(1)
            val_ty = chk(0)
            self._check_json_codable(val_ty, expr.token)
            return T_STRING
        if name == "json_decode":
            arity(1)
            if chk(0, T_JSON) != T_JSON:
                raise Diagnostic("TYPE_MISMATCH", "json_decode expects JsonValue", expr.args[0].token, language=LANGUAGE_V3)
            if expected is None or expected.name != "Result" or expected.args[1] != T_JSON_ERR:
                raise Diagnostic(
                    "TYPE_ANNOTATION_REQUIRED",
                    "json_decode(raw) requires explicit Result<T, JsonError> annotation",
                    expr.token,
                    language=LANGUAGE_V3,
                )
            self._check_json_codable(expected.args[0], expr.token)
            return expected
        if name == "json_parse":
            arity(1)
            if chk(0, T_STRING) != T_STRING:
                raise Diagnostic("TYPE_MISMATCH", "json_parse expects string", expr.args[0].token, language=LANGUAGE_V3)
            if expected is None or expected.name != "Result" or expected.args[1] != T_JSON_ERR:
                raise Diagnostic(
                    "TYPE_ANNOTATION_REQUIRED",
                    "json_parse(text) requires explicit Result<T, JsonError> annotation",
                    expr.token,
                    language=LANGUAGE_V3,
                )
            self._check_json_codable(expected.args[0], expr.token)
            return expected

        raise Diagnostic("UNKNOWN_FN", f"Unknown function '{name}'", expr.token, language=LANGUAGE_V3)

    def _check_json_codable(self, ty: TypeRef, site: Token) -> None:
        if ty.name in ("i64", "decimal96", "bool", "string", "Uuid", "Date", "Instant", "JsonValue"):
            return
        if ty.name in ("Option", "List"):
            self._check_json_codable(ty.args[0], site)
            return
        if ty.name == "Map":
            if ty.args[0] != T_STRING:
                raise Diagnostic("JSON_UNSUPPORTED_TYPE", "Only Map<string, V> supports JSON codecs", site, language=LANGUAGE_V3)
            self._check_json_codable(ty.args[1], site)
            return
        # Resolve the codec in its declaring module, not by the unqualified
        # name in the caller. Recurse through the qualified field types too.
        prefix, _, local = ty.name.rpartition(".")
        structs, enums, imports = self.structs, self.enums, self.imports
        if prefix:
            for segment in prefix.split("."):
                mod = imports.get(segment)
                if mod is None or mod.checked_v3 is None:
                    raise Diagnostic("JSON_UNSUPPORTED_TYPE", f"No JSON codec for '{ty}'", site, language=LANGUAGE_V3)
                structs, enums, imports = mod.structs, mod.enums, mod.checked_v3.imports
        if local in structs:
            st = structs[local]
            if not st.json_attrs:
                raise Diagnostic("JSON_UNSUPPORTED_TYPE", f"Struct '{ty.name}' needs @json(...) for JSON encoding/decoding", site, language=LANGUAGE_V3)
            for f in st.fields:
                self._check_json_codable(_qualified(prefix, f.ty, structs, enums) if prefix else f.ty, site)
            return
        if local in enums:
            ed = enums[local]
            if "string_enum" not in ed.json_attrs:
                raise Diagnostic("JSON_UNSUPPORTED_TYPE", f"Enum '{ty.name}' needs @json(string_enum) for JSON encoding/decoding", site, language=LANGUAGE_V3)
            return
        raise Diagnostic("JSON_UNSUPPORTED_TYPE", f"Type '{ty}' is not JSON-codable in Stage 1", site, language=LANGUAGE_V3)

    def _check_match(
        self,
        expr: Expr,
        env: dict[str, TypeRef],
        *,
        expected: TypeRef | None,
        owner: str,
        is_handler: bool,
        tx_ctx: str | None,
        tx_owner: bool,
        ret_type: TypeRef,
        in_pure_only: bool,
        tx_ok_cell: list[TypeRef | None] | None,
        allow_db_result: bool,
    ) -> TypeRef:
        scrut_ty = self._check_expr(expr.args[0], env, expected=None, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)

        arm_types: list[TypeRef] = []
        patterns: list[Pattern] = []
        for arm in expr.arms:
            bindings: dict[str, TypeRef] = {}
            self._check_pattern(arm.pattern, scrut_ty, bindings)
            patterns.append(arm.pattern)
            arm_env = {**env, **bindings}
            first_concrete = next((t for t in arm_types if t.name != "Never"), None)
            arm_exp = expected or first_concrete
            if isinstance(arm.body, Block):
                aty = self._check_block(arm.body, arm_env, expected=arm_exp, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell, allow_db_result=allow_db_result)
            else:
                aty = self._check_expr(arm.body, arm_env, expected=arm_exp, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell, allow_db_result=allow_db_result)
            arm_types.append(aty)

        self._check_exhaustiveness(scrut_ty, patterns, expr.token)

        concrete = [t for t in arm_types if t.name != "Never"]
        if not concrete:
            return TypeRef("Never", ())
        res_ty = concrete[0]
        for t in concrete[1:]:
            if t != res_ty:
                raise Diagnostic("TYPE_MISMATCH", f"match arms have incompatible types '{res_ty}' vs '{t}'", expr.token, language=LANGUAGE_V3)
        return res_ty

    def _get_variants(self, ty: TypeRef) -> dict[str, tuple[TypeRef, ...]] | None:
        b = _builtin_variants(ty, self.profile)
        if b is not None:
            return b
        if ty.name in self.enums:
            ed = self.enums[ty.name]
            return {v.name.text: tuple(vf.ty for vf in v.fields) for v in ed.variants}
        return None

    def _check_pattern(self, pat: Pattern, ty: TypeRef, bindings: dict[str, TypeRef]) -> None:
        if pat.kind == "wildcard":
            return
        if pat.kind == "bind":
            if pat.token.text in self.imports:
                raise Diagnostic("SHADOW_IMPORT", f"Pattern binding '{pat.token.text}' cannot shadow imported module", pat.token, language=LANGUAGE_V3)
            if pat.token.text in bindings:
                raise Diagnostic("DUPLICATE_BINDING", f"Duplicate binding '{pat.token.text}' in match pattern", pat.token, language=LANGUAGE_V3)
            bindings[pat.token.text] = ty
            return
        if pat.kind == "bool":
            if ty != T_BOOL:
                raise Diagnostic("TYPE_MISMATCH", f"Bool pattern cannot match '{ty}'", pat.token, language=LANGUAGE_V3)
            return
        if pat.kind == "int":
            if ty != T_I64:
                raise Diagnostic("TYPE_MISMATCH", f"Integer pattern cannot match '{ty}'", pat.token, language=LANGUAGE_V3)
            val = pat.value if isinstance(pat.value, int) else int(pat.token.text)
            if val < MIN_I64 or val > MAX_I64:
                raise Diagnostic("INT_OVERFLOW", "Integer pattern exceeds i64 range", pat.token, language=LANGUAGE_V3)
            return
        if pat.kind == "string":
            if ty != T_STRING:
                raise Diagnostic("TYPE_MISMATCH", f"String pattern cannot match '{ty}'", pat.token, language=LANGUAGE_V3)
            return
        if pat.kind == "variant":
            assert pat.type_name is not None and pat.variant_name is not None
            if pat.type_name.text != ty.name:
                raise Diagnostic("TYPE_MISMATCH", f"Pattern '{pat.type_name.text}::{pat.variant_name.text}' does not match type '{ty}'", pat.token, language=LANGUAGE_V3)
            variants = self._get_variants(ty)
            if variants is None or pat.variant_name.text not in variants:
                raise Diagnostic("UNKNOWN_VARIANT", f"Unknown variant '{pat.type_name.text}::{pat.variant_name.text}'", pat.token, language=LANGUAGE_V3)
            ftypes = variants[pat.variant_name.text]
            if len(pat.args) != len(ftypes):
                raise Diagnostic("ARITY", f"Pattern '{pat.type_name.text}::{pat.variant_name.text}' expects {len(ftypes)} sub-patterns, got {len(pat.args)}", pat.token, language=LANGUAGE_V3)
            for sub, fty in zip(pat.args, ftypes):
                self._check_pattern(sub, fty, bindings)
            return
        raise AssertionError(f"Unknown pattern kind {pat.kind}")

    def _pattern_norm_value(self, pat: Pattern):
        if pat.kind == "int":
            return pat.value if isinstance(pat.value, int) else int(pat.token.text)
        if pat.kind == "string":
            return pat.value if isinstance(pat.value, str) else pat.token.text
        if pat.kind == "bool":
            return pat.value if isinstance(pat.value, bool) else (pat.token.text == "true")
        return pat.token.text

    def _check_exhaustiveness(self, ty: TypeRef, patterns: list[Pattern], site: Token) -> None:
        matrix: list[list[Pattern]] = []
        for pat in patterns:
            if not self._is_useful(matrix, [pat], [ty]):
                raise Diagnostic("UNREACHABLE_ARM", "Unreachable match arm", pat.token, language=LANGUAGE_V3)
            matrix.append([pat])
        wildcard = Pattern("wildcard", site)
        if self._is_useful(matrix, [wildcard], [ty]):
            raise Diagnostic("NON_EXHAUSTIVE_MATCH", f"Non-exhaustive match on type '{ty}'", site, language=LANGUAGE_V3)

    def _is_useful(self, matrix: list[list[Pattern]], row: list[Pattern], types: list[TypeRef]) -> bool:
        if not row:
            return len(matrix) == 0
        p = row[0]
        ty = types[0]
        rest_row = row[1:]
        rest_types = types[1:]

        if p.kind in ("wildcard", "bind"):
            if ty == T_BOOL:
                ctors: list[tuple[str, tuple[TypeRef, ...]]] = [("true", ()), ("false", ())]
                for cname, arg_tys in ctors:
                    spec_m = self._specialize_matrix(matrix, cname, arg_tys, is_bool=True)
                    spec_r = [Pattern("wildcard", p.token) for _ in arg_tys] + rest_row
                    if self._is_useful(spec_m, spec_r, list(arg_tys) + rest_types):
                        return True
                return False
            variants = self._get_variants(ty)
            if variants is not None:
                for vname, arg_tys in variants.items():
                    spec_m = self._specialize_matrix(matrix, vname, arg_tys, is_bool=False)
                    spec_r = [Pattern("wildcard", p.token) for _ in arg_tys] + rest_row
                    if self._is_useful(spec_m, spec_r, list(arg_tys) + rest_types):
                        return True
                return False
            default_m = [r[1:] for r in matrix if r[0].kind in ("wildcard", "bind")]
            return self._is_useful(default_m, rest_row, rest_types)

        if p.kind == "bool":
            spec_m = self._specialize_matrix(matrix, p.token.text, (), is_bool=True)
            return self._is_useful(spec_m, rest_row, rest_types)
        if p.kind in ("int", "string"):
            pv = self._pattern_norm_value(p)
            spec_m = [
                r[1:]
                for r in matrix
                if r[0].kind in ("wildcard", "bind")
                or (r[0].kind == p.kind and self._pattern_norm_value(r[0]) == pv)
            ]
            return self._is_useful(spec_m, rest_row, rest_types)
        if p.kind == "variant":
            assert p.variant_name is not None
            variants = self._get_variants(ty)
            assert variants is not None
            arg_tys = variants[p.variant_name.text]
            spec_m = self._specialize_matrix(matrix, p.variant_name.text, arg_tys, is_bool=False)
            return self._is_useful(spec_m, list(p.args) + rest_row, list(arg_tys) + rest_types)
        return True

    def _specialize_matrix(self, matrix: list[list[Pattern]], ctor: str, arg_tys: tuple[TypeRef, ...], *, is_bool: bool) -> list[list[Pattern]]:
        out: list[list[Pattern]] = []
        for r in matrix:
            head = r[0]
            tail = r[1:]
            if head.kind in ("wildcard", "bind"):
                out.append([Pattern("wildcard", head.token) for _ in arg_tys] + tail)
            elif is_bool and head.kind == "bool" and head.token.text == ctor:
                out.append(tail)
            elif not is_bool and head.kind == "variant" and head.variant_name is not None and head.variant_name.text == ctor:
                out.append(list(head.args) + tail)
        return out

    def _check_for(
        self, expr: Expr, env: dict[str, TypeRef], *, expected: TypeRef | None, owner: str, is_handler: bool, tx_ctx: str | None, tx_owner: bool, ret_type: TypeRef, in_pure_only: bool, tx_ok_cell: list[TypeRef | None] | None
    ) -> TypeRef:
        if self.profile == "core":
            raise Diagnostic("PROFILE_VIOLATION", "'for' loops are not allowed in profile core", expr.token, language=LANGUAGE_V3)
        assert expr.iter_var is not None
        if expr.iter_var.text in self.imports:
            raise Diagnostic("SHADOW_IMPORT", f"Loop variable '{expr.iter_var.text}' cannot shadow imported module", expr.iter_var, language=LANGUAGE_V3)
        list_ty = self._check_expr(expr.args[0], env, expected=None, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
        if list_ty.name != "List":
            raise Diagnostic("TYPE_MISMATCH", f"'for' requires List<T>, got '{list_ty}'", expr.token, language=LANGUAGE_V3)
        loop_env = dict(env)
        loop_env[expr.iter_var.text] = list_ty.args[0]
        if expr.fold_var is not None:
            if expr.fold_var.text in self.imports:
                raise Diagnostic("SHADOW_IMPORT", f"Fold variable '{expr.fold_var.text}' cannot shadow imported module", expr.fold_var, language=LANGUAGE_V3)
            if expr.fold_var.text == expr.iter_var.text:
                raise Diagnostic("DUPLICATE", f"Fold variable '{expr.fold_var.text}' collides with loop variable", expr.fold_var, language=LANGUAGE_V3)
            init_ty = self._check_expr(expr.args[1], env, expected=expected, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
            loop_env[expr.fold_var.text] = init_ty
            bty = self._check_block(expr.blocks[0], loop_env, expected=init_ty, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
            if bty != init_ty and bty.name != "Never":
                raise Diagnostic("TYPE_MISMATCH", f"for..fold body must return accumulator type '{init_ty}', got '{bty}'", expr.token, language=LANGUAGE_V3)
            return init_ty
        elem_exp = expected.args[0] if (expected is not None and expected.name == "List") else None
        bty = self._check_block(expr.blocks[0], loop_env, expected=elem_exp, owner=owner, is_handler=is_handler, tx_ctx=tx_ctx, tx_owner=tx_owner, ret_type=ret_type, in_pure_only=in_pure_only, tx_ok_cell=tx_ok_cell)
        return t_list(bty)

    def _check_transaction(
        self, expr: Expr, env: dict[str, TypeRef], *, expected: TypeRef | None, owner: str, is_handler: bool, tx_ctx: str | None, in_pure_only: bool
    ) -> TypeRef:
        if self.profile != "service" or not is_handler or in_pure_only:
            raise Diagnostic("PROFILE_VIOLATION", "transaction(...) is only allowed inside service handlers", expr.token, language=LANGUAGE_V3)
        if tx_ctx is not None:
            raise Diagnostic("TX_NESTED", f"Nested transaction({expr.tx_mode}) inside transaction({tx_ctx}) is forbidden in Stage 1", expr.token, language=LANGUAGE_V3)
        assert expr.tx_mode in ("read", "write")
        tx_exp = expected if (expected is not None and expected.name == "Result" and expected.args[1] == T_DB_ERR) else None
        ok_exp = tx_exp.args[0] if tx_exp is not None else None
        tx_ok_cell: list[TypeRef | None] = [ok_exp]
        inner_ret = tx_exp if tx_exp is not None else t_result(TypeRef("?", ()), T_DB_ERR)
        bty = self._check_block(
            expr.blocks[0],
            env,
            expected=inner_ret,
            owner=owner,
            is_handler=True,
            tx_ctx=expr.tx_mode,
            tx_owner=True,
            ret_type=inner_ret,
            in_pure_only=False,
            tx_ok_cell=tx_ok_cell,
            allow_db_result=True,
        )
        if bty.name == "Never":
            if tx_ok_cell[0] is not None:
                bty = t_result(tx_ok_cell[0], T_DB_ERR)
            else:
                raise Diagnostic(
                    "TYPE_ANNOTATION_REQUIRED",
                    f"Diverging transaction({expr.tx_mode}) block requires an expected Result<T, DbError> type",
                    expr.token,
                    language=LANGUAGE_V3,
                )
        if bty.name != "Result" or bty.args[1] != T_DB_ERR or bty.args[0].name == "?":
            raise Diagnostic(
                "TYPE_MISMATCH",
                f"transaction({expr.tx_mode}) block must evaluate to Result<T, DbError>, got '{bty}'",
                expr.token,
                language=LANGUAGE_V3,
            )
        if tx_ok_cell[0] is not None and bty.args[0] != tx_ok_cell[0]:
            raise Diagnostic(
                "TYPE_MISMATCH",
                f"transaction({expr.tx_mode}) Ok type '{bty.args[0]}' conflicts with rollback(...) type '{tx_ok_cell[0]}'",
                expr.token,
                language=LANGUAGE_V3,
            )
        self.handler_txs[owner].append({"mode": expr.tx_mode, "external_io": False})
        return bty

    def _check_call_cycles(self) -> None:
        state: dict[str, int] = {}

        def dfs(name: str) -> None:
            state[name] = 1
            for callee in self.direct_callees.get(name, ()):
                if callee not in self.direct_callees:
                    continue
                st = state.get(callee, 0)
                if st == 1:
                    site = self.functions[name].name if name in self.functions else self.handlers[name].name
                    raise Diagnostic(
                        "RECURSIVE_CALL",
                        f"Recursive call cycle involving '{name}' -> '{callee}' is forbidden in AK0/0.3",
                        site,
                        language=LANGUAGE_V3,
                    )
                if st == 0:
                    dfs(callee)
            state[name] = 2

        for name in self.direct_callees:
            if state.get(name, 0) == 0:
                dfs(name)

    def _check_routes(self) -> None:
        seen_method_shapes: dict[tuple[str, str], RouteDecl] = {}
        seen_shape_axum_paths: dict[str, tuple[str, RouteDecl]] = {}
        for r in self.routes.values():
            # Stage 1 only binds whole typed path segments. No catch-all extractor.
            if (not r.path.startswith("/") or len(r.path_params) > 26 or
                    any(seg.startswith((':', '*')) or ('{' in seg and not ROUTE_PARAM_RE.fullmatch(seg))
                        for seg in r.path.split('/'))):
                raise Diagnostic("ROUTE_INVALID_PATH", f"Invalid Axum 0.8 route path '{r.path}'", r.path_token, language=LANGUAGE_V3)
            shape = normalize_route_shape(r.path)
            axum_path = normalize_axum_route_path(r.path)
            mkey = (r.method, shape)
            if mkey in seen_method_shapes:
                prev = seen_method_shapes[mkey]
                raise Diagnostic(
                    "ROUTE_OVERLAP",
                    f"Route '{r.method} {r.path}' overlaps with '{prev.method} {prev.path}' after path normalization",
                    r.path_token,
                    language=LANGUAGE_V3,
                )
            seen_method_shapes[mkey] = r
            if shape in seen_shape_axum_paths:
                prev_axum, prev_r = seen_shape_axum_paths[shape]
                if prev_axum != axum_path:
                    raise Diagnostic(
                        "ROUTE_OVERLAP",
                        f"Route '{r.method} {r.path}' uses different parameter names than '{prev_r.method} {prev_r.path}' on the same path shape",
                        r.path_token,
                        language=LANGUAGE_V3,
                    )
            else:
                seen_shape_axum_paths[shape] = (axum_path, r)

            if r.target_handler.text not in self.handlers:
                raise Diagnostic("UNKNOWN_HANDLER", f"Route '{r.name.text}' targets unknown handler '{r.target_handler.text}'", r.target_handler, language=LANGUAGE_V3)
            h = self.handlers[r.target_handler.text]
            if h.in_tx is not None:
                raise Diagnostic(
                    "TX_HELPER_AS_ROUTE",
                    f"Route '{r.name.text}' cannot directly target 'in transaction({h.in_tx})' helper '{h.name.text}'",
                    r.target_handler,
                    language=LANGUAGE_V3,
                )
            hcaps = self.handler_caps[h.name.text]
            if ("auth.admin" in hcaps.effects and r.auth != "admin"
                    or "auth.optional" in hcaps.effects and r.auth == "public"
                    or "auth.lookup" in hcaps.effects and r.auth != "public"):
                raise Diagnostic("AUTH_POLICY_MISMATCH", f"Route auth({r.auth}) cannot grant {hcaps.to_list()}",
                                 r.name, language=LANGUAGE_V3)
            if hcaps.auth_user and r.auth not in ("user", "admin", "bearer"):
                raise Diagnostic(
                    "AUTH_POLICY_MISMATCH",
                    f"Route '{r.name.text}' targets handler '{h.name.text}' requiring auth.user, so route must declare auth(user)",
                    r.name,
                    language=LANGUAGE_V3,
                )
            if h.ret_type not in (T_HTTP_RESP, t_result(T_HTTP_RESP, T_DB_ERR)):
                raise Diagnostic(
                    "TYPE_MISMATCH",
                    f"Route handler '{h.name.text}' must return HttpResponse or Result<HttpResponse, DbError>, got '{h.ret_type}'",
                    r.target_handler,
                    language=LANGUAGE_V3,
                )

            renv: dict[str, TypeRef] = {}
            for pp in r.path_params:
                if pp.name.startswith("__ak0_"):
                    raise Diagnostic("RESERVED_IDENTIFIER", "Reserved path parameter prefix '__ak0_'", r.path_token, language=LANGUAGE_V3)
                if pp.name in renv:
                    raise Diagnostic("DUPLICATE", f"Duplicate path param '{pp.name}'", r.path_token, language=LANGUAGE_V3)
                if pp.constraint in ("int", "i64"):
                    renv[pp.name] = T_I64
                elif pp.constraint in ("Uuid", "guid"):
                    renv[pp.name] = T_UUID
                elif pp.constraint == "string":
                    renv[pp.name] = T_STRING
            if r.trace_param is not None:
                if r.trace_param.text in renv:
                    raise Diagnostic("DUPLICATE", "Trace binding collides with path", r.trace_param, language=LANGUAGE_V3)
                renv[r.trace_param.text] = T_STRING
            for p in r.query_params:
                if p.ty != t_option(T_STRING):
                    raise Diagnostic("TYPE_MISMATCH", "Query bindings require Option<string>", p.name, language=LANGUAGE_V3)
                if any(n.lower() == p.name.text.lower() for n in renv):
                    raise Diagnostic("DUPLICATE", f"Duplicate route param '{p.name.text}'", p.name, language=LANGUAGE_V3)
                renv[p.name.text] = p.ty
            if r.body_param is not None:
                assert r.body_type is not None
                self._validate_type(r.body_type)
                if r.body_type.name == "Result":
                    if r.body_type.args[1] != T_BODY_DECODE_ERR:
                        raise Diagnostic("TYPE_MISMATCH", "Body result requires BodyDecodeError", r.body_param, language=LANGUAGE_V3)
                    self._check_json_codable(r.body_type.args[0], r.body_param)
                else:
                    self._check_json_codable(r.body_type, r.body_param)
                if r.body_param.text in renv:
                    raise Diagnostic("DUPLICATE", f"Body param '{r.body_param.text}' collides with route binding", r.body_param, language=LANGUAGE_V3)
                renv[r.body_param.text] = r.body_type
            if r.on_path_error is not None:
                path_fn = self.functions.get(r.on_path_error.text)
                if path_fn is None:
                    raise Diagnostic("UNKNOWN_FN", "Expected a pure path error mapper", r.on_path_error, language=LANGUAGE_V3)
                expected_params = (T_STRING,) if r.trace_param else ()
                if (not any(p.constraint != "string" for p in r.path_params) or
                        tuple(p.ty for p in path_fn.params) != expected_params or path_fn.ret_type != T_HTTP_RESP):
                    raise Diagnostic("TYPE_MISMATCH", "on_path_error requires a constrained path and a pure mapper from the optional trace to HttpResponse",
                                     r.on_path_error, language=LANGUAGE_V3)
            if r.on_body_error is not None:
                if r.on_body_error.text not in self.functions:
                    raise Diagnostic(
                        "UNKNOWN_FN",
                        f"on_body_error references unknown pure function '{r.on_body_error.text}'",
                        r.on_body_error,
                        language=LANGUAGE_V3,
                    )
                err_fn = self.functions[r.on_body_error.text]
                expected_params = (T_BODY_DECODE_ERR, T_STRING) if r.trace_param else (T_BODY_DECODE_ERR,)
                if tuple(p.ty for p in err_fn.params) != expected_params or err_fn.ret_type != T_HTTP_RESP:
                    raise Diagnostic(
                        "TYPE_MISMATCH",
                        f"on_body_error function '{err_fn.name.text}' must have signature ({', '.join(map(str, expected_params))}) -> HttpResponse",
                        r.on_body_error,
                        language=LANGUAGE_V3,
                    )

            if len(r.target_args) != len(h.params):
                raise Diagnostic("ARITY", f"Route '{r.name.text}' passes {len(r.target_args)} args to '{h.name.text}', which takes {len(h.params)}", r.target_handler, language=LANGUAGE_V3)
            for arg, param in zip(r.target_args, h.params):
                aty = self._check_expr(arg, renv, expected=param.ty, owner=h.name.text, is_handler=False, tx_ctx=None, tx_owner=False, ret_type=param.ty)
                if aty != param.ty:
                    raise Diagnostic("TYPE_MISMATCH", f"Route '{r.name.text}' arg for '{param.name.text}' expects '{param.ty}', got '{aty}'", arg.token, language=LANGUAGE_V3)

    def _run_sqlite_verification(self) -> None:
        if self.ddl_sql is None and self.db_path is None:
            return
        if not self.schemas:
            return
        sc = next(iter(self.schemas.values()))
        sc_queries = [(q, self.checked_sql[q.name.text]) for q in self.queries.values() if q.schema_name.text == sc.name.text]
        res = verify_schema_and_queries_sqlite(
            sc,
            sc_queries,
            ddl_sql=self.ddl_sql,
            db_path=self.db_path,
            verifier_bin=self.verifier_bin,
            require_dqs_zero=self.require_dqs_zero,
        )
        self.schema_verified = True
        self.dqs_zero_verified = bool(res["dqs_zero_verified"])
        self.schema_fingerprint = res["schema_fingerprint"]
        self.sqlite_version = res.get("sqlite_version")


def check_source(
    source: str,
    *,
    search_paths: list[Path] | None = None,
    ddl_sql: str | None = None,
    db_path: Path | None = None,
    verifier_bin: Path | None = None,
    require_dqs_zero: bool = False,
    _in_progress: set[str] | None = None,
) -> CheckedProgram:
    ast = parse_module(source)
    return _Checker(
        ast,
        search_paths=search_paths or [Path.cwd()],
        ddl_sql=ddl_sql,
        db_path=db_path,
        verifier_bin=verifier_bin,
        require_dqs_zero=require_dqs_zero,
        in_progress=_in_progress,
    ).check()
