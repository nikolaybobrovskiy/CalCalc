"""Certify nonempty sub-batches and their ordered concatenation law."""

import json
import platform
from copy import deepcopy

from ak_composition import prove_compositions
from ak_fusion import analyze
from ak_layout import choose_layout
from ak_parallel import ROWS_PER_WORKER, certified_plans
from ak_reductions import domain
from ak_simd import plan_for
from ak_stream import stream_plan
from ak_syntax import (
    I64,
    Aggregate,
    Contract,
    Diagnostic,
    Relation,
    item_type,
    readable,
    record_slice,
)

DEFAULT_ROWS = 4096
MAX_ROWS = 1 << 20
MAX_PAYLOAD = 16 << 20


def inherited(fn, clause):
    """Does admission of a sequence imply admission of any nonempty part?"""
    length = fn.params[0][0].text + ".length"
    if isinstance(clause, Aggregate):
        if clause.predicate == "forall":
            return True
        if clause.predicate != "sum" or clause.where:
            return False
        lo, hi = domain(fn, clause.target, clause.projection).elements
        return (lo >= 0 and clause.op in ("<", "<=")) or (hi <= 0 and clause.op in (">", ">="))
    if isinstance(clause, Contract):
        return clause.label == length and clause.low <= 1
    if not isinstance(clause, Relation) or clause.guard:
        return False
    left, op, right = clause.test.left, clause.test.op, clause.test.right
    if right == length and type(left) is int:
        left, right = right, left
        op = {"<": ">", "<=": ">=", ">": "<", ">=": "<="}.get(op, op)
    if left != length or type(right) is not int:
        return False
    return op in ("<", "<=") or (op == ">" and right < 1) or (op == ">=" and right <= 1)


def batch_plan(program):
    if program.contract_problem:
        return None
    entry = program.entry
    name = entry.name.text
    parallel = entry.body.kind == "parallel"
    leaf = entry.body.token.text if parallel else name
    fn = program.functions[leaf]
    info = {"entry": name, "leaf": leaf, "after_fusion": program.fused_target == leaf}

    def skip(reason):
        return {**info, "status": "fallback", "reason": reason}

    if entry.updates or len(entry.params) != 1 or not readable(entry.params[0][1]):
        return skip("not_one_read_input")
    ty = entry.params[0][1]
    if len(fn.params) != 1 or fn.params[0][1] != ty or fn.result != entry.result:
        return skip("different_domain")
    # Reconstruct the function's law even if two cached plans were changed
    # together. A proof-budget fallback cannot authorize a different lowering.
    try:
        summary = plan_for(program, fn)
    except Diagnostic as exc:
        if exc.data["code"] != "PROOF_LIMIT":
            raise
        return skip("batch_proof_limit")
    if not summary or summary["status"] != "eligible":
        return skip("incomplete_summary")
    for owner in (entry, fn) if parallel else (entry,):
        for c in owner.contracts:
            if c.keyword.text == "requires" and not inherited(owner, c):
                return skip("nonhereditary_precondition")
    fields = []
    if record_slice(ty):
        row = item_type(ty)
        members = program.table.members[row.name]
        if row.args or not members or any(t != I64 for t in members.values()):
            return skip("not_flat_i64")
        fields = list(members)
    if fn.result != I64 and (
        fn.result.args or any(t != I64 for t in program.table.members[fn.result.name].values())
    ):
        return skip("not_flat_i64")
    # Output identities are checked public summaries of this exact fold. Never
    # infer a merge from the spelling of a field, or from the final range alone.
    outputs = deepcopy(summary["outputs"])
    for part in outputs:
        if part["op"] == "sum" and "subset_range" not in part:
            return skip("partial_sum_unproved")
        if part["op"] not in ("sum", "min", "max", "length", "first", "last"):
            return skip("unsupported_measure")
    combine = None
    if parallel:
        linked = certified_plans(program, prove_compositions(program))
        if json.dumps(linked, sort_keys=True) != json.dumps(program.parallel_plans, sort_keys=True):
            raise Diagnostic("BATCH_STALE_PLAN", "Recheck the ordered worker schedule")
        combine = linked[name]["combine"]
    return {
        **info,
        "status": "eligible",
        "revision": program.revision,
        "input": entry.params[0][0].text,
        "fields": fields,
        "outputs": outputs,
        "nonempty_subsets": True,
        "order": "contiguous_left_to_right",
        "empty": "original_after_admission",
        "parallel": parallel,
        "combine": combine,
        "reader_bytes": 32768,
        "publish": "after_validation",
        "validation": [str(c) for c in entry.contracts if c.keyword.text == "requires"],
    }


def capacity_for(rows, stored_bytes):
    if type(rows) is not int or not 1 <= rows <= MAX_ROWS:
        raise Diagnostic("BATCH_SIZE", f"Use a batch size between 1 and {MAX_ROWS} rows")
    if rows * stored_bytes > MAX_PAYLOAD:
        raise Diagnostic(
            "BATCH_SIZE",
            "Batch payload exceeds the byte limit",
            limit=MAX_PAYLOAD,
            bytes_per_row=stored_bytes,
        )
    return rows


def checked_batch_plan(program, plan):
    expected = batch_plan(program)
    if json.dumps(expected, sort_keys=True) != json.dumps(plan, sort_keys=True):
        raise Diagnostic(
            "BATCH_STALE_PLAN", "Recheck the reduction and its ordered merge before lowering"
        )
    return expected


def checked_storage(program, batch, layout, simd):
    """Only use freshly derived, typed metadata in emitted Rust."""

    def stale():
        raise Diagnostic("BATCH_STALE_PLAN", "Recompute the bounded storage plan")

    if (
        not isinstance(batch, dict)
        or batch.get("selected") is not True
        or not isinstance(layout, dict)
    ):
        stale()
    plan = checked_batch_plan(program, batch.get("plan"))
    if not plan or plan["status"] != "eligible" or layout.get("mode") not in ("auto", "aos", "soa"):
        stale()
    physical = choose_layout(program, layout["mode"])
    width = physical.get("stored_bytes", 8 * max(1, len(plan["fields"])))
    cap = batch.get("capacity")
    if (
        json.dumps(physical, sort_keys=True) != json.dumps(layout, sort_keys=True)
        or type(cap) is not int
        or type(batch.get("payload_bytes")) is not int
        or batch["payload_bytes"] != cap * width
        or (simd == "require" and cap < 64)
    ):
        stale()
    return plan, capacity_for(cap, width), physical


def many_filters(plan, simd, cpu):
    # The measured win is a compute-heavy, scalar-input family on a tuned
    # x86-64 target. Do not select batches just because a loop can vectorize.
    if (
        cpu != "native"
        or simd not in ("auto", "llvm")
        or plan["fields"]
        or platform.machine().lower() not in ("amd64", "x86_64")
    ):
        return False
    cutoffs = {
        o["where"]["right"]
        for o in plan["outputs"]
        if o["op"] == "sum" and o.get("where", {}).get("op") == ">="
    }
    return len(cutoffs) >= 12


def choose_batch(source, program, stream, layout, simd, batch_size, cpu="portable"):
    if stream not in ("auto", "off", "require", "batch"):
        raise Diagnostic("STREAM_MODE", "Expected auto, off, require or batch")
    if batch_size is not None:
        capacity_for(batch_size, 1)
        if stream in ("off", "require"):
            raise Diagnostic("BATCH_OPTIONS", "Use --stream batch or auto with --batch-size")
    # Inspect shows the automatically fused candidate; disabling fusion cannot
    # authorize using its merge with an unfused executable.
    expected = program
    if source is program and source.fusion_plan["status"] == "eligible":
        _, expected = analyze(source)
    certified = checked_batch_plan(expected, source.batch_plan)
    plan = certified if expected is program else batch_plan(program)
    forced = stream == "batch" or batch_size is not None
    reason = "explicit"
    if plan["status"] != "eligible":
        if forced:
            raise Diagnostic(
                "BATCH_UNAVAILABLE", "No checked nonempty batch law for this entry", batch=plan
            )
        return {"selected": False, "reason": plan["reason"]}
    if not forced:
        # Avoid an extra store and scan on short, row-local work. Preserve
        # explicit whole-storage and parallel admission/trace semantics.
        if stream != "auto" or layout["mode"] != "auto" or plan["parallel"]:
            return {"selected": False, "reason": "preserve_requested_path"}
        if simd == "require":
            reason = "packed_kernel_required"
        elif many_filters(plan, simd, cpu):
            reason = "many_filtered_sums"
        elif stream_plan(program)["status"] != "eligible":
            reason = "no_row_transition"
        else:
            return {"selected": False, "reason": "prefer_row_transition"}
    width = layout.get("stored_bytes", 8 * max(1, len(plan["fields"])))
    default = 2 * ROWS_PER_WORKER if plan["parallel"] else DEFAULT_ROWS
    rows = capacity_for(
        batch_size if batch_size is not None else min(default, MAX_PAYLOAD // width), width
    )
    if simd == "require" and rows < 64:
        raise Diagnostic(
            "BATCH_SIZE",
            "Strict SIMD requires capacity for the long kernel path (at least 64 rows)",
        )
    return {
        "selected": True,
        "reason": reason,
        "capacity": rows,
        "payload_bytes": rows * width,
        "plan": plan,
    }
