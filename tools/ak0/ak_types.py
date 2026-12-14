"""Nominal value types and declaration checks, independent of Rust."""

from ak_syntax import BOOL, I64, V2_SCALARS, Diagnostic, is_slice, record_slice


def unique(tokens):
    seen = set()
    for token in tokens:
        if token.text in seen:
            raise Diagnostic("DUPLICATE", "Duplicate member", token, symbol=token.text)
        seen.add(token.text)


def check_v2_types(types, functions):
    """AK0/0.21: flat structs of decimal96/i64/bool; signatures use scalars or them."""
    members = {}
    for name, decl in types.items():
        unique(label for label, _ in decl.members)
        if not decl.members:
            raise Diagnostic("EMPTY_STRUCT", "A struct needs at least one field", decl.name)
        for _, ty in decl.members:
            if ty.name not in V2_SCALARS:
                raise Diagnostic(
                    "FLAT_STRUCT",
                    "AK0/0.21 struct fields must be decimal96, i64 or bool",
                    ty.site,
                    owner=name,
                    found=str(ty),
                )
        members[name] = {label.text: ty for label, ty in decl.members}
    for fn in functions.values():
        unique(param for param, _ in fn.params)
        for ty in (*(t for _, t in fn.params), fn.result):
            if ty.name not in V2_SCALARS and ty.name not in types:
                raise Diagnostic("UNKNOWN_TYPE", "Unknown type", ty.site, symbol=ty.name)
    return members


class TypeTable:
    def __init__(self, types, functions):
        self.types = types
        self.members = {}
        for name, decl in types.items():
            scope = self.parameters(decl)
            unique(label for label, _ in decl.members)
            self.members[name] = {label.text: ty for label, ty in decl.members}
            used = set()
            for _, ty in decl.members:
                if ty:
                    self.validate(ty, scope)
                    used.update(ty.names())
            for param in decl.generics:
                if param.text not in used:
                    raise Diagnostic(
                        "UNUSED_TYPE_PARAMETER", "Unused type parameter", param, symbol=param.text
                    )
        self.check_cycles()
        self.scopes = {}
        for name, fn in functions.items():
            scope = self.scopes[name] = self.parameters(fn)
            for _, ty in fn.params:
                self.validate(ty, scope, allow_slice=True)
            self.validate(fn.result, scope)

    def parameters(self, declaration):
        unique(declaration.generics)
        for param in declaration.generics:
            if param.text in self.types:
                raise Diagnostic(
                    "DUPLICATE", "Type parameter shadows a declared type", param, symbol=param.text
                )
        return {token.text for token in declaration.generics}

    def validate(self, ty, scope, *, allow_slice=False):
        if is_slice(ty):
            if not allow_slice:
                raise Diagnostic(
                    "BORROW_ESCAPE", "Slices are only permitted as direct inputs", ty.site
                )
            if record_slice(ty):
                element = ty.args[0]
                self.validate(element, scope)
                decl = self.types.get(element.name)
                if (
                    not decl
                    or decl.kind != "struct"
                    or element.args
                    or any(t != I64 for _, t in decl.members)
                ):
                    raise Diagnostic(
                        "SLICE_ELEMENT",
                        "Expected a flat, nongeneric struct of i64 fields",
                        element.site,
                        found=str(element),
                    )
            return
        if ty.name in scope or ty.name in (I64.name, BOOL.name):
            params = ()
        elif ty.name in self.types:
            params = self.types[ty.name].generics
        else:
            raise Diagnostic("UNKNOWN_TYPE", "Unknown type", ty.site, symbol=ty.name)
        self.arguments(ty.site, params, ty.args, scope)

    def arguments(self, token, params, args, scope):
        if len(params) != len(args):
            raise Diagnostic(
                "TYPE_ARITY",
                "Wrong type argument count",
                token,
                symbol=token.text,
                expected=len(params),
                found=len(args),
            )
        for arg in args:
            self.validate(arg, scope)
        return {p.text: arg for p, arg in zip(params, args)}

    def resolve(self, ty, member):
        if not ty.args or member is None:
            return member
        params = self.types[ty.name].generics
        return member.substitute({p.text: arg for p, arg in zip(params, ty.args)})

    def check_cycles(self):
        # All values are stored inline, so even indirect cycles have no size.
        done, stack = set(), []

        def visit(name):
            if name in done:
                return
            if name in stack:
                raise Diagnostic(
                    "RECURSIVE_TYPE",
                    "Recursive by-value type",
                    self.types[name].name,
                    type_chain=stack[stack.index(name) :] + [name],
                )
            stack.append(name)
            for ty in self.members[name].values():
                if ty:
                    for referenced in ty.names():
                        if referenced in self.types:
                            visit(referenced)
            stack.pop()
            done.add(name)

        for name in self.types:
            visit(name)

    def variants(self, ty, token):
        decl = self.types.get(ty.name)
        if not decl or decl.kind != "enum":
            raise Diagnostic("NOT_ENUM", "Expected an enum", token, found=str(ty))
        return self.members[ty.name]

    def payload(self, ty, token, supplied):
        variants = self.variants(ty, token)
        if token.text not in variants:
            raise Diagnostic(
                "UNKNOWN_VARIANT",
                "Unknown variant",
                token,
                owner=str(ty),
                symbol=token.text,
                available=list(variants),
            )
        payload = self.resolve(ty, variants[token.text])
        if supplied != (payload is not None):
            raise Diagnostic(
                "PAYLOAD",
                "Variant payload shape does not match declaration",
                token,
                symbol=token.text,
                expected=str(payload) if payload else None,
            )
        return payload

    def fields(self, ty, token):
        decl = self.types.get(ty.name)
        if not decl or decl.kind != "struct":
            raise Diagnostic("NOT_STRUCT", "Expected a struct", token, found=str(ty))
        return self.members[ty.name]

    def field(self, ty, token):
        fields = self.fields(ty, token)
        if token.text not in fields:
            raise Diagnostic(
                "UNKNOWN_FIELD",
                "Unknown field",
                token,
                symbol=token.text,
                owner=str(ty),
                available=list(fields),
            )
        return self.resolve(ty, fields[token.text])
