"""Semantic SIMD eligibility. These are value proofs, not backend instruction claims."""

import platform
import re

from ak_collections import nodes
from ak_logic import input_zones
from ak_reductions import domain, fits, subset_bounds
from ak_syntax import I64, Diagnostic, item_type, readable, record_slice


def reduction_fold(fn):
    body = fn.body
    while body.kind == "let":
        body = body.args[1]
    return body if body.kind == "fold" else None


def plan_for(program, fn):
    fold = reduction_fold(fn)
    if fold is None:
        return None
    name = fn.name.text

    def skip(why):
        return {"status": "fallback", "reason": why}

    if sum(e.kind in ("fold", "for", "parallel") for e in nodes(fn.body)) != 1:
        return skip("multiple_loops")
    if fn.generics or len(fn.buffers) != 1 or program.calls[name] or program.effects(name):
        return skip("not_a_pure_direct_fold")
    source, ty = next(iter(fn.buffers.items()))
    if (
        not readable(ty)
        or fold.args[0].kind != "variable"
        or fold.args[0].token.text != source
        or any(t != I64 and t != ty for _, t in fn.params)
    ):
        return skip("not_a_direct_read_slice")
    claims = [c for c in fn.aggregates if c.keyword.text == "ensures"]
    if fn.result == I64:
        if (
            len(claims) != 1
            or claims[0].predicate not in ("result_sum", "result_min", "result_max")
            or claims[0].field
        ):
            return skip("missing_scalar_sum")
    elif not claims or set(program.table.members.get(fn.result.name, {})) != {
        c.field for c in claims
    }:
        return skip("incomplete_record")
    if any(c.target != source for c in claims):
        return skip("different_source")
    # All callers have already discharged the ordinary pre/postconditions.
    # Any horizontal node sums a disjoint subset, not necessarily a prefix.
    zones = input_zones(fn, arithmetic=True)
    lengths = [z.interval(source + ".length") for z in zones]
    outputs = []
    for c in claims:
        op = c.predicate.removeprefix("result_")
        item = {"field": c.field, "op": op, "projection": c.projection, "role": "reduce"}
        if op == "sum":
            facts = domain(fn, source, c.projection)
            spans = [subset_bounds(facts, interval) for interval in lengths]
            if not spans or not all(fits(s) for s in spans):
                return skip("lane_sum_range_unproved")
            item["subset_range"] = [str(min(s[0] for s in spans)), str(max(s[1] for s in spans))]
            if c.where:
                item["where"] = c.where.describe()
        elif op in ("min", "max"):
            if c.default is not None:
                item["empty_default"] = str(c.default)
            elif any(lo < 1 for lo, _ in lengths):
                return skip("empty_extremum")
        elif op in ("first", "last"):
            if any(lo < 1 for lo, _ in lengths):
                return skip("empty_endpoint")
            item["role"] = "ordered"
        elif op == "length":
            item["role"] = "length"
        else:
            return skip("unsupported_measure")
        outputs.append(item)
    if not any(o["role"] == "reduce" for o in outputs):
        return skip("no_lane_reduction")
    if not fn.no_heap or not fn.no_overflow:
        return skip("missing_kernel_guarantees")
    return {
        "status": "eligible",
        "input": source,
        "structured": record_slice(ty),
        "outputs": outputs,
    }


def simd_plans(program):
    plans = {}
    for name, fn in program.functions.items():
        try:
            entry = plan_for(program, fn)
        except Diagnostic as exc:
            if exc.data["code"] != "PROOF_LIMIT":
                raise
            # Resource limits in optional analysis cannot confer eligibility.
            entry = {"status": "fallback", "reason": "simd_proof_limit"}
        if entry:
            plans[name] = entry
    return plans


def validate_lanes(width, block, combine):
    """Replay one stripe: each row goes to one accumulator, each lane is drained once."""
    if (
        width not in (2, 8)
        or sorted(block) != list(range(width))
        or sorted(combine) != list(range(width))
    ):
        raise Diagnostic("SIMD_SCHEDULE", "Lane coverage is not a disjoint partition", width=width)
    # For n = q*w+r the block bijection covers [0,q*w), leaving exactly
    # the r rows of the suffix. The backend takes both views from one split.
    for r in range(width):
        if set(block) | set(range(width, width + r)) != set(range(width + r)):
            raise Diagnostic("SIMD_SCHEDULE", "Tail does not complete the vector prefix")


def reachable_plans(program):
    live = set()
    todo = [program.entry.name.text]
    while todo:
        name = todo.pop()
        if name not in live and name in program.functions:
            live.add(name)
            todo.extend(program.calls[name])
    return {k: v for k, v in program.simd_plans.items() if k in live}


def mixed_summary(plan):
    """One independent total and the nonempty extrema of a second column."""
    outputs = plan["outputs"]
    if not plan["structured"] or len(outputs) != 3:
        return None
    by_op = {o["op"]: o for o in outputs}
    if set(by_op) != {"sum", "max", "min"} or any(
        not o["projection"] or "where" in o or "empty_default" in o for o in outputs
    ):
        return None
    if (
        "subset_range" not in by_op["sum"]
        or by_op["max"]["projection"] != by_op["min"]["projection"]
        or by_op["sum"]["projection"] == by_op["min"]["projection"]
    ):
        return None
    return by_op


def lane_width(program, name, plan, mode, cpu):
    # Measured profitable shapes on the portable x86-64 backend. Never
    # force narrow lanes when LLVM is free to use the host's wider vectors.
    if (
        mode not in ("auto", "require")
        or cpu != "portable"
        or plan["status"] != "eligible"
        or platform.machine().lower() not in ("amd64", "x86_64")
    ):
        return 0
    fn = program.functions[name]
    outputs = plan["outputs"]
    if (
        name == program.fused_target
        and fn.body.kind == "fold"
        and len(fn.params) == 1
        and mixed_summary(plan)
        and len(program.table.members[item_type(fn.params[0][1]).name]) == 2
    ):
        return 2
    if (
        fn.body.kind != "fold"
        or len(fn.params) != 1
        or any(o["op"] != "sum" or "where" in o for o in outputs)
    ):
        return 0
    if not plan["structured"] and fn.result == I64:
        return 8
    if plan["structured"] and len(outputs) == 2:
        columns = set(program.table.members[item_type(fn.params[0][1]).name])
        if len(columns) == 2 and columns == {o["projection"] for o in outputs}:
            return 2
    return 0


def striped_extrema(fn, plan, summary, block, original):
    # Each lane's min and max can include row zero again by idempotence;
    # the sum uses only the disjoint partition, seeded with zero instead.
    source = "v_" + plan["input"]
    price = "f_" + summary["max"]["projection"]
    weight = "f_" + summary["sum"]["projection"]
    fields = ", ".join(
        f"f_{summary[op]['field']}: {local}"
        for op, local in (("sum", "ak_total"), ("max", "ak_hi"), ("min", "ak_lo"))
    )
    width = len(block)
    updates = " ".join(
        f"""
        ak_hi[{i}]=ak_hi[{i}].max(ak_block[{i}].{price});
        ak_lo[{i}]=ak_lo[{i}].min(ak_block[{i}].{price});
        ak_total[{i}]=ak_total[{i}].wrapping_add(ak_block[{i}].{weight});
    """
        for i in block
    )
    return f"""if {source}.len()<64 {{ {original} }} else {{
        let (ak_blocks,ak_tail)={source}.as_chunks::<{width}>();
        let mut ak_hi=[{source}[0].{price};{width}];
        let mut ak_lo=ak_hi;
        let mut ak_total=[0i64;{width}];
        for ak_block in ak_blocks {{ {updates} }}
        let mut ak_hi=ak_hi.into_iter().max().unwrap();
        let mut ak_lo=ak_lo.into_iter().min().unwrap();
        let mut ak_total=ak_total.into_iter().reduce(i64::wrapping_add).unwrap();
        for ak_row in ak_tail {{
            ak_hi=ak_hi.max(ak_row.{price});
            ak_lo=ak_lo.min(ak_row.{price});
            ak_total=ak_total.wrapping_add(ak_row.{weight});
        }}
        t_{fn.result.name} {{ {fields} }}
    }}"""


def striped(fn, plan, width, original):
    """Only a complete, verified summary can replace a source fold."""
    block = tuple(range(width))
    combine = tuple(range(width))
    validate_lanes(width, block, combine)
    if summary := mixed_summary(plan):
        return striped_extrema(fn, plan, summary, block, original)
    declarations, updates, drain, tail, result = [], [], [], [], []
    for i, claim in enumerate(plan["outputs"]):
        if claim["op"] != "sum" or "where" in claim:
            raise Diagnostic("SIMD_SCHEDULE", "Expected only unfiltered additive fields")
        col = ".f_" + claim["projection"] if claim["projection"] else ""
        acc = f"ak_sum_{i}"
        declarations.append(f"let mut {acc}=[0i64;{width}];")
        for lane in block:
            updates.append(f"{acc}[{lane}]={acc}[{lane}].wrapping_add(ak_block[{lane}]{col});")
        values = ", ".join(f"{acc}[{j}]" for j in combine)
        drain.append(f"let mut {acc}=[{values}].into_iter().reduce(i64::wrapping_add).unwrap();")
        tail.append(f"{acc}={acc}.wrapping_add(ak_row{col});")
        result.append(f"f_{claim['field']}: {acc}" if claim["field"] else acc)
    output = result[0] if fn.result == I64 else f"t_{fn.result.name} {{ {', '.join(result)} }}"
    source = "v_" + plan["input"]
    return f"""if {source}.len() < 64 {{ {original} }} else {{
        let (ak_blocks,ak_tail)={source}.as_chunks::<{width}>();
        {" ".join(declarations)}
        for ak_block in ak_blocks {{ {" ".join(updates)} }}
        {" ".join(drain)}
        for &ak_row in ak_tail {{ {" ".join(tail)} }}
        {output}
    }}"""


def selection(program, mode, cpu):
    if mode not in ("auto", "llvm", "off", "require") or cpu not in ("portable", "native"):
        raise Diagnostic("SIMD_MODE", "Unsupported SIMD or target option")
    if program.contract_problem:
        raise Diagnostic(program.contract_problem["code"], "Cannot optimize an unproved module")
    if simd_plans(program) != program.simd_plans:
        raise Diagnostic("SIMD_STALE_PLAN", "Recheck the original module before code generation")
    plans = reachable_plans(program)
    if mode == "require" and (not plans or any(p["status"] != "eligible" for p in plans.values())):
        raise Diagnostic(
            "SIMD_UNAVAILABLE", "Need a verified reachable reduction for every fold", plans=plans
        )
    return {
        name: lane_width(program, name, p, mode, cpu)
        for name, p in plans.items()
        if p["status"] == "eligible"
    }


def loop_ops(text):
    """Conservative x86 AT&T recognizer. Never count unrelated moves or epilogues."""
    lines = text.splitlines()
    labels = {}
    found = []
    for i, line in enumerate(lines):
        s = line.split("#", 1)[0].strip()
        if s.endswith(":"):
            labels[s[:-1]] = i
        jump = re.fullmatch(r"j(?!mp)[a-z]+\s+([.\w$]+)", s)
        if not jump or jump[1] not in labels:
            continue
        operations = set()
        compared = masked = False
        for ins in lines[labels[jump[1]] + 1 : i]:
            ins = ins.partition("#")[0].strip()
            if not re.search(r"%[xyz]mm[0-9]+\b", ins):
                continue
            op = ins.split()[0]
            if op in ("paddq", "vpaddq"):
                operations.add("sum")
            if op in ("vpmaxsq", "vpminsq"):
                operations.add(op[2:5])
            if re.fullmatch(r"v?pcmp\w*q", op):
                compared = True
            if (op == "vpaddq" and re.search(r"\{%k[1-7]\}", ins)) or op in (
                "pand",
                "pandn",
                "vpand",
                "vpandn",
                "vpandq",
                "vpandnq",
                "vpblendvb",
                "vblendvpd",
            ):
                masked = True
        if compared and masked:
            operations.add("mask")
        if operations:
            found.append(operations)
    return found


def observe(name, plan, ir, assembly):
    """Check only this exact kernel in the compiler outputs that produced the executable."""
    missing = {"status": "unconfirmed"}
    pattern = (
        r"^; ak0::k_" + re.escape(name) + r"\n(?:; [^\n]*\n)*"
        r"define [^\n]*?@([\w.$]+)\([^\n]*\{\n(.*?)^\}"
    )
    matches = re.findall(pattern, ir, re.MULTILINE | re.DOTALL)
    if len(matches) != 1:
        return missing
    symbol, body = matches[0]
    label = re.search(r"^_?" + re.escape(symbol) + r":[ \t]*$", assembly, re.MULTILINE)
    if not label:
        return missing
    region = re.split(
        r"(?m)^[ \t]*\.(?:seh_endproc|cfi_endproc|section|def\s|globl|size\s|Lfunc_end)|^[\w$][\w.$]*:",
        assembly[label.end() :],
        maxsplit=1,
    )[0]
    required = {o["op"] for o in plan["outputs"] if o["role"] == "reduce"}
    if any("where" in o for o in plan["outputs"]):
        required.add("mask")
    widths = {}
    for op, expr in (
        ("sum", r"\badd (?:nuw |nsw )*<(\d+) x i64>"),
        ("max", r"@llvm\.smax\.v(\d+)i64\("),
        ("min", r"@llvm\.smin\.v(\d+)i64\("),
        ("mask", r"\bicmp \w+ <(\d+) x i64>"),
    ):
        widths[op] = sorted({int(v) for v in re.findall(expr, body) if int(v) > 1})
    if "mask" in required:
        selects = {int(n) for n in re.findall(r"\bselect <(\d+) x i1>", body)}
        widths["mask"] = sorted(set(widths["mask"]) & selects & set(widths["sum"]))
    if not required or not all(widths[op] for op in required):
        return missing
    if not any(required <= ops for ops in loop_ops(region)):
        return missing
    return {
        "status": "confirmed",
        "packed_ops": sorted(required),
        "ir_lanes": {op: widths[op] for op in sorted(required)},
    }
