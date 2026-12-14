"""Public layout of the checked source entry, shared by all foreign callers."""

import hashlib
import json
import re
import subprocess
import sys

from ak_syntax import I64, WRITE, Diagnostic, item_type, readable

ABI = 1
STATUS = {"OK": 0, "PRECONDITION_FAILED": 1, "INVALID_BUFFER": 2, "PANIC": 3}
STATUS_V2 = {**STATUS, "DECIMAL_OVERFLOW": 4, "DIVIDE_BY_ZERO": 5, "INVALID_DECIMAL": 6}


def module_name(name, stem):
    if name is None:
        name = "".join(word[0].upper() + word[1:] for word in re.findall("[A-Za-z0-9]+", stem))
    if not re.fullmatch("[A-Z][a-zA-Z0-9]{0,62}", name) or re.fullmatch(
        "CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]", name, re.IGNORECASE
    ):
        raise Diagnostic(
            "EXPORT_NAME",
            "Use --name with an uppercase ASCII letter followed by up to 62 letters or digits; avoid device names",
        )
    return name


def describe(program):
    if getattr(program, "is_v2", False):
        return None
    if program.contract_problem:
        return None
    fn = program.entry

    def shape(ty):
        if ty == I64:
            return {"type": "i64", "fields": [], "bytes": 8}
        fields = program.table.members[ty.name]
        if not fields or ty.args or any(t != I64 for t in fields.values()):
            return None
        return {"type": ty.name, "fields": list(fields), "bytes": len(fields) * 8}

    params = [t for _, t in fn.params]
    extra = {}
    if fn.updates:
        kind = "update"
        source = shape(params[0])
        extra["second"] = shape(params[1])
        if extra["second"] is None:
            return None
    elif params and readable(params[0]) and params[1:] in ([], [I64], [WRITE]):
        source = shape(item_type(params[0]))
        if len(params) == 1:
            kind = "reduce"
        elif params[1] == WRITE:
            kind = "transform"
        else:
            kind = "reduce_scalar"
            extra["scalar"] = fn.params[1][0].text
    else:
        return None
    result = shape(fn.result)
    if not source or not result:
        return None
    return {
        "abi": ABI,
        "kind": kind,
        **extra,
        "entry": fn.name.text,
        "signature": fn.signature(),
        "revision": program.revision,
        "input": source,
        "result": result,
        "no_heap": fn.no_heap,
        "no_overflow": fn.no_overflow,
        "effects": list(program.effects(fn.name.text)),
        "status": dict(STATUS),
    }


def manifest_v2(program, name):
    """Describe the complete flat AK0/0.21 public interface in source order."""
    if not getattr(program, "is_v2", False):
        raise Diagnostic("EXPORT_UNSUPPORTED", "ABI v2 requires an AK0/0.21 program")
    name = module_name(name, "")
    revision = hashlib.sha256(program.source.encode("utf-8")).hexdigest()
    if program.revision != revision:
        raise Diagnostic("EXPORT_STALE_ABI", "Rebuild from the checked source before emission")
    records = []
    for decl in program.types.values():
        if decl.kind != "struct" or decl.generics:
            raise Diagnostic("EXPORT_UNSUPPORTED", "ABI v2 requires flat records", decl.name)
        fields = []
        for field, ty in decl.members:
            if ty is None or ty.args or ty.name not in ("i64", "bool", "decimal96"):
                raise Diagnostic("EXPORT_UNSUPPORTED", "ABI v2 record fields must be scalar", field)
            fields.append({"name": field.text, "type": str(ty)})
        records.append(
            {"name": decl.name.text, "rust_name": "t_" + decl.name.text, "fields": fields}
        )
    record_names = {record["name"] for record in records}

    def public_type(ty):
        if ty.args or ty.name not in {"i64", "bool", "decimal96", *record_names}:
            raise Diagnostic("EXPORT_UNSUPPORTED", "ABI v2 requires scalar or flat record types")
        return str(ty)

    exports = []
    for fn in program.functions.values():
        if not fn.exported:
            continue
        if fn.generics:
            raise Diagnostic("EXPORT_UNSUPPORTED", "ABI v2 exports cannot be generic", fn.name)
        exports.append(
            {
                "name": fn.name.text,
                "symbol": f"ak0_v2_{revision[:16]}_{fn.name.text}",
                "rust_name": "k_" + fn.name.text,
                "signature": fn.signature(),
                "params": [{"name": p.text, "type": public_type(ty)} for p, ty in fn.params],
                "result": public_type(fn.result),
            }
        )
    if not exports:
        raise Diagnostic("EXPORT_UNSUPPORTED", "ABI v2 requires at least one export")
    return {
        "schema": "ak0.export.v2",
        "abi": 2,
        "language": "AK0/0.21",
        "name": name,
        "revision": revision,
        "library": f"ak0_{name}_{revision[:16]}.dll",
        "library_sha256": None,
        "statuses": dict(STATUS_V2),
        "records": records,
        "exports": exports,
    }


def rust_target():
    proc = subprocess.run(
        ["rustc", "-vV"],
        capture_output=True,
        timeout=30,
        check=False,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    found = re.search(r"^host: ([A-Za-z0-9._-]+)$", proc.stdout, re.MULTILINE)
    if proc.returncode or not found:
        raise Diagnostic("EXPORT_TARGET", "Cannot determine the native rustc host")
    return found[1]


def manifest_for(program, name, language, mode, cpu, fusion, admission="auto"):
    if getattr(program, "is_v2", False):
        raise Diagnostic("EXPORT_UNSUPPORTED", "ABI v1 does not support AK0/0.21 programs")
    abi = describe(program)
    if not abi:
        raise Diagnostic(
            "EXPORT_UNSUPPORTED",
            "Use a supported entry with flat, nongeneric i64 records",
            program.entry.name,
        )
    suffix = {"win32": ".dll", "linux": ".so", "darwin": ".dylib"}.get(sys.platform)
    if not suffix or sys.maxsize != (1 << 63) - 1:
        raise Diagnostic("EXPORT_TARGET", "A 64-bit Windows, Linux or macOS build host is required")
    abi.update(
        target=rust_target(),
        pointer_bits=64,
        name=name,
        language=language,
        platform=sys.platform,
        cpu=cpu,
        simd_mode=mode,
        fusion_mode=fusion,
        admission_mode=admission,
    )
    identity = hashlib.sha256(json.dumps(abi, sort_keys=True).encode()).hexdigest()
    abi["symbol"] = f"ak0_v{ABI}_{identity}"
    abi["library"] = f"ak0_{name}_{identity[:16]}{suffix}"
    return abi


def header(manifest):
    prefix = "ak0_" + manifest["name"]
    lines = ["#pragma once", "#include <stdint.h>", "#include <stddef.h>", ""]

    def ctype(role):
        fields = manifest[role]["fields"]
        if not fields:
            return "int64_t"
        name = prefix + "_" + role
        lines.append("typedef struct {")
        for i, key in enumerate(fields):
            lines.append(f"    int64_t field{i}; /* {key} */")
        lines.append("} " + name + ";")
        return name

    row = ctype("input")
    result = ctype("result")
    statuses = ", ".join(f"{prefix}_{s} = {v}" for s, v in manifest["status"].items())
    if manifest["kind"] == "update":
        args = f"const {row} *input, const {ctype('second')} *second"
    else:
        args = f"const {row} *input, size_t count"
        if manifest["kind"] == "reduce_scalar":
            args += ", int64_t scalar"
        elif manifest["kind"] == "transform":
            args += ", int64_t *destination, size_t capacity"
    args += f", {result} *result"
    lines.extend(
        [
            "",
            "enum { " + statuses + " };",
            "/* Supply live, aligned, initialized arguments; sizes count elements, not bytes.",
            "   Empty slices may be NULL. Writable regions must be separate from all others.",
            "   No concurrent mutation; no pointer is retained. Nonzero leaves result untouched.",
            "   A transform destination may be partially written only on PANIC. */",
            "#ifdef __cplusplus",
            'extern "C" {',
            "#endif",
            f'#define {prefix}_symbol "{manifest["symbol"]}"',
            f'#define {prefix}_library "{manifest["library"]}"',
            f"typedef int32_t (*{prefix}_fn)({args});",
            f"#define {prefix}_run {manifest['symbol']}",
            f"int32_t {prefix}_run({args});",
            "#ifdef __cplusplus",
            "}",
            "#endif",
            "",
        ]
    )
    return "\n".join(lines)
