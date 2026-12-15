//! Explicit SQLite wire-format codecs for AK0/0.3.

use crate::decimal96::Dec96;
use rusqlite::types::{ToSqlOutput, Value, ValueRef};

use crate::types::{
    is_canonical_utc_ticks_text_trimmed, parse_sqlite_utc_ticks_text, Date, Instant, Uuid,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodecError(pub String);

/// Microsoft.Data.Sqlite decimal binding: invariant 0.0###########################.
/// Unlike JSON this always has a fractional digit and suppresses extra zeroes.
pub fn encode_decimal96_text(value: Dec96) -> ToSqlOutput<'static> {
    let mut text = crate::decimal_text::format(value);
    if text.contains('.') {
        text.truncate(text.trim_end_matches('0').len());
        if text.ends_with('.') {
            text.push('0');
        }
    } else {
        text.push_str(".0");
    }
    ToSqlOutput::Owned(Value::Text(text))
}

pub fn encode_opt_decimal96_text(value: Option<Dec96>) -> ToSqlOutput<'static> {
    value.map_or(ToSqlOutput::Owned(Value::Null), encode_decimal96_text)
}

pub fn decode_decimal96_text(value: ValueRef<'_>) -> Result<Dec96, CodecError> {
    value
        .as_str()
        .ok()
        .and_then(|s| crate::decimal_text::parse(s, false))
        .ok_or_else(|| CodecError("Invalid decimal96 TEXT".into()))
}

/// Only generated unit enums implement this. SQL names, unlike wire names, are exact.
pub trait TextEnum: Sized {
    fn variant_name(&self) -> &'static str;
    fn from_variant_name(name: &str) -> Option<Self>;
}

pub fn encode_text_enum(value: impl TextEnum) -> ToSqlOutput<'static> {
    ToSqlOutput::Owned(Value::Text(value.variant_name().into()))
}

pub fn encode_opt_text_enum(value: Option<impl TextEnum>) -> ToSqlOutput<'static> {
    value.map_or(ToSqlOutput::Owned(Value::Null), encode_text_enum)
}

pub fn decode_text_enum<T: TextEnum>(value: ValueRef<'_>) -> Result<T, CodecError> {
    value
        .as_str()
        .ok()
        .and_then(T::from_variant_name)
        .ok_or_else(|| CodecError("Invalid enum TEXT".into()))
}

#[test]
fn decimal_storage() {
    for (input, stored) in [
        ("0", "0.0"),
        ("-123", "-123.0"),
        ("-0.0100", "-0.01"),
        (
            "0.0000000000000000000000000001",
            "0.0000000000000000000000000001",
        ),
    ] {
        let value = decode_decimal96_text(ValueRef::Text(input.as_bytes())).unwrap();
        assert_eq!(
            encode_opt_decimal96_text(Some(value)),
            ToSqlOutput::Owned(Value::Text(stored.into()))
        );
    }
    assert_eq!(
        encode_opt_decimal96_text(None),
        ToSqlOutput::Owned(Value::Null)
    );
    for bad in [
        ValueRef::Real(0.1),
        ValueRef::Text(b"1e2"),
        ValueRef::Text(b"1,2"),
        ValueRef::Text(b"--1"),
    ] {
        assert!(decode_decimal96_text(bad).is_err());
    }
}

pub fn encode_uuid_text_upper_d(u: Uuid) -> ToSqlOutput<'static> {
    ToSqlOutput::Owned(Value::Text(u.format_upper_d()))
}

pub fn encode_opt_uuid_text_upper_d(u: Option<Uuid>) -> ToSqlOutput<'static> {
    match u {
        Some(v) => encode_uuid_text_upper_d(v),
        None => ToSqlOutput::Owned(Value::Null),
    }
}

pub fn decode_uuid_text_upper_d(val: ValueRef<'_>) -> Result<Uuid, CodecError> {
    match val {
        ValueRef::Text(bytes) => {
            let s =
                std::str::from_utf8(bytes).map_err(|_| CodecError("Invalid UTF-8 UUID".into()))?;
            Uuid::parse_d(s).ok_or_else(|| CodecError(format!("Invalid UUID text: {s}")))
        }
        _ => Err(CodecError("Expected TEXT for uuid_text_upper_d".into())),
    }
}

pub fn encode_uuid_text_lower_d(u: Uuid) -> ToSqlOutput<'static> {
    ToSqlOutput::Owned(Value::Text(u.format_lower_d()))
}

pub fn encode_opt_uuid_text_lower_d(u: Option<Uuid>) -> ToSqlOutput<'static> {
    encode_opt_value(u.map(|v| v.format_lower_d()))
}

pub fn decode_uuid_text_lower_d(val: ValueRef<'_>) -> Result<Uuid, CodecError> {
    let s = val
        .as_str()
        .map_err(|_| CodecError("Expected UTF-8 UUID TEXT".into()))?;
    Uuid::parse_d(s)
        .filter(|u| u.format_lower_d() == s)
        .ok_or_else(|| CodecError("Invalid lowercase UUID text".into()))
}

pub fn encode_utc_ticks_text_trimmed(t: Instant) -> ToSqlOutput<'static> {
    ToSqlOutput::Owned(Value::Text(t.format_utc_ticks_text_trimmed()))
}

pub fn encode_opt_utc_ticks_text_trimmed(t: Option<Instant>) -> ToSqlOutput<'static> {
    match t {
        Some(v) => encode_utc_ticks_text_trimmed(v),
        None => ToSqlOutput::Owned(Value::Null),
    }
}

pub fn decode_utc_ticks_text_trimmed(val: ValueRef<'_>) -> Result<Instant, CodecError> {
    match val {
        ValueRef::Text(bytes) => {
            let s = std::str::from_utf8(bytes)
                .map_err(|_| CodecError("Invalid UTF-8 Instant".into()))?;
            if !is_canonical_utc_ticks_text_trimmed(s) {
                return Err(CodecError(format!(
                    "Non-canonical utc_ticks_text_trimmed value: {s}"
                )));
            }
            parse_sqlite_utc_ticks_text(s)
                .ok_or_else(|| CodecError(format!("Invalid Instant text: {s}")))
        }
        _ => Err(CodecError(
            "Expected TEXT for utc_ticks_text_trimmed".into(),
        )),
    }
}

pub fn encode_sqlite_bool_int(b: bool) -> ToSqlOutput<'static> {
    ToSqlOutput::Owned(Value::Integer(if b { 1 } else { 0 }))
}

pub fn encode_opt_sqlite_bool_int(b: Option<bool>) -> ToSqlOutput<'static> {
    match b {
        Some(v) => encode_sqlite_bool_int(v),
        None => ToSqlOutput::Owned(Value::Null),
    }
}

pub fn decode_sqlite_bool_int(val: ValueRef<'_>) -> Result<bool, CodecError> {
    match val {
        ValueRef::Integer(0) => Ok(false),
        ValueRef::Integer(1) => Ok(true),
        ValueRef::Integer(other) => Err(CodecError(format!(
            "Non-boolean integer {other} for sqlite_bool_int (only 0 or 1 allowed)"
        ))),
        _ => Err(CodecError("Expected INTEGER for sqlite_bool_int".into())),
    }
}

pub fn encode_date_iso(d: Date) -> ToSqlOutput<'static> {
    ToSqlOutput::Owned(Value::Text(d.format_iso()))
}

pub fn encode_opt_date_iso(d: Option<Date>) -> ToSqlOutput<'static> {
    match d {
        Some(v) => encode_date_iso(v),
        None => ToSqlOutput::Owned(Value::Null),
    }
}

pub fn decode_date_iso(val: ValueRef<'_>) -> Result<Date, CodecError> {
    match val {
        ValueRef::Text(bytes) => {
            let s =
                std::str::from_utf8(bytes).map_err(|_| CodecError("Invalid UTF-8 Date".into()))?;
            Date::parse_iso(s).ok_or_else(|| CodecError(format!("Invalid ISO Date text: {s}")))
        }
        _ => Err(CodecError("Expected TEXT for Date".into())),
    }
}

pub fn encode_opt_value<T: Into<Value>>(v: Option<T>) -> ToSqlOutput<'static> {
    match v {
        Some(x) => ToSqlOutput::Owned(x.into()),
        None => ToSqlOutput::Owned(Value::Null),
    }
}

pub fn decode_i64(val: ValueRef<'_>) -> Result<i64, CodecError> {
    match val {
        ValueRef::Integer(v) => Ok(v),
        _ => Err(CodecError("Expected INTEGER for i64".into())),
    }
}

pub fn decode_string(val: ValueRef<'_>) -> Result<String, CodecError> {
    match val {
        ValueRef::Text(bytes) => std::str::from_utf8(bytes)
            .map(|s| s.to_string())
            .map_err(|_| CodecError("Invalid UTF-8 TEXT".into())),
        _ => Err(CodecError("Expected TEXT for string".into())),
    }
}

pub fn decode_bytes(val: ValueRef<'_>) -> Result<Vec<u8>, CodecError> {
    match val {
        ValueRef::Blob(bytes) => Ok(bytes.to_vec()),
        _ => Err(CodecError("Expected BLOB for Bytes".into())),
    }
}
