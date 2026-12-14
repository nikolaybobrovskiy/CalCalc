"""Test-only snapshots of actual native buffers. Evaluate claims with Python integers."""

import operator

from ak_logic import COMPARE
from ak_syntax import (
    I64,
    WRITE,
    Aggregate,
    Arithmetic,
    Diagnostic,
    Element,
    Relation,
    bind_term,
    item_type,
    record_slice,
)


def loop_claims(program, fn):
    return [c for loop in program.loops[fn.name.text] for c in loop.invariants]


def snapshots(fn):
    return [f"let ak_old_{b}=v_{b}.to_vec();" for b, t in fn.buffers.items() if t == WRITE]


def capture(fn, site, phase, position="0", *, field=None, table=None):
    # Output snapshots are local to this invocation, including nested calls.
    values = [f"v_{t.text}" for t, ty in fn.params if ty == I64]
    result = "ak_result" if phase == 0 and fn.result == I64 else "0"
    if phase == 0 and field:
        result = f"ak_result.f_{field}"
    arrays = []
    for n, ty in fn.buffers.items():
        if record_slice(ty):
            # Test code only. Capture real columns in declaration order,
            # not the inputs or result that the proof claims to be true.
            for key in table.members[item_type(ty).name]:
                arrays.append(f"&v_{n}.iter().map(|row|row.f_{key}).collect::<Vec<i64>>()[..]")
        else:
            arrays.append(f"&v_{n}[..]")
    arrays.extend(f"&ak_old_{n}[..]" for n, t in fn.buffers.items() if t == WRITE)
    return (
        f"ak_capture({site}, &[{phase}, {position}, {result}, {', '.join(values)}], "
        f"&[{', '.join(arrays)}]);"
    )


RUST_CAPTURE = r"""
fn ak_capture(id: usize, scalars: &[i64], slices: &[&[i64]]) {
    let mut trace = scalars.to_vec();
    for slice in slices {
        trace.push(slice.len() as i64);
        trace.extend_from_slice(slice);
    }
    ak_observe(id, &trace);
}
"""


def decode(fn, words, table=None):
    data = iter(map(int, words))
    stage = ("postcondition", "initialization", "preservation", "precondition")[next(data)]
    pos, result = next(data), next(data)
    env = {p.text: next(data) for p, t in fn.params if t == I64}
    env["result"] = result

    def read():
        n = next(data)
        if n < 0 or n > len(words):
            raise ValueError("bad length")
        return [next(data) for _ in range(n)]

    buffers = {}
    for name, ty in fn.buffers.items():
        if record_slice(ty):
            columns = {key: read() for key in table.members[item_type(ty).name]}
            if len({len(v) for v in columns.values()}) != 1:
                raise ValueError("inconsistent record lengths")
            buffers[name] = columns
            env[name + ".length"] = len(next(iter(columns.values())))
        else:
            buffers[name] = read()
            env[name + ".length"] = len(buffers[name])
    old = {n: read() for n, t in fn.buffers.items() if t == WRITE}
    if next(data, None) is not None:
        raise ValueError("trailing trace")
    return stage, pos, env, buffers, old


def observe(fn, claim, words, counter, entry, inputs, coverage=None, table=None):
    """Return true only for non-vacuous coverage; raise for a real mismatch."""
    try:
        stage, pos, env, buffers, old = decode(fn, words, table)
    except (IndexError, ValueError, StopIteration) as exc:
        raise Diagnostic("TEST_HARNESS", "Malformed observation") from exc
    invariant = counter is not None
    details = {
        **claim.describe(),
        "function": fn.name.text,
        "entry": entry,
        "inputs": inputs,
        "stage": stage,
    }
    if isinstance(claim, Aggregate):
        seq = buffers[claim.target]
        if claim.projection:
            seq = seq[claim.projection]
        if (
            claim.predicate in ("result_first", "result_last", "result_min", "result_max")
            and claim.default is None
            and not seq
        ):
            raise Diagnostic(
                "EMPTY_REDUCTION_COUNTEREXAMPLE",
                "A required nonempty input was empty",
                claim.keyword,
                **details,
            )
        if claim.binder:
            for i, value in enumerate(seq):
                if not COMPARE[claim.op](value, claim.limit):
                    raise Diagnostic(
                        "AGGREGATE_COUNTEREXAMPLE",
                        "A required element bound failed",
                        claim.keyword,
                        **details,
                        index=str(i),
                        actual=str(value),
                        expected=str(claim.limit),
                    )
            return bool(seq)
        # Compute each reference separately from the captured input, not a
        # second copy of the proposed accumulator or any sibling field.
        if claim.predicate == "result_length":
            expected = env[claim.target + ".length"]
        elif claim.predicate == "result_first":
            expected = seq[0]
        elif claim.predicate == "result_last":
            expected = seq[-1]
        elif claim.predicate == "result_min":
            expected = min(seq, default=claim.default)
        elif claim.predicate == "result_max":
            expected = max(seq, default=claim.default)
        elif claim.where:
            cutoff = bind_term(claim.where.right, env)
            keep = COMPARE[claim.where.op]
            expected = 0
            selected = 0
            for value in seq:
                if keep(value, cutoff):
                    expected += value
                    selected += 1
            details.update(cutoff=str(cutoff), selected=selected, excluded=len(seq) - selected)
            if coverage is not None:
                coverage["empty"] |= not seq
                coverage["included"] |= selected > 0
                coverage["excluded"] |= selected < len(seq)
                coverage["equal_nonzero"] |= cutoff != 0 and cutoff in seq
        else:
            expected = sum(seq)
        if claim.predicate == "sum":
            if not COMPARE[claim.op](expected, claim.limit):
                raise Diagnostic(
                    "AGGREGATE_COUNTEREXAMPLE",
                    "A required total bound failed",
                    claim.keyword,
                    **details,
                    actual=str(expected),
                    expected=str(claim.limit),
                )
        elif env["result"] != expected:
            raise Diagnostic(
                "AGGREGATE_COUNTEREXAMPLE",
                "Native field differs from its declared aggregate"
                if claim.field
                else "Native result differs from the declared extremum"
                if claim.predicate in ("result_min", "result_max")
                else "Native result differs from the exact sum",
                claim.keyword,
                **details,
                actual=str(env["result"]),
                expected=str(expected),
            )
        return True
    if invariant:
        env[counter] = pos
        details.update(iteration=str(pos), counter=counter)

    def fail(reason, *, bounds=False, **observed):
        if invariant:
            code = "INVARIANT_COUNTEREXAMPLE"
        elif bounds:
            code = "COLLECTION_BOUNDS_COUNTEREXAMPLE"
        else:
            code = claim.predicate.upper() + "_COUNTEREXAMPLE"
        raise Diagnostic(code, reason, claim.keyword, **{**details, **observed})

    if isinstance(claim, Relation):
        check = claim.test.bind(env)
        if not COMPARE[check.op](check.left, check.right):
            fail(
                "The native loop violated its invariant",
                observed=[str(check.left), str(check.right)],
            )
        return True
    lo, hi = bind_term(claim.low, env), bind_term(claim.high, env)
    name = claim.target
    target = buffers[name]
    if not 0 <= lo <= hi <= len(target):
        fail(
            "Invalid contract region",
            bounds=True,
            buffer=name,
            low=str(lo),
            high=str(hi),
            length=str(len(target)),
        )

    def exact(term):
        if isinstance(term, Element):
            index = bind_term(term.index, env)
            seq = buffers[term.buffer]
            if not 0 <= index < len(seq):
                fail(
                    "Invalid index in contract expression",
                    bounds=True,
                    buffer=term.buffer,
                    index=str(index),
                    length=str(len(seq)),
                )
            return seq[index]
        if isinstance(term, Arithmetic):
            op = {"+": operator.add, "-": operator.sub, "*": operator.mul}[term.op]
            return op(exact(term.left), exact(term.right))
        return bind_term(term, env)

    for k in range(lo, hi):
        if claim.binder:
            env[claim.binder] = k
            expected = exact(claim.value)
        else:
            expected = old[name][k]
        if target[k] != expected:
            fail(
                "Native element differs from its required value",
                buffer=name,
                index=str(k),
                expected=str(expected),
                actual=str(target[k]),
            )
    return lo < hi
