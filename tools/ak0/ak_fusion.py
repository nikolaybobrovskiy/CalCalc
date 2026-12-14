"""Prove and build a product fold from independent scalar reductions.

The optimizer works on checked expressions, not text or function names. Only
source trees are inspected by the editor and instrumented by the test harness.
"""

import json
from dataclasses import replace

from ak_layout import choose_layout
from ak_simd import selection
from ak_syntax import I64, Diagnostic, Expr, readable


class Unsupported(Exception):
    """The source stays valid, but this optimization must not be used."""


def require(condition, reason):
    if not condition:
        raise Unsupported(reason)


def producers(body):
    # Each let must reach exactly one output. Do not elide unused calls, clone
    # shared results or hoist conditional work. Direct field calls also qualify.
    bindings = {}
    while body.kind == "let":
        value, rest = body.args
        bindings[body.names[0].text] = value
        body = rest
    require(body.kind == "record" and len(body.args) >= 2, "no_independent_outputs")
    values = []
    for value in body.args:
        if value.kind == "variable":
            value = bindings.pop(value.token.text, None)
        require(value is not None and value.kind in ("call", "fold"), "not_independent_reductions")
        values.append(value)
    require(not bindings, "unused_or_dependent_binding")
    return body, values


def substitute(expr, bindings, *, seed):
    # A closed expression language: no binding sites, nested calls, secondary
    # traversals or writes. Substitution is simultaneous (actuals are never
    # substituted a second time). Field tokens are NOT variable references.
    if expr.kind == "variable":
        require(expr.token.text in bindings, "dependent_expression")
        return bindings[expr.token.text]
    if expr.kind in ("integer", "boolean"):
        return expr
    if expr.kind in ("load", "length"):
        actual = bindings.get(expr.token.text)
        require(actual is not None and actual.kind == "variable", "indirect_slice")
        require(expr.kind == "length" or (seed and expr.args[0].kind == "integer"), "indexed_step")
        expr = replace(expr, token=actual.token)
    else:
        require(expr.kind in ("if", "field", "binary"), "nonlocal_expression")
    return replace(expr, args=tuple(substitute(a, bindings, seed=seed) for a in expr.args))


def component(program, fn, source, value, field, state, item):
    inputs = {t.text: Expr("variable", t) for t, _ in fn.params}
    if value.kind == "call":
        callee = program.functions.get(value.token.text)
        require(
            callee
            and not callee.generics
            and callee.result == I64
            and callee.no_heap
            and callee.no_overflow
            and not program.effects(callee.name.text),
            "not_a_pure_scalar_helper",
        )
        bindings = {}
        for (formal, ty), actual in zip(callee.params, value.args):
            if readable(ty):
                require(
                    actual.kind == "variable" and actual.token.text == source.text,
                    "different_slice",
                )
            else:
                require(
                    ty == I64
                    and (
                        actual.kind == "integer"
                        or (actual.kind == "variable" and actual.token.text in inputs)
                    ),
                    "dependent_argument",
                )
            bindings[formal.text] = actual
        require(len(callee.buffers) == 1, "different_slice")
        fold = callee.body
        helper = callee.name.text
    else:
        bindings = inputs
        fold = value
        helper = None
    require(fold.kind == "fold" and id(fold) in program.integer_folds, "not_a_direct_scalar_fold")
    seq, initial, step = fold.args
    require(
        seq.kind == "variable"
        and bindings.get(seq.token.text) is not None
        and bindings[seq.token.text].token.text == source.text,
        "different_slice",
    )
    initial = substitute(initial, bindings, seed=True)
    acc, row = fold.names
    bindings[acc.text] = Expr("field", field, (Expr("variable", state),))
    bindings[row.text] = Expr("variable", item)
    update = substitute(step, bindings, seed=False)
    record = {
        "field": field.text,
        "callee": helper,
        "line": value.token.line,
        "column": value.token.column,
        "arguments": [arg.token.text for arg in value.args] if helper else [source.text],
    }
    return initial, update, record


def product(program, fn):
    result, values = producers(fn.body)
    require(
        not fn.generics
        and not fn.result.args
        and fn.no_heap
        and fn.no_overflow
        and not program.effects(fn.name.text),
        "unproved_effects",
    )
    require(
        len(fn.buffers) == 1
        and readable(fn.params[0][1])
        and all(ty == I64 for _, ty in fn.params[1:]),
        "different_slice",
    )
    require(all(t == I64 for t in program.table.members[fn.result.name].values()), "not_flat_i64")
    source = fn.params[0][0]
    used = {p.text for p, _ in fn.params}

    def fresh(name):
        while name in used:
            name += "_"
        return replace(fn.name, text=name)

    state, item = fresh("fusion_state"), fresh("fusion_item")
    parts = [
        component(program, fn, source, value, field, state, item)
        for field, value in zip(result.names, values)
    ]
    initial, updates, components = zip(*parts)
    body = Expr(
        "fold",
        replace(fn.name, text="fold"),
        (Expr("variable", source), replace(result, args=initial), replace(result, args=updates)),
        (state, item),
    )
    return body, list(components)


def same_expression(original, actual, parameters, state=None):
    """Check a single projected transition without calling the rewriter."""
    word = original.token.text
    if original.kind == "variable":
        if state:
            acc, row, field, previous, item = state
            if word == acc:
                return actual == Expr("field", field, (Expr("variable", previous),))
            if word == row:
                return actual == Expr("variable", item)
        return actual == parameters.get(word)
    if original.kind in ("load", "length"):
        if word not in parameters:
            return False
        word = parameters[word].token.text
    return (
        original.kind == actual.kind
        and word == actual.token.text
        and len(original.args) == len(actual.args)
        and all(
            same_expression(a, b, parameters, state) for a, b in zip(original.args, actual.args)
        )
    )


def validate_product(program, fn, body):
    # A safety proof alone cannot distinguish swapped components when an
    # output has no public aggregate. Check the seed and step projections
    # directly, from the original call sites, before proving the new body.
    result, values = producers(fn.body)
    reason = "product_mismatch"
    require(body.kind == "fold" and len(body.args) == 3 and len(body.names) == 2, reason)
    seq, seed, step = body.args
    require(seq == Expr("variable", fn.params[0][0]), reason)
    for node in (seed, step):
        require(
            node.kind == "record"
            and node.token == result.token
            and node.names == result.names
            and len(node.args) == len(values),
            reason,
        )
    for field, value, start, update in zip(result.names, values, seed.args, step.args):
        if value.kind == "call":
            helper = program.functions[value.token.text]
            params = {t.text: a for (t, _), a in zip(helper.params, value.args)}
            fold = helper.body
        else:
            params = {t.text: Expr("variable", t) for t, _ in fn.params}
            fold = value
        prior, row = fold.names
        state = (prior.text, row.text, field, *body.names)
        require(params[fold.args[0].token.text].token.text == seq.token.text, reason)
        require(same_expression(fold.args[1], start, params), reason)
        require(same_expression(fold.args[2], update, params, state), reason)


def analyze(program):
    # Never use the replacement to prove the source. The program and all
    # helper call preconditions have already been checked on the original DAG.
    if program.contract_problem:
        return None, None
    name = program.entry.name.text
    entry = program.entry.body
    target = entry.token.text if entry.kind == "parallel" else name
    fn = program.functions[target]
    info = {"entry": name, "target": target}
    try:
        body, parts = product(program, fn)
        validate_product(program, fn, body)
    except Unsupported as exc:
        return {**info, "status": "fallback", "reason": str(exc)}, None
    try:
        candidate = program.checked_replacement(replace(fn, body=body))
    except Diagnostic as exc:
        return {
            **info,
            "status": "fallback",
            "reason": "product_unproved",
            "diagnostic": exc.data["code"],
        }, None
    return {
        **info,
        "status": "eligible",
        "input": fn.params[0][0].text,
        "components": parts,
        "passes_before": len(parts),
        "passes_after": 1,
        "revision": program.revision,
        "layout": candidate.layout_plan,
        "simd": candidate.simd_plans.get(target),
    }, candidate


def choose_fusion(program, mode):
    if mode not in ("auto", "off", "require"):
        raise Diagnostic("FUSION_MODE", "Expected auto, off or require")
    if program.contract_problem:
        raise Diagnostic(program.contract_problem["code"], "Cannot fuse an unproved module")
    plan, candidate = analyze(program)
    # Compare typed JSON as well: bool and float are not integer path lengths.
    if json.dumps(plan, sort_keys=True) != json.dumps(program.fusion_plan, sort_keys=True):
        raise Diagnostic("FUSION_STALE_PLAN", "Recheck the original module before code generation")
    if candidate is None and mode == "require":
        raise Diagnostic(
            "FUSION_UNAVAILABLE", "No verified fusion at the executable entry", fusion=plan
        )
    active = candidate is not None and mode != "off"
    if active:
        # Replanning must not mask stale proofs on the original call graph.
        choose_layout(program, "aos")
        selection(program, "off", "portable")
        if candidate.parallel_plans != program.parallel_plans:
            raise Diagnostic("FUSION_STALE_PLAN", "Recheck the parallel reduction before fusion")
    report = {
        "mode": mode,
        "selected": "fused" if active else "unfused",
        "target": plan["target"],
        "reason": "disabled" if mode == "off" else "checked_product" if active else plan["reason"],
    }
    if candidate is not None:
        report.update(
            passes_before=plan["passes_before"],
            passes=1 if active else plan["passes_before"],
            components=plan["components"],
        )
    return (candidate if active else program), report
