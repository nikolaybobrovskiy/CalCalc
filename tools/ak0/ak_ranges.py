"""Conservative proofs for AK0 signed integer contracts, independent of Rust."""

from dataclasses import dataclass

from ak_logic import ArithmeticZone, input_zones, limited, validate_relations
from ak_record_folds import prove_record
from ak_reductions import (
    call_contract,
    check_result,
    first_symbol,
    prove_fold,
    require_nonempty,
    validate_aggregates,
)
from ak_syntax import (
    I64,
    MAX_I64,
    MIN_I64,
    Arithmetic,
    Comparison,
    Diagnostic,
    is_slice,
    item_type,
    record_slice,
)
from ak_updates import alternatives, check_updates, validate_updates


@dataclass(frozen=True)
class Span:
    low: int
    high: int

    def strings(self):
        return [str(self.low), str(self.high)]


FULL = Span(MIN_I64, MAX_I64)


def bounds(value):
    return value if isinstance(value, Span) else FULL


def arithmetic(op, left, right):
    a, b = bounds(left), bounds(right)
    if op == "+":
        low, high = a.low + b.low, a.high + b.high
    elif op == "-":
        low, high = a.low - b.high, a.high - b.low
    else:
        products = (a.low * b.low, a.low * b.high, a.high * b.low, a.high * b.high)
        low, high = min(products), max(products)
    # Python products are exact. A continuous interval crossing a signed
    # wrap point cannot be narrowed to one smaller signed interval.
    period = 1 << 64
    cycles = (low - MIN_I64) // period
    if (high - MIN_I64) // period != cycles:
        return FULL
    return Span(low - cycles * period, high - cycles * period)


def validate_contracts(program, fn):
    declared = set()
    params = {name.text: ty for name, ty in fn.params}
    params.update({length: I64 for length in fn.lengths})
    for c in fn.ranges:
        key = (c.keyword.text, c.label)
        if key in declared:
            raise Diagnostic("DUPLICATE_RANGE", "One range per target", c.target, target=c.label)
        declared.add(key)
        if c.keyword.text == "requires":
            target = params.get(c.label)
        elif c.target.text != "result":
            target = None
        elif not c.member:
            target = fn.result
        else:
            member = program.table.members.get(fn.result.name, {}).get(c.member.text)
            target = program.table.resolve(fn.result, member)
        if target != I64:
            raise Diagnostic(
                "RANGE_TARGET",
                "Expected an i64 parameter, result, field or variant payload",
                c.member or c.target,
                function=fn.name.text,
                target=c.label,
            )


def require_subset(c, value, caller, callee, site):
    inferred = bounds(value)
    if inferred.low < c.low or inferred.high > c.high:
        raise Diagnostic(
            "RANGE_UNPROVEN",
            "Cannot prove the inferred range fits the contract",
            site,
            function=caller,
            contract_owner=callee,
            kind=c.keyword.text,
            target=c.label,
            expected=[str(c.low), str(c.high)],
            inferred=inferred.strings(),
        )


def require_relation(clause, zone, env, caller, callee, site):
    if not zone.implies(clause, env):
        raise Diagnostic(
            "RELATION_UNPROVEN",
            "The contract does not follow on every path",
            site,
            function=caller,
            contract_owner=callee,
            **clause.describe(),
        )


class Proof:
    """Evaluate symbolic paths; use only published contracts for a call."""

    def __init__(self, program, fn):
        self.program = program
        self.fn = fn
        self.serial = 0

    def fresh(self):
        self.serial += 1
        return f"${self.serial}"

    def term(self, value):
        # Never conflate independent unknown values, even within one call.
        return value if type(value) in (str, int) else self.fresh()

    def check(self, zones):
        inputs = {p.text: p.text if ty == I64 else None for p, ty in self.fn.params}
        inputs.update({key: key for key in self.fn.lengths})
        if self.fn.updates:
            for p, ty in self.fn.params:
                inputs[p.text] = {k: f"{p.text}.{k}" for k in self.program.table.members[ty.name]}
        name = self.fn.name.text
        for start in zones:
            for zone, value in self.eval(self.fn.body, inputs, start):
                check_updates(self.fn, zone, value)
                for c in self.fn.ensures:
                    actual = value
                    if c.member and isinstance(value, dict):
                        if c.member.text not in value:
                            continue  # different enum tag
                        actual = value[c.member.text]
                    require_subset(c, Span(*zone.interval(actual)), name, name, c.keyword)
                env = {**inputs, "result": self.term(value)}
                check_result(self.fn, zone, value if isinstance(value, dict) else env["result"])
                for c in self.fn.relations:
                    if c.keyword.text == "ensures":
                        require_relation(c, zone, env, name, name, c.keyword)

    def calculate(self, zone, op, a, b):
        # Do not infer e.g. x+1>x across a signed wrap. Preserve an exact
        # offset only when this entire input interval does not overflow.
        left, right = Span(*zone.interval(a)), Span(*zone.interval(b))
        out = arithmetic(op, left, right)
        if out.low == out.high:
            return zone, out.low
        result = self.fresh()
        if op == "+" and type(a) is int:
            a, b, left = b, a, right
        if op in ("+", "-") and isinstance(a, str) and type(b) is int:
            offset = b if op == "+" else -b
            if MIN_I64 <= left.low + offset and left.high + offset <= MAX_I64:
                return zone.constrain(result, a, offset).constrain(a, result, -offset), result
        return zone.constrain(result, 0, out.high).constrain(0, result, -out.low), result

    def machine_paths(self, zone, token, a, b):
        op = token.text
        roots = self.program.overflow_roots.get(self.fn.name.text)
        if roots:
            raw = Arithmetic(a, op, b)
            if zone.assume(Comparison(raw, "<", MIN_I64)) or zone.assume(
                Comparison(raw, ">", MAX_I64)
            ):
                raise Diagnostic(
                    "OVERFLOW_UNPROVEN",
                    "Cannot exclude intermediate signed overflow",
                    token,
                    operator=op,
                    function=self.fn.name.text,
                    required_by=sorted(roots),
                )
        # The result symbol has an implicit i64 domain. On a safe path
        # it equals the mathematical term; wrapped paths must stay distinct.
        if not isinstance(zone, ArithmeticZone) or (type(a) is int and type(b) is int):
            yield self.calculate(zone, op, a, b)
            return
        raw = Arithmetic(a, op, b)
        result = self.fresh()
        for path in zone.assume(Comparison(result, "==", raw)):
            yield path, result
        for cmp, bound, direction in (("<", MIN_I64, 1), (">", MAX_I64, -1)):
            for path in zone.assume(Comparison(raw, cmp, bound)):
                if op == "*":
                    # A product may wrap many times. Forget the value rather
                    # than incorrectly assume it differs by exactly 2**64.
                    yield path, result
                else:
                    wrapped = Arithmetic(raw, "+", direction * (1 << 64))
                    for narrowed in path.assume(Comparison(result, "==", wrapped)):
                        yield narrowed, result

    def call(self, expr, values, zone):
        name = expr.token.text
        if name not in self.program.functions:
            yield zone, self.fresh()
            return
        fn = self.program.functions[name]
        env = {p.text: self.term(v) for (p, ty), v in zip(fn.params, values) if ty == I64}
        if fn.updates:
            for (p, ty), value in zip(fn.params, values):
                fields = value if isinstance(value, dict) else {}
                for key in self.program.table.members[ty.name]:
                    env[f"{p.text}.{key}"] = self.term(fields.get(key))
        for (p, ty), arg in zip(fn.params, expr.args):
            formal = p.text
            if is_slice(ty):
                formal += ".length"
                if arg.kind == "variable" and arg.token.text in self.fn.buffers:
                    env[formal] = arg.token.text + ".length"
                else:
                    env[formal] = self.fresh()
            c = fn.requires.get(formal)
            if c:
                require_subset(
                    c, Span(*zone.interval(env[formal])), self.fn.name.text, name, arg.token
                )
        for c in fn.relations:
            if c.keyword.text == "requires":
                require_relation(c, zone, env, self.fn.name.text, name, expr.token)
        if fn.updates:
            # Missing guarantees are unknown, not the contents of the private helper.
            result = {k: self.fresh() for k in self.program.table.members[fn.result.name]}
            paths = [zone]
            for c in fn.updates:
                paths = limited(
                    out
                    for path in paths
                    for branch, expected in alternatives(c, env, path)
                    for out in branch.assume(Comparison(result[c.field], "==", expected))
                )
            for path in paths:
                yield path, result
            return
        result = self.fresh() if fn.result == I64 else None
        if fn.field_claims:
            result = dict.fromkeys(self.program.table.members[fn.result.name])
            for c in fn.field_claims:
                result[c.field] = self.fresh()
        zone = call_contract(self.fn, fn, expr, zone, result, env)
        if zone is None:
            return
        if fn.ensures and fn.result != I64 and not fn.field_claims:
            result = dict.fromkeys(self.program.table.members[fn.result.name])
        for c in fn.ensures:
            if c.member:
                value = result[c.member.text] = (
                    result[c.member.text] if result[c.member.text] is not None else self.fresh()
                )
            else:
                value = result
            zone = zone.constrain(value, 0, c.high)
            if zone:
                zone = zone.constrain(0, value, -c.low)
            if not zone:
                return
        env["result"] = result
        paths = [zone]
        for c in fn.relations:
            if c.keyword.text == "ensures":
                paths = limited(out for z in paths for out in z.assume_clause(c, env))
        for z in paths:
            yield z, result

    def eval(self, expr, env, zone):
        return limited(self.walk(expr, env, zone))

    def check_position(self, expr, z, index):
        idx = self.term(index)
        size = expr.token.text + ".length"
        if z.assume(Comparison(idx, "<", 0)) or z.assume(Comparison(idx, ">=", size)):
            raise Diagnostic(
                "BOUNDS_UNPROVEN",
                f"Need 0 <= index < {size}",
                expr.token,
                function=self.fn.name.text,
                buffer=expr.token.text,
                access=expr.kind,
                index_range=list(map(str, z.interval(idx))),
                length_range=list(map(str, z.interval(size))),
            )

    def loop(self, expr, env, zone):
        start, stop, body, tail = expr.args
        counter, op = expr.names
        for z, lo in self.eval(start, env, zone):
            for path, hi in self.eval(stop, env, z):
                index = self.fresh()
                # Verify an arbitrary iteration. Do not leak its facts to
                # the continuation, which also runs for an empty range.
                inner = path.constrain(self.term(lo), index, 0)
                if inner:
                    inner = inner.constrain(index, self.term(hi), -1 if op.text == ".." else 0)
                if inner:
                    self.eval(body, {**env, counter.text: index}, inner)
                yield from self.eval(tail, env, path)

    def read_row(self, buffer, z, index):
        # Equal fields at the literal/proved first position are the same
        # values seen in the first fold step. Later positions stay independent.
        first = not z.assume(Comparison(self.term(index), "!=", 0))
        ty = item_type(self.fn.buffers[buffer])
        return {
            key: first_symbol(buffer, key) if first else self.fresh()
            for key in self.program.table.members[ty.name]
        }

    def fold_state(self, expr, zone):
        return zone

    def walk(self, expr, env, zone):
        args = expr.args
        name = expr.token.text
        match expr.kind:
            case "unit":
                yield zone, None
            case "length":
                yield zone, env[name + ".length"]
            case "for":
                yield from self.loop(expr, env, zone)
            case "load" | "store":
                for z, idx in self.eval(args[0], env, zone):
                    self.check_position(expr, z, idx)
                    if expr.kind == "load":
                        yield (
                            z,
                            self.read_row(name, z, idx)
                            if record_slice(self.fn.buffers[name])
                            else self.fresh(),
                        )
                    else:
                        for inner, _ in self.eval(args[1], env, z):
                            yield from self.eval(args[2], env, inner)
            case "integer":
                yield zone, int(name)
            case "boolean":
                yield zone, name == "true"
            case "variable":
                yield zone, env[name]
            case "let":
                for z, value in self.eval(args[0], env, zone):
                    yield from self.eval(args[1], {**env, expr.names[0].text: value}, z)
            case "if":
                for z, condition in self.eval(args[0], env, zone):
                    for branch, truth in zip(args[1:], (True, False)):
                        for narrowed in z.assume(condition, truth):
                            yield from self.eval(branch, env, narrowed)
            case "match":
                for z, subject in self.eval(args[0], env, zone):
                    for pat, body in zip(expr.patterns, args[1:]):
                        if isinstance(subject, dict) and pat.variant.text not in subject:
                            continue
                        local = env.copy()
                        if pat.binding:
                            local[pat.binding.text] = (
                                subject[pat.variant.text] if isinstance(subject, dict) else None
                            )
                        yield from self.eval(body, local, z)
            case "fold":
                for z, _ in self.eval(args[0], env, zone):
                    for inner, seed in self.eval(args[1], env, z):
                        head = self.fold_state(expr, inner)
                        if self.fn.aggregates:
                            components = id(expr) in self.program.record_folds or any(
                                c.predicate in ("result_min", "result_max") and not c.field
                                for c in self.fn.aggregates
                            )
                            rule = prove_record if components else prove_fold
                            summary = rule(self, expr, env, head, seed)
                            if summary is not None:
                                yield summary
                                continue
                        yield inner, seed
                        # An arbitrary last iteration, NOT the first iteration.
                        local = {**env, expr.names[0].text: None, expr.names[1].text: self.fresh()}
                        yield from self.eval(args[2], local, head)
            case _:
                # Preserve the constraints from evaluating each sibling.
                paths = [(zone, ())]
                for arg in args:
                    paths = limited(
                        (out, (*prev, value))
                        for z, prev in paths
                        for out, value in self.eval(arg, env, z)
                    )
                for z, values in paths:
                    match expr.kind:
                        case "call" | "parallel":
                            # Check the whole-slice preconditions and export only the batch
                            # promises. A parallel lowering additionally needs its linked law.
                            yield from self.call(expr, values, z)
                        case "record":
                            yield z, {f.text: v for f, v in zip(expr.names, values)}
                        case "variant":
                            yield z, {expr.names[0].text: values[0] if values else None}
                        case "field":
                            record = values[0]
                            yield z, record.get(name) if isinstance(record, dict) else None
                        case "binary":
                            a, b = map(self.term, values)
                            if name in ("+", "-", "*"):
                                yield from self.machine_paths(z, expr.token, a, b)
                            else:
                                yield z, Comparison(a, name, b)
                        case _:
                            raise AssertionError(expr.kind)


def verify(program):
    # Validate *all* interfaces before treating any clause as an assumption.
    starts = {}
    for name, fn in program.functions.items():
        validate_updates(fn, program.table)
        validate_contracts(program, fn)
        validate_relations(fn)
        validate_aggregates(fn, program.table)
        needs_math = bool(fn.updates) or any(
            f.updates or any(c.arithmetic for c in f.relations)
            for callee in program.calls[name]
            if (f := program.functions.get(callee))
        )
        starts[name] = input_zones(fn, arithmetic=needs_math or name in program.overflow_roots)
    for name, fn in program.functions.items():
        # Do not expose a repairable nonempty diagnostic until every interface is valid.
        require_nonempty(fn, starts[name])
    for name, fn in program.functions.items():
        # No path expansion when a body has no local obligation.
        providers = [program.functions[n] for n in program.calls[name] if n in program.functions]
        if (
            name in program.overflow_roots
            or program.accesses[name]
            or any(c.keyword.text == "ensures" for c in fn.contracts)
            or any(c.keyword.text == "requires" for callee in providers for c in callee.contracts)
        ):
            try:
                Proof(program, fn).check(starts[name])
            except Diagnostic as exc:
                # E.g. n - 1 - i needs a relation between three terms, not
                # just a pairwise difference. Retry only that failed proof.
                if exc.data["code"] != "BOUNDS_UNPROVEN" or isinstance(
                    starts[name][0], ArithmeticZone
                ):
                    raise
                Proof(program, fn).check(input_zones(fn, arithmetic=True))
