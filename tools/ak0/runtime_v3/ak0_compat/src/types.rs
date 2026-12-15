//! Nominal primitive types for AK0/0.3: Uuid, Instant (100ns UTC ticks 0001..=9999), Date.

use std::fmt;

/// 100-nanosecond ticks per unit.
pub const TICKS_PER_SECOND: i64 = 10_000_000;
pub const TICKS_PER_MINUTE: i64 = 60 * TICKS_PER_SECOND;
pub const TICKS_PER_HOUR: i64 = 60 * TICKS_PER_MINUTE;
pub const TICKS_PER_DAY: i64 = 24 * TICKS_PER_HOUR;
/// DateTime.MinValue = 0001-01-01T00:00:00.0000000Z
pub const MIN_INSTANT_TICKS: i64 = 0;
/// DateTime.MaxValue = 9999-12-31T23:59:59.9999999Z
pub const MAX_INSTANT_TICKS: i64 = 3_155_378_975_999_999_999;

/// Days from 0001-01-01 (day 0) to 1970-01-01.
const DAYS_TO_1970: i64 = 719_162;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimeError {
    OutOfRange,
}

/// UTC point in time at 100ns tick precision covering 0001-01-01T00:00:00Z..=9999-12-31T23:59:59.9999999Z.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Instant(i64);

impl Instant {
    pub const MIN: Self = Self(MIN_INSTANT_TICKS);
    pub const MAX: Self = Self(MAX_INSTANT_TICKS);

    pub fn from_ticks(ticks: i64) -> Result<Self, TimeError> {
        if (MIN_INSTANT_TICKS..=MAX_INSTANT_TICKS).contains(&ticks) {
            Ok(Self(ticks))
        } else {
            Err(TimeError::OutOfRange)
        }
    }

    pub fn to_ticks(self) -> i64 {
        self.0
    }

    pub fn from_unix_secs_and_nanos(unix_secs: i64, nanos: u32) -> Result<Self, TimeError> {
        let secs_since_0001 = unix_secs
            .checked_add(DAYS_TO_1970 * 86_400)
            .ok_or(TimeError::OutOfRange)?;
        let ticks = secs_since_0001
            .checked_mul(TICKS_PER_SECOND)
            .and_then(|t| t.checked_add((nanos / 100) as i64))
            .ok_or(TimeError::OutOfRange)?;
        Self::from_ticks(ticks)
    }

    pub fn to_ymdhms_ticks(self) -> (i32, u8, u8, u8, u8, u8, u32) {
        let days = self.0 / TICKS_PER_DAY;
        let rem = self.0 % TICKS_PER_DAY;
        let hour = (rem / TICKS_PER_HOUR) as u8;
        let rem = rem % TICKS_PER_HOUR;
        let minute = (rem / TICKS_PER_MINUTE) as u8;
        let rem = rem % TICKS_PER_MINUTE;
        let second = (rem / TICKS_PER_SECOND) as u8;
        let sub_ticks = (rem % TICKS_PER_SECOND) as u32;
        let (y, m, d) = civil_from_days_0001(days);
        (y, m, d, hour, minute, second, sub_ticks)
    }

    pub fn from_ymdhms_ticks(
        year: i32,
        month: u8,
        day: u8,
        hour: u8,
        minute: u8,
        second: u8,
        sub_ticks: u32,
    ) -> Result<Self, TimeError> {
        if !(1..=9999).contains(&year)
            || !(1..=12).contains(&month)
            || day < 1
            || day > days_in_month(year, month)
            || hour > 23
            || minute > 59
            || second > 59
            || sub_ticks >= 10_000_000
        {
            return Err(TimeError::OutOfRange);
        }
        let days = days_0001_from_civil(year, month, day);
        let ticks = days * TICKS_PER_DAY
            + (hour as i64) * TICKS_PER_HOUR
            + (minute as i64) * TICKS_PER_MINUTE
            + (second as i64) * TICKS_PER_SECOND
            + (sub_ticks as i64);
        Self::from_ticks(ticks)
    }

    /// Formats as exact RFC 3339 UTC (`yyyy-MM-ddTHH:mm:ss[.FFFFFFF]Z`, trimmed trailing fractional zeros).
    pub fn format_rfc3339_utc(self) -> String {
        let (y, mo, d, h, mi, s, sub) = self.to_ymdhms_ticks();
        if sub == 0 {
            format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}Z")
        } else {
            let frac_full = format!("{sub:07}");
            let frac = frac_full.trim_end_matches('0');
            format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{frac}Z")
        }
    }

    /// Formats as exact EF Core / Microsoft.Data.Sqlite canonical UTC text (`yyyy-MM-dd HH:mm:ss[.FFFFFFF]`).
    pub fn format_utc_ticks_text_trimmed(self) -> String {
        let (y, mo, d, h, mi, s, sub) = self.to_ymdhms_ticks();
        if sub == 0 {
            format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02}")
        } else {
            let frac_full = format!("{sub:07}");
            let frac = frac_full.trim_end_matches('0');
            format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02}.{frac}")
        }
    }
}

pub fn instant_to_ticks(t: Instant) -> i64 {
    t.to_ticks()
}

pub fn instant_from_ticks(ticks: i64) -> Result<Instant, TimeError> {
    Instant::from_ticks(ticks)
}

/// Proleptic Gregorian calendar date (years 0001..=9999), stored as days since 0001-01-01.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Date(i64);

impl Date {
    pub fn from_ymd(year: i32, month: u8, day: u8) -> Result<Self, TimeError> {
        if !(1..=9999).contains(&year)
            || !(1..=12).contains(&month)
            || day < 1
            || day > days_in_month(year, month)
        {
            return Err(TimeError::OutOfRange);
        }
        Ok(Self(days_0001_from_civil(year, month, day)))
    }

    pub fn day_number(self) -> i64 {
        self.0
    }

    pub fn format_iso(self) -> String {
        let (y, mo, d) = civil_from_days_0001(self.0);
        format!("{y:04}-{mo:02}-{d:02}")
    }

    /// Strict ISO-8601 calendar date (`YYYY-MM-DD`, years 0001..=9999).
    pub fn parse_iso(s: &str) -> Option<Self> {
        let b = s.as_bytes();
        if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
            return None;
        }
        let year = parse_digits_u32(&b[0..4])? as i32;
        let month = parse_digits_u32(&b[5..7])? as u8;
        let day = parse_digits_u32(&b[8..10])? as u8;
        Self::from_ymd(year, month, day).ok()
    }
}

/// Nominal 128-bit UUID ordered by canonical RFC 4122 16-byte big-endian sequence.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Uuid([u8; 16]);

impl Uuid {
    pub const NIL: Self = Self([0u8; 16]);

    pub fn from_bytes(bytes: [u8; 16]) -> Self {
        Self(bytes)
    }

    pub fn as_bytes(&self) -> &[u8; 16] {
        &self.0
    }

    pub fn is_empty(self) -> bool {
        self.0 == [0u8; 16]
    }

    /// Strict canonical 36-char hyphenated D-format GUID parser (matches `JsonElement.TryGetGuid`).
    /// Rejects braces, 32-hex unhyphenated strings, and surrounding whitespace.
    pub fn parse_d(s: &str) -> Option<Self> {
        let b = s.as_bytes();
        if b.len() != 36 {
            return None;
        }
        if b[8] != b'-' || b[13] != b'-' || b[18] != b'-' || b[23] != b'-' {
            return None;
        }
        let mut out = [0u8; 16];
        let mut bi = 0usize;
        let mut oi = 0usize;
        while oi < 16 {
            if bi == 8 || bi == 13 || bi == 18 || bi == 23 {
                bi += 1;
            }
            let hi = hex_nibble(b[bi])?;
            let lo = hex_nibble(b[bi + 1])?;
            out[oi] = (hi << 4) | lo;
            bi += 2;
            oi += 1;
        }
        Some(Self(out))
    }

    /// Lowercase hyphenated D-format (matches `System.Text.Json` Guid serialization).
    pub fn format_lower_d(self) -> String {
        format_uuid_d(&self.0, false)
    }

    /// Uppercase hyphenated D-format (matches EF Core / Microsoft.Data.Sqlite TEXT storage).
    pub fn format_upper_d(self) -> String {
        format_uuid_d(&self.0, true)
    }
}

impl fmt::Debug for Uuid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Uuid({})", self.format_lower_d())
    }
}

impl fmt::Display for Uuid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.format_lower_d())
    }
}

pub fn uuid_parse_d(s: &str) -> Option<Uuid> {
    Uuid::parse_d(s)
}

pub fn uuid_is_empty(u: Uuid) -> bool {
    u.is_empty()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn format_uuid_d(bytes: &[u8; 16], upper: bool) -> String {
    const LOWER: &[u8; 16] = b"0123456789abcdef";
    const UPPER: &[u8; 16] = b"0123456789ABCDEF";
    let lut = if upper { UPPER } else { LOWER };
    let mut out = String::with_capacity(36);
    for (i, &byte) in bytes.iter().enumerate() {
        if i == 4 || i == 6 || i == 8 || i == 10 {
            out.push('-');
        }
        out.push(lut[(byte >> 4) as usize] as char);
        out.push(lut[(byte & 0x0f) as usize] as char);
    }
    out
}

pub fn is_leap_year(year: i32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

pub fn days_in_month(year: i32, month: u8) -> u8 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Howard Hinnant civil-to-days algorithm shifted so 0001-01-01 == 0.
pub fn days_0001_from_civil(year: i32, month: u8, day: u8) -> i64 {
    let y = year as i64 - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400; // [0, 399]
    let m = month as i64;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + day as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days_from_1970 = era * 146_097 + doe - 719_468;
    days_from_1970 + DAYS_TO_1970
}

/// Howard Hinnant days-to-civil algorithm from days since 0001-01-01 (day 0 = 0001-01-01).
pub fn civil_from_days_0001(days_0001: i64) -> (i32, u8, u8) {
    let z = (days_0001 - DAYS_TO_1970) + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (year as i32, m as u8, d as u8)
}

/// Parses .NET 10 `System.Text.Json` `DateTimeOffset` ISO-8601 string with mandatory timezone.
/// Verified against .NET 10 oracle rules:
/// - Uppercase `T` separator and uppercase `Z` or `±HH:MM` or `±HH` offset (rejects lowercase `t`/`z`, `±HHMM`)
/// - Seconds optional (`yyyy-MM-ddTHH:mmZ` accepted; leap seconds `:60` rejected)
/// - Fractional digits `1..=16` accepted, truncated to first 7 ticks; `>= 17` rejected
/// - Offset must be in `[-14:00, +14:00]` with minutes `< 60`
/// - Normalized UTC timestamp must lie in `[0001-01-01T00:00:00Z, 9999-12-31T23:59:59.9999999Z]`
pub fn parse_stj_datetimeoffset_utc(s: &str) -> Option<Instant> {
    let b = s.as_bytes();
    // Minimum: "yyyy-MM-ddTHH:mmZ" = 17 chars
    if b.len() < 17 {
        return None;
    }
    if b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' {
        return None;
    }
    let year = parse_digits_u32(&b[0..4])? as i32;
    let month = parse_digits_u32(&b[5..7])? as u8;
    let day = parse_digits_u32(&b[8..10])? as u8;
    let hour = parse_digits_u32(&b[11..13])? as u8;
    let minute = parse_digits_u32(&b[14..16])? as u8;

    let mut pos = 16usize;
    let mut second: u8 = 0;
    let mut sub_ticks: u32 = 0;

    if pos < b.len() && b[pos] == b':' {
        if pos + 3 > b.len() {
            return None;
        }
        second = parse_digits_u32(&b[pos + 1..pos + 3])? as u8;
        pos += 3;
        if pos < b.len() && b[pos] == b'.' {
            pos += 1;
            let frac_start = pos;
            while pos < b.len() && b[pos].is_ascii_digit() {
                pos += 1;
            }
            let frac_len = pos - frac_start;
            if frac_len == 0 || frac_len > 16 {
                return None;
            }
            let take = frac_len.min(7);
            let mut val: u32 = 0;
            for &d in &b[frac_start..frac_start + take] {
                val = val * 10 + (d - b'0') as u32;
            }
            for _ in take..7 {
                val *= 10;
            }
            sub_ticks = val;
        }
    }

    // Mandatory timezone: uppercase 'Z' or '+'/'-' followed by HH or HH:MM
    if pos >= b.len() {
        return None;
    }
    let offset_ticks: i64 = match b[pos] {
        b'Z' => {
            if pos + 1 != b.len() {
                return None;
            }
            0
        }
        b'+' | b'-' => {
            let sign: i64 = if b[pos] == b'+' { 1 } else { -1 };
            let rest = &b[pos + 1..];
            let (oh, om) = if rest.len() == 2 {
                (parse_digits_u32(rest)?, 0u32)
            } else if rest.len() == 5 && rest[2] == b':' {
                (parse_digits_u32(&rest[0..2])?, parse_digits_u32(&rest[3..5])?)
            } else {
                return None;
            };
            if om > 59 || oh > 14 || (oh == 14 && om > 0) {
                return None;
            }
            sign * ((oh as i64) * TICKS_PER_HOUR + (om as i64) * TICKS_PER_MINUTE)
        }
        _ => return None,
    };

    let local = Instant::from_ymdhms_ticks(year, month, day, hour, minute, second, sub_ticks).ok()?;
    let utc_ticks = local.to_ticks().checked_sub(offset_ticks)?;
    Instant::from_ticks(utc_ticks).ok()
}

/// Parses SQLite UTC timestamp text (`yyyy-MM-dd HH:mm:ss[.FFFFFFF]` or `T` separator, no TZ = UTC).
pub fn parse_sqlite_utc_ticks_text(s: &str) -> Option<Instant> {
    let b = s.as_bytes();
    if b.len() < 19 {
        return None;
    }
    if b[4] != b'-' || b[7] != b'-' || (b[10] != b' ' && b[10] != b'T') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let year = parse_digits_u32(&b[0..4])? as i32;
    let month = parse_digits_u32(&b[5..7])? as u8;
    let day = parse_digits_u32(&b[8..10])? as u8;
    let hour = parse_digits_u32(&b[11..13])? as u8;
    let minute = parse_digits_u32(&b[14..16])? as u8;
    let second = parse_digits_u32(&b[17..19])? as u8;
    let mut pos = 19usize;
    let mut sub_ticks: u32 = 0;
    if pos < b.len() && b[pos] == b'.' {
        pos += 1;
        let frac_start = pos;
        while pos < b.len() && b[pos].is_ascii_digit() {
            pos += 1;
        }
        let frac_len = pos - frac_start;
        if frac_len == 0 || frac_len > 7 {
            return None;
        }
        let mut val: u32 = 0;
        for &d in &b[frac_start..pos] {
            val = val * 10 + (d - b'0') as u32;
        }
        for _ in frac_len..7 {
            val *= 10;
        }
        sub_ticks = val;
    }
    if pos < b.len() && b[pos] == b'Z' {
        pos += 1;
    }
    if pos != b.len() {
        return None;
    }
    Instant::from_ymdhms_ticks(year, month, day, hour, minute, second, sub_ticks).ok()
}

/// Returns true iff `s` is strictly canonical `yyyy-MM-dd HH:mm:ss[.FFFFFFF]` (space separator,
/// no trailing fractional zeros, no `T`/`Z` suffix) so SQLite BINARY text comparisons are exact.
pub fn is_canonical_utc_ticks_text_trimmed(s: &str) -> bool {
    match parse_sqlite_utc_ticks_text(s) {
        Some(inst) => inst.format_utc_ticks_text_trimmed() == s,
        None => false,
    }
}

fn parse_digits_u32(slice: &[u8]) -> Option<u32> {
    let mut v = 0u32;
    for &b in slice {
        if !b.is_ascii_digit() {
            return None;
        }
        v = v * 10 + (b - b'0') as u32;
    }
    Some(v)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instant_min_max_and_trimmed_fractions() {
        assert_eq!(Instant::MIN.format_utc_ticks_text_trimmed(), "0001-01-01 00:00:00");
        assert_eq!(Instant::MAX.format_utc_ticks_text_trimmed(), "9999-12-31 23:59:59.9999999");
        assert_eq!(parse_sqlite_utc_ticks_text("0001-01-01 00:00:00"), Some(Instant::MIN));
        assert_eq!(parse_sqlite_utc_ticks_text("9999-12-31 23:59:59.9999999"), Some(Instant::MAX));

        // Fractional lengths 0..=7
        for (input, expected) in [
            ("2026-11-04 03:02:23", "2026-11-04 03:02:23"),
            ("2026-11-04 03:02:23.5", "2026-11-04 03:02:23.5"),
            ("2026-11-04 03:02:23.5000000", "2026-11-04 03:02:23.5"),
            ("2026-11-04 03:02:23.577", "2026-11-04 03:02:23.577"),
            ("2026-11-04 03:02:26.527542", "2026-11-04 03:02:26.527542"),
            ("2026-11-06 08:33:02.4880478", "2026-11-06 08:33:02.4880478"),
        ] {
            let inst = parse_sqlite_utc_ticks_text(input).unwrap();
            assert_eq!(inst.format_utc_ticks_text_trimmed(), expected);
        }
        assert!(Instant::from_ticks(-1).is_err());
        assert!(Instant::from_ticks(MAX_INSTANT_TICKS + 1).is_err());
    }

    #[test]
    fn stj_datetimeoffset_golden_vectors() {
        // Matches Astra's .NET 10 experimental matrix verbatim!
        assert!(parse_stj_datetimeoffset_utc("2026-11-01").is_none());
        assert!(parse_stj_datetimeoffset_utc("2026-11-01T12:00:00").is_none());
        assert_eq!(
            parse_stj_datetimeoffset_utc("2026-11-01T12:00:00Z").unwrap().format_utc_ticks_text_trimmed(),
            "2026-11-01 12:00:00"
        );
        assert_eq!(
            parse_stj_datetimeoffset_utc("2026-11-01T12:00:00-03:00").unwrap().format_utc_ticks_text_trimmed(),
            "2026-11-01 15:00:00"
        );
        assert_eq!(
            parse_stj_datetimeoffset_utc("2026-11-01T12:00:00-03").unwrap().format_utc_ticks_text_trimmed(),
            "2026-11-01 15:00:00"
        );
        assert!(parse_stj_datetimeoffset_utc("2026-11-01T12:00:00-0300").is_none());
        assert!(parse_stj_datetimeoffset_utc("2026-11-01T12:00:00+14:01").is_none());
        assert!(parse_stj_datetimeoffset_utc("2026-11-01T12:00:00z").is_none());
        assert!(parse_stj_datetimeoffset_utc("2026-11-01t12:00:00Z").is_none());
        assert_eq!(
            parse_stj_datetimeoffset_utc("2026-11-01T12:00Z").unwrap().format_utc_ticks_text_trimmed(),
            "2026-11-01 12:00:00"
        );
        assert_eq!(
            parse_stj_datetimeoffset_utc("2026-11-01T12:00:00.12345678Z").unwrap().format_utc_ticks_text_trimmed(),
            "2026-11-01 12:00:00.1234567"
        );
        assert!(parse_stj_datetimeoffset_utc("2026-11-01T12:00:00.1234567890123456Z").is_some());
        assert!(parse_stj_datetimeoffset_utc("2026-11-01T12:00:00.12345678901234567Z").is_none());
        assert!(parse_stj_datetimeoffset_utc("0001-01-01T00:00:00+01:00").is_none());
        assert!(parse_stj_datetimeoffset_utc("9999-12-31T23:59:59-01:00").is_none());
    }

    #[test]
    fn uuid_strict_d_format() {
        let u = Uuid::parse_d("12345678-9ABC-4DEF-8012-3456789ABCDE").unwrap();
        assert_eq!(u.format_upper_d(), "12345678-9ABC-4DEF-8012-3456789ABCDE");
        assert_eq!(u.format_lower_d(), "12345678-9abc-4def-8012-3456789abcde");
        assert!(Uuid::parse_d("123456789abc4def80123456789abcde").is_none());
        assert!(Uuid::parse_d("{12345678-9ABC-4DEF-8012-3456789ABCDE}").is_none());
        assert!(Uuid::parse_d(" 12345678-9ABC-4DEF-8012-3456789ABCDE ").is_none());
    }
}
