"""One-row record transitions. Only input field identities cross a contract boundary."""

from ak_logic import ArithmeticZone, limited
from ak_syntax import (
    I64,
    MAX_I64,
    Arithmetic,
    Comparison,
    Diagnostic,
    item_type,
    record_slice,
)


def validate_updates(fn, table):
    if not fn.updates:
        return

    def reject(message, token=fn.name, **extra):
        raise Diagnostic("UPDATE_TARGET", message, token, function=fn.name.text, **extra)

    if (
        fn.generics
        or len(fn.params) != 2
        or fn.params[0][1] != fn.result
        or fn.ranges
        or fn.collections
        or fn.aggregates
    ):
        reject("Use (State, Row) -> State and only field comparisons and update equalities")
    available = set()
    for param, ty in fn.params:
        decl = table.types.get(ty.name)
        if (
            param.text == "result"
            or not decl
            or decl.kind != "struct"
            or ty.args
            or any(t != I64 for _, t in decl.members)
        ):
            reject(
                "Use two flat, nongeneric i64 records and reserve 'result' for the output", param
            )
        available.update(f"{param.text}.{k}" for k in table.members[ty.name])
    for c in fn.relations:
        if c.guard or c.keyword.text != "requires":
            reject("Use unconditional comparisons for update requirements", c.keyword)
        for operand in (c.test.left, c.test.right):
            if isinstance(operand, Arithmetic) and (
                operand.op != "+"
                or isinstance(operand.left, Arithmetic)
                or isinstance(operand.right, Arithmetic)
            ):
                reject("Use a field, literal or pairwise sum on each side", c.keyword)
    for ref in fn.update_inputs:
        if ref not in available:
            reject("Expected a direct input field", target=ref)
    fields = set()
    for c in fn.updates:
        if c.field not in table.members[fn.result.name]:
            reject("Unknown state field", c.keyword, field=c.field)
        if c.field in fields:
            raise Diagnostic(
                "DUPLICATE_UPDATE",
                "Only one update per result field",
                c.keyword,
                function=fn.name.text,
                field=c.field,
            )
        fields.add(c.field)


def alternatives(c, env, zone):
    """Exhaustive cases over the same old state, splitting ties only once."""
    left = env[c.operands[0]]
    if c.predicate == "copy":
        yield zone, left
        return
    right = env[c.operands[1]]
    if c.predicate == "add":
        yield zone, Arithmetic(left, "+", right)
        return
    guard = Comparison(left, ">=" if c.predicate == "max" else "<=", right)
    for truth, value in ((True, left), (False, right)):
        for path in zone.assume(guard, truth):
            yield path, value


def check_updates(fn, zone, result):
    if not fn.updates:
        return
    env = {ref: ref for ref in fn.update_inputs}
    for c in fn.updates:
        actual = result.get(c.field) if isinstance(result, dict) else None
        if type(actual) not in (str, int) or any(
            path.assume(Comparison(actual, "!=", expected))
            for path, expected in alternatives(c, env, zone)
        ):
            raise Diagnostic(
                "UPDATE_UNPROVEN",
                "Cannot establish the field update on every path",
                c.keyword,
                function=fn.name.text,
                **c.describe(),
            )


def validate_link(fn, functions):
    target = fn.batch_target
    if not target:
        return
    batch = functions.get(target.text)
    common = (
        fn.updates
        and batch
        and not batch.generics
        and len(fn.params) == 2
        and len(batch.params) == 1
        and batch.result == fn.result
        and record_slice(batch.params[0][1])
    )
    if fn.composes:
        if not common or any(t != fn.result for _, t in fn.params):
            raise Diagnostic(
                "COMPOSITION_TARGET",
                "Link (State, State) -> State to (read Slice[Row]) -> State",
                target,
                function=fn.name.text,
                batch=target.text,
            )
    elif not common or item_type(batch.params[0][1]) != fn.params[1][1]:
        raise Diagnostic(
            "APPEND_TARGET",
            "Link (State, Row) -> State to (read Slice[Row]) -> State",
            target,
            function=fn.name.text,
            batch=target.text,
        )


def linked_fields(step, batch, table, fail):
    """Only complete, already checked public summaries of one ordered slice."""
    prefix = batch.params[0][0].text
    measures = {c.field: c for c in batch.field_claims}
    updates = {c.field: c for c in step.updates}
    operations = {}
    for key in table.members[step.result.name]:
        claim, update = measures.get(key), updates.get(key)
        if not claim or not update:
            fail("fields", "Both functions must publicly specify every result field", field=key)
        op = claim.predicate.removeprefix("result_")
        if (
            op not in ("first", "last", "min", "max", "sum")
            or claim.where
            or claim.default is not None
            or not claim.projection
            or claim.target != prefix
        ):
            fail(
                "fields",
                "Expected a direct ordered projection without filter or default",
                field=key,
            )
        operations[key] = op
    summed = {measures[k].projection for k, op in operations.items() if op == "sum"}
    # The supported domain is prefix closed down to a singleton, not to empty.
    # Account for *every* batch requirement: a hidden upper length bound, for
    # example, cannot be checked by an updater that has forgotten the count.
    length = prefix + ".length"
    required = {("forall", f, ">=", 0) for f in summed} | {
        ("sum", f, "<=", MAX_I64) for f in summed
    }
    actual = {
        (c.predicate, c.projection, c.op, c.limit)
        for c in batch.aggregates
        if c.keyword.text == "requires"
    }
    relations = [c for c in batch.relations if c.keyword.text == "requires"]
    if (
        batch.ranges
        or batch.collections
        or len(relations) != 1
        or relations[0].guard
        or relations[0].test not in (Comparison(length, ">", 0), Comparison(length, ">=", 1))
        or actual != required
    ):
        fail(
            "batch_domain", "Require a nonempty slice and nonnegative, i64-bounded sum columns only"
        )
    return measures, updates, operations, summed


def state_conditions(measures, operations):
    """Necessary facts about a nonempty summary, keyed by unqualified state field."""
    conditions = []
    extrema = {}
    for key, op in operations.items():
        if op == "sum":
            conditions.append(Comparison(key, ">=", 0))
        else:
            extrema.setdefault(measures[key].projection, []).append((op, key))
    for group in extrema.values():
        for op, value in group:
            if op in ("min", "max"):
                for _, other in group:
                    if other != value:
                        conditions.append(Comparison(value, "<=" if op == "min" else ">=", other))

    return conditions


def assume_all(zones, predicates, fail):
    for pred in predicates:
        zones = limited(z for start in zones for z in start.assume(pred))
    if not zones:
        fail("domain", "The contract must admit concrete states")
    return zones


def append_law(step, batch, table):
    """Use only already checked public promises. No executable concat or fold matching."""

    def fail(stage, message, **details):
        raise Diagnostic(
            "APPEND_LAW_UNPROVEN",
            message,
            step.incremental,
            function=step.name.text,
            batch=batch.name.text,
            stage=stage,
            **details,
        )

    state, row = (p.text for p, _ in step.params)
    measures, updates, operations, summed = linked_fields(step, batch, table, fail)
    extension = []
    for key, op in operations.items():
        claim, update = measures[key], updates[key]
        old, item = state + "." + key, row + "." + claim.projection
        args = {"first": (old,), "last": (item,)}.get(op, (old, item))
        kind = {"first": "copy", "last": "copy", "sum": "add"}.get(op, op)
        if update.predicate != kind or sorted(update.operands) != sorted(args):
            fail(
                "recurrence",
                "Update does not implement the projected append rule",
                field=key,
                expected={"predicate": kind, "operands": list(args)},
                actual=update.describe(),
            )
        if op == "sum":
            extension.extend(
                [Comparison(item, ">=", 0), Comparison(Arithmetic(old, "+", item), "<=", MAX_I64)]
            )

    inputs = {k: state + "." + k for k in operations}
    prior = [p.bind(inputs) for p in state_conditions(measures, operations)]
    history = assume_all([ArithmeticZone()], prior, fail)
    legal = assume_all(history, extension, fail)
    for c in step.relations:
        if any(z.assume(c.test, False) for z in legal):
            fail(
                "admission", "A legal next row must satisfy the update requirements", clause=str(c)
            )
    admitted = assume_all(history, (c.test for c in step.relations), fail)
    for pred in extension:
        if any(z.assume(pred, False) for z in admitted):
            fail(
                "extension",
                "An admitted update must leave the batch domain valid",
                clause=str(pred),
            )
    return {
        "batch": batch.name.text,
        "domain": "nonempty_prefix",
        "fields": operations,
        "nonnegative_columns": sorted(summed),
        "admission": True,
        "extension": True,
    }


def prove_links(program):
    return {
        name: append_law(fn, program.functions[fn.incremental.text], program.table)
        for name, fn in program.functions.items()
        if fn.incremental
    }
