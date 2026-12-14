"""Deterministic legal arrays for testing AK0 aggregate contracts."""

from dataclasses import dataclass

from ak_logic import COMPARE
from ak_reductions import domain
from ak_syntax import MAX_I64, MIN_I64, READABLE, Diagnostic, item_type, record_slice


def distribute(n, low, high, total):
    """Produce a concrete bounded vector, including a nonuniform variant when possible."""
    base, extra = divmod(total, n)
    cells = [base + 1] * extra + [base] * (n - extra)
    if n > 1:
        shift = min(high - cells[0], cells[-1] - low)
        cells[0] += shift
        cells[-1] -= shift
    return tuple(cells)


def vectors(fn, name, n, arguments, projection=None):
    if not n:
        return [()]
    facts = domain(fn, name, projection)
    low, high = facts.elements
    least, most = facts.totals((n, n))
    if low > high or least > most:
        return []
    cases = {}

    def add(values):
        if len(values) <= n:
            row = tuple(values) + (0,) * (n - len(values))
            if all(low <= x <= high for x in row) and least <= sum(row) <= most:
                cases[row] = None

    for value in (0, 1, -1, low, high):
        add((value,) * n)
    add(tuple(range(1, n + 1)))
    if projection and n >= 4:
        add((100, 105, 98, 102))
        add((4, 2, 0, 7))
    for c in fn.aggregates:
        if c.target == name and c.projection == projection and c.where:
            k = c.where.right
            cutoff = arguments[k] if isinstance(k, str) else k
            for value in (cutoff - 1, cutoff, cutoff + 1):
                add((value,))
                add((value,) * n)
            add((cutoff - 1, cutoff, cutoff + 1))
            add((cutoff + 1, cutoff, cutoff - 1))
    # Adjacent full-width totals; signed cancellation exposes overflowing prefixes.
    for row in (
        (MAX_I64 - 1, 1),
        (1, MAX_I64 - 1),
        (MIN_I64 + 1, -1),
        (-1, MIN_I64 + 1),
        (MAX_I64, 1, -1),
        (MIN_I64, -1, 1),
        (MAX_I64, 1),
        (MIN_I64, -1),
        (MAX_I64, MAX_I64, 2),
    ):
        add(row)
    for total in (least, most, least + 1, most - 1, 0):
        if least <= total <= most:
            row = distribute(n, low, high, total)
            add(row)
            add(row[::-1])
    return list(cases)


@dataclass(frozen=True)
class RecordRow:
    fields: tuple

    def get(self, name):
        return dict(self.fields)[name]


def record_vectors(fn, name, n, arguments, fields):
    """Sweep each component independently at one common, admissible row count."""
    columns = [vectors(fn, name, n, arguments, key) for key in fields]
    if not all(columns):
        return []
    base = [axis[0] for axis in columns]
    cases = {}

    def add(cols):
        rows = tuple(RecordRow(tuple(zip(fields, row))) for row in zip(*cols))
        cases[rows] = None
        cases[rows[::-1]] = None

    for i, axis in enumerate(columns):
        for seq in axis:
            add([*base[:i], seq, *base[i + 1 :]])
    # Exercise multiple varying components without a Cartesian explosion.
    for i in range(max(map(len, columns))):
        add([axis[(i + j) % len(axis)] for j, axis in enumerate(columns)])
    return list(cases)


def case_axis(fn, table, param, ty, value, arguments):
    if record_slice(ty):
        fields = tuple(table.members[item_type(ty).name])
        return record_vectors(fn, param, len(value), arguments, fields)
    if ty in READABLE:
        return vectors(fn, param, len(value), arguments)
    return [value]


def legal_vectors(fn, row):
    actual = {p.text: value for (p, _), value in zip(fn.params, row)}
    for c in fn.aggregates:
        data = actual[c.target]
        if c.projection:
            data = tuple(v.get(c.projection) for v in data)
        if c.binder and not all(COMPARE[c.op](x, c.limit) for x in data):
            return False
        if c.predicate == "sum" and not COMPARE[c.op](sum(data), c.limit):
            return False
    return True


def aggregate_cases(fn, rows, limit, table=None):
    # Keep lengths and scalar assignments fixed. Sweep each read input separately
    # rather than taking their (potentially exponential) Cartesian product.
    cases = {}
    for row in rows:
        arguments = {p.text: v for (p, _), v in zip(fn.params, row)}
        axes = [case_axis(fn, table, p.text, t, v, arguments) for (p, t), v in zip(fn.params, row)]
        if not all(axes):
            continue
        baseline = [axis[0] for axis in axes]
        for i, axis in enumerate(axes):
            for choice in axis:
                payload = tuple(baseline[:i] + [choice] + baseline[i + 1 :])
                if legal_vectors(fn, payload):
                    cases[payload] = None
                if len(cases) > limit:
                    raise Diagnostic(
                        "CASE_LIMIT", "Select one smaller aggregate entry", fn.name, limit=limit
                    )
    if not cases:
        raise Diagnostic(
            "NO_LEGAL_SAMPLES", "No legal reduction sample within the array limit", fn.name
        )
    return list(cases)
