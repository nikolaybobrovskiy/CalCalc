"""Static semantics for AK0, kept independent of native code generation."""

from copy import copy, deepcopy
from hashlib import sha256

from ak_abi import describe as export_abi
from ak_batch import batch_plan
from ak_collections import describe_loop, nodes, prepare, verify_points
from ak_composition import prove_compositions
from ak_fusion import analyze
from ak_layout import layout_plan
from ak_memory import entry_point, require_write, validate_call, validate_interface
from ak_parallel import HEAP_SITE, certified_plans, register
from ak_ranges import verify
from ak_simd import simd_plans
from ak_stream import stream_plan
from ak_syntax import (
    BOOL,
    DECIMAL96,
    I64,
    MAX_DECIMAL_SCALE,
    READABLE,
    ROUNDING_MODES,
    SLICE,
    UNIT,
    V2_BUILTINS,
    WRITE,
    Diagnostic,
    Parser,
    Type,
    decimal_parts,
    format_v2,
    is_slice,
    item_type,
    readable,
    record_slice,
    tokens,
)
from ak_types import TypeTable, check_v2_types, unique
from ak_updates import prove_links, validate_link

LANGUAGE = "AK0/0.20"
LANGUAGE_V2 = "AK0/0.21"
NUMERIC_V2 = (DECIMAL96, I64)

# Builtin signatures and their effect. User declarations cannot replace them.
BUILTINS = {"median": ((SLICE,), I64, "heap")}


def bind(env, token, ty):
    if token.text in env:
        raise Diagnostic("DUPLICATE", "Binding already exists", token, symbol=token.text)
    env[token.text] = ty


class Program:
    def __init__(self, source, *, allow_unproven=False):
        self.source = source
        self.revision = sha256(source.encode("utf-8")).hexdigest()
        parser = Parser(source)
        self.functions, self.types = parser.module()
        self.is_v2 = parser.is_v2
        if self.is_v2:
            self._check_v2()
            return
        self.fused_target = None
        self._check(allow_unproven)
        self.fusion_plan, candidate = analyze(self)
        self.stream_plan = stream_plan(candidate or self)
        self.batch_plan = batch_plan(candidate or self)

    def checked_replacement(self, fn):
        if self.is_v2:
            raise Diagnostic("V2_UNSUPPORTED", "Fusion is not part of AK0/0.21", fn.name)
        # Frozen syntax is shared, but every derived fact is rebuilt. This
        # private compilation view is never returned to inspect or propose.
        candidate = copy(self)
        candidate.functions = {**self.functions, fn.name.text: fn}
        candidate.fusion_plan = None
        candidate.stream_plan = None
        candidate.batch_plan = None
        candidate.fused_target = fn.name.text
        candidate._check(False)
        return candidate

    def _check(self, allow_unproven):
        self.table = TypeTable(self.types, self.functions)
        self.entry = entry_point(self.functions, self.table)
        self.accesses = {name: [] for name in self.functions}
        self.buffer_calls = set()
        self.integer_folds = set()
        self.record_folds = {}
        for fn in self.functions.values():
            validate_interface(fn)
            validate_link(fn, self.functions)
        self.signatures = {
            name: (tuple(ty for _, ty in fn.params), fn.result)
            for name, fn in self.functions.items()
        }
        for name, (params, result, _) in BUILTINS.items():
            if name in self.functions or name in self.types:
                declaration = self.functions.get(name) or self.types[name]
                raise Diagnostic(
                    "DUPLICATE", "Cannot redefine a builtin", declaration.name, symbol=name
                )
            self.signatures[name] = (params, result)
        self.parallel_sites = {}
        self.parallel_plans = {}
        self.calls = {name: {} for name in self.functions}
        self.type_uses = {name: set() for name in self.functions}
        for name, fn in self.functions.items():
            env = {}
            for param, ty in fn.params:
                bind(env, param, ty)
            self.check(name, fn.body, env, fn.result)
        self.analyze_effects()
        self.overflow_roots = {}
        for root, fn in self.functions.items():
            if not fn.no_overflow:
                continue
            todo = [root]
            while todo:
                symbol = todo.pop()
                if symbol not in self.functions or root in self.overflow_roots.get(symbol, ()):
                    continue
                self.overflow_roots.setdefault(symbol, []).append(root)
                todo.extend(self.calls[symbol])
        self.range_count = sum(len(fn.ranges) for fn in self.functions.values())
        self.relation_count = sum(len(fn.relations) for fn in self.functions.values())
        self.loops = {name: prepare(fn) for name, fn in self.functions.items()}
        self.collection_count = sum(len(fn.collections) for fn in self.functions.values())
        self.invariant_count = sum(
            len(loop.invariants) for loops in self.loops.values() for loop in loops
        )
        self.aggregate_count = sum(len(fn.aggregates) for fn in self.functions.values())
        self.filtered_count = sum(
            c.where is not None for fn in self.functions.values() for c in fn.aggregates
        )
        self.append_laws = {}
        self.composition_laws = {}
        self.update_count = sum(len(fn.updates) for fn in self.functions.values())
        self.contract_problem = None
        if (
            self.range_count
            or self.update_count
            or self.aggregate_count
            or self.collection_count
            or self.invariant_count
            or self.relation_count
            or self.overflow_roots
            or any(self.accesses.values())
        ):
            try:
                verify(self)
                verify_points(self)
                # Publish certificates only after all the linked declarations pass.
                appends, compositions = prove_links(self), prove_compositions(self)
                self.parallel_plans = certified_plans(self, compositions)
                self.append_laws, self.composition_laws = appends, compositions
            except Diagnostic as exc:
                if (
                    exc.data["code"]
                    not in (
                        "RANGE_UNPROVEN",
                        "UPDATE_UNPROVEN",
                        "APPEND_LAW_UNPROVEN",
                        "COMPOSITION_UNPROVEN",
                        "PARALLEL_UNPROVEN",
                        "AGGREGATE_UNPROVEN",
                        "NONEMPTY_UNPROVEN",
                        "RELATION_UNPROVEN",
                        "OVERFLOW_UNPROVEN",
                        "BOUNDS_UNPROVEN",
                        "INVARIANT_UNPROVEN",
                        "FORALL_UNPROVEN",
                        "UNCHANGED_UNPROVEN",
                        "COLLECTION_BOUNDS_UNPROVEN",
                    )
                    or not allow_unproven
                ):
                    raise
                self.contract_problem = exc.data
        self.simd_plans = {} if self.contract_problem else simd_plans(self)
        self.layout_plan = layout_plan(self)

    def analyze_effects(self):
        # One witness per function is enough to explain a violation. Check all
        # edges, even conditional and unused ones. Recursive calls are not in AK0.
        paths = {
            name: [name] if effect == "heap" else [] for name, (_, _, effect) in BUILTINS.items()
        }
        active = []
        self.parallel_reachable = set(self.parallel_sites)

        def visit(name):
            if name in paths:
                return paths[name]
            active.append(name)
            path = [name, HEAP_SITE] if name in self.parallel_sites else []
            for callee, site in self.calls[name].items():
                if callee in active:
                    raise Diagnostic(
                        "RECURSION",
                        "Call cycle is not allowed",
                        site,
                        call_chain=active[active.index(callee) :] + [callee],
                    )
                tail = visit(callee)
                if callee in self.parallel_reachable:
                    self.parallel_reachable.add(name)
                if tail and not path:
                    path = [name, *tail]
            active.pop()
            paths[name] = path
            return path

        for name, fn in self.functions.items():
            path = visit(name)
            if fn.no_heap and path:
                site = (
                    self.parallel_sites[path[-2]].names[1]
                    if path[-1] == HEAP_SITE
                    else self.calls[path[-2]][path[-1]]
                )
                raise Diagnostic(
                    "HEAP_ALLOCATION_FORBIDDEN",
                    f"{name} requires no_heap; {path[-1]} may allocate",
                    site,
                    function=path[-2],
                    constraint="no_heap",
                    call_chain=path,
                )
        self.heap_paths = paths

    def lookup(self, symbol):
        if symbol not in self.functions:
            raise Diagnostic(
                "UNKNOWN_FUNCTION",
                "Unknown function",
                symbol=symbol,
                available=list(self.functions),
            )
        return self.functions[symbol]

    def propose(self, symbol, revision, body):
        if self.revision != revision:
            raise Diagnostic(
                "STALE_REVISION",
                "Inspect the current source before editing",
                revision=self.revision,
            )
        fn = self.lookup(symbol)
        depth = 0
        for token in tokens(body):
            if token.text == "{":
                depth += 1
            elif token.text == "}":
                depth -= 1
                if depth < 0:
                    break
        if depth:
            raise Diagnostic("BODY_BOUNDARY", "Submit only the contents of the function body")
        old = self.source[fn.start : fn.end]
        start = fn.start + len(old) - len(old.lstrip())
        end = fn.start + len(old.rstrip())
        newline = "\r\n" if "\r\n" in self.source else "\n"
        replacement = newline.join(body.strip().splitlines())
        candidate = Program(self.source[:start] + replacement + self.source[end:])
        if candidate.lookup(symbol).end != fn.end + len(replacement) - (end - start):
            raise Diagnostic("BODY_BOUNDARY", "Edit changed the function boundary")
        return candidate

    def interface_types(self, symbol):
        # Look through visible declarations, never through callee bodies.
        needed = set(self.type_uses[symbol])
        batch = self.functions[symbol].batch_target
        visible = [symbol, *self.calls[symbol]]
        if batch:
            visible.append(batch.text)
        for name in visible:
            inputs, result = self.signatures[name]
            for ty in (*inputs, result):
                needed.update(ty.names())
        seen = set()
        while needed:
            name = needed.pop()
            if name in seen or name not in self.types:
                continue
            seen.add(name)
            for _, member in self.types[name].members:
                if member:
                    needed.update(member.names())
        return [decl.signature() for name, decl in self.types.items() if name in seen]

    def effects(self, name):
        effects = ["heap"] if self.heap_paths[name] else []
        if name in self.parallel_reachable:
            effects.append("parallel")
        if name in self.functions:
            effects.extend(f"write({t.text})" for t in self.functions[name].writes)
        return effects

    def inspect(self, symbol):
        if self.is_v2:
            return self.inspect_v2(symbol)
        fn = self.lookup(symbol)
        reverse = {name: [] for name in self.signatures}
        for caller, callees in self.calls.items():
            for callee in callees:
                reverse[callee].append(caller)
        ancestors = set()
        stack = [symbol]
        while stack:
            name = stack.pop()
            if name not in ancestors:
                ancestors.add(name)
                stack.extend(reverse[name])
        constraints = sorted(n for n in ancestors if self.functions[n].no_heap)
        deps = []
        for callee in self.calls[symbol]:
            if callee in BUILTINS:
                params, result, effect = BUILTINS[callee]
                deps.append(
                    f"builtin {callee}({', '.join(map(str, params))}) -> {result} [{effect}]"
                )
            else:
                deps.append(self.functions[callee].signature())
        return {
            "ok": True,
            "revision": self.revision,
            "symbol": symbol,
            "signature": fn.signature(),
            "export_abi": export_abi(self) if fn is self.entry else None,
            "buffers": {n: ("write" if ty == WRITE else "read") for n, ty in fn.buffers.items()},
            "disjoint": [[a.text, b.text] for a, b in fn.disjoint],
            "record_inputs": {
                n: {
                    "type": str(item_type(t)),
                    "fields": list(self.table.members[item_type(t).name]),
                }
                for n, t in fn.buffers.items()
                if record_slice(t)
            },
            "accesses": self.accesses[symbol],
            "ranges": [c.describe() for c in fn.ranges],
            "collections": [c.describe() for c in fn.collections],
            "aggregates": [c.describe() for c in fn.aggregates],
            "updates": [c.describe() for c in fn.updates],
            "append_law": self.append_laws.get(symbol),
            "composition_law": self.composition_laws.get(symbol),
            "parallel_plan": self.parallel_plans.get(symbol),
            "batch_plan": deepcopy(self.batch_plan)
            if self.batch_plan and symbol in (self.batch_plan["entry"], self.batch_plan["leaf"])
            else None,
            "stream_plan": deepcopy(self.stream_plan) if symbol == self.entry.name.text else None,
            "fusion_plan": deepcopy(self.fusion_plan)
            if self.fusion_plan
            and symbol in (self.fusion_plan["entry"], self.fusion_plan["target"])
            else None,
            "simd_plan": deepcopy(self.simd_plans.get(symbol)),
            "layout_plan": deepcopy(self.layout_plan)
            if self.layout_plan
            and symbol in (self.layout_plan["entry"], self.layout_plan.get("leaf"))
            else None,
            "simd_leaf": self.parallel_plans.get(symbol, {}).get("batch"),
            "composition_certificate": self.composition_laws.get(fn.body.names[0].text)
            if fn.body.kind == "parallel"
            else None,
            "batch_contract": self.functions[fn.batch_target.text].signature()
            if fn.batch_target
            else None,
            "dependency_updates": {
                dep: [c.describe() for c in self.functions[dep].updates]
                for dep in self.calls[symbol]
                if dep in self.functions and self.functions[dep].updates
            },
            "dependency_aggregates": {
                dep: [c.describe() for c in self.functions[dep].aggregates]
                for dep in self.calls[symbol]
                if dep in self.functions and self.functions[dep].aggregates
            },
            "reductions": [
                {
                    "buffer": e.args[0].token.text if e.args[0].kind == "variable" else None,
                    "accumulator": e.names[0].text,
                    "item": e.names[1].text,
                    **(
                        {
                            "state": str(self.record_folds[id(e)]),
                            "fields": list(self.table.members[self.record_folds[id(e)].name]),
                        }
                        if id(e) in self.record_folds
                        else {}
                    ),
                    "line": e.token.line,
                    "column": e.token.column,
                }
                for e in nodes(fn.body)
                if id(e) in self.integer_folds or id(e) in self.record_folds
            ],
            "loop_invariants": [describe_loop(self, loop) for loop in self.loops[symbol]],
            "dependency_collections": {
                name: [c.describe() for c in self.functions[name].collections]
                for name in self.calls[symbol]
                if name in self.functions and self.functions[name].collections
            },
            "relations": [c.describe() for c in fn.relations],
            "dependency_ranges": {
                name: [c.describe() for c in self.functions[name].ranges]
                for name in self.calls[symbol]
                if name in self.functions and self.functions[name].ranges
            },
            "dependency_relations": {
                name: [c.describe() for c in self.functions[name].relations]
                for name in self.calls[symbol]
                if name in self.functions and self.functions[name].relations
            },
            "language": LANGUAGE,
            "types": self.interface_types(symbol),
            "doc": fn.doc,
            "dependency_docs": {
                name: self.functions[name].doc
                for name in self.calls[symbol]
                if name in self.functions and self.functions[name].doc
            },
            "dependency_effects": {name: self.effects(name) for name in self.calls[symbol]},
            "body": self.source[fn.start : fn.end].strip(),
            "callers": reverse[symbol],
            "dependencies": deps,
            "no_heap_from": constraints,
            "no_overflow_from": sorted(self.overflow_roots.get(symbol, ())),
            "effects": self.effects(symbol),
        }

    # ---- AK0/0.21: exported decimal96 functions (runtime-checked, no proofs) ----

    def _check_v2(self):
        self.members = check_v2_types(self.types, self.functions)
        for name in V2_BUILTINS:
            if name in self.functions or name in self.types:
                decl = self.functions.get(name) or self.types[name]
                raise Diagnostic("DUPLICATE", "Cannot redefine a builtin", decl.name, symbol=name)
        self.exports = [n for n, fn in self.functions.items() if fn.exported]
        self.entry = None
        self.expr_types = {}
        self.calls = {name: {} for name in self.functions}
        self.builtin_uses = {name: set() for name in self.functions}
        self.accesses = {name: [] for name in self.functions}
        self.signatures = {
            name: (tuple(ty for _, ty in fn.params), fn.result)
            for name, fn in self.functions.items()
        }
        for name, fn in self.functions.items():
            env = {}
            for param, ty in fn.params:
                bind(env, param, ty)
            for clause in fn.requires_exprs:
                self.check_v2(name, clause, env, BOOL)
            self.check_v2(name, fn.body, env, fn.result)
        active, done = [], set()

        def visit(name):
            if name in done:
                return
            active.append(name)
            for callee, site in self.calls[name].items():
                if callee in active:
                    raise Diagnostic(
                        "RECURSION",
                        "Call cycle is not allowed",
                        site,
                        call_chain=active[active.index(callee) :] + [callee],
                    )
                visit(callee)
            active.pop()
            done.add(name)

        for name in self.functions:
            visit(name)
        self.fusion_plan = self.stream_plan = self.batch_plan = self.layout_plan = None
        self.simd_plans, self.parallel_plans = {}, {}
        self.contract_problem = None

    def check_v2(self, caller, expr, env, expected=None):
        def child(index, want=None, scope=env):
            return self.check_v2(caller, expr.args[index], scope, want)

        def mismatch(token, want, found):
            raise Diagnostic(
                "TYPE_MISMATCH",
                "Unexpected expression type",
                token,
                function=caller,
                expected=want,
                found=str(found),
            )

        tok = expr.token
        name = tok.text
        match expr.kind:
            case "decimal":
                decimal_parts(tok)
                ty = DECIMAL96
            case "integer":
                ty = I64
            case "boolean":
                ty = BOOL
            case "variable":
                if name not in env:
                    hint = (
                        {"hint": "Rounding modes are only valid as round's third argument"}
                        if name in ROUNDING_MODES
                        else {}
                    )
                    raise Diagnostic(
                        "UNKNOWN_NAME",
                        "Unknown binding",
                        tok,
                        symbol=name,
                        function=caller,
                        available=list(env),
                        **hint,
                    )
                ty = env[name]
            case "neg":
                ty = child(0)
                if ty not in NUMERIC_V2:
                    mismatch(tok, "decimal96 or i64", ty)
            case "not":
                ty = child(0, BOOL)
            case "binary" if name in ("&&", "||"):
                child(0, BOOL)
                ty = child(1, BOOL)
            case "binary":
                left = child(0)
                if name in ("==", "!=") and left == BOOL:
                    child(1, BOOL)
                elif left not in NUMERIC_V2:
                    mismatch(expr.args[0].token, "decimal96 or i64", left)
                else:
                    child(1, left)
                    if name == "%" and left == DECIMAL96:
                        raise Diagnostic(
                            "V2_UNSUPPORTED",
                            "Remainder is defined only for i64",
                            tok,
                            feature="decimal96 remainder",
                        )
                ty = left if name in ("+", "-", "*", "/", "%") else BOOL
            case "if":
                child(0, BOOL)
                ty = child(2, child(1, expected))
            case "try":
                ty = child(1, child(0, expected))
            case "let":
                local = env.copy()
                bind(local, expr.names[0], child(0))
                ty = child(1, expected, local)
            case "field":
                base = child(0)
                fields = self.members.get(base.name)
                if fields is None:
                    raise Diagnostic("NOT_STRUCT", "Expected a struct", tok, found=str(base))
                if name not in fields:
                    raise Diagnostic(
                        "UNKNOWN_FIELD",
                        "Unknown field",
                        tok,
                        symbol=name,
                        owner=base.name,
                        available=list(fields),
                    )
                ty = fields[name]
            case "record":
                fields = self.members.get(name)
                if fields is None:
                    raise Diagnostic("NOT_STRUCT", "Expected a struct", tok, found=name)
                unique(expr.names)
                for index, label in enumerate(expr.names):
                    if label.text not in fields:
                        raise Diagnostic(
                            "UNKNOWN_FIELD", "Unknown field", label, symbol=label.text, owner=name
                        )
                    child(index, fields[label.text])
                missing = sorted(fields.keys() - {n.text for n in expr.names})
                if missing:
                    raise Diagnostic(
                        "MISSING_FIELD", "Incomplete struct", tok, owner=name, missing=missing
                    )
                ty = Type(name)
            case "call" if name in V2_BUILTINS:
                arity = {"round": 3, "has_max_decimals": 2, "decimal_from_i64": 1}[name]
                if len(expr.args) != arity:
                    raise Diagnostic(
                        "ARITY",
                        "Wrong argument count",
                        tok,
                        symbol=name,
                        expected=arity,
                        found=len(expr.args),
                    )
                if name == "decimal_from_i64":
                    child(0, I64)
                    self.builtin_uses[caller].add(name)
                    ty = DECIMAL96
                    if expected and ty != expected:
                        mismatch(tok, str(expected), ty)
                    self.expr_types[id(expr)] = ty
                    return ty
                child(0, DECIMAL96)
                child(1, I64)
                digits = expr.args[1]
                if digits.kind == "integer" and not 0 <= int(digits.token.text) <= 28:
                    raise Diagnostic(
                        "DECIMAL_SCALE",
                        f"Decimal places must be 0..{MAX_DECIMAL_SCALE}",
                        digits.token,
                        found=digits.token.text,
                    )
                if name == "round":
                    mode = expr.args[2]
                    if mode.kind != "variable" or mode.token.text not in ROUNDING_MODES:
                        raise Diagnostic(
                            "ROUNDING_MODE",
                            "Expected to_even or away_from_zero",
                            mode.token,
                            found=mode.token.text,
                            available=list(ROUNDING_MODES),
                        )
                self.builtin_uses[caller].add(name)
                ty = DECIMAL96 if name == "round" else BOOL
            case "call":
                if name not in self.functions:
                    raise Diagnostic(
                        "UNKNOWN_FUNCTION",
                        "Unknown function",
                        tok,
                        symbol=name,
                        function=caller,
                        available=[*self.functions, *V2_BUILTINS],
                    )
                params, ty = self.signatures[name]
                if len(expr.args) != len(params):
                    raise Diagnostic(
                        "ARITY",
                        "Wrong argument count",
                        tok,
                        symbol=name,
                        expected=len(params),
                        found=len(expr.args),
                    )
                self.calls[caller].setdefault(name, tok)
                for index, param_type in enumerate(params):
                    child(index, param_type)
            case _:
                raise Diagnostic(
                    "V2_UNSUPPORTED", "Unsupported AK0/0.21 expression", tok, feature=expr.kind
                )
        if expected and ty != expected:
            mismatch(tok, str(expected), ty)
        self.expr_types[id(expr)] = ty
        return ty

    def inspect_v2(self, symbol):
        """Editing view; interfaces/records are the compact context the body may rely on."""
        fn = self.lookup(symbol)
        callers = sorted(n for n, callees in self.calls.items() if symbol in callees)
        used = {ty.name for _, ty in fn.params} | {fn.result.name}
        for callee in self.calls[symbol]:
            params, result = self.signatures[callee]
            used.update(t.name for t in (*params, result))
        interfaces = [self.functions[c].signature() for c in self.calls[symbol]]
        records = [d.signature() for n, d in self.types.items() if n in used]
        return {
            "ok": True,
            "language": LANGUAGE_V2,
            "revision": self.revision,
            "symbol": symbol,
            "exported": fn.exported,
            "signature": fn.signature(),
            "body": self.source[fn.start : fn.end].strip(),
            "interfaces": interfaces,
            "records": records,
            "module": "v2",
            "exports": list(self.exports),
            "params": [{"name": p.text, "type": str(t)} for p, t in fn.params],
            "result": str(fn.result),
            "requires": [
                {"clause": format_v2(e), "check": "runtime", "line": e.token.line}
                for e in fn.requires_exprs
            ],
            "proofs": [],
            "verification": "Type-checked only. requires clauses are runtime checks; decimal "
            "overflow, division by zero and i64 MIN / -1 are runtime failure statuses.",
            "decimal": {
                "type": "decimal96",
                "scale": f"0..{MAX_DECIMAL_SCALE}",
                "literal": "[0-9]+(.[0-9]+)?m, optional leading -",
                "rounding_modes": list(ROUNDING_MODES),
            },
            "export_abi": None,
            "types": records,
            "callers": callers,
            "dependencies": interfaces,
            "builtins": sorted(self.builtin_uses[symbol]),
            "doc": fn.doc,
            "effects": [],
            "editable": "body",
        }

    def check_match(self, caller, expr, env, expected):
        subject = self.check(caller, expr.args[0], env)
        variants = self.table.variants(subject, expr.token)
        unique(p.variant for p in expr.patterns)
        result = expected
        for arm, body in zip(expr.patterns, expr.args[1:]):
            if arm.owner.text != subject.name:
                raise Diagnostic(
                    "WRONG_ENUM",
                    "Pattern has the wrong enum type",
                    arm.owner,
                    expected=subject.name,
                    found=arm.owner.text,
                )
            payload = self.table.payload(subject, arm.variant, arm.binding is not None)
            local = env.copy()
            if arm.binding:
                bind(local, arm.binding, payload)
            result = self.check(caller, body, local, result)
        missing = sorted(variants.keys() - {p.variant.text for p in expr.patterns})
        if missing:
            raise Diagnostic(
                "NON_EXHAUSTIVE",
                "Missing match arms",
                expr.token,
                function=caller,
                owner=str(subject),
                missing=missing,
            )
        return result

    def check(self, caller, expr, env, expected=None):
        def child(index, want=None, scope=env):
            return self.check(caller, expr.args[index], scope, want)

        tok = expr.token
        name = tok.text
        scope = self.table.scopes[caller]
        if expr.kind in ("variant", "record"):
            ty = Type(name, tok, expr.type_args)
            self.table.validate(ty, scope)
        fn = self.functions[caller]
        match expr.kind:
            case "unit":
                ty = UNIT
            case "length":
                ty = I64
            case "load" | "store":
                if expr.kind == "store":
                    require_write(fn, tok)
                elif fn.buffers[name] == WRITE:
                    raise Diagnostic(
                        "WRITE_ONLY", "Cannot read elements through a write slice", tok, buffer=name
                    )
                child(0, I64)
                self.accesses[caller].append(
                    {"buffer": name, "kind": expr.kind, "line": tok.line, "column": tok.column}
                )
                if expr.kind == "store":
                    child(1, I64)
                    ty = child(2, expected)
                else:
                    ty = item_type(fn.buffers[name])
            case "for":
                child(0, I64)
                child(1, I64)
                local = env.copy()
                bind(local, expr.names[0], I64)
                child(2, UNIT, local)
                ty = child(3, expected)
            case "boolean":
                ty = BOOL
            case "integer":
                ty = I64
            case "match":
                ty = self.check_match(caller, expr, env, expected)
            case "variant":
                payload = self.table.payload(ty, expr.names[0], bool(expr.args))
                if payload:
                    child(0, payload)
            case "record":
                fields = self.table.fields(ty, tok)
                unique(expr.names)
                for index, field in enumerate(expr.names):
                    child(index, self.table.field(ty, field))
                missing = sorted(fields.keys() - {n.text for n in expr.names})
                if missing:
                    raise Diagnostic(
                        "MISSING_FIELD", "Incomplete struct", tok, owner=name, missing=missing
                    )
            case "field":
                ty = self.table.field(child(0), tok)
            case "variable":
                if env.get(name) == WRITE and expected != WRITE:
                    raise Diagnostic(
                        "WRITE_ONLY",
                        "A write slice cannot be read, rebound or captured",
                        tok,
                        buffer=name,
                    )
                if name not in env:
                    raise Diagnostic(
                        "UNKNOWN_NAME",
                        "Unknown binding",
                        tok,
                        symbol=name,
                        function=caller,
                        available=list(env),
                    )
                ty = env[name]
            case "parallel":
                ty = register(self, fn, expr)
                child(0, fn.params[0][1])
            case "call":
                if name not in self.signatures:
                    raise Diagnostic(
                        "UNKNOWN_FUNCTION",
                        "Unknown function",
                        tok,
                        symbol=name,
                        function=caller,
                        available=list(self.signatures),
                    )
                params, ty = self.signatures[name]
                formals = self.functions[name].generics if name in self.functions else ()
                values = self.table.arguments(tok, formals, expr.type_args, scope)
                ty = ty.substitute(values)
                if len(expr.args) != len(params):
                    raise Diagnostic(
                        "ARITY",
                        "Wrong argument count",
                        tok,
                        symbol=name,
                        expected=len(params),
                        found=len(expr.args),
                    )
                if name in self.functions:
                    callee = self.functions[name]
                    validate_call(fn, callee, expr)
                    if WRITE in params:
                        self.buffer_calls.add(id(expr))
                self.calls[caller].setdefault(name, tok)
                for index, param_type in enumerate(params):
                    child(index, param_type.substitute(values))
            case "binary":
                child(0, I64)
                child(1, I64)
                ty = I64 if name in ("+", "-", "*") else BOOL
            case "let":
                local = env.copy()
                bind(local, expr.names[0], child(0))
                ty = child(1, expected, local)
            case "if":
                child(0, BOOL)
                ty = child(1, expected)
                child(2, ty)
            case "fold":
                source = child(0)
                if not readable(source):
                    raise Diagnostic(
                        "TYPE_MISMATCH",
                        "Fold requires a read slice",
                        expr.args[0].token,
                        expected=str(SLICE),
                        found=str(source),
                    )
                state = child(1)
                if state == I64:
                    self.integer_folds.add(id(expr))
                elif state.name in self.types and self.types[state.name].kind == "struct":
                    self.record_folds[id(expr)] = state
                if is_slice(state):
                    raise Diagnostic("BORROW_ESCAPE", "Fold state must be a value", tok)
                local = env.copy()
                bind(local, expr.names[0], state)
                bind(local, expr.names[1], item_type(source))
                ty = child(2, state, local)
            case _:
                raise AssertionError(expr.kind)
        used = self.type_uses[caller]
        for mentioned in (ty, *expr.type_args):
            used.update(mentioned.names())
        if expected and ty != expected and not (expected in READABLE and ty in READABLE):
            raise Diagnostic(
                "TYPE_MISMATCH",
                "Unexpected expression type",
                tok,
                function=caller,
                expected=str(expected),
                found=str(ty),
            )
        return ty
