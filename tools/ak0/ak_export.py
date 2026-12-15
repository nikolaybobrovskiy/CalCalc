"""Generate a small C boundary around the existing checked Rust kernels."""

import hashlib
import json
import tempfile
from pathlib import Path

from ak_abi import header, manifest_for, manifest_v2, module_name
from ak_check import LANGUAGE, Program
from ak_csharp import write_binding
from ak_fusion import choose_fusion
from ak_native import (
    declarations,
    emit,
    entry_checks,
    input_validation,
    kernels,
    link_kernels,
    rust_type,
    vector_widths,
)
from ak_simd import reachable_plans, reduction_fold, simd_plans
from ak_stream import check_certificate, seed_of, stream_plan
from ak_syntax import Diagnostic, item_type

# A range test cannot prove a foreign allocation is live or as large as stated.
# The caller owns those obligations. Check alignment, counts, wrap and aliasing
# before manufacturing any Rust reference, including on rejected input.
REGIONS = r"""
const _: () = assert!(std::mem::size_of::<usize>()==8);
fn ak_region<T>(p:*const T, n:usize)->Option<(usize,usize)> {
    if n==0 { return Some((0,0)); }
    let bytes=n.checked_mul(std::mem::size_of::<T>())?;
    if p.is_null() || !p.is_aligned() || bytes>isize::MAX as usize { return None; }
    Some((p as usize, (p as usize).checked_add(bytes)?))
}
fn ak_overlap(a:(usize,usize), b:(usize,usize))->bool {
    a.0<b.1 && b.0<a.1
}
"""


def checked_abi(program, abi):
    def stale():
        raise Diagnostic("EXPORT_STALE_ABI", "Rebuild from the checked source before emission")

    if not isinstance(abi, dict) or not all(
        isinstance(abi.get(k), str)
        for k in ("name", "simd_mode", "cpu", "fusion_mode", "admission_mode")
    ):
        stale()
    expected = manifest_for(
        program,
        module_name(abi["name"], ""),
        LANGUAGE,
        abi["simd_mode"],
        abi["cpu"],
        abi["fusion_mode"],
        abi["admission_mode"],
    )
    if json.dumps(abi, sort_keys=True) != json.dumps(expected, sort_keys=True):
        stale()
    return expected


def checked_abi_v2(program, abi):
    """Reparse source and reject any altered interface, including list order."""
    if not isinstance(abi, dict) or not isinstance(abi.get("name"), str):
        raise Diagnostic("EXPORT_STALE_ABI", "Rebuild from the checked source before emission")
    fresh = Program(program.source)
    expected = manifest_v2(fresh, abi["name"])
    actual = manifest_v2(program, abi["name"])
    if json.dumps(abi, sort_keys=True) != json.dumps(expected, sort_keys=True) or json.dumps(
        actual, sort_keys=True
    ) != json.dumps(expected, sort_keys=True):
        raise Diagnostic("EXPORT_STALE_ABI", "Rebuild from the checked source before emission")
    return fresh, expected


def generate_v2(generator, *args):
    try:
        return generator(*args)
    except ValueError as exc:
        raise Diagnostic("EXPORT_INVALID_ABI", str(exc), language="AK0/0.21") from exc
    except ImportError as exc:
        raise Diagnostic(
            "EXPORT_GENERATOR_UNAVAILABLE", f"ABI v2 generator unavailable: {exc}"
        ) from exc


def export_library_v2(program, output, name, *, target="native"):
    abi = manifest_v2(program, name)
    program, abi = checked_abi_v2(program, abi)
    if target not in ("native", "wasm", "both"):
        raise Diagnostic("EXPORT_UNSUPPORTED", f"Unsupported export target: {target!r}")
    if output.exists() or output.is_symlink():
        raise Diagnostic("OUTPUT_EXISTS", "Choose a new export directory")
    try:
        from ak_csharp_v2 import bindings, project
        from ak_decimal_runtime import rust_source
        from ak_export_v2 import c_header, rust_bridge
        from ak_native import build, build_wasm, kernels_v2
        from ak_wasm_v2 import ts_bindings, wasm_bridge
    except ImportError as exc:
        raise Diagnostic(
            "EXPORT_GENERATOR_UNAVAILABLE", f"ABI v2 generator unavailable: {exc}"
        ) from exc
    decimal_src = generate_v2(rust_source)
    kernel_src = generate_v2(kernels_v2, program)
    with tempfile.TemporaryDirectory(dir=output.parent) as temp:
        stage = Path(temp) / "bundle"
        stage.mkdir()
        if target in ("native", "both"):
            code = "\n".join(
                (
                    "#![deny(unsafe_code, unsafe_op_in_unsafe_fn)]",
                    decimal_src,
                    kernel_src,
                    generate_v2(rust_bridge, abi),
                )
            )
            native_target = stage / abi["library"]
            build(code, native_target, library=True)
            abi["library_sha256"] = hashlib.sha256(native_target.read_bytes()).hexdigest()
            (stage / (name + ".h")).write_bytes(generate_v2(c_header, abi).encode("utf-8"))
            (stage / (name + ".g.cs")).write_bytes(generate_v2(bindings, abi).encode("utf-8"))
            (stage / (name + ".csproj")).write_bytes(generate_v2(project, abi).encode("utf-8"))
        if target in ("wasm", "both"):
            wasm_name = f"ak0_{name}_{abi['revision'][:16]}.wasm"
            wasm_code = "\n".join(
                (
                    "#![no_std]",
                    "#![deny(unsafe_code, unsafe_op_in_unsafe_fn)]",
                    decimal_src,
                    kernel_src,
                    generate_v2(wasm_bridge, abi),
                )
            )
            wasm_target = stage / wasm_name
            build_wasm(wasm_code, wasm_target)
            wasm_sha = hashlib.sha256(wasm_target.read_bytes()).hexdigest()
            abi["wasm"] = wasm_name
            abi["wasm_sha256"] = wasm_sha
            (stage / (name + ".g.ts")).write_bytes(
                generate_v2(
                    lambda a: ts_bindings(a, wasm_filename=wasm_name, wasm_sha256=wasm_sha),
                    abi,
                ).encode("utf-8")
            )
        (stage / "ak0.json").write_bytes((json.dumps(abi, indent=2) + "\n").encode("utf-8"))
        if output.exists() or output.is_symlink():
            raise Diagnostic("OUTPUT_EXISTS", "Choose a new export directory")
        stage.rename(output)
    return {"ok": True, "output": str(output), "manifest": abi, "language": "AK0/0.21"}


def admission_plan(program, abi):
    """Use only the original, row-local fold; never substitute a formula for the body."""
    mode = abi["admission_mode"]
    if mode not in ("auto", "separate", "require"):
        raise Diagnostic("ADMISSION_MODE", "Expected auto, separate or require")
    fn = program.entry

    def separate(reason, passes=None):
        if mode == "require":
            raise Diagnostic(
                "ADMISSION_UNAVAILABLE",
                "No checked combined admission for this export",
                reason=reason,
            )
        result = {"mode": mode, "selected": "separate", "reason": reason}
        if passes is not None:
            result["passes"] = passes
        return result

    # SIMD and a fused/parallel graph keep their established kernel and audit path.
    if abi["kind"] != "reduce" or program.fused_target or fn.body.kind == "parallel":
        return separate("different_entry_shape")
    if program.fusion_plan["status"] == "eligible":
        return separate("sibling_calls")
    physical = stream_plan(program)
    check_certificate(physical, program.stream_plan)
    if physical["status"] != "eligible" or physical["seed"] != "first_row":
        return separate("not_first_row_fold")
    fresh = simd_plans(program)
    if json.dumps(fresh, sort_keys=True) != json.dumps(program.simd_plans, sort_keys=True):
        raise Diagnostic("SIMD_STALE_PLAN", "Recheck the original module before code generation")
    law = fresh.get(fn.name.text)
    if not law or law["status"] != "eligible":
        return separate("incomplete_summary")
    measures = law["outputs"]
    # Measured policy for ordered price-like extrema and one additive field.
    # This gate determines profitability only. Safety comes from the stream proof,
    # total row semantics, the checked source, and independent final admission.
    if (
        len(physical["fields"]) != 2
        or len(measures) != 5
        or sorted(x["op"] for x in measures) != ["first", "last", "max", "min", "sum"]
        or any("where" in x for x in measures)
        or len({x["projection"] for x in measures if x["op"] != "sum"}) != 1
    ):
        return separate("different_reduction_shape")
    if not input_validation(fn)[1]:
        return separate("no_admission_scan")
    if mode == "separate":
        return separate("disabled", 2)
    # The one-pass policy has matching correctness and timing evidence only here.
    if abi["platform"] != "win32" or abi["target"] != "x86_64-pc-windows-msvc":
        return separate("unmeasured_target", 2)
    if abi["simd_mode"] != "auto" or abi["cpu"] != "portable":
        return separate("explicit_kernel_policy", 2)
    return {
        "mode": mode,
        "selected": "combined",
        "passes": 1,
        "revision": program.revision,
        "seed": physical["seed"],
        "transition": physical["transition"],
        "order": physical["order"],
        "validation": physical["validation"],
        "arithmetic": "private_wrapping_i64",
        "totals": "i128",
        "publish": "after_validation",
    }


def combined_body(program):
    # The source proof covers the complete admitted slice. Before admission
    # every operation is total: literal zero loads are guarded, other loads,
    # effects and calls are forbidden, and provisional arithmetic wraps. The
    # independent i128 totals and element checks never use the tentative result.
    fn = program.entry
    fold = reduction_fold(fn)
    acc, item = fold.names
    source = fn.params[0][0].text
    start = emit(seed_of(fn.body), program=program)
    update = emit(fold.args[2], program=program)
    setup, scan = input_validation(fn)
    return f"""
        if ak_input.is_empty() {{return None;}}
        let v_{source}=ak_input;
        {setup}
        let mut v_{acc.text}={start};
        for &value in ak_input {{
            {scan}
            let v_{item.text}=value;
            v_{acc.text}={update};
        }}
        if !({entry_checks(fn)}) {{return None;}}
        Some(v_{acc.text})
    """


def library_code(program, abi):
    mode = abi["simd_mode"]
    cpu = abi["cpu"]
    widths = vector_widths(program, mode, cpu, False)
    plan = admission_plan(program, abi)
    if plan["selected"] == "combined":
        code = "\n".join(declarations(program, library=True)) + "\n"
        widths = {}
    else:
        code = kernels(program, simd=mode, cpu=cpu, library=True)
    return code + bridge(program, abi, plan), plan, widths


def bridge(program, abi, plan=None):
    abi = checked_abi(program, abi)
    expected = admission_plan(program, abi)
    if plan is not None and json.dumps(plan, sort_keys=True) != json.dumps(
        expected, sort_keys=True
    ):
        raise Diagnostic("ADMISSION_STALE_PLAN", "Recheck the admission decision before emission")
    combined = expected["selected"] == "combined"
    fn = program.entry
    kind = abi["kind"]
    result = rust_type(fn.result)
    row = rust_type(fn.params[0][1] if kind == "update" else item_type(fn.params[0][1]))
    checks = """
    let Some(dst)=ak_region(result,1) else {return 2;};
    if ak_overlap(src,dst) {return 2;}
"""
    if kind == "update":
        second = rust_type(fn.params[1][1])
        params = f"input:*const {row},second:*const {second}"
        checks = (
            "let Some(src)=ak_region(input,1) else {return 2;};"
            + checks
            + """
        let Some(other)=ak_region(second,1) else {return 2;};
        if ak_overlap(other,dst) {return 2;}
"""
        )
        bind = "let (ak_state,ak_row)=unsafe { (input.read(),second.read()) };"
        args = "ak_state,ak_row"
    else:
        params = f"input:*const {row},count:usize"
        checks = "let Some(src)=ak_region(input,count) else {return 2;};" + checks
        bind = "let ak_input=if count==0 {&[][..]} else {unsafe {std::slice::from_raw_parts(input,count)}};"
        args = "ak_input"
        if kind == "reduce_scalar":
            params += ",ak_scalar:i64"
            args += ",ak_scalar"
        elif kind == "transform":
            params += ",output:*mut i64,capacity:usize"
            checks += """
            let Some(other)=ak_region(output,capacity) else {return 2;};
            if ak_overlap(src,other)||ak_overlap(dst,other) {return 2;}
"""
            bind += "let ak_output=if capacity==0 {&mut [][..]} else {unsafe {std::slice::from_raw_parts_mut(output,capacity)}};"
            args += ",ak_output"
        setup, scan = input_validation(fn)
        if scan and not combined:
            bind += f"{setup} for &value in ak_input {{ {scan} }}"
    invoke = (
        combined_body(program)
        if combined
        else f"""
        if !({entry_checks(fn)}) {{return None;}}
        Some(k_{fn.name.text}({args}))
    """
    )
    return (
        REGIONS
        + f"""
#[allow(unsafe_code)]
#[no_mangle]
pub unsafe extern "C" fn {abi["symbol"]}({params},result:*mut {result})->i32 {{
    {checks}
    let outcome=std::panic::catch_unwind(|| {{
        // SAFETY: the C contract guarantees live, initialized allocations
        // and no concurrent writers. Ranges were checked before borrowing.
        {bind}
        {invoke}
    }});
    match outcome {{
        Ok(Some(value))=>{{
            // SAFETY: disjoint writable result, borrowed only for this call.
            unsafe {{result.write(value)}}; 0
        }}
        Ok(None)=>1,
        Err(_)=>3,
    }}
}}
"""
    )


def export_library(
    source,
    output,
    *,
    name=None,
    stem="Kernel",
    mode="auto",
    cpu="portable",
    fusion="auto",
    admission="auto",
    target="native",
):
    # The only public build input is source, never a caller-provided plan or IR.
    name = module_name(name, stem)
    original = Program(source)
    if getattr(original, "is_v2", False):
        if (mode, cpu, fusion, admission) != ("auto", "portable", "auto", "auto"):
            raise Diagnostic(
                "EXPORT_UNSUPPORTED", "ABI v2 does not support v1 export tuning options"
            )
        return export_library_v2(original, output, name, target=target)
    if target != "native":
        raise Diagnostic("EXPORT_UNSUPPORTED", "WASM export is supported for AK0/0.21 ABI v2 only")
    program, fusion_report = choose_fusion(original, fusion)
    abi = manifest_for(original, name, LANGUAGE, mode, cpu, fusion, admission)
    code, plan, widths = library_code(program, abi)
    report = {"mode": mode, "cpu": cpu, "kernels": {}}
    if output.exists() or output.is_symlink():
        raise Diagnostic("OUTPUT_EXISTS", "Choose a new export directory")
    with tempfile.TemporaryDirectory(dir=output.parent) as temp:
        stage = Path(temp) / "bundle"
        stage.mkdir()
        target = stage / abi["library"]
        plans = {} if plan["selected"] == "combined" else reachable_plans(program)
        link_kernels(code, target, report, plans, widths, library=True)
        abi.update(
            admission=plan,
            simd=report,
            fusion=fusion_report,
            library_sha256=hashlib.sha256(target.read_bytes()).hexdigest(),
        )
        (stage / (name + ".h")).write_bytes(header(abi).encode())
        abi["csharp"] = write_binding(stage, abi)
        (stage / "ak0.json").write_bytes((json.dumps(abi, indent=2) + "\n").encode())
        if output.exists() or output.is_symlink():
            raise Diagnostic("OUTPUT_EXISTS", "Choose a new export directory")
        stage.rename(output)
    return {"ok": True, "output": str(output), "manifest": abi}
