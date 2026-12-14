"""Generate the ABI v2 Rust C-FFI bridge and C header for AK0/0.21 modules.

All public functions are pure, deterministic, and side-effect-free: they never
mutate the caller's ABI dictionary, touch the filesystem, or spawn subprocesses.
Invalid ABI specifications raise ValueError.
"""

from __future__ import annotations

import re
from typing import Any

SCHEMA_V2 = "ak0.export.v2"
ABI_V2 = 2
SCALAR_TYPES = ("i64", "bool", "decimal96")
CANONICAL_STATUSES = {
    "OK": 0,
    "PRECONDITION_FAILED": 1,
    "INVALID_BUFFER": 2,
    "PANIC": 3,
    "DECIMAL_OVERFLOW": 4,
    "DIVIDE_BY_ZERO": 5,
    "INVALID_DECIMAL": 6,
}

_MODULE_NAME_RE = re.compile(r"^[A-Z][A-Za-z0-9]{0,62}$")
_WIN_DEVICE_RE = re.compile(r"^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$", re.IGNORECASE)
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_RECORD_NAME_RE = re.compile(r"^[A-Z][A-Za-z0-9_]*$")
_IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")

_RAW_TYPE_LAYOUT = {
    "i64": (8, 8),
    "bool": (8, 8),  # Wire representation is int64_t / i64 (0 or 1).
    "decimal96": (16, 4),  # Dec96 { lo, mid, hi, flags: u32 }
}


def _require_str(value: Any, label: str) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{label} must be a string")  # noqa: TRY004
    return value


def _require_ident(value: Any, label: str) -> str:
    text = _require_str(value, label)
    if not _IDENT_RE.fullmatch(text):
        raise ValueError(f"Invalid identifier for {label}: {text!r}")
    return text


def record_raw_layout(fields: list[dict[str, str]]) -> dict[str, Any]:
    """Compute exact C/Rust #[repr(C)] / C# Sequential layout for a flat raw record."""
    offset = 0
    max_align = 1
    field_offsets: list[tuple[str, str, int]] = []
    for field in fields:
        size, align = _RAW_TYPE_LAYOUT[field["type"]]
        offset = (offset + align - 1) & ~(align - 1)
        field_offsets.append((field["name"], field["type"], offset))
        offset += size
        max_align = max(max_align, align)
    total_size = (offset + max_align - 1) & ~(max_align - 1)
    return {"size": total_size, "align": max_align, "fields": field_offsets}


def validate_abi(abi: Any, *, require_library_sha256: bool = False) -> dict[str, Any]:
    """Validate an ak0.export.v2 ABI dictionary without mutating it.

    Returns a normalized fresh copy containing validated metadata and computed
    record layouts. Raises ValueError on any structural or semantic defect.
    """
    if not isinstance(abi, dict):
        raise ValueError("ABI must be a dict")  # noqa: TRY004

    if abi.get("schema") != SCHEMA_V2:
        raise ValueError(f"ABI schema must be {SCHEMA_V2!r}")

    abi_ver = abi.get("abi")
    if type(abi_ver) is not int or abi_ver != ABI_V2:
        raise ValueError(f"ABI version must be integer {ABI_V2}")

    language = _require_str(abi.get("language"), "language")
    if language != "AK0/0.21":
        raise ValueError(f"Invalid language version: {language!r}")

    name = _require_str(abi.get("name"), "name")
    if not _MODULE_NAME_RE.fullmatch(name) or _WIN_DEVICE_RE.fullmatch(name):
        raise ValueError(f"Invalid module name: {name!r}")

    revision = _require_str(abi.get("revision"), "revision")
    if not _SHA256_RE.fullmatch(revision):
        raise ValueError("revision must be a 64-character lowercase hex SHA-256")

    library = _require_str(abi.get("library"), "library")
    if library != f"ak0_{name}_{revision[:16]}.dll":
        raise ValueError(f"Invalid library filename: {library!r}")

    if "library_sha256" not in abi:
        raise ValueError("library_sha256 must be present (null before linking)")
    library_sha256 = abi["library_sha256"]
    if library_sha256 is None:
        if require_library_sha256:
            raise ValueError("library_sha256 is required and cannot be null")
    else:
        if not isinstance(library_sha256, str) or not _SHA256_RE.fullmatch(library_sha256):
            raise ValueError("library_sha256 must be a 64-character lowercase hex SHA-256")

    statuses = abi.get("statuses")
    if not isinstance(statuses, dict) or set(statuses.keys()) != set(CANONICAL_STATUSES.keys()):
        raise ValueError("statuses must match the canonical ak0.export.v2 status table")
    for status_key, expected_code in CANONICAL_STATUSES.items():
        actual = statuses[status_key]
        if type(actual) is not int or actual != expected_code:
            raise ValueError(
                f"statuses[{status_key!r}] must be integer {expected_code}, got {actual!r}"
            )

    raw_records = abi.get("records")
    if not isinstance(raw_records, list):
        raise ValueError("records must be a list")  # noqa: TRY004

    records: list[dict[str, Any]] = []
    record_names: set[str] = set()
    for idx, rec in enumerate(raw_records):
        if not isinstance(rec, dict):
            raise ValueError(f"records[{idx}] must be a dict")  # noqa: TRY004
        rname = _require_str(rec.get("name"), f"records[{idx}].name")
        if not _RECORD_NAME_RE.fullmatch(rname):
            raise ValueError(f"Invalid record name: {rname!r}")
        if rname in SCALAR_TYPES:
            raise ValueError(f"Record name cannot shadow scalar type: {rname!r}")
        if rname in record_names:
            raise ValueError(f"Duplicate record name: {rname!r}")
        if rname in CANONICAL_STATUSES:
            raise ValueError(f"C record name collides with status: {rname!r}")
        record_names.add(rname)

        rust_name = _require_str(rec.get("rust_name"), f"records[{idx}].rust_name")
        expected_rust = f"t_{rname}"
        if rust_name != expected_rust:
            raise ValueError(
                f"records[{idx}].rust_name must be {expected_rust!r}, got {rust_name!r}"
            )

        raw_fields = rec.get("fields")
        if not isinstance(raw_fields, list) or not raw_fields:
            raise ValueError(f"records[{idx}].fields must be a non-empty list")

        fields: list[dict[str, str]] = []
        seen_fields: set[str] = set()
        for fidx, fld in enumerate(raw_fields):
            if not isinstance(fld, dict):
                raise ValueError(f"records[{idx}].fields[{fidx}] must be a dict")  # noqa: TRY004
            fname = _require_ident(fld.get("name"), f"records[{idx}].fields[{fidx}].name")
            if fname in seen_fields:
                raise ValueError(f"Duplicate field {fname!r} in record {rname!r}")
            seen_fields.add(fname)

            ftype = _require_str(fld.get("type"), f"records[{idx}].fields[{fidx}].type")
            if ftype not in SCALAR_TYPES:
                raise ValueError(
                    f"Unsupported field type {ftype!r} in record {rname!r}.{fname}; "
                    f"ABI v2 flat records support only {SCALAR_TYPES}"
                )
            fields.append({"name": fname, "type": ftype})

        records.append(
            {
                "name": rname,
                "rust_name": rust_name,
                "raw_rust_name": f"raw_{rname}",
                "fields": fields,
                "layout": record_raw_layout(fields),
            }
        )

    valid_types = set(SCALAR_TYPES) | record_names

    raw_exports = abi.get("exports")
    if not isinstance(raw_exports, list) or not raw_exports:
        raise ValueError("exports must be a non-empty list")

    exports: list[dict[str, Any]] = []
    seen_export_names: set[str] = set()

    for idx, exp in enumerate(raw_exports):
        if not isinstance(exp, dict):
            raise ValueError(f"exports[{idx}] must be a dict")  # noqa: TRY004
        ename = _require_ident(exp.get("name"), f"exports[{idx}].name")
        if ename in seen_export_names:
            raise ValueError(f"Duplicate export name: {ename!r}")
        seen_export_names.add(ename)

        symbol = _require_ident(exp.get("symbol"), f"exports[{idx}].symbol")
        if symbol != f"ak0_v2_{revision[:16]}_{ename}":
            raise ValueError(f"Export symbol does not match revision and name: {symbol!r}")
        if {f"{ename}_fn", f"{ename}_symbol"} & record_names:
            raise ValueError(f"C export alias collides with a record: {ename!r}")

        rust_name = _require_str(exp.get("rust_name"), f"exports[{idx}].rust_name")
        expected_rust = f"k_{ename}"
        if rust_name != expected_rust:
            raise ValueError(
                f"exports[{idx}].rust_name must be {expected_rust!r}, got {rust_name!r}"
            )

        signature = _require_str(exp.get("signature"), f"exports[{idx}].signature")
        if not signature.isprintable() or "*/" in signature or "/*" in signature:
            raise ValueError(f"exports[{idx}].signature contains disallowed control/comment chars")

        raw_params = exp.get("params")
        if not isinstance(raw_params, list):
            raise ValueError(f"exports[{idx}].params must be a list")  # noqa: TRY004

        params: list[dict[str, str]] = []
        seen_params: set[str] = set()
        for pidx, prm in enumerate(raw_params):
            if not isinstance(prm, dict):
                raise ValueError(f"exports[{idx}].params[{pidx}] must be a dict")  # noqa: TRY004
            pname = _require_ident(prm.get("name"), f"exports[{idx}].params[{pidx}].name")
            if pname in seen_params:
                raise ValueError(f"Duplicate parameter {pname!r} in export {ename!r}")
            seen_params.add(pname)

            ptype = _require_str(prm.get("type"), f"exports[{idx}].params[{pidx}].type")
            if ptype not in valid_types:
                raise ValueError(f"Unknown parameter type {ptype!r} in export {ename!r}.{pname}")
            params.append({"name": pname, "type": ptype})

        result = _require_str(exp.get("result"), f"exports[{idx}].result")
        if result not in valid_types:
            raise ValueError(f"Unknown result type {result!r} in export {ename!r}")

        exports.append(
            {
                "name": ename,
                "symbol": symbol,
                "rust_name": rust_name,
                "signature": signature,
                "params": params,
                "result": result,
            }
        )

    return {
        "schema": SCHEMA_V2,
        "abi": ABI_V2,
        "language": language,
        "name": name,
        "revision": revision,
        "library": library,
        "library_sha256": library_sha256,
        "statuses": dict(CANONICAL_STATUSES),
        "records": records,
        "records_by_name": {r["name"]: r for r in records},
        "exports": exports,
    }


def _rust_raw_field_type(ty: str) -> str:
    if ty == "i64":
        return "i64"
    if ty == "bool":
        return "i64"
    if ty == "decimal96":
        return "decimal96::Dec96"
    raise ValueError(f"Unsupported record field type: {ty!r}")


def _rust_c_param_type(ty: str, records_by_name: dict[str, Any]) -> str:
    if ty == "i64":
        return "i64"
    if ty == "bool":
        return "i64"
    if ty == "decimal96":
        return "*const decimal96::Dec96"
    if ty in records_by_name:
        return f"*const {records_by_name[ty]['raw_rust_name']}"
    raise ValueError(f"Unknown type: {ty!r}")


def _rust_raw_value_type(ty: str, records_by_name: dict[str, Any]) -> str:
    if ty == "i64":
        return "i64"
    if ty == "bool":
        return "i64"
    if ty == "decimal96":
        return "decimal96::Dec96"
    if ty in records_by_name:
        return records_by_name[ty]["raw_rust_name"]
    raise ValueError(f"Unknown type: {ty!r}")


def rust_bridge(abi: dict[str, Any]) -> str:
    """Emit the Rust ABI v2 boundary bridge for a validated ak0.export.v2 manifest.

    Expects `pub mod decimal96`, internal `t_<Record>` structs, and internal
    `k_<fn>(...) -> Result<R, i32>` functions to exist in the same crate root.
    """
    spec = validate_abi(abi, require_library_sha256=False)
    records = spec["records"]
    records_by_name = spec["records_by_name"]
    exports = spec["exports"]

    lines: list[str] = [
        "// <auto-generated ak0.export.v2 Rust ABI bridge />",
        "const _: () = assert!(std::mem::size_of::<usize>() == 8);",
        "const _: () = assert!(std::mem::size_of::<decimal96::Dec96>() == 16);",
        "const _: () = assert!(std::mem::align_of::<decimal96::Dec96>() == 4);",
        "",
        "#[allow(dead_code)]",
        "fn ak_v2_region<T>(p: *const T) -> Option<(usize, usize)> {",
        "    let bytes = std::mem::size_of::<T>();",
        "    if bytes == 0 || p.is_null() || !p.is_aligned() || bytes > isize::MAX as usize {",
        "        return None;",
        "    }",
        "    let start = p as usize;",
        "    Some((start, start.checked_add(bytes)?))",
        "}",
        "",
        "#[allow(dead_code)]",
        "fn ak_v2_overlap(a: (usize, usize), b: (usize, usize)) -> bool {",
        "    a.0 < b.1 && b.0 < a.1",
        "}",
        "",
        "#[allow(dead_code)]",
        "fn ak_v2_decode_bool(raw: i64) -> Result<bool, i32> {",
        "    match raw {",
        "        0 => Ok(false),",
        "        1 => Ok(true),",
        "        _ => Err(decimal96::STATUS_PRECONDITION_FAILED),",
        "    }",
        "}",
        "",
        "#[allow(dead_code)]",
        "fn ak_v2_encode_bool(value: bool) -> i64 {",
        "    if value { 1 } else { 0 }",
        "}",
        "",
    ]

    for rec in records:
        rname = rec["name"]
        raw_name = rec["raw_rust_name"]
        internal_name = rec["rust_name"]
        layout = rec["layout"]

        lines.append("#[repr(C)]")
        lines.append("#[derive(Copy, Clone)]")
        lines.append("#[allow(non_camel_case_types, non_snake_case)]")
        lines.append(f"pub struct {raw_name} {{")
        for fld in rec["fields"]:
            lines.append(f"    pub f_{fld['name']}: {_rust_raw_field_type(fld['type'])},")
        lines.append("}")
        lines.append(
            f"const _: () = assert!(std::mem::size_of::<{raw_name}>() == {layout['size']});"
        )
        lines.append(
            f"const _: () = assert!(std::mem::align_of::<{raw_name}>() == {layout['align']});"
        )
        for fname, _, foffset in layout["fields"]:
            lines.append(
                f"const _: () = assert!(std::mem::offset_of!({raw_name}, f_{fname}) == {foffset});"
            )
        lines.append("")

        # Phase 2 helper: validate all decimal96 fields in this record.
        lines.append("#[allow(dead_code, non_snake_case)]")
        lines.append(f"fn ak_v2_validate_decimals_{rname}(raw: {raw_name}) -> Result<(), i32> {{")
        has_dec = False
        for fld in rec["fields"]:
            if fld["type"] == "decimal96":
                has_dec = True
                lines.append(f"    decimal96::validate(raw.f_{fld['name']})?;")
        if not has_dec:
            lines.append("    let _ = raw;")
        lines.append("    Ok(())")
        lines.append("}")
        lines.append("")

        # Phase 3 helper: validate bool fields and convert raw_<R> -> t_<R> field-by-field.
        lines.append("#[allow(dead_code, non_snake_case)]")
        lines.append(f"fn ak_v2_decode_{rname}(raw: {raw_name}) -> Result<{internal_name}, i32> {{")
        for fld in rec["fields"]:
            fname = fld["name"]
            if fld["type"] == "bool":
                lines.append(f"    let dec_{fname} = ak_v2_decode_bool(raw.f_{fname})?;")
        lines.append(f"    Ok({internal_name} {{")
        for fld in rec["fields"]:
            fname = fld["name"]
            if fld["type"] == "bool":
                lines.append(f"        f_{fname}: dec_{fname},")
            else:
                lines.append(f"        f_{fname}: raw.f_{fname},")
        lines.append("    })")
        lines.append("}")
        lines.append("")

        # Output encoder: defensively validate decimal96 fields and convert t_<R> -> raw_<R>.
        lines.append("#[allow(dead_code, non_snake_case)]")
        lines.append(f"fn ak_v2_encode_{rname}(val: {internal_name}) -> Result<{raw_name}, i32> {{")
        for fld in rec["fields"]:
            if fld["type"] == "decimal96":
                lines.append(f"    decimal96::validate(val.f_{fld['name']})?;")
        lines.append(f"    Ok({raw_name} {{")
        for fld in rec["fields"]:
            fname = fld["name"]
            if fld["type"] == "bool":
                lines.append(f"        f_{fname}: ak_v2_encode_bool(val.f_{fname}),")
            else:
                lines.append(f"        f_{fname}: val.f_{fname},")
        lines.append("    })")
        lines.append("}")
        lines.append("")

    for exp in exports:
        symbol = exp["symbol"]
        rust_fn = exp["rust_name"]
        params = exp["params"]
        res_ty = exp["result"]
        raw_res_ty = _rust_raw_value_type(res_ty, records_by_name)

        sig_params = [
            f"p_{p['name']}: {_rust_c_param_type(p['type'], records_by_name)}" for p in params
        ]
        sig_params.append(f"ak_result: *mut {raw_res_ty}")

        lines.append(f"// {exp['signature']}")
        lines.append("#[allow(unsafe_code, non_snake_case)]")
        lines.append("#[no_mangle]")
        lines.append(f'pub unsafe extern "C" fn {symbol}({", ".join(sig_params)}) -> i32 {{')

        # Phase 1: InvalidBuffer checks (null, alignment, wrap, overlap with writable result).
        lines.append("    let Some(ak_dst) = ak_v2_region(ak_result as *const _) else {")
        lines.append("        return decimal96::STATUS_INVALID_BUFFER;")
        lines.append("    };")
        ptr_params = [p for p in params if p["type"] not in ("i64", "bool")]
        if not ptr_params:
            lines.append("    let _ = ak_dst;")
        for p in ptr_params:
            pname = p["name"]
            lines.append(f"    let Some(ak_reg_{pname}) = ak_v2_region(p_{pname}) else {{")
            lines.append("        return decimal96::STATUS_INVALID_BUFFER;")
            lines.append("    };")
            lines.append(f"    if ak_v2_overlap(ak_reg_{pname}, ak_dst) {{")
            lines.append("        return decimal96::STATUS_INVALID_BUFFER;")
            lines.append("    }")

        # Copy raw inputs (only u32/i64 fields: all bit patterns are valid Rust values).
        for p in ptr_params:
            pname = p["name"]
            lines.append(
                f"    // SAFETY: p_{pname} was checked non-null, aligned, non-wrapping, and disjoint from ak_result."
            )
            lines.append(f"    let raw_{pname} = unsafe {{ p_{pname}.read() }};")

        # Execute Phase 2 (InvalidDecimal) -> Phase 3 (PreconditionFailed/bool) -> Kernel -> Encode inside catch_unwind.
        lines.append(
            f"    let ak_outcome = std::panic::catch_unwind(|| -> Result<{raw_res_ty}, i32> {{"
        )

        # Phase 2: InvalidDecimal across ALL decimal96 params and record decimal96 fields.
        for p in params:
            pname = p["name"]
            pty = p["type"]
            if pty == "decimal96":
                lines.append(f"        decimal96::validate(raw_{pname})?;")
            elif pty in records_by_name:
                lines.append(f"        ak_v2_validate_decimals_{pty}(raw_{pname})?;")

        # Phase 3: PreconditionFailed (bool 0/1) across ALL bool params and record bool fields.
        call_args: list[str] = []
        for p in params:
            pname = p["name"]
            pty = p["type"]
            if pty == "i64":
                call_args.append(f"p_{pname}")
            elif pty == "bool":
                lines.append(f"        let v_{pname} = ak_v2_decode_bool(p_{pname})?;")
                call_args.append(f"v_{pname}")
            elif pty == "decimal96":
                call_args.append(f"raw_{pname}")
            else:
                lines.append(f"        let v_{pname} = ak_v2_decode_{pty}(raw_{pname})?;")
                call_args.append(f"v_{pname}")

        # Phase 4: Internal kernel invocation.
        lines.append(f"        let ak_val = {rust_fn}({', '.join(call_args)})?;")

        # Phase 5: Encode and defensively validate output before leaving catch_unwind.
        if res_ty == "i64":
            lines.append("        Ok(ak_val)")
        elif res_ty == "bool":
            lines.append("        Ok(ak_v2_encode_bool(ak_val))")
        elif res_ty == "decimal96":
            lines.append("        decimal96::validate(ak_val)?;")
            lines.append("        Ok(ak_val)")
        else:
            lines.append(f"        ak_v2_encode_{res_ty}(ak_val)")

        lines.append("    });")
        lines.append("    match ak_outcome {")
        lines.append("        Ok(Ok(ak_out)) => {")
        lines.append(
            "            // SAFETY: ak_result is valid, aligned, writable, and disjoint from all inputs."
        )
        lines.append("            unsafe {")
        lines.append("                ak_result.write(ak_out);")
        lines.append("            }")
        lines.append("            decimal96::STATUS_OK")
        lines.append("        }")
        lines.append(
            "        Ok(Err(code)) => if code == decimal96::STATUS_OK { decimal96::STATUS_PANIC } else { code },"
        )
        lines.append("        Err(_) => decimal96::STATUS_PANIC,")
        lines.append("    }")
        lines.append("}")
        lines.append("")

    return "\n".join(lines)


def _c_field_type(ty: str) -> str:
    if ty in ("i64", "bool"):
        return "int64_t"
    if ty == "decimal96":
        return "ak0_dec96"
    raise ValueError(f"Unsupported record field type: {ty!r}")


def _c_param_decl(pname: str, ty: str, prefix: str, records_by_name: dict[str, Any]) -> str:
    if ty in ("i64", "bool"):
        return f"int64_t p_{pname}"
    if ty == "decimal96":
        return f"const ak0_dec96 *p_{pname}"
    if ty in records_by_name:
        return f"const {prefix}_{ty} *p_{pname}"
    raise ValueError(f"Unknown type: {ty!r}")


def _c_result_decl(ty: str, prefix: str, records_by_name: dict[str, Any]) -> str:
    if ty in ("i64", "bool"):
        return "int64_t *ak_result"
    if ty == "decimal96":
        return "ak0_dec96 *ak_result"
    if ty in records_by_name:
        return f"{prefix}_{ty} *ak_result"
    raise ValueError(f"Unknown type: {ty!r}")


def c_header(abi: dict[str, Any]) -> str:
    """Emit the C/C++ header for a validated ak0.export.v2 manifest."""
    spec = validate_abi(abi, require_library_sha256=False)
    prefix = f"ak0_{spec['name']}"
    records = spec["records"]
    records_by_name = spec["records_by_name"]
    exports = spec["exports"]

    lines: list[str] = [
        "/* <auto-generated ak0.export.v2 C header /> */",
        "#pragma once",
        "#include <stdint.h>",
        "#include <stddef.h>",
        "",
        "#ifndef AK0_DEC96_DEFINED",
        "#define AK0_DEC96_DEFINED",
        "typedef struct {",
        "    uint32_t lo;",
        "    uint32_t mid;",
        "    uint32_t hi;",
        "    uint32_t flags;",
        "} ak0_dec96;",
        "#endif",
        "",
    ]

    for rec in records:
        rname = rec["name"]
        lines.append("typedef struct {")
        for fld in rec["fields"]:
            note = " /* bool: 0 or 1 */" if fld["type"] == "bool" else ""
            lines.append(f"    {_c_field_type(fld['type'])} f_{fld['name']};{note}")
        lines.append(f"}} {prefix}_{rname};")
        lines.append("")

    status_entries = ",\n".join(f"    {prefix}_{k} = {v}" for k, v in spec["statuses"].items())
    lines.extend(
        [
            "enum {",
            status_entries,
            "};",
            "",
            "/* Supply live, aligned, initialized arguments. Read-only inputs may alias each",
            "   other, but the writable result pointer must be completely disjoint from every",
            "   pointer input. Any non-zero status leaves *ak_result untouched. */",
            f"#define {prefix}_abi {spec['abi']}",
            f'#define {prefix}_revision "{spec["revision"]}"',
            f'#define {prefix}_library "{spec["library"]}"',
            "",
            "#ifdef __cplusplus",
            'extern "C" {',
            "#endif",
            "",
        ]
    )

    for exp in exports:
        ename = exp["name"]
        symbol = exp["symbol"]
        args = [_c_param_decl(p["name"], p["type"], prefix, records_by_name) for p in exp["params"]]
        args.append(_c_result_decl(exp["result"], prefix, records_by_name))
        arg_list = ", ".join(args)
        lines.append(f"/* {exp['signature']} */")
        lines.append(f'#define {prefix}_{ename}_symbol "{symbol}"')
        lines.append(f"typedef int32_t (*{prefix}_{ename}_fn)({arg_list});")
        lines.append(f"int32_t {symbol}({arg_list});")
        lines.append("")

    lines.extend(
        [
            "#ifdef __cplusplus",
            "}",
            "#endif",
            "",
        ]
    )
    return "\n".join(lines)
