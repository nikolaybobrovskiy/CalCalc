//! Invariant, non-expanding casing for identifier keys. No locale or case folding.

pub fn str_has_control(s: &str) -> bool {
    s.chars().any(char::is_control)
}

pub fn str_to_upper(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            // Invariant mode does not turn dotless i into ASCII I.
            '\u{131}' => c,
            // Greek iota subscripts have a simple uppercase in addition to
            // Unicode's full, expanding mapping.
            '\u{1f80}'..='\u{1f87}' | '\u{1f90}'..='\u{1f97}' | '\u{1fa0}'..='\u{1fa7}' => {
                char::from_u32(c as u32 + 8).unwrap()
            }
            '\u{1fb3}' => '\u{1fbc}',
            '\u{1fc3}' => '\u{1fcc}',
            '\u{1ff3}' => '\u{1ffc}',
            _ => {
                let mut upper = c.to_uppercase();
                let first = upper.next().unwrap();
                if upper.next().is_none() {
                    first
                } else {
                    c
                }
            }
        })
        .collect()
}

#[test]
fn invariant_keys_and_controls() {
    assert_eq!(str_to_upper("ёж ıi ß ﬂ 🙂 ᾀ"), "ЁЖ ıI ß ﬂ 🙂 ᾈ");
    assert!(str_has_control("a\u{85}"));
    assert!(str_has_control("\t"));
    assert!(!str_has_control("a 🙂"));
}
