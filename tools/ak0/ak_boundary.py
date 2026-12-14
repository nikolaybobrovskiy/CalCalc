"""Deterministic boundary inputs and independent, instrumented native execution."""

import itertools
import math
import operator
import os
import subprocess
import tempfile
from pathlib import Path

from ak_logic import COMPARE, ArithmeticZone, input_zones, meets_requirements, witnesses
from ak_native import build, kernels, rust_type
from ak_observer import RUST_CAPTURE, capture, loop_claims, observe, snapshots
from ak_reductions import domain
from ak_sum_cases import RecordRow, aggregate_cases
from ak_syntax import (
    BOOL,
    I64,
    MAX_I64,
    MIN_I64,
    SLICE,
    WRITE,
    Aggregate,
    Collection,
    Diagnostic,
    Element,
    Expr,
    Relation,
    Update,
    atoms,
    is_slice,
    item_type,
    record_slice,
)

MAX_CASES = 4096
PROBE_WORKERS = 3
MAX_PRODUCT = 256
MAX_SLICE = 64


def reachable(program, name):
    seen, todo = set(), [name]
    while todo:
        symbol = todo.pop()
        if symbol in seen or symbol not in program.functions:
            continue
        seen.add(symbol)
        todo.extend(program.calls[symbol])
        yield program.functions[symbol]


def boundaries(functions):
    anchors = {MIN_I64, MAX_I64, 0}
    for fn in functions:
        for c in fn.ranges:
            anchors.update((c.low, c.high))
        for c in fn.relations:
            for pred in (c.test, c.guard):
                if pred:
                    anchors.update(v for v in pred.leaves() if isinstance(v, int))
        for c in fn.aggregates:
            if c.where:
                # Include an ordinary positive cutoff in addition to signed extrema.
                anchors.add(c.where.right if type(c.where.right) is int else 100)
            if c.limit is not None:
                anchors.add(c.limit)
        claims = list(fn.collections)
        nodes = [fn.body]
        while nodes:
            expr = nodes.pop()
            if expr.kind == "integer":
                anchors.add(int(expr.token.text))
            nodes.extend(expr.args)
            claims.extend(expr.invariants)
        for c in claims:
            if isinstance(c, Relation):
                anchors.update(v for v in c.test.leaves() if isinstance(v, int))
            else:
                for term in (c.low, c.high, c.value):
                    for v in atoms(term):
                        if isinstance(v, int):
                            anchors.add(v)
                        elif isinstance(v, Element):
                            anchors.update(k for k in atoms(v.index) if isinstance(k, int))
    return sorted(
        {point + d for point in anchors for d in (-1, 0, 1) if MIN_I64 <= point + d <= MAX_I64}
    )


def sample_slice(n):
    return tuple((i + 1) * (-1 if i % 2 else 1) for i in range(n))


def length_cases(points):
    lengths = {0, 1, 2, 3, 4, 8}
    lengths.update(n for n in points if 0 <= n <= MAX_SLICE)
    return [sample_slice(n) for n in sorted(lengths)]


def scalar_env(fn, row):
    return {
        p.text + ".length" if is_slice(t) else p.text: len(v) if is_slice(t) else v
        for (p, t), v in zip(fn.params, row)
    }


def candidate_rows(fn, points, *, collection=False):
    # Full product for small domains; otherwise sweep each axis around one
    # legal baseline, plus the two endpoint corners. Never silently truncate.
    axes = []
    for param, ty in fn.params:
        if ty == BOOL:
            values = [False, True]
        elif is_slice(ty) and (
            collection or ty != SLICE or any(".length" in str(c) for c in fn.contracts)
        ):
            values = length_cases(points)
        elif ty == SLICE:
            values = [(), *((p,) for p in points), (points[0], points[-1]), (0, 0)]
        else:
            c = fn.requires.get(param.text)
            values = [p for p in points if not c or c.low <= p <= c.high]
        axes.append(values)
    if math.prod(map(len, axes)) <= MAX_PRODUCT:
        return list(itertools.product(*axes)), "product"
    if sum(len(axis) - 1 for axis in axes) + 1 > MAX_CASES:
        raise Diagnostic("CASE_LIMIT", "Too many boundary cases", fn.name, limit=MAX_CASES)
    baseline = [
        min(axis, key=lambda x: len(x) if isinstance(x, tuple) else abs(x)) for axis in axes
    ]
    rows = dict.fromkeys((tuple(axis[0] for axis in axes), tuple(axis[-1] for axis in axes)))
    for i, axis in enumerate(axes):
        for value in axis:
            rows[tuple(baseline[:i] + [value] + baseline[i + 1 :])] = None
    return list(rows), "axis-sweep"


def legal(fn, row):
    return meets_requirements(fn, scalar_env(fn, row))


def rows_for(fn, points, *, collection=False):
    rows, strategy = candidate_rows(fn, points, collection=collection)
    if not fn.aggregates and not fn.relations and not any(c.member for c in fn.requires.values()):
        return rows, strategy
    unique = dict.fromkeys(row for row in rows if legal(fn, row))
    # Constraints can couple several inputs. Even a sweep missing every
    # legal row gets legal endpoints of each feasible integer zone. Equal
    # and adjacent input pairs exercise both sides of implication guards.
    pairs = set()
    for c in fn.relations:
        for pred in (c.guard, c.test):
            if pred and all(isinstance(v, str) and v != "result" for v in (pred.left, pred.right)):
                pairs.add((pred.left, pred.right))

    def endpoints(zone):
        # A sum constraint makes independent per-axis maxima invalid. Use
        # joint candidates, then re-evaluate the exact input requirements.
        if isinstance(zone, ArithmeticZone):
            models = witnesses(fn, zone)
        else:
            models = (
                {name: zone.interval(name)[side] for name in fn.scalar_names} for side in (0, 1)
            )
        for model in models:
            if any(not 0 <= model.get(length, 0) <= MAX_SLICE for length in fn.lengths):
                continue
            row = tuple(
                sample_slice(model.get(p.text + ".length", 0))
                if is_slice(ty)
                else model.get(p.text, 0)
                if ty == I64
                else False
                for p, ty in fn.params
            )
            if not legal(fn, row):
                continue
            unique[row] = None
            if len(unique) > MAX_CASES:
                raise Diagnostic("CASE_LIMIT", "Too many boundary cases", fn.name, limit=MAX_CASES)

    for zone in input_zones(fn):
        endpoints(zone)
        for a, b in sorted(pairs):
            for diff in (-1, 0, 1):
                sub = zone.constrain(a, b, diff)
                if sub:
                    sub = sub.constrain(b, a, -diff)
                    if sub:
                        endpoints(sub)
    if not unique:
        raise Diagnostic(
            "NO_LEGAL_SAMPLES", "No legal input was generated; narrow the domain", fn.name
        )
    return list(unique), strategy + "+relations"


def sample_buffers(fn, rows):
    """Distinct nonzero destination sentinels expose skipped writes.

    Also exercise extrema without growing the Cartesian product per element.
    """
    variants = {}
    for row in rows:
        for offset in (None, 0, 1):
            case = []
            for i, ((_, ty), v) in enumerate(zip(fn.params, row)):
                if ty == WRITE:
                    v = tuple(-10000 - i * 100 - k for k in range(len(v)))
                elif is_slice(ty):
                    if offset is not None:
                        # Each singleton read argument sees both signed extrema.
                        values = (MAX_I64, MIN_I64, 0, -1)
                        v = tuple(
                            values[(k + (i + offset) % 2) % len(values)] for k in range(len(v))
                        )
                    elif i:
                        v = tuple(100 * i + k + 1 for k in range(len(v)))
                case.append(v)
            variants[tuple(case)] = None
    return list(variants)


def composition_samples(fn, batch):
    """Use complete, asymmetric summaries and their reversals before sparse probes."""
    pairs = [
        ((100, 114, 95, 106, 6), (103, 105, 99, 101, 7)),
        ((-12, -3, -19, -9, 0), (-7, 0, -11, -4, 17)),
        ((1, MAX_I64, -1, 0, MAX_I64 - 1), (-3, 5, MIN_I64, 2, 1)),
        ((101, 105, 98, 102, 4), (104, 105, 98, 99, 0)),
    ]
    # The unproved test path can have missing public fields. Names are taken
    # from the batch claims only; never use the merge body as a test oracle.
    for a, b in pairs:
        for order in ((a, b), (b, a)):
            sample = {}
            for (p, _), values in zip(fn.params, order):
                columns = dict(
                    zip(
                        ("result_first", "result_max", "result_min", "result_last", "result_sum"),
                        values,
                    )
                )
                for c in batch.field_claims:
                    if c.predicate in columns:
                        sample[f"{p.text}.{c.field}"] = columns[c.predicate]
            yield sample


def update_cases(fn, table, batch=None):
    """Materialize legal pairs, not a Cartesian product of unrelated extrema."""
    fields = [[(k, p.text + "." + k) for k in table.members[t.name]] for p, t in fn.params]
    names = [name for group in fields for _, name in group]
    rows = {}

    def offer(model):
        env = {k: model.get(k, 0) for k in names}
        if not all(MIN_I64 <= v <= MAX_I64 for v in env.values()) or not meets_requirements(
            fn, env
        ):
            return
        pair = tuple(RecordRow(tuple((k, env[n]) for k, n in group)) for group in fields)
        rows[pair] = None
        if len(rows) > MAX_CASES:
            raise Diagnostic("CASE_LIMIT", "Too many state probes", fn.name, limit=MAX_CASES)

    def targets():
        # Single-coordinate cases include a missing carry and both signed endpoints.
        for name in names:
            for k in (0, 1, -1, MIN_I64, MAX_I64):
                yield {name: k}
        for c in fn.updates:
            if c.predicate == "copy":
                continue
            a, b = c.operands
            if a == b:
                continue
            for u, v in (
                (100, 105),
                (100, 98),
                (100, 100),
                (-7, -3),
                (-7, -9),
                (MAX_I64 - 1, 1),
                (1, MAX_I64 - 1),
                (MAX_I64, 1),
                (MIN_I64, -1),
                (MIN_I64, MAX_I64),
            ):
                yield {a: u, b: v}

    if batch is not None:
        for pair in composition_samples(fn, batch):
            offer(pair)
    # Try a direct small case, then use a joint model to complete constrained fields.
    zones = input_zones(fn, arithmetic=True)
    for sample in targets():
        offer(sample)
        for zone in zones:
            for name, fixed in sample.items():
                zone = zone.constrain(name, 0, fixed)
                if zone:
                    zone = zone.constrain(0, name, -fixed)
                if not zone:
                    break
            if zone:
                for model in zone.facts.candidates():
                    offer({**model, **sample})
    if not rows:
        for zone in zones:
            for model in witnesses(fn, zone):
                offer(model)
    if not rows:
        raise Diagnostic("NO_RANGE_TESTS", "No concrete update pair found", fn.name)
    return list(rows)


def test_plan(program, symbol):
    entries = [program.lookup(symbol)] if symbol else program.functions.values()
    plan, strategies, skipped = [], {}, []
    for fn in entries:
        name = fn.name.text
        graph = list(reachable(program, name))
        if not any(
            node.contracts
            or loop_claims(program, node)
            or node.name.text in program.overflow_roots
            or program.accesses[node.name.text]
            for node in graph
        ):
            continue
        if fn.updates:
            batch = program.functions[fn.composes.text] if fn.composes else None
            rows = update_cases(fn, program.table, batch)
            if len(plan) + len(rows) > MAX_CASES:
                raise Diagnostic(
                    "CASE_LIMIT", "Select one smaller test entry", fn.name, limit=MAX_CASES
                )
            strategies[name] = "ordered-state-pairs" if fn.composes else "state-and-row"
            plan.extend((fn, values) for values in rows)
            continue
        if fn.generics or any(ty not in (I64, BOOL) and not is_slice(ty) for _, ty in fn.params):
            skipped.append(name)
            continue
        collection = any(node.collections or loop_claims(program, node) for node in graph)
        aggregate = any(node.aggregates for node in graph) or any(
            record_slice(t) for t in fn.buffers.values()
        )
        points = boundaries(graph)
        if aggregate:
            points = sorted(
                set(points)
                | {
                    k
                    for c in fn.aggregates
                    for k in domain(fn, c.target, c.projection).lengths()
                    if 0 <= k <= MAX_SLICE
                }
            )
        rows, strategies[name] = rows_for(fn, points, collection=collection or aggregate)
        if collection:
            rows = sample_buffers(fn, rows)
            strategies[name] += "+distinct-buffers"
        if aggregate:
            rows = aggregate_cases(fn, rows, MAX_CASES, program.table)
            strategies[name] += "+aggregate"
        if len(plan) + len(rows) > MAX_CASES:
            raise Diagnostic(
                "CASE_LIMIT", "Select one smaller test entry", fn.name, limit=MAX_CASES
            )
        plan.extend((fn, values) for values in rows)
    if not plan:
        raise Diagnostic(
            "NO_RANGE_TESTS", "No concrete test entry with reachable ranges", skipped=skipped
        )
    return plan, strategies, skipped


def describe_inputs(fn, values):
    def display(v):
        if isinstance(v, RecordRow):
            return {k: str(x) for k, x in v.fields}
        if isinstance(v, tuple):
            return [display(x) for x in v]
        return v if isinstance(v, bool) else str(v)

    return {p.text: display(v) for (p, _), v in zip(fn.params, values)}


def literal(value):
    if isinstance(value, tuple):
        return "&[" + ", ".join(map(literal, value)) + "] as &[i64]"
    if isinstance(value, bool):
        return str(value).lower()
    return f"{value}i64"


def struct_literal(ty, row):
    fields = ", ".join(f"f_{k}: {literal(x)}" for k, x in row.fields)
    return f"{rust_type(ty)} {{ {fields} }}"


def record_literal(ty, rows):
    record = item_type(ty)
    items = ", ".join(struct_literal(record, row) for row in rows)
    return f"&[{items}] as &[{rust_type(record)}]"


def input_field(name):
    base, key = name.split(".")
    return f"v_{base}.f_{key}"


def trace_names(c):
    return sorted(
        {v for pred in (c.guard, c.test) if pred for v in pred.leaves() if isinstance(v, str)}
    )


class Harness:
    def __init__(self, program):
        self.program = program
        self.clauses = [(fn, c) for fn in program.functions.values() for c in fn.contracts]
        self.counters = {}
        self.filter_coverage = {
            c: {
                "function": fn.name.text,
                "clause": str(c),
                "empty": False,
                "included": False,
                "excluded": False,
                "equal_nonzero": False,
            }
            for fn, c in self.clauses
            if isinstance(c, Aggregate) and c.where
        }
        for name, loops in program.loops.items():
            for loop in loops:
                for c in loop.invariants:
                    self.clauses.append((program.functions[name], c))
                    self.counters[c] = loop.names[0].text
        self.ids = {c: i for i, (_, c) in enumerate(self.clauses)}

    def assertion(self, clause, value):
        low, high = literal(clause.low), literal(clause.high)
        return f"ak_check({self.ids[clause]}, {value}, {low}, {high});"

    def relation(self, c, update=False):
        def atom(term):
            if isinstance(term, int):
                return literal(term)
            if update:
                return input_field(term)
            if term.endswith(".length"):
                return f"(v_{term.split('.')[0]}.len() as i64)"
            return "ak_result" if term == "result" else "v_" + term

        if c.arithmetic:
            # Record actual machine values, not the value of a possibly
            # overflowing native copy of the mathematical contract.
            args = ", ".join(atom(name) for name in trace_names(c))
            return f"ak_observe({self.ids[c]}, &[{args}]);"
        left = atom(c.test.left)
        right = atom(c.test.right)
        index = self.ids[c]
        code = (
            f'if !({left} {c.test.op} {right}) {{ println!("RELFAIL {index} {{}} {{}}", {left}, {right}); '
            f"std::process::exit(42); }} ak_hit({index});"
        )
        if c.guard:
            check = f"{atom(c.guard.left)} {c.guard.op} {atom(c.guard.right)}"
            return f"if {check} {{ {code} }}"
        return code

    def loop_probe(self, fn):
        def observe_loop(expr, start, stop, step, tail):
            index = expr.names[0].text
            before = " ".join(
                capture(fn, self.ids[c], 1, "ak_lo", table=self.program.table)
                for c in expr.invariants
            )
            after = " ".join(
                capture(fn, self.ids[c], 2, f"v_{index} + 1", table=self.program.table)
                for c in expr.invariants
            )
            # Both endpoints are evaluated once, before the entry check, even for an empty range.
            return (
                f"({{ let ak_lo={start}; let ak_hi={stop}; {before} "
                f"for v_{index} in ak_lo..ak_hi {{ {step}; {after} }} {tail} }})"
            )

        return observe_loop

    def instrument(self, fn, body):
        probes = bool(fn.aggregates or fn.collections or loop_claims(self.program, fn))
        if not fn.contracts and not probes:
            return body
        before, after = snapshots(fn) if probes else [], []
        for c in fn.contracts:
            if isinstance(c, Aggregate):
                pre = c.keyword.text == "requires"
                (before if pre else after).append(
                    capture(
                        fn, self.ids[c], 3 if pre else 0, field=c.field, table=self.program.table
                    )
                )
            elif isinstance(c, Collection):
                after.append(capture(fn, self.ids[c], 0, table=self.program.table))
            elif isinstance(c, Update):
                args = ", ".join(map(input_field, c.operands))
                after.append(f"ak_observe({self.ids[c]}, &[ak_result.f_{c.field}, {args}]);")
            elif isinstance(c, Relation):
                (before if c.keyword.text == "requires" else after).append(
                    self.relation(c, bool(fn.updates))
                )
            elif c.keyword.text == "requires":
                value = "v_" + c.target.text
                before.append(self.assertion(c, f"({value}.len() as i64)" if c.member else value))
            elif c.member is None:
                after.append(self.assertion(c, "ak_result"))
            elif self.program.types[fn.result.name].kind == "struct":
                after.append(self.assertion(c, "ak_result.f_" + c.member.text))
            else:
                pattern = f"t_{fn.result.name}::e_{c.member.text}(ak_q)"
                after.append(f"if let {pattern} = ak_result {{ {self.assertion(c, 'ak_q')} }}")
        return " ".join([*before, f"let ak_result = {body};", *after, "ak_result"])

    def guard(self, fn, token, left, right):
        index = len(self.clauses)
        self.clauses.append((fn, token))
        action = {"+": "add", "-": "sub", "*": "mul"}[token.text]
        # Function arguments are evaluated once, in normal left-to-right order.
        return f"ak_operation({index}, {left}, {right}, i64::checked_{action})"

    def access(self, fn):
        def observe(expr, index):
            site = len(self.clauses)
            self.clauses.append((fn, expr))
            return f"ak_position({site}, {index}, v_{expr.token.text}.len())"

        return observe

    def case(self, fn, args, case_id):
        declarations = []
        inputs = []
        for i, ((_, ty), arg) in enumerate(zip(fn.params, args)):
            if ty == WRITE:
                # Separate, already initialized storage for every output.
                buf = f"ak_buf_{i}"
                declarations.append(f"let mut {buf}=[{', '.join(map(literal, arg))}];")
                inputs.append(f"&mut {buf}")
            elif isinstance(arg, RecordRow):
                inputs.append(struct_literal(ty, arg))
            elif record_slice(ty):
                inputs.append(record_literal(ty, arg))
            else:
                inputs.append(literal(arg))
        return f'{{ println!("CASE {case_id}"); {" ".join(declarations)} let _ = k_{fn.name.text}({", ".join(inputs)}); }}'

    def source(self, plan):
        lines = [
            kernels(
                self.program,
                self.instrument,
                self.guard,
                self.access,
                self.loop_probe,
                probe_workers=PROBE_WORKERS if self.program.parallel_sites else 0,
            ),
            RUST_CAPTURE,
            "use std::sync::atomic::{AtomicBool, Ordering};",
            f"static SEEN: [AtomicBool; {len(self.clauses)}] = [const {{ AtomicBool::new(false) }}; {len(self.clauses)}];",
            r"""
fn ak_position(id:usize, index:i64, length:usize) -> i64 {
    if index<0 || index as u64 >= length as u64 {
        println!("BOUNDS {id} {index} {length}"); std::process::exit(42);
    }
    ak_hit(id);
    index
}
fn ak_operation(id: usize, a:i64, b:i64, op:fn(i64,i64)->Option<i64>) -> i64 {
    match op(a,b) {
        Some(value) => { ak_hit(id); value },
        None => { println!("OVERFLOW {id} {a} {b}"); std::process::exit(42); }
    }
}
fn ak_observe(id: usize, args: &[i64]) {
    static WORDS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    if WORDS.fetch_add(args.len()+1, Ordering::Relaxed) > 500000 {
        std::process::exit(43);
    }
    // A worker must publish one intact observation, never interleaved fragments.
    use std::fmt::Write as _;
    let mut line = format!("MATH {id}");
    for value in args { write!(&mut line, " {value}").unwrap(); }
    println!("{line}");
}
fn ak_check(id: usize, value: i64, lo: i64, hi: i64) {
    if value < lo || value > hi {
        println!("FAIL {id} {value}");
        std::process::exit(42);
    }
    ak_hit(id);
}
fn ak_hit(id: usize) {
    if !SEEN[id].swap(true, Ordering::Relaxed) { println!("HIT {id}"); }
}
fn main() {
""",
        ]
        for index, (fn, args) in enumerate(plan):
            lines.append(self.case(fn, args, index))
        lines.append('println!("END"); }')
        return "\n".join(lines)

    def execute(self, plan):
        with tempfile.TemporaryDirectory() as work:
            binary = Path(work) / ("probe.exe" if os.name == "nt" else "probe")
            build(self.source(plan), binary)
            result = subprocess.run(
                [binary], cwd=work, timeout=15, check=False, text=True, capture_output=True
            )
        seen = set()
        executed = 0
        for line in result.stdout.splitlines():
            parts = line.split()
            if parts == ["CASE", str(executed)] and executed < len(plan):
                executed += 1
            elif parts[0] == "BOUNDS" and executed and result.returncode == 42:
                index = int(parts[1])
                seen.add(index)
                fn, expr = self.clauses[index]
                entry, inputs = plan[executed - 1]
                failure = Diagnostic(
                    "BOUNDS_COUNTEREXAMPLE",
                    "Native index outside slice",
                    expr.token,
                    function=fn.name.text,
                    entry=entry.name.text,
                    inputs=describe_inputs(entry, inputs),
                    buffer=expr.token.text,
                    access=expr.kind,
                    index=parts[2],
                    length=parts[3],
                )
                return executed, seen, failure.data
            elif parts[0] == "OVERFLOW" and executed and result.returncode == 42:
                index = int(parts[1])
                seen.add(index)
                fn, token = self.clauses[index]
                entry, inputs = plan[executed - 1]
                a, b = map(int, parts[2:4])
                exact = {"+": operator.add, "-": operator.sub, "*": operator.mul}[token.text](a, b)
                wrapped = (exact - MIN_I64) % (1 << 64) + MIN_I64
                failure = Diagnostic(
                    "OVERFLOW_COUNTEREXAMPLE",
                    "Native checked operation overflowed",
                    token,
                    function=fn.name.text,
                    entry=entry.name.text,
                    inputs=describe_inputs(entry, inputs),
                    operator=token.text,
                    operands=parts[2:4],
                    mathematical=str(exact),
                    wrapped=str(wrapped),
                    required_by=sorted(self.program.overflow_roots[fn.name.text]),
                )
                return executed, seen, failure.data
            elif parts[0] == "HIT":
                seen.add(int(parts[1]))
            elif executed and (
                parts[0] == "MATH" or (parts[0] in ("FAIL", "RELFAIL") and result.returncode == 42)
            ):
                index = int(parts[1])
                fn, c = self.clauses[index]
                if parts[0] == "MATH" and isinstance(c, Update):
                    if len(parts) != 3 + len(c.operands):
                        break
                    seen.add(index)
                    actual, *operands = map(int, parts[2:])
                    # Observe the native input fields and result, then evaluate
                    # the claim independently, with unbounded Python integers.
                    expected = {"copy": lambda x: x, "add": operator.add, "min": min, "max": max}[
                        c.predicate
                    ](*operands)
                    if actual != expected:
                        entry, inputs = plan[executed - 1]
                        failure = Diagnostic(
                            "UPDATE_COUNTEREXAMPLE",
                            "Native result violates an update equality",
                            c.keyword,
                            function=fn.name.text,
                            entry=entry.name.text,
                            inputs=describe_inputs(entry, inputs),
                            **c.describe(),
                            actual=str(actual),
                            expected=str(expected),
                            values=list(map(str, operands)),
                        )
                        return executed, seen, failure.data
                    continue
                if parts[0] == "MATH" and (
                    isinstance(c, (Collection, Aggregate)) or c in self.counters
                ):
                    entry, inputs = plan[executed - 1]
                    try:
                        if observe(
                            fn,
                            c,
                            parts[2:],
                            self.counters.get(c),
                            entry.name.text,
                            describe_inputs(entry, inputs),
                            self.filter_coverage.get(c),
                            self.program.table,
                        ):
                            seen.add(index)
                    except Diagnostic as exc:
                        if not exc.data["code"].endswith("_COUNTEREXAMPLE"):
                            raise
                        seen.add(index)
                        return executed, seen, exc.data
                    continue
                if parts[0] == "MATH":
                    names = trace_names(c)
                    if len(names) != len(parts) - 2:
                        break
                    env = dict(zip(names, map(int, parts[2:])))
                    if c.guard:
                        guard = c.guard.bind(env)
                        if not COMPARE[guard.op](guard.left, guard.right):
                            continue
                    seen.add(index)
                    check = c.test.bind(env)
                    if COMPARE[check.op](check.left, check.right):
                        continue
                    observed = [str(check.left), str(check.right)]
                else:
                    seen.add(index)
                    observed = parts[2:4]
                entry, inputs = plan[executed - 1]
                common = {
                    "function": fn.name.text,
                    "entry": entry.name.text,
                    "inputs": describe_inputs(entry, inputs),
                }
                if isinstance(c, Relation):
                    failure = Diagnostic(
                        "RELATION_COUNTEREXAMPLE",
                        "Native execution violated a comparison",
                        c.keyword,
                        **common,
                        **c.describe(),
                        observed=observed,
                    )
                else:
                    failure = Diagnostic(
                        "RANGE_COUNTEREXAMPLE",
                        "Native execution violated a range",
                        c.keyword,
                        **common,
                        kind=c.keyword.text,
                        target=c.label,
                        expected=[str(c.low), str(c.high)],
                        actual=parts[2],
                    )
                return executed, seen, failure.data
            elif parts == ["END"] and executed == len(plan) and result.returncode == 0:
                return executed, seen, None
            else:
                break
        if result.returncode == 43:
            raise Diagnostic("CASE_LIMIT", "Native observation limit exceeded; select one entry")
        raise Diagnostic(
            "TEST_HARNESS",
            "Native test did not complete",
            exit_code=result.returncode,
            stderr=result.stderr[:600],
        )


def test_ranges(program, symbol, show_cases):
    if program.parallel_sites and program.contract_problem:
        # Do not execute a scheduler on an unproved composition. There is no
        # runtime witness for this failure, even in an instrumented build.
        return {
            **program.contract_problem,
            "revision": program.revision,
            "static": "unproven",
            "planned": 0,
            "executed": 0,
            "counterexamples": 0,
            "skipped_entries": list(program.parallel_sites),
        }
    plan, strategies, skipped = test_plan(program, symbol)
    harness = Harness(program)
    executed, seen, failure = harness.execute(plan)
    names = [
        fn.name.text
        + ":"
        + (
            f"{c.kind}@{c.token.line}:{c.token.column}"
            if isinstance(c, Expr)
            else f"{c.label}@{c.keyword.line}:{c.keyword.column}"
            if c in harness.counters
            else c.label
            if hasattr(c, "label")
            else f"no_overflow@{c.line}:{c.column}"
        )
        for fn, c in harness.clauses
    ]
    report = {
        "revision": program.revision,
        "static": "unproven" if program.contract_problem else "proved",
        "planned": len(plan),
        "executed": executed,
        "strategies": strategies,
        "skipped_entries": skipped,
        "counterexamples": int(failure is not None),
        "covered": [name for i, name in enumerate(names) if i in seen],
        "not_covered": [name for i, name in enumerate(names) if i not in seen],
    }
    if any(fn.name.text in program.parallel_reachable for fn, _ in plan):
        report["parallel_test_workers"] = PROBE_WORKERS
    if harness.filter_coverage:
        report["filter_coverage"] = list(harness.filter_coverage.values())
    if show_cases:
        report["cases"] = {}
        for fn, inputs in plan:
            report["cases"].setdefault(fn.name.text, []).append(describe_inputs(fn, inputs))
    if failure:
        return {**report, **failure}
    if program.contract_problem:
        return {**report, **program.contract_problem}
    if not seen:
        return {
            **report,
            "ok": False,
            "code": "NO_RANGE_COVERAGE",
            "message": "No range assertion executed",
        }
    return {**report, "ok": True}
