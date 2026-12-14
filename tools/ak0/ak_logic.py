"""Finite signed order constraints for AK0. No external solver or runtime dependency."""

import itertools
import math
import operator

from ak_math import IntegerFacts
from ak_reductions import narrow_lengths
from ak_syntax import I64, MAX_I64, MIN_I64, Comparison, Diagnostic

NEGATE = {"<": ">=", "<=": ">", ">": "<=", ">=": "<", "==": "!=", "!=": "=="}
ZERO = ""  # Fixed zero; cannot be an AK0 identifier.
MAX_PATHS = 256
MAX_NAMES = 48


def limited(iterator):
    paths = []
    for item in iterator:
        if len(paths) >= MAX_PATHS:
            raise Diagnostic(
                "PROOF_LIMIT", "Split the function: too many proof paths", limit=MAX_PATHS
            )
        paths.append(item)
    return paths


class Zone:
    """Closed upper bounds for x - y. A relation creates a new immutable branch."""

    def __init__(self, names=frozenset({ZERO}), bounds=None):
        self.names = names
        self.bounds = bounds if bounds is not None else {(ZERO, ZERO): 0}

    def upper(self, x, y):
        if x == y:
            return 0
        if (x, y) in self.bounds:
            return self.bounds[x, y]
        # An absent node is a fresh signed integer, related only through zero.
        return self.bounds.get((x, ZERO), MAX_I64) + self.bounds.get((ZERO, y), -MIN_I64)

    def interval(self, term):
        if type(term) is int:
            return term, term
        if isinstance(term, str):
            return -self.upper(ZERO, term), self.upper(term, ZERO)
        return MIN_I64, MAX_I64

    def constrain(self, x, y, limit):
        """Intersect with x - y <= limit. Close through the new edge exactly once."""
        if type(x) is int:
            limit -= x
            x = ZERO
        if type(y) is int:
            limit += y
            y = ZERO
        if self.upper(x, y) <= limit:
            return self
        if self.upper(y, x) + limit < 0:
            return None
        names = self.names | {x, y}
        if len(names) > MAX_NAMES:
            raise Diagnostic(
                "PROOF_LIMIT", "Split the function: too many symbolic terms", limit=MAX_NAMES
            )
        data = {
            (a, b): min(self.upper(a, b), self.upper(a, x) + limit + self.upper(y, b))
            for a in names
            for b in names
        }
        return Zone(names, data)

    def assume(self, predicate, truth=True):
        if isinstance(predicate, bool):
            return [self] if predicate == truth else []
        if not isinstance(predicate, Comparison):
            return [self]  # Unknown guard: both branches must be checked.
        left, right = predicate.left, predicate.right
        op = predicate.op if truth else NEGATE[predicate.op]
        if op == "!=":
            choices = (self.constrain(left, right, -1), self.constrain(right, left, -1))
            return [z for z in choices if z is not None]
        if op in (">", ">="):
            left, right = right, left
        zone = self.constrain(left, right, -1 if op in ("<", ">") else 0)
        if zone and op == "==":
            zone = zone.constrain(right, left, 0)
        return [zone] if zone else []

    def assume_clause(self, clause, env):
        # The false guard is an alternative, not a proof of the consequent.
        guard = clause.guard.bind(env) if clause.guard else True
        test = clause.test.bind(env)
        return self.assume(guard, False) + [
            out for z in self.assume(guard) for out in z.assume(test)
        ]

    def implies(self, clause, env):
        guard = clause.guard.bind(env) if clause.guard else True
        test = clause.test.bind(env)
        return not any(z.assume(test, False) for z in self.assume(guard))


class ArithmeticZone(Zone):
    """Use linear elimination only when a contract needs arithmetic."""

    def __init__(self, facts=None):
        self.facts = facts if facts is not None else IntegerFacts()

    def constrain(self, x, y, limit):
        facts = self.facts.intersect(x, y, limit)
        return ArithmeticZone(facts) if facts is not None else None

    def interval(self, term):
        return self.facts.interval(term)


def validate_relations(fn):
    names = set(fn.scalar_names)
    if fn.relations and any(p.text == "result" for p, _ in fn.params):
        raise Diagnostic("RELATION_TARGET", "Rename parameter 'result' to use relations", fn.name)
    seen = set()
    for c in fn.relations:

        def invalid(message, clause=c):
            raise Diagnostic(
                "RELATION_TARGET",
                message,
                clause.keyword,
                function=fn.name.text,
                clause=str(clause),
            )

        if str(c) in seen:
            raise Diagnostic(
                "DUPLICATE_RELATION", "Repeated comparison clause", c.keyword, clause=str(c)
            )
        seen.add(str(c))
        for predicate in (c.guard, c.test):
            if predicate is None:
                continue
            for operand in predicate.leaves():
                if isinstance(operand, int) or operand in names:
                    continue
                if (
                    operand == "result"
                    and predicate is c.test
                    and c.keyword.text == "ensures"
                    and fn.result == I64
                ):
                    continue
                invalid(f"Expected an i64 parameter or permitted result, found {operand}")
        if c.keyword.text == "ensures" and "result" not in c.test.leaves():
            invalid("An ensures comparison must constrain the i64 result")
        if c.keyword.text == "requires" and not any(isinstance(v, str) for v in c.test.leaves()):
            invalid("A requires comparison must mention an input")


COMPARE = {
    "<": operator.lt,
    "<=": operator.le,
    "==": operator.eq,
    "!=": operator.ne,
    ">=": operator.ge,
    ">": operator.gt,
}


def meets_requirements(fn, env):
    """Independent concrete validation; relaxed product columns are not inputs."""

    def holds(predicate):
        bound = predicate.bind(env)
        return COMPARE[bound.op](bound.left, bound.right)

    if any(env[name] < 0 for name in fn.lengths):
        return False
    return all(c.low <= env[n] <= c.high for n, c in fn.requires.items()) and all(
        (c.guard and not holds(c.guard)) or holds(c.test)
        for c in fn.relations
        if c.keyword.text == "requires"
    )


def witnesses(fn, zone):
    inputs = fn.scalar_names
    found = False
    for model in zone.facts.candidates():
        env = {name: model.get(name, 0) for name in inputs}
        if meets_requirements(fn, env):
            yield env
            found = True
    if found:
        return
    # Product columns relax nonlinear predicates. Never use an artificial
    # product as evidence that the precondition admits an actual argument.
    candidates = {0, 1, -1}
    for c in fn.relations:
        if c.keyword.text == "requires":
            for pred in (c.test, c.guard):
                if pred:
                    for n in pred.leaves():
                        if type(n) is int:
                            root = math.isqrt(abs(n))
                            candidates.update((n, root, -root))
    axes = []
    for name in inputs:
        lo, hi = zone.interval(name)
        axes.append(
            sorted({lo, hi, *(v for v in candidates if lo <= v <= hi)}, key=lambda n: (abs(n), n))
        )
    for row in itertools.islice(itertools.product(*axes), 256):
        env = dict(zip(inputs, row))
        if meets_requirements(fn, env):
            yield env


def input_zones(fn, *, arithmetic=False):
    needs_math = arithmetic or bool(fn.aggregates) or any(c.arithmetic for c in fn.relations)
    zones = [ArithmeticZone() if needs_math else Zone()]
    for length in fn.lengths:
        zones = [z.constrain(0, length, 0) for z in zones]
    for name, c in fn.requires.items():
        zones = [
            low
            for z in zones
            if (high := z.constrain(name, 0, c.high))
            if (low := high.constrain(0, name, -c.low))
        ]
        if not zones:
            raise Diagnostic(
                "UNSATISFIABLE_PRECONDITION",
                "No valid length satisfies this range",
                c.keyword,
                function=fn.name.text,
                clause=str(c),
            )
    env = {name: name for name in fn.scalar_names}
    for clause in fn.relations:
        if clause.keyword.text == "requires":
            zones = limited(out for z in zones for out in z.assume_clause(clause, env))
            if not zones:
                raise Diagnostic(
                    "UNSATISFIABLE_PRECONDITION",
                    "No signed inputs satisfy these requirements",
                    clause.keyword,
                    function=fn.name.text,
                    clause=str(clause),
                )
    zones = narrow_lengths(fn, zones)
    needs_witness = any(c.arithmetic and c.keyword.text == "requires" for c in fn.relations)
    if needs_witness and not any(next(witnesses(fn, z), None) is not None for z in zones):
        raise Diagnostic(
            "PRECONDITION_UNPROVEN",
            "No concrete input found for arithmetic requirements",
            fn.name,
            function=fn.name.text,
        )
    return zones
