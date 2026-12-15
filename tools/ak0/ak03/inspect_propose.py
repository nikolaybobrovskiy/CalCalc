"""Decoupled semantic manifest, inspect --edit, and guarded propose-decls for AK0/0.3."""

from __future__ import annotations

import hashlib
import os
import sqlite3
import tempfile
from pathlib import Path

from ak_syntax import Diagnostic
from ak03.ast import LANGUAGE_V3, TypeRef
from ak03.checker import CapSet, CheckedProgram, check_source, wire_field_name
from ak03.parser import parse_block_fragment


def _transitive_used_caps(prog: CheckedProgram, handler_name: str) -> CapSet:
    seen: set[str] = set()
    acc = prog.handler_used_caps.get(handler_name, CapSet())

    def visit(name: str) -> None:
        nonlocal acc
        for callee in prog.direct_callees.get(name, ()):
            if callee in seen:
                continue
            seen.add(callee)
            if callee in prog.handlers:
                acc = acc.union(prog.handler_used_caps.get(callee, CapSet()))
                visit(callee)
            elif callee in prog.queries:
                q = prog.queries[callee]
                csql = prog.checked_sql[callee]
                acc = acc.union(CapSet.for_query(q, csql))

    visit(handler_name)
    return acc


def _transitive_txs(prog: CheckedProgram, handler_name: str) -> list[dict]:
    txs = list(prog.handler_txs.get(handler_name, []))
    seen: set[str] = set()

    def visit(name: str) -> None:
        for callee in prog.direct_callees.get(name, ()):
            if callee in seen:
                continue
            seen.add(callee)
            if callee in prog.handlers:
                txs.extend(prog.handler_txs.get(callee, []))
                visit(callee)

    visit(handler_name)
    return txs


def _collect_reachable_export_types(prog: CheckedProgram) -> dict:
    """Collect transitive nominal struct/enum layouts reachable from exported functions."""
    reachable: set[str] = set()

    def walk_ty(ty: TypeRef) -> None:
        if ty.name in prog.structs and ty.name not in reachable:
            reachable.add(ty.name)
            for f in prog.structs[ty.name].fields:
                walk_ty(f.ty)
        elif ty.name in prog.enums and ty.name not in reachable:
            reachable.add(ty.name)
            for v in prog.enums[ty.name].variants:
                for vf in v.fields:
                    walk_ty(vf.ty)
        for a in ty.args:
            walk_ty(a)

    for fn in prog.functions.values():
        if fn.exported:
            for p in fn.params:
                walk_ty(p.ty)
            walk_ty(fn.ret_type)

    out: dict[str, dict] = {}
    for name in sorted(reachable):
        if name in prog.structs:
            st = prog.structs[name]
            out[name] = {
                "kind": "struct",
                "fields": [{"name": f.name.text, "type": str(f.ty)} for f in st.fields],
            }
        elif name in prog.enums:
            ed = prog.enums[name]
            out[name] = {
                "kind": "enum",
                "variants": [
                    {
                        "name": v.name.text,
                        "fields": [{"name": vf.name.text, "type": str(vf.ty)} for vf in v.fields],
                    }
                    for v in ed.variants
                ],
            }
    return out


def manifest_v3(prog: CheckedProgram) -> dict:
    """Target-agnostic semantic + effect + ABI manifest for AK0/0.3."""
    structs_m = {}
    for name, st in prog.structs.items():
        structs_m[name] = {
            "json_attrs": list(st.json_attrs),
            "fields": [
                {
                    "name": f.name.text,
                    "wire_name": wire_field_name(f.name.text, f.json_name, st.json_attrs),
                    "type": str(f.ty),
                    **({"decode": f.json_decode} if f.json_decode else {}),
                }
                for f in st.fields
            ],
        }

    enums_m = {}
    for name, ed in prog.enums.items():
        enums_m[name] = {
            "json_attrs": list(ed.json_attrs),
            "variants": [
                {
                    "name": v.name.text,
                    "fields": [{"name": vf.name.text, "type": str(vf.ty)} for vf in v.fields],
                }
                for v in ed.variants
            ],
        }

    exports_m = {}
    for name, fn in prog.functions.items():
        if fn.exported:
            exports_m[name] = {
                "params": [{"name": p.name.text, "type": str(p.ty)} for p in fn.params],
                "ret": str(fn.ret_type),
            }

    schemas_m = {}
    for sname, sc in prog.schemas.items():
        schemas_m[sname] = {
            "dialect": sc.dialect,
            "tables": {
                t.name.text: {
                    "scope": t.scope,
                    "tenant_col": t.tenant_col.text if t.tenant_col else None,
                    **({"identity": [field.text for field in t.identity]} if t.identity else {}),
                    "pk": list(t.pk_columns),
                    "triggers": [tr.text for tr in t.triggers],
                    "columns": [
                        {
                            "name": c.name.text,
                            "type": str(c.ty),
                            "codec": c.codec,
                            "pk": c.is_pk,
                            "unique": c.is_unique,
                        }
                        for c in t.columns
                    ],
                }
                for t in sc.tables
            },
        }

    queries_m = {}
    for qname, q in prog.queries.items():
        csql = prog.checked_sql[qname]
        queries_m[qname] = {
            "mode": q.mode,
            "schema": q.schema_name.text,
            "scope": q.scope,
            "params": [{"name": p.name.text, "type": str(p.ty), "codec": csql.param_codecs.get(p.name.text)} for p in q.params],
            "ret": str(q.ret.expr_type()),
            "read_tables": sorted(csql.read_tables),
            "write_tables": sorted(csql.write_tables),
        }

    handlers_m = {}
    for hname, h in prog.handlers.items():
        declared = prog.handler_caps[hname]
        direct_used = prog.handler_used_caps.get(hname, CapSet())
        tused = _transitive_used_caps(prog, hname)
        handlers_m[hname] = {
            "params": [{"name": p.name.text, "type": str(p.ty)} for p in h.params],
            "ret": str(h.ret_type),
            "in_transaction": h.in_tx,
            "capabilities": declared.to_list(),
            "declared_capabilities": declared.to_list(),
            "direct_used_capabilities": direct_used.to_list(),
            "transitive_capabilities": tused.to_list(),
            "transitive_used_capabilities": tused.to_list(),
            "tables_read": sorted(tused.db_read),
            "tables_written": sorted(tused.db_write),
            **({"http_upstreams": sorted(tused.http_client)} if tused.http_client else {}),
            "transactions": _transitive_txs(prog, hname),
        }

    routes_m = {}
    for rname, r in prog.routes.items():
        routes_m[rname] = {
            "method": r.method,
            "path": r.path,
            "auth": r.auth,
            "query_params": {p.name.text: str(p.ty) for p in r.query_params},
            "trace_param": r.trace_param.text if r.trace_param else None,
            **({"on_path_error": r.on_path_error.text} if r.on_path_error else {}),
            "body_type": str(r.body_type) if r.body_type else None,
            "on_body_error": r.on_body_error.text if r.on_body_error else None,
            "target_handler": r.target_handler.text,
        }

    return {
        "language": LANGUAGE_V3,
        "profile": prog.ast.profile,
        "revision": prog.revision,
        "dependency_fingerprint": prog.dependency_fingerprint,
        "schema_verified": prog.schema_verified,
        "dqs_zero_verified": prog.dqs_zero_verified,
        "schema_fingerprint": prog.schema_fingerprint,
        "sqlite_version": prog.sqlite_version,
        "imports": {name: mod.dependency_fingerprint for name, mod in sorted(prog.imports.items())},
        "structs": structs_m,
        "enums": enums_m,
        "exports": exports_m,
        "export_types": _collect_reachable_export_types(prog),
        "schemas": schemas_m,
        "queries": queries_m,
        "handlers": handlers_m,
        "routes": routes_m,
    }


def _decl_span(prog: CheckedProgram, name: str) -> tuple[str, tuple[int, int]] | None:
    for kind, dname, span in prog.ast.decl_order:
        if dname == name:
            return kind, span
    return None


def inspect_v3(prog: CheckedProgram, symbol: str, *, edit: bool = False) -> dict:
    found = _decl_span(prog, symbol)
    if found is None:
        raise Diagnostic("UNKNOWN_SYMBOL", f"Declaration '{symbol}' not found", language=LANGUAGE_V3, symbol=symbol)
    kind, (start, end) = found
    src_text = prog.ast.source[start:end]

    base = {
        "ok": True,
        "language": LANGUAGE_V3,
        "profile": prog.ast.profile,
        "revision": prog.revision,
        "dependency_fingerprint": prog.dependency_fingerprint,
        "schema_verified": prog.schema_verified,
        "kind": kind,
        "symbol": symbol,
    }

    if kind == "handler":
        h = prog.handlers[symbol]
        declared = prog.handler_caps[symbol]
        direct_used = prog.handler_used_caps.get(symbol, CapSet())
        tused = _transitive_used_caps(prog, symbol)
        all_tables = tused.db_read | tused.db_write
        tenant_tables: list[str] = []
        trusted_triggers: list[str] = []
        for sc in prog.schemas.values():
            for tbl in sc.tables:
                if tbl.name.text in all_tables:
                    if tbl.scope == "tenant":
                        tenant_tables.append(tbl.name.text)
                    trusted_triggers.extend(tr.text for tr in tbl.triggers)
        routes_for = [
            f"{r.name.text}: {r.method} {r.path} [auth({r.auth})]"
            for r in prog.routes.values()
            if r.target_handler.text == symbol
        ]
        sig_end = h.body_span[0]
        sig = prog.ast.source[start:sig_end].strip()
        body_inner = prog.ast.source[h.body_span[0] + 1 : h.body_span[1] - 1].strip()
        return {
            **base,
            "signature": sig,
            "body": body_inner,
            "in_transaction": h.in_tx,
            "capabilities": declared.to_list(),
            "declared_capabilities": declared.to_list(),
            "direct_used_capabilities": direct_used.to_list(),
            "transitive_capabilities": tused.to_list(),
            "transitive_used_capabilities": tused.to_list(),
            "tables_read": sorted(tused.db_read),
            "tables_written": sorted(tused.db_write),
            **({"http_upstreams": sorted(tused.http_client)} if tused.http_client else {}),
            "tenant_scoped_tables": sorted(set(tenant_tables)),
            "trusted_triggers": sorted(set(trusted_triggers)),
            "transactions": _transitive_txs(prog, symbol),
            "routes": routes_for,
            "interfaces": sorted(prog.direct_callees.get(symbol, set())),
            "types": sorted(prog.type_uses.get(symbol, set())),
        }

    if kind == "fn":
        fn = prog.functions[symbol]
        sig = prog.ast.source[start : fn.body_span[0]].strip()
        body_inner = prog.ast.source[fn.body_span[0] + 1 : fn.body_span[1] - 1].strip()
        return {
            **base,
            "exported": fn.exported,
            "signature": sig,
            "body": body_inner,
            "interfaces": sorted(prog.direct_callees.get(symbol, set())),
            "types": sorted(prog.type_uses.get(symbol, set())),
        }

    if kind == "query":
        q = prog.queries[symbol]
        csql = prog.checked_sql[symbol]
        return {
            **base,
            "source": src_text,
            "mode": q.mode,
            "scope": q.scope,
            "schema": q.schema_name.text,
            "tables_read": sorted(csql.read_tables),
            "tables_written": sorted(csql.write_tables),
            "param_codecs": csql.param_codecs,
        }

    return {
        **base,
        "source": src_text,
    }


def _dict_diff(old: dict, new: dict) -> dict:
    return {
        "added": sorted(k for k in new if k not in old),
        "removed": sorted(k for k in old if k not in new),
        "changed": sorted(k for k in old if k in new and old[k] != new[k]),
    }


def _json_struct_wire_shape(st: dict) -> dict:
    """Compare @json structs strictly by public wire shape (wire_name + type + json_attrs), ignoring internal field renames."""
    return {
        "json_attrs": sorted(st["json_attrs"]),
        "fields": [{"wire_name": f["wire_name"], "type": f["type"], "decode": f.get("decode")} for f in st["fields"]],
    }


def diff_v3(before: dict, after: dict) -> dict:
    # 1. Public ABI diff: routes, @json wire shapes, exported fns, and reachable nominal export types
    old_json_structs = {k: _json_struct_wire_shape(v) for k, v in before["structs"].items() if v["json_attrs"]}
    new_json_structs = {k: _json_struct_wire_shape(v) for k, v in after["structs"].items() if v["json_attrs"]}
    old_json_enums = {k: v for k, v in before["enums"].items() if v["json_attrs"]}
    new_json_enums = {k: v for k, v in after["enums"].items() if v["json_attrs"]}

    abi = {
        "routes": _dict_diff(before["routes"], after["routes"]),
        "json_structs": _dict_diff(old_json_structs, new_json_structs),
        "json_enums": _dict_diff(old_json_enums, new_json_enums),
        "exports": _dict_diff(before["exports"], after["exports"]),
        "export_types": _dict_diff(before.get("export_types", {}), after.get("export_types", {})),
    }

    # 2. Capability, transaction, & security diff
    cap_changes: list[dict] = []
    for hname, h_after in after["handlers"].items():
        if hname not in before["handlers"]:
            if (
                h_after["declared_capabilities"]
                or h_after["transitive_used_capabilities"]
                or h_after["transactions"]
            ):
                cap_changes.append(
                    {
                        "kind": "handler_added",
                        "symbol": hname,
                        "after": {
                            "declared_capabilities": h_after["declared_capabilities"],
                            "transitive_used_capabilities": h_after["transitive_used_capabilities"],
                            "transactions": h_after["transactions"],
                        },
                    }
                )
            continue
        h_before = before["handlers"][hname]
        if (
            h_before["declared_capabilities"] != h_after["declared_capabilities"]
            or h_before["transitive_used_capabilities"] != h_after["transitive_used_capabilities"]
            or h_before["in_transaction"] != h_after["in_transaction"]
            or h_before["transactions"] != h_after["transactions"]
        ):
            cap_changes.append(
                {
                    "kind": "handler_changed",
                    "symbol": hname,
                    "before": {
                        "declared_capabilities": h_before["declared_capabilities"],
                        "transitive_used_capabilities": h_before["transitive_used_capabilities"],
                        "in_transaction": h_before["in_transaction"],
                        "transactions": h_before["transactions"],
                    },
                    "after": {
                        "declared_capabilities": h_after["declared_capabilities"],
                        "transitive_used_capabilities": h_after["transitive_used_capabilities"],
                        "in_transaction": h_after["in_transaction"],
                        "transactions": h_after["transactions"],
                    },
                }
            )
    for rname, r_after in after["routes"].items():
        if rname in before["routes"] and before["routes"][rname]["auth"] != r_after["auth"]:
            cap_changes.append(
                {
                    "kind": "route_auth_changed",
                    "symbol": rname,
                    "before": before["routes"][rname]["auth"],
                    "after": r_after["auth"],
                }
            )
    for qname, q_after in after["queries"].items():
        if qname in before["queries"]:
            q_before = before["queries"][qname]
            if (
                q_before["scope"] != q_after["scope"]
                or q_before["read_tables"] != q_after["read_tables"]
                or q_before["write_tables"] != q_after["write_tables"]
            ):
                cap_changes.append(
                    {
                        "kind": "query_access_changed",
                        "symbol": qname,
                        "before": q_before,
                        "after": q_after,
                    }
                )

    # 3. Schema diff
    schema_diff = _dict_diff(before["schemas"], after["schemas"])

    return {
        "abi_diff": abi,
        "cap_changes": cap_changes,
        "schema_diff": schema_diff,
    }


def _abi_requires_override(abi_diff: dict) -> bool:
    for section in ("routes", "json_structs", "json_enums", "exports", "export_types"):
        if abi_diff[section]["removed"] or abi_diff[section]["changed"]:
            return True
    return False


def _schema_requires_override(schema_diff: dict) -> bool:
    return bool(schema_diff["added"] or schema_diff["removed"] or schema_diff["changed"])


def _enforce_guarded_diff(
    diffs: dict,
    *,
    allow_schema_change: bool,
    allow_cap_change: bool,
    allow_abi_change: bool,
) -> None:
    if _schema_requires_override(diffs["schema_diff"]) and not allow_schema_change:
        raise Diagnostic(
            "SCHEMA_CHANGE",
            "Schema modifications require --allow-schema-change",
            schema_diff=diffs["schema_diff"],
            language=LANGUAGE_V3,
        )
    if diffs["cap_changes"] and not allow_cap_change:
        raise Diagnostic(
            "CAP_CHANGE",
            "Capability, auth policy, query scope, or transaction changes require --allow-cap-change",
            cap_changes=diffs["cap_changes"],
            language=LANGUAGE_V3,
        )
    if _abi_requires_override(diffs["abi_diff"]) and not allow_abi_change:
        raise Diagnostic(
            "ABI_CHANGE",
            "Changing or removing public routes, @json types, or exports requires --allow-abi-change",
            abi_diff=diffs["abi_diff"],
            language=LANGUAGE_V3,
        )


def _check_db_snapshot(prog: CheckedProgram, db_path: Path | None, verifier_bin: Path | None,
                       search_paths: list[Path] | None, ddl_sql: str | None = None) -> None:
    if db_path is None and ddl_sql is None:
        if prog.schema_verified or prog.schema_fingerprint is not None:
            raise Diagnostic("STALE_REVISION", "Verified proposal requires the reference DB or DDL",
                             language=LANGUAGE_V3)
        return
    # Recheck the original declarations, not the candidate: a declaration edit
    # can intentionally change which tables participate in the fingerprint.
    try:
        fresh = check_source(prog.ast.source, search_paths=search_paths, db_path=db_path, ddl_sql=ddl_sql,
                             verifier_bin=verifier_bin, require_dqs_zero=prog.dqs_zero_verified)
    except (Diagnostic, sqlite3.Error, OSError) as exc:
        raise Diagnostic("STALE_REVISION", f"Cannot revalidate reference schema: {exc}", language=LANGUAGE_V3) from exc
    if (fresh.schema_fingerprint != prog.schema_fingerprint or
            fresh.dependency_fingerprint != prog.dependency_fingerprint):
        raise Diagnostic("STALE_REVISION", "Reference schema or dependencies changed", language=LANGUAGE_V3)


def _check_revision_and_deps(prog: CheckedProgram, revision: str | None, dependency_fingerprint: str | None) -> None:
    if prog.ast.profile == "service" and dependency_fingerprint is None:
        raise Diagnostic(
            "STALE_REVISION",
            "profile service proposals require --dependency-fingerprint from inspect/check",
            revision=prog.revision,
            dependency_fingerprint=prog.dependency_fingerprint,
            language=LANGUAGE_V3,
        )
    if revision != prog.revision or (
        dependency_fingerprint is not None and dependency_fingerprint != prog.dependency_fingerprint
    ):
        raise Diagnostic(
            "STALE_REVISION",
            "Inspect the current source/dependencies before editing",
            revision=prog.revision,
            dependency_fingerprint=prog.dependency_fingerprint,
            language=LANGUAGE_V3,
        )


def _parse_decl_snippet(profile: str, decls_text: str, existing_struct_names: set[str], existing_imports: set[str]) -> dict[str, str]:
    if not decls_text.strip():
        return {}
    prefix_lines = [f"profile {profile};"]
    for imp in sorted(existing_imports):
        prefix_lines.append(f"import {imp};")
    prefix = "\n".join(prefix_lines) + "\n"
    full = prefix + decls_text
    from ak03.parser import ParserV3

    p = ParserV3(full)
    p.struct_names.update(existing_struct_names)
    mod = p.parse_module()
    out: dict[str, str] = {}
    for _kind, dname, (s, e) in mod.decl_order:
        if dname in out:
            raise Diagnostic("DUPLICATE", f"Declaration '{dname}' appears more than once in proposal", language=LANGUAGE_V3)
        out[dname] = full[s:e]
    return out


def propose_body_v3(
    source_path: Path,
    prog: CheckedProgram,
    symbol: str,
    revision: str,
    new_body: str,
    output_path: Path,
    *,
    dependency_fingerprint: str | None = None,
    allow_cap_change: bool = False,
    search_paths: list[Path],
    ddl_sql: str | None = None,
    ddl_path: Path | None = None,
    db_path: Path | None = None,
    verifier_bin: Path | None = None,
) -> dict:
    _check_revision_and_deps(prog, revision, dependency_fingerprint)
    if symbol in prog.functions:
        start, end = prog.functions[symbol].body_span
    elif symbol in prog.handlers:
        start, end = prog.handlers[symbol].body_span
    else:
        raise Diagnostic("UNKNOWN_SYMBOL", f"Body propose requires a fn or handler, got '{symbol}'", language=LANGUAGE_V3)

    # Parse body strictly as a single Block fragment so no extra top-level declarations can be injected!
    parse_block_fragment(new_body, struct_names=set(prog.structs.keys()))

    src = prog.ast.source
    candidate_src = src[:start] + "{\n" + new_body.strip() + "\n}" + src[end:]
    _check_db_snapshot(prog, db_path, verifier_bin, search_paths, ddl_sql)
    candidate = check_source(
        candidate_src,
        search_paths=search_paths,
        ddl_sql=ddl_sql,
        db_path=db_path,
        verifier_bin=verifier_bin,
    )
    if [(k, n) for k, n, _ in candidate.ast.decl_order] != [(k, n) for k, n, _ in prog.ast.decl_order]:
        raise Diagnostic(
            "SYNTAX",
            "Body proposal cannot add, remove, or reorder top-level declarations",
            language=LANGUAGE_V3,
        )
    before_m = manifest_v3(prog)
    after_m = manifest_v3(candidate)
    diffs = diff_v3(before_m, after_m)
    _enforce_guarded_diff(
        diffs,
        allow_schema_change=False,
        allow_cap_change=allow_cap_change,
        allow_abi_change=False,
    )
    _publish_staged(
        source_path,
        prog.ast.source,
        candidate_src,
        output_path,
        prog=prog, db_path=db_path, verifier_bin=verifier_bin, search_paths=search_paths,
        dependency_files=prog.dependency_files,
        ddl_path=ddl_path,
        expected_ddl=ddl_sql,
    )
    return {
        "ok": True,
        "language": LANGUAGE_V3,
        "profile": candidate.ast.profile,
        "symbol": symbol,
        "revision": candidate.revision,
        "dependency_fingerprint": candidate.dependency_fingerprint,
        "based_on": prog.revision,
        "output": str(output_path),
    }


def propose_decls_v3(
    source_path: Path,
    prog: CheckedProgram,
    *,
    revision: str | None,
    dependency_fingerprint: str | None = None,
    decls_text: str | None,
    remove_names: list[str],
    allow_abi_change: bool,
    allow_cap_change: bool,
    allow_schema_change: bool,
    output_path: Path,
    search_paths: list[Path],
    ddl_sql: str | None = None,
    ddl_path: Path | None = None,
    db_path: Path | None = None,
    verifier_bin: Path | None = None,
) -> dict:
    _check_revision_and_deps(prog, revision, dependency_fingerprint)
    old_spans = {dname: span for _kind, dname, span in prog.ast.decl_order}
    replacements = _parse_decl_snippet(
        prog.ast.profile,
        decls_text or "",
        set(prog.structs.keys()),
        set(prog.imports.keys()),
    )
    removed = set(remove_names)
    if len(removed) != len(remove_names) or (removed & replacements.keys()):
        raise Diagnostic("DUPLICATE", "Each declaration may be edited only once", language=LANGUAGE_V3)
    missing = removed - old_spans.keys()
    if missing:
        raise Diagnostic("UNKNOWN_DECLARATION", "Cannot remove an unknown declaration", symbols=sorted(missing), language=LANGUAGE_V3)

    edits: list[tuple[int, int, str]] = []
    for dname, (s, e) in old_spans.items():
        if dname in removed:
            edits.append((s, e, ""))
        elif dname in replacements:
            edits.append((s, e, replacements[dname]))

    new_src = prog.ast.source
    for s, e, text in sorted(edits, key=lambda x: x[0], reverse=True):
        new_src = new_src[:s] + text + new_src[e:]

    additions = [text for dname, text in replacements.items() if dname not in old_spans]
    if additions:
        nl = "\r\n" if "\r\n" in new_src else "\n"
        if new_src and not new_src.endswith("\n"):
            new_src += nl
        new_src += nl + (nl + nl).join(additions) + nl

    # Full semantic (and optional SQLite) validation — flags NEVER bypass validation!
    _check_db_snapshot(prog, db_path, verifier_bin, search_paths, ddl_sql)
    candidate = check_source(
        new_src,
        search_paths=search_paths,
        ddl_sql=ddl_sql,
        db_path=db_path,
        verifier_bin=verifier_bin,
    )

    before_m = manifest_v3(prog)
    after_m = manifest_v3(candidate)
    diffs = diff_v3(before_m, after_m)
    _enforce_guarded_diff(
        diffs,
        allow_schema_change=allow_schema_change,
        allow_cap_change=allow_cap_change,
        allow_abi_change=allow_abi_change,
    )

    _publish_staged(
        source_path,
        prog.ast.source,
        new_src,
        output_path,
        prog=prog, db_path=db_path, verifier_bin=verifier_bin, search_paths=search_paths,
        dependency_files=prog.dependency_files,
        ddl_path=ddl_path,
        expected_ddl=ddl_sql,
    )
    return {
        "ok": True,
        "language": LANGUAGE_V3,
        "profile": candidate.ast.profile,
        "revision": candidate.revision,
        "dependency_fingerprint": candidate.dependency_fingerprint,
        "based_on": prog.revision,
        "output": str(output_path),
        **diffs,
    }


def _publish_staged(
    source_path: Path,
    expected_source: str,
    candidate_source: str,
    output_path: Path,
    *,
    prog: CheckedProgram,
    db_path: Path | None,
    verifier_bin: Path | None,
    search_paths: list[Path] | None,
    dependency_files: tuple[tuple[Path, str], ...] = (),
    ddl_path: Path | None = None,
    expected_ddl: str | None = None,
) -> None:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    fd, stage = tempfile.mkstemp(prefix=".ak0-", dir=output_path.parent)
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(candidate_source.encode("utf-8"))
        if source_path.read_bytes().decode("utf-8-sig") != expected_source:
            raise Diagnostic("STALE_REVISION", "Source changed during proposal", language=LANGUAGE_V3)
        for dep_path, expected_hash in dependency_files:
            if not dep_path.exists():
                raise Diagnostic("STALE_REVISION", f"Dependency '{dep_path}' disappeared during proposal", language=LANGUAGE_V3)
            cur_src = dep_path.read_bytes().decode("utf-8-sig")
            cur_hash = hashlib.sha256(cur_src.encode("utf-8")).hexdigest()
            if cur_hash != expected_hash:
                raise Diagnostic("STALE_REVISION", f"Dependency '{dep_path}' changed during proposal", language=LANGUAGE_V3)
        if ddl_path is not None and expected_ddl is not None:
            if not ddl_path.exists() or ddl_path.read_bytes().decode("utf-8-sig") != expected_ddl:
                raise Diagnostic("STALE_REVISION", f"Schema DDL '{ddl_path}' changed during proposal", language=LANGUAGE_V3)
        _check_db_snapshot(prog, db_path, verifier_bin, search_paths, expected_ddl)
        os.link(stage, output_path)
    finally:
        if os.path.exists(stage):
            os.unlink(stage)
