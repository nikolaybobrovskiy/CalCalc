"""AK0/0.3 lexer and two-pass LL(1) recursive-descent parser."""

from __future__ import annotations

import re

from ak03.ast import (
    BUILTIN_ADT_NAMES,
    BUILTIN_GENERIC_TYPES,
    BUILTIN_STRUCT_NAMES,
    DATA_PRIMS,
    LANGUAGE_V3,
    MAP_KEYS,
    PROFILES,
    SCALARS,
    VALID_AUTH_POLICIES,
    SERVICE_CAPS,
    VALID_CODECS,
    VALID_ENUM_JSON_OPTS,
    VALID_HTTP_METHODS,
    VALID_STRUCT_JSON_OPTS,
    Block,
    CapSpec,
    ColumnDecl,
    Diagnostic,
    EnumDecl,
    Expr,
    FnDecl,
    HandlerDecl,
    ImportDecl,
    MatchArm,
    ModuleAST,
    Param,
    Pattern,
    QueryDecl,
    QueryRet,
    RouteDecl,
    RouteParam,
    SchemaDecl,
    Stmt,
    StructDecl,
    StructField,
    TableDecl,
    Token,
    TypeRef,
    VariantDecl,
    VariantField,
)

# Hard reserved keywords (contextual header words like `body`, `auth`, `read`,
# `write`, `on`, `scope`, `sql`, `caps`, `pk`, `unique`, `triggers`, `profile`,
# `on_body_error` remain usable as ordinary variable/field/param identifiers).
KEYWORDS = frozenset(
    {
        "import",
        "struct",
        "enum",
        "export",
        "fn",
        "requires",
        "schema",
        "table",
        "query",
        "handler",
        "in",
        "transaction",
        "route",
        "let",
        "do",
        "if",
        "else",
        "match",
        "for",
        "fold",
        "rollback",
        "try_overflow",
        "true",
        "false",
    }
)

ROUTE_PARAM_RE = re.compile(r"\{([A-Za-z_][A-Za-z0-9_]*):([A-Za-z0-9_]+)\}")
VALID_ROUTE_CONSTRAINTS = ("int", "i64", "Uuid", "guid", "string")


class LexToken:
    __slots__ = ("kind", "text", "value", "offset", "end", "line", "column")

    def __init__(self, kind: str, text: str, value: object, offset: int, end: int, line: int, column: int):
        self.kind = kind
        self.text = text
        self.value = value
        self.offset = offset
        self.end = end
        self.line = line
        self.column = column

    def to_token(self) -> Token:
        return Token(self.text, self.offset, self.line, self.column)


def _decode_string(raw: str, tok: Token) -> str:
    out: list[str] = []
    i = 0
    n = len(raw)
    while i < n:
        ch = raw[i]
        if ch == "\\":
            i += 1
            if i >= n:
                raise Diagnostic("SYNTAX", "Unterminated escape sequence in string literal", tok, language=LANGUAGE_V3)
            esc = raw[i]
            if esc == '"':
                out.append('"')
            elif esc == "\\":
                out.append("\\")
            elif esc == "n":
                out.append("\n")
            elif esc == "r":
                out.append("\r")
            elif esc == "t":
                out.append("\t")
            else:
                raise Diagnostic("SYNTAX", f"Unsupported escape sequence '\\{esc}'", tok, language=LANGUAGE_V3)
        else:
            out.append(ch)
        i += 1
    return "".join(out)


def tokenize(source: str) -> list[LexToken]:
    tokens: list[LexToken] = []
    i = 0
    n = len(source)
    line = 1
    col = 1

    while i < n:
        ch = source[i]
        if ch in " \t\r":
            i += 1
            col += 1
            continue
        if ch == "\n":
            i += 1
            line += 1
            col = 1
            continue
        if ch == "/" and i + 1 < n and source[i + 1] == "/":
            start_i, start_line, start_col = i, line, col
            while i < n and source[i] != "\n":
                i += 1
                col += 1
            # Keep doc comments (///) as hidden? Actually skip comments during lexing; spans track start.
            continue

        start_i, start_line, start_col = i, line, col

        if source.startswith("/*", i):
            end = source.find("*/", i + 2)
            if end < 0:
                raise Diagnostic("SYNTAX", "Unterminated block comment", Token("/*", i, line, col), language=LANGUAGE_V3)
            comment = source[i:end + 2]
            line += comment.count("\n")
            col = len(comment) - comment.rfind("\n") if "\n" in comment else col + len(comment)
            i = end + 2
            continue

        # Triple-quoted string """..."""
        if source.startswith('"""', i):
            i += 3
            col += 3
            content_start = i
            while i < n and not source.startswith('"""', i):
                if source[i] == "\n":
                    line += 1
                    col = 1
                else:
                    col += 1
                i += 1
            if not source.startswith('"""', i):
                raise Diagnostic(
                    "SYNTAX",
                    "Unterminated triple-quoted string literal",
                    Token('"""', start_i, start_line, start_col),
                    language=LANGUAGE_V3,
                )
            # Handle 4 or 5 consecutive quotes (e.g. `..."Items""""` where content ends with `"`)
            while i + 3 < n and source[i + 3] == '"':
                i += 1
                col += 1
            content = source[content_start:i]
            i += 3
            col += 3
            tokens.append(LexToken("TRIPLE_STR", source[start_i:i], content, start_i, i, start_line, start_col))
            continue

        # Double-quoted string literal
        if ch == '"':
            i += 1
            col += 1
            content_start = i
            while i < n and source[i] != '"':
                if source[i] == "\n":
                    raise Diagnostic(
                        "SYNTAX",
                        "Unterminated string literal",
                        Token('"', start_i, start_line, start_col),
                        language=LANGUAGE_V3,
                    )
                if source[i] == "\\" and i + 1 < n:
                    i += 2
                    col += 2
                else:
                    i += 1
                    col += 1
            if i >= n:
                raise Diagnostic(
                    "SYNTAX",
                    "Unterminated string literal",
                    Token('"', start_i, start_line, start_col),
                    language=LANGUAGE_V3,
                )
            raw = source[content_start:i]
            i += 1
            col += 1
            val = _decode_string(raw, Token(source[start_i:i], start_i, start_line, start_col))
            tokens.append(LexToken("STR", source[start_i:i], val, start_i, i, start_line, start_col))
            continue

        # Multi-char operators
        two = source[i : i + 2]
        if two in ("::", "->", "=>", "==", "!=", "<=", ">=", "&&", "||"):
            i += 2
            col += 2
            tokens.append(LexToken("SYM", two, two, start_i, i, start_line, start_col))
            continue

        # Single-char punctuation / operators
        if ch in "(){}[],;:.+-*/%<>!@?=":
            i += 1
            col += 1
            tokens.append(LexToken("SYM", ch, ch, start_i, i, start_line, start_col))
            continue

        # Numbers: integer or decimal96 literal (digits ['.' digits] 'm')
        if ch.isdigit():
            while i < n and source[i].isdigit():
                i += 1
                col += 1
            is_dec = False
            if i < n and source[i] == "." and i + 1 < n and source[i + 1].isdigit():
                is_dec = True
                i += 1
                col += 1
                while i < n and source[i].isdigit():
                    i += 1
                    col += 1
            if i < n and source[i] == "m":
                is_dec = True
                i += 1
                col += 1
            elif is_dec:
                raise Diagnostic(
                    "SYNTAX",
                    "Decimal literal must end with 'm'",
                    Token(source[start_i:i], start_i, start_line, start_col),
                    language=LANGUAGE_V3,
                )
            text = source[start_i:i]
            if is_dec:
                tokens.append(LexToken("DEC", text, text, start_i, i, start_line, start_col))
            else:
                tokens.append(LexToken("INT", text, int(text), start_i, i, start_line, start_col))
            continue

        # Identifiers / keywords
        if ch.isalpha() or ch == "_":
            while i < n and (source[i].isalnum() or source[i] == "_"):
                i += 1
                col += 1
            text = source[start_i:i]
            tokens.append(LexToken("ID", text, text, start_i, i, start_line, start_col))
            continue

        raise Diagnostic(
            "SYNTAX",
            f"Unexpected character {ch!r}",
            Token(ch, start_i, start_line, start_col),
            language=LANGUAGE_V3,
        )

    tokens.append(LexToken("EOF", "", None, n, n, line, col))
    return tokens


def is_v3_source(source: str) -> bool:
    """True when the module explicitly begins with a `profile ...;` header (AK0/0.3).

    Only scans leading whitespace, comments, and the first header token so that
    lexical errors later in an AK0/0.3 file still produce AK0/0.3 diagnostics
    rather than falling back to the legacy 0.20/0.21 frontend.
    """
    trivia = r"(?:[ \t\r\n]|//[^\n]*(?:\n|$)|/\*[\s\S]*?\*/)*"
    return re.match(trivia + r"profile\b" + trivia + r"[^\W\d]", source) is not None


def _leading_doc_start(source: str, decl_offset: int) -> int:
    """Include contiguous preceding `///` doc-comment lines in declaration span."""
    pos = decl_offset
    while pos > 0:
        # Walk back to start of current line
        prev_nl = source.rfind("\n", 0, pos)
        if prev_nl < 0:
            break
        line_start = source.rfind("\n", 0, prev_nl) + 1
        line_text = source[line_start:prev_nl].strip()
        if line_text.startswith("///"):
            pos = line_start
        else:
            break
    return pos


def _extract_doc(source: str, start_offset: int, decl_offset: int) -> str:
    if start_offset >= decl_offset:
        return ""
    lines = []
    for raw in source[start_offset:decl_offset].splitlines():
        s = raw.strip()
        if s.startswith("///"):
            lines.append(s[3:].strip())
    return "\n".join(lines)


class ParserV3:
    def __init__(self, source: str):
        self.source = source
        self.tokens = tokenize(source)
        self.pos = 0
        self.module_names: set[str] = set()
        self.struct_names: set[str] = set(BUILTIN_STRUCT_NAMES)
        self.enum_names: set[str] = set(BUILTIN_ADT_NAMES)
        self.type_names: set[str] = set(BUILTIN_STRUCT_NAMES) | set(BUILTIN_ADT_NAMES)

    def peek(self, k: int = 0) -> LexToken:
        idx = self.pos + k
        if idx >= len(self.tokens):
            return self.tokens[-1]
        return self.tokens[idx]

    def at(self, text: str, k: int = 0) -> bool:
        tok = self.peek(k)
        return tok.kind != "EOF" and tok.text == text

    def at_kind(self, kind: str, k: int = 0) -> bool:
        return self.peek(k).kind == kind

    def bump(self) -> LexToken:
        tok = self.peek()
        if tok.kind != "EOF":
            self.pos += 1
        return tok

    def expect(self, text: str) -> LexToken:
        tok = self.peek()
        if tok.kind == "EOF" or tok.text != text:
            raise Diagnostic(
                "SYNTAX",
                f"Expected '{text}', found {tok.text or 'EOF'!r}",
                tok.to_token(),
                language=LANGUAGE_V3,
            )
        return self.bump()

    def expect_id(self, allow_keyword: bool = False) -> Token:
        tok = self.peek()
        if tok.kind != "ID":
            raise Diagnostic(
                "SYNTAX",
                f"Expected identifier, found {tok.text or 'EOF'!r}",
                tok.to_token(),
                language=LANGUAGE_V3,
            )
        if not allow_keyword and tok.text in KEYWORDS:
            raise Diagnostic(
                "SYNTAX",
                f"Unexpected keyword '{tok.text}' where identifier was expected",
                tok.to_token(),
                language=LANGUAGE_V3,
            )
        self.bump()
        return tok.to_token()

    def expect_str(self) -> tuple[str, Token]:
        tok = self.peek()
        if tok.kind != "STR":
            raise Diagnostic(
                "SYNTAX",
                f"Expected string literal, found {tok.text or 'EOF'!r}",
                tok.to_token(),
                language=LANGUAGE_V3,
            )
        self.bump()
        assert isinstance(tok.value, str)
        return tok.value, tok.to_token()

    # ------------------------------------------------------------------
    # Pass 1: Collect top-level import, struct, and enum names (brace-depth 0)
    # ------------------------------------------------------------------
    def _prescan_names(self) -> None:
        depth = 0
        i = 0
        toks = self.tokens
        n = len(toks)
        while i < n and toks[i].kind != "EOF":
            t = toks[i]
            if t.text in ("{", "(", "["):
                depth += 1
            elif t.text in ("}", ")", "]"):
                depth = max(0, depth - 1)
            elif depth == 0 and t.kind == "ID":
                if t.text == "import" and i + 1 < n and toks[i + 1].kind == "ID":
                    self.module_names.add(toks[i + 1].text)
                elif t.text == "struct" and i + 1 < n and toks[i + 1].kind == "ID":
                    name = toks[i + 1].text
                    self.struct_names.add(name)
                    self.type_names.add(name)
                elif t.text == "enum" and i + 1 < n and toks[i + 1].kind == "ID":
                    name = toks[i + 1].text
                    self.enum_names.add(name)
                    self.type_names.add(name)
            i += 1

    # ------------------------------------------------------------------
    # Pass 2: Full module parse
    # ------------------------------------------------------------------
    def parse_module(self) -> ModuleAST:
        self._prescan_names()

        profile = "core"
        if self.at("profile"):
            self.bump()
            p_tok = self.peek()
            if p_tok.kind != "ID" or p_tok.text not in PROFILES:
                raise Diagnostic(
                    "SYNTAX",
                    f"Expected profile ({', '.join(PROFILES)}), found {p_tok.text or 'EOF'!r}",
                    p_tok.to_token(),
                    language=LANGUAGE_V3,
                )
            profile = self.bump().text
            self.expect(";")

        imports: list[ImportDecl] = []
        while self.at("import"):
            start = self.peek().offset
            self.bump()
            mod_name = self.expect_id()
            end_tok = self.expect(";")
            imports.append(ImportDecl(mod_name, (start, end_tok.end)))

        structs: list[StructDecl] = []
        enums: list[EnumDecl] = []
        functions: list[FnDecl] = []
        schemas: list[SchemaDecl] = []
        queries: list[QueryDecl] = []
        handlers: list[HandlerDecl] = []
        routes: list[RouteDecl] = []
        decl_order: list[tuple[str, str, tuple[int, int]]] = []

        if self.at_kind("EOF"):
            raise Diagnostic(
                "SYNTAX", "Module must contain at least one declaration", self.peek().to_token(), language=LANGUAGE_V3
            )

        while not self.at_kind("EOF"):
            decl_start_raw = self.peek().offset
            decl_start = _leading_doc_start(self.source, decl_start_raw)
            doc = _extract_doc(self.source, decl_start, decl_start_raw)

            json_attrs: tuple[str, ...] = ()
            if self.at("@"):
                json_attrs = self._parse_type_json_attr()

            tok = self.peek()
            if tok.text == "struct":
                decl = self._parse_struct(json_attrs, decl_start, doc)
                structs.append(decl)
                decl_order.append(("struct", decl.name.text, decl.span))
            elif tok.text == "enum":
                decl = self._parse_enum(json_attrs, decl_start, doc)
                enums.append(decl)
                decl_order.append(("enum", decl.name.text, decl.span))
            elif json_attrs:
                raise Diagnostic(
                    "SYNTAX",
                    "@json attribute is only valid on struct or enum declarations",
                    tok.to_token(),
                    language=LANGUAGE_V3,
                )
            elif tok.text in ("export", "fn"):
                decl = self._parse_fn(decl_start, doc)
                functions.append(decl)
                decl_order.append(("fn", decl.name.text, decl.span))
            elif tok.text == "schema":
                decl = self._parse_schema(decl_start, doc)
                schemas.append(decl)
                decl_order.append(("schema", decl.name.text, decl.span))
            elif tok.text == "query":
                decl = self._parse_query(decl_start, doc)
                queries.append(decl)
                decl_order.append(("query", decl.name.text, decl.span))
            elif tok.text == "handler":
                decl = self._parse_handler(decl_start, doc)
                handlers.append(decl)
                decl_order.append(("handler", decl.name.text, decl.span))
            elif tok.text == "route":
                decl = self._parse_route(decl_start, doc)
                routes.append(decl)
                decl_order.append(("route", decl.name.text, decl.span))
            else:
                raise Diagnostic(
                    "SYNTAX",
                    f"Unexpected token {tok.text or 'EOF'!r} at top level",
                    tok.to_token(),
                    language=LANGUAGE_V3,
                )

        return ModuleAST(
            profile=profile,
            imports=tuple(imports),
            structs=tuple(structs),
            enums=tuple(enums),
            functions=tuple(functions),
            schemas=tuple(schemas),
            queries=tuple(queries),
            handlers=tuple(handlers),
            routes=tuple(routes),
            decl_order=tuple(decl_order),
            source=self.source,
        )

    def _parse_type_json_attr(self) -> tuple[str, ...]:
        self.expect("@")
        attr = self.expect_id()
        if attr.text != "json":
            raise Diagnostic("SYNTAX", f"Unknown attribute '@{attr.text}'", attr, language=LANGUAGE_V3)
        self.expect("(")
        opts: list[str] = []
        while True:
            opt = self.expect_id()
            opts.append(opt.text)
            if self.at(","):
                self.bump()
                if self.at(")"):
                    break
            else:
                break
        self.expect(")")
        return tuple(opts)

    def _parse_field_json_attr(self) -> tuple[str | None, str | None]:
        self.expect("@")
        attr = self.expect_id()
        if attr.text != "json":
            raise Diagnostic("SYNTAX", f"Unknown field attribute '@{attr.text}'", attr, language=LANGUAGE_V3)
        self.expect("(")
        wire_name = decode = None
        if self.peek().kind == "STR":
            wire_name, _ = self.expect_str()
        if wire_name is None or self.at(","):
            if wire_name is not None:
                self.bump()
            option = self.expect_id()
            if option.text not in ("int32", "default_false"):
                raise Diagnostic("SYNTAX", "Unknown JSON field option", option, language=LANGUAGE_V3)
            decode = option.text
        self.expect(")")
        return wire_name, decode

    def _parse_codec_attr(self) -> str:
        self.expect("@")
        attr = self.expect_id()
        if attr.text != "codec":
            raise Diagnostic("SYNTAX", f"Unknown attribute '@{attr.text}', expected '@codec'", attr, language=LANGUAGE_V3)
        self.expect("(")
        codec_tok = self.expect_id()
        if codec_tok.text not in VALID_CODECS:
            raise Diagnostic(
                "UNKNOWN_CODEC",
                f"Unknown SQLite codec '{codec_tok.text}' (valid: {', '.join(VALID_CODECS)})",
                codec_tok,
                language=LANGUAGE_V3,
            )
        self.expect(")")
        return codec_tok.text

    def _parse_type(self) -> TypeRef:
        tok = self.peek()
        if tok.kind != "ID":
            raise Diagnostic(
                "SYNTAX",
                f"Expected type name, found {tok.text or 'EOF'!r}",
                tok.to_token(),
                language=LANGUAGE_V3,
            )
        name_tok = self.bump()
        name = name_tok.text
        if self.at("."):
            self.bump()
            name += "." + self.expect_id().text
        elif name == "Decimal":
            name = "decimal96"
        if name in BUILTIN_GENERIC_TYPES:
            self.expect("<")
            if name == "Option":
                inner = self._parse_type()
                self.expect(">")
                return TypeRef("Option", (inner,), name_tok.to_token())
            if name == "List":
                inner = self._parse_type()
                self.expect(">")
                return TypeRef("List", (inner,), name_tok.to_token())
            if name == "Result":
                ok_t = self._parse_type()
                self.expect(",")
                err_t = self._parse_type()
                self.expect(">")
                return TypeRef("Result", (ok_t, err_t), name_tok.to_token())
            if name == "Map":
                key_t = self._parse_type()
                if key_t.name not in MAP_KEYS or key_t.args:
                    raise Diagnostic(
                        "INVALID_MAP_KEY",
                        f"Map key type must be one of {', '.join(MAP_KEYS)}, got '{key_t}'",
                        key_t.site or name_tok.to_token(),
                        language=LANGUAGE_V3,
                    )
                self.expect(",")
                val_t = self._parse_type()
                self.expect(">")
                return TypeRef("Map", (key_t, val_t), name_tok.to_token())
        if self.at("<"):
            raise Diagnostic(
                "GENERICS_UNSUPPORTED",
                f"User-defined generic types are not supported in AK0/0.3 ('{name}<...>')",
                name_tok.to_token(),
                language=LANGUAGE_V3,
            )
        return TypeRef(name, (), name_tok.to_token())

    def _parse_struct(self, json_attrs: tuple[str, ...], start: int, doc: str) -> StructDecl:
        for opt in json_attrs:
            if opt not in VALID_STRUCT_JSON_OPTS:
                raise Diagnostic(
                    "SYNTAX",
                    f"Invalid @json option '{opt}' on struct",
                    self.peek().to_token(),
                    language=LANGUAGE_V3,
                )
        self.expect("struct")
        name = self.expect_id()
        self.expect("{")
        fields: list[StructField] = []
        if self.at("}"):
            raise Diagnostic("SYNTAX", "Struct must declare at least one field", self.peek().to_token(), language=LANGUAGE_V3)
        while not self.at("}"):
            wire_name, decode = self._parse_field_json_attr() if self.at("@") else (None, None)
            fname = self.expect_id()
            self.expect(":")
            fty = self._parse_type()
            fields.append(StructField(fname, fty, wire_name, decode))
            if self.at(","):
                self.bump()
            else:
                break
        end_tok = self.expect("}")
        return StructDecl(name, tuple(fields), json_attrs, (start, end_tok.end), doc)

    def _parse_enum(self, json_attrs: tuple[str, ...], start: int, doc: str) -> EnumDecl:
        for opt in json_attrs:
            if opt not in VALID_ENUM_JSON_OPTS:
                raise Diagnostic(
                    "SYNTAX",
                    f"Invalid @json option '{opt}' on enum",
                    self.peek().to_token(),
                    language=LANGUAGE_V3,
                )
        self.expect("enum")
        name = self.expect_id()
        self.expect("{")
        variants: list[VariantDecl] = []
        if self.at("}"):
            raise Diagnostic("SYNTAX", "Enum must declare at least one variant", self.peek().to_token(), language=LANGUAGE_V3)
        while not self.at("}"):
            vname = self.expect_id()
            vfields: list[VariantField] = []
            if self.at("("):
                self.bump()
                while not self.at(")"):
                    fn_tok = self.expect_id()
                    self.expect(":")
                    fty = self._parse_type()
                    vfields.append(VariantField(fn_tok, fty))
                    if self.at(","):
                        self.bump()
                    else:
                        break
                self.expect(")")
            variants.append(VariantDecl(vname, tuple(vfields)))
            if self.at(","):
                self.bump()
            else:
                break
        end_tok = self.expect("}")
        return EnumDecl(name, tuple(variants), json_attrs, (start, end_tok.end), doc)

    def _parse_params(self, allow_codec: bool = False) -> tuple[Param, ...]:
        self.expect("(")
        params: list[Param] = []
        while not self.at(")"):
            codec = self._parse_codec_attr() if (allow_codec and self.at("@")) else None
            pname = self.expect_id()
            self.expect(":")
            pty = self._parse_type()
            params.append(Param(pname, pty, codec))
            if self.at(","):
                self.bump()
            else:
                break
        self.expect(")")
        return tuple(params)

    def _parse_fn(self, start: int, doc: str) -> FnDecl:
        exported = False
        if self.at("export"):
            self.bump()
            exported = True
        self.expect("fn")
        name = self.expect_id()
        params = self._parse_params()
        self.expect("->")
        ret_type = self._parse_type()
        requires: list[Expr] = []
        while self.at("requires"):
            self.bump()
            requires.append(self._parse_expr())
        body_open = self.peek().offset
        body = self._parse_block()
        end = self.tokens[self.pos - 1].end
        return FnDecl(name, exported, params, ret_type, tuple(requires), body, (start, end), (body_open, end), doc)

    def _parse_schema(self, start: int, doc: str) -> SchemaDecl:
        self.expect("schema")
        name = self.expect_id()
        self.expect("(")
        dialect_tok = self.expect_id()
        if dialect_tok.text != "sqlite":
            raise Diagnostic(
                "SYNTAX", f"Unsupported schema dialect '{dialect_tok.text}', expected 'sqlite'", dialect_tok, language=LANGUAGE_V3
            )
        self.expect(")")
        self.expect("{")
        tables: list[TableDecl] = []
        if self.at("}"):
            raise Diagnostic("SYNTAX", "Schema must declare at least one table", self.peek().to_token(), language=LANGUAGE_V3)
        while not self.at("}"):
            tables.append(self._parse_table())
        end_tok = self.expect("}")
        return SchemaDecl(name, "sqlite", tuple(tables), (start, end_tok.end), doc)

    def _parse_table(self) -> TableDecl:
        self.expect("table")
        tname = self.expect_id()
        self.expect("(")
        scope_tok = self.expect_id()
        identity: list[Token] = []
        if scope_tok.text == "shared":
            scope = "shared"
            tenant_col = None
        elif scope_tok.text == "tenant":
            scope = "tenant"
            self.expect(":")
            tenant_col = self.expect_id()
            if self.at(","):
                self.bump()
                self.expect("identity")
                self.expect("(")
                identity.append(self.expect_id())
                while self.at(","):
                    self.bump()
                    identity.append(self.expect_id())
                self.expect(")")
        else:
            raise Diagnostic(
                "SYNTAX",
                f"Expected table scope 'shared' or 'tenant: <col>', found '{scope_tok.text}'",
                scope_tok,
                language=LANGUAGE_V3,
            )
        self.expect(")")
        self.expect("{")
        columns: list[ColumnDecl] = []
        composite_pk: tuple[Token, ...] = ()
        triggers: tuple[Token, ...] = ()
        while not self.at("}"):
            if self.at("pk") and self.at("(", 1):
                self.bump()
                self.expect("(")
                pk_cols: list[Token] = []
                while not self.at(")"):
                    pk_cols.append(self.expect_id())
                    if self.at(","):
                        self.bump()
                    else:
                        break
                self.expect(")")
                composite_pk = tuple(pk_cols)
            elif self.at("triggers") and self.at("(", 1):
                self.bump()
                self.expect("(")
                trigs: list[Token] = []
                while not self.at(")"):
                    trigs.append(self.expect_id())
                    if self.at(","):
                        self.bump()
                    else:
                        break
                self.expect(")")
                triggers = tuple(trigs)
            else:
                cname = self.expect_id()
                self.expect(":")
                cty = self._parse_type()
                codec = self._parse_codec_attr() if self.at("@") else None
                is_pk = False
                is_unique = False
                while self.at("pk") or self.at("unique"):
                    if self.at("pk"):
                        self.bump()
                        is_pk = True
                    else:
                        self.bump()
                        is_unique = True
                columns.append(ColumnDecl(cname, cty, codec, is_pk, is_unique))
            if self.at(","):
                self.bump()
            else:
                break
        self.expect("}")
        return TableDecl(tname, scope, tenant_col, tuple(columns), composite_pk, triggers, tuple(identity))

    def _parse_query(self, start: int, doc: str) -> QueryDecl:
        self.expect("query")
        mode_tok = self.peek()
        if mode_tok.text not in ("read", "write"):
            raise Diagnostic("SYNTAX", "Expected 'read' or 'write' after 'query'", mode_tok.to_token(), language=LANGUAGE_V3)
        mode = self.bump().text
        name = self.expect_id()
        params = self._parse_params(allow_codec=True)
        self.expect("->")
        ret = self._parse_query_ret()
        self.expect("on")
        schema_name = self.expect_id()
        self.expect("(")
        tables: list[Token] = []
        while not self.at(")"):
            tables.append(self.expect_id())
            if self.at(","):
                self.bump()
            else:
                break
        self.expect(")")
        if not tables:
            raise Diagnostic("SYNTAX", "Query must list at least one table in on(...)", schema_name, language=LANGUAGE_V3)
        self.expect("scope")
        self.expect("(")
        scope_tok = self.expect_id()
        if scope_tok.text not in ("shared", "tenant", "key_conflict", "login", "admin", "session"):
            raise Diagnostic(
                "SYNTAX",
                f"Unknown query scope '{scope_tok.text}'",
                scope_tok,
                language=LANGUAGE_V3,
            )
        self.expect(")")
        self.expect("sql")
        sql_tok = self.peek()
        if sql_tok.kind != "TRIPLE_STR":
            raise Diagnostic(
                "SYNTAX", "Expected triple-quoted SQL literal '\"\"\"...\"\"\"'", sql_tok.to_token(), language=LANGUAGE_V3
            )
        self.bump()
        assert isinstance(sql_tok.value, str)
        return QueryDecl(
            mode=mode,
            name=name,
            params=params,
            ret=ret,
            schema_name=schema_name,
            tables=tuple(tables),
            scope=scope_tok.text,
            sql=sql_tok.value,
            sql_token=sql_tok.to_token(),
            span=(start, sql_tok.end),
            doc=doc,
        )

    def _parse_query_ret(self) -> QueryRet:
        tok = self.peek()
        if tok.text in ("one", "optional", "many"):
            kind = self.bump().text
            self.expect("<")
            inner = self._parse_type()
            self.expect(">")
            return QueryRet(kind, inner, tok.to_token())
        if tok.text in ("affected_rows", "unit"):
            kind = self.bump().text
            return QueryRet(kind, None, tok.to_token())
        raise Diagnostic(
            "SYNTAX",
            f"Expected query return kind (one<T>, optional<T>, many<T>, affected_rows, unit), found {tok.text!r}",
            tok.to_token(),
            language=LANGUAGE_V3,
        )

    def _parse_handler(self, start: int, doc: str) -> HandlerDecl:
        self.expect("handler")
        name = self.expect_id()
        params = self._parse_params()
        self.expect("->")
        ret_type = self._parse_type()
        in_tx: str | None = None
        if self.at("in"):
            self.bump()
            self.expect("transaction")
            self.expect("(")
            mode_tok = self.peek()
            if mode_tok.text not in ("read", "write"):
                raise Diagnostic(
                    "SYNTAX",
                    f"Expected 'read' or 'write' in 'in transaction(...)', found {mode_tok.text!r}",
                    mode_tok.to_token(),
                    language=LANGUAGE_V3,
                )
            in_tx = self.bump().text
            self.expect(")")
        self.expect("caps")
        self.expect("(")
        caps: list[CapSpec] = []
        while not self.at(")"):
            caps.append(self._parse_cap())
            if self.at(","):
                self.bump()
            else:
                break
        self.expect(")")
        body_open = self.peek().offset
        body = self._parse_block()
        end = self.tokens[self.pos - 1].end
        return HandlerDecl(name, params, ret_type, in_tx, tuple(caps), body, (start, end), (body_open, end), doc)

    def _parse_cap(self) -> CapSpec:
        first = self.expect_id(allow_keyword=True)
        self.expect(".")
        second = self.expect_id(allow_keyword=True)
        kind = f"{first.text}.{second.text}"
        if kind in ("auth.user", "clock.utc", "rand.uuid") or kind in SERVICE_CAPS:
            return CapSpec(kind, (), first)
        if kind in ("db.read", "db.write", "http.client"):
            self.expect("(")
            targets: list[Token] = []
            while not self.at(")"):
                targets.append(self.expect_id())
                if self.at(","):
                    self.bump()
                else:
                    break
            self.expect(")")
            if not targets:
                raise Diagnostic("SYNTAX", f"Capability '{kind}' requires at least one target", first, language=LANGUAGE_V3)
            return CapSpec(kind, tuple(targets), first)
        raise Diagnostic("SYNTAX", f"Unknown capability '{kind}'", first, language=LANGUAGE_V3)

    def _parse_route(self, start: int, doc: str) -> RouteDecl:
        self.expect("route")
        name = self.expect_id()
        method_tok = self.expect_id()
        if method_tok.text not in VALID_HTTP_METHODS:
            raise Diagnostic(
                "SYNTAX",
                f"Unsupported HTTP method '{method_tok.text}'",
                method_tok,
                language=LANGUAGE_V3,
            )
        path, path_tok = self.expect_str()
        if not path.startswith("/"):
            raise Diagnostic("ROUTE_INVALID_PATH", "Route path must start with '/'", path_tok, language=LANGUAGE_V3)
        path_params: list[RouteParam] = []
        for match in ROUTE_PARAM_RE.finditer(path):
            pname, constraint = match.group(1), match.group(2)
            if constraint not in VALID_ROUTE_CONSTRAINTS:
                raise Diagnostic(
                    "SYNTAX",
                    f"Unsupported route param constraint ':{constraint}' (valid: {', '.join(VALID_ROUTE_CONSTRAINTS)})",
                    path_tok,
                    language=LANGUAGE_V3,
                )
            path_params.append(RouteParam(pname, constraint))
        # Ensure no malformed braces remain outside matched {name:constraint}
        stripped = ROUTE_PARAM_RE.sub("", path)
        if "{" in stripped or "}" in stripped:
            raise Diagnostic(
                "ROUTE_INVALID_PATH",
                "Route path parameters must use typed '{name:int|i64|Uuid|guid|string}' syntax",
                path_tok,
                language=LANGUAGE_V3,
            )

        self.expect("auth")
        self.expect("(")
        auth_tok = self.expect_id()
        if auth_tok.text not in VALID_AUTH_POLICIES:
            raise Diagnostic(
                "SYNTAX",
                f"Expected auth policy in {VALID_AUTH_POLICIES}, got '{auth_tok.text}'",
                auth_tok,
                language=LANGUAGE_V3,
            )
        self.expect(")")

        trace_param = None
        if self.at("trace"):
            self.bump()
            self.expect("(")
            trace_param = self.expect_id()
            self.expect(")")

        on_path_error = None
        if self.at("on_path_error"):
            self.bump()
            self.expect("(")
            on_path_error = self.expect_id()
            self.expect(")")
        query_params = ()
        if self.at("query"):
            self.bump()
            query_params = self._parse_params()

        body_param: Token | None = None
        body_type: TypeRef | None = None
        on_body_error: Token | None = None
        if self.at("body"):
            self.bump()
            self.expect("(")
            body_param = self.expect_id()
            self.expect(":")
            body_type = self._parse_type()
            self.expect(")")
            if body_type.name != "Result":
                self.expect("on_body_error")
                self.expect("(")
                on_body_error = self.expect_id()
                self.expect(")")

        self.expect("->")
        target = self.expect_id()
        self.expect("(")
        args: list[Expr] = []
        while not self.at(")"):
            args.append(self._parse_expr())
            if self.at(","):
                self.bump()
            else:
                break
        end_tok = self.expect(")")
        return RouteDecl(
            name=name,
            method=method_tok.text,
            path=path,
            path_token=path_tok,
            path_params=tuple(path_params),
            query_params=query_params,
            trace_param=trace_param,
            on_path_error=on_path_error,
            auth=auth_tok.text,
            body_param=body_param,
            body_type=body_type,
            on_body_error=on_body_error,
            target_handler=target,
            target_args=tuple(args),
            span=(start, end_tok.end),
            doc=doc,
        )

    # ------------------------------------------------------------------
    # Blocks, Statements & Expressions
    # ------------------------------------------------------------------
    def _parse_block(self) -> Block:
        open_tok = self.expect("{")
        stmts: list[Stmt] = []
        while self.at("let") or self.at("do"):
            if self.at("let"):
                ltok = self.bump().to_token()
                name = self.expect_id()
                ty: TypeRef | None = None
                if self.at(":"):
                    self.bump()
                    ty = self._parse_type()
                self.expect("=")
                expr = self._parse_expr()
                self.expect(";")
                stmts.append(Stmt("let", ltok, name=name, ty=ty, expr=expr))
            elif self.at("do") and self.at("for", 1):
                dtok = self.bump().to_token()
                self.expect("for")
                ivar = self.expect_id()
                self.expect("in")
                iexpr = self._parse_expr()
                body = self._parse_block()
                self.expect(";")
                stmts.append(Stmt("do_for", dtok, iter_var=ivar, iter_expr=iexpr, body=body))
            else:
                dtok = self.bump().to_token()
                expr = self._parse_expr()
                self.expect(";")
                stmts.append(Stmt("do", dtok, expr=expr))
        tail = self._parse_expr()
        self.expect("}")
        return Block(tuple(stmts), tail, open_tok.to_token())

    def _parse_expr(self) -> Expr:
        return self._parse_or()

    def _parse_or(self) -> Expr:
        left = self._parse_and()
        while self.at("||"):
            op = self.bump()
            right = self._parse_and()
            left = Expr("binop", op.to_token(), op="||", args=(left, right))
        return left

    def _parse_and(self) -> Expr:
        left = self._parse_cmp()
        while self.at("&&"):
            op = self.bump()
            right = self._parse_cmp()
            left = Expr("binop", op.to_token(), op="&&", args=(left, right))
        return left

    def _parse_cmp(self) -> Expr:
        left = self._parse_sum()
        if self.peek().text in ("==", "!=", "<", "<=", ">", ">="):
            op = self.bump()
            right = self._parse_sum()
            return Expr("binop", op.to_token(), op=op.text, args=(left, right))
        return left

    def _parse_sum(self) -> Expr:
        left = self._parse_prod()
        while self.peek().text in ("+", "-"):
            op = self.bump()
            right = self._parse_prod()
            left = Expr("binop", op.to_token(), op=op.text, args=(left, right))
        return left

    def _parse_prod(self) -> Expr:
        left = self._parse_unary()
        while self.peek().text in ("*", "/", "%"):
            op = self.bump()
            right = self._parse_unary()
            left = Expr("binop", op.to_token(), op=op.text, args=(left, right))
        return left

    def _parse_unary(self) -> Expr:
        if self.peek().text in ("-", "!"):
            op = self.bump()
            inner = self._parse_unary()
            return Expr("unary", op.to_token(), op=op.text, args=(inner,))
        return self._parse_postfix()

    def _parse_postfix(self) -> Expr:
        expr = self._parse_atom()
        while True:
            if self.at("."):
                dot = self.bump()
                fname = self.expect_id()
                if self.at("("):
                    raise Diagnostic(
                        "SYNTAX",
                        "Instance methods are not supported in AK0/0.3 (only M.fn(...) on imported modules)",
                        fname,
                        language=LANGUAGE_V3,
                    )
                expr = Expr("field", dot.to_token(), args=(expr,), names=(fname,))
            elif self.at("?"):
                q = self.bump()
                expr = Expr("try_op", q.to_token(), args=(expr,))
            else:
                break
        return expr

    def _parse_atom(self) -> Expr:
        tok = self.peek()
        if tok.kind == "INT":
            self.bump()
            return Expr("int", tok.to_token(), value=tok.value)
        if tok.kind == "DEC":
            self.bump()
            return Expr("dec", tok.to_token(), value=tok.value)
        if tok.kind in ("STR", "TRIPLE_STR"):
            self.bump()
            return Expr("str", tok.to_token(), value=tok.value)
        if tok.text == "true":
            self.bump()
            return Expr("bool", tok.to_token(), value=True)
        if tok.text == "false":
            self.bump()
            return Expr("bool", tok.to_token(), value=False)
        if tok.text == "(" and self.at(")", 1):
            self.bump()
            self.bump()
            return Expr("unit", tok.to_token())
        if tok.text == "(":
            self.bump()
            inner = self._parse_expr()
            self.expect(")")
            return inner
        if tok.text == "[":
            open_tok = self.bump().to_token()
            elems: list[Expr] = []
            while not self.at("]"):
                elems.append(self._parse_expr())
                if self.at(","):
                    self.bump()
                else:
                    break
            self.expect("]")
            return Expr("list", open_tok, args=tuple(elems))
        if tok.text == "if":
            return self._parse_if()
        if tok.text == "match":
            return self._parse_match()
        if tok.text == "for":
            return self._parse_for()
        if tok.text == "transaction":
            return self._parse_tx()
        if tok.text == "rollback":
            rtok = self.bump().to_token()
            self.expect("(")
            inner = self._parse_expr()
            self.expect(")")
            return Expr("rollback", rtok, args=(inner,))
        if tok.text == "try_overflow":
            ttok = self.bump().to_token()
            first = self._parse_block()
            self.expect("else")
            second = self._parse_block()
            return Expr("try_overflow", ttok, blocks=(first, second))

        if tok.kind == "ID" and tok.text not in KEYWORDS:
            # Qualified module call: M.f(args...)
            qualified_literal = tok.text in self.module_names and self.at(".", 1) and self.at("{", 3)
            if tok.text in self.module_names and self.at(".", 1) and not qualified_literal:
                mod_tok = self.bump().to_token()
                self.expect(".")
                fn_tok = self.expect_id()
                args = self._parse_arg_list()
                return Expr("mod_call", fn_tok, names=(mod_tok, fn_tok), args=args)

            # Enum / ADT variant constructor: Type::Variant or Type::Variant(args...)
            if self.at("::", 1):
                ty_tok = self.bump().to_token()
                self.expect("::")
                var_tok = self.expect_id()
                args: tuple[Expr, ...] = ()
                if self.at("("):
                    args = self._parse_arg_list()
                return Expr("variant", var_tok, names=(ty_tok, var_tok), args=args)

            # Struct literal ONLY when resolved to a declared struct name (no `if exists { ... }` ambiguity!)
            if qualified_literal or (tok.text in self.struct_names and self.at("{", 1)):
                st_tok = self.bump().to_token()
                if qualified_literal:
                    self.expect(".")
                    st_tok = Token(st_tok.text + "." + self.expect_id().text, tok.offset, tok.line, tok.column)
                self.expect("{")
                flds: list[tuple[Token, Expr]] = []
                while not self.at("}"):
                    fn_tok = self.expect_id()
                    self.expect(":")
                    fval = self._parse_expr()
                    flds.append((fn_tok, fval))
                    if self.at(","):
                        self.bump()
                    else:
                        break
                self.expect("}")
                return Expr("struct_lit", st_tok, names=(st_tok,), fields=tuple(flds))

            # Direct call: f(args...)
            if self.at("(", 1):
                fn_tok = self.bump().to_token()
                args = self._parse_arg_list()
                return Expr("call", fn_tok, names=(fn_tok,), args=args)

            # Variable reference
            id_tok = self.bump().to_token()
            return Expr("var", id_tok, names=(id_tok,))

        raise Diagnostic(
            "SYNTAX",
            f"Unexpected token {tok.text or 'EOF'!r} in expression",
            tok.to_token(),
            language=LANGUAGE_V3,
        )

    def _parse_arg_list(self) -> tuple[Expr, ...]:
        self.expect("(")
        args: list[Expr] = []
        while not self.at(")"):
            args.append(self._parse_expr())
            if self.at(","):
                self.bump()
            else:
                break
        self.expect(")")
        return tuple(args)

    def _parse_if(self) -> Expr:
        itok = self.expect("if").to_token()
        cond = self._parse_expr()
        then_blk = self._parse_block()
        self.expect("else")
        if self.at("if"):
            else_if = self._parse_if()
            else_blk = Block((), else_if, else_if.token)
        else:
            else_blk = self._parse_block()
        return Expr("if", itok, args=(cond,), blocks=(then_blk, else_blk))

    def _parse_match(self) -> Expr:
        mtok = self.expect("match").to_token()
        scrutinee = self._parse_expr()
        self.expect("{")
        arms: list[MatchArm] = []
        if self.at("}"):
            raise Diagnostic("SYNTAX", "match must have at least one arm", mtok, language=LANGUAGE_V3)
        while not self.at("}"):
            pat = self._parse_pattern(is_top=True)
            self.expect("=>")
            body: Expr | Block = self._parse_block() if self.at("{") else self._parse_expr()
            arms.append(MatchArm(pat, body))
            if self.at(","):
                self.bump()
            else:
                break
        self.expect("}")
        return Expr("match", mtok, args=(scrutinee,), arms=tuple(arms))

    def _parse_pattern(self, *, is_top: bool) -> Pattern:
        tok = self.peek()
        if tok.text == "_":
            self.bump()
            return Pattern("wildcard", tok.to_token())
        if tok.text in ("true", "false"):
            self.bump()
            return Pattern("bool", tok.to_token(), value=(tok.text == "true"))
        if tok.kind == "INT":
            self.bump()
            return Pattern("int", tok.to_token(), value=int(tok.value))
        if tok.text == "-" and self.at_kind("INT", 1):
            minus = self.bump()
            num = self.bump()
            return Pattern("int", Token(f"-{num.text}", minus.offset, minus.line, minus.column), value=-int(num.value))
        if tok.kind == "STR":
            self.bump()
            return Pattern("string", tok.to_token(), value=tok.value)
        if tok.kind == "ID" and tok.text not in KEYWORDS:
            if self.at("::", 1):
                ty_tok = self.bump().to_token()
                self.expect("::")
                var_tok = self.expect_id()
                sub: list[Pattern] = []
                if self.at("("):
                    self.bump()
                    while not self.at(")"):
                        sub.append(self._parse_pattern(is_top=False))
                        if self.at(","):
                            self.bump()
                        else:
                            break
                    self.expect(")")
                return Pattern("variant", var_tok, type_name=ty_tok, variant_name=var_tok, args=tuple(sub))
            if is_top:
                raise Diagnostic(
                    "BARE_TOP_PATTERN",
                    f"Bare identifier '{tok.text}' is forbidden as a top-level match pattern (use '_' or 'Type::Variant')",
                    tok.to_token(),
                    language=LANGUAGE_V3,
                )
            id_tok = self.bump().to_token()
            return Pattern("bind", id_tok)
        raise Diagnostic(
            "SYNTAX",
            f"Unexpected token {tok.text or 'EOF'!r} in match pattern",
            tok.to_token(),
            language=LANGUAGE_V3,
        )

    def _parse_for(self) -> Expr:
        ftok = self.expect("for").to_token()
        ivar = self.expect_id()
        self.expect("in")
        iexpr = self._parse_expr()
        fold_var: Token | None = None
        args: list[Expr] = [iexpr]
        if self.at("fold"):
            self.bump()
            fold_var = self.expect_id()
            self.expect("=")
            init_expr = self._parse_expr()
            args.append(init_expr)
        body = self._parse_block()
        return Expr("for", ftok, args=tuple(args), iter_var=ivar, fold_var=fold_var, blocks=(body,))

    def _parse_tx(self) -> Expr:
        ttok = self.expect("transaction").to_token()
        self.expect("(")
        mode_tok = self.peek()
        if mode_tok.text not in ("read", "write"):
            raise Diagnostic(
                "SYNTAX",
                f"Expected 'read' or 'write' in transaction(...), found {mode_tok.text!r}",
                mode_tok.to_token(),
                language=LANGUAGE_V3,
            )
        mode = self.bump().text
        self.expect(")")
        body = self._parse_block()
        return Expr("transaction", ttok, tx_mode=mode, blocks=(body,))


def parse_module(source: str) -> ModuleAST:
    return ParserV3(source).parse_module()


def parse_block_fragment(body_text: str, *, struct_names: set[str] | None = None) -> Block:
    """Parse a standalone function/handler body (without outer braces) and reject trailing tokens."""
    wrapped = "{\n" + body_text.strip() + "\n}"
    p = ParserV3(wrapped)
    if struct_names:
        p.struct_names.update(struct_names)
    blk = p._parse_block()
    if p.peek().kind != "EOF":
        raise Diagnostic(
            "SYNTAX",
            f"Body proposal must contain a single block; unexpected trailing token {p.peek().text!r}",
            p.peek().to_token(),
            language=LANGUAGE_V3,
        )
    return blk
