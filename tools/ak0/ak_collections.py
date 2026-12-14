"""AK0 pointwise contracts. Proof state is immutable across branches."""

from dataclasses import dataclass, replace

from ak_logic import ArithmeticZone, input_zones, limited
from ak_ranges import Proof
from ak_syntax import (
    I64,
    READABLE,
    WRITE,
    Arithmetic,
    Comparison,
    Diagnostic,
    Element,
    Relation,
    atoms,
    bind_term,
    is_slice,
    record_slice,
)


def nodes(expr):
    yield expr
    for child in expr.args:
        yield from nodes(child)


def validate_claims(fn, claims, counter=None):
    names = set(fn.scalar_names)
    params = {p.text for p, _ in fn.params}
    seen = set()
    if counter is not None:
        names.add(counter)
    elif fn.result == I64:
        names.add("result")
    for c in claims:

        def invalid(message, clause=c):
            raise Diagnostic(
                "INVARIANT_TARGET" if counter else "COLLECTION_TARGET",
                message,
                clause.keyword,
                function=fn.name.text,
                clause=str(clause),
            )

        def check_names(leaves, allowed, fail=invalid):
            for v in leaves:
                if isinstance(v, str) and v not in allowed:
                    fail(f"Expected an in-scope integer, found {v}")

        if "result" in params or counter == "result":
            invalid("Rename 'result' to use collection or loop contracts")
        if str(c) in seen:
            invalid("Duplicate contract")
        seen.add(str(c))
        if isinstance(c, Relation):
            check_names(c.test.leaves(), names)
            continue
        if fn.buffers.get(c.target) != WRITE:
            invalid("The observation target must be a write slice parameter")
        check_names(atoms(c.low), names)
        check_names(atoms(c.high), names)
        if not c.binder:
            continue
        if c.binder in params or c.binder in (counter, "result"):
            invalid("Use a fresh quantifier index")
        scope = names | {c.binder}
        check_names(atoms(c.value), scope)
        for v in atoms(c.value):
            if isinstance(v, Element):
                if fn.buffers.get(v.buffer) not in READABLE:
                    invalid("The expected value can load only a read slice parameter")
                check_names(atoms(v.index), scope)


def prepare(fn):
    validate_claims(fn, fn.collections)
    loops = []
    for node in nodes(fn.body):
        if node.kind == "for":
            validate_claims(fn, node.invariants, node.names[0].text)
            loops.append(node)
    return loops


def footprint(program, loop):
    """Find every mutation, even when nested in a subexpression or helper argument."""
    touched = set()
    pointwise = True
    for node in nodes(loop.args[2]):
        if node.kind == "store":
            touched.add(node.token.text)
            index = node.args[0]
            pointwise &= index.kind == "variable" and index.token.text == loop.names[0].text
        elif node.kind == "call" and (callee := program.functions.get(node.token.text)):
            arguments = {
                formal.text: actual.token.text
                for (formal, _), actual in zip(callee.params, node.args)
            }
            if callee.writes:
                pointwise = False
                touched.update(arguments[t.text] for t in callee.writes)
        elif node.kind in ("for", "fold"):
            pointwise = False
    return touched, pointwise


def describe_loop(program, loop):
    touched, pointwise = footprint(program, loop)
    index = loop.names[0].text
    return {
        "line": loop.token.line,
        "column": loop.token.column,
        "index": index,
        "declared": [c.describe() for c in loop.invariants],
        "inferred": [
            {
                "target": name,
                "rule": "visited indices keep their own iteration value; all other elements keep their loop-entry value",
            }
            for name in sorted(touched)
        ]
        if pointwise
        else [],
    }


# One arbitrary signed position. It is never a user identifier or an actual
# dereference: membership in a checked half-open interval guards every use.
POINT = "$point"


def inside(zone, low, high):
    sub = zone.constrain(low, POINT, 0)
    return sub.constrain(POINT, high, -1) if sub else None


def outside(zone, low, high):
    yield from zone.assume(Comparison(POINT, "<", low))
    yield from zone.assume(Comparison(POINT, ">=", high))


@dataclass(frozen=True)
class State(ArithmeticZone):
    facts: object
    cells: dict
    reads: tuple = ()

    def constrain(self, x, y, limit):
        facts = self.facts.intersect(x, y, limit)
        return replace(self, facts=facts) if facts is not None else None

    def store(self, buffer, value):
        return replace(self, cells={**self.cells, buffer: value})


def instantiate(term, env, read):
    """Bind exact arithmetic, resolving immutable source loads through read()."""
    if isinstance(term, Element):
        return read(term.buffer, bind_term(term.index, env))
    if isinstance(term, Arithmetic):
        a = instantiate(term.left, env, read)
        b = instantiate(term.right, env, read)
        if type(a) is int and type(b) is int:
            return bind_term(Arithmetic(a, term.op, b), {})
        return Arithmetic(a, term.op, b)
    return bind_term(term, env)


class PointProof(Proof):
    """Prove equality at an arbitrary position, never by finite unrolling."""

    def check(self, zones):
        fn = self.fn
        env = {p.text: p.text if ty == I64 else None for p, ty in fn.params}
        env.update({k: k for k in fn.lengths})
        self.entry = {n: "$entry:" + n for n, ty in fn.buffers.items() if ty == WRITE}
        for z in zones:
            for state, result in self.eval(fn.body, env, State(z.facts, self.entry)):
                self.assert_all(
                    fn.collections, state, {**env, "result": self.term(result)}, "postcondition"
                )

    def read(self, z, buffer, index):
        # Equal reads must agree. Distinct or undecidable indices may be
        # independent; this loses precision, never a concrete execution.
        for name, position, value in z.reads:
            if name == buffer and not z.assume(Comparison(index, "!=", position)):
                return z, value
        value = self.fresh()
        return replace(z, reads=z.reads + ((buffer, index, value),)), value

    def assert_all(self, claims, z, env, stage):
        for c in claims:

            def fail(reason, *, bounds=False, buffer=None, clause=c):
                if stage != "postcondition":
                    code = "INVARIANT_UNPROVEN"
                elif bounds:
                    code = "COLLECTION_BOUNDS_UNPROVEN"
                else:
                    code = clause.predicate.upper() + "_UNPROVEN"
                raise Diagnostic(
                    code,
                    reason,
                    clause.keyword,
                    function=self.fn.name.text,
                    stage=stage,
                    buffer=buffer or getattr(clause, "target", None),
                    **clause.describe(),
                )

            if isinstance(c, Relation):
                if z.assume(c.test.bind(env), False):
                    fail("The loop comparison does not follow on every path")
                continue
            lo, hi = bind_term(c.low, env), bind_term(c.high, env)
            size = env[c.target + ".length"]
            if (
                z.assume(Comparison(lo, "<", 0))
                or z.assume(Comparison(lo, ">", hi))
                or z.assume(Comparison(hi, ">", size))
            ):
                fail(f"Need 0 <= start <= stop <= {c.target}.length", bounds=True)
            part = inside(z, lo, hi)
            if not part:
                continue

            def load(buffer, index, reject=fail, scope=env):
                nonlocal part
                if part.assume(Comparison(index, "<", 0)) or part.assume(
                    Comparison(index, ">=", scope[buffer + ".length"])
                ):
                    reject(
                        f"Need a valid index in {buffer} for every quantified element",
                        bounds=True,
                        buffer=buffer,
                    )
                part, value = self.read(part, buffer, index)
                return value

            expected = (
                instantiate(c.value, {**env, c.binder: POINT}, load)
                if c.binder
                else self.entry[c.target]
            )
            if part.assume(Comparison(z.cells[c.target], "!=", expected)):
                fail("Cannot establish the required element value at every index")

    def assume_one(self, c, z, env, buffers, old):
        if isinstance(c, Relation):
            yield from z.assume(c.test.bind(env))
            return
        lo, hi = bind_term(c.low, env), bind_term(c.high, env)
        target = buffers[c.target]
        yield from outside(z, lo, hi)
        part = inside(z, lo, hi)
        if not part:
            return

        def load(name, index):
            nonlocal part
            part, value = self.read(part, buffers[name], index)
            return value

        expected = instantiate(c.value, {**env, c.binder: POINT}, load) if c.binder else old[target]
        yield from part.assume(Comparison(part.cells[target], "==", expected))

    def assume_all(self, claims, z, env, buffers, old):
        paths = [z]
        for c in claims:
            paths = limited(
                out for path in paths for out in self.assume_one(c, path, env, buffers, old)
            )
        return paths

    def forget(self, z, targets):
        for name in sorted(targets):
            z = z.store(name, self.fresh())
        return z

    def call(self, expr, values, zone):
        callee = self.program.functions.get(expr.token.text)
        for z, result in super().call(expr, values, zone):
            if not callee or not callee.writes:
                yield z, result
                continue
            # A call's frame refers to its own entry, not our function's entry.
            buffers = {
                p.text: a.token.text for (p, t), a in zip(callee.params, expr.args) if is_slice(t)
            }
            env = {p.text: self.term(v) for (p, t), v in zip(callee.params, values) if t == I64}
            env.update({p + ".length": a + ".length" for p, a in buffers.items()})
            env["result"] = result
            after = self.forget(z, [buffers[t.text] for t in callee.writes])
            for path in self.assume_all(callee.collections, after, env, buffers, z.cells):
                yield path, result

    def fold_state(self, expr, zone):
        # An additive result does not imply a pure step. Account for all
        # stores and helper effects, but preserve genuinely untouched buffers.
        touched, _ = footprint(self.program, expr)
        return self.forget(zone, touched)

    def walk(self, expr, env, zone):
        name = expr.token.text
        if expr.kind == "load":
            for z, index in self.eval(expr.args[0], env, zone):
                if record_slice(self.fn.buffers[name]):
                    yield z, self.read_row(name, z, index)
                else:
                    yield self.read(z, name, self.term(index))
        elif expr.kind == "store":
            at, value, tail = expr.args
            for z, index in self.eval(at, env, zone):
                position = Comparison(POINT, "==", self.term(index))
                for inner, v in self.eval(value, env, z):
                    for hit in inner.assume(position):
                        yield from self.eval(tail, env, hit.store(name, self.term(v)))
                    for miss in inner.assume(position, False):
                        yield from self.eval(tail, env, miss)
        else:
            yield from super().walk(expr, env, zone)

    def loop(self, expr, env, zone):
        start, stop, _, tail = expr.args
        counter = expr.names[0].text
        touched, pointwise = footprint(self.program, expr)
        buffers = {n: n for n in self.fn.buffers}
        for z, lo in self.eval(start, env, zone):
            for path, hi in self.eval(stop, env, z):
                lo, hi = self.term(lo), self.term(hi)
                if expr.names[1].text == "..=":
                    hi = Arithmetic(hi, "+", 1)
                self.assert_all(expr.invariants, path, {**env, counter: lo}, "initialization")
                # A reversed or empty range has the initial state, not the
                # state obtained by substituting the stop for the counter.
                for empty in path.assume(Comparison(lo, ">=", hi)):
                    yield from self.eval(tail, env, empty)
                for active in path.assume(Comparison(lo, "<", hi)):
                    yield from self.active_loop(
                        expr, env, active, lo, hi, touched, pointwise, buffers
                    )

    def active_loop(self, expr, env, active, lo, hi, touched, pointwise, buffers):
        _, _, body, tail = expr.args
        counter = expr.names[0].text

        def head(z, until):
            if not touched:
                yield z
            elif not pointwise:
                # No assumption of what arbitrary earlier iterations wrote.
                yield self.forget(z, touched)
            else:
                # Structural induction for stores solely to b[counter]: at lo
                # no positions have been visited. A step can change only its
                # own position, and output elements cannot be read. Hence any
                # visited position has exactly its own iteration's final value.
                # This evaluates the actual body, NOT the desired postcondition.
                yield from outside(z, lo, until)
                visited = inside(z, lo, until)
                if visited:
                    for out, _ in self.eval(body, {**env, counter: POINT}, visited):
                        yield out

        def assume(z, at):
            scope = {**env, counter: at}
            return limited(
                p
                for state in head(z, at)
                for p in self.assume_all(expr.invariants, state, scope, buffers, self.entry)
            )

        if expr.invariants or not pointwise:
            i = self.fresh()
            arbitrary = active.constrain(lo, i, 0).constrain(i, hi, -1)
            if arbitrary:
                for before in assume(arbitrary, i):
                    for after, _ in self.eval(body, {**env, counter: i}, before):
                        self.assert_all(
                            expr.invariants,
                            after,
                            {**env, counter: Arithmetic(i, "+", 1)},
                            "preservation",
                        )
        for done in assume(active, hi):
            yield from self.eval(tail, env, done)


def verify_points(program):
    for name, fn in program.functions.items():
        if fn.collections or any(loop.invariants for loop in program.loops[name]):
            PointProof(program, fn).check(input_zones(fn, arithmetic=True))
