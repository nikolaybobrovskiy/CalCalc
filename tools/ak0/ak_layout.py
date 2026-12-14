"""Check which field projections may replace a closed, read-only record input."""

from ak_collections import nodes
from ak_simd import reduction_fold
from ak_syntax import I64, Diagnostic, item_type, record_slice


def projected_reads(body, fold, source):
    # The type checker forbids shadowing. Track the item only inside the
    # step: a local in the initializer may have the very same spelling.
    step = {id(e) for e in nodes(fold.args[2])}
    item = fold.names[1].text
    reads, indexed = set(), set()
    for e in nodes(body):
        if e.kind == "field":
            base = e.args[0]
            if base.kind == "load" and base.token.text == source:
                indexed.add(e.token.text)
            elif base.kind == "variable" and base.token.text == item and id(base) in step:
                reads.add(e.token.text)
        for child in e.args:
            if (
                child.kind == "variable"
                and child.token.text == source
                and child is not fold.args[0]
            ):
                return None  # The slice escapes, e.g. through a let alias.
            if (
                child.kind == "load"
                or (child.kind == "variable" and child.token.text == item and id(child) in step)
            ) and e.kind != "field":
                return None  # A whole record is observable.
    return reads, indexed


def layout_plan(program):
    if program.contract_problem:
        return None
    entry = program.entry
    name = entry.name.text

    def skip(reason):
        return {"entry": name, "status": "fallback", "reason": reason, "automatic": "aos"}

    if not entry.params or not record_slice(entry.params[0][1]):
        return skip("no_record_slice")
    outer, ty = entry.params[0]
    if len(entry.params) != 1:
        return skip("not_a_single_record_slice")
    is_parallel = entry.body.kind == "parallel"
    leaf = name
    if is_parallel:
        schedule = program.parallel_plans.get(name)
        if (
            not schedule
            or schedule["batch"] != entry.body.token.text
            or schedule["input"] != outer.text
            or schedule["combine"] != entry.body.names[0].text
        ):
            return skip("uncertified_schedule")
        leaf = schedule["batch"]
    fn = program.functions[leaf]
    # The backend emits even unused functions. A caller outside this path
    # still requires its original &[Record] interface, so do not retarget it.
    for caller, edges in program.calls.items():
        if name in edges or (leaf in edges and caller != name):
            return skip("shared_input_interface")
    fold = reduction_fold(fn)
    if (
        fn.generics
        or len(fn.params) != 1
        or fn.params[0][1] != ty
        or not fn.no_heap
        or not fn.no_overflow
        or program.calls[leaf]
        or program.effects(leaf)
        or fold is None
        or sum(e.kind in ("fold", "for", "parallel") for e in nodes(fn.body)) != 1
    ):
        return skip("not_a_checked_direct_fold")
    source = fn.params[0][0].text
    record = item_type(ty)
    members = program.table.members[record.name]
    if record.args or any(t != I64 for t in members.values()):
        return skip("not_flat_i64")
    if fold.args[0].kind != "variable" or fold.args[0].token.text != source:
        return skip("indirect_slice")
    projections = projected_reads(fn.body, fold, source)
    if projections is None:
        return skip("record_escape")
    reads, indexed = projections
    live = reads | indexed
    if not live or not live <= members.keys():
        return skip("no_projection")
    checked = {c.projection for c in entry.aggregates if c.keyword.text == "requires"}
    fields = list(members)
    slots = [i for i, f in enumerate(fields) if f in live]
    columns = [fields[i] for i in slots]
    # A direct driver write removes storage, not a pass over materialized rows.
    project = len(columns) == 1 and len(fields) > 1
    return {
        "status": "eligible",
        "entry": name,
        "leaf": leaf,
        "input": outer.text,
        "record": record.name,
        "fields": fields,
        "columns": columns,
        "source_slots": slots,
        "index": "identity",
        "ordered_reads": [f for f in fields if f in indexed],
        "validation_only": [f for f in fields if f in checked and f not in live],
        "automatic": "soa" if project else "aos",
        "reason": "single_live_column" if project else "keep_rows",
    }


def choose_layout(program, mode):
    if mode not in ("auto", "aos", "soa"):
        raise Diagnostic("LAYOUT_MODE", "Expected auto, aos or soa")
    if program.contract_problem:
        raise Diagnostic(program.contract_problem["code"], "Cannot optimize an unproved module")
    plan = layout_plan(program)
    # Python equates True with 1 and 0.0 with 0. Slots must be exact integers;
    # the projection map is part of the proof, not an untyped lookup hint.
    if plan != program.layout_plan or any(
        type(i) is not int for i in program.layout_plan.get("source_slots", ())
    ):
        raise Diagnostic("LAYOUT_STALE_PLAN", "Recheck the original module before code generation")
    if mode == "soa" and plan["status"] != "eligible":
        raise Diagnostic(
            "LAYOUT_UNAVAILABLE", "No verified column layout for this entry", layout=plan
        )
    selected = plan["automatic"] if mode == "auto" else mode
    out = {
        "mode": mode,
        "selected": selected,
        "reason": plan["reason"] if mode == "auto" else "explicit",
    }
    if plan["status"] == "eligible":
        fields = plan["fields"]
        stored = plan["columns"] if selected == "soa" else fields
        out.update(
            leaf=plan["leaf"],
            stored_fields=stored,
            row_bytes=len(fields) * 8,
            stored_bytes=len(stored) * 8,
            input_strategy="direct_columns" if selected == "soa" else "direct_rows",
        )
    return out
