"""Ordered composition: checked pair domain, closed results and both triple groupings."""

from ak_logic import ArithmeticZone
from ak_syntax import MAX_I64, Arithmetic, Comparison, Diagnostic
from ak_updates import alternatives, assume_all, linked_fields, state_conditions


def prove_closure(invariants, updates, names, zones, fail):
    # Each invariant mentions at most two fields. Split only their extrema,
    # evaluating both against the same pair, never against a new sibling.
    def values(term, zone):
        if type(term) is int:
            yield zone, term
        else:
            yield from alternatives(updates[term], names, zone)

    for condition in invariants:
        for start in zones:
            for path, left in values(condition.left, start):
                for branch, right in values(condition.right, path):
                    if branch.assume(Comparison(left, condition.op, right), False):
                        fail(
                            "closure",
                            "A merged state must be a valid operand",
                            clause=str(condition),
                        )


def prove_groupings(update, left, right, fail):
    """The recurrence check has already excluded cross-field operands.

    A field therefore needs only three independent scalar symbols. Compare the
    two groupings on joint paths, including ties. Keep all sums mathematical
    until both intermediate totals and both final totals are known to fit.
    """
    a, b, c = "$A", "$B", "$C"
    zones = [ArithmeticZone()]
    if update.predicate == "add":
        total = Arithmetic(Arithmetic(a, "+", b), "+", c)
        facts = [Comparison(x, ">=", 0) for x in (a, b, c)]
        facts.append(Comparison(total, "<=", MAX_I64))
        zones = assume_all(zones, facts, fail)

    def results(zone, x, y):
        for path, value in alternatives(update, {left: x, right: y}, zone):
            if update.predicate == "add" and (
                path.assume(Comparison(value, "<", 0))
                or path.assume(Comparison(value, ">", MAX_I64))
            ):
                fail(
                    "intermediate",
                    "A partial sum could be outside the state domain",
                    field=update.field,
                )
            yield path, value

    checked = 0
    for zone in zones:
        for z1, ab in results(zone, a, b):
            for z2, lhs in results(z1, ab, c):
                for z3, bc in results(z2, b, c):
                    for z4, rhs in results(z3, a, bc):
                        if z4.assume(Comparison(lhs, "!=", rhs)):
                            fail(
                                "associativity",
                                "Cannot prove equality under regrouping",
                                field=update.field,
                            )
                        checked += 1
    if not checked:
        fail("associativity", "No feasible grouping paths", field=update.field)
    return checked


def composition_law(merge, batch, table):
    def fail(stage, message, **details):
        raise Diagnostic(
            "COMPOSITION_UNPROVEN",
            message,
            merge.composes,
            function=merge.name.text,
            batch=batch.name.text,
            stage=stage,
            **details,
        )

    measures, updates, operations, _ = linked_fields(merge, batch, table, fail)
    left, right = ({key: f"{p.text}.{key}" for key in operations} for p, _ in merge.params)
    limits = []
    for key, op in operations.items():
        # For nonempty ordered chunks, first and last select opposite sides.
        # The other operators combine the same summary field, not a row field.
        a, b = left[key], right[key]
        expected = {
            "first": ("copy", (a,)),
            "last": ("copy", (b,)),
            "sum": ("add", (a, b)),
            "min": ("min", (a, b)),
            "max": ("max", (a, b)),
        }
        predicate, operands = expected[op]
        update = updates[key]
        if update.predicate != predicate or sorted(update.operands) != sorted(operands):
            fail(
                "recurrence",
                "Merge does not summarize ordered concatenation",
                field=key,
                expected={"predicate": predicate, "operands": list(operands)},
                actual=update.describe(),
            )
        if op == "sum":
            limits.append(Comparison(Arithmetic(a, "+", b), "<=", MAX_I64))

    # Prove the public merge domain is exactly the state invariants on each
    # side plus a representability bound for every additive field. This rules
    # out extra pair-specific guards that could disable one parenthesization.
    invariants = state_conditions(measures, operations)
    required = [p.bind(side) for side in (left, right) for p in invariants] + limits
    declared = [c.test for c in merge.relations]
    legal = assume_all([ArithmeticZone()], required, fail)
    admitted = assume_all([ArithmeticZone()], declared, fail)
    for constraints, predicates, stage in (
        (legal, declared, "admission"),
        (admitted, required, "operands"),
    ):
        for pred in predicates:
            if any(z.assume(pred, False) for z in constraints):
                fail(
                    stage, "Merge domain does not match the ordered chunk domain", clause=str(pred)
                )

    names = {ref: ref for ref in merge.update_inputs}
    prove_closure(invariants, updates, names, legal, fail)
    paths = {k: prove_groupings(updates[k], left[k], right[k], fail) for k in operations}
    return {
        "batch": batch.name.text,
        "domain": "ordered_nonempty_chunks",
        "fields": operations,
        "projections": {k: measures[k].projection for k in operations},
        "bounded_totals": [k for k, op in operations.items() if op == "sum"],
        "admission": True,
        "closure": True,
        "associative": True,
        "grouping_paths": paths,
    }


def prove_compositions(program):
    return {
        name: composition_law(fn, program.functions[fn.composes.text], program.table)
        for name, fn in program.functions.items()
        if fn.composes
    }
