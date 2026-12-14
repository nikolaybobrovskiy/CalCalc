"""Generate typed, dependency-free C# bindings for an AK0 ABI v2 module.

All public functions are pure, deterministic, and side-effect-free. Invalid ABI
specifications, missing/invalid library_sha256, or PascalCase/C# identifier
collisions raise ValueError.
"""

from __future__ import annotations

from typing import Any

from ak_export_v2 import validate_abi

_CSHARP_KEYWORDS = frozenset(
    {
        "abstract",
        "as",
        "base",
        "bool",
        "break",
        "byte",
        "case",
        "catch",
        "char",
        "checked",
        "class",
        "const",
        "continue",
        "decimal",
        "default",
        "delegate",
        "do",
        "double",
        "else",
        "enum",
        "event",
        "explicit",
        "extern",
        "false",
        "finally",
        "fixed",
        "float",
        "for",
        "foreach",
        "goto",
        "if",
        "implicit",
        "in",
        "int",
        "interface",
        "internal",
        "is",
        "lock",
        "long",
        "namespace",
        "new",
        "null",
        "object",
        "operator",
        "out",
        "override",
        "params",
        "private",
        "protected",
        "public",
        "readonly",
        "ref",
        "return",
        "sbyte",
        "sealed",
        "short",
        "sizeof",
        "stackalloc",
        "static",
        "string",
        "struct",
        "switch",
        "this",
        "throw",
        "true",
        "try",
        "typeof",
        "uint",
        "ulong",
        "unchecked",
        "unsafe",
        "ushort",
        "using",
        "virtual",
        "void",
        "volatile",
        "while",
    }
)

_RESERVED_NAMESPACE_TYPES = frozenset({"Kernel", "Status", "Load", "System", "AK0", "Ak0"})

_RESERVED_STRUCT_MEMBERS = frozenset(
    {
        "Equals",
        "GetHashCode",
        "GetType",
        "ToString",
        "ReferenceEquals",
        "Finalize",
        "MemberwiseClone",
    }
)

_RESERVED_KERNEL_MEMBERS = frozenset(
    {
        "AbiVersion",
        "Revision",
        "Library",
        "LibrarySha256",
        "Load",
        "Kernel",
        "Status",
        "Equals",
        "GetHashCode",
        "GetType",
        "ToString",
        "ReferenceEquals",
    }
)


def _to_pascal(name: str, label: str) -> str:
    parts = [part for part in name.split("_") if part]
    if not parts:
        raise ValueError(f"Identifier {label}={name!r} has no alphanumeric segments")
    pascal = "".join(part[0].upper() + part[1:] for part in parts)
    if pascal[0].isdigit():
        raise ValueError(f"PascalCase identifier for {label}={name!r} starts with a digit")
    return pascal


def _to_camel(name: str, label: str) -> str:
    pascal = _to_pascal(name, label)
    return pascal[0].lower() + pascal[1:]


def _escape_param(camel: str) -> str:
    return f"@{camel}" if camel in _CSHARP_KEYWORDS else camel


def _cs_managed_type(ty: str, record_cs_names: dict[str, str]) -> str:
    if ty == "i64":
        return "long"
    if ty == "bool":
        return "bool"
    if ty == "decimal96":
        return "decimal"
    if ty in record_cs_names:
        return record_cs_names[ty]
    raise ValueError(f"Unknown type: {ty!r}")


def _cs_raw_field_type(ty: str) -> str:
    if ty in ("i64", "bool"):
        return "long"
    if ty == "decimal96":
        return "_AkDec96"
    raise ValueError(f"Unsupported record field type: {ty!r}")


def _cs_native_param_type(ty: str, record_cs_names: dict[str, str]) -> str:
    if ty in ("i64", "bool"):
        return "long"
    if ty == "decimal96":
        return "_AkDec96*"
    if ty in record_cs_names:
        return f"_AkRec_{record_cs_names[ty]}*"
    raise ValueError(f"Unknown type: {ty!r}")


def _cs_raw_value_type(ty: str, record_cs_names: dict[str, str]) -> str:
    if ty in ("i64", "bool"):
        return "long"
    if ty == "decimal96":
        return "_AkDec96"
    if ty in record_cs_names:
        return f"_AkRec_{record_cs_names[ty]}"
    raise ValueError(f"Unknown type: {ty!r}")


def _plan_names(spec: dict[str, Any]) -> dict[str, Any]:
    """Map AK0 identifiers to PascalCase/camelCase C# identifiers and reject all collisions."""
    used_types = set(_RESERVED_NAMESPACE_TYPES)
    record_cs_names: dict[str, str] = {}
    record_plans: list[dict[str, Any]] = []

    for rec in spec["records"]:
        rname = rec["name"]
        cs_name = _to_pascal(rname, f"record {rname}")
        if cs_name in used_types:
            raise ValueError(f"C# type name collision for record {rname!r} -> {cs_name!r}")
        used_types.add(cs_name)
        record_cs_names[rname] = cs_name

        used_fields = set(_RESERVED_STRUCT_MEMBERS) | {cs_name}
        used_ctor_params: set[str] = set()
        field_plans: list[dict[str, Any]] = []
        for fld in rec["fields"]:
            fname = fld["name"]
            cs_field = _to_pascal(fname, f"field {rname}.{fname}")
            if cs_field in used_fields:
                raise ValueError(f"C# field name collision for {rname}.{fname} -> {cs_field!r}")
            used_fields.add(cs_field)

            ctor_param = _to_camel(fname, f"field {rname}.{fname}")
            if ctor_param in used_ctor_params:
                raise ValueError(
                    f"C# constructor parameter collision for {rname}.{fname} -> {ctor_param!r}"
                )
            used_ctor_params.add(ctor_param)

            field_plans.append(
                {
                    "ak_name": fname,
                    "type": fld["type"],
                    "cs_name": cs_field,
                    "raw_field": f"F_{fname}",
                    "ctor_param": _escape_param(ctor_param),
                }
            )

        record_plans.append(
            {
                "ak_name": rname,
                "cs_name": cs_name,
                "raw_name": f"_AkRec_{cs_name}",
                "fields": field_plans,
                "layout": rec["layout"],
            }
        )

    used_kernel_members = set(_RESERVED_KERNEL_MEMBERS)

    export_plans: list[dict[str, Any]] = []
    for idx, exp in enumerate(spec["exports"]):
        ename = exp["name"]
        method_name = _to_pascal(ename, f"export {ename}")
        try_name = "Try" + method_name
        if method_name in used_kernel_members:
            raise ValueError(f"C# method name collision for export {ename!r} -> {method_name!r}")
        if try_name in used_kernel_members or try_name == method_name:
            raise ValueError(f"C# Try-method name collision for export {ename!r} -> {try_name!r}")
        used_kernel_members.add(method_name)
        used_kernel_members.add(try_name)

        used_params: set[str] = {"result"}
        param_plans: list[dict[str, Any]] = []
        for prm in exp["params"]:
            pname = prm["name"]
            camel = _to_camel(pname, f"param {ename}.{pname}")
            if camel in used_params:
                raise ValueError(f"C# parameter name collision for {ename}.{pname} -> {camel!r}")
            used_params.add(camel)
            param_plans.append(
                {
                    "ak_name": pname,
                    "type": prm["type"],
                    "cs_param": _escape_param(camel),
                }
            )

        export_plans.append(
            {
                "index": idx,
                "ak_name": ename,
                "symbol": exp["symbol"],
                "signature": exp["signature"],
                "method_name": method_name,
                "try_name": try_name,
                "table_field": f"Fn{idx}",
                "params": param_plans,
                "result": exp["result"],
            }
        )

    return {
        "record_cs_names": record_cs_names,
        "records": record_plans,
        "exports": export_plans,
    }


def _uses_decimal96(spec: dict[str, Any]) -> bool:
    for rec in spec["records"]:
        for fld in rec["fields"]:
            if fld["type"] == "decimal96":
                return True
    for exp in spec["exports"]:
        if exp["result"] == "decimal96":
            return True
        for prm in exp["params"]:
            if prm["type"] == "decimal96":
                return True
    return False


def _emit_public_record(rp: dict[str, Any], record_cs_names: dict[str, str]) -> list[str]:
    cs_name = rp["cs_name"]
    lines = [f"public readonly struct {cs_name}", "{"]
    for fld in rp["fields"]:
        mtype = _cs_managed_type(fld["type"], record_cs_names)
        lines.append(f"    public readonly {mtype} {fld['cs_name']};")
    lines.append("")
    ctor_args = ", ".join(
        f"{_cs_managed_type(fld['type'], record_cs_names)} {fld['ctor_param']}"
        for fld in rp["fields"]
    )
    lines.append(f"    public {cs_name}({ctor_args})")
    lines.append("    {")
    for fld in rp["fields"]:
        lines.append(f"        {fld['cs_name']} = {fld['ctor_param']};")
    lines.append("    }")
    lines.append("}")
    lines.append("")
    return lines


def _emit_raw_dec96() -> list[str]:
    return [
        "    [global::System.Runtime.InteropServices.StructLayout(global::System.Runtime.InteropServices.LayoutKind.Sequential)]",
        "    private struct _AkDec96",
        "    {",
        "        public uint Lo;",
        "        public uint Mid;",
        "        public uint Hi;",
        "        public uint Flags;",
        "",
        "        public static _AkDec96 FromDecimal(decimal value)",
        "        {",
        "            global::System.Span<int> bits = stackalloc int[4];",
        "            decimal.GetBits(value, bits);",
        "            return new _AkDec96",
        "            {",
        "                Lo = unchecked((uint)bits[0]),",
        "                Mid = unchecked((uint)bits[1]),",
        "                Hi = unchecked((uint)bits[2]),",
        "                Flags = unchecked((uint)bits[3])",
        "            };",
        "        }",
        "",
        "        public static bool TryToDecimal(_AkDec96 raw, out decimal value)",
        "        {",
        "            const uint ReservedMask = ~0x80FF_0000u;",
        "            if ((raw.Flags & ReservedMask) != 0u)",
        "            {",
        "                value = default;",
        "                return false;",
        "            }",
        "            byte scale = (byte)((raw.Flags >> 16) & 0xFFu);",
        "            if (scale > 28)",
        "            {",
        "                value = default;",
        "                return false;",
        "            }",
        "            bool isNegative = (raw.Flags & 0x8000_0000u) != 0u;",
        "            value = new decimal(",
        "                unchecked((int)raw.Lo),",
        "                unchecked((int)raw.Mid),",
        "                unchecked((int)raw.Hi),",
        "                isNegative,",
        "                scale);",
        "            return true;",
        "        }",
        "    }",
        "",
    ]


def _emit_raw_record(rp: dict[str, Any]) -> list[str]:
    raw_name = rp["raw_name"]
    cs_name = rp["cs_name"]
    lines = [
        "    [global::System.Runtime.InteropServices.StructLayout(global::System.Runtime.InteropServices.LayoutKind.Sequential)]",
        f"    private struct {raw_name}",
        "    {",
    ]
    for fld in rp["fields"]:
        lines.append(f"        public {_cs_raw_field_type(fld['type'])} {fld['raw_field']};")
    lines.append("")
    lines.append(f"        public static {raw_name} FromManaged({cs_name} value)")
    lines.append("        {")
    lines.append(f"            return new {raw_name}")
    lines.append("            {")
    for i, fld in enumerate(rp["fields"]):
        comma = "," if i + 1 < len(rp["fields"]) else ""
        if fld["type"] == "i64":
            expr = f"value.{fld['cs_name']}"
        elif fld["type"] == "bool":
            expr = f"value.{fld['cs_name']} ? 1L : 0L"
        else:
            expr = f"_AkDec96.FromDecimal(value.{fld['cs_name']})"
        lines.append(f"                {fld['raw_field']} = {expr}{comma}")
    lines.append("            };")
    lines.append("        }")
    lines.append("")
    lines.append(f"        public static Status TryToManaged({raw_name} raw, out {cs_name} value)")
    lines.append("        {")
    decoded_vars: list[str] = []
    # Validate decimal96 fields first, then bool fields, matching ABI v2 priority.
    for idx, fld in enumerate(rp["fields"]):
        if fld["type"] == "decimal96":
            lines.append(
                f"            if (!_AkDec96.TryToDecimal(raw.{fld['raw_field']}, out decimal __ak_f{idx}))"
            )
            lines.append("            {")
            lines.append("                value = default;")
            lines.append("                return Status.InvalidDecimal;")
            lines.append("            }")
    for idx, fld in enumerate(rp["fields"]):
        if fld["type"] == "bool":
            lines.append(
                f"            if (raw.{fld['raw_field']} != 0L && raw.{fld['raw_field']} != 1L)"
            )
            lines.append("            {")
            lines.append("                value = default;")
            lines.append("                return Status.Panic;")
            lines.append("            }")
            lines.append(f"            bool __ak_f{idx} = raw.{fld['raw_field']} != 0L;")
    for idx, fld in enumerate(rp["fields"]):
        if fld["type"] == "i64":
            decoded_vars.append(f"raw.{fld['raw_field']}")
        else:
            decoded_vars.append(f"__ak_f{idx}")
    lines.append(f"            value = new {cs_name}({', '.join(decoded_vars)});")
    lines.append("            return Status.Ok;")
    lines.append("        }")
    lines.append("    }")
    lines.append("")
    return lines


def bindings(abi: dict[str, Any]) -> str:
    """Emit typed C# bindings (`namespace AK0.<Name>`) for a finalized ak0.export.v2 manifest.

    Requires a valid 64-character lowercase hex `library_sha256`.
    """
    spec = validate_abi(abi, require_library_sha256=True)
    plan = _plan_names(spec)
    record_cs_names = plan["record_cs_names"]
    record_plans = plan["records"]
    export_plans = plan["exports"]
    uses_dec = _uses_decimal96(spec)
    namespace = f"AK0.{spec['name']}"

    lines: list[str] = [
        "// <auto-generated />",
        "#nullable enable",
        f"namespace {namespace};",
        "",
        "public enum Status : int",
        "{",
        "    Ok = 0,",
        "    PreconditionFailed = 1,",
        "    InvalidBuffer = 2,",
        "    Panic = 3,",
        "    DecimalOverflow = 4,",
        "    DivideByZero = 5,",
        "    InvalidDecimal = 6",
        "}",
        "",
    ]

    for rp in record_plans:
        lines.extend(_emit_public_record(rp, record_cs_names))

    lines.extend(
        [
            "public static unsafe class Kernel",
            "{",
            f"    public const int AbiVersion = {spec['abi']};",
            f'    public const string Revision = "{spec["revision"]}";',
            f'    public const string Library = "{spec["library"]}";',
            f'    public const string LibrarySha256 = "{spec["library_sha256"]}";',
            "",
        ]
    )

    if uses_dec:
        lines.extend(_emit_raw_dec96())

    for rp in record_plans:
        lines.extend(_emit_raw_record(rp))

    # Native function-pointer table.
    lines.append("    private readonly struct _NativeTable")
    lines.append("    {")
    fn_sigs: dict[int, str] = {}
    for ep in export_plans:
        native_args = [_cs_native_param_type(p["type"], record_cs_names) for p in ep["params"]]
        native_args.append(f"{_cs_raw_value_type(ep['result'], record_cs_names)}*")
        native_args.append("int")
        sig = f"delegate* unmanaged[Cdecl]<{', '.join(native_args)}>"
        fn_sigs[ep["index"]] = sig
        lines.append(f"        public readonly {sig} {ep['table_field']};")
    lines.append("")
    ctor_params = ", ".join(f"{fn_sigs[ep['index']]} fn{ep['index']}" for ep in export_plans)
    lines.append(f"        public _NativeTable({ctor_params})")
    lines.append("        {")
    for ep in export_plans:
        lines.append(f"            {ep['table_field']} = fn{ep['index']};")
    lines.append("        }")
    lines.append("    }")
    lines.append("")
    lines.append("    // The verified native image stays loaded for the life of this process.")
    lines.append("    private static readonly _NativeTable _Native = Load();")
    lines.append("")

    # Load(): platform width, layout sizes + field offsets, SHA-256 verification, GetExport.
    lines.append("    private static _NativeTable Load()")
    lines.append("    {")
    lines.append("        if (global::System.IntPtr.Size != 8)")
    lines.append(
        '            throw new global::System.PlatformNotSupportedException("AK0 requires a 64-bit process.");'
    )
    if uses_dec:
        lines.append("        if (sizeof(_AkDec96) != 16)")
        lines.append(
            '            throw new global::System.BadImageFormatException("Managed _AkDec96 size does not match the AK0 ABI.");'
        )
        lines.append("        _AkDec96 __ak_dec_probe = default;")
        lines.append("        byte* __ak_dec_base = (byte*)&__ak_dec_probe;")
        lines.append(
            "        if ((nint)((byte*)&__ak_dec_probe.Lo - __ak_dec_base) != 0"
            " || (nint)((byte*)&__ak_dec_probe.Mid - __ak_dec_base) != 4"
            " || (nint)((byte*)&__ak_dec_probe.Hi - __ak_dec_base) != 8"
            " || (nint)((byte*)&__ak_dec_probe.Flags - __ak_dec_base) != 12)"
        )
        lines.append(
            '            throw new global::System.BadImageFormatException("Managed _AkDec96 layout does not match the AK0 ABI.");'
        )

    for rp in record_plans:
        raw_name = rp["raw_name"]
        layout = rp["layout"]
        lines.append(f"        if (sizeof({raw_name}) != {layout['size']})")
        lines.append(
            f'            throw new global::System.BadImageFormatException("Managed {raw_name} size does not match the AK0 ABI.");'
        )
        probe_var = f"__ak_probe_{rp['cs_name']}"
        base_var = f"__ak_base_{rp['cs_name']}"
        lines.append(f"        {raw_name} {probe_var} = default;")
        lines.append(f"        byte* {base_var} = (byte*)&{probe_var};")
        offset_checks = " || ".join(
            f"(nint)((byte*)&{probe_var}.F_{fname} - {base_var}) != {foffset}"
            for fname, _, foffset in layout["fields"]
        )
        lines.append(f"        if ({offset_checks})")
        lines.append(
            f'            throw new global::System.BadImageFormatException("Managed {raw_name} layout does not match the AK0 ABI.");'
        )

    lines.extend(
        [
            "        string path = global::System.IO.Path.Combine(global::System.AppContext.BaseDirectory, Library);",
            "        // Keep the Windows read handle open through Load; deploy in a trusted directory.",
            "        nint handle;",
            "        using (var file = global::System.IO.File.OpenRead(path))",
            "        {",
            "            var digest = global::System.Security.Cryptography.SHA256.HashData(file);",
            "            if (!global::System.String.Equals(",
            "                global::System.Convert.ToHexString(digest),",
            "                LibrarySha256,",
            "                global::System.StringComparison.OrdinalIgnoreCase))",
            "            {",
            '                throw new global::System.BadImageFormatException("AK0 library does not match the generated binding.", path);',
            "            }",
            "            handle = global::System.Runtime.InteropServices.NativeLibrary.Load(path);",
            "        }",
            "        try",
            "        {",
            "            return new _NativeTable(",
        ]
    )
    for i, ep in enumerate(export_plans):
        comma = "," if i + 1 < len(export_plans) else ""
        sig = fn_sigs[ep["index"]]
        lines.append(
            f'                ({sig})global::System.Runtime.InteropServices.NativeLibrary.GetExport(handle, "{ep["symbol"]}"){comma}'
        )
    lines.extend(
        [
            "            );",
            "        }",
            "        catch",
            "        {",
            "            global::System.Runtime.InteropServices.NativeLibrary.Free(handle);",
            "            throw;",
            "        }",
            "    }",
            "",
        ]
    )

    # Export methods: Try<Fn> and throwing <Fn>.
    for ep in export_plans:
        ret_ty = ep["result"]
        managed_ret = _cs_managed_type(ret_ty, record_cs_names)
        raw_ret = _cs_raw_value_type(ret_ty, record_cs_names)
        managed_params = [
            f"{_cs_managed_type(p['type'], record_cs_names)} {p['cs_param']}" for p in ep["params"]
        ]
        try_params = [*managed_params, f"ref {managed_ret} result"]
        pass_args = [p["cs_param"] for p in ep["params"]]

        lines.append(f"    // Checked export: {ep['signature']}")
        lines.append(f"    public static Status {ep['try_name']}({', '.join(try_params)})")
        lines.append("    {")
        call_args: list[str] = []
        for idx, p in enumerate(ep["params"]):
            pty = p["type"]
            cname = p["cs_param"]
            if pty == "i64":
                call_args.append(cname)
            elif pty == "bool":
                lines.append(f"        long __ak_arg{idx} = {cname} ? 1L : 0L;")
                call_args.append(f"__ak_arg{idx}")
            elif pty == "decimal96":
                lines.append(f"        _AkDec96 __ak_arg{idx} = _AkDec96.FromDecimal({cname});")
                call_args.append(f"&__ak_arg{idx}")
            else:
                raw_rec = f"_AkRec_{record_cs_names[pty]}"
                lines.append(f"        {raw_rec} __ak_arg{idx} = {raw_rec}.FromManaged({cname});")
                call_args.append(f"&__ak_arg{idx}")

        lines.append(f"        {raw_ret} __ak_out = default;")
        call_args.append("&__ak_out")
        lines.append(
            f"        var __ak_status = (Status)_Native.{ep['table_field']}({', '.join(call_args)});"
        )
        lines.append("        if (__ak_status != Status.Ok)")
        lines.append("        {")
        lines.append("            return __ak_status;")
        lines.append("        }")

        if ret_ty == "i64":
            lines.append("        result = __ak_out;")
            lines.append("        return Status.Ok;")
        elif ret_ty == "bool":
            lines.append("        if (__ak_out != 0L && __ak_out != 1L)")
            lines.append("        {")
            lines.append("            return Status.Panic;")
            lines.append("        }")
            lines.append("        result = __ak_out != 0L;")
            lines.append("        return Status.Ok;")
        elif ret_ty == "decimal96":
            lines.append("        if (!_AkDec96.TryToDecimal(__ak_out, out decimal __ak_decoded))")
            lines.append("        {")
            lines.append("            return Status.InvalidDecimal;")
            lines.append("        }")
            lines.append("        result = __ak_decoded;")
            lines.append("        return Status.Ok;")
        else:
            raw_rec = f"_AkRec_{record_cs_names[ret_ty]}"
            lines.append(
                f"        var __ak_decode = {raw_rec}.TryToManaged(__ak_out, out {managed_ret} __ak_decoded);"
            )
            lines.append("        if (__ak_decode != Status.Ok)")
            lines.append("        {")
            lines.append("            return __ak_decode;")
            lines.append("        }")
            lines.append("        result = __ak_decoded;")
            lines.append("        return Status.Ok;")

        lines.append("    }")
        lines.append("")

        try_call_args = [*pass_args, "ref __ak_result"]
        lines.append(
            f"    public static {managed_ret} {ep['method_name']}({', '.join(managed_params)})"
        )
        lines.append("    {")
        lines.append(f"        {managed_ret} __ak_result = default;")
        lines.append(f"        var __ak_status = {ep['try_name']}({', '.join(try_call_args)});")
        lines.append("        return __ak_status switch")
        lines.append("        {")
        lines.append("            Status.Ok => __ak_result,")
        lines.append(
            f'            Status.PreconditionFailed => throw new global::System.ArgumentException("AK0 precondition failed: {ep["ak_name"]}."),'
        )
        lines.append(
            '            Status.InvalidBuffer => throw new global::System.ArgumentException("Invalid or overlapping AK0 buffers."),'
        )
        lines.append(
            '            Status.InvalidDecimal => throw new global::System.ArgumentException("Invalid AK0 decimal96 representation."),'
        )
        lines.append(
            f'            Status.DecimalOverflow => throw new global::System.OverflowException("AK0 decimal96 overflow in {ep["ak_name"]}."),'
        )
        lines.append(
            f'            Status.DivideByZero => throw new global::System.DivideByZeroException("AK0 division by zero in {ep["ak_name"]}."),'
        )
        lines.append(
            f'            Status.Panic => throw new global::System.InvalidOperationException("Native AK0 kernel panicked in {ep["ak_name"]}."),'
        )
        lines.append(
            '            _ => throw new global::System.InvalidOperationException("Native AK0 kernel failed.")'
        )
        lines.append("        };")
        lines.append("    }")
        lines.append("")

    lines.append("}")
    lines.append("")
    return "\n".join(lines)


def project(abi: dict[str, Any]) -> str:
    """Emit a dependency-free .NET 10 .csproj for a finalized ak0.export.v2 bundle."""
    spec = validate_abi(abi, require_library_sha256=True)
    name = spec["name"]
    namespace = f"AK0.{name}"
    return (
        '<Project Sdk="Microsoft.NET.Sdk">\n'
        "  <PropertyGroup>\n"
        "    <TargetFramework>net10.0</TargetFramework>\n"
        f"    <AssemblyName>{namespace}</AssemblyName>\n"
        "    <EnableDefaultItems>false</EnableDefaultItems>\n"
        "    <AllowUnsafeBlocks>true</AllowUnsafeBlocks>\n"
        "    <Nullable>enable</Nullable>\n"
        "    <TreatWarningsAsErrors>true</TreatWarningsAsErrors>\n"
        "    <RestoreSources>$(MSBuildProjectDirectory)</RestoreSources>\n"
        "  </PropertyGroup>\n"
        "  <ItemGroup>\n"
        f'    <Compile Include="{name}.g.cs" />\n'
        f'    <None Include="{spec["library"]}" CopyToOutputDirectory="Always" CopyToPublishDirectory="Always" />\n'
        "  </ItemGroup>\n"
        "</Project>\n"
    )
