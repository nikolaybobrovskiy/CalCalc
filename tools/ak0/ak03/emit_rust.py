"""AK0/0.3 -> Standalone Rust Service & Library Crate Emitter (targeting ak0_runtime + ak0_compat)."""

from __future__ import annotations

import re
from pathlib import Path

from ak_syntax import Diagnostic
from ak03.ast import (
    LANGUAGE_V3,
    REQUEST_CAPS,
    Block,
    EnumDecl,
    Expr,
    FnDecl,
    HandlerDecl,
    Pattern,
    QueryDecl,
    RouteDecl,
    Stmt,
    StructDecl,
    TypeRef,
)
from ak03.checker import (
    CheckedProgram,
    normalize_axum_route_path,
    wire_field_name,
)

RUST_KEYWORDS = frozenset(
    {
        "as",
        "async",
        "await",
        "break",
        "const",
        "continue",
        "crate",
        "dyn",
        "else",
        "enum",
        "extern",
        "false",
        "fn",
        "for",
        "if",
        "impl",
        "in",
        "let",
        "loop",
        "match",
        "mod",
        "move",
        "mut",
        "pub",
        "ref",
        "return",
        "self",
        "Self",
        "static",
        "struct",
        "super",
        "trait",
        "true",
        "type",
        "unsafe",
        "use",
        "where",
        "while",
    }
)


def _rident(name: str) -> str:
    if "." in name:
        return "::".join(_rident(part) for part in name.split("."))
    return f"r#{name}" if name in RUST_KEYWORDS else name


def _rstr(s: str) -> str:
    """Emit a valid Rust UTF-8 string literal (preserving non-ASCII UTF-8 and using \\u{...} for control chars)."""
    out = ['"']
    for ch in s:
        cp = ord(ch)
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        elif ch == "\0":
            out.append("\\0")
        elif cp < 0x20 or cp == 0x7F:
            out.append(f"\\u{{{cp:x}}}")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def _rust_type(ty: TypeRef) -> str:
    if ty.name == "i64":
        return "i64"
    if ty.name == "bool":
        return "bool"
    if ty.name == "decimal96":
        return "crate::decimal96::Dec96"
    if ty.name == "unit":
        return "()"
    if ty.name == "string":
        return "String"
    if ty.name == "Uuid":
        return "ak0_compat::Uuid"
    if ty.name == "Date":
        return "ak0_compat::Date"
    if ty.name == "Instant":
        return "ak0_compat::Instant"
    if ty.name == "Bytes":
        return "Vec<u8>"
    if ty.name == "JsonValue":
        return "ak0_compat::JsonValue"
    if ty.name == "TimeError":
        return "ak0_compat::TimeError"
    if ty.name == "JsonErrorKind":
        return "ak0_compat::JsonErrorKind"
    if ty.name == "JsonError":
        return "ak0_compat::JsonError"
    if ty.name == "BodyDecodeError":
        return "ak0_compat::BodyDecodeError"
    if ty.name == "DbError":
        return "ak0_runtime::DbError"
    if ty.name == "HttpResponse":
        return "ak0_runtime::HttpResponse"
    if ty.name == "Option":
        return f"Option<{_rust_type(ty.args[0])}>"
    if ty.name == "Result":
        return f"Result<{_rust_type(ty.args[0])}, {_rust_type(ty.args[1])}>"
    if ty.name == "List":
        return f"Vec<{_rust_type(ty.args[0])}>"
    if ty.name == "Map":
        return f"std::collections::BTreeMap<{_rust_type(ty.args[0])}, {_rust_type(ty.args[1])}>"
    return _rident(ty.name)


def _uses_decimal96_type(ty: TypeRef) -> bool:
    if ty.name == "decimal96":
        return True
    return any(_uses_decimal96_type(a) for a in ty.args)


def _prog_uses_decimal96(prog: CheckedProgram) -> bool:
    if any(_uses_decimal96_type(c.ty) for sc in prog.schemas.values() for t in sc.tables for c in t.columns):
        return True
    if any(_uses_decimal96_type(p.ty) for q in prog.queries.values() for p in q.params):
        return True
    if any(q.ret.inner and _uses_decimal96_type(q.ret.inner) for q in prog.queries.values()):
        return True
    if any(m.is_v2_core for m in prog.imports.values()):
        return True
    for m in prog.imports.values():
        if m.checked_v3 is not None and _prog_uses_decimal96(m.checked_v3):
            return True
    for ty in prog.expr_types.values():
        if _uses_decimal96_type(ty):
            return True
    for st in prog.structs.values():
        if any(_uses_decimal96_type(f.ty) for f in st.fields):
            return True
    for ed in prog.enums.values():
        if any(_uses_decimal96_type(vf.ty) for v in ed.variants for vf in v.fields):
            return True
    for fn in prog.functions.values():
        if _uses_decimal96_type(fn.ret_type) or any(_uses_decimal96_type(p.ty) for p in fn.params):
            return True
    for h in prog.handlers.values():
        if _uses_decimal96_type(h.ret_type) or any(_uses_decimal96_type(p.ty) for p in h.params):
            return True
    return False


def _emit_imported_v2_module(mod_name: str, source: str) -> str:
    """Emit an imported AK0/0.21 core module directly via `ak_native.kernels_v2`."""
    from ak_check import Program as ProgramV2
    from ak_native import kernels_v2

    prog = ProgramV2(source)
    body = kernels_v2(prog)

    def rty(t) -> str:
        if t.name == "i64":
            return "i64"
        if t.name == "bool":
            return "bool"
        if t.name == "decimal96":
            return "crate::decimal96::Dec96"
        return _rident(t.name)

    lines = [
        f"pub mod {_rident(mod_name)} {{",
        "    #![allow(unused_variables, dead_code, unused_parens, non_snake_case, non_camel_case_types, clippy::all)]",
        "    use crate::decimal96;",
        "",
    ]
    for ln in body.splitlines():
        lines.append("    " + ln)
    lines.append("")
    # Keep kernel layout and prefixed identifiers behind the v2 boundary.
    # Source-facing nominal records retain their field names. No layout casts.
    for decl in prog.types.values():
        name = _rident(decl.name.text)
        native = f"t_{decl.name.text}"
        fields = ", ".join(f"pub {_rident(f.text)}: {rty(t)}" for f, t in decl.members)
        lines.append(f"    #[derive(Debug, Clone, Copy, PartialEq, Eq)] pub struct {name} {{ {fields} }}")
        for src, dst, to_kernel in [(name, native, True), (native, name, False)]:
            lines.append(f"    impl From<{src}> for {dst} {{ fn from(v: {src}) -> Self {{ Self {{")
            for f, _ in decl.members:
                public, internal = _rident(f.text), f"f_{f.text}"
                lhs, rhs = (internal, public) if to_kernel else (public, internal)
                lines.append(f"        {lhs}: v.{rhs}.into(),")
            lines.append("    } } }")
    for fname, fn in prog.functions.items():
        if not fn.exported:
            continue
        params_s = ", ".join(f"{_rident(p.text)}: {rty(ty)}" for p, ty in fn.params)
        args_s = ", ".join(_rident(p.text) for p, _ in fn.params)
        native_args = ", ".join(f"{_rident(p.text)}.into()" for p, _ in fn.params)
        lines.append(
            f"    pub fn __try_{fname}({params_s}) -> Result<{rty(fn.result)}, i32> {{ k_{fname}({native_args}).map(Into::into) }}"
        )
        lines.append(
            f"    pub fn {_rident(fname)}({params_s}) -> {rty(fn.result)} {{ __try_{fname}({args_s}).expect(\"AK0/0.21 core fault\") }}"
        )
    lines.append("}")
    return "\n".join(lines)


def _pat_bindings(pat: Pattern, out: set[str]) -> None:
    if pat.kind == "bind":
        out.add(pat.token.text)
    for sub in pat.args:
        _pat_bindings(sub, out)


def _free_vars_expr(expr: Expr, bound: set[str], out: set[str]) -> None:
    k = expr.kind
    if k == "var":
        name = expr.names[0].text
        if name not in bound:
            out.add(name)
        return
    if k == "for":
        _free_vars_expr(expr.args[0], bound, out)
        b2 = set(bound)
        if expr.iter_var is not None:
            b2.add(expr.iter_var.text)
        if expr.fold_var is not None:
            _free_vars_expr(expr.args[1], bound, out)
            b2.add(expr.fold_var.text)
        _free_vars_block(expr.blocks[0], b2, out)
        return
    if k == "match":
        _free_vars_expr(expr.args[0], bound, out)
        for arm in expr.arms:
            b2 = set(bound)
            _pat_bindings(arm.pattern, b2)
            if isinstance(arm.body, Block):
                _free_vars_block(arm.body, b2, out)
            else:
                _free_vars_expr(arm.body, b2, out)
        return
    for a in expr.args:
        _free_vars_expr(a, bound, out)
    for _fn, fv in expr.fields:
        _free_vars_expr(fv, bound, out)
    for blk in expr.blocks:
        _free_vars_block(blk, bound, out)


def _free_vars_block(blk: Block, bound: set[str], out: set[str]) -> None:
    local = set(bound)
    for s in blk.stmts:
        if s.kind == "let":
            assert s.name is not None and s.expr is not None
            _free_vars_expr(s.expr, local, out)
            local.add(s.name.text)
        elif s.kind == "do":
            assert s.expr is not None
            _free_vars_expr(s.expr, local, out)
        elif s.kind == "do_for":
            assert s.iter_var is not None and s.iter_expr is not None and s.body is not None
            _free_vars_expr(s.iter_expr, local, out)
            b2 = set(local)
            b2.add(s.iter_var.text)
            _free_vars_block(s.body, b2, out)
    _free_vars_expr(blk.tail, local, out)


class _RustEmitter:
    def __init__(self, prog: CheckedProgram, crate_name: str, *, include_service: bool = True):
        self.prog = prog
        self.crate_name = crate_name
        self.include_service = include_service and (prog.ast.profile == "service")
        self._pat_counter = 0
        self._checked_fn = False
        self._overflow_labels: list[str] = []

    def _checked_value(self, result: str) -> str:
        # A labelled block, unlike a closure, does not intercept source-level `?`.
        if not self._overflow_labels:
            return f"({result})?"
        label = self._overflow_labels[-1]
        return (f"(match {result} {{ Ok(__ak0_v) => __ak0_v, "
                f"Err(__ak0_e) => break '{label} Err(__ak0_e) }})")

    def _fresh_pat_var(self) -> str:
        self._pat_counter += 1
        return f"__ak0_pat_{self._pat_counter}"

    def _emit_imported_v3_module(self, mod_name: str, checked: CheckedProgram) -> str:
        sub = _RustEmitter(checked, mod_name, include_service=False)
        inner_lines: list[str] = [
            f"pub mod {_rident(mod_name)} {{",
            "    #![allow(unused_variables, unused_imports, unused_assignments, dead_code, unused_parens, non_snake_case, clippy::all)]",
            "    use std::collections::BTreeMap;",
            "    use ak0_compat::{",
            "        json_as_string, json_decode, json_encode, json_get_ci_first, json_is_object,",
            "        json_parse, Date, Instant, JsonError, JsonErrorKind, JsonRawNode, JsonValue,",
            "        StjDecode, StjEncode, TimeError, Uuid,",
            "    };",
            "    use ak0_runtime::builtins::*;",
            "",
        ]
        for sub_name, sub_mod in checked.imports.items():
            if sub_mod.is_v2_core:
                for ln in _emit_imported_v2_module(sub_name, sub_mod.source).splitlines():
                    inner_lines.append("    " + ln)
                inner_lines.append("")
            elif sub_mod.checked_v3 is not None:
                for ln in sub._emit_imported_v3_module(sub_name, sub_mod.checked_v3).splitlines():
                    inner_lines.append("    " + ln)
                inner_lines.append("")
        for st in checked.ast.structs:
            for ln in sub._emit_struct(st).splitlines():
                inner_lines.append("    " + ln)
            inner_lines.append("")
        for ed in checked.ast.enums:
            for ln in sub._emit_enum(ed).splitlines():
                inner_lines.append("    " + ln)
            inner_lines.append("")
        for fn in checked.ast.functions:
            for ln in sub._emit_fn(fn).splitlines():
                inner_lines.append("    " + ln)
            inner_lines.append("")
        inner_lines.append("}")
        return "\n".join(inner_lines)

    def emit_lib_rs(self) -> str:
        lines: list[str] = [
            "//! Generated standalone Rust crate emitted by AK0/0.3 compiler.",
            "#![allow(unused_variables, unused_imports, unused_assignments, dead_code, unused_parens, non_snake_case, clippy::all)]",
            "",
            "use std::collections::BTreeMap;",
        ]
        if self.include_service:
            lines.extend(
                [
                    "use std::sync::atomic::{AtomicBool, Ordering};",
                    "use std::sync::Arc;",
                ]
            )
        lines.extend(
            [
                "",
                "use ak0_compat::{",
                "    decode_body_json, json_as_string, json_decode, json_encode, json_get_ci_first,",
                "    json_is_object, json_parse, BodyDecodeError, Date, Instant, JsonError, JsonErrorKind,",
                "    JsonRawNode, JsonValue, StjDecode, StjEncode, TimeError, Uuid,",
                "};",
                "use ak0_runtime::builtins::*;",
            ]
        )
        if self.include_service:
            lines.extend(
                [
                    "use ak0_runtime::http::{",
                    "    parse_route_i64, parse_route_int32,",
                    "    parse_route_uuid, route_not_found_with_policy, unauthorized_response,",
                    "    HttpResponse, ServiceConfig,",
                    "};",
                    "use ak0_runtime::password::PasswordVerify;",
                    "use ak0_runtime::{http_client::HttpReply, multipart::Upload};",
                    "use ak0_runtime::{",
                    "    AuthProvider, AuthenticatedUser, Clock, DbError, SqliteRuntime, SqliteRuntimeConfig,",
                    "    TxContext, TxOutcome,",
                    "};",
                    "use axum::body::to_bytes;",
                    "use axum::extract::{Path as AxumPath, Request, State};",
                    "use axum::response::{IntoResponse, Response};",
                    "use axum::routing::{delete, get, patch, post, put};",
                    "use axum::Router;",
                ]
            )
        lines.append("")

        if _prog_uses_decimal96(self.prog):
            lines.append("pub use ak0_compat::decimal96;")
            if self.include_service:
                lines.append(r'''
fn __ak0_encode_decimal(d: decimal96::Dec96) -> Vec<u8> {
    [d.lo, d.mid, d.hi, d.flags].into_iter().flat_map(u32::to_le_bytes).collect()
}

fn __ak0_decode_decimal(v: rusqlite::types::ValueRef<'_>) -> Result<decimal96::Dec96, DbError> {
    let bad = || DbError::CorruptData("Invalid decimal96_blob".into());
    let bytes = v.as_blob().map_err(|_| bad())?;
    if bytes.len() != 16 { return Err(bad()); }
    let mut parts = [0u32; 4];
    for (word, chunk) in parts.iter_mut().zip(bytes.chunks_exact(4)) {
        *word = u32::from_le_bytes(chunk.try_into().map_err(|_| bad())?);
    }
    let [lo, mid, hi, flags] = parts;
    let d = decimal96::Dec96::from_parts(lo, mid, hi, flags);
    decimal96::validate(d).map_err(|_| bad())?;
    Ok(d)
}
''')
            lines.append("")

        # Emit all imported modules (both AK0/0.21 v2 core AND AK0/0.3 core/data)
        for mname, mod in self.prog.imports.items():
            if mod.is_v2_core:
                lines.append(_emit_imported_v2_module(mname, mod.source))
                lines.append("")
            elif mod.checked_v3 is not None:
                lines.append(self._emit_imported_v3_module(mname, mod.checked_v3))
                lines.append("")

        if self.include_service:
            all_tables = sorted(t.name.text for sc in self.prog.schemas.values() for t in sc.tables)
            tables_lit = ", ".join(_rstr(t) for t in all_tables)
            utc_cols = sorted(
                (t.name.text, c.name.text)
                for sc in self.prog.schemas.values()
                for t in sc.tables
                for c in t.columns
                if c.codec == "utc_ticks_text_trimmed"
            )
            utc_lits = ", ".join(f"({_rstr(t)}.to_string(), {_rstr(c)}.to_string())" for t, c in utc_cols)
            fp_lit = f"Some({_rstr(self.prog.schema_fingerprint)}.to_string())" if self.prog.schema_fingerprint else "None"
            version = self.prog.sqlite_version if self.prog.schema_verified else None
            version_lit = f"Some({_rstr(version)}.to_string())" if version else "None"
            fp_const = f"Some({_rstr(self.prog.schema_fingerprint)})" if self.prog.schema_fingerprint else "None"
            lines.extend(
                [
                    f"pub const EXPECTED_TABLES: &[&str] = &[{tables_lit}];",
                    f"pub const EXPECTED_SCHEMA_FINGERPRINT: Option<&str> = {fp_const};",
                    "",
                    "pub struct AppState {",
                    "    pub db: Arc<SqliteRuntime>,",
                    "    pub clock: Arc<dyn Clock>,",
                    "    pub auth: Arc<dyn AuthProvider>,",
                    "    pub config: ServiceConfig,",
                    "}",
                    "",
                    "pub fn default_sqlite_config(db_path: impl Into<std::path::PathBuf>) -> SqliteRuntimeConfig {",
                    "    let mut cfg = SqliteRuntimeConfig::new(db_path);",
                    f"    cfg.expected_schema_fingerprint = {fp_lit};",
                    f"    cfg.expected_sqlite_version = {version_lit};",
                    "    cfg.expected_tables = EXPECTED_TABLES.iter().map(|s| s.to_string()).collect();",
                    f"    cfg.canonical_utc_columns = vec![{utc_lits}];",
                    "    cfg",
                    "}",
                    "",
                ]
            )

        for st in self.prog.ast.structs:
            lines.append(self._emit_struct(st))
            lines.append("")

        for ed in self.prog.ast.enums:
            lines.append(self._emit_enum(ed))
            lines.append("")

        if self.include_service:
            for q in self.prog.ast.queries:
                lines.append(self._emit_query(q))
                lines.append("")
            reader = next((q for q in self.prog.ast.queries if q.scope == "session"), None)
            lines.append("pub fn session_reader() -> Option<ak0_runtime::session::SessionReader> {")
            if reader is not None:
                assert reader.ret.inner is not None
                stamp, enabled, admin = (_rident(f.name.text) for f in self.prog.structs[reader.ret.inner.name].fields)
                lines.append(f"    Some(|tx| Ok(query_{_rident(reader.name.text)}(tx)?.map(|row| "
                             f"ak0_runtime::session::SessionState {{ stamp: row.{stamp}, enabled: row.{enabled}, admin: row.{admin} }})))")
            else:
                lines.append("    None")
            lines.append("}")

        for fn in self.prog.ast.functions:
            lines.append(self._emit_fn(fn))
            lines.append("")

        if self.include_service:
            for h in self.prog.ast.handlers:
                lines.append(self._emit_handler(h))
                lines.append("")

            lines.append(self._emit_router())

        return "\n".join(lines)

    def _emit_struct(self, st: StructDecl) -> str:
        sname = _rident(st.name.text)
        out = [
            "#[derive(Debug, Clone, PartialEq, Eq)]",
            f"pub struct {sname} {{",
        ]
        for f in st.fields:
            out.append(f"    pub {_rident(f.name.text)}: {_rust_type(f.ty)},")
        out.append("}")

        if st.json_attrs:
            ci = "stj_strict" in st.json_attrs
            omit_null = "omit_null" in st.json_attrs
            out.append(f"impl StjEncode for {sname} {{")
            out.append("    fn stj_encode(&self, __ak0_out: &mut String) {")
            out.append("        __ak0_out.push('{');")
            out.append("        let mut __ak0_first = true;")
            for f in st.fields:
                fname = _rident(f.name.text)
                wname = wire_field_name(f.name.text, f.json_name, st.json_attrs)
                if omit_null and f.ty.name == "Option":
                    out.append(f"        if let Some(ref __ak0_val) = self.{fname} {{")
                    out.append("            if !__ak0_first { __ak0_out.push(','); } __ak0_first = false;")
                    out.append(f"            ak0_compat::json::write_json_string({_rstr(wname)}, __ak0_out);")
                    out.append("            __ak0_out.push(':');")
                    out.append("            __ak0_val.stj_encode(__ak0_out);")
                    out.append("        }")
                else:
                    out.append("        if !__ak0_first { __ak0_out.push(','); } __ak0_first = false;")
                    out.append(f"        ak0_compat::json::write_json_string({_rstr(wname)}, __ak0_out);")
                    out.append("        __ak0_out.push(':');")
                    out.append(f"        self.{fname}.stj_encode(__ak0_out);")
            out.append("        __ak0_out.push('}');")
            out.append("    }")
            out.append("}")

            out.append(f"impl StjDecode for {sname} {{")
            out.append("    fn stj_decode(__ak0_node: &JsonRawNode, __ak0_path: &ak0_compat::json::JsonPath<'_>) -> Result<Self, JsonError> {")
            out.append("        let __ak0_entries = match __ak0_node {")
            out.append("            JsonRawNode::Object(e) => e,")
            out.append("            _ => return Err(JsonError::new(__ak0_path, JsonErrorKind::TypeMismatch)),")
            out.append("        };")
            for idx, f in enumerate(st.fields):
                if f.ty.name == "Option":
                    out.append(f"        let mut __ak0_f_{idx}: {_rust_type(f.ty)} = None;")
                else:
                    out.append(f"        let mut __ak0_f_{idx}: Option<{_rust_type(f.ty)}> = None;")
            out.append("        for (__ak0_k, __ak0_v) in __ak0_entries {")
            out.append("            let __ak0_fpath = ak0_compat::json::JsonPath::Field(__ak0_path, __ak0_k);")
            for idx, f in enumerate(st.fields):
                wname = wire_field_name(f.name.text, f.json_name, st.json_attrs)
                kw = "if" if idx == 0 else "else if"
                cond = f"__ak0_k.eq_ignore_ascii_case({_rstr(wname)})" if ci else f"__ak0_k == {_rstr(wname)}"
                out.append(f"            {kw} {cond} {{")
                wire_ty = _rust_type(f.ty)
                if f.json_decode == "int32":
                    wire_ty = "Option<i32>" if f.ty.name == "Option" else "i32"
                scalar = f.ty.args[0] if f.ty.name == "Option" else f.ty
                if "quoted_numbers" in st.json_attrs and scalar.name in ("i64", "decimal96"):
                    value = f"ak0_compat::json::decode_number::<{wire_ty}>(__ak0_v, &__ak0_fpath)?"
                else:
                    value = f"<{wire_ty} as StjDecode>::stj_decode(__ak0_v, &__ak0_fpath)?"
                if f.json_decode == "int32":
                    value = f"{value}.map(i64::from)" if f.ty.name == "Option" else f"i64::from({value})"
                if f.ty.name != "Option":
                    value = f"Some({value})"
                out.append(f"                __ak0_f_{idx} = {value};")
                out.append("            }")
            out.append("        }")
            out.append(f"        Ok({sname} {{")
            for idx, f in enumerate(st.fields):
                fname = _rident(f.name.text)
                wname = wire_field_name(f.name.text, f.json_name, st.json_attrs)
                if f.ty.name == "Option":
                    out.append(f"            {fname}: __ak0_f_{idx},")
                elif f.json_decode == "default_false":
                    out.append(f"            {fname}: __ak0_f_{idx}.unwrap_or(false),")
                else:
                    out.append(
                        f"            {fname}: __ak0_f_{idx}.ok_or_else(|| JsonError::new(&ak0_compat::json::JsonPath::Field(__ak0_path, {_rstr(wname)}), JsonErrorKind::MissingRequired))?,"
                    )
            out.append("        })")
            out.append("    }")
            out.append("}")
        return "\n".join(out)

    def _emit_enum(self, ed: EnumDecl) -> str:
        ename = _rident(ed.name.text)
        out = [
            "#[derive(Debug, Clone, PartialEq, Eq)]",
            f"pub enum {ename} {{",
        ]
        for v in ed.variants:
            vname = _rident(v.name.text)
            if v.fields:
                ftys = ", ".join(_rust_type(vf.ty) for vf in v.fields)
                out.append(f"    {vname}({ftys}),")
            else:
                out.append(f"    {vname},")
        out.append("}")

        if "string_enum" in ed.json_attrs:
            ci = "stj_strict" in ed.json_attrs
            out.append(f"impl ak0_compat::sqlite_codecs::TextEnum for {ename} {{")
            out.append("    fn variant_name(&self) -> &'static str { match self {")
            for v in ed.variants:
                out.append(f"        Self::{_rident(v.name.text)} => {_rstr(v.name.text)},")
            out.append("    } }")
            out.append("    fn from_variant_name(name: &str) -> Option<Self> { match name {")
            for v in ed.variants:
                out.append(f"        {_rstr(v.name.text)} => Some(Self::{_rident(v.name.text)}),")
            out.append("        _ => None,\n    } }\n}")
            out.append(f"impl StjEncode for {ename} {{")
            out.append("    fn stj_encode(&self, __ak0_out: &mut String) {")
            out.append("        let __ak0_s = ak0_compat::sqlite_codecs::TextEnum::variant_name(self);")
            out.append("        ak0_compat::json::write_json_string(__ak0_s, __ak0_out);")
            out.append("    }")
            out.append("}")
            out.append(f"impl StjDecode for {ename} {{")
            out.append("    fn stj_decode(__ak0_node: &JsonRawNode, __ak0_path: &ak0_compat::json::JsonPath<'_>) -> Result<Self, JsonError> {")
            out.append("        let __ak0_s = match __ak0_node {")
            out.append("            JsonRawNode::String(s) => s,")
            out.append("            _ => return Err(JsonError::new(__ak0_path, JsonErrorKind::InvalidEnum)),")
            out.append("        };")
            for idx, v in enumerate(ed.variants):
                kw = "if" if idx == 0 else "else if"
                cond = f"__ak0_s.eq_ignore_ascii_case({_rstr(v.name.text)})" if ci else f"__ak0_s == {_rstr(v.name.text)}"
                out.append(f"        {kw} {cond} {{ Ok({ename}::{_rident(v.name.text)}) }}")
            out.append("        else { Err(JsonError::new(__ak0_path, JsonErrorKind::InvalidEnum)) }")
            out.append("    }")
            out.append("}")
        return "\n".join(out)

    def _encode_sql_param(self, expr_s: str, ty: TypeRef, codec: str | None) -> str:
        if codec in ("decimal96_text", "text_enum"):
            opt = "opt_" if ty.name == "Option" else ""
            return f"ak0_compat::sqlite_codecs::encode_{opt}{codec}({expr_s})"
        if codec == "decimal96_blob":
            if ty.name == "Option":
                return f"ak0_compat::sqlite_codecs::encode_opt_value({expr_s}.map(__ak0_encode_decimal))"
            return f"rusqlite::types::ToSqlOutput::from(__ak0_encode_decimal({expr_s}))"
        if ty.name == "Option" and len(ty.args) == 1:
            inner = ty.args[0]
            if inner.name == "Uuid":
                return f"ak0_compat::sqlite_codecs::encode_opt_{codec}({expr_s})"
            if codec == "utc_ticks_text_trimmed" or inner.name == "Instant":
                return f"ak0_compat::sqlite_codecs::encode_opt_utc_ticks_text_trimmed({expr_s})"
            if codec == "sqlite_bool_int" or inner.name == "bool":
                return f"ak0_compat::sqlite_codecs::encode_opt_sqlite_bool_int({expr_s})"
            if inner.name == "Date":
                return f"ak0_compat::sqlite_codecs::encode_opt_date_iso({expr_s})"
            return f"ak0_compat::sqlite_codecs::encode_opt_value({expr_s})"
        if ty.name == "Uuid":
            return f"ak0_compat::sqlite_codecs::encode_{codec}({expr_s})"
        if codec == "utc_ticks_text_trimmed" or ty.name == "Instant":
            return f"ak0_compat::sqlite_codecs::encode_utc_ticks_text_trimmed({expr_s})"
        if codec == "sqlite_bool_int" or ty.name == "bool":
            return f"ak0_compat::sqlite_codecs::encode_sqlite_bool_int({expr_s})"
        if ty.name == "Date":
            return f"ak0_compat::sqlite_codecs::encode_date_iso({expr_s})"
        return f"rusqlite::types::ToSqlOutput::from({expr_s})"

    def _decode_sql_col(self, col_idx: int, ty: TypeRef, codec: str | None) -> str:
        val_expr = f"__ak0_row.get_ref({col_idx}).map_err(|e| __ak0_tx.record_err(ak0_runtime::sqlite::map_rusqlite_err(e)))?"
        if ty.name == "Option":
            if ty.args[0].name == "Uuid" and codec is None:
                # NULL-only projections have no physical UUID representation to decode.
                return (f"match {val_expr} {{ rusqlite::types::ValueRef::Null => None, "
                        '_ => return Err(__ak0_tx.record_err(DbError::CorruptData("Expected SQL NULL".into()))) }')
            inner_dec = self._decode_sql_col_from_ref("__ak0_v", ty.args[0], codec)
            return f"match {val_expr} {{ rusqlite::types::ValueRef::Null => None, __ak0_v => Some({inner_dec}) }}"
        return self._decode_sql_col_from_ref(val_expr, ty, codec)

    def _decode_sql_col_from_ref(self, ref_expr: str, ty: TypeRef, codec: str | None) -> str:
        if codec in ("decimal96_text", "text_enum"):
            return f"ak0_compat::sqlite_codecs::decode_{codec}({ref_expr}).map_err(|e| __ak0_tx.record_err(e.into()))?"
        if ty.name == "decimal96":
            return f"__ak0_decode_decimal({ref_expr}).map_err(|e| __ak0_tx.record_err(e))?"
        if ty.name == "Uuid":
            return f"ak0_compat::sqlite_codecs::decode_{codec}({ref_expr}).map_err(|e| __ak0_tx.record_err(e.into()))?"
        if codec == "utc_ticks_text_trimmed" or ty.name == "Instant":
            return f"ak0_compat::sqlite_codecs::decode_utc_ticks_text_trimmed({ref_expr}).map_err(|e| __ak0_tx.record_err(e.into()))?"
        if codec == "sqlite_bool_int" or ty.name == "bool":
            return f"ak0_compat::sqlite_codecs::decode_sqlite_bool_int({ref_expr}).map_err(|e| __ak0_tx.record_err(e.into()))?"
        if ty.name == "i64":
            return f"ak0_compat::sqlite_codecs::decode_i64({ref_expr}).map_err(|e| __ak0_tx.record_err(e.into()))?"
        if ty.name == "string":
            return f"ak0_compat::sqlite_codecs::decode_string({ref_expr}).map_err(|e| __ak0_tx.record_err(e.into()))?"
        if ty.name == "Date":
            return f"ak0_compat::sqlite_codecs::decode_date_iso({ref_expr}).map_err(|e| __ak0_tx.record_err(e.into()))?"
        if ty.name == "Bytes":
            return f"ak0_compat::sqlite_codecs::decode_bytes({ref_expr}).map_err(|e| __ak0_tx.record_err(e.into()))?"
        raise Diagnostic("UNSUPPORTED_SQL_COL", f"Cannot decode SQL column of type '{ty}'", language=LANGUAGE_V3)

    def _emit_query(self, q: QueryDecl) -> str:
        csql = self.prog.checked_sql[q.name.text]
        qname = _rident(q.name.text)
        params_sig = ["__ak0_tx: &TxContext<'_>"] + [f"{_rident(p.name.text)}: {_rust_type(p.ty)}" for p in q.params]
        ret_ty = _rust_type(q.ret.expr_type())
        out = [
            f"fn query_{qname}({', '.join(params_sig)}) -> {ret_ty} {{",
            f"    __ak0_tx.check_before_query({_rstr(q.name.text)})?;",
            f"    let __ak0_sql = {_rstr(csql.executable_sql)};",
            "    let mut __ak0_stmt = __ak0_tx.conn().prepare(__ak0_sql).map_err(|e| __ak0_tx.record_err(ak0_runtime::sqlite::map_rusqlite_err(e)))?;",
        ]
        bind_vars: list[tuple[str, str]] = []
        if q.scope == "admin":
            out.insert(1, '    if !__ak0_tx.principal().is_some_and(|p| p.is_admin()) { return Err(__ak0_tx.record_err(DbError::Cancelled)); }')
        if csql.uses_tenant_user:
            out.append("    let __ak0_tenant_uid = __ak0_tx.tenant_user()?;")
            t_enc = self._encode_sql_param("__ak0_tenant_uid", TypeRef("Uuid"), csql.param_codecs.get("tenant_user"))
            out.append(f"    let __ak0_p_tenant_user = {t_enc};")
            bind_vars.append((":tenant_user", "__ak0_p_tenant_user"))
        for idx, p in enumerate(q.params):
            pname = _rident(p.name.text)
            enc = self._encode_sql_param(pname, p.ty, csql.param_codecs.get(p.name.text))
            out.append(f"    let __ak0_p_{idx} = {enc};")
            bind_vars.append((f":{p.name.text}", f"__ak0_p_{idx}"))
        binds = ", ".join(f"({_rstr(k)}, &{v} as &dyn rusqlite::ToSql)" for k, v in bind_vars)
        out.append(f"    let __ak0_params: &[(&str, &dyn rusqlite::ToSql)] = &[{binds}];")

        if q.ret.kind == "affected_rows":
            out.append("    let __ak0_changed = __ak0_stmt.execute(__ak0_params).map_err(|e| __ak0_tx.record_err(ak0_runtime::sqlite::map_rusqlite_err(e)))? as i64;")
            out.append(f"    __ak0_tx.check_after_query({_rstr(q.name.text)})?;")
            out.append("    Ok(__ak0_changed)")
        elif q.ret.kind == "unit":
            out.append("    __ak0_stmt.execute(__ak0_params).map_err(|e| __ak0_tx.record_err(ak0_runtime::sqlite::map_rusqlite_err(e)))?;")
            out.append(f"    __ak0_tx.check_after_query({_rstr(q.name.text)})?;")
            out.append("    Ok(())")
        else:
            assert q.ret.inner is not None
            inner_ty = q.ret.inner
            row_dec = self._emit_row_decoder(q, inner_ty)
            out.append("    let mut __ak0_rows = __ak0_stmt.query(__ak0_params).map_err(|e| __ak0_tx.record_err(ak0_runtime::sqlite::map_rusqlite_err(e)))?;")
            out.append("    let mut __ak0_out_rows = Vec::new();")
            out.append("    while let Some(__ak0_row) = __ak0_rows.next().map_err(|e| __ak0_tx.record_err(ak0_runtime::sqlite::map_rusqlite_err(e)))? {")
            out.append(f"        __ak0_out_rows.push({row_dec});")
            out.append("    }")
            out.append(f"    __ak0_tx.check_after_query({_rstr(q.name.text)})?;")
            if q.ret.kind == "one":
                out.append("    if __ak0_out_rows.len() != 1 { return Err(__ak0_tx.record_err(DbError::CorruptData(format!(\"Expected 1 row, got {}\", __ak0_out_rows.len())))); }")
                out.append("    Ok(__ak0_out_rows.into_iter().next().unwrap())")
            elif q.ret.kind == "optional":
                out.append("    if __ak0_out_rows.len() > 1 { return Err(__ak0_tx.record_err(DbError::CorruptData(format!(\"Expected <=1 row, got {}\", __ak0_out_rows.len())))); }")
                out.append("    Ok(__ak0_out_rows.into_iter().next())")
            elif q.ret.kind == "many":
                out.append("    Ok(__ak0_out_rows)")
        out.append("}")
        return "\n".join(out)

    def _emit_row_decoder(self, q: QueryDecl, inner_ty: TypeRef) -> str:
        csql = self.prog.checked_sql[q.name.text]

        def col_codec_at(idx: int) -> str | None:
            if idx < len(csql.projected_columns):
                return csql.projected_columns[idx].codec
            return None

        if inner_ty.name in self.prog.structs:
            st = self.prog.structs[inner_ty.name]
            flds = ", ".join(
                f"{_rident(f.name.text)}: {self._decode_sql_col(i, f.ty, col_codec_at(i))}"
                for i, f in enumerate(st.fields)
            )
            return f"{_rident(st.name.text)} {{ {flds} }}"
        return self._decode_sql_col(0, inner_ty, col_codec_at(0))

    def _emit_fn(self, fn: FnDecl) -> str:
        # Every pure function can be reached transitively from an importing guard.
        params_s = ", ".join(f"{_rident(p.name.text)}: {_rust_type(p.ty)}" for p in fn.params)
        vis = "pub " if fn.exported else ""
        ret = _rust_type(fn.ret_type)
        out = []
        for checked in (False, True):
            self._checked_fn = checked
            if checked:
                out.append(f"pub(crate) fn __ak0_checked_{fn.name.text}({params_s}) -> Result<{ret}, i32> {{")
            else:
                out.append(f"{vis}fn {_rident(fn.name.text)}({params_s}) -> {ret} {{")
            for req in fn.requires:
                cond = self._emit_expr(req, in_tx=False, tx_root=False, in_overflow=checked)
                out.append(f'    assert!({cond}, "AK0 precondition failed");')
            body = self._emit_block(fn.body, indent=1, in_tx=False, tx_root=False, in_overflow=checked)
            out.append(f"    Ok({{\n{body}\n    }})" if checked else body)
            out.append("}")
        self._checked_fn = False
        return "\n".join(out)

    def _needs_meta(self, h: HandlerDecl) -> bool:
        return bool(self.prog.handler_caps[h.name.text].effects & REQUEST_CAPS)

    def _emit_handler(self, h: HandlerDecl) -> str:
        hname = _rident(h.name.text)
        params_user = [f"{_rident(p.name.text)}: {_rust_type(p.ty)}" for p in h.params]
        if h.in_tx is not None:
            sig = ["__ak0_state: &Arc<AppState>", "__ak0_tx: &TxContext<'_>"] + params_user
            out = [f"fn handler_{hname}({', '.join(sig)}) -> {_rust_type(h.ret_type)} {{"]
            out.append(self._emit_block(h.body, indent=1, in_tx=True, tx_root=False))
            out.append("}")
            return "\n".join(out)
        else:
            sig = [
                "__ak0_state: Arc<AppState>",
                "__ak0_user: Option<AuthenticatedUser>",
                "__ak0_cancelled: Arc<AtomicBool>",
            ] + (["__ak0_meta: &ak0_runtime::host::RequestMeta"] if self._needs_meta(h) else []) + params_user
            out = [f"pub async fn handler_{hname}({', '.join(sig)}) -> {_rust_type(h.ret_type)} {{"]
            out.append(self._emit_block(h.body, indent=1, in_tx=False, tx_root=False))
            out.append("}")
            return "\n".join(out)

    def _emit_block(self, blk: Block, *, indent: int, in_tx: bool, tx_root: bool, in_overflow: bool = False) -> str:
        pad = "    " * indent
        lines: list[str] = []
        for s in blk.stmts:
            if s.kind == "let":
                assert s.name is not None and s.expr is not None
                ty_ann = f": {_rust_type(s.ty)}" if s.ty is not None else ""
                lines.append(
                    f"{pad}let {_rident(s.name.text)}{ty_ann} = {self._emit_expr(s.expr, in_tx=in_tx, tx_root=False, in_overflow=in_overflow)};"
                )
            elif s.kind == "do":
                assert s.expr is not None
                lines.append(
                    f"{pad}let () = {self._emit_expr(s.expr, in_tx=in_tx, tx_root=False, in_overflow=in_overflow)};"
                )
            elif s.kind == "do_for":
                assert s.iter_var is not None and s.iter_expr is not None and s.body is not None
                lines.append(
                    f"{pad}for {_rident(s.iter_var.text)} in ({self._emit_expr(s.iter_expr, in_tx=in_tx, tx_root=False, in_overflow=in_overflow)}).into_iter() {{"
                )
                lines.append(self._emit_block(s.body, indent=indent + 1, in_tx=in_tx, tx_root=False, in_overflow=in_overflow))
                lines.append(f"{pad}}}")
        tail_s = self._emit_expr(blk.tail, in_tx=in_tx, tx_root=False, in_overflow=in_overflow)
        tail_ty = self.prog.expr_types.get(id(blk.tail))
        if tx_root:
            if tail_ty is not None and tail_ty.name == "Never":
                lines.append(f"{pad}{tail_s}")
            else:
                lines.append(f"{pad}({tail_s}).map(TxOutcome::Commit)")
        else:
            lines.append(f"{pad}{tail_s}")
        return "\n".join(lines)

    def _emit_pattern(self, pat: Pattern, *, is_top_str: bool, guards: list[str]) -> str:
        if pat.kind == "wildcard":
            return "_"
        if pat.kind == "bind":
            return _rident(pat.token.text)
        if pat.kind == "bool":
            return pat.token.text
        if pat.kind == "int":
            val = pat.value if isinstance(pat.value, int) else int(pat.token.text)
            return f"{val}_i64"
        if pat.kind == "string":
            sval = pat.value if isinstance(pat.value, str) else pat.token.text
            if is_top_str:
                return _rstr(sval)
            # Nested string literal pattern inside ADT (e.g. Option::Some("foo")): bind ref & guard!
            gv = self._fresh_pat_var()
            guards.append(f"{gv}.as_str() == {_rstr(sval)}")
            return f"ref {gv}"
        if pat.kind == "variant":
            assert pat.type_name is not None and pat.variant_name is not None
            tname = pat.type_name.text
            vname = pat.variant_name.text
            prefix = {
                "Option": "Option",
                "Result": "Result",
                "TimeError": "TimeError",
                "JsonErrorKind": "JsonErrorKind",
                "BodyDecodeError": "BodyDecodeError",
                "DbError": "DbError",
                "HttpResponse": "HttpResponse",
            }.get(tname, _rident(tname))
            if pat.args:
                subs = ", ".join(self._emit_pattern(a, is_top_str=False, guards=guards) for a in pat.args)
                return f"{prefix}::{_rident(vname)}({subs})"
            return f"{prefix}::{_rident(vname)}"
        raise AssertionError(f"Unknown pattern {pat.kind}")

    def _place(self, expr: Expr) -> str | None:
        # Read-only projections can borrow immutable locals. Cloning the
        # entire container on every indexed read makes nested loops cubic.
        if expr.kind == "var":
            return _rident(expr.names[0].text)
        if expr.kind == "field":
            base = self._place(expr.args[0])
            if base is not None:
                return f"{base}.{_rident(expr.names[0].text)}"
        return None

    def _emit_expr(self, expr: Expr, *, in_tx: bool, tx_root: bool, in_overflow: bool = False) -> str:
        k = expr.kind
        ety = self.prog.expr_types.get(id(expr))
        if k == "int":
            return f"{expr.value}_i64"
        if k == "dec":
            from ak_syntax import decimal_parts

            lo, mid, hi, flags = decimal_parts(expr.token)
            return f"crate::decimal96::Dec96::from_parts({lo}u32, {mid}u32, {hi}u32, {flags}u32)"
        if k == "str":
            assert isinstance(expr.value, str)
            return f"{_rstr(expr.value)}.to_string()"
        if k == "bool":
            return "true" if expr.value else "false"
        if k == "unit":
            return "()"
        if k == "var":
            return f"({_rident(expr.names[0].text)}).clone()"
        if k == "list":
            items = ", ".join(self._emit_expr(a, in_tx=in_tx, tx_root=False, in_overflow=in_overflow) for a in expr.args)
            return f"vec![{items}]"
        if k == "unary":
            if expr.op == "-" and expr.args[0].kind == "int":
                return f"{-expr.args[0].value}_i64"
            sub = self._emit_expr(expr.args[0], in_tx=in_tx, tx_root=False, in_overflow=in_overflow)
            if expr.op == "!":
                return f"(!({sub}))"
            sub_ty = self.prog.expr_types.get(id(expr.args[0]))
            if sub_ty is not None and sub_ty.name == "decimal96":
                if in_overflow:
                    return self._checked_value(f"crate::decimal96::sub(crate::decimal96::from_i64(0), {sub})")
                return f"crate::decimal96::sub(crate::decimal96::from_i64(0), {sub}).expect(\"decimal96 neg\")"
            if in_overflow:
                return self._checked_value(f"({sub}).checked_neg().ok_or(4i32)")
            return f"({sub}).wrapping_neg()"
        if k == "binop":
            l = self._emit_expr(expr.args[0], in_tx=in_tx, tx_root=False, in_overflow=in_overflow)
            r = self._emit_expr(expr.args[1], in_tx=in_tx, tx_root=False, in_overflow=in_overflow)
            op = expr.op
            assert op is not None
            lty = self.prog.expr_types.get(id(expr.args[0]))
            if lty is not None and lty.name == "Option" and lty.args[0].name == "decimal96":
                # Dec96's derived Eq compares bits, not numerical values (1 vs 1.0).
                cmp = "crate::decimal96::cmp(__ak0_l, __ak0_r)"
                value = self._checked_value(cmp) if in_overflow else f'{cmp}.expect("decimal96 cmp")'
                eq = (f"(match ({l}, {r}) {{ (None, None) => true, "
                      f"(Some(__ak0_l), Some(__ak0_r)) => ({value}) == 0, _ => false }})")
                return eq if op == "==" else f"(!{eq})"
            if lty is not None and lty.name == "decimal96":
                if op in ("==", "!=", "<", "<=", ">", ">="):
                    cmp_call = (
                        self._checked_value(f"crate::decimal96::cmp({l}, {r})")
                        if in_overflow
                        else f"crate::decimal96::cmp({l}, {r}).expect(\"decimal96 cmp\")"
                    )
                    return f"(({cmp_call}) {op} 0)"
                fn_map = {"+": "add", "-": "sub", "*": "mul", "/": "div"}
                dfn = fn_map[op]
                if in_overflow:
                    return self._checked_value(f"crate::decimal96::{dfn}({l}, {r})")
                return f"crate::decimal96::{dfn}({l}, {r}).expect(\"decimal96 {dfn}\")"
            if op in ("&&", "||", "==", "!=", "<", "<=", ">", ">="):
                return f"(({l}) {op} ({r}))"
            if in_overflow:
                method = {"+": "add", "-": "sub", "*": "mul", "/": "div", "%": "rem"}[op]
                status = 5 if op in ("/", "%") else 4
                return self._checked_value(f"({l}).checked_{method}({r}).ok_or({status}i32)")
            if op == "+":
                return f"({l}).wrapping_add({r})"
            if op == "-":
                return f"({l}).wrapping_sub({r})"
            if op == "*":
                return f"({l}).wrapping_mul({r})"
            if op == "/":
                return f"({l}).checked_div({r}).expect(\"i64 div\")"
            if op == "%":
                return f"({l}).checked_rem({r}).expect(\"i64 rem\")"
        if k == "field":
            place = self._place(expr)
            if place is not None:
                return f"({place}).clone()"
            base = self._emit_expr(expr.args[0], in_tx=in_tx, tx_root=False, in_overflow=in_overflow)
            return f"({base}).{_rident(expr.names[0].text)}.clone()"
        if k == "try_op":
            inner = self._emit_expr(expr.args[0], in_tx=in_tx, tx_root=False, in_overflow=in_overflow)
            if self._checked_fn:
                return (f"(match {inner} {{ Ok(__ak0_v) => __ak0_v, "
                        "Err(__ak0_e) => return Ok(Err(__ak0_e)) })")
            return f"({inner})?"
        if k == "struct_lit":
            sname = _rident(expr.names[0].text)
            flds = ", ".join(
                f"{_rident(fn.text)}: {self._emit_expr(fv, in_tx=in_tx, tx_root=False, in_overflow=in_overflow)}"
                for fn, fv in expr.fields
            )
            return f"{sname} {{ {flds} }}"
        if k == "variant":
            tname = expr.names[0].text
            vname = expr.names[1].text
            prefix = {
                "Option": "Option",
                "Result": "Result",
                "TimeError": "TimeError",
                "JsonErrorKind": "JsonErrorKind",
                "BodyDecodeError": "BodyDecodeError",
                "DbError": "DbError",
                "HttpResponse": "HttpResponse",
            }.get(tname, _rident(tname))
            if expr.args:
                args_s = ", ".join(self._emit_expr(a, in_tx=in_tx, tx_root=False, in_overflow=in_overflow) for a in expr.args)
                return f"{prefix}::{_rident(vname)}({args_s})"
            return f"{prefix}::{_rident(vname)}"
        if k == "mod_call":
            mname_raw = expr.names[0].text
            fname_raw = expr.names[1].text
            mname = _rident(mname_raw)
            fname = _rident(fname_raw)
            args_s = ", ".join(self._emit_expr(a, in_tx=in_tx, tx_root=False, in_overflow=in_overflow) for a in expr.args)
            imp = self.prog.imports.get(mname_raw)
            if in_overflow:
                prefix = "__try_" if imp is not None and imp.is_v2_core else "__ak0_checked_"
                return self._checked_value(f"{mname}::{prefix}{fname_raw}({args_s})")
            return f"{mname}::{fname}({args_s})"
        if k == "call":
            return self._emit_call(expr, in_tx=in_tx, in_overflow=in_overflow)
        if k == "if":
            cond = self._emit_expr(expr.args[0], in_tx=in_tx, tx_root=False, in_overflow=in_overflow)
            b1 = self._emit_block(expr.blocks[0], indent=2, in_tx=in_tx, tx_root=False, in_overflow=in_overflow)
            b2 = self._emit_block(expr.blocks[1], indent=2, in_tx=in_tx, tx_root=False, in_overflow=in_overflow)
            return f"(if {cond} {{\n{b1}\n    }} else {{\n{b2}\n    }})"
        if k == "match":
            scrut = self._emit_expr(expr.args[0], in_tx=in_tx, tx_root=False, in_overflow=in_overflow)
            scrut_ty = self.prog.expr_types.get(id(expr.args[0]))
            is_str_scrut = scrut_ty is not None and scrut_ty.name == "string"
            scrut_code = f"({scrut}).as_str()" if is_str_scrut else scrut
            arms_s = []
            for arm in expr.arms:
                guards: list[str] = []
                pat_s = self._emit_pattern(arm.pattern, is_top_str=is_str_scrut, guards=guards)
                guard_s = f" if {' && '.join(guards)}" if guards else ""
                if isinstance(arm.body, Block):
                    bcode = self._emit_block(arm.body, indent=3, in_tx=in_tx, tx_root=False, in_overflow=in_overflow)
                    arms_s.append(f"        {pat_s}{guard_s} => {{\n{bcode}\n        }},")
                else:
                    ecode = self._emit_expr(arm.body, in_tx=in_tx, tx_root=False, in_overflow=in_overflow)
                    arms_s.append(f"        {pat_s}{guard_s} => {ecode},")
            return f"(match {scrut_code} {{\n" + "\n".join(arms_s) + "\n    })"
        if k == "for":
            assert expr.iter_var is not None
            ivar = _rident(expr.iter_var.text)
            xs = self._emit_expr(expr.args[0], in_tx=in_tx, tx_root=False, in_overflow=in_overflow)
            if expr.fold_var is not None:
                fvar = _rident(expr.fold_var.text)
                init = self._emit_expr(expr.args[1], in_tx=in_tx, tx_root=False, in_overflow=in_overflow)
                bcode = self._emit_block(expr.blocks[0], indent=3, in_tx=in_tx, tx_root=False, in_overflow=in_overflow)
                return (
                    f"{{\n"
                    f"        let __ak0_iter = {xs};\n"
                    f"        let mut {fvar} = {init};\n"
                    f"        for {ivar} in __ak0_iter.into_iter() {{\n"
                    f"            {fvar} = {{\n{bcode}\n            }};\n"
                    f"        }}\n"
                    f"        {fvar}\n"
                    f"    }}"
                )
            bcode = self._emit_block(expr.blocks[0], indent=3, in_tx=in_tx, tx_root=False, in_overflow=in_overflow)
            return (
                f"{{\n"
                f"        let __ak0_src = {xs};\n"
                f"        let mut __ak0_out = Vec::with_capacity(__ak0_src.len());\n"
                f"        for {ivar} in __ak0_src.into_iter() {{\n"
                f"            __ak0_out.push({{\n{bcode}\n            }});\n"
                f"        }}\n"
                f"        __ak0_out\n"
                f"    }}"
            )
        if k == "transaction":
            assert expr.tx_mode in ("read", "write")
            # Pre-clone all free outer variables BEFORE moving into the worker closure so outer locals stay usable!
            free: set[str] = set()
            _free_vars_block(expr.blocks[0], set(), free)
            non_locals = (
                set(self.prog.functions.keys())
                | set(self.prog.queries.keys())
                | set(self.prog.handlers.keys())
                | set(self.prog.imports.keys())
                | {"to_even", "away_from_zero"}
            )
            captures = sorted(free - non_locals)
            clone_lines = "".join(f"        let {_rident(v)} = ({_rident(v)}).clone();\n" for v in captures)
            body_code = self._emit_block(expr.blocks[0], indent=2, in_tx=True, tx_root=True, in_overflow=False)
            runner = "run_write_tx" if expr.tx_mode == "write" else "run_read_tx"
            return (
                f"{{\n"
                f"        let __ak0_tx_state = Arc::clone(&__ak0_state);\n"
                f"        let __ak0_tx_cancelled = Arc::clone(&__ak0_cancelled);\n"
                f"{clone_lines}"
                f"        __ak0_state.db.{runner}(__ak0_user, __ak0_tx_cancelled, move |__ak0_tx| {{\n"
                f"            let __ak0_state = &__ak0_tx_state;\n"
                f"{body_code}\n"
                f"        }}).await\n"
                f"    }}"
            )
        if k == "rollback":
            inner = self._emit_expr(expr.args[0], in_tx=True, tx_root=False, in_overflow=False)
            return f"return Ok(TxOutcome::Rollback({inner}))"
        if k == "try_overflow":
            label = f"__ak0_guard_{len(self._overflow_labels)}"
            self._overflow_labels.append(label)
            b1 = self._emit_block(expr.blocks[0], indent=3, in_tx=False, tx_root=False, in_overflow=True)
            self._overflow_labels.pop()
            b2 = self._emit_block(expr.blocks[1], indent=3, in_tx=False, tx_root=False, in_overflow=in_overflow)
            rty = _rust_type(ety) if ety is not None else "_"
            return (
                f"(match ('{label}: {{\n"
                f"        Ok::<{rty}, i32>({{\n{b1}\n        }})\n"
                f"    }}) {{\n"
                f"        Ok(__ak0_v) => __ak0_v,\n"
                f"        Err(_) => {{\n{b2}\n        }},\n"
                f"    }})"
            )
        raise AssertionError(f"Unhandled expr kind {k}")

    def _emit_call(self, expr: Expr, *, in_tx: bool, in_overflow: bool = False) -> str:
        name = expr.names[0].text
        if name == "round":
            a0 = self._emit_expr(expr.args[0], in_tx=in_tx, tx_root=False, in_overflow=in_overflow)
            a1 = self._emit_expr(expr.args[1], in_tx=in_tx, tx_root=False, in_overflow=in_overflow)
            mode = (
                "crate::decimal96::ROUND_TO_EVEN"
                if expr.args[2].names[0].text == "to_even"
                else "crate::decimal96::ROUND_AWAY_FROM_ZERO"
            )
            if in_overflow:
                return self._checked_value(f"crate::decimal96::round({a0}, {a1}, {mode})")
            return f"crate::decimal96::round({a0}, {a1}, {mode}).expect(\"decimal96 round\")"

        args_e = [self._emit_expr(a, in_tx=in_tx, tx_root=False, in_overflow=in_overflow) for a in expr.args]

        if name == "decimal_from_i64":
            return f"crate::decimal96::from_i64({args_e[0]})"
        if name == "has_max_decimals":
            if in_overflow:
                return self._checked_value(f"crate::decimal96::has_max_decimals({args_e[0]}, {args_e[1]})")
            return f"crate::decimal96::has_max_decimals({args_e[0]}, {args_e[1]}).expect(\"decimal96 has_max_decimals\")"

        if name in self.prog.functions:
            if in_overflow:
                return self._checked_value(f"__ak0_checked_{name}({', '.join(args_e)})")
            return f"{_rident(name)}({', '.join(args_e)})"
        if name in self.prog.queries:
            qname = _rident(name)
            if in_tx:
                return f"query_{qname}(__ak0_tx, {', '.join(args_e)})" if args_e else f"query_{qname}(__ak0_tx)"
            # Standalone read query outside explicit transaction: evaluate args BEFORE moving into closure
            arg_lets = "".join(f"let __ak0_qa_{i} = {ae}; " for i, ae in enumerate(args_e))
            arg_refs = ", ".join(["__ak0_tx"] + [f"__ak0_qa_{i}" for i in range(len(args_e))])
            return (
                f"{{ {arg_lets}__ak0_state.db.run_read_tx(__ak0_user, Arc::clone(&__ak0_cancelled), move |__ak0_tx| Ok(TxOutcome::Commit(query_{qname}({arg_refs})?))).await }}"
            )
        if name in self.prog.handlers:
            h = self.prog.handlers[name]
            hname = _rident(name)
            if h.in_tx is not None:
                cargs = ", ".join(["__ak0_state", "__ak0_tx"] + args_e)
                return f"handler_{hname}({cargs})"
            meta = ["__ak0_meta"] if self._needs_meta(h) else []
            cargs = ", ".join(["Arc::clone(&__ak0_state)", "__ak0_user", "Arc::clone(&__ak0_cancelled)"] + meta + args_e)
            return f"handler_{hname}({cargs}).await"

        if name == "clock_utc_now":
            return "__ak0_state.clock.utc_now()"
        if name == "clock_local_today":
            return "__ak0_state.clock.local_today()"
        if name in ("config_string", "config_int"):
            method = "integer" if name == "config_int" else "string"
            return f"__ak0_state.config.{method}(&({args_e[0]}), {args_e[1]})"
        if name == "upstream_enabled":
            return f"__ak0_state.config.upstream_enabled(&({args_e[0]}))"
        if name == "bearer_enabled":
            return "__ak0_state.config.bearer_enabled()"
        if name == "credential_active":
            return "ak0_runtime::bearer::active(&__ak0_state.db, __ak0_user, session_reader()).await"
        if name in ("request_header", "request_accepts"):
            return f"__ak0_meta.{name[8:]}(&({args_e[0]}))"
        if name == "request_body":
            return "__ak0_meta.read_body(&__ak0_state.config).await"
        if name == "multipart_file":
            return f"__ak0_meta.file(&__ak0_state.config, &({args_e[0]}), {args_e[1]}).await"
        if name in ("http_request", "http_probe"):
            borrowed = 3 if name == "http_request" else 2
            args = [f"&({a})" if i < borrowed else a for i, a in enumerate(args_e)]
            return f"__ak0_state.config.{name}({', '.join(args)}).await"
        if name == "uuid_new_v4":
            return "ak0_runtime::builtins::uuid_new_v4()"
        if name in ("auth_current_user", "caller_is_admin"):
            user = "__ak0_tx.principal()" if in_tx else "__ak0_user"
            return user + (".map(|p| p.user_id())" if name == "auth_current_user" else ".is_some_and(|p| p.is_admin())")
        if name == "config_flag":
            return f"__ak0_state.config.flag(&({args_e[0]}), {args_e[1]})"
        if name == "config_api_version":
            return f"__ak0_state.config.api_version({args_e[0]})"
        if name == "database_available":
            return "ak0_runtime::host::database_available(&__ak0_state.db).await"
        if name == "client_ip":
            return "__ak0_meta.client_ip.clone()"
        if name in ("password_hash_pbkdf2", "password_verify_pbkdf2"):
            method = "hash" if name == "password_hash_pbkdf2" else "verify"
            return f'__ak0_state.config.passwords().expect("password policy disabled").{method}({", ".join(args_e)}).await'
        if name == "http_header":
            return f"({args_e[0]}).with_header({args_e[1]}, {args_e[2]})"
        if name in ("session_issue_cookie", "session_clear_cookie"):
            claims = f"Some(({args_e[1]}, {args_e[2]}))" if name == "session_issue_cookie" else "None"
            return f"ak0_runtime::session::set_cookie(__ak0_state.auth.as_ref(), __ak0_meta.secure, {args_e[0]}, {claims})"
        if name == "rate_limit_check":
            return f"__ak0_meta.reserve(&__ak0_state.config, &({args_e[0]}), &({args_e[1]}))"
        if name in ("rate_limit_record_failure", "rate_limit_reset"):
            return "__ak0_meta.finish(true)" if name == "rate_limit_reset" else "__ak0_meta.finish(false)"
        if name == "option_is_some":
            return f"({args_e[0]}).is_some()"
        if name == "option_or":
            return f"({args_e[0]}).unwrap_or({args_e[1]})"
        if name == "str_slice":
            return f"ak0_runtime::builtins::str_slice(&({args_e[0]}), {args_e[1]}, {args_e[2]})"
        if name == "decimal_to_string":
            return f"ak0_compat::decimal_to_string({args_e[0]})"
        if name == "decimal_parse":
            return f"ak0_compat::decimal_parse(&({args_e[0]}))"
        if name == "instant_to_string":
            return f"({args_e[0]}).format_rfc3339_utc()"
        if name in ("json_null", "date_shift"):
            return f"ak0_runtime::builtins::{name}({', '.join(args_e)})"
        if name in ("json_field", "json_unique_keys", "json_is_number", "json_is_null", "str_len",
                    "base64_encode", "bytes_utf8", "bytes_match_hex", "str_take_utf16"):
            args_e[0] = self._place(expr.args[0]) or args_e[0]
            args = [a if i == 1 and name != 'json_field' else f"&({a})" for i, a in enumerate(args_e)]
            return f"ak0_runtime::builtins::{name}({', '.join(args)})"
        if name in ("str_trim", "str_to_lower", "str_collapse_whitespace", "str_replace", "str_utf16_len",
                    "str_ascii_digits", "str_to_upper", "str_has_control", "int32_parse", "int64_parse", "date_parse_iso"):
            return f"ak0_runtime::builtins::{name}({', '.join(f'&({a})' for a in args_e)})"
        if name in ("date_day_number", "date_to_iso", "uuid_to_string"):
            return f"ak0_runtime::builtins::{name}({args_e[0]})"
        if name in ("str_index_of_ci", "str_starts_with", "str_ends_with", "str_contains", "str_concat"):
            return f"{name}(&({args_e[0]}), &({args_e[1]}))"
        if name == "str_slice_from":
            return f"str_slice_from(&({args_e[0]}), {args_e[1]})"
        if name in ("i64_to_string", "uuid_is_empty", "instant_to_ticks", "instant_from_ticks"):
            return f"{name}({args_e[0]})"
        if name == "uuid_parse_d":
            return f"uuid_parse_d(&({args_e[0]}))"
        if name in ("list_len", "list_indices", "list_get", "list_push", "map_values", "map_is_empty",
                    "map_get", "map_contains", "map_set", "map_append_list"):
            args_e[0] = self._place(expr.args[0]) or args_e[0]
        if name in ("list_len", "list_indices", "map_values", "map_is_empty"):
            return f"ak0_runtime::builtins::{name}(&({args_e[0]}))"
        if name == "list_get":
            return f"ak0_runtime::builtins::list_get(&({args_e[0]}), {args_e[1]})"
        if name in ("list_concat", "list_sort_i64"):
            return f"ak0_runtime::builtins::{name}({', '.join(args_e)})"
        if name == "list_push":
            return f"list_push(&({args_e[0]}), {args_e[1]})"
        if name == "map_empty":
            return "map_empty()"
        if name in ("map_contains", "map_get"):
            return f"{name}(&({args_e[0]}), &({args_e[1]}))"
        if name == "map_set":
            return f"map_set(&({args_e[0]}), {args_e[1]}, {args_e[2]})"
        if name == "map_append_list":
            return f"map_append_list(&({args_e[0]}), {args_e[1]}, {args_e[2]})"
        if name in ("json_is_object", "json_as_string", "json_decode", "json_encode"):
            return f"{name}(&({args_e[0]}))"
        if name == "json_get_ci_first":
            return f"json_get_ci_first(&({args_e[0]}), &({args_e[1]}))"
        if name == "json_parse":
            return f"json_parse(&({args_e[0]}))"
        raise Diagnostic("EMIT_UNSUPPORTED", f"Unsupported call '{name}' in Rust emitter", expr.token, language=LANGUAGE_V3)

    def _emit_router(self) -> str:
        out: list[str] = []
        for r in self.prog.ast.routes:
            rname = _rident(r.name.text)
            h = self.prog.handlers[r.target_handler.text]
            hname = _rident(h.name.text)
            out.append(f"async fn route_{rname}(")
            out.append("    State(__ak0_state): State<Arc<AppState>>,")
            if r.path_params:
                if len(r.path_params) == 1:
                    out.append(f"    AxumPath(__ak0_raw_{_rident(r.path_params[0].name)}): AxumPath<String>,")
                else:
                    names = ", ".join(f"__ak0_raw_{_rident(p.name)}" for p in r.path_params)
                    tys = ", ".join("String" for _ in r.path_params)
                    out.append(f"    AxumPath(({names})): AxumPath<({tys})>,")
            out.append("    __ak0_req: Request,")
            out.append(") -> Response {")
            path_error = "route_not_found_with_policy(&__ak0_state.config.error_policy)"
            if r.on_path_error is not None:
                trace = "ak0_runtime::http::request_trace(__ak0_req.headers())" if r.trace_param else ""
                path_error = f"{_rident(r.on_path_error.text)}({trace}).into_response()"
            parsers = {"int": "parse_route_int32", "i64": "parse_route_i64", "Uuid": "parse_route_uuid",
                       "guid": "ak0_runtime::http::parse_route_guid"}
            for pp in r.path_params:
                pn = _rident(pp.name)
                if pp.constraint in parsers:
                    parser = parsers[pp.constraint]
                    out.append(f"    let {pn} = match {parser}(&__ak0_raw_{pn}) {{ Some(v) => v, None => return {path_error} }};")
                else:
                    out.append(f"    let {pn} = __ak0_raw_{pn};")

            if r.auth == "bearer":
                out.append("    let __ak0_user = ak0_runtime::host::bearer_principal(&__ak0_req);")
                out.append("    if __ak0_user.is_none() { return HttpResponse::Empty(404).into_response(); }")
            elif r.auth != "public":
                out.append("    let __ak0_user = ak0_runtime::host::principal(&__ak0_req, __ak0_state.auth.as_ref());")
                if r.auth in ("user", "admin"):
                    out.append("    if __ak0_user.is_none() { return unauthorized_response(); }")
            else:
                out.append("    let __ak0_user: Option<AuthenticatedUser> = None;")
            if self._needs_meta(h):
                out.append("    let __ak0_meta = ak0_runtime::host::RequestMeta::new(&__ak0_req);")

            if r.trace_param is not None:
                out.append(f"    let {_rident(r.trace_param.text)} = ak0_runtime::http::request_trace(__ak0_req.headers());")
            for p in r.query_params:
                out.append(f"    let {_rident(p.name.text)} = ak0_runtime::http::query_string(__ak0_req.uri().query(), {_rstr(p.name.text)});")

            if r.body_param is not None:
                assert r.body_type is not None
                bp = _rident(r.body_param.text)
                bty = _rust_type(r.body_type)
                out.append("    if !__ak0_state.config.accepts_body(&__ak0_req) { return HttpResponse::Empty(415).into_response(); }")
                out.append("    let __ak0_decoded = match to_bytes(__ak0_req.into_body(), __ak0_state.config.max_body_bytes).await {")
                out.append("        Ok(b) => decode_body_json(&b),")
                out.append('        Err(_) => Err(BodyDecodeError::Malformed(JsonError::new("$", JsonErrorKind::Syntax))),')
                out.append("    };")
                if r.on_body_error is None:
                    out.append(f"    let {bp}: {bty} = __ak0_decoded;")
                else:
                    err_fn = _rident(r.on_body_error.text)
                    trace_arg = f", {_rident(r.trace_param.text)}" if r.trace_param else ""
                    out.append(f"    let {bp}: {bty} = match __ak0_decoded {{")
                    out.append("        Ok(v) => v,")
                    out.append(f"        Err(e) => return {err_fn}(e{trace_arg}).into_response(),")
                    out.append("    };")

            if r.body_param is None and "http.request" in self.prog.handler_caps[h.name.text].effects:
                out.append("    __ak0_meta.capture(__ak0_req);")
            if r.auth == "admin":
                out.append("    if !__ak0_user.is_some_and(|u| u.is_admin()) { return HttpResponse::Empty(403).into_response(); }")
            if "crypto.password" in self.prog.handler_caps[h.name.text].effects:
                out.append("    if __ak0_state.config.passwords().is_none() { return HttpResponse::Empty(503).into_response(); }")
            out.append("    struct __Ak0CancelOnDrop(Arc<AtomicBool>);")
            out.append("    impl Drop for __Ak0CancelOnDrop { fn drop(&mut self) { self.0.store(true, Ordering::SeqCst); } }")
            out.append("    let __ak0_cancelled = Arc::new(AtomicBool::new(false));")
            out.append("    let __ak0_cancel_guard = __Ak0CancelOnDrop(Arc::clone(&__ak0_cancelled));")

            targs = ", ".join(
                ["Arc::clone(&__ak0_state)", "__ak0_user", "Arc::clone(&__ak0_cancelled)"]
                + (["&__ak0_meta"] if self._needs_meta(h) else [])
                + [self._emit_expr(a, in_tx=False, tx_root=False) for a in r.target_args]
            )
            if h.ret_type.name == "Result":
                out.append(f"    match handler_{hname}({targs}).await {{")
                out.append("        Ok(__ak0_resp) => __ak0_resp.into_response(),")
                out.append("        Err(_) => __ak0_state.config.internal_error(),")
                out.append("    }")
            else:
                out.append(f"    handler_{hname}({targs}).await.into_response()")
            out.append("}")
            out.append("")

        by_path: dict[str, list[RouteDecl]] = {}
        for r in self.prog.ast.routes:
            ap = normalize_axum_route_path(r.path)
            by_path.setdefault(ap, []).append(r)

        out.append("pub fn build_router(state: Arc<AppState>) -> Router {")
        out.append("    let config = state.config.clone();")
        out.append("    let app = Router::new()")
        method_fn = {"GET": "get", "POST": "post", "PUT": "put", "PATCH": "patch", "DELETE": "delete"}
        for ap, rlist in by_path.items():
            chain = f"{method_fn[rlist[0].method]}(route_{_rident(rlist[0].name.text)})"
            for extra in rlist[1:]:
                chain += f".{method_fn[extra.method]}(route_{_rident(extra.name.text)})"
            out.append(f"        .route({_rstr(ap)}, {chain})")
        out.append("        .fallback(move |req: Request| ak0_runtime::host::fallback(config.clone(), req))")
        out.append("        .with_state(state.clone());")
        out.append("    ak0_runtime::host::install(app, &state.config, state.auth.clone())")
        out.append("}")
        return "\n".join(out)


def _sanitize_crate_name(name: str) -> str:
    crate_name = re.sub(r"[^a-zA-Z0-9_]", "_", name).lower()
    if not crate_name or crate_name[0].isdigit():
        crate_name = "ak0_mod_" + crate_name
    return crate_name


def emit_rust_library(prog: CheckedProgram, output_dir: Path, *, name: str) -> dict:
    """Emit a standalone, compilable Rust library crate for profile core/data modules (enables real Rust tests)."""
    crate_name = _sanitize_crate_name(name)
    repo_root = Path(__file__).resolve().parent.parent
    runtime_v3_dir = (repo_root / "runtime_v3").resolve()
    compat_path = (runtime_v3_dir / "ak0_compat").as_posix()
    runtime_path = (runtime_v3_dir / "ak0_runtime").as_posix()

    output_dir.mkdir(parents=True, exist_ok=True)
    src_dir = output_dir / "src"
    src_dir.mkdir(parents=True, exist_ok=True)

    cargo_toml = f"""[package]
name = "{crate_name}"
version = "0.3.0"
edition = "2021"

[dependencies]
ak0_compat = {{ path = "{compat_path}" }}
ak0_runtime = {{ path = "{runtime_path}" }}
"""
    (output_dir / "Cargo.toml").write_text(cargo_toml, encoding="utf-8")

    emitter = _RustEmitter(prog, crate_name, include_service=False)
    (src_dir / "lib.rs").write_text(emitter.emit_lib_rs(), encoding="utf-8")

    return {
        "ok": True,
        "language": LANGUAGE_V3,
        "profile": prog.ast.profile,
        "target": "rust-lib",
        "crate_name": crate_name,
        "output": str(output_dir),
        "revision": prog.revision,
        "dependency_fingerprint": prog.dependency_fingerprint,
    }


def emit_rust_service(prog: CheckedProgram, output_dir: Path, *, name: str) -> dict:
    """Emit a standalone, compilable Rust Cargo crate implementing the AK0/0.3 service."""
    if prog.ast.profile != "service":
        raise Diagnostic("PROFILE_VIOLATION", "rust-service target requires profile service", language=LANGUAGE_V3)

    crate_name = _sanitize_crate_name(name)
    repo_root = Path(__file__).resolve().parent.parent
    runtime_v3_dir = (repo_root / "runtime_v3").resolve()
    compat_path = (runtime_v3_dir / "ak0_compat").as_posix()
    runtime_path = (runtime_v3_dir / "ak0_runtime").as_posix()

    output_dir.mkdir(parents=True, exist_ok=True)
    src_dir = output_dir / "src"
    src_dir.mkdir(parents=True, exist_ok=True)

    cargo_toml = f"""[package]
name = "{crate_name}"
version = "0.3.0"
edition = "2021"

[features]
default = []
test-auth = ["ak0_runtime/test-auth"]
fault-injection = ["ak0_runtime/fault-injection"]

[dependencies]
ak0_compat = {{ path = "{compat_path}" }}
ak0_runtime = {{ path = "{runtime_path}" }}
axum = "0.8"
rusqlite = {{ version = "0.35", features = ["bundled"] }}
tokio = {{ version = "1", features = ["rt-multi-thread", "macros", "net", "signal", "sync"] }}
"""
    (output_dir / "Cargo.toml").write_text(cargo_toml, encoding="utf-8")

    emitter = _RustEmitter(prog, crate_name, include_service=True)
    lib_rs = emitter.emit_lib_rs()
    (src_dir / "lib.rs").write_text(lib_rs, encoding="utf-8")

    main_rs = f"""//! Standalone native HTTP server executable generated from AK0/0.3 module `{name}`.

use std::sync::Arc;

use ak0_runtime::service_host::{{run_service, PreparedServer}};
use ak0_runtime::{{SqliteRuntime, SystemUtcClock}};
use {crate_name}::{{build_router, default_sqlite_config, session_reader, AppState}};

fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {{
    run_service("{crate_name}", || async {{
        let db_path = std::env::var("AK0_DB_PATH").unwrap_or_else(|_| "service.db".to_string());
        let bind_addr = std::env::var("AK0_BIND").unwrap_or_else(|_| "127.0.0.1:8080".to_string());
        let db = SqliteRuntime::open(default_sqlite_config(&db_path))?;

        #[cfg(feature = "test-auth")]
        let auth: Arc<dyn ak0_runtime::AuthProvider> =
            Arc::new(ak0_runtime::TestHeaderAuth::default());
        #[cfg(not(feature = "test-auth"))]
        let auth: Arc<dyn ak0_runtime::AuthProvider> =
            Arc::new(ak0_runtime::auth::DenyAllAuth);

        let (config, auth) =
            ak0_runtime::host::from_environment(db.clone(), session_reader(), auth)?;
        let state = Arc::new(AppState {{
            db,
            clock: Arc::new(SystemUtcClock),
            auth,
            config,
        }});
        let router = build_router(state);
        let listener = tokio::net::TcpListener::bind(&bind_addr).await?;
        Ok(PreparedServer {{
            listener,
            router,
            bind_addr,
        }})
    }})
}}
"""
    (src_dir / "main.rs").write_text(main_rs, encoding="utf-8")

    return {
        "ok": True,
        "language": LANGUAGE_V3,
        "profile": prog.ast.profile,
        "target": "rust-service",
        "crate_name": crate_name,
        "output": str(output_dir),
        "revision": prog.revision,
        "dependency_fingerprint": prog.dependency_fingerprint,
        "schema_verified": prog.schema_verified,
        "dqs_zero_verified": prog.dqs_zero_verified,
        "schema_fingerprint": prog.schema_fingerprint,
        "sqlite_version": prog.sqlite_version,
        "routes": [f"{r.method} {r.path}" for r in prog.ast.routes],
    }
