"""Eligibility and lowering invariants for one ordered, bounded-state input fold."""

import json
from dataclasses import replace

from ak_collections import nodes
from ak_fusion import analyze
from ak_logic import input_zones
from ak_simd import reduction_fold
from ak_syntax import I64, Diagnostic, item_type, readable, record_slice


# The seed may be a let chain ending at the fold. Splice in its initial
# expression, retaining lexical scope. The step must not capture these lets.
def seed_of(body):
    if body.kind == "let":
        value, rest = body.args
        return replace(body, args=(value, seed_of(rest)))
    return body.args[1]


def stream_plan(program):
    if program.contract_problem:
        return None
    fn = program.entry
    name = fn.name.text
    info = {"entry": name, "after_fusion": program.fused_target == name}

    def skip(reason):
        return {**info, "status": "fallback", "reason": reason}

    if fn.body.kind == "parallel":
        return skip("parallel_schedule")
    if fn.updates or len(fn.params) != 1 or not readable(fn.params[0][1]):
        return skip("not_one_read_input")
    fold = reduction_fold(fn)
    if fold is None:
        return skip("not_a_direct_fold")
    source, ty = fn.params[0]
    seq, _, step = fold.args
    if (
        fn.generics
        or not fn.no_heap
        or not fn.no_overflow
        or program.effects(name)
        or program.calls[name]
        or seq.kind != "variable"
        or seq.token.text != source.text
    ):
        return skip("not_a_pure_checked_fold")
    if any(n.kind == "length" for n in nodes(fn.body)):
        return skip("needs_final_length")
    # The source checker proves every operation for admitted full inputs.
    # The speculative transition additionally needs a closed, total checked
    # implementation even when later records will invalidate those premises.
    allowed = {"record", "field", "integer", "boolean", "if", "binary", "variable"}
    parameters = {t.text for t in fold.names}
    for node in nodes(step):
        if node.kind not in allowed or (
            node.kind == "variable" and node.token.text not in parameters
        ):
            return skip("step_not_row_local")
    seed = seed_of(fn.body)
    first = False
    for node in nodes(seed):
        if node.kind == "load":
            if (
                node.token.text != source.text
                or node.args[0].kind != "integer"
                or int(node.args[0].token.text) != 0
            ):
                return skip("needs_later_row")
            first = True
        elif node.kind not in allowed | {"let"} or (
            node.kind == "variable" and node.token.text == source.text
        ):
            return skip("seed_not_local")
    if first:
        try:
            if any(
                z.interval(source.text + ".length")[0] < 1 for z in input_zones(fn, arithmetic=True)
            ):
                return skip("seed_needs_nonempty_input")
        except Diagnostic as exc:
            if exc.data["code"] != "PROOF_LIMIT":
                raise
            return skip("stream_proof_limit")
    # Reuse the existing *semantic* aggregate certificate (including all
    # output fields and subset bounds), never the backend's SIMD observations.
    summary = program.simd_plans.get(name)
    if not summary or summary["status"] != "eligible":
        return skip("incomplete_summary")
    fields = []
    if record_slice(ty):
        record = item_type(ty)
        members = program.table.members[record.name]
        if record.args or not members or any(t != I64 for t in members.values()):
            return skip("not_a_flat_record")
        fields = list(members)
    return {
        **info,
        "status": "eligible",
        "revision": program.revision,
        "input": source.text,
        "fields": fields,
        "seed": "first_row" if first else "constant",
        "order": "source",
        "accumulator": str(fn.result),
        "transition": [t.text for t in fold.names],
        "validation": [str(c) for c in fn.contracts if c.keyword.text == "requires"],
        "arithmetic": "checked_i64",
        "totals": "i128",
        "buffered_rows": 0,
        "reader_bytes": 32768,
        "publish": "after_validation",
    }


def check_certificate(expected, actual):
    # Python equates 0 with False. Validate integer counts as typed data.
    if json.dumps(expected, sort_keys=True) != json.dumps(actual, sort_keys=True):
        raise Diagnostic("STREAM_STALE_PLAN", "Recheck the original module before code generation")


def checked_stream_plan(program, report):
    expected = stream_plan(program)
    actual = {k: v for k, v in report.items() if k not in ("mode", "selected", "reason")}
    check_certificate(expected, actual)
    if not expected or expected["status"] != "eligible":
        raise Diagnostic("STREAM_UNAVAILABLE", "Expected a verified serial input fold")
    return expected


def choose_stream(source, program, mode, layout, simd):
    """Use the graph selected for this build; never force an incompatible ABI."""
    if mode not in ("auto", "off", "require"):
        raise Diagnostic("STREAM_MODE", "Expected auto, off or require")
    plan = stream_plan(program)
    expected = plan
    if source is program and source.fusion_plan["status"] == "eligible":
        # --fusion off: the editor shows the automatic (post-fusion) plan.
        _, candidate = analyze(source)
        expected = stream_plan(candidate)
    check_certificate(expected, source.stream_plan)
    reason = None
    if mode == "off":
        reason = "disabled"
    elif plan["status"] != "eligible":
        reason = plan["reason"]
    elif layout != "auto":
        reason = "explicit_buffer_layout"
    elif simd == "require":
        reason = "packed_kernel_required"
    if reason:
        report = {"mode": mode, "selected": "buffered", "reason": reason}
        if mode == "require":
            raise Diagnostic(
                "STREAM_UNAVAILABLE",
                "Cannot stream this entry with the requested options",
                stream=report,
            )
        return report
    return {"mode": mode, "selected": "streaming", "reason": "checked_row_transition", **plan}
