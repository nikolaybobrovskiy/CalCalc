//! Invariant System.Decimal number conversion. Never pass through binary floating point.
use crate::decimal96::Dec96;

const MAX: u128 = (1 << 96) - 1;

/// The default invariant decimal format preserves scale (including for zero).
pub fn format(value: Dec96) -> String {
    let n = (value.hi as u128) << 64 | (value.mid as u128) << 32 | value.lo as u128;
    let scale = ((value.flags >> 16) & 255) as usize;
    let mut digits = format!("{:0width$}", n, width = scale + 1);
    if scale != 0 {
        digits.insert(digits.len() - scale, '.');
    }
    if n != 0 && value.flags >> 31 != 0 {
        digits.insert(0, '-');
    }
    digits
}

/// Invariant floating **text** grammar; do not relax JSON or storage syntax.
pub fn parse_invariant(s: &str) -> Option<Dec96> {
    let s = s.trim();
    let sign = if s.starts_with('-') { "-" } else { "" };
    let unsigned = s.strip_prefix(['+', '-']).unwrap_or(s);
    let end = unsigned.find(['e', 'E']).unwrap_or(unsigned.len());
    let (m, exp) = unsigned.split_at(end);
    if m.is_empty() || m == "." || m.starts_with(['+', '-']) || m.matches('.').count() > 1 {
        return None;
    }
    let prefix = if m.starts_with('.') { "0" } else { "" };
    parse(
        &format!("{sign}{prefix}{}{exp}", m.strip_suffix('.').unwrap_or(m)),
        true,
    )
}

/// JSON syntax is checked by the tokenizer. SQLite accepts only fixed-point text.
/// Keep at most 29 significant digits and a guard digit + sticky bit; round once
/// from the original digits at the highest representable scale (ties to even).
pub fn parse(text: &str, allow_exponent: bool) -> Option<Dec96> {
    let unsigned = text.strip_prefix('-').unwrap_or(text);
    let (mantissa, exponent) = match unsigned.split_once(['e', 'E']) {
        Some((m, e)) if allow_exponent => {
            let digits = e.strip_prefix(['+', '-']).unwrap_or(e);
            if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            // Clamp before doing any scale math; work is bounded even for 1e999999999.
            let exp = digits.bytes().fold(0i64, |v, b| {
                (v * 10 + i64::from(b - b'0')).min(i64::MAX / 16)
            });
            (m, if e.starts_with('-') { -exp } else { exp })
        }
        Some(_) => return None,
        None => (unsigned, 0),
    };
    let (whole, fraction) = match mantissa.split_once('.') {
        Some((_, "")) => return None,
        Some(pair) => pair,
        None => (mantissa, ""),
    };
    if whole.is_empty() {
        return None;
    }
    let mut prefix = [0u8; 30];
    let mut count = 0i64;
    let mut sticky = false;
    for b in whole.bytes().chain(fraction.bytes()) {
        if !b.is_ascii_digit() {
            return None;
        }
        if count == 0 && b == b'0' {
            continue;
        }
        if let Some(slot) = prefix.get_mut(count as usize) {
            *slot = b - b'0';
        } else {
            sticky |= b != b'0';
        }
        count += 1;
    }
    let scale = fraction.len() as i64 - exponent;
    let integral = count - scale;
    let sign = if text.starts_with('-') { 1 << 31 } else { 0 };
    if count == 0 || integral < -28 {
        return Some(Dec96::from_parts(
            0,
            0,
            0,
            sign | (scale.clamp(0, 28) as u32) << 16,
        ));
    }
    if integral > 29 {
        return None;
    }
    let mut target = scale.clamp(0, 28).min(29 - integral);
    loop {
        let keep = (integral + target) as usize;
        let mut n = prefix[..keep]
            .iter()
            .fold(0u128, |v, &d| v * 10 + u128::from(d));
        let guard = prefix[keep];
        if guard > 5
            || (guard == 5 && (n % 2 != 0 || sticky || prefix[keep + 1..].iter().any(|&d| d != 0)))
        {
            n += 1;
        }
        if n <= MAX {
            return Some(Dec96::from_parts(
                n as u32,
                (n >> 32) as u32,
                (n >> 64) as u32,
                sign | (target as u32) << 16,
            ));
        }
        if target == 0 {
            return None;
        }
        target -= 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{json_encode, json_parse};

    #[test]
    fn invariant_text_does_not_relax_json() {
        for (s, n) in [(" +.25e1 ", "2.5"), ("-2.", "-2"), ("1.e-1", "0.1")] {
            assert_eq!(format(parse_invariant(s).unwrap()), n);
            assert!(json_parse::<Dec96>(s).is_err());
        }
        for bad in ["1.2.", "1..", "1,2", "--1", "+-2", ".", "1e"] {
            assert!(parse_invariant(bad).is_none());
        }
    }

    #[test]
    fn strict_numbers_and_scale() {
        for (text, expected) in [
            ("0", "0"),
            ("-0.00", "0.00"),
            ("-12.3450", "-12.3450"),
            ("1.250e2", "125.0"),
            ("1e10", "10000000000"),
            ("5e-29", "0.0000000000000000000000000000"),
            ("1.5e-28", "0.0000000000000000000000000002"),
            (
                "5.0000000000000000000000000000001e-29",
                "0.0000000000000000000000000001",
            ),
            (
                "79228162514264337593543950335",
                "79228162514264337593543950335",
            ),
            (
                "7922816251426433759354395033.55",
                "7922816251426433759354395034",
            ),
        ] {
            let value = json_parse::<Option<Dec96>>(text).unwrap();
            assert_eq!(json_encode(&value), expected, "{text}");
        }
        assert_eq!(json_parse::<Option<Dec96>>("null").unwrap(), None);
        for text in [
            "\"1.2\"",
            "true",
            "1e999999999999999999999",
            "79228162514264337593543950336",
        ] {
            assert!(json_parse::<Option<Dec96>>(text).is_err());
        }
    }
}
