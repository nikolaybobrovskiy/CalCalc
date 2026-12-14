"""Bounded integer reasoning for exact AK0 contracts.

A row is sum(coefficient * monomial) <= bound. Product columns are an
*over*-approximation. Only infeasibility can discharge a proof obligation.
All coefficient, endpoint and elimination operations use Python integers.
"""

from math import gcd

from ak_syntax import MAX_I64, MIN_I64, Arithmetic, Diagnostic

MAX_COLUMNS = 48
MAX_ROWS = 512
MAX_PAIRS = 4096
MAX_DEGREE = 16
MAX_BITS = 4096


def limit(message):
    raise Diagnostic("PROOF_LIMIT", message)


def combine(a, u, b, v):
    out = {k: c * u for k, c in a.items()}
    for key, c in b.items():
        out[key] = out.get(key, 0) + c * v
    return {k: c for k, c in out.items() if c}


def polynomial(term):
    if type(term) is int:
        return {(): term}
    if isinstance(term, str):
        return {(term,): 1}
    if not isinstance(term, Arithmetic):
        raise TypeError("Expected an integer contract term")
    a, b = polynomial(term.left), polynomial(term.right)
    if term.op in ("+", "-"):
        return combine(a, 1, b, 1 if term.op == "+" else -1)
    out = {}
    for left, x in a.items():
        for right, y in b.items():
            key = tuple(sorted(left + right))
            if len(key) > MAX_DEGREE or len(out) > MAX_COLUMNS:
                limit("Contract polynomial is too large")
            out[key] = out.get(key, 0) + x * y
    return {k: v for k, v in out.items() if v}


def put(rows, coefficients, bound):
    """Integer gcd tightening is valid also for a negative upper bound."""
    if not coefficients:
        return bound >= 0
    scale = gcd(*coefficients.values())
    key = tuple(sorted((k, c // scale) for k, c in coefficients.items()))
    bound //= scale
    if max(bound.bit_length(), *(c.bit_length() for _, c in key)) > MAX_BITS:
        limit("Proof coefficient limit reached")
    rows[key] = min(rows.get(key, bound), bound)
    if len(rows) > MAX_ROWS:
        limit("Too many inequalities; split the contract")
    return True


def box(rows, column):
    return -rows[((column, -1),)], rows[((column, 1),)]


def add_box(rows, key, low, high):
    put(rows, {key: 1}, high)
    put(rows, {key: -1}, -low)
    lo, hi = box(rows, key)
    return lo <= hi


def product_box(rows, monomial):
    lo, hi = 1, 1
    for name in monomial:
        x, y = box(rows, (name,))
        ends = lo * x, lo * y, hi * x, hi * y
        lo, hi = min(ends), max(ends)
    if all(monomial.count(name) % 2 == 0 for name in set(monomial)):
        lo = max(0, lo)
    return lo, hi


def project(rows, keep=None):
    """Eliminate all columns except keep. Preserve rows to reconstruct candidates.

    Pair positive and negative bounds for each eliminated variable. A rounded
    projection can retain spurious points; it must never drop an integer solution.
    """
    history = []
    while True:
        cost = {}
        for row in rows:
            for k, c in row:
                if k != keep:
                    cost.setdefault(k, [0, 0])[int(c > 0)] += 1
        if not cost:
            return rows, history
        if len(cost) > MAX_COLUMNS:
            limit("Too many arithmetic symbols")
        pivot = min(cost, key=lambda k: (cost[k][0] * cost[k][1], k))
        if cost[pivot][0] * cost[pivot][1] > MAX_PAIRS:
            limit("Too many elimination pairs")
        positive, negative, rest = [], [], {}
        for row, bound in rows.items():
            terms = dict(row)
            multiplier = terms.pop(pivot, 0)
            if not multiplier:
                rest[row] = bound
            else:
                (positive if multiplier > 0 else negative).append((multiplier, terms, bound))
        history.append((pivot, positive, negative))
        for a, p, u in positive:
            for b, n, v in negative:
                if not put(rest, combine(p, -b, n, a), -b * u + a * v):
                    return None, []
        rows = rest


def reconstruct(history, high):
    values = {}

    def remaining(terms, limit):
        return limit - sum(c * values[k] for k, c in terms.items())

    for pivot, positive, negative in reversed(history):
        lo = max(-((-remaining(t, r)) // c) for c, t, r in negative)
        hi = min(remaining(t, r) // c for c, t, r in positive)
        if lo > hi:
            return None
        values[pivot] = hi if high else lo
    return {k[0]: v for k, v in values.items() if len(k) == 1}


class IntegerFacts:
    def __init__(self, rows=None):
        self.rows = {} if rows is None else rows

    def intersect(self, x, y, bound):
        terms = combine(polynomial(x), 1, polynomial(y), -1)
        bound -= terms.pop((), 0)
        if not terms:
            return self if bound >= 0 else None
        rows = self.rows.copy()
        for column in terms:
            for name in column:
                if not add_box(rows, (name,), MIN_I64, MAX_I64):
                    return None
        if not put(rows, terms, bound):
            return None
        products = {k for row in rows for k, _ in row if len(k) > 1}
        for key in products:
            if not add_box(rows, key, *product_box(rows, key)):
                return None
        reduced, _ = project(rows)
        return None if reduced is None else IntegerFacts(rows)

    def interval(self, name):
        if type(name) is int:
            return name, name
        column = (name,)
        if not isinstance(name, str) or ((column, 1),) not in self.rows:
            return MIN_I64, MAX_I64
        reduced, _ = project(self.rows, column)
        return box(reduced, column)

    def candidates(self):
        _, history = project(self.rows)
        for high in (False, True):
            model = reconstruct(history, high)
            if model is not None:
                yield model
