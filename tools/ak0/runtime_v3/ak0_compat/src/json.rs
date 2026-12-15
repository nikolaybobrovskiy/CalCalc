//! Order-preserving, casing-preserving raw JSON engine with strict RFC 8259 parsing and typed codecs.
//!
//! Unlike `serde_json::Value` (which materializes objects into sorted `BTreeMap`s and converts numbers
//! via `f64`/deduplicated keys), `JsonValue` preserves exact source order, duplicate keys, original
//! property casing in error paths, and exact numeric tokens.

use std::collections::BTreeMap;
use std::sync::Arc;

use crate::types::{parse_stj_datetimeoffset_utc, Date, Instant, Uuid};

pub const DEFAULT_MAX_JSON_DEPTH: usize = 64;
pub const DEFAULT_MAX_JSON_NODES: usize = 100_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JsonErrorKind {
    Syntax,
    TypeMismatch,
    InvalidEnum,
    InvalidGuid,
    InvalidInstant,
    MissingRequired,
    DuplicateKey,
}

/// A borrowed stack on the parser/decoder call frames. Only errors render it.
pub enum JsonPath<'a> {
    Root,
    Field(&'a JsonPath<'a>, &'a str),
    Index(&'a JsonPath<'a>, usize),
}

impl JsonPath<'_> {
    fn render(&self, out: &mut String) {
        use std::fmt::Write;
        match self {
            Self::Root => out.push('$'),
            Self::Index(parent, index) => {
                parent.render(out);
                write!(out, "[{index}]").unwrap();
            }
            Self::Field(parent, key) => {
                parent.render(out);
                if matches!(
                    key.as_bytes().first(),
                    Some(b'a'..=b'z' | b'A'..=b'Z' | b'_')
                ) && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                {
                    out.push('.');
                    out.push_str(key);
                } else {
                    out.push('[');
                    write_json_string(key, out);
                    out.push(']');
                }
            }
        }
    }
}

impl From<&JsonPath<'_>> for String {
    fn from(path: &JsonPath<'_>) -> Self {
        let mut out = String::new();
        path.render(&mut out);
        out
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsonError {
    pub path: String,
    pub kind: JsonErrorKind,
}

impl JsonError {
    pub fn new(path: impl Into<String>, kind: JsonErrorKind) -> Self {
        Self {
            path: path.into(),
            kind,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BodyDecodeError {
    NullBody,
    Malformed(JsonError),
}

/// Immutable parsed raw JSON fragment preserving exact property order, duplicate keys,
/// original casing, and unlossy numeric text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JsonRawNode {
    Null,
    Bool(bool),
    Number(String),
    String(String),
    Array(Vec<JsonRawNode>),
    Object(Vec<(String, JsonRawNode)>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsonValue(pub Arc<JsonRawNode>);

impl JsonValue {
    pub fn from_node(node: JsonRawNode) -> Self {
        Self(Arc::new(node))
    }

    pub fn node(&self) -> &JsonRawNode {
        &self.0
    }
}

pub fn json_is_object(v: &JsonValue) -> bool {
    matches!(v.node(), JsonRawNode::Object(_))
}

/// Returns the FIRST property matching `key` ASCII case-insensitively.
pub fn json_get_ci_first(v: &JsonValue, key: &str) -> Option<JsonValue> {
    if let JsonRawNode::Object(entries) = v.node() {
        for (k, val) in entries {
            if k.eq_ignore_ascii_case(key) {
                return Some(JsonValue::from_node(val.clone()));
            }
        }
    }
    None
}

pub fn json_as_string(v: &JsonValue) -> Option<String> {
    if let JsonRawNode::String(s) = v.node() {
        Some(s.clone())
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// Strict RFC 8259 Linear-Time Recursive-Descent Parser (bounded depth & node count)
// ---------------------------------------------------------------------------

struct RawParser<'a> {
    input: &'a str,
    bytes: &'a [u8],
    pos: usize,
    max_depth: usize,
    max_nodes: usize,
    nodes: usize,
}

impl<'a> RawParser<'a> {
    fn new(input: &'a str, max_depth: usize, max_nodes: usize) -> Self {
        let b = input.as_bytes();
        // Skip optional UTF-8 BOM (3 valid UTF-8 bytes)
        let pos = if b.starts_with(&[0xEF, 0xBB, 0xBF]) {
            3
        } else {
            0
        };
        Self {
            input,
            bytes: b,
            pos,
            max_depth,
            max_nodes,
            nodes: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len()
            && matches!(self.bytes[self.pos], b' ' | b'\t' | b'\r' | b'\n')
        {
            self.pos += 1;
        }
    }

    fn parse_root(&mut self) -> Result<JsonRawNode, JsonError> {
        self.skip_ws();
        if self.pos >= self.bytes.len() {
            return Err(JsonError::new("$", JsonErrorKind::Syntax));
        }
        let node = self.parse_value(&JsonPath::Root, 0)?;
        self.skip_ws();
        if self.pos != self.bytes.len() {
            return Err(JsonError::new("$", JsonErrorKind::Syntax));
        }
        Ok(node)
    }

    fn parse_value(&mut self, path: &JsonPath<'_>, depth: usize) -> Result<JsonRawNode, JsonError> {
        if depth > self.max_depth {
            return Err(JsonError::new(path, JsonErrorKind::Syntax));
        }
        self.nodes += 1;
        if self.nodes > self.max_nodes {
            return Err(JsonError::new(path, JsonErrorKind::Syntax));
        }
        self.skip_ws();
        if self.pos >= self.bytes.len() {
            return Err(JsonError::new(path, JsonErrorKind::Syntax));
        }
        match self.bytes[self.pos] {
            b'n' => {
                if self.bytes[self.pos..].starts_with(b"null") {
                    self.pos += 4;
                    Ok(JsonRawNode::Null)
                } else {
                    Err(JsonError::new(path, JsonErrorKind::Syntax))
                }
            }
            b't' => {
                if self.bytes[self.pos..].starts_with(b"true") {
                    self.pos += 4;
                    Ok(JsonRawNode::Bool(true))
                } else {
                    Err(JsonError::new(path, JsonErrorKind::Syntax))
                }
            }
            b'f' => {
                if self.bytes[self.pos..].starts_with(b"false") {
                    self.pos += 5;
                    Ok(JsonRawNode::Bool(false))
                } else {
                    Err(JsonError::new(path, JsonErrorKind::Syntax))
                }
            }
            b'"' => self.parse_string(path).map(JsonRawNode::String),
            b'[' => self.parse_array(path, depth + 1),
            b'{' => self.parse_object(path, depth + 1),
            b'-' | b'0'..=b'9' => self.parse_number(path),
            _ => Err(JsonError::new(path, JsonErrorKind::Syntax)),
        }
    }

    fn parse_string(&mut self, path: &JsonPath<'_>) -> Result<String, JsonError> {
        if self.pos >= self.bytes.len() || self.bytes[self.pos] != b'"' {
            return Err(JsonError::new(path, JsonErrorKind::Syntax));
        }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            // Scan maximal unescaped UTF-8 run in O(1) slice copy (self.input is already valid UTF-8)
            let run_start = self.pos;
            while self.pos < self.bytes.len() {
                let b = self.bytes[self.pos];
                if b == b'"' || b == b'\\' || b < 0x20 {
                    break;
                }
                self.pos += 1;
            }
            if self.pos > run_start {
                // Both run_start and self.pos sit on ASCII boundaries (< 0x80), so slice is guaranteed char-boundary aligned.
                out.push_str(&self.input[run_start..self.pos]);
            }
            if self.pos >= self.bytes.len() {
                return Err(JsonError::new(path, JsonErrorKind::Syntax));
            }
            let b = self.bytes[self.pos];
            if b == b'"' {
                self.pos += 1;
                return Ok(out);
            }
            if b < 0x20 {
                return Err(JsonError::new(path, JsonErrorKind::Syntax));
            }
            // Escape sequence
            self.pos += 1;
            if self.pos >= self.bytes.len() {
                return Err(JsonError::new(path, JsonErrorKind::Syntax));
            }
            let esc = self.bytes[self.pos];
            self.pos += 1;
            match esc {
                b'"' => out.push('"'),
                b'\\' => out.push('\\'),
                b'/' => out.push('/'),
                b'b' => out.push('\u{0008}'),
                b'f' => out.push('\u{000C}'),
                b'n' => out.push('\n'),
                b'r' => out.push('\r'),
                b't' => out.push('\t'),
                b'u' => {
                    let code = self.parse_hex4(path)?;
                    if (0xD800..=0xDBFF).contains(&code) {
                        // High surrogate must be followed by \uXXXX low surrogate
                        if self.pos + 2 > self.bytes.len()
                            || self.bytes[self.pos] != b'\\'
                            || self.bytes[self.pos + 1] != b'u'
                        {
                            return Err(JsonError::new(path, JsonErrorKind::Syntax));
                        }
                        self.pos += 2;
                        let low = self.parse_hex4(path)?;
                        if !(0xDC00..=0xDFFF).contains(&low) {
                            return Err(JsonError::new(path, JsonErrorKind::Syntax));
                        }
                        let cp = 0x10000 + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                        out.push(
                            char::from_u32(cp)
                                .ok_or_else(|| JsonError::new(path, JsonErrorKind::Syntax))?,
                        );
                    } else if (0xDC00..=0xDFFF).contains(&code) {
                        return Err(JsonError::new(path, JsonErrorKind::Syntax));
                    } else {
                        out.push(
                            char::from_u32(code as u32)
                                .ok_or_else(|| JsonError::new(path, JsonErrorKind::Syntax))?,
                        );
                    }
                }
                _ => return Err(JsonError::new(path, JsonErrorKind::Syntax)),
            }
        }
        Err(JsonError::new(path, JsonErrorKind::Syntax))
    }

    fn parse_hex4(&mut self, path: &JsonPath<'_>) -> Result<u16, JsonError> {
        if self.pos + 4 > self.bytes.len() {
            return Err(JsonError::new(path, JsonErrorKind::Syntax));
        }
        let slice = &self.bytes[self.pos..self.pos + 4];
        if !slice.iter().all(|b| b.is_ascii_hexdigit()) {
            return Err(JsonError::new(path, JsonErrorKind::Syntax));
        }
        let s = &self.input[self.pos..self.pos + 4];
        let v =
            u16::from_str_radix(s, 16).map_err(|_| JsonError::new(path, JsonErrorKind::Syntax))?;
        self.pos += 4;
        Ok(v)
    }

    fn parse_number(&mut self, path: &JsonPath<'_>) -> Result<JsonRawNode, JsonError> {
        let start = self.pos;
        if self.bytes[self.pos] == b'-' {
            self.pos += 1;
            if self.pos >= self.bytes.len() {
                return Err(JsonError::new(path, JsonErrorKind::Syntax));
            }
        }
        match self.bytes[self.pos] {
            b'0' => self.pos += 1,
            b'1'..=b'9' => {
                self.pos += 1;
                while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_digit() {
                    self.pos += 1;
                }
            }
            _ => return Err(JsonError::new(path, JsonErrorKind::Syntax)),
        }
        if self.pos < self.bytes.len() && self.bytes[self.pos] == b'.' {
            self.pos += 1;
            if self.pos >= self.bytes.len() || !self.bytes[self.pos].is_ascii_digit() {
                return Err(JsonError::new(path, JsonErrorKind::Syntax));
            }
            while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_digit() {
                self.pos += 1;
            }
        }
        if self.pos < self.bytes.len() && matches!(self.bytes[self.pos], b'e' | b'E') {
            self.pos += 1;
            if self.pos < self.bytes.len() && matches!(self.bytes[self.pos], b'+' | b'-') {
                self.pos += 1;
            }
            if self.pos >= self.bytes.len() || !self.bytes[self.pos].is_ascii_digit() {
                return Err(JsonError::new(path, JsonErrorKind::Syntax));
            }
            while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_digit() {
                self.pos += 1;
            }
        }
        Ok(JsonRawNode::Number(self.input[start..self.pos].to_string()))
    }

    fn parse_array(&mut self, path: &JsonPath<'_>, depth: usize) -> Result<JsonRawNode, JsonError> {
        if depth > self.max_depth {
            return Err(JsonError::new(path, JsonErrorKind::Syntax));
        }
        self.pos += 1; // '['
        self.skip_ws();
        let mut items = Vec::new();
        if self.pos < self.bytes.len() && self.bytes[self.pos] == b']' {
            self.pos += 1;
            return Ok(JsonRawNode::Array(items));
        }
        loop {
            let item_path = JsonPath::Index(path, items.len());
            items.push(self.parse_value(&item_path, depth)?);
            self.skip_ws();
            if self.pos >= self.bytes.len() {
                return Err(JsonError::new(&item_path, JsonErrorKind::Syntax));
            }
            match self.bytes[self.pos] {
                b',' => {
                    self.pos += 1;
                    self.skip_ws();
                }
                b']' => {
                    self.pos += 1;
                    return Ok(JsonRawNode::Array(items));
                }
                _ => return Err(JsonError::new(path, JsonErrorKind::Syntax)),
            }
        }
    }

    fn parse_object(
        &mut self,
        path: &JsonPath<'_>,
        depth: usize,
    ) -> Result<JsonRawNode, JsonError> {
        if depth > self.max_depth {
            return Err(JsonError::new(path, JsonErrorKind::Syntax));
        }
        self.pos += 1; // '{'
        self.skip_ws();
        let mut entries = Vec::new();
        if self.pos < self.bytes.len() && self.bytes[self.pos] == b'}' {
            self.pos += 1;
            return Ok(JsonRawNode::Object(entries));
        }
        loop {
            self.skip_ws();
            let key = self.parse_string(path)?;
            self.skip_ws();
            if self.pos >= self.bytes.len() || self.bytes[self.pos] != b':' {
                return Err(JsonError::new(path, JsonErrorKind::Syntax));
            }
            self.pos += 1;
            let field_path = JsonPath::Field(path, &key);
            let val = self.parse_value(&field_path, depth)?;
            self.skip_ws();
            if self.pos >= self.bytes.len() {
                return Err(JsonError::new(&field_path, JsonErrorKind::Syntax));
            }
            entries.push((key, val));
            match self.bytes[self.pos] {
                b',' => {
                    self.pos += 1;
                    self.skip_ws();
                }
                b'}' => {
                    self.pos += 1;
                    return Ok(JsonRawNode::Object(entries));
                }
                _ => return Err(JsonError::new(path, JsonErrorKind::Syntax)),
            }
        }
    }
}

pub fn parse_raw_json(text: &str) -> Result<JsonRawNode, JsonError> {
    RawParser::new(text, DEFAULT_MAX_JSON_DEPTH, DEFAULT_MAX_JSON_NODES).parse_root()
}

pub fn parse_raw_json_with_limits(
    text: &str,
    max_depth: usize,
    max_nodes: usize,
) -> Result<JsonRawNode, JsonError> {
    RawParser::new(text, max_depth, max_nodes).parse_root()
}

// ---------------------------------------------------------------------------
// Traits: StjDecode / StjEncode
// ---------------------------------------------------------------------------

pub trait StjDecode: Sized {
    fn stj_decode(node: &JsonRawNode, path: &JsonPath<'_>) -> Result<Self, JsonError>;
}

pub trait StjEncode {
    fn stj_encode(&self, out: &mut String);
}

pub fn write_json_string(s: &str, out: &mut String) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{0008}' => out.push_str("\\b"),
            '\u{000C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            // Relaxed web JSON: retain ordinary BMP text, escape controls,
            // non-ASCII separators, private-use code units and surrogate pairs.
            c if c.is_control()
                || (c != ' ' && c.is_whitespace())
                || c.len_utf16() == 2
                || ('\u{e000}'..='\u{f8ff}').contains(&c) =>
            {
                use std::fmt::Write;
                for unit in c.encode_utf16(&mut [0; 2]) {
                    write!(out, "\\u{unit:04X}").unwrap();
                }
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

impl StjDecode for JsonValue {
    fn stj_decode(node: &JsonRawNode, _path: &JsonPath<'_>) -> Result<Self, JsonError> {
        Ok(JsonValue::from_node(node.clone()))
    }
}

impl StjEncode for JsonValue {
    fn stj_encode(&self, out: &mut String) {
        encode_raw_node(self.node(), out);
    }
}

fn encode_raw_node(node: &JsonRawNode, out: &mut String) {
    match node {
        JsonRawNode::Null => out.push_str("null"),
        JsonRawNode::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        JsonRawNode::Number(n) => out.push_str(n),
        JsonRawNode::String(s) => write_json_string(s, out),
        JsonRawNode::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                encode_raw_node(item, out);
            }
            out.push(']');
        }
        JsonRawNode::Object(entries) => {
            out.push('{');
            for (i, (k, v)) in entries.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_json_string(k, out);
                out.push(':');
                encode_raw_node(v, out);
            }
            out.push('}');
        }
    }
}

impl StjDecode for bool {
    fn stj_decode(node: &JsonRawNode, path: &JsonPath<'_>) -> Result<Self, JsonError> {
        match node {
            JsonRawNode::Bool(b) => Ok(*b),
            _ => Err(JsonError::new(path, JsonErrorKind::TypeMismatch)),
        }
    }
}

impl StjEncode for bool {
    fn stj_encode(&self, out: &mut String) {
        out.push_str(if *self { "true" } else { "false" });
    }
}

impl StjDecode for crate::decimal96::Dec96 {
    fn stj_decode(node: &JsonRawNode, path: &JsonPath<'_>) -> Result<Self, JsonError> {
        if let JsonRawNode::Number(text) = node {
            if let Some(value) = crate::decimal_text::parse(text, true) {
                return Ok(value);
            }
        }
        Err(JsonError::new(path, JsonErrorKind::TypeMismatch))
    }
}

impl StjEncode for crate::decimal96::Dec96 {
    fn stj_encode(&self, out: &mut String) {
        out.push_str(&crate::decimal_text::format(*self));
    }
}

/// Opt-in web number binding, used only for numeric DTO fields. Keep the
/// original path, integer width and decimal precision; never parse via f64.
pub fn decode_number<T: StjDecode>(
    node: &JsonRawNode,
    path: &JsonPath<'_>,
) -> Result<T, JsonError> {
    let JsonRawNode::String(text) = node else {
        return T::stj_decode(node, path);
    };
    let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
    let (mantissa, exponent) =
        unsigned.split_at(unsigned.find(['e', 'E']).unwrap_or(unsigned.len()));
    if !mantissa.bytes().any(|b| b.is_ascii_digit())
        || !mantissa.bytes().all(|b| b.is_ascii_digit() || b == b'.')
    {
        return Err(JsonError::new(path, JsonErrorKind::TypeMismatch));
    }
    let mut n = String::new();
    if text.starts_with('-') {
        n.push('-');
    }
    if mantissa.starts_with('.') {
        n.push('0');
    }
    n.push_str(mantissa);
    if mantissa.ends_with('.') {
        n.push('0');
    }
    n.push_str(exponent);
    T::stj_decode(&JsonRawNode::Number(n), path)
}

#[test]
fn quoted_numbers_are_opt_in() {
    use crate::decimal96::Dec96;
    let path = JsonPath::Field(&JsonPath::Root, "Qty");
    let quoted = |s: &str| JsonRawNode::String(s.into());
    assert!(i32::stj_decode(&quoted("1"), &path).is_err());
    assert_eq!(
        decode_number::<Option<i32>>(&quoted("+01"), &path),
        Ok(Some(1))
    );
    for (s, expected) in [("-.1", "-0.1"), ("1.e1", "10"), ("1.20", "1.20")] {
        let value = decode_number::<Dec96>(&quoted(s), &path).unwrap();
        assert_eq!(crate::decimal_to_string(value), expected);
        assert!(decode_number::<i64>(&quoted(s), &path).is_err());
    }
    for s in [".", "+-1", "1e", " 1", "1,2", "1e9999", "NaN"] {
        assert_eq!(
            decode_number::<Dec96>(&quoted(s), &path).unwrap_err().path,
            "$.Qty"
        );
    }
}

impl StjDecode for i32 {
    fn stj_decode(node: &JsonRawNode, path: &JsonPath<'_>) -> Result<Self, JsonError> {
        i32::try_from(i64::stj_decode(node, path)?)
            .map_err(|_| JsonError::new(path, JsonErrorKind::TypeMismatch))
    }
}

#[test]
fn int32_wire_bounds() {
    assert_eq!(json_parse::<i32>("-2147483648").unwrap(), i32::MIN);
    assert_eq!(json_parse::<Option<i32>>("null").unwrap(), None);
    for text in ["2147483648", "-2147483649", "1e0", "1.0", "\"1\""] {
        assert!(json_parse::<i32>(text).is_err());
    }
}

impl StjDecode for i64 {
    fn stj_decode(node: &JsonRawNode, path: &JsonPath<'_>) -> Result<Self, JsonError> {
        match node {
            JsonRawNode::Number(n) => n
                .parse::<i64>()
                .map_err(|_| JsonError::new(path, JsonErrorKind::TypeMismatch)),
            _ => Err(JsonError::new(path, JsonErrorKind::TypeMismatch)),
        }
    }
}

impl StjEncode for i64 {
    fn stj_encode(&self, out: &mut String) {
        out.push_str(&self.to_string());
    }
}

impl StjDecode for String {
    fn stj_decode(node: &JsonRawNode, path: &JsonPath<'_>) -> Result<Self, JsonError> {
        match node {
            JsonRawNode::String(s) => Ok(s.clone()),
            _ => Err(JsonError::new(path, JsonErrorKind::TypeMismatch)),
        }
    }
}

impl StjEncode for String {
    fn stj_encode(&self, out: &mut String) {
        write_json_string(self, out);
    }
}

impl StjDecode for Uuid {
    fn stj_decode(node: &JsonRawNode, path: &JsonPath<'_>) -> Result<Self, JsonError> {
        match node {
            JsonRawNode::String(s) => {
                Uuid::parse_d(s).ok_or_else(|| JsonError::new(path, JsonErrorKind::InvalidGuid))
            }
            _ => Err(JsonError::new(path, JsonErrorKind::TypeMismatch)),
        }
    }
}

impl StjEncode for Uuid {
    fn stj_encode(&self, out: &mut String) {
        write_json_string(&self.format_lower_d(), out);
    }
}

impl StjDecode for Date {
    fn stj_decode(node: &JsonRawNode, path: &JsonPath<'_>) -> Result<Self, JsonError> {
        match node {
            JsonRawNode::String(s) => {
                Date::parse_iso(s).ok_or_else(|| JsonError::new(path, JsonErrorKind::TypeMismatch))
            }
            _ => Err(JsonError::new(path, JsonErrorKind::TypeMismatch)),
        }
    }
}

impl StjEncode for Date {
    fn stj_encode(&self, out: &mut String) {
        write_json_string(&self.format_iso(), out);
    }
}

impl StjDecode for Instant {
    fn stj_decode(node: &JsonRawNode, path: &JsonPath<'_>) -> Result<Self, JsonError> {
        match node {
            JsonRawNode::String(s) => parse_stj_datetimeoffset_utc(s)
                .ok_or_else(|| JsonError::new(path, JsonErrorKind::InvalidInstant)),
            _ => Err(JsonError::new(path, JsonErrorKind::TypeMismatch)),
        }
    }
}

impl StjEncode for Instant {
    fn stj_encode(&self, out: &mut String) {
        write_json_string(&self.format_rfc3339_utc(), out);
    }
}

impl<T: StjDecode> StjDecode for Option<T> {
    fn stj_decode(node: &JsonRawNode, path: &JsonPath<'_>) -> Result<Self, JsonError> {
        match node {
            JsonRawNode::Null => Ok(None),
            other => T::stj_decode(other, path).map(Some),
        }
    }
}

impl<T: StjEncode> StjEncode for Option<T> {
    fn stj_encode(&self, out: &mut String) {
        match self {
            None => out.push_str("null"),
            Some(v) => v.stj_encode(out),
        }
    }
}

impl<T: StjDecode> StjDecode for Vec<T> {
    fn stj_decode(node: &JsonRawNode, path: &JsonPath<'_>) -> Result<Self, JsonError> {
        match node {
            JsonRawNode::Array(items) => {
                let mut out = Vec::with_capacity(items.len());
                for (i, item) in items.iter().enumerate() {
                    let item_path = JsonPath::Index(path, i);
                    out.push(T::stj_decode(item, &item_path)?);
                }
                Ok(out)
            }
            _ => Err(JsonError::new(path, JsonErrorKind::TypeMismatch)),
        }
    }
}

impl<T: StjEncode> StjEncode for Vec<T> {
    fn stj_encode(&self, out: &mut String) {
        out.push('[');
        for (i, item) in self.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            item.stj_encode(out);
        }
        out.push(']');
    }
}

impl<V: StjDecode> StjDecode for BTreeMap<String, V> {
    fn stj_decode(node: &JsonRawNode, path: &JsonPath<'_>) -> Result<Self, JsonError> {
        match node {
            JsonRawNode::Object(entries) => {
                let mut out = BTreeMap::new();
                for (k, v) in entries {
                    let fpath = JsonPath::Field(path, k);
                    out.insert(k.clone(), V::stj_decode(v, &fpath)?);
                }
                Ok(out)
            }
            _ => Err(JsonError::new(path, JsonErrorKind::TypeMismatch)),
        }
    }
}

impl<V: StjEncode> StjEncode for BTreeMap<String, V> {
    fn stj_encode(&self, out: &mut String) {
        out.push('{');
        for (i, (k, v)) in self.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            write_json_string(k, out);
            out.push(':');
            v.stj_encode(out);
        }
        out.push('}');
    }
}

pub fn json_decode<T: StjDecode>(v: &JsonValue) -> Result<T, JsonError> {
    T::stj_decode(v.node(), &JsonPath::Root)
}

pub fn json_parse<T: StjDecode>(text: &str) -> Result<T, JsonError> {
    let node = parse_raw_json(text)?;
    T::stj_decode(&node, &JsonPath::Root)
}

pub fn json_encode<T: StjEncode>(val: &T) -> String {
    let mut out = String::new();
    val.stj_encode(&mut out);
    out
}

/// Decodes a top-level HTTP request body distinguishing literal JSON `null` (`NullBody`)
/// from empty, malformed, or wrong-type JSON (`Malformed(JsonError)`).
pub fn decode_body_json<T: StjDecode>(bytes: &[u8]) -> Result<T, BodyDecodeError> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| BodyDecodeError::Malformed(JsonError::new("$", JsonErrorKind::Syntax)))?;
    let node = parse_raw_json(text).map_err(BodyDecodeError::Malformed)?;
    if matches!(node, JsonRawNode::Null) {
        return Err(BodyDecodeError::NullBody);
    }
    T::stj_decode(&node, &JsonPath::Root).map_err(BodyDecodeError::Malformed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_property_order_duplicates_and_original_casing_in_paths() {
        let raw = parse_raw_json(r#"{"Nested":{"FLAG":"bad"},"itemId":"first","ITEMID":"second"}"#)
            .unwrap();
        let jv = JsonValue::from_node(raw);
        assert!(json_is_object(&jv));
        let first = json_get_ci_first(&jv, "itemId").unwrap();
        assert_eq!(json_as_string(&first).as_deref(), Some("first"));
    }

    #[test]
    fn large_array_under_long_key() {
        let key = "a".repeat(128 * 1024);
        let text = format!(r#"{{"{key}":[{}0]}}"#, "1,".repeat(80_000));
        let map: BTreeMap<String, Vec<i64>> = json_parse(&text).unwrap();
        assert_eq!(map[&key].len(), 80_001);
    }

    #[test]
    fn special_wire_names_are_unambiguous() {
        type Flat = BTreeMap<String, i64>;
        type Nested = BTreeMap<String, Flat>;
        assert_eq!(
            json_parse::<Flat>(r#"{"a.b":false}"#).unwrap_err().path,
            r#"$["a.b"]"#
        );
        assert_eq!(
            json_parse::<Nested>(r#"{"a":{"b":false}}"#)
                .unwrap_err()
                .path,
            "$.a.b"
        );
        assert_eq!(
            parse_raw_json(r#"{"a[\"\\ ]":[?]}"#).unwrap_err().path,
            r#"$["a[\"\\ ]"][0]"#
        );
    }

    #[test]
    fn typed_duplicates_decode_in_order_before_replacement() {
        type Fields = BTreeMap<String, i64>;
        assert_eq!(json_parse::<Fields>(r#"{"k":1,"k":2}"#).unwrap()["k"], 2);
        assert_eq!(
            json_parse::<Fields>(r#"{"k":"bad","k":2}"#).unwrap_err(),
            JsonError::new("$.k", JsonErrorKind::TypeMismatch)
        );
    }

    #[test]
    fn distinguishes_json_null_from_empty_body() {
        let r_null: Result<BTreeMap<String, i64>, BodyDecodeError> = decode_body_json(b"null");
        assert_eq!(r_null, Err(BodyDecodeError::NullBody));
        let r_empty: Result<BTreeMap<String, i64>, BodyDecodeError> = decode_body_json(b"");
        assert!(matches!(r_empty, Err(BodyDecodeError::Malformed(_))));
    }

    #[test]
    fn rejects_invalid_hex_escape_and_enforces_exact_depth_and_node_limits() {
        assert!(parse_raw_json(r#""\u+041""#).is_err());
        assert!(parse_raw_json(r#""\u-041""#).is_err());
        assert!(parse_raw_json(r#""\uD800""#).is_err());
        assert_eq!(
            parse_raw_json(r#""\uD83D\uDE00""#).unwrap(),
            JsonRawNode::String("😀".into())
        );

        let depth64_empty = "[".repeat(64) + &"]".repeat(64);
        let depth65_empty = "[".repeat(65) + &"]".repeat(65);
        let depth65_full = "[".repeat(65) + "0" + &"]".repeat(65);
        assert!(parse_raw_json(&depth64_empty).is_ok());
        assert!(parse_raw_json(&depth65_empty).is_err());
        assert!(parse_raw_json(&depth65_full).is_err());

        assert!(parse_raw_json_with_limits("[1,2,3,4,5]", 64, 3).is_err());
    }

    #[test]
    fn linear_time_on_large_utf8_string_and_date_codec_roundtrip() {
        let big = format!("\"{}\"", "привет".repeat(50_000));
        let parsed = parse_raw_json(&big).unwrap();
        match parsed {
            JsonRawNode::String(s) => assert_eq!(s.len(), "привет".len() * 50_000),
            _ => panic!("expected string"),
        }

        let d: Date = json_parse(r#""2026-12-15""#).unwrap();
        assert_eq!(json_encode(&d), r#""2026-12-15""#);
        assert!(json_parse::<Date>(r#""2026-02-29""#).is_err());
    }
}
