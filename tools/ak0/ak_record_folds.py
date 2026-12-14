"""Simultaneous inductive checks for direct integer fields of a record fold."""

from ak_reductions import (
    bind_measure,
    bounded,
    domain,
    first_symbol,
    fits,
    proves_selection,
    subset_bounds,
    symbolic_item,
)
from ak_syntax import I64, Arithmetic, Comparison, Diagnostic


def fail(fn, claim, stage):
    raise Diagnostic(
        "AGGREGATE_UNPROVEN",
        "Cannot prove the field for this prefix of the fold",
        claim.keyword,
        function=fn.name.text,
        stage=stage,
        **claim.describe(),
    )


def equals(path, value, expected):
    return type(value) in (str, int) and not path.assume(Comparison(value, "!=", expected))


def extreme_step(path, value, prior, item, maximum):
    # Equal prices may take either branch.
    better = Comparison(item, ">" if maximum else "<", prior)
    return all(equals(z, value, item) for z in path.assume(better)) and all(
        equals(z, value, prior) for z in path.assume(better, False)
    )


def prove_step(proof, expr, env, path, previous, item, length, claims, *, first):
    acc, element = expr.names
    state = previous.get(None, previous)
    paths = proof.eval(expr.args[2], {**env, acc.text: state, element.text: item}, path)
    stage = "first" if first else "preservation"
    for c in claims:
        # The projections are from ONE current row on the same execution path.
        results = [
            (z, r if not c.field else r.get(c.field) if isinstance(r, dict) else None)
            for z, r in paths
        ]
        if not results or any(type(v) not in (str, int) for _, v in results):
            fail(proof.fn, c, stage)
        current = item[c.projection] if c.projection else item
        if c.predicate == "result_sum":
            start = 0 if first else previous[c.field]
            valid = proves_selection(results, proof, start, current, c.where)
        elif c.predicate == "result_length":
            expected = 1 if first else Arithmetic(length, "+", 1)
            valid = all(equals(z, v, expected) for z, v in results)
        elif first or c.predicate == "result_last":
            valid = all(equals(z, v, current) for z, v in results)
        elif c.predicate == "result_first":
            valid = all(equals(z, v, previous[c.field]) for z, v in results)
        else:
            valid = all(
                extreme_step(z, v, previous[c.field], current, c.predicate == "result_max")
                for z, v in results
            )
        if not valid:
            fail(proof.fn, c, stage)


def prove_record(proof, expr, env, z, seed):
    """Use a shared prefix length and a separate symbol per component.

    Empty, first, and later iterations are distinct obligations. Only after
    all three succeed may a final tuple of named summaries escape the fold.
    """
    fn = proof.fn
    source = expr.args[0]
    name = source.token.text
    scalar = fn.result == I64
    if scalar:
        # A single scalar extremum is a one-component proof. Give it a key
        # which cannot be the name of any AK0 field. No synthetic source type.
        claims = tuple(c for c in fn.aggregates if c.keyword.text == "ensures")
        if (
            len(claims) != 1
            or claims[0].predicate not in ("result_min", "result_max")
            or id(expr) not in proof.program.integer_folds
        ):
            return None
        seed = {None: seed}
    else:
        claims = fn.field_claims
        if proof.program.record_folds.get(id(expr)) != fn.result or not isinstance(seed, dict):
            return None
    if not claims or source.kind != "variable" or any(c.target != name for c in claims):
        return None
    size = name + ".length"
    lengths = z.interval(size)
    empty = z.constrain(size, 0, 0)
    if empty:
        for c in claims:
            expected = c.default if c.predicate in ("result_max", "result_min") else 0
            if not equals(empty, seed.get(c.field), expected):
                fail(fn, c, "initialization")
    active = z.constrain(0, size, -1)
    if active:
        entry, initial = symbolic_item(proof, active, name, lengths, first=True)
        if not entry:
            return None
        prove_step(proof, expr, env, entry, seed, initial, 0, claims, first=True)
        length = proof.fresh()
        later = active.constrain(0, length, -1)
        if later:
            later = later.constrain(length, size, -1)
        if later:
            later, item = symbolic_item(proof, later, name, lengths, first=False)
            if not later:
                return None
            previous = dict.fromkeys(seed)
            for c in claims:
                facts = domain(fn, name, c.projection)
                value = length if c.predicate == "result_length" else proof.fresh()
                if c.predicate == "result_first":
                    value = first_symbol(name, c.projection)
                previous[c.field] = value
                if c.predicate in ("result_min", "result_max", "result_first", "result_last"):
                    later = bounded(later, value, facts.elements)
                elif c.predicate == "result_sum":
                    span = subset_bounds(facts, lengths)
                    if fits(span):
                        current = item[c.projection] if c.projection else item
                        later = bounded(later, value, span)
                        if later:
                            later = bounded(later, Arithmetic(value, "+", current), span)
                if not later:
                    return None
            prove_step(proof, expr, env, later, previous, item, length, claims, first=False)
    result = dict.fromkeys(seed)
    for c in claims:
        z, symbol = bind_measure(fn, z, c, name)
        if not z:
            fail(fn, c, "sum_range")
        result[c.field] = symbol
    return z, result[None] if scalar else result
