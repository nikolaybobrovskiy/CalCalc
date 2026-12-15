"""Lower parsed AK0 to safe Rust. Never paste source text into the host program."""

import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from ak_batch import checked_storage, choose_batch
from ak_batch_native import batch_main
from ak_fusion import choose_fusion
from ak_layout import choose_layout
from ak_layout_native import column_types
from ak_parallel_native import parallel_driver, plan_kernel, read_records, runtime
from ak_simd import observe, reachable_plans, reduction_fold, selection, striped
from ak_stream import checked_stream_plan, choose_stream, seed_of
from ak_stream_native import input_reader
from ak_syntax import (
    I64,
    WRITE,
    Aggregate,
    Diagnostic,
    Relation,
    is_slice,
    item_type,
    record_slice,
)

RUST = {
    "i64": "i64",
    "bool": "bool",
    "[i64]": "&[i64]",
    "read Slice[i64]": "&[i64]",
    "write Slice[i64]": "&mut [i64]",
}
ARITH = {"+": "wrapping_add", "-": "wrapping_sub", "*": "wrapping_mul"}
FLAGS = ["--edition=2021", "-C", "opt-level=3", "-C", "codegen-units=1"]


def rust_type(ty):
    if record_slice(ty):
        return f"&[{rust_type(item_type(ty))}]"
    nested = type_args(ty.args)
    return RUST.get(ty.name, "t_" + ty.name) + nested


def type_args(args):
    return "<" + ", ".join(map(rust_type, args)) + ">" if args else ""


def type_params(decl):
    params = ", ".join(f"t_{p.text}: Copy" for p in decl.generics)
    return f"<{params}>" if params else ""


def exact_copy(expr):
    """Recognize strictly the entire prefix copy, never an arbitrary map."""
    if expr.kind != "for" or expr.names[1].text != "..":
        return False
    start, end, step, _ = expr.args
    if (
        start.kind != "integer"
        or int(start.token.text) != 0
        or end.kind != "length"
        or step.kind != "store"
    ):
        return False
    at, value, tail = step.args
    if tail.kind != "unit" or value.kind != "load" or value.token.text != end.token.text:
        return False
    return all(
        x.kind == "variable" and x.token.text == expr.names[0].text for x in (at, value.args[0])
    )


def emit(expr, guard=None, program=None, access=None, loop_probe=None, columns=False):
    parts = [emit(child, guard, program, access, loop_probe, columns) for child in expr.args]
    names = ["v_" + t.text for t in expr.names]
    word = expr.token.text
    generic = "::" + type_args(expr.type_args) if expr.type_args else ""
    match expr.kind:
        case "unit":
            return "()"
        case "length":
            return f"(v_{word}.len() as i64)"
        case "load" | "store":
            index = parts[0]
            if access:
                index = access(expr, index)
            if expr.kind == "load":
                if columns:
                    return f"v_{word}.at(({index}) as usize)"
                return f"v_{word}[({index}) as usize]"
            return (
                f"({{ let ak_at=({index}) as usize; let ak_value={parts[1]}; "
                f"v_{word}[ak_at]=ak_value; {parts[2]} }})"
            )
        case "for":
            start, stop, step, tail = parts
            if loop_probe and expr.invariants:
                return loop_probe(expr, start, stop, step, tail)
            if access is None and exact_copy(expr):
                dst, src = expr.args[2].token.text, expr.args[1].token.text
                return f"({{ v_{dst}[..v_{src}.len()].copy_from_slice(v_{src}); {tail} }})"
            index, op = expr.names
            return f"({{ for v_{index.text} in ({start}){op.text}({stop}) {{ {step}; }} {tail} }})"
        case "boolean":
            return "true" if word == "true" else "false"
        case "integer":
            return f"({word}i64)"
        case "variant":
            payload = f"({parts[0]})" if parts else ""
            return f"t_{word}{generic}::e_{expr.names[0].text}{payload}"
        case "match":
            arms = []
            for pat, value in zip(expr.patterns, parts[1:]):
                var = f"(v_{pat.binding.text})" if pat.binding else ""
                arms.append(f"t_{pat.owner.text}::e_{pat.variant.text}{var} => {value}")
            return f"(match {parts[0]} {{ {', '.join(arms)} }})"
        case "record":
            fields = ", ".join(f"f_{tok.text}: {value}" for tok, value in zip(expr.names, parts))
            return f"(t_{word}{generic} {{ {fields} }})"
        case "field":
            return f"({parts[0]}).f_{word}"
        case "variable":
            return "v_" + word
        case "call":
            if program and id(expr) in program.buffer_calls:
                # Bind scalar arguments before reborrowing outputs, so even
                # calls like fill(dst, dst.length) are legal safe Rust.
                setup = []
                for i, (_, ty) in enumerate(program.functions[word].params):
                    if not is_slice(ty):
                        setup.append(f"let ak_arg{i}={parts[i]};")
                        parts[i] = f"ak_arg{i}"
                    elif ty == WRITE:
                        parts[i] = "&mut *" + parts[i]
                return f"({{ {' '.join(setup)} k_{word}{generic}({', '.join(parts)}) }})"
            return f"k_{word}{generic}({', '.join(parts)})"
        case "binary":
            a, b = parts
            if word in ARITH:
                if guard:
                    return guard(expr.token, a, b)
                return f"({a}).{ARITH[word]}({b})"
            return f"({a} {word} {b})"
        case "if":
            cond, yes, no = parts
            return f"(if {cond} {{ {yes} }} else {{ {no} }})"
        case "let":
            value, rest = parts
            return f"({{ let {names[0]} = {value}; {rest} }})"
        case "fold":
            seq, initial, step = parts
            acc, item = names
            if columns:
                return (
                    f"({{ let ak_seq = {seq}; let mut {acc} = {initial}; "
                    f"for ak_i in 0..ak_seq.len() {{ let {item}=ak_seq.at(ak_i); {acc} = {step}; }} {acc} }})"
                )
            # Keep evaluation order and evaluate both operands just once. The
            # temporary is outside the v_ namespace reserved for AK0 variables.
            return (
                f"({{ let ak_seq = {seq}; let mut {acc} = {initial}; "
                f"for &{item} in ak_seq {{ {acc} = {step}; }} {acc} }})"
            )
        case _:
            raise AssertionError(expr.kind)


MEDIAN = """
fn k_median(input: &[i64]) -> i64 {
    if input.is_empty() { return 0; }
    let mut scratch = input.to_vec();
    scratch.sort_unstable();
    scratch[(scratch.len() - 1) / 2]
}
"""


def vector_widths(program, mode, cpu, columns):
    widths = selection(program, mode, cpu) if mode is not None else {}
    if columns and program.layout_plan["leaf"] in widths:
        # The striped two-record loop requires an interleaved slice. Let LLVM
        # vectorize the column loop instead, with the same evidence checks.
        widths[program.layout_plan["leaf"]] = 0
    return widths


def declarations(program, *, batch=False, library=False):
    # Only the FFI trampoline can opt out. Executables still forbid unsafe Rust.
    policy = (
        "#![deny(unsafe_code, unsafe_op_in_unsafe_fn)]" if library else "#![forbid(unsafe_code)]"
    )
    lines = [policy, "#![allow(unused, non_snake_case, non_camel_case_types)]"]
    if batch:
        lines.append(MEDIAN)
        if program.parallel_plans:
            lines.append(runtime())
    for decl in program.types.values():
        if decl.kind == "struct":
            if library:
                lines.append("#[repr(C)]")
            fields = ", ".join(f"f_{t.text}: {rust_type(ty)}" for t, ty in decl.members)
        else:
            fields = ", ".join(
                f"e_{t.text}({rust_type(ty)})" if ty else f"e_{t.text}" for t, ty in decl.members
            )
        lines.append(
            f"#[derive(Clone, Copy)] {decl.kind} t_{decl.name.text}{type_params(decl)} {{ {fields} }}"
        )
    return lines


def kernels_v2(program):
    """Lower the checked scalar/flat-record v2 subset to fallible safe Rust."""
    # These are introduced by the v2 frontend; keep the v1 backend importable
    # while that frontend is being developed independently.
    from ak_syntax import DECIMAL96, decimal_parts

    def ty(t):
        return "decimal96::Dec96" if t == DECIMAL96 else rust_type(t)

    def expression(e):
        word = e.token.text
        if e.kind == "decimal":
            parts = decimal_parts(e.token)
            return f"decimal96::Dec96::from_parts({', '.join(str(x) for x in parts)})"
        if e.kind == "integer":
            return f"({word}i64)"
        if e.kind == "boolean":
            return word
        if e.kind == "variable":
            return f"v_{word}"
        if e.kind == "neg":
            value = expression(e.args[0])
            if program.expr_types[id(e.args[0])] == DECIMAL96:
                return (
                    f"{{ let ak_value = {value}; decimal96::Dec96::from_parts("
                    "ak_value.lo, ak_value.mid, ak_value.hi, ak_value.flags ^ 0x8000_0000) }"
                )
            return f"({value}).wrapping_neg()"
        if e.kind == "call" and word == "round":
            value, digits, mode = e.args
            modes = {"to_even": "ROUND_TO_EVEN", "away_from_zero": "ROUND_AWAY_FROM_ZERO"}
            return (
                f"decimal96::round({expression(value)}, {expression(digits)}, "
                f"decimal96::{modes[mode.token.text]})?"
            )
        if e.kind == "try":
            # Only decimal overflow is recovered; every other status propagates.
            body, fallback = (expression(child) for child in e.args)
            result = ty(program.expr_types[id(e)])
            return (
                f"(match (|| -> Result<{result}, i32> {{ Ok({body}) }})() {{ Ok(ak_ok) => ak_ok, "
                f"Err(decimal96::STATUS_DECIMAL_OVERFLOW) => {fallback}, "
                "Err(ak_status) => return Err(ak_status) })"
            )
        parts = [expression(child) for child in e.args]
        if e.kind == "not":
            return f"(!{parts[0]})"
        if e.kind == "call" and word == "decimal_from_i64":
            return f"decimal96::from_i64({parts[0]})"
        if e.kind == "call":
            target = "decimal96::has_max_decimals" if word == "has_max_decimals" else f"k_{word}"
            return f"{target}({', '.join(parts)})?"
        if e.kind == "binary":
            left, right = parts
            if word in ("&&", "||"):
                return f"({left} {word} {right})"
            if program.expr_types[id(e.args[0])] == DECIMAL96:
                if word in ("+", "-", "*", "/"):
                    op = {"+": "add", "-": "sub", "*": "mul", "/": "div"}[word]
                    return f"decimal96::{op}({left}, {right})?"
                return f"(decimal96::cmp({left}, {right})? {word} 0)"
            if word in ("/", "%"):
                # Truncating; zero divisor and MIN / -1 (or MIN % -1) are statuses.
                op = "checked_div" if word == "/" else "checked_rem"
                return (
                    f"{{ let ak_lhs: i64 = {left}; let ak_rhs: i64 = {right}; "
                    "if ak_rhs == 0 { return Err(decimal96::STATUS_DIVIDE_BY_ZERO); } "
                    f"ak_lhs.{op}(ak_rhs).ok_or(decimal96::STATUS_PRECONDITION_FAILED)? }}"
                )
            if word in ARITH:
                return f"({left}).{ARITH[word]}({right})"
            return f"({left} {word} {right})"
        if e.kind == "record":
            fields = ", ".join(f"f_{name.text}: {value}" for name, value in zip(e.names, parts))
            return f"t_{word} {{ {fields} }}"
        if e.kind == "field":
            return f"({parts[0]}).f_{word}"
        if e.kind == "if":
            cond, yes, no = parts
            return f"(if {cond} {{ {yes} }} else {{ {no} }})"
        if e.kind == "let":
            value, rest = parts
            return f"{{ let v_{e.names[0].text} = {value}; {rest} }}"
        raise AssertionError(e.kind)

    lines = []
    for decl in program.types.values():
        fields = ", ".join(f"pub f_{name.text}: {ty(field)}" for name, field in decl.members)
        lines.append(
            "#[allow(non_camel_case_types, non_snake_case)]\n"
            f"#[repr(C)] #[derive(Clone, Copy)] pub struct t_{decl.name.text} {{ {fields} }}"
        )
    for fn in program.functions.values():
        params = ", ".join(f"v_{name.text}: {ty(arg)}" for name, arg in fn.params)
        checks = " ".join(
            f"if !({expression(requirement)}) {{ return Err(1); }}"
            for requirement in fn.requires_exprs
        )
        visibility = "pub " if fn.exported else ""
        lines.append(
            "#[allow(dead_code, non_snake_case, unused_variables, unused_parens)]\n"
            f"{visibility}fn k_{fn.name.text}({params}) -> Result<{ty(fn.result)}, i32> "
            f"{{ {checks} Ok({expression(fn.body)}) }}"
        )
    return "\n".join(lines) + "\n"


def kernels(
    program,
    instrument=None,
    guard=None,
    access=None,
    loop_probe=None,
    *,
    probe_workers=0,
    simd=None,
    cpu="portable",
    layout="aos",
    fusion="off",
    library=False,
):
    if fusion != "off":
        if any(hook is not None for hook in (instrument, guard, access, loop_probe)):
            raise Diagnostic("FUSION_PROBE", "The contract harness requires the original functions")
        program, _ = choose_fusion(program, fusion)
    # The legacy low-level emitter and observer retain their original scalar source.
    if simd is not None and (instrument or guard or access or loop_probe):
        raise Diagnostic("SIMD_PROBE", "Do not instrument a transformed kernel")
    columns = layout != "aos" and choose_layout(program, layout)["selected"] == "soa"
    if columns and any(hook is not None for hook in (instrument, guard, access, loop_probe)):
        raise Diagnostic("LAYOUT_PROBE", "The contract harness requires the original row interface")
    widths = vector_widths(program, simd, cpu, columns)
    if probe_workers and (
        instrument is None or type(probe_workers) is not int or probe_workers < 1
    ):
        raise Diagnostic(
            "PARALLEL_SCHEDULE", "Worker overrides in kernels are only for test probes"
        )
    if program.parallel_sites and (
        program.contract_problem or program.parallel_plans.keys() != program.parallel_sites.keys()
    ):
        raise Diagnostic("PARALLEL_UNPROVEN", "Cannot lower an uncertified parallel reduction")
    if program.contract_problem and instrument is None:
        raise Diagnostic(
            program.contract_problem["code"], "Unproved program may only enter the boundary harness"
        )
    lines = declarations(program, batch=True, library=library)
    if columns:
        lines.append(
            column_types(program.layout_plan, parallel=program.entry.body.kind == "parallel")
        )
    for fn in program.functions.values():
        projected = columns and fn.name.text in (
            program.layout_plan["entry"],
            program.layout_plan["leaf"],
        )
        params = ", ".join(f"v_{t.text}: {rust_type(ty)}" for t, ty in fn.params)
        if projected:
            params = f"v_{fn.params[0][0].text}: AkColumns<'_>"
        wrap = None
        if guard and fn.name.text in program.overflow_roots:

            def wrap(token, left, right, owner=fn):
                return guard(owner, token, left, right)

        if fn.body.kind == "parallel":
            plan = program.parallel_plans[fn.name.text]
            lines.append(plan_kernel(fn.name.text, params, rust_type(fn.result), plan))
            body = f"ak_plan_{fn.name.text}(v_{plan['input']}, {probe_workers}, false)"
        else:
            body = emit(
                fn.body,
                wrap,
                program,
                access(fn) if access else None,
                loop_probe(fn) if loop_probe else None,
                columns=projected,
            )
        if fn.name.text in widths:
            width = widths[fn.name.text]
            if width:
                # Keep the short-input fallback out of the audited long-loop symbol.
                helper = "ak_short_" + fn.name.text
                lines.append(
                    f"#[inline(never)] fn {helper}({params}) -> {rust_type(fn.result)} {{ {body} }}"
                )
                short = f"{helper}(v_{fn.params[0][0].text})"
                body = striped(fn, program.simd_plans[fn.name.text], width, short)
            # Keep a separately identifiable function in the actual executable.
            lines.append("#[inline(never)]")
        if instrument is not None:
            body = instrument(fn, body)
        lines.append(
            f"fn k_{fn.name.text}{type_params(fn)}({params}) -> {rust_type(fn.result)} {{ {body} }}"
        )
    return "\n".join(lines) + "\n"


DRIVER = r"""
fn main() {
    let mut args = Vec::<i64>::new();
    for arg in std::env::args().skip(1) {
        match arg.parse() {
            Ok(value) => args.push(value),
            Err(_) => { eprintln!("expected a signed 64-bit integer"); std::process::exit(2); }
        }
    }
    println!("{}", k_main(&args));
}
"""


def total_name(c):
    return "ak_total_" + c.projection if c.projection else "ak_total"


def value_expr(c):
    return "value.f_" + c.projection if c.projection else "value"


def scalar_error(entry):
    # The original unchecked scalar-result driver had a distinct diagnostic.
    if len(entry.params) == 1 and entry.result == I64 and entry_checks(entry) == "true":
        return "expected a signed 64-bit integer"
    return "expected a signed integer"


def read_argument(program, ty, scan):
    if not record_slice(ty):
        return (
            f'let Ok(value)=arg.parse::<i64>() else {{ eprintln!("{scalar_error(program.entry)}"); std::process::exit(2) }}; '
            "if into {ak_output.push(value)} else {" + scan + " ak_input.push(value)}"
        )
    return parse_record(program, item_type(ty)) + f" {scan} ak_input.push(value);"


def parse_record(program, record):
    # Parse one complete record per token, in declaration order. Do not zip
    # independent arrays: every component must come from the same input row.
    lines = ["let mut parts=arg.split(':');"]
    fields = []
    for key in program.table.members[record.name]:
        lines.append(
            f"let Some(ak_part_{key})=parts.next().and_then(|v| v.parse::<i64>().ok()) else {{ "
            f'eprintln!("expected signed integer for {key}"); std::process::exit(2) }};'
        )
        fields.append(f"f_{key}:ak_part_{key}")
    lines.append(
        'if parts.next().is_some() {eprintln!("too many record fields");std::process::exit(2);}'
    )
    lines.append(f"let value={rust_type(record)} {{ {', '.join(fields)} }};")
    return " ".join(lines)


def entry_checks(entry, *, streaming=False):
    lengths = {
        p.text + ".length": name
        for (p, ty), name in zip(entry.params, ("ak_input", "ak_output"))
        if is_slice(ty)
    }

    def term(value):
        if isinstance(value, int):
            return f"({value}i128)"
        if isinstance(value, str):
            if entry.updates:
                root, field = value.split(".")
                local = "ak_state" if root == entry.params[0][0].text else "ak_row"
                return f"({local}.f_{field} as i128)"
            if value in entry.scalar_names and value not in lengths:
                return "(ak_scalar as i128)"
            if streaming:
                return "(ak_count as i128)"
            return f"({lengths[value]}.len() as i128)"
        operation = {"+": "checked_add", "-": "checked_sub", "*": "checked_mul"}[value.op]
        return f"({term(value.left)}).{operation}({term(value.right)})?"

    def comparison(pred):
        return f"({term(pred.left)} {pred.op} {term(pred.right)})"

    tests = []
    for c in entry.contracts:
        if c.keyword.text != "requires":
            continue
        if isinstance(c, Aggregate):
            test = "ak_elements_ok" if c.binder else f"({total_name(c)} {c.op} ({c.limit}i128))"
        elif isinstance(c, Relation):
            test = comparison(c.test)
            if c.guard:
                test = f"!{comparison(c.guard)} || {test}"
        else:
            test = f"({term(c.label)} >= {term(c.low)} && {term(c.label)} <= {term(c.high)})"
        tests.append(f"(|| -> Option<bool> {{ Some({test}) }})().unwrap_or(false)")
    return " && ".join(tests) or "true"


def print_record(program, entry):
    fields = list(program.table.members[entry.result.name])
    template = "{{" + ",".join(f'"{key}":{{}}' for key in fields) + "}}"
    values = ", ".join(f"ak_record.f_{key}" for key in fields)
    return f'println!(r#"{template}"#, {values});'


def update_driver(program, entry):
    """The driver owns input validation. The kernel accepts two records by value."""
    state, row = (ty for _, ty in entry.params)
    initial = 'eprintln!("expected --state STATE followed by rows"); std::process::exit(2)'
    if entry.incremental:
        law = program.append_laws[entry.name.text]
        # For a singleton the i64 total is the input itself. The append proof
        # disallows any additional batch requirements beyond these bounds.
        valid = " && ".join(f"value.f_{k} >= 0" for k in law["nonnegative_columns"]) or "true"
        initial = f"""
            let Some(arg) = args.next() else {{ invalid() }};
            {parse_record(program, row)}
            if !({valid}) {{ invalid() }}
            k_{entry.incremental.text}(&[value])
        """
    if entry.composes:
        initial = f"""{{
            let Some(arg) = args.next() else {{ invalid() }};
            {parse_record(program, state)}
            if args.peek().is_none() {{ invalid() }}
            value
        }}"""
    else:
        initial = f"""if args.peek().map(String::as_str) == Some("--state") {{
        args.next();
        let Some(arg) = args.next() else {{ eprintln!("missing state"); std::process::exit(2) }};
        {parse_record(program, state)}
        if args.peek().is_none() {{ invalid() }}
        value
    }} else {{ {initial} }}"""
    return rf"""
fn invalid() -> ! {{
    println!("{{}}", r#"{{"ok":false,"code":"PRECONDITION_FAILED"}}"#);
    std::process::exit(2)
}}
fn main() {{
    let mut args = std::env::args().skip(1).peekable();
    let mut ak_state = {initial};
    for arg in args {{
        {parse_record(program, row)}
        let ak_row = value;
        if !({entry_checks(entry)}) {{ invalid() }}
        ak_state = k_{entry.name.text}(ak_state, ak_row);
    }}
    let ak_record = ak_state;
    {print_record(program, entry)}
}}
"""


def input_validation(entry):
    # The driver has exactly one read input. Fuse all element/total checks
    # with parsing, outside the trusted kernel. Every representable length
    # times any i64 element fits i128, even when the final sum exceeds i64.
    setup, scan = [], []
    totals = {total_name(c): value_expr(c) for c in entry.aggregates if c.predicate == "sum"}
    for key, value in totals.items():
        setup.append(f"let mut {key}=0i128;")
        scan.append(f"{key} += {value} as i128;")
    tests = [
        f"(({value_expr(c)} as i128) {c.op} ({c.limit}i128))" for c in entry.aggregates if c.binder
    ]
    if tests:
        setup.append("let mut ak_elements_ok=true;")
        scan.append("ak_elements_ok &= " + " && ".join(tests) + ";")
    return " ".join(setup), " ".join(scan)


def checked_stream_op(token, left, right):
    method = {"+": "checked_add", "-": "checked_sub", "*": "checked_mul"}[token.text]
    return f"({left}).{method}({right})?"


def streaming_source(program, plan):
    """Lower only the checked seed and transition, before any batch striping."""
    plan = checked_stream_plan(program, plan)
    fn = program.entry
    fold = reduction_fold(fn)
    source, ty = fn.params[0]
    row = rust_type(item_type(ty))
    result = rust_type(fn.result)
    acc, item = fold.names
    start = emit(seed_of(fn.body), checked_stream_op, program)
    update = emit(fold.args[2], checked_stream_op, program)
    first = plan["seed"] == "first_row"
    # A one-row borrow suffices for every permitted seed access (literal 0).
    arg = f"value:{row}" if first else ""
    bind = f"let v_{source.text}=std::slice::from_ref(&value);" if first else ""
    initial = "None" if first else "ak_start()"
    on_first = "if ak_count==1 {ak_state=ak_start(value);}" if first else ""
    parse = (
        parse_record(program, item_type(ty))
        if record_slice(ty)
        else ("let Ok(value)=arg.parse::<i64>() else {ak_parse_error(0)};")
    )
    reader, read = input_reader(plan, row, parse, scalar_error(fn))
    setup, scan = input_validation(fn)
    checks = entry_checks(fn, streaming=True)
    output = print_record(program, fn) if fn.result != I64 else 'println!("{}",ak_record);'
    return (
        "\n".join(declarations(program))
        + reader
        + rf"""
fn ak_start({arg})->Option<{result}> {{ {bind} Some({start}) }}
fn ak_step(v_{acc.text}:{result},v_{item.text}:{row})->Option<{result}> {{ Some({update}) }}
fn main() {{
    let mut ak_count=0i64;
    let mut ak_state:Option<{result}>={initial};
    {setup}
    let mut ak_accept=|value:{row}| {{
        ak_count=ak_count.checked_add(1).unwrap_or_else(||ak_usage());
        {scan}
        {on_first}
        ak_state=ak_state.and_then(|s|ak_step(s,value));
    }};
    {read}
    let Some(ak_record)=ak_state.filter(|_| {checks}) else {{
        println!("{{{{\"ok\":false,\"code\":\"PRECONDITION_FAILED\",\"source_length\":{{}},\"destination_length\":0,\"destination\":[]}}}}",ak_count);
        std::process::exit(2);
    }};
    {output}
}}
"""
    )


def batch_source(program, batch, layout, simd="auto", cpu="portable"):
    """Use the actual optimized leaf and the same reader as row streaming."""
    plan, cap, layout = checked_storage(program, batch, layout, simd)
    fn = program.entry
    ty = fn.params[0][1]
    row = rust_type(item_type(ty))
    parse = (
        parse_record(program, item_type(ty))
        if record_slice(ty)
        else "let Ok(value)=arg.parse::<i64>() else {ak_parse_error(0)};"
    )
    reader = input_reader(plan, row, parse, scalar_error(fn), batch=True)
    setup, scan = input_validation(fn)
    checks = entry_checks(fn, streaming=True)
    output = print_record(program, fn) if fn.result != I64 else 'println!("{}",ak_record);'
    code = kernels(program, simd=simd, cpu=cpu, layout=layout["mode"])
    return code + batch_main(
        plan, cap, layout, row, rust_type(fn.result), reader, setup, scan, checks, output
    )


def driver(program, *, layout="aos", fusion="off"):
    if fusion != "off":
        program, _ = choose_fusion(program, fusion)
    columns = layout != "aos" and choose_layout(program, layout)["selected"] == "soa"
    entry = program.entry
    if entry.updates:
        return update_driver(program, entry)
    scalar = len(entry.params) == 2 and entry.params[1][1] == I64
    two = len(entry.params) == 2 and entry.params[1][1] == WRITE
    checks = entry_checks(entry)
    source_type = entry.params[0][1]
    if (
        entry.result == I64
        and not two
        and not scalar
        and checks == "true"
        and not record_slice(source_type)
        and not entry.aggregates
    ):
        return DRIVER.replace("k_main(", f"k_{entry.name.text}(")
    storage = (
        "AkInput::default()" if columns else f"Vec::<{rust_type(item_type(source_type))}>::new()"
    )
    input_arg = "ak_input.view()" if columns else "&ak_input"
    setup, scan = input_validation(entry)
    if entry.body.kind == "parallel":
        return parallel_driver(
            entry.name.text,
            storage,
            input_arg,
            setup,
            read_argument(program, source_type, scan),
            checks,
            print_record(program, entry),
        )
    # The optional i64 is named so it cannot be confused with a slice element.
    switch = required = ""
    if scalar:
        flag = "--" + entry.params[1][0].text
        setup += " let mut ak_arg:Option<i64>=None;"
        switch = r"""
        if arg=="FLAG" {
            if ak_arg.is_some() { eprintln!("duplicate scalar argument"); std::process::exit(2); }
            let Some(number)=ak_args.next().and_then(|v| v.parse::<i64>().ok()) else {
                eprintln!("expected a signed integer after scalar flag"); std::process::exit(2);
            };
            ak_arg=Some(number); continue;
        }
        """.replace("FLAG", flag)
        required = 'let Some(ak_scalar)=ak_arg else { eprintln!("missing scalar argument"); std::process::exit(2); };'
    parse = read_argument(program, source_type, scan)
    if not scalar and not two and (record_slice(source_type) or entry.aggregates):
        input_loop = r"""
    use std::io::BufRead;
    fn ak_usage()->! { eprintln!("expected --stdin or record arguments");std::process::exit(2) }
    let mut args=std::env::args().skip(1).peekable();
    let stdin=args.next_if(|s| s=="--stdin").is_some();
""" + read_records(parse)
    else:
        input_loop = (
            r"""
    let mut ak_args=std::env::args().skip(1);
    while let Some(arg)=ak_args.next(){
        SCALAR_SWITCH
        if TWO && !into && arg=="--into" { into=true; continue; }
        READ_ARGUMENT
    }
""".replace("SCALAR_SWITCH", switch)
            .replace("TWO", str(two).lower())
            .replace("READ_ARGUMENT", parse)
        )
    prelude = (
        r"""
fn main(){
    let mut ak_input=INPUT_STORAGE;
    let mut ak_output=Vec::<i64>::new();
    let mut into=false;
    SETUP
    INPUT_LOOP
    REQUIRE_SCALAR
    if TWO && !into { ak_output.resize(ak_input.len(),0); }
    if !(CHECKS) {
        println!("{{\"ok\":false,\"code\":\"PRECONDITION_FAILED\",\"source_length\":{},\"destination_length\":{},\"destination\":{:?}}}",ak_input.len(),ak_output.len(),ak_output);
        std::process::exit(2);
    }
""".replace("TWO", str(two).lower())
        .replace("CHECKS", checks)
        .replace("SETUP", setup)
        .replace("REQUIRE_SCALAR", required)
        .replace("INPUT_STORAGE", storage)
        .replace("INPUT_LOOP", input_loop)
    )
    if entry.result != I64:
        args = input_arg + (",ak_scalar" if scalar else "")
        return (
            prelude
            + f"let ak_record=k_{entry.name.text}({args}); {print_record(program, entry)} }}\n"
        )
    if scalar:
        return prelude + f'println!("{{}}", k_{entry.name.text}(&ak_input,ak_scalar)); }}\n'
    if not two:
        return prelude + f'println!("{{}}", k_{entry.name.text}({input_arg})); }}\n'
    return (
        prelude
        + f"let result=k_{entry.name.text}(&ak_input,&mut ak_output);"
        + r"""
    println!("{{\"ok\":true,\"result\":{},\"source\":{:?},\"destination\":{:?}}}",result,ak_input,ak_output);
}
"""
    )


def simd_flags(mode, cpu):
    flags = []
    if cpu == "native":
        flags.extend(["-C", "target-cpu=native"])
    if mode == "off":
        flags.extend(["-C", "no-vectorize-loops", "-C", "no-vectorize-slp"])
    return flags


def build_program(
    program,
    output,
    mode="auto",
    cpu="portable",
    layout="auto",
    fusion="auto",
    stream="auto",
    batch_size=None,
):
    """Publish only after inspecting the same compiler invocation that linked the binary."""
    if output.exists():
        raise Diagnostic("OUTPUT_EXISTS", "Choose a new output path")
    # Decide once, then use the same checked graph for reachability, layout,
    # SIMD evidence, the kernel and its input driver. Keep source probes separate.
    source = program
    program, fusion_report = choose_fusion(source, fusion)
    plans = reachable_plans(program)
    decision = choose_layout(program, layout)
    widths = vector_widths(program, mode, cpu, decision["selected"] == "soa")
    flags = simd_flags(mode, cpu)
    batch = choose_batch(source, program, stream, decision, mode, batch_size, cpu)
    streaming = choose_stream(
        source, program, "auto" if stream == "batch" else stream, layout, mode
    )
    if batch["selected"]:
        streaming = {
            "mode": stream,
            "selected": "batched",
            "reason": batch["reason"],
            "buffered_rows": batch["capacity"],
            "publish": "after_validation",
        }
    report = {"mode": mode, "cpu": cpu, "kernels": {}, "batch": batch}
    if streaming["selected"] == "streaming":
        code = streaming_source(program, streaming)
        build(code, output, extra_flags=flags)
        physical = {
            "mode": layout,
            "selected": "none",
            "reason": "streaming",
            "stored_fields": [],
            "stored_bytes": 0,
            "input_strategy": "streaming",
        }
        return {**report, "layout": physical, "fusion": fusion_report, "stream": streaming}
    if batch["selected"]:
        code = batch_source(program, batch, decision, mode, cpu)
    else:
        code = kernels(program, simd=mode, cpu=cpu, layout=layout) + driver(program, layout=layout)
    link_kernels(code, output, report, plans, widths)
    return {**report, "layout": decision, "fusion": fusion_report, "stream": streaming}


def link_kernels(code, output, report, plans, widths, *, library=False):
    """Inspect the exact optimized code linked for either host interface."""
    mode = report["mode"]
    flags = simd_flags(mode, report["cpu"])
    for name, p in plans.items():
        if p["status"] != "eligible" or mode == "off":
            record = {"lowering": "original", "status": "disabled" if mode == "off" else "fallback"}
            if "reason" in p:
                record["reason"] = p["reason"]
            report["kernels"][name] = record

    def inspect_output(ir, assembly):
        for name, width in widths.items():
            result = observe(name, plans[name], ir, assembly)
            result["lowering"] = "striped" if width else "original"
            if width:
                result["logical_lanes"] = width
            report["kernels"][name] = result
        if mode == "require" and any(
            r["status"] != "confirmed" for r in report["kernels"].values()
        ):
            raise Diagnostic(
                "SIMD_UNCONFIRMED",
                "Missing packed reduction evidence in a reachable kernel",
                simd=report,
            )

    build(
        code,
        output,
        extra_flags=flags,
        library=library,
        inspect_output=inspect_output if widths and mode != "off" else None,
    )


def build(source, output, *, extra_flags=(), inspect_output=None, library=False):
    if output.exists():
        raise Diagnostic("OUTPUT_EXISTS", "Choose a new output path")
    with tempfile.TemporaryDirectory() as work:
        binary = Path(work) / ("kernel.exe" if os.name == "nt" else "kernel")
        if library:
            binary = Path(work) / ("kernel" + output.suffix)
            extra_flags = [*extra_flags, "--crate-type=cdylib", "-C", "panic=unwind"]
        emit_args = (
            [f"--emit=asm=kernel.s,llvm-ir=kernel.ll,link={binary.name}"]
            if inspect_output
            else ["-o", str(binary)]
        )
        proc = subprocess.run(
            ["rustc", *FLAGS, *extra_flags, "--crate-name", "ak0", "-", *emit_args],
            cwd=work,
            input=source,
            text=True,
            encoding="utf-8",
            errors="replace",
            capture_output=True,
            timeout=60,
            check=False,
        )
        if proc.returncode:
            raise Diagnostic("BACKEND", proc.stderr.strip())
        if inspect_output:
            inspect_output(
                *[
                    (Path(work) / name).read_text(encoding="utf-8", errors="replace")
                    for name in ("kernel.ll", "kernel.s")
                ]
            )
        with binary.open("rb") as src, output.open("xb") as dst:
            shutil.copyfileobj(src, dst)
        if os.name != "nt":
            output.chmod(output.stat().st_mode | 0o100)


def build_wasm(source, output):
    """Compile a #![no_std] AK0/0.21 crate directly to wasm32-unknown-unknown cdylib."""
    if output.exists():
        raise Diagnostic("OUTPUT_EXISTS", "Choose a new output path")
    with tempfile.TemporaryDirectory() as work:
        binary = Path(work) / "kernel.wasm"
        proc = subprocess.run(
            [
                "rustc",
                "--edition=2021",
                "--target",
                "wasm32-unknown-unknown",
                "--crate-type=cdylib",
                "-C",
                "opt-level=s",
                "-C",
                "lto=fat",
                "-C",
                "codegen-units=1",
                "-C",
                "panic=abort",
                "--crate-name",
                "ak0",
                "-",
                "-o",
                str(binary),
            ],
            cwd=work,
            input=source,
            text=True,
            encoding="utf-8",
            errors="replace",
            capture_output=True,
            timeout=60,
            check=False,
        )
        if proc.returncode:
            raise Diagnostic("BACKEND", proc.stderr.strip())
        with binary.open("rb") as src, output.open("xb") as dst:
            shutil.copyfileobj(src, dst)
