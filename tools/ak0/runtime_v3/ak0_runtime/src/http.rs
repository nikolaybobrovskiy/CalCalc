//! Generic HTTP response types, configurable error policy, typed path constraints, and Axum adapter helpers.

use ak0_compat::Uuid;
use axum::body::Body;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use std::collections::BTreeMap;

/// Configurable default HTTP responses for unmatched routes, failed route constraints, and 500 faults.
#[derive(Debug, Clone)]
pub struct HttpErrorPolicy {
    pub not_found_content_type: String,
    pub not_found_body: String,
    pub internal_error_content_type: String,
    pub internal_error_body: String,
}

impl Default for HttpErrorPolicy {
    fn default() -> Self {
        Self {
            not_found_content_type: "application/problem+json".to_string(),
            not_found_body: r#"{"type":"https://tools.ietf.org/html/rfc9110#section-15.5.5","title":"Not Found","status":404}"#.to_string(),
            internal_error_content_type: "application/problem+json".to_string(),
            internal_error_body: r#"{"type":"https://tools.ietf.org/html/rfc9110#section-15.6.1","title":"An error occurred while processing your request.","status":500}"#.to_string(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ServiceConfig {
    pub max_body_bytes: usize,
    pub error_policy: HttpErrorPolicy,
    pub host: Option<std::sync::Arc<crate::host::Host>>,
}

impl Default for ServiceConfig {
    fn default() -> Self {
        Self {
            max_body_bytes: 2 * 1024 * 1024,
            error_policy: HttpErrorPolicy::default(),
            host: None,
        }
    }
}

/// Application-agnostic HTTP response ADT emitted by AK0/0.3 handlers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HttpResponse {
    Empty(i64),
    Json(i64, String, String),
    Created(String, String, String),
    Headers(i64, Option<String>, String, BTreeMap<String, Vec<String>>),
}

impl HttpResponse {
    pub fn with_header(self, name: String, value: String) -> Self {
        let (code, content_type, body, mut headers) = match self {
            Self::Headers(code, ct, body, fields) => (code, ct, body, fields),
            Self::Empty(code) => (code, None, String::new(), BTreeMap::new()),
            Self::Json(code, ct, body) => (code, Some(ct), body, BTreeMap::new()),
            Self::Created(location, ct, body) => (
                201,
                Some(ct),
                body,
                BTreeMap::from([("location".to_owned(), vec![location])]),
            ),
        };
        headers
            .entry(name.to_ascii_lowercase())
            .or_default()
            .push(value);
        Self::Headers(code, content_type, body, headers)
    }
}

impl IntoResponse for HttpResponse {
    fn into_response(self) -> Response {
        match self {
            HttpResponse::Headers(code, content_type, body, fields) => {
                let mut res = match content_type {
                    Some(ct) => Self::Json(code, ct, body).into_response(),
                    None if body.is_empty() => Self::Empty(code).into_response(),
                    None => return internal_server_error_response(),
                };
                for (key, values) in fields {
                    let Ok(name) = header::HeaderName::try_from(key) else {
                        return internal_server_error_response();
                    };
                    if matches!(
                        name,
                        header::CONTENT_LENGTH
                            | header::TRANSFER_ENCODING
                            | header::CONNECTION
                            | header::UPGRADE
                    ) {
                        return internal_server_error_response();
                    }
                    for val in values {
                        let Ok(value) = HeaderValue::try_from(val) else {
                            return internal_server_error_response();
                        };
                        if res.headers_mut().try_append(name.clone(), value).is_err() {
                            return internal_server_error_response();
                        }
                    }
                }
                res
            }
            HttpResponse::Created(location, content_type, body) => {
                let Ok(value) = HeaderValue::from_str(&location) else {
                    return internal_server_error_response();
                };
                let mut response = HttpResponse::Json(201, content_type, body).into_response();
                response.headers_mut().insert(header::LOCATION, value);
                response
            }
            HttpResponse::Empty(code) => {
                let status =
                    StatusCode::from_u16(code as u16).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                Response::builder()
                    .status(status)
                    .body(Body::empty())
                    .unwrap()
            }
            HttpResponse::Json(code, content_type, body) => {
                let status =
                    StatusCode::from_u16(code as u16).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                let ct = HeaderValue::from_str(&content_type)
                    .unwrap_or_else(|_| HeaderValue::from_static("application/json"));
                Response::builder()
                    .status(status)
                    .header(header::CONTENT_TYPE, ct)
                    .body(Body::from(body))
                    .unwrap()
            }
        }
    }
}

pub fn internal_server_error_with_policy(policy: &HttpErrorPolicy) -> Response {
    let ct = HeaderValue::from_str(&policy.internal_error_content_type)
        .unwrap_or_else(|_| HeaderValue::from_static("application/problem+json"));
    Response::builder()
        .status(StatusCode::INTERNAL_SERVER_ERROR)
        .header(header::CONTENT_TYPE, ct)
        .body(Body::from(policy.internal_error_body.clone()))
        .unwrap()
}

/// Generic 500 response for unhandled infrastructure errors (never leaks SQL internals).
pub fn internal_server_error_response() -> Response {
    internal_server_error_with_policy(&HttpErrorPolicy::default())
}

/// Generic 401 response for unauthenticated requests on `auth(user)` routes.
pub fn unauthorized_response() -> Response {
    Response::builder()
        .status(StatusCode::UNAUTHORIZED)
        .body(Body::empty())
        .unwrap()
}

pub fn route_not_found_with_policy(policy: &HttpErrorPolicy) -> Response {
    let ct = HeaderValue::from_str(&policy.not_found_content_type)
        .unwrap_or_else(|_| HeaderValue::from_static("application/problem+json"));
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .header(header::CONTENT_TYPE, ct)
        .body(Body::from(policy.not_found_body.clone()))
        .unwrap()
}

/// Generic 404 response for unmatched routes or failed route parameter constraints.
pub fn route_not_found_response() -> Response {
    route_not_found_with_policy(&HttpErrorPolicy::default())
}

/// Signed 32-bit Int32 route constraint (`{id:int}`), widened to `i64`.
pub fn parse_route_int32(seg: &str) -> Option<i64> {
    crate::builtins::int32_parse(seg)
}

pub fn parse_route_i64(seg: &str) -> Option<i64> {
    if seg.is_empty() || seg.as_bytes().iter().any(|b| b.is_ascii_whitespace()) {
        return None;
    }
    seg.parse::<i64>().ok()
}

pub fn parse_route_uuid(seg: &str) -> Option<Uuid> {
    Uuid::parse_d(seg)
}

/// Route-only Guid binding. JSON, authentication and `{id:Uuid}` stay strict D.
pub fn parse_route_guid(seg: &str) -> Option<Uuid> {
    let s = seg.trim();
    if s.len() == 32 {
        let mut bytes = [0; 16];
        hex::decode_to_slice(s, &mut bytes).ok()?;
        return Some(Uuid::from_bytes(bytes));
    }
    if let Some(inner) = s.strip_prefix('(').and_then(|v| v.strip_suffix(')')) {
        return Uuid::parse_d(inner);
    }
    if let Some(inner) = s.strip_prefix('{').and_then(|v| v.strip_suffix('}')) {
        if !inner.contains(',') {
            return Uuid::parse_d(inner);
        }
        // X: {0xdddddddd,0xdddd,0xdddd,{0xdd,...,0xdd}}.
        let compact: String = inner.chars().filter(|c| !c.is_whitespace()).collect();
        let (prefix, suffix) = compact.split_once(",{")?;
        let mut fields = prefix.split(',');
        let mut tail = suffix.strip_suffix('}')?.split(',');
        let parse = |v: &str| {
            let digits = v.strip_prefix("0x").or_else(|| v.strip_prefix("0X"))?;
            if !digits.bytes().all(|c| c.is_ascii_hexdigit()) {
                return None;
            }
            u32::from_str_radix(digits, 16).ok()
        };
        let mut bytes = [0; 16];
        bytes[..4].copy_from_slice(&parse(fields.next()?)?.to_be_bytes());
        for pair in bytes[4..8].chunks_exact_mut(2) {
            pair.copy_from_slice(&u16::try_from(parse(fields.next()?)?).ok()?.to_be_bytes());
        }
        for byte in &mut bytes[8..] {
            *byte = u8::try_from(parse(tail.next()?)?).ok()?;
        }
        return (fields.next().is_none() && tail.next().is_none()).then(|| Uuid::from_bytes(bytes));
    }
    Uuid::parse_d(s)
}

#[test]
fn guid_route_formats_are_not_wire_formats() {
    let d = "12345678-9abc-4def-8012-3456789abcde";
    for form in [
        format!("{{{d}}}"),
        format!("({d})"),
        d.replace('-', ""),
        "{0x12345678,0x9abc,0x4def,{0x80,0x12,0x34,0x56,0x78,0x9a,0xbc,0xde}}".into(),
    ] {
        assert_eq!(parse_route_guid(&form), Uuid::parse_d(d));
        assert_eq!(parse_route_uuid(&form), None);
    }
    assert_eq!(parse_route_guid(&d.to_uppercase()), Uuid::parse_d(d));
    assert_eq!(parse_route_guid("{0x0,0x0,0x0,{0x0}}"), None);
    assert_eq!(parse_route_guid("not-a-guid"), None);
}

/// W3C Trace Context v00. Only propagate validated ids and the sampled bit;
/// never echo arbitrary header text or reuse the parent's span id.
pub fn request_trace(headers: &axum::http::HeaderMap) -> String {
    fn parent(value: &str) -> Option<(&str, u8)> {
        let mut parts = value.split('-');
        let (version, trace, span, flags) =
            (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
        if version != "00"
            || parts.next().is_some()
            || trace.len() != 32
            || span.len() != 16
            || flags.len() != 2
        {
            return None;
        }
        if ![trace, span, flags]
            .iter()
            .all(|s| s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
            || [trace, span].iter().any(|s| s.bytes().all(|b| b == b'0'))
        {
            return None;
        }
        Some((trace, u8::from_str_radix(flags, 16).ok()? & 1))
    }

    fn random_id<const N: usize>() -> String {
        let mut id = [0; N];
        while id == [0; N] {
            getrandom::fill(&mut id).expect("OS randomness unavailable");
        }
        hex::encode(id)
    }

    let span = random_id::<8>();
    match headers
        .get("traceparent")
        .and_then(|v| v.to_str().ok())
        .and_then(parent)
    {
        Some((trace, sampled)) => format!("00-{trace}-{span}-0{sampled}"),
        None => format!("00-{}-{span}-00", random_id::<16>()),
    }
}

#[test]
fn trace_context() {
    let mut headers = axum::http::HeaderMap::new();
    headers.insert(
        "traceparent",
        HeaderValue::from_static("00-0123456789abcdef0123456789abcdef-1234567890123456-01"),
    );
    let trace = request_trace(&headers);
    assert!(trace.starts_with("00-0123456789abcdef0123456789abcdef-"));
    assert!(trace.ends_with("-01"));
    assert_ne!(trace, request_trace(&headers));
    headers.insert(
        "traceparent",
        HeaderValue::from_static("00-00000000000000000000000000000000-1234567890123456-01"),
    );
    assert!(request_trace(&headers).ends_with("-00"));
}

/// Form-style decoding (including '+' and UTF-8 percent escapes). Scalar binding
/// combines repeated values in input order, like a StringValues conversion.
pub fn query_string(raw: Option<&str>, name: &str) -> Option<String> {
    let mut result = None;
    for (key, value) in form_urlencoded::parse(raw?.as_bytes()) {
        if key.eq_ignore_ascii_case(name) {
            let s = result.get_or_insert_with(String::new);
            if !s.is_empty() && !value.is_empty() {
                s.push(',');
            }
            s.push_str(&value);
        }
    }
    result
}

#[test]
fn headers_append_and_validate() {
    let response = HttpResponse::Empty(204)
        .with_header("Set-Cookie".into(), "a=1".into())
        .with_header("Set-Cookie".into(), "b=2".into())
        .into_response();
    assert_eq!(
        response
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .count(),
        2
    );
    for (name, value) in [
        ("bad name", "no"),
        ("Name", "\r\nX: bad"),
        ("Content-Length", "5"),
    ] {
        let response = HttpResponse::Empty(204).with_header(name.into(), value.into());
        assert_eq!(response.into_response().status(), 500);
    }
}

#[test]
fn query_and_location() {
    assert_eq!(query_string(None, "q"), None);
    assert_eq!(query_string(Some("other=1&q="), "q").as_deref(), Some(""));
    assert_eq!(
        query_string(Some("Q=%D0%9C+%2B"), "q").as_deref(),
        Some("М +")
    );
    let bad = HttpResponse::Created("/bad\r\nX: y".into(), "text/plain".into(), String::new());
    assert_eq!(
        bad.into_response().status(),
        StatusCode::INTERNAL_SERVER_ERROR
    );
}
