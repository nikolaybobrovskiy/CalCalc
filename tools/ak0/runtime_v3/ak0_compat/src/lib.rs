//! Application-agnostic wire compatibility types and codecs for AK0/0.3.
//!
//! Contains zero domain/table/application logic: provides nominal `Uuid`, `Instant` (100ns UTC ticks
//! 0001..=9999), `Date`, SQLite wire codecs (`uuid_text_upper_d`, `utc_ticks_text_trimmed`,
//! `sqlite_bool_int`), and an RFC 8259 raw-fragment JSON engine with `stj_strict` decoding.

// One Dec96 type for generated kernels, SQL and JSON, including imported v2 records.
#[path = "../../../runtime/decimal96.rs"]
mod arithmetic;
pub use arithmetic::decimal96;
mod decimal_text;
pub use decimal_text::format as decimal_to_string;
pub use decimal_text::parse_invariant as decimal_parse;
pub mod json;
pub mod sqlite_codecs;
pub mod text;
pub mod types;

pub use json::{
    decode_body_json, json_as_string, json_decode, json_encode, json_get_ci_first, json_is_object,
    json_parse, BodyDecodeError, JsonError, JsonErrorKind, JsonRawNode, JsonValue, StjDecode,
    StjEncode,
};
pub use types::{
    instant_from_ticks, instant_to_ticks, uuid_is_empty, uuid_parse_d, Date, Instant, TimeError,
    Uuid,
};
