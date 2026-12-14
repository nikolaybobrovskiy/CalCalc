"""Whole-slice contracts and induction for additive i64 reductions.

Sum bounds stay in Python integers. Never introduce a solver variable with an
implicit signed range for a mathematical sum until representability is proved.
"""

from dataclasses import dataclass

from ak_syntax import (
    I64,
    MAX_I64,
    MIN_I64,
    Arithmetic,
    Comparison,
    Diagnostic,
    item_type,
    readable,
    record_slice,
)

WIDE = (MIN_I64 * MAX_I64, MAX_I64 * MAX_I64)


def intersect(bounds, c):
    lo, hi = bounds
    if c.op in (">", ">=", "=="):
        lo = max(lo, c.limit + (c.op == ">"))
    if c.op in ("<", "<=", "=="):
        hi = min(hi, c.limit - (c.op == "<"))
    return lo, hi


@dataclass(frozen=True)
class Domain:
    elements: tuple[int, int]
    sums: tuple[int, int]

    def lengths(self):
        """For a fixed length n all sums in [n*low,n*high] are attainable."""
        low, high = self.elements
        a, b = self.sums
        if a > b:
            return 1, 0
        lo, hi = 0, MAX_I64 if low <= high else 0
        # Intersect low*n <= b and -high*n <= -a without rounding floats.
        for coeff, bound in ((low, b), (-high, -a)):
            if coeff > 0:
                hi = min(hi, bound // coeff)
            elif coeff < 0:
                lo = max(lo, -((-bound) // coeff))
            elif bound < 0:
                return 1, 0
        return lo, hi

    def totals(self, lengths):
        a, b = self.sums
        low, high = self.elements
        n, m = lengths
        return max(a, min(n * low, m * low)), min(b, max(n * high, m * high))


def column(buffer, projection):
    return buffer + "." + projection if projection else buffer


def first_symbol(buffer, projection):
    return "$first:" + column(buffer, projection)


def require_nonempty(fn, zones):
    for c in fn.aggregates:
        if (
            c.predicate in ("result_first", "result_last", "result_min", "result_max")
            and c.default is None
        ) and any(z.constrain(c.target + ".length", 0, 0) for z in zones):
            raise Diagnostic(
                "NONEMPTY_UNPROVEN",
                "This measurement requires a nonempty slice",
                c.keyword,
                function=fn.name.text,
                **c.describe(),
            )


def domain(fn, buffer, projection=None):
    elements = (MIN_I64, MAX_I64)
    sums = WIDE
    for c in fn.aggregates:
        if c.target == buffer and c.projection == projection:
            if c.predicate == "forall":
                elements = intersect(elements, c)
            elif c.predicate == "sum":
                sums = intersect(sums, c)
    return Domain(elements, sums)


def validate_aggregates(fn, table):
    params = {p.text for p, _ in fn.params}
    seen = set()
    fields = set()
    for c in fn.aggregates:
        if c.field:
            decl = table.types.get(fn.result.name)
            ty = table.members.get(fn.result.name, {}).get(c.field)
            if (
                not decl
                or decl.kind != "struct"
                or not ty
                or table.resolve(fn.result, ty) != I64
                or "result" in params
            ):
                raise Diagnostic(
                    "AGGREGATE_TARGET",
                    "Use an i64 field of the returned struct",
                    c.keyword,
                    function=fn.name.text,
                    **c.describe(),
                )
            if c.field in fields:
                raise Diagnostic(
                    "DUPLICATE_AGGREGATE",
                    "One reduction per result field",
                    c.keyword,
                    function=fn.name.text,
                    **c.describe(),
                )
            fields.add(c.field)
        source = fn.buffers.get(c.target)
        if c.projection:
            if (
                not record_slice(source)
                or c.projection not in table.members[item_type(source).name]
            ):
                raise Diagnostic(
                    "PROJECTION_TARGET",
                    "Expected a direct i64 input field",
                    c.keyword,
                    function=fn.name.text,
                    **c.describe(),
                )
        elif record_slice(source) and c.predicate != "result_length":
            raise Diagnostic(
                "PROJECTION_TARGET",
                "Select a field of the input record",
                c.keyword,
                function=fn.name.text,
                **c.describe(),
            )
        if (
            not readable(source)
            or c.binder in params
            or c.binder == "result"
            or (
                c.keyword.text == "ensures"
                and not c.field
                and (fn.result != I64 or "result" in params)
            )
        ):
            raise Diagnostic(
                "AGGREGATE_TARGET",
                "Use a named read slice, a fresh binder and an i64 aggregate result",
                c.keyword,
                function=fn.name.text,
                **c.describe(),
            )
        if c.where:
            cutoff = c.where.right
            if isinstance(cutoff, str) and (
                cutoff in ("value", "result")
                or not any(p.text == cutoff and t == I64 for p, t in fn.params)
            ):
                raise Diagnostic(
                    "FILTER_TARGET",
                    "Expected an i64 parameter or integer for the filter cutoff",
                    c.keyword,
                    function=fn.name.text,
                    **c.describe(),
                )
        key = (c.predicate, c.target, c.projection, c.op, c.limit, c.where, c.field, c.default)
        if key in seen:
            raise Diagnostic(
                "DUPLICATE_AGGREGATE",
                "Repeated aggregate clause",
                c.keyword,
                function=fn.name.text,
                **c.describe(),
            )
        seen.add(key)


def narrow_lengths(fn, zones):
    # All projected columns have the same row count and independent values.
    for name, projection in sorted(
        {(c.target, c.projection) for c in fn.aggregates if c.keyword.text == "requires"}
    ):
        lo, hi = domain(fn, name, projection).lengths()
        size = name + ".length"
        zones = [
            part
            for z in zones
            if (upper := z.constrain(size, 0, hi))
            if (part := upper.constrain(0, size, -lo))
        ]
        if not zones:
            raise Diagnostic(
                "UNSATISFIABLE_PRECONDITION",
                "No length admits these element and sum bounds",
                fn.name,
                function=fn.name.text,
                buffer=name,
            )
    return zones


def subset_bounds(facts, lengths):
    """Bounds for ANY subset, including an empty one and a filtered prefix.

    Never carry a positive lower bound (or negative upper bound) across a
    filter. With mixed signs a bounded total does not bound a subset.
    """
    low, high = facts.elements
    least, most = facts.totals(lengths)
    lower = least if high <= 0 else low * lengths[1]
    upper = most if low >= 0 else high * lengths[1]
    return min(0, lower), max(0, upper)


def sum_term(buffer, where=None):
    # The slice, comparison and evaluated cutoff together identify the sum.
    # Internal names cannot be spelled by an AK0 program.
    suffix = f":{where.op}:{where.right}" if where else ""
    return "$sum:" + buffer + suffix


def resolve_filter(where, arguments):
    if where is None or type(where.right) is int:
        return where
    return Comparison("value", where.op, arguments[where.right])


def fits(bounds):
    return MIN_I64 <= bounds[0] <= bounds[1] <= MAX_I64


def bounded(z, term, bounds):
    lo, hi = bounds
    upper = z.constrain(term, 0, hi)
    return upper.constrain(0, term, -lo) if upper else None


def bind_sum(fn, z, buffer, where=None, projection=None):
    facts = domain(fn, buffer, projection)
    lengths = z.interval(buffer + ".length")
    totals = subset_bounds(facts, lengths) if where else facts.totals(lengths)
    if not fits(totals):
        return None
    return bounded(z, sum_term(column(buffer, projection), where), totals)


def bind_measure(fn, z, c, buffer, arguments=None):
    """Use a named summary only for a checked fold or a public postcondition."""
    length = buffer + ".length"
    if c.predicate == "result_length":
        return z, length
    source = column(buffer, c.projection)
    if c.predicate in ("result_first", "result_last", "result_min", "result_max"):
        op = c.predicate.removeprefix("result_")
        symbol = (
            first_symbol(buffer, c.projection) if op == "first" else f"${op}:{source}:{c.default}"
        )
        minimum, maximum = z.interval(length)
        low, high = domain(fn, buffer, c.projection).elements
        if c.default is not None:
            if maximum == 0:
                low = high = c.default
            elif minimum == 0:
                low, high = min(low, c.default), max(high, c.default)
        return bounded(z, symbol, (low, high)), symbol
    where = resolve_filter(c.where, arguments) if arguments is not None else c.where
    return bind_sum(fn, z, buffer, where, c.projection), sum_term(source, where)


def check_result(fn, z, value):
    for c in fn.aggregates:
        if c.keyword.text != "ensures":
            continue
        actual = (
            value.get(c.field)
            if c.field and isinstance(value, dict)
            else None
            if c.field
            else value
        )
        state, expected = bind_measure(fn, z, c, c.target)
        if (
            not state
            or type(actual) not in (str, int)
            or state.assume(Comparison(actual, "!=", expected))
        ):
            raise Diagnostic(
                "AGGREGATE_UNPROVEN",
                "Cannot establish the declared aggregate result",
                c.keyword,
                function=fn.name.text,
                stage="sum_range" if not state else "result",
                **c.describe(),
            )


def call_contract(caller, callee, expr, z, result, arguments):
    """Only public promises cross a call; map the storage identity, not its length."""
    if not callee.aggregates:
        return z
    actual = {p.text: arg.token.text for (p, _), arg in zip(callee.params, expr.args)}
    for c in callee.aggregates:
        if c.keyword.text != "requires":
            continue
        name = actual[c.target]
        lengths = z.interval(name + ".length")
        facts = domain(caller, name, c.projection)
        if c.predicate == "forall" and lengths[1] == 0:
            continue
        bounds = facts.elements if c.predicate == "forall" else facts.totals(lengths)
        if intersect(bounds, c) != bounds:
            raise Diagnostic(
                "AGGREGATE_UNPROVEN",
                "Caller does not establish a required input property",
                expr.token,
                function=caller.name.text,
                contract_owner=callee.name.text,
                actual_buffer=name,
                stage="call",
                **c.describe(),
            )
    for c in callee.aggregates:
        if c.keyword.text == "ensures":
            name = actual[c.target]
            state, expected = bind_measure(caller, z, c, name, arguments)
            if state:
                observed = result[c.field] if c.field else result
                paths = state.assume(Comparison(observed, "==", expected))
                if not paths:
                    return None
                z = paths[0]
    return z


def congruent(z, actual, expected):
    # The sum of two signed i64s differs from its machine result by at most
    # one period. Exclude all three equalities before accepting any path.
    delta = Arithmetic(actual, "-", expected)
    return any(not z.assume(Comparison(delta, "!=", shift)) for shift in (0, -(1 << 64), 1 << 64))


def proves_selection(paths, proof, prefix, item, where):
    """Intersect each actual step path with BOTH polarities of the contract.

    Branch guards in the program need not have the same syntactic form. No
    selection fact is assumed when checking executable arithmetic.
    """
    test = Comparison(item, where.op, where.right) if where else True
    raw = Arithmetic(prefix, "+", item)
    for path, value in paths:
        result = proof.term(value)
        for included in path.assume(test):
            if not congruent(included, result, raw):
                return False
        for excluded in path.assume(test, False):
            if excluded.assume(Comparison(result, "!=", prefix)):
                return False
    return True


def symbolic_item(proof, path, name, lengths, *, first):
    ty = proof.fn.buffers[name]
    fields = proof.program.table.members[item_type(ty).name] if record_slice(ty) else (None,)
    row = {}
    for key in fields:
        value = first_symbol(name, key) if first and key else proof.fresh()
        facts = domain(proof.fn, name, key)
        span = subset_bounds(facts, lengths)
        path = bounded(path, value, facts.elements)
        if path and fits(span):
            path = bounded(path, value, span)
        if not path:
            return None, None
        row[key] = value
    return path, row if record_slice(ty) else row[None]


def prove_fold(proof, expr, env, z, seed):
    """Induct from zero with either a full or a conditionally included contribution.

    Return None to retain the conservative generic fold checker instead.
    A failed induction hypothesis must never be used to certify a later step.
    """
    source, _, step = expr.args
    name = source.token.text
    if (
        source.kind != "variable"
        or name not in proof.fn.buffers
        or id(expr) not in proof.program.integer_folds
        or z.assume(Comparison(proof.term(seed), "!=", 0))
    ):
        return None
    size = name + ".length"
    projection = None
    if record_slice(proof.fn.buffers[name]):
        projections = {
            c.projection
            for c in proof.fn.aggregates
            if c.target == name and c.predicate == "result_sum" and not c.field
        }
        if len(projections) != 1:
            return None
        projection = next(iter(projections))
    facts = domain(proof.fn, name, projection)
    lengths = z.interval(size)
    if lengths[1] == 0:
        return z, 0
    prefix = proof.fresh()
    # Prior selected values, with or without the current one, are subsets.
    lower, upper = subset_bounds(facts, lengths)
    active = z.constrain(0, size, -1)
    if not active:
        return z, 0
    active, row = symbolic_item(proof, active, name, lengths, first=False)
    if not active:
        return None
    item = row[projection] if projection else row
    raw = Arithmetic(prefix, "+", item)
    if fits((lower, upper)):
        active = bounded(active, prefix, (lower, upper))
        if active:
            active = bounded(active, raw, (lower, upper))
        if not active:
            return None
    # Mixed signs with only a final-sum bound do NOT constrain a prefix.
    # The regular operation checker still visits every intermediate operation.
    acc, element = expr.names
    paths = proof.eval(step, {**env, acc.text: prefix, element.text: row}, active)
    if not paths:
        return None
    candidates = [
        c.where
        for c in proof.fn.aggregates
        if c.target == name and c.projection == projection and c.where and not c.field
    ]
    for where in [*candidates, None]:
        if proves_selection(paths, proof, prefix, item, where):
            state = bind_sum(proof.fn, z, name, where, projection)
            if state is None:
                # Modular agreement is not a representability proof.
                return z, proof.fresh()
            return state, sum_term(column(name, projection), where)
    # Even the wrong filter may have a safe subset invariant. Preserve the
    # overflow proof but do not grant any requested sum identity in that case.
    if all(
        congruent(p, proof.term(v), raw) or not p.assume(Comparison(proof.term(v), "!=", prefix))
        for p, v in paths
    ):
        return z, proof.fresh()
    return None
