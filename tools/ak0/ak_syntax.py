"""AK0 lexer, expression parser and exact source ranges for body edits."""

import re
from dataclasses import dataclass, field


@dataclass(frozen=True)
class Token:
    text: str
    offset: int
    line: int
    column: int


class Diagnostic(Exception):
    def __init__(self, code, message, token=None, **details):
        super().__init__(message)
        self.data = dict(ok=False, code=code, message=message, **details)
        if token:
            self.data.update(line=token.line, column=token.column)


@dataclass(frozen=True)
class Type:
    name: str
    site: Token | None = field(default=None, compare=False, repr=False)

    args: tuple["Type", ...] = ()

    def __str__(self):
        return self.name + brackets(map(str, self.args))

    def names(self):
        yield self.name
        for arg in self.args:
            yield from arg.names()

    def substitute(self, bindings):
        # Substitute in one step: a caller's type variable may have the same
        # name as a different formal parameter in the callee.
        if not self.args:
            return bindings.get(self.name, self)
        return Type(self.name, self.site, tuple(arg.substitute(bindings) for arg in self.args))


def brackets(items):
    body = ", ".join(items)
    return f"[{body}]" if body else ""


def declared_name(decl):
    return decl.name.text + brackets(param.text for param in decl.generics)


MIN_I64 = -(1 << 63)
MAX_I64 = (1 << 63) - 1
I64 = Type("i64")
BOOL = Type("bool")
SLICE = Type("[i64]")
READ = Type("read Slice[i64]")
WRITE = Type("write Slice[i64]")
READABLE = (SLICE, READ)
SLICES = (*READABLE, WRITE)
UNIT = Type("()")


def record_slice(ty):
    return isinstance(ty, Type) and ty.name == "read Slice" and len(ty.args) == 1


def is_slice(ty):
    return ty in SLICES or record_slice(ty)


def readable(ty):
    return ty in READABLE or record_slice(ty)


def item_type(ty):
    return ty.args[0] if record_slice(ty) else I64


@dataclass(frozen=True)
class Declaration:
    kind: str
    name: Token
    members: tuple[tuple[Token, Type | None], ...]
    generics: tuple[Token, ...] = ()

    def signature(self):
        if self.kind == "struct":
            members = ", ".join(f"{n.text}: {ty}" for n, ty in self.members)
        else:
            members = ", ".join(f"{n.text}({ty})" if ty else n.text for n, ty in self.members)
        return f"{self.kind} {declared_name(self)} {{ {members} }}"


@dataclass(frozen=True)
class Pattern:
    owner: Token
    variant: Token
    binding: Token | None


@dataclass(frozen=True)
class Expr:
    kind: str
    token: Token
    args: tuple["Expr", ...] = ()
    names: tuple[Token, ...] = ()
    patterns: tuple[Pattern, ...] = ()
    type_args: tuple[Type, ...] = ()
    invariants: tuple["Collection | Relation", ...] = ()


@dataclass(frozen=True)
class Contract:
    keyword: Token
    target: Token
    member: Token | None
    low: int
    high: int

    @property
    def label(self):
        return self.target.text + ("." + self.member.text if self.member else "")

    def describe(self):
        # JS clients must be able to round trip every i64 exactly.
        return {
            "kind": self.keyword.text,
            "target": self.label,
            "min": str(self.low),
            "max": str(self.high),
        }

    def __str__(self):
        return f"{self.keyword.text} {self.label} in {self.low}..={self.high}"


@dataclass(frozen=True)
class Arithmetic:
    """An exact contract operation, never an executable i64 expression."""

    left: "str | int | Arithmetic | Element"
    op: str
    right: "str | int | Arithmetic | Element"

    def __str__(self):
        def side(child, right):
            if isinstance(child, Arithmetic) and (
                PREC[child.op] < PREC[self.op] or (right and PREC[child.op] == PREC[self.op])
            ):
                return f"({child})"
            return str(child)

        return f"{side(self.left, False)} {self.op} {side(self.right, True)}"


def atoms(term):
    if isinstance(term, Arithmetic):
        yield from atoms(term.left)
        yield from atoms(term.right)
    else:
        yield term


def bind_term(term, env):
    if not isinstance(term, Arithmetic):
        return env[term] if isinstance(term, str) else term
    a, b = bind_term(term.left, env), bind_term(term.right, env)
    if type(a) is int and type(b) is int:
        if term.op == "+":
            return a + b
        if term.op == "-":
            return a - b
        return a * b
    return Arithmetic(a, term.op, b)


@dataclass(frozen=True)
class Comparison:
    left: str | int | Arithmetic
    op: str
    right: str | int | Arithmetic

    @property
    def arithmetic(self):
        return isinstance(self.left, Arithmetic) or isinstance(self.right, Arithmetic)

    def leaves(self):
        yield from atoms(self.left)
        yield from atoms(self.right)

    def __str__(self):
        return f"{self.left} {self.op} {self.right}"

    def describe(self):
        return {"left": str(self.left), "op": self.op, "right": str(self.right)}

    def bind(self, env):
        return Comparison(bind_term(self.left, env), self.op, bind_term(self.right, env))


@dataclass(frozen=True)
class Relation:
    keyword: Token
    test: Comparison
    guard: Comparison | None = None

    @property
    def arithmetic(self):
        return self.test.arithmetic or (self.guard is not None and self.guard.arithmetic)

    @property
    def label(self):
        return str(self)

    def describe(self):
        return {
            "kind": self.keyword.text,
            "when": self.guard.describe() if self.guard else None,
            "comparison": self.test.describe(),
            **({"arithmetic": "mathematical_integer"} if self.arithmetic else {}),
            "clause": str(self),
        }

    def __str__(self):
        prefix = f"{self.guard} implies " if self.guard else ""
        return f"{self.keyword.text} {prefix}{self.test}"


@dataclass(frozen=True)
class Element:
    buffer: str
    index: "str | int | Arithmetic"

    def __str__(self):
        return f"{self.buffer}[{self.index}]"


@dataclass(frozen=True)
class Collection:
    """Half-open region: a pointwise equality or a frame relative to function entry."""

    keyword: Token
    target: str
    low: "str | int | Arithmetic"
    high: "str | int | Arithmetic"
    binder: str | None = None
    value: "str | int | Arithmetic | Element | None" = None

    @property
    def predicate(self):
        return "forall" if self.binder else "unchanged"

    @property
    def label(self):
        return str(self)

    def __str__(self):
        prefix = self.keyword.text
        if self.binder:
            return (
                f"{prefix} forall {self.binder} in {self.low}..{self.high}: "
                f"{self.target}[{self.binder}] == {self.value}"
            )
        end = "" if self.high == self.target + ".length" else self.high
        return f"{prefix} unchanged({self.target}[{self.low}..{end}])"

    def describe(self):
        data = {
            "kind": self.keyword.text,
            "predicate": self.predicate,
            "target": self.target,
            "start": str(self.low),
            "stop": str(self.high),
            "clause": str(self),
        }
        if self.binder:
            data.update(binder=self.binder, expected=str(self.value))
        return data


@dataclass(frozen=True)
class Aggregate:
    """Contracts on one entire, immutable slice. Values are mathematical integers."""

    keyword: Token
    predicate: str
    target: str
    op: str = "=="
    limit: int | None = None
    binder: str | None = None
    where: Comparison | None = None
    field: str | None = None
    default: int | None = None
    projection: str | None = None

    @property
    def source(self):
        return self.target + ("." + self.projection if self.projection else "")

    @property
    def label(self):
        return str(self)

    def __str__(self):
        result = "result." + self.field if self.field else "result"
        if self.predicate == "result_length":
            return f"ensures {result} == {self.target}.length"
        if self.predicate in ("result_max", "result_min", "result_first", "result_last"):
            op = self.predicate.removeprefix("result_")
            default = f", default: {self.default}" if self.default is not None else ""
            return f"ensures {result} == {op}({self.source}{default})"
        if self.predicate == "result_sum":
            suffix = f" where {self.where}" if self.where else ""
            return f"ensures {result} == sum({self.source}{suffix})"
        if self.binder and self.projection:
            return (
                f"requires forall {self.binder} in {self.target}: "
                f"{self.binder}.{self.projection} {self.op} {self.limit}"
            )
        left = f"sum({self.source})"
        if self.binder:
            left = f"forall {self.binder} in 0..{self.target}.length: {self.target}[{self.binder}]"
        return f"requires {left} {self.op} {self.limit}"

    def describe(self):
        data = {
            "kind": self.keyword.text,
            "predicate": self.predicate,
            "buffer": self.target,
            "clause": str(self),
            "arithmetic": "mathematical_integer",
        }
        if self.binder:
            data["binder"] = self.binder
        if self.field:
            data["field"] = self.field
        if self.projection:
            data["projection"] = self.projection
        if self.default is not None:
            data["default"] = str(self.default)
        if self.where:
            data["where"] = self.where.describe()
        if self.limit is not None:
            data.update(op=self.op, limit=str(self.limit))
        return data


@dataclass(frozen=True)
class Update:
    """One exact equality over immutable input fields, never over sibling outputs."""

    keyword: Token
    field: str
    predicate: str
    operands: tuple[str, ...]

    @property
    def label(self):
        return str(self)

    def __str__(self):
        value = self.operands[0]
        if self.predicate == "add":
            value += " + " + self.operands[1]
        elif self.predicate in ("max", "min"):
            value = f"{self.predicate}({', '.join(self.operands)})"
        return f"ensures result.{self.field} == {value}"

    def describe(self):
        return {
            "kind": "ensures",
            "field": self.field,
            "predicate": self.predicate,
            "operands": list(self.operands),
            "clause": str(self),
            "arithmetic": "mathematical_integer",
        }


@dataclass(frozen=True)
class Function:
    name: Token
    params: tuple[tuple[Token, Type], ...]
    result: Type
    no_heap: bool
    body: Expr
    start: int  # First character after the opening brace
    end: int  # Closing brace
    generics: tuple[Token, ...] = ()
    doc: str = ""
    contracts: tuple[Contract | Relation | Collection | Aggregate | Update, ...] = ()
    no_overflow: bool = False
    disjoint: tuple[tuple[Token, Token], ...] = ()
    writes: tuple[Token, ...] = ()
    incremental: Token | None = None
    composes: Token | None = None
    exported: bool = False
    requires_exprs: tuple[Expr, ...] = ()

    @property
    def batch_target(self):
        return self.incremental or self.composes

    @property
    def buffers(self):
        return {p.text: ty for p, ty in self.params if is_slice(ty)}

    @property
    def lengths(self):
        return tuple(name + ".length" for name in self.buffers)

    @property
    def scalar_names(self):
        return (
            [p.text for p, ty in self.params if ty == I64] + list(self.lengths) + self.update_inputs
        )

    @property
    def updates(self):
        return tuple(c for c in self.contracts if isinstance(c, Update))

    @property
    def update_inputs(self):
        if not self.updates:
            return []
        refs = {x for c in self.updates for x in c.operands}
        refs.update(x for c in self.relations for x in c.test.leaves() if isinstance(x, str))
        return sorted(refs)

    @property
    def relations(self):
        return tuple(c for c in self.contracts if isinstance(c, Relation))

    @property
    def field_claims(self):
        return tuple(c for c in self.aggregates if c.field)

    @property
    def aggregates(self):
        return tuple(c for c in self.contracts if isinstance(c, Aggregate))

    @property
    def collections(self):
        return tuple(c for c in self.contracts if isinstance(c, Collection))

    @property
    def ranges(self):
        return tuple(c for c in self.contracts if isinstance(c, Contract))

    @property
    def requires(self):
        return {c.label: c for c in self.ranges if c.keyword.text == "requires"}

    @property
    def ensures(self):
        return tuple(c for c in self.ranges if c.keyword.text == "ensures")

    def signature(self):
        params = ", ".join(f"{name.text}: {ty}" for name, ty in self.params)
        header = f"fn {declared_name(self)}({params}) -> {self.result}"
        if self.exported:
            header = "export " + header
        if self.incremental:
            header += " incremental " + self.incremental.text
        if self.composes:
            header += " composes " + self.composes.text
        if self.no_heap:
            header += " no_heap"
        if self.no_overflow:
            header += " no_overflow"
        extra = [f"requires disjoint({a.text}, {b.text})" for a, b in self.disjoint]
        if self.writes:
            extra.append("effects write(" + ", ".join(t.text for t in self.writes) + ")")
        extra.extend("requires " + format_v2(e) for e in self.requires_exprs)
        return " ".join([header, *map(str, self.contracts), *extra])


IDENT = r"[a-zA-Z_][a-zA-Z_0-9]*"
LEX = re.compile(
    rf"//[^\n]*|\s+|{IDENT}|[0-9]+(?:\.[0-9]+)?m(?![a-zA-Z_0-9])|[0-9]+"
    r"|\.\.=|\.\.|::|=>|->|>=|<=|==|!=|&&|\|\||."
)
RESERVED = {
    "enum",
    "match",
    "struct",
    "fn",
    "let",
    "if",
    "else",
    "fold",
    "from",
    "as",
    "i64",
    "bool",
    "no_heap",
    "true",
    "false",
}
PREC = {"==": 1, "!=": 1, "<": 1, "<=": 1, ">": 1, ">=": 1, "+": 2, "-": 2, "*": 3}

# AK0/0.21 (v2): selected by any top-level `export fn`. A deliberately small,
# runtime-checked subset: no slices, loops, enums, generics or static proofs.
DECIMAL96 = Type("decimal96")
V2_SCALARS = ("decimal96", "i64", "bool")
DECIMAL_LITERAL = re.compile(r"(-?)([0-9]+)(?:\.([0-9]+))?m")
MAX_DECIMAL_SCALE = 28
ROUNDING_MODES = ("to_even", "away_from_zero")
V2_BUILTINS = ("round", "has_max_decimals", "decimal_from_i64")
# Low to high: || then && then non-chaining comparisons, + -, * / %, unary - !, .field.
COMPARE_V2 = 3
PREC_V2 = {"||": 1, "&&": 2, "+": 4, "-": 4, "*": 5, "/": 5, "%": 5}
PREC_V2.update(dict.fromkeys(("==", "!=", "<", "<=", ">", ">="), COMPARE_V2))
UNARY_V2, FIELD_V2 = 6, 7
TRY_OVERFLOW = "try_overflow"
V2_UNSUPPORTED_WORDS = {"match", "else", "fold", "for", "enum", "parallel", "struct", "fn"}


def decimal_parts(token):
    """Exact System.Decimal bits (lo, mid, hi, flags) for a literal like -12.50m."""
    text = token.text if isinstance(token, Token) else token
    site = token if isinstance(token, Token) else None
    match = DECIMAL_LITERAL.fullmatch(text)
    if not match:
        raise Diagnostic(
            "DECIMAL_LITERAL", "Expected a decimal96 literal like 12.5m", site, found=text
        )
    fraction = match[3] or ""
    if len(fraction) > MAX_DECIMAL_SCALE:
        raise Diagnostic(
            "DECIMAL_SCALE", "decimal96 scale must be 0..28", site, found=text, scale=len(fraction)
        )
    digits = (match[2] + fraction).lstrip("0") or "0"
    if len(digits) > 29 or int(digits) >> 96:
        raise Diagnostic(
            "DECIMAL_RANGE", "Literal outside the 96-bit decimal mantissa", site, found=text
        )
    mantissa = int(digits)
    negative = bool(match[1])
    flags = (len(fraction) << 16) | (0x80000000 if negative else 0)
    mask = 0xFFFFFFFF
    return mantissa & mask, (mantissa >> 32) & mask, (mantissa >> 64) & mask, flags


def format_v2(expr, parent=0, right=False):
    kind, text = expr.kind, expr.token.text
    if kind == "binary":
        prec = PREC_V2[text]
        out = f"{format_v2(expr.args[0], prec)} {text} {format_v2(expr.args[1], prec, True)}"
        nested = prec == parent and (right or prec == COMPARE_V2)
        return f"({out})" if prec < parent or nested else out
    if kind in ("neg", "not"):
        return text + format_v2(expr.args[0], UNARY_V2)
    if kind == "field":
        return format_v2(expr.args[0], FIELD_V2) + "." + text
    if kind == "if":
        cond, yes, no = expr.args
        tail = format_v2(no) if no.kind == "if" else f"{{ {format_v2(no)} }}"
        return f"if {format_v2(cond)} {{ {format_v2(yes)} }} else {tail}"
    if kind == "try":
        body, fallback = expr.args
        return f"{text} {{ {format_v2(body)} }} else {{ {format_v2(fallback)} }}"
    if kind == "call":
        return text + "(" + ", ".join(format_v2(a) for a in expr.args) + ")"
    if kind == "record":
        body = ", ".join(f"{n.text}: {format_v2(a)}" for n, a in zip(expr.names, expr.args))
        return f"{text} {{ {body} }}"
    if kind == "let":
        return f"let {expr.names[0].text} = {format_v2(expr.args[0])}; {format_v2(expr.args[1])}"
    return text


def tokens(text):
    line, start = 1, 0
    for match in LEX.finditer(text):
        word = match[0]
        if not word.isspace() and not word.startswith("//"):
            yield Token(word, match.start(), line, match.start() - start + 1)
        if "\n" in word:
            line += word.count("\n")
            start = match.start() + word.rindex("\n") + 1
    yield Token("", len(text), line, len(text) - start + 1)


class Parser:
    def __init__(self, text):
        self.lines = text.split("\n")
        self.stream = list(tokens(text))
        self.field_operands = False
        self.index = 0
        self.is_v2 = False

    @property
    def current(self):
        return self.stream[self.index]

    def fail(self, expected):
        raise Diagnostic(
            "SYNTAX",
            f"Expected {expected}",
            self.current,
            expected=expected,
            found=self.current.text or "<eof>",
        )

    def take(self, expected=None):
        tok = self.current
        if not tok.text or (expected is not None and tok.text != expected):
            self.fail(expected or "token")
        self.index += 1
        return tok

    def accept(self, word):
        if self.current.text == word:
            return self.take()
        return None

    def name(self):
        if self.current.text in RESERVED or not re.fullmatch(IDENT, self.current.text):
            self.fail("identifier")
        return self.take()

    def bracket_list(self, parse):
        if not self.accept("["):
            return ()
        items = [parse()]
        while self.accept(","):
            items.append(parse())
        self.take("]")
        return tuple(items)

    def datatype(self):
        if self.current.text in ("read", "write") and self.stream[self.index + 1].text == "Slice":
            mode = self.take()
            self.take("Slice")
            self.take("[")
            if self.current.text != "i64":
                if mode.text != "read":
                    raise Diagnostic("SLICE_ELEMENT", "Record slices are read-only", mode)
                element = self.datatype()
                self.take("]")
                return Type("read Slice", mode, (element,))
            self.take("i64")
            self.take("]")
            return Type(mode.text + " Slice[i64]", mode)
        if start := self.accept("["):
            self.take("i64")
            self.take("]")
            return Type("[i64]", start)
        token = self.take() if self.current.text in ("i64", "bool") else self.name()
        return Type(token.text, token, self.bracket_list(self.datatype))

    def parameters(self):
        self.take("(")
        params = []
        if self.current.text != ")":
            while True:
                name = self.name()
                self.take(":")
                params.append((name, self.datatype()))
                if not self.accept(","):
                    break
        self.take(")")
        return tuple(params)

    def documentation(self, keyword):
        if self.lines[keyword.line - 1][: keyword.column - 1].strip():
            return ""
        lines = []
        for index in range(keyword.line - 2, -1, -1):
            text = self.lines[index].strip()
            if not text.startswith("///"):
                break
            lines.append(text[3:].strip())
        return "\n".join(reversed(lines))

    def integer(self):
        start = self.current
        if self.accept("i64"):
            self.take("::")
            if self.current.text not in ("MIN", "MAX"):
                self.fail("MIN or MAX")
            number = MIN_I64 if self.take().text == "MIN" else MAX_I64
        else:
            minus = self.accept("-")
            if not re.fullmatch("[0-9]+", self.current.text):
                self.fail("decimal literal")
            digits = self.take().text.lstrip("0") or "0"
            if len(digits) > 19:
                raise Diagnostic("INTEGER_RANGE", "Literal outside signed 64-bit range", start)
            number = int(digits) * (-1 if minus else 1)
            if not MIN_I64 <= number <= MAX_I64:
                raise Diagnostic("INTEGER_RANGE", "Literal outside signed 64-bit range", start)
        return Token(str(number), start.offset, start.line, start.column)

    def operand(self, minimum=2, *, elements=False):
        if self.accept("("):
            lhs = self.operand(elements=elements)
            self.take(")")
        elif self.current.text == "-" and not self.stream[self.index + 1].text.isdecimal():
            self.take("-")
            lhs = Arithmetic(0, "-", self.operand(4, elements=elements))
        elif self.current.text in ("i64", "-") or self.current.text.isdecimal():
            lhs = int(self.integer().text)
        else:
            lhs = self.name().text
            if self.accept("."):
                lhs += "." + (self.name() if self.field_operands else self.take("length")).text
            elif elements and self.accept("["):
                lhs = Element(lhs, self.operand())
                self.take("]")
        while (prec := PREC.get(self.current.text, 0)) >= minimum:
            op = self.take().text
            lhs = Arithmetic(lhs, op, self.operand(prec + 1, elements=elements))
        return lhs

    def collection(self, keyword):
        if self.accept("unchanged"):
            self.take("(")
            target = self.name().text
            self.take("[")
            low = 0 if self.current.text == ".." else self.operand()
            self.take("..")
            high = target + ".length" if self.current.text == "]" else self.operand()
            self.take("]")
            self.take(")")
            return Collection(keyword, target, low, high)
        self.take("forall")
        index = self.name()
        self.take("in")
        low = self.operand()
        self.take("..")
        high = self.operand()
        self.take(":")
        target = self.name().text
        self.take("[")
        self.take(index.text)
        self.take("]")
        self.take("==")
        return Collection(keyword, target, low, high, index.text, self.operand(elements=True))

    def collection_start(self):
        word = self.current.text
        return (
            word == "forall"
            and self.index + 2 < len(self.stream)
            and self.stream[self.index + 2].text == "in"
            or word == "unchanged"
            and self.stream[self.index + 1].text == "("
        )

    def invariants(self):
        claims = []
        while keyword := self.accept("invariant"):
            if self.collection_start():
                claims.append(self.collection(keyword))
            else:
                claims.append(Relation(keyword, self.comparison()))
        return tuple(claims)

    def comparison(self):
        left = self.operand()
        if self.current.text not in ("==", "!=", "<", "<=", ">", ">="):
            self.fail("integer comparison")
        return Comparison(left, self.take().text, self.operand())

    def aggregate(self, keyword):
        if keyword.text == "requires" and self.current.text == "forall" and self.collection_start():
            self.take("forall")
            index = self.name()
            self.take("in")
            if self.index + 1 < len(self.stream) and self.stream[self.index + 1].text == ":":
                target = self.name().text
                self.take(":")
                self.take(index.text)
                self.take(".")
                projection = self.name().text
                return self.aggregate_bound(keyword, target, index.text, projection)
            start = self.operand()
            self.take("..")
            end = self.operand()
            self.take(":")
            target = self.name().text
            self.take("[")
            self.take(index.text)
            self.take("]")
            bound = self.aggregate_bound(keyword, target, index.text)
            if start != 0 or end != target + ".length":
                raise Diagnostic(
                    "AGGREGATE_DOMAIN",
                    "Use the complete 0..buffer.length domain",
                    keyword,
                    buffer=target,
                )
            return bound
        # Retain range and relational syntax. A scalar extremum has the same
        # grammar and empty-input rules as a record-field extremum.
        ahead = [t.text for t in self.stream[self.index : self.index + 4]]
        member = None
        scalar_extreme = (
            len(ahead) == 4
            and ahead[:2] == ["result", "=="]
            and ahead[2] in ("min", "max")
            and ahead[3] == "("
        )
        field_equality = len(ahead) == 4 and ahead[:2] == ["result", "."] and ahead[3] == "=="
        if keyword.text == "ensures" and (scalar_extreme or field_equality):
            self.take("result")
            if field_equality:
                self.take(".")
                member = self.name().text
            self.take("==")
            if (
                self.current.text in ("first", "last", "min", "max")
                and self.stream[self.index + 1].text == "("
            ):
                op = self.take().text
                self.take("(")
                target = self.name().text
                projection = self.name().text if self.accept(".") else None
                default = None
                if op in ("min", "max") and (not projection or self.current.text == ","):
                    self.take(",")
                    self.take("default")
                    self.take(":")
                    default = int(self.integer().text)
                self.take(")")
                return Aggregate(
                    keyword,
                    "result_" + op,
                    target,
                    field=member,
                    default=default,
                    projection=projection,
                )
            if not (self.current.text == "sum" and self.stream[self.index + 1].text == "("):
                target = self.name().text
                self.take(".")
                self.take("length")
                return Aggregate(keyword, "result_length", target, field=member)
        starts = [t.text for t in self.stream[self.index : self.index + 4]]
        reverse = starts == ["result", "==", "sum", "("]
        if not reverse and starts[:2] != ["sum", "("]:
            return None
        if reverse:
            self.take("result")
            self.take("==")
        self.take("sum")
        self.take("(")
        target = self.name().text
        projection = self.name().text if self.accept(".") else None
        where = None
        if self.accept("where"):
            if keyword.text != "ensures":
                self.fail("a whole-slice sum in requires")
            self.take("value")
            if self.current.text not in ("<", "<=", "==", "!=", ">=", ">"):
                self.fail("comparison with a scalar or integer")
            op = self.take().text
            if self.current.text in ("i64", "-") or self.current.text.isdecimal():
                threshold = int(self.integer().text)
            else:
                threshold = self.name().text
            where = Comparison("value", op, threshold)
        self.take(")")
        if keyword.text == "ensures":
            if not reverse and not member:
                self.take("==")
                self.take("result")
                if self.accept("."):
                    member = self.name().text
            return Aggregate(
                keyword, "result_sum", target, where=where, field=member, projection=projection
            )
        if reverse:
            self.fail("sum(buffer) compared with an integer literal")
        return self.aggregate_bound(keyword, target, None, projection)

    def aggregate_bound(self, keyword, target, index, projection=None):
        if self.current.text not in ("<", "<=", "==", ">=", ">"):
            self.fail("<, <=, ==, >= or >")
        op = self.take().text
        return Aggregate(
            keyword,
            "forall" if index else "sum",
            target,
            op,
            int(self.integer().text),
            index,
            projection=projection,
        )

    def update(self, keyword):
        def projection():
            root = self.name().text
            self.take(".")
            return root + "." + self.name().text

        self.take("result")
        self.take(".")
        field = self.name().text
        self.take("==")
        if self.current.text in ("max", "min") and self.stream[self.index + 1].text == "(":
            op = self.take().text
            self.take("(")
            left = projection()
            self.take(",")
            right = projection()
            self.take(")")
            return Update(keyword, field, op, (left, right))
        left = projection()
        if self.accept("+"):
            return Update(keyword, field, "add", (left, projection()))
        return Update(keyword, field, "copy", (left,))

    def clauses(self):
        clauses, pairs, writes = [], [], []
        flags = set()
        batch = composition = None
        while self.current.text in (
            "requires",
            "ensures",
            "no_heap",
            "no_overflow",
            "effects",
            "incremental",
            "composes",
        ):
            keyword = self.take()
            if keyword.text in ("incremental", "composes"):
                if batch or composition:
                    raise Diagnostic("DUPLICATE", "Only one batch link per function", keyword)
                if keyword.text == "composes":
                    composition = self.name()
                else:
                    batch = self.name()
                continue
            if keyword.text in ("no_heap", "no_overflow"):
                if keyword.text in flags:
                    raise Diagnostic("DUPLICATE", "Repeated qualifier", keyword)
                flags.add(keyword.text)
                continue
            if keyword.text == "effects":
                self.take("write")
                self.take("(")
                writes.append(self.name())
                while self.accept(","):
                    writes.append(self.name())
                self.take(")")
                continue
            if self.current.text == "disjoint" and self.stream[self.index + 1].text == "(":
                if keyword.text != "requires":
                    self.fail("disjoint as a precondition")
                self.take("disjoint")
                self.take("(")
                left = self.name()
                self.take(",")
                right = self.name()
                self.take(")")
                pairs.append((left, right))
                continue
            if (
                self.field_operands
                and keyword.text == "ensures"
                and [t.text for t in self.stream[self.index : self.index + 2]] == ["result", "."]
                and self.index + 3 < len(self.stream)
                and self.stream[self.index + 3].text == "=="
            ):
                clauses.append(self.update(keyword))
                continue
            if aggregate := self.aggregate(keyword):
                clauses.append(aggregate)
                continue
            if self.collection_start():
                if keyword.text != "ensures":
                    self.fail("collection postcondition after ensures")
                clauses.append(self.collection(keyword))
                continue
            # Distinguish range syntax (including result.field) from a length comparison.
            if not (
                self.index + 1 < len(self.stream)
                and self.stream[self.index + 1].text == "in"
                or self.index + 3 < len(self.stream)
                and self.stream[self.index + 1].text == "."
                and self.stream[self.index + 3].text == "in"
            ):
                first = self.comparison()
                if self.accept("implies"):
                    clauses.append(Relation(keyword, self.comparison(), first))
                else:
                    clauses.append(Relation(keyword, first))
                continue
            target = self.name()
            member = self.name() if self.accept(".") else None
            self.take("in")
            low = int(self.integer().text)
            self.take("..=")
            high = int(self.integer().text)
            if low > high:
                raise Diagnostic(
                    "INVALID_RANGE",
                    "Lower bound exceeds upper bound",
                    keyword,
                    minimum=str(low),
                    maximum=str(high),
                )
            clauses.append(Contract(keyword, target, member, low, high))
        return tuple(clauses), tuple(pairs), tuple(writes), flags, batch, composition

    def selects_v2(self):
        depth = 0
        for here, after in zip(self.stream, self.stream[1:]):
            depth += (here.text in ("(", "{", "[")) - (here.text in (")", "}", "]"))
            if depth == 0 and here.text == "export" and after.text == "fn":
                return True
        return False

    def unsupported(self, token, feature):
        raise Diagnostic(
            "V2_UNSUPPORTED",
            f"{feature} is not part of the AK0/0.21 export subset",
            token,
            feature=feature,
        )

    def datatype_v2(self):
        if self.current.text in V2_SCALARS:
            token = self.take()
        elif self.current.text in ("read", "write", "["):
            self.unsupported(self.current, "slice type")
        else:
            token = self.name()
        if self.current.text == "[":
            self.unsupported(self.current, "generic type")
        return Type(token.text, token)

    def module_v2(self):
        self.is_v2 = True
        self.buffers = set()
        self.declaration_ranges = {}
        functions, types = {}, {}
        while self.current.text:
            first = self.current.offset
            exported = self.accept("export")
            if not exported and self.current.text in ("struct", "enum"):
                kind = self.take()
                if kind.text == "enum":
                    self.unsupported(kind, "enum")
                name = self.name()
                if name.text in functions or name.text in types:
                    raise Diagnostic("DUPLICATE", "Duplicate declaration", name, symbol=name.text)
                if self.current.text == "[":
                    self.unsupported(self.current, "generic struct")
                self.take("{")
                members = []
                while self.current.text != "}":
                    member = self.name()
                    self.take(":")
                    members.append((member, self.datatype_v2()))
                    if not self.accept(","):
                        break
                last = self.take("}").offset + 1
                self.declaration_ranges[name.text] = (first, last)
                types[name.text] = Declaration("struct", name, tuple(members))
                continue
            keyword = self.take("fn")
            name = self.name()
            if name.text in functions or name.text in types:
                raise Diagnostic("DUPLICATE", "Duplicate declaration", name, symbol=name.text)
            if self.current.text == "[":
                self.unsupported(self.current, "generic function")
            self.take("(")
            params = []
            while self.current.text != ")":
                param = self.name()
                self.take(":")
                params.append((param, self.datatype_v2()))
                if not self.accept(","):
                    break
            self.take(")")
            self.take("->")
            result = self.datatype_v2()
            requires = []
            clause_words = ("ensures", "no_heap", "no_overflow", "effects", "incremental")
            while self.current.text in ("requires", "composes", *clause_words):
                if self.current.text != "requires":
                    self.unsupported(self.current, self.current.text + " clause")
                self.take()
                requires.append(self.expression_v2())
            start = self.take("{").offset + 1
            body = self.body_v2()
            end = self.take("}").offset
            self.declaration_ranges[name.text] = (first, end + 1)
            functions[name.text] = Function(
                name,
                tuple(params),
                result,
                False,
                body,
                start,
                end,
                doc=self.documentation(exported or keyword),
                exported=exported is not None,
                requires_exprs=tuple(requires),
            )
        return functions, types

    def body_v2(self):
        if tok := self.accept("let"):
            name = self.name()
            self.take("=")
            value = self.expression_v2()
            self.take(";")
            return Expr("let", tok, (value, self.body_v2()), (name,))
        if self.current.text in V2_UNSUPPORTED_WORDS:
            self.unsupported(self.current, repr(self.current.text))
        return self.expression_v2()

    def block_v2(self):
        self.take("{")
        body = self.body_v2()
        self.take("}")
        return body

    def if_v2(self):
        tok = self.take("if")
        cond = self.expression_v2()
        yes = self.block_v2()
        self.take("else")
        no = self.if_v2() if self.current.text == "if" else self.block_v2()
        return Expr("if", tok, (cond, yes, no))

    def expression_v2(self, minimum=1):
        lhs = self.unary_v2()
        while (prec := PREC_V2.get(self.current.text, 0)) >= minimum:
            op = self.take()
            lhs = Expr("binary", op, (lhs, self.expression_v2(prec + 1)))
            if prec == COMPARE_V2 and PREC_V2.get(self.current.text) == COMPARE_V2:
                raise Diagnostic("CHAINED_COMPARISON", "Comparisons do not chain", self.current)
        return lhs

    def unary_v2(self):
        tok = self.current
        if tok.text == "!":
            self.take()
            return Expr("not", tok, (self.unary_v2(),))
        if tok.text == "-":
            after = self.stream[self.index + 1]
            if DECIMAL_LITERAL.fullmatch(after.text):
                self.take()
                self.take()
                literal = Token("-" + after.text, tok.offset, tok.line, tok.column)
                decimal_parts(literal)
                return Expr("decimal", literal)
            if after.text.isdecimal():
                return Expr("integer", self.integer())
            self.take()
            return Expr("neg", tok, (self.unary_v2(),))
        lhs = self.atom_v2()
        while self.accept("."):
            lhs = Expr("field", self.name(), (lhs,))
        if self.current.text in ("[", "::"):
            self.unsupported(self.current, "indexing or paths")
        return lhs

    def atom_v2(self):
        tok = self.current
        if self.accept("("):
            value = self.expression_v2()
            self.take(")")
            return value
        if tok.text == "if":
            return self.if_v2()
        if tok.text == TRY_OVERFLOW and self.stream[self.index + 1].text == "{":
            self.take()
            body = self.block_v2()
            self.take("else")
            return Expr("try", tok, (body, self.block_v2()))
        if tok.text in ("true", "false"):
            return Expr("boolean", self.take())
        if DECIMAL_LITERAL.fullmatch(tok.text):
            decimal_parts(tok)
            return Expr("decimal", self.take())
        if tok.text == "i64" or tok.text.isdecimal():
            if self.stream[self.index + 1].text == ".":
                self.fail("decimal literal with m suffix")
            return Expr("integer", self.integer())
        if tok.text in V2_UNSUPPORTED_WORDS or tok.text == "let":
            self.unsupported(tok, repr(tok.text))
        name = self.name()
        if self.current.text in ("::", "["):
            self.unsupported(self.current, "enum variant or generic call")
        if (
            self.current.text == "{"
            and self.index + 2 < len(self.stream)
            and self.stream[self.index + 2].text == ":"
        ):
            self.take("{")
            labels, values = [], []
            while self.current.text != "}":
                labels.append(self.name())
                self.take(":")
                values.append(self.expression_v2())
                if not self.accept(","):
                    break
            self.take("}")
            return Expr("record", name, tuple(values), tuple(labels))
        if not self.accept("("):
            return Expr("variable", name)
        args = []
        while self.current.text != ")":
            args.append(self.expression_v2())
            if not self.accept(","):
                break
        self.take(")")
        return Expr("call", name, tuple(args))

    def module(self):
        if self.selects_v2():
            return self.module_v2()
        functions, types = {}, {}
        while self.current.text:
            kind = self.take() if self.current.text in ("struct", "enum") else self.take("fn")
            name = self.name()
            if name.text in functions or name.text in types:
                raise Diagnostic("DUPLICATE", "Duplicate declaration", name, symbol=name.text)
            generics = self.bracket_list(self.name)
            if kind.text != "fn":
                self.take("{")
                members = []
                while True:
                    member = self.name()
                    ty = None
                    if kind.text == "struct":
                        self.take(":")
                        ty = self.datatype()
                    elif self.accept("("):
                        ty = self.datatype()
                        self.take(")")
                    members.append((member, ty))
                    if not self.accept(",") or self.current.text == "}":
                        break
                self.take("}")
                types[name.text] = Declaration(kind.text, name, tuple(members), generics)
                continue
            params = self.parameters()
            self.take("->")
            ty = self.datatype()
            if is_slice(ty):
                raise Diagnostic("RETURN_TYPE", "A borrowed slice cannot be returned", name)
            self.field_operands = len(params) == 2 and all(
                not is_slice(t) and t not in (I64, BOOL, UNIT) for _, t in params
            )
            clauses, pairs, writes, flags, batch, composition = self.clauses()
            self.field_operands = False
            self.buffers = {p.text for p, t in params if is_slice(t)}
            start = self.take("{").offset + 1
            body = self.body()
            end = self.take("}").offset
            functions[name.text] = Function(
                name,
                params,
                ty,
                "no_heap" in flags,
                body,
                start,
                end,
                generics,
                self.documentation(kind),
                clauses,
                "no_overflow" in flags,
                pairs,
                writes,
                batch,
                composition,
            )
        return functions, types

    def block(self):
        self.take("{")
        expr = self.body()
        self.take("}")
        return expr

    def starts_store(self):
        if self.current.text not in self.buffers or self.stream[self.index + 1].text != "[":
            return False
        depth = 0
        for i in range(self.index + 1, len(self.stream) - 1):
            word = self.stream[i].text
            depth += (word == "[") - (word == "]")
            if depth == 0:
                return self.stream[i + 1].text == "="
        return False

    def body(self, statements=False):
        if statements and self.current.text == "}":
            return Expr("unit", self.current)
        if tok := self.accept("let"):
            name = self.name()
            self.take("=")
            value = self.expression()
            self.take(";")
            return Expr("let", tok, (value, self.body(statements)), (name,))
        if self.current.text == "for" and self.stream[self.index + 1].text != "(":
            tok = self.take()
            index = self.name()
            self.take("in")
            start = self.expression()
            op = self.take() if self.current.text in ("..", "..=") else self.fail("..")
            stop = self.expression()
            invariants = self.invariants()
            if invariants and op.text != "..":
                raise Diagnostic("INVARIANT_RANGE", "Use a half-open loop for invariants", op)
            self.take("{")
            loop = self.body(True)
            self.take("}")
            self.accept(";")
            return Expr(
                "for",
                tok,
                (start, stop, loop, self.body(statements)),
                (index, op),
                invariants=invariants,
            )
        if self.starts_store():
            target = self.name()
            self.take("[")
            index = self.expression()
            self.take("]")
            self.take("=")
            value = self.expression()
            if not (statements and self.current.text == "}"):
                self.take(";")
            return Expr("store", target, (index, value, self.body(statements)))
        if statements:
            self.fail("let, for, or indexed assignment")
        return self.expression()

    def expression(self, minimum=1):
        lhs = self.atom()
        while self.accept("."):
            lhs = Expr("field", self.name(), (lhs,))
        while (prec := PREC.get(self.current.text, 0)) >= minimum:
            op = self.take()
            lhs = Expr("binary", op, (lhs, self.expression(prec + 1)))
        return lhs

    def match_expr(self, tok):
        parts = [self.expression()]
        patterns = []
        self.take("{")
        while self.current.text != "}":
            owner = self.name()
            self.take("::")
            variant = self.name()
            binding = None
            if self.accept("("):
                binding = self.name()
                self.take(")")
            patterns.append(Pattern(owner, variant, binding))
            self.take("=>")
            parts.append(self.block() if self.current.text == "{" else self.expression())
            if not self.accept(","):
                break
        self.take("}")
        return Expr("match", tok, tuple(parts), patterns=tuple(patterns))

    def atom(self):
        tok = self.current
        if self.accept("("):
            value = self.expression()
            self.take(")")
            return value
        if tok.text in ("true", "false"):
            return Expr("boolean", self.take())
        if self.accept("match"):
            return self.match_expr(tok)
        if self.accept("if"):
            condition = self.expression()
            yes = self.block()
            self.take("else")
            return Expr("if", tok, (condition, yes, self.block()))
        # Contextual words: an existing variable/function named parallel is legal.
        if tok.text == "parallel" and self.stream[self.index + 1].text == "reduce":
            self.take("parallel")
            self.take("reduce")
            source = self.name()
            self.take("using")
            batch = self.name()
            self.take("combine")
            merge = self.name()
            # Keep the abstract call to the batch available to the scalar prover.
            return Expr("parallel", batch, (Expr("variable", source),), (merge, tok))
        if self.accept("fold"):
            seq = self.expression()
            self.take("from")
            initial = self.expression()
            self.take("as")
            acc = self.name()
            self.take(",")
            item = self.name()
            return Expr("fold", tok, (seq, initial, self.block()), (acc, item))
        if tok.text in ("-", "i64") or re.fullmatch("[0-9]+", tok.text):
            return Expr("integer", self.integer())
        name = self.name()
        if name.text in self.buffers:
            if self.accept("["):
                subscript = self.expression()
                self.take("]")
                return Expr("load", name, (subscript,))
            if self.accept("."):
                self.take("length")
                return Expr("length", name)
        type_args = self.bracket_list(self.datatype)
        if self.accept("::"):
            variant = self.name()
            payload = ()
            if self.accept("("):
                payload = (self.expression(),)
                self.take(")")
            return Expr("variant", name, payload, (variant,), type_args=type_args)
        # Only a record starts with a field and a single colon after a brace.
        if (
            self.current.text == "{"
            and self.index + 2 < len(self.stream)
            and self.stream[self.index + 2].text == ":"
        ):
            self.take("{")
            labels, values = [], []
            while True:
                labels.append(self.name())
                self.take(":")
                values.append(self.expression())
                if not self.accept(",") or self.current.text == "}":
                    break
            self.take("}")
            return Expr("record", name, tuple(values), tuple(labels), type_args=type_args)
        if not self.accept("("):
            if type_args:
                self.fail("constructor or function call")
            return Expr("variable", name)
        args = []
        if self.current.text != ")":
            while True:
                args.append(self.expression())
                if not self.accept(","):
                    break
        self.take(")")
        return Expr("call", name, tuple(args), type_args=type_args)
