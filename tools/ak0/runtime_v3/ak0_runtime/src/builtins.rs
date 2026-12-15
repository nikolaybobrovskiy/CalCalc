//! AK0/0.3 standard built-in functions (immutable value semantics).

use ak0_compat::{Date, JsonRawNode, JsonValue, TimeError, Uuid};
use base64::Engine;
use std::collections::BTreeMap;

pub use ak0_compat::text::{str_has_control, str_to_upper};

pub fn base64_encode(data: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(data)
}

pub fn bytes_utf8(data: &[u8]) -> Option<String> {
    std::str::from_utf8(data).ok().map(str::to_owned)
}

pub fn bytes_match_hex(data: &[u8], offset: i64, pattern: &str) -> bool {
    let (Ok(i), Ok(bytes)) = (usize::try_from(offset), hex::decode(pattern)) else {
        return false;
    };
    data.get(i..).is_some_and(|s| s.starts_with(&bytes))
}

pub fn str_take_utf16(text: &str, count: i64) -> String {
    let mut left = count.max(0);
    text.chars()
        .take_while(|c| {
            left -= c.len_utf16() as i64;
            left >= 0
        })
        .collect()
}

pub fn str_len(text: &str) -> i64 {
    text.chars().count() as i64
}

pub fn date_shift(date: Date, delta: i64) -> Date {
    let days = date.day_number().saturating_add(delta).clamp(0, 3652058);
    let (y, m, d) = ak0_compat::types::civil_from_days_0001(days);
    Date::from_ymd(y, m, d).unwrap()
}

/// Exact, case-sensitive JsonElement-style lookup. Absent properties read as null.
pub fn json_field(v: &JsonValue, key: &str) -> JsonValue {
    if let JsonRawNode::Object(items) = v.node() {
        if let Some((_, n)) = items.iter().rev().find(|(k, _)| k == key) {
            return JsonValue::from_node(n.clone());
        }
    }
    JsonValue::from_node(JsonRawNode::Null)
}

pub fn json_unique_keys(v: &JsonValue) -> bool {
    fn unique(n: &JsonRawNode) -> bool {
        match n {
            JsonRawNode::Object(items) => {
                let mut seen = std::collections::HashSet::new();
                items.iter().all(|(k, v)| seen.insert(k) && unique(v))
            }
            JsonRawNode::Array(items) => items.iter().all(unique),
            _ => true,
        }
    }
    unique(v.node())
}

pub fn json_is_number(v: &JsonValue) -> bool {
    matches!(v.node(), JsonRawNode::Number(_))
}
pub fn json_is_null(v: &JsonValue) -> bool {
    matches!(v.node(), JsonRawNode::Null)
}
pub fn json_null() -> JsonValue {
    JsonValue::from_node(JsonRawNode::Null)
}

#[test]
fn binary_and_strict_json() {
    assert!(bytes_match_hex(b"\0\xff", 1, "ff"));
    assert!(!bytes_match_hex(b"", -1, "ff"));
    assert_eq!(base64_encode(b"\0\xff"), "AP8=");
    assert_eq!(bytes_utf8(b"\xff"), None);
    let v = json_parse(r#"{"a":[{"X":1,"\u0058":2}],"A":3}"#).unwrap();
    assert!(!json_unique_keys(&v));
    assert_eq!(json_encode(&json_field(&v, "A")), "3");
    assert!(json_is_null(&json_field(&v, "b")));
    assert_eq!(str_take_utf16("a🙂b", 2), "a");
}

pub use ak0_compat::{
    instant_from_ticks, instant_to_ticks, json_as_string, json_decode, json_encode,
    json_get_ci_first, json_is_object, json_parse, uuid_is_empty, uuid_parse_d,
};

/// Finds the first ASCII case-insensitive occurrence of `needle` in `s`, returning the
/// Unicode scalar (char) index.
pub fn str_index_of_ci(s: &str, needle: &str) -> Option<i64> {
    if needle.is_empty() {
        return Some(0);
    }
    let s_chars: Vec<char> = s.chars().collect();
    let n_chars: Vec<char> = needle.chars().map(|c| c.to_ascii_lowercase()).collect();
    if n_chars.len() > s_chars.len() {
        return None;
    }
    for i in 0..=(s_chars.len() - n_chars.len()) {
        if s_chars[i..i + n_chars.len()]
            .iter()
            .zip(n_chars.iter())
            .all(|(a, b)| a.to_ascii_lowercase() == *b)
        {
            return Some(i as i64);
        }
    }
    None
}

pub fn str_starts_with(s: &str, prefix: &str) -> bool {
    s.starts_with(prefix)
}

pub fn str_ends_with(s: &str, suffix: &str) -> bool {
    s.ends_with(suffix)
}

pub fn str_contains(s: &str, sub: &str) -> bool {
    s.contains(sub)
}

/// Slices from Unicode scalar index `start` to end (out-of-bounds returns `""`; never splits UTF-8).
pub fn str_slice_from(s: &str, start: i64) -> String {
    if start <= 0 {
        return s.to_string();
    }
    s.chars().skip(start as usize).collect()
}

/// A bounded slice in Unicode scalars, with start and count clamped at zero.
pub fn str_slice(s: &str, start: i64, count: i64) -> String {
    let size = |n: i64| usize::try_from(n.max(0)).unwrap_or(usize::MAX);
    s.chars().skip(size(start)).take(size(count)).collect()
}

pub fn str_ascii_digits(s: &str) -> Option<Vec<i64>> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(s.bytes().map(|b| i64::from(b - b'0')).collect())
}

/// Invariant signed integer (NumberStyles.Integer), without locale separators.
pub fn int64_parse(s: &str) -> Option<i64> {
    s.trim_end_matches('\0')
        .trim_matches(|c| matches!(c, ' ' | '\t'..='\r'))
        .parse::<i64>()
        .ok()
}

pub fn int32_parse(s: &str) -> Option<i64> {
    int64_parse(s).filter(|n| i32::try_from(*n).is_ok())
}

pub fn uuid_to_string(value: Uuid) -> String {
    value.format_lower_d()
}

#[test]
fn bounded_text_and_numbers() {
    assert_eq!(str_slice("abc🙂ч", 2, 2), "c🙂");
    assert_eq!(str_slice("a", -1, 100), "a");
    assert_eq!(str_slice("a", i64::MAX, 1), "");
    assert_eq!(str_ascii_digits("030"), Some(vec![0, 3, 0]));
    for bad in ["", "²", "０", "0 1"] {
        assert_eq!(str_ascii_digits(bad), None);
    }
    assert_eq!(int32_parse(" +002\r"), Some(2));
    assert_eq!(int32_parse("-2147483648"), Some(i64::from(i32::MIN)));
    for bad in ["2147483648", "2.5", "1 0", "\u{a0}5", "--2"] {
        assert_eq!(int32_parse(bad), None);
    }
    let id = uuid_new_v4();
    assert_eq!(uuid_parse_d(&uuid_to_string(id)), Some(id));
}

pub fn str_concat(a: &str, b: &str) -> String {
    let mut out = String::with_capacity(a.len() + b.len());
    out.push_str(a);
    out.push_str(b);
    out
}

pub fn str_trim(s: &str) -> String {
    s.trim().to_owned()
}

pub fn str_collapse_whitespace(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Simple invariant lowercase per UTF-16 code unit. No contextual sigma,
/// multi-character expansions or case changes of surrogate pairs.
pub fn str_to_lower(s: &str) -> String {
    s.chars()
        .map(|ch| {
            if ch.len_utf16() != 1 || ch == '\u{0130}' {
                ch
            } else {
                ch.to_lowercase().next().unwrap_or(ch)
            }
        })
        .collect()
}

pub fn str_replace(s: &str, from: &str, to: &str) -> String {
    s.replace(from, to)
}

pub fn str_utf16_len(s: &str) -> i64 {
    s.encode_utf16().count() as i64
}

pub fn date_parse_iso(s: &str) -> Result<Date, TimeError> {
    Date::parse_iso(s).ok_or(TimeError::OutOfRange)
}

pub fn date_day_number(d: Date) -> i64 {
    d.day_number()
}

pub fn date_to_iso(d: Date) -> String {
    d.format_iso()
}

/// Service effect (rand.uuid). Never fall back to predictable randomness.
pub fn uuid_new_v4() -> Uuid {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).expect("OS randomness unavailable");
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Uuid::from_bytes(bytes)
}

#[test]
fn dates_strings_and_ids() {
    for (text, days) in [
        ("0001-01-01", 0),
        ("1970-01-01", 719162),
        ("9999-12-31", 3652058),
    ] {
        let d = date_parse_iso(text).unwrap();
        assert_eq!(date_to_iso(d), text);
        assert_eq!(date_day_number(d), days);
    }
    assert!(date_parse_iso("1900-02-29").is_err());
    assert_eq!(str_to_lower("İΣ𐐀"), "İσ𐐀");
    assert_eq!(str_utf16_len("a𐐀"), 3);
    assert_eq!(str_collapse_whitespace(" a\t\u{a0}b "), "a b");
    let u = uuid_new_v4();
    assert_eq!(u.as_bytes()[6] >> 4, 4);
    assert_eq!(u.as_bytes()[8] >> 6, 2);
    assert_ne!(u, uuid_new_v4());
}

pub fn i64_to_string(n: i64) -> String {
    n.to_string()
}

pub fn list_len<T>(xs: &[T]) -> i64 {
    xs.len() as i64
}

pub fn list_indices<T>(xs: &[T]) -> Vec<i64> {
    (0..list_len(xs)).collect()
}

pub fn list_get<T: Clone>(xs: &[T], index: i64) -> Option<T> {
    xs.get(usize::try_from(index).ok()?).cloned()
}

pub fn list_concat<T>(mut left: Vec<T>, right: Vec<T>) -> Vec<T> {
    left.extend(right);
    left
}

pub fn list_sort_i64(mut xs: Vec<i64>) -> Vec<i64> {
    xs.sort_unstable();
    xs
}

pub fn list_push<T: Clone>(xs: &[T], x: T) -> Vec<T> {
    let mut out = Vec::with_capacity(xs.len() + 1);
    out.extend_from_slice(xs);
    out.push(x);
    out
}

pub fn map_empty<K: Ord, V>() -> BTreeMap<K, V> {
    BTreeMap::new()
}

pub fn map_is_empty<K: Ord, V>(m: &BTreeMap<K, V>) -> bool {
    m.is_empty()
}

pub fn map_values<K: Ord, V: Clone>(m: &BTreeMap<K, V>) -> Vec<V> {
    m.values().cloned().collect()
}

#[test]
fn signed_integer_boundaries() {
    assert_eq!(int64_parse(" +09223372036854775807\r\0"), Some(i64::MAX));
    assert_eq!(int64_parse("-9223372036854775808"), Some(i64::MIN));
    for bad in [
        "9223372036854775808",
        "-9223372036854775809",
        "2.0",
        "①",
        " ",
        "1\0 ",
    ] {
        assert_eq!(int64_parse(bad), None);
    }
}

#[test]
fn ordered_collections() {
    let m = BTreeMap::from([(20, Some(3)), (-1, None)]);
    let xs = map_values(&m);
    assert_eq!(list_indices(&xs), [0, 1]);
    assert_eq!(list_get(&xs, 0), Some(None));
    assert_eq!(list_get(&xs, 1), Some(Some(3)));
    for index in [-1, 2, i64::MAX] {
        assert_eq!(list_get(&xs, index), None);
    }
    let both = list_concat(vec![3, -1], vec![3, i64::MIN]);
    assert_eq!(both, [3, -1, 3, i64::MIN]);
    assert_eq!(list_sort_i64(both), [i64::MIN, -1, 3, 3]);
}

pub fn map_contains<K: Ord, V>(m: &BTreeMap<K, V>, k: &K) -> bool {
    m.contains_key(k)
}

pub fn map_get<K: Ord, V: Clone>(m: &BTreeMap<K, V>, k: &K) -> Option<V> {
    m.get(k).cloned()
}

pub fn map_set<K: Ord + Clone, V: Clone>(m: &BTreeMap<K, V>, k: K, v: V) -> BTreeMap<K, V> {
    let mut out = m.clone();
    out.insert(k, v);
    out
}

pub fn map_append_list(
    m: &BTreeMap<String, Vec<String>>,
    k: String,
    v: String,
) -> BTreeMap<String, Vec<String>> {
    let mut out = m.clone();
    out.entry(k).or_default().push(v);
    out
}
