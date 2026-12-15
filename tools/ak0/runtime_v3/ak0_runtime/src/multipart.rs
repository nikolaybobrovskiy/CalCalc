//! Bounded in-memory form parts. Never interpret filenames or touch disk.
use axum::http::HeaderMap;
use mime::Mime;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Upload {
    pub content_type: String,
    pub bytes: Vec<u8>,
}

pub(crate) fn boundary(headers: &HeaderMap) -> Option<String> {
    let media: Mime = headers.get("content-type")?.to_str().ok()?.parse().ok()?;
    if media.essence_str() != "multipart/form-data" {
        return None;
    }
    let b = media.get_param("boundary")?.as_str();
    (1..=70).contains(&b.len()).then(|| b.to_owned())
}

fn field_name(value: &[u8]) -> Option<String> {
    // Disposition parameters use the same quoted/token grammar as MIME.
    let raw = std::str::from_utf8(value).ok()?;
    let disposition: Mime = format!("application/{raw}").parse().ok()?;
    (disposition.essence_str() == "application/form-data").then_some(())?;
    Some(disposition.get_param("name")?.as_str().to_owned())
}

fn delimiter(data: &[u8], marker: &[u8]) -> Option<usize> {
    data.windows(marker.len())
        .enumerate()
        .find_map(|(i, part)| {
            if part != marker {
                return None;
            }
            let rest = &data[i + marker.len()..];
            (rest.starts_with(b"\r\n") || rest.starts_with(b"--")).then_some(i)
        })
}

pub(crate) fn read(
    body: &[u8],
    boundary: &str,
    name: &str,
    max: usize,
) -> Result<Upload, &'static str> {
    let marker = format!("\r\n--{boundary}");
    let marker = marker.as_bytes();
    let mut input = if let Some(first) = body.strip_prefix(&marker[2..]) {
        first
    } else {
        let pos = delimiter(body, marker).ok_or("malformed")?;
        &body[pos + marker.len()..]
    };
    loop {
        if input.starts_with(b"--") {
            return Err("missing");
        }
        input = input.strip_prefix(b"\r\n").ok_or("malformed")?;
        let mut slots = [httparse::EMPTY_HEADER; 16];
        let Ok(httparse::Status::Complete((offset, headers))) =
            httparse::parse_headers(&input[..input.len().min(16384)], &mut slots)
        else {
            return Err("malformed");
        };
        let header = |key: &str| {
            headers
                .iter()
                .find(|h| h.name.eq_ignore_ascii_case(key))
                .map(|h| h.value)
        };
        input = &input[offset..];
        let size = delimiter(input, marker).ok_or("malformed")?;
        if header("content-disposition")
            .and_then(field_name)
            .as_deref()
            == Some(name)
        {
            if size > max {
                return Err("too_large");
            }
            let content_type = header("content-type")
                .and_then(|v| std::str::from_utf8(v).ok())
                .unwrap_or_default()
                .to_owned();
            return Ok(Upload {
                content_type,
                bytes: input[..size].to_vec(),
            });
        }
        input = &input[size + marker.len()..];
    }
}

#[test]
fn exact_binary_part_and_limits() {
    let body = b"--B\r\nContent-Disposition: form-data; name=ignored\r\n\r\na\r\n--B\r\nContent-Disposition: form-data; name=\"x\"; filename=\"a;b\"\r\nContent-Type: application/octet-stream\r\n\r\n\x00\xff\r\n--BX\r\n--B--\r\n";
    let part = read(body, "B", "x", 8).unwrap();
    assert_eq!(part.content_type, "application/octet-stream");
    assert_eq!(part.bytes, b"\x00\xff\r\n--BX");
    assert_eq!(read(body, "B", "x", 7), Err("too_large"));
    assert_eq!(read(body, "B", "X", 8), Err("missing"));
    assert_eq!(read(&body[..body.len() - 6], "B", "x", 8), Err("malformed"));
}
