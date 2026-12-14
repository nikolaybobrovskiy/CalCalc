"""Local capability checks. Only whole parameter slices have storage identity."""

from itertools import combinations

from ak_syntax import I64, WRITE, Diagnostic, is_slice, readable, record_slice


def pair(a, b):
    return tuple(sorted((a, b)))


def validate_interface(fn):
    buffers = fn.buffers
    declared = set()
    for tok in fn.writes:
        if buffers.get(tok.text) != WRITE:
            raise Diagnostic(
                "INVALID_EFFECT", "Write effects need a write slice parameter", tok, buffer=tok.text
            )
        if tok.text in declared:
            raise Diagnostic("DUPLICATE_EFFECT", "Repeated write effect", tok, buffer=tok.text)
        declared.add(tok.text)
    separate = set()
    for a, b in fn.disjoint:
        names = pair(a.text, b.text)
        if (
            a.text == b.text
            or not all(n in buffers for n in names)
            or all(buffers[n] != WRITE for n in names)
        ):
            raise Diagnostic(
                "INVALID_DISJOINT",
                "Use two different slice parameters including a writer",
                a,
                buffers=names,
            )
        if names in separate:
            raise Diagnostic("DUPLICATE_DISJOINT", "Repeated disjoint pair", a, buffers=names)
        separate.add(names)
    for a, b in combinations(buffers, 2):
        if WRITE in (buffers[a], buffers[b]) and pair(a, b) not in separate:
            raise Diagnostic(
                "DISJOINT_REQUIRED",
                f"Declare requires disjoint({a}, {b})",
                fn.name,
                function=fn.name.text,
                buffers=[a, b],
            )


def require_write(fn, tok):
    if fn.buffers.get(tok.text) != WRITE:
        raise Diagnostic(
            "READ_ONLY",
            "Cannot write through a read slice",
            tok,
            function=fn.name.text,
            buffer=tok.text,
        )
    if not any(w.text == tok.text for w in fn.writes):
        raise Diagnostic(
            "UNDECLARED_WRITE",
            f"Declare effects write({tok.text})",
            tok,
            function=fn.name.text,
            buffer=tok.text,
        )


def validate_call(caller, callee, expr):
    # No derived views in 0.6. Disjoint capabilities are established at the
    # outer entry and can only be forwarded under their original identities.
    args = {p.text: a for (p, ty), a in zip(callee.params, expr.args) if is_slice(ty)}
    for formal, arg in args.items():
        if (
            callee.buffers[formal] == WRITE
            or any(c.target == formal for c in callee.aggregates)
            or callee.disjoint
            or any(
                leaf == formal + ".length"
                for c in callee.relations
                for pred in (c.test, c.guard)
                if pred
                for leaf in pred.leaves()
            )
        ) and (arg.kind != "variable" or arg.token.text not in caller.buffers):
            raise Diagnostic(
                "SLICE_IDENTITY",
                "Pass a named slice parameter directly",
                arg.token,
                function=caller.name.text,
                parameter=formal,
            )
    for a, b in callee.disjoint:
        actual = pair(args[a.text].token.text, args[b.text].token.text)
        if actual[0] == actual[1]:
            raise Diagnostic(
                "SLICE_ALIAS",
                "Disjoint arguments refer to the same buffer",
                expr.token,
                function=caller.name.text,
                callee=callee.name.text,
                buffers=actual,
            )
        if not any(pair(x.text, y.text) == actual for x, y in caller.disjoint):
            raise Diagnostic(
                "DISJOINT_UNPROVEN",
                "The caller does not establish separation",
                expr.token,
                function=caller.name.text,
                callee=callee.name.text,
                buffers=actual,
            )
    for written in callee.writes:
        require_write(caller, args[written.text].token)


def entry_point(functions, table):
    fn = functions.get("main") or functions.get("transform")
    steps = (
        [f for f in functions.values() if f.body.kind == "parallel"]
        or [f for f in functions.values() if f.composes]
        or [f for f in functions.values() if f.incremental]
        or [f for f in functions.values() if f.updates]
    )
    if fn is None and len(steps) == 1:
        fn = steps[0]
    if fn is None and len(functions) == 1:
        only = next(iter(functions.values()))
        if any(c.keyword.text == "ensures" for c in only.aggregates):
            fn = only
    if fn and not fn.generics:
        if fn.updates or fn.batch_target or fn.body.kind == "parallel":
            return fn  # The transition validator checks both flat record types.
        params = [ty for _, ty in fn.params]
        if params and readable(params[0]):
            if (
                not record_slice(params[0])
                and params[1:] == [WRITE]
                and fn.result == I64
                and fn.name.text in ("main", "transform")
            ):
                return fn
            if params[1:] in ([], [I64]) and (
                fn.name.text == "main" or any(c.keyword.text == "ensures" for c in fn.aggregates)
            ):
                decl = table.types.get(fn.result.name)
                if fn.result == I64 or (
                    decl
                    and decl.kind == "struct"
                    and all(table.resolve(fn.result, ty) == I64 for _, ty in decl.members)
                ):
                    return fn
    raise Diagnostic(
        "ENTRY",
        "Expected a read-slice entry, a two-buffer main/transform, or an unambiguous record update or composition",
        fn.name if fn else None,
    )
