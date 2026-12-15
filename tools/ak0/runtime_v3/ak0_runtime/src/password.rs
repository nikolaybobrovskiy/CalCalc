//! Identity v3 wire format: network-order PRF, iteration count and salt length.
//! RFC 2104 keyed states are cloned, not recomputed in each RFC 8018 round.
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{digest::Output, Digest, Sha256, Sha512};
#[cfg(feature = "fault-injection")]
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::sync::Semaphore;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PasswordVerify {
    Invalid,
    Valid,
    ValidNeedsRehash,
}

pub(crate) fn equal(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b) {
        diff |= std::hint::black_box(x ^ y);
    }
    std::hint::black_box(diff) == 0
}

fn hmac<D: Digest + Clone, const N: usize>(key: &[u8]) -> impl Fn(&[u8]) -> Output<D> {
    let mut pad = [0x36; N];
    let digest;
    let key = if key.len() > N {
        digest = D::digest(key);
        digest.as_slice()
    } else {
        key
    };
    for (p, b) in pad.iter_mut().zip(key) {
        *p ^= b;
    }
    let inner = D::new().chain_update(pad);
    for p in &mut pad {
        *p ^= 0x36 ^ 0x5c;
    }
    let outer = D::new().chain_update(pad);
    move |msg| {
        outer
            .clone()
            .chain_update(inner.clone().chain_update(msg).finalize())
            .finalize()
    }
}

pub(crate) fn sign(key: &[u8], data: &[u8]) -> [u8; 32] {
    hmac::<Sha256, 64>(key)(data).into()
}

fn derive<D: Digest + Clone, const N: usize>(
    plain: &str,
    salt: &[u8],
    rounds: u32,
    out: &mut [u8],
) {
    let mac = hmac::<D, N>(plain.as_bytes());
    for (i, dst) in out.chunks_mut(<D as Digest>::output_size()).enumerate() {
        let mut u = mac(&[salt, &(i as u32 + 1).to_be_bytes()].concat());
        let mut block = u.clone();
        for _ in 1..rounds {
            u = mac(&u);
            for (b, x) in block.iter_mut().zip(u.iter()) {
                *b ^= x;
            }
        }
        dst.copy_from_slice(&block[..dst.len()]);
    }
}

fn encode(plain: &str, rounds: u32) -> String {
    let mut record = [0u8; 61];
    record[0] = 1;
    record[1..5].copy_from_slice(&2u32.to_be_bytes());
    record[5..9].copy_from_slice(&rounds.to_be_bytes());
    record[9..13].copy_from_slice(&16u32.to_be_bytes());
    let (header, key) = record.split_at_mut(29);
    getrandom::fill(&mut header[13..]).expect("OS randomness unavailable");
    derive::<Sha512, 128>(plain, &header[13..], rounds, key);
    STANDARD.encode(record)
}

fn verify(encoded: &str, plain: &str, target: u32) -> Option<PasswordVerify> {
    if encoded.len() > 4096 {
        return None;
    }
    let record = STANDARD.decode(encoded).ok()?;
    if record.first() != Some(&1) || record.len() < 45 {
        return None;
    }
    let word = |i: usize| u32::from_be_bytes(record[i..i + 4].try_into().unwrap());
    let (prf, rounds, len) = (word(1), word(5), word(9) as usize);
    if len < 16 || len > record.len() - 29 || rounds == 0 {
        return None;
    }
    let (salt, expected) = record[13..].split_at(len);
    // Bound the *total* work even for a corrupt record with a long subkey.
    let size = match prf {
        1 => 32,
        2 => 64,
        _ => return None,
    };
    if expected.len().div_ceil(size) as u64 * u64::from(rounds) > 2_000_000 {
        return None;
    }
    let mut actual = vec![0; expected.len()];
    if prf == 1 {
        derive::<Sha256, 64>(plain, salt, rounds, &mut actual);
    } else {
        derive::<Sha512, 128>(plain, salt, rounds, &mut actual);
    }
    Some(if !equal(&actual, expected) {
        PasswordVerify::Invalid
    } else if prf == 1 || rounds < target {
        PasswordVerify::ValidNeedsRehash
    } else {
        PasswordVerify::Valid
    })
}

/// Opt-in password work. Permits stay with blocking jobs even if HTTP is cancelled.
#[derive(Debug)]
pub struct PasswordPolicy {
    rounds: u32,
    slots: Arc<Semaphore>,
    #[cfg(feature = "fault-injection")]
    verify_calls: AtomicUsize,
}

impl PasswordPolicy {
    pub fn new(rounds: u32) -> Result<Self, &'static str> {
        if !(100_000..=2_000_000).contains(&rounds) {
            return Err("invalid password cost");
        }
        let n = std::thread::available_parallelism().map_or(1, usize::from);
        Ok(Self {
            rounds,
            slots: Arc::new(Semaphore::new(n)),
            #[cfg(feature = "fault-injection")]
            verify_calls: AtomicUsize::new(0),
        })
    }

    async fn run<T: Send + 'static>(&self, f: impl FnOnce(u32) -> T + Send + 'static) -> T {
        let permit = self.slots.clone().acquire_owned().await.unwrap();
        let rounds = self.rounds;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            f(rounds)
        })
        .await
        .expect("password worker failed")
    }

    pub async fn hash(&self, plain: String) -> String {
        self.run(move |n| encode(&plain, n)).await
    }

    /// Per-policy test observation, including dummy work and calls waiting for a slot.
    #[cfg(feature = "fault-injection")]
    pub fn verify_calls(&self) -> usize {
        self.verify_calls.load(Ordering::Relaxed)
    }

    pub async fn verify(&self, encoded: String, plain: String) -> PasswordVerify {
        #[cfg(feature = "fault-injection")]
        self.verify_calls.fetch_add(1, Ordering::Relaxed);
        self.run(move |n| {
            verify(&encoded, &plain, n).unwrap_or_else(|| {
                // Missing or malformed credentials take the normal password-work path.
                let mut dummy = [0; 32];
                derive::<Sha512, 128>(&plain, &[0; 16], n, &mut dummy);
                std::hint::black_box(dummy);
                PasswordVerify::Invalid
            })
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_answers_and_upgrade_policy() {
        assert_eq!(
            hex::encode(sign(&[0x0b; 20], b"Hi There")),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
        let plain = "🔑 длинный пароль";
        // Independent hashlib vectors; SHA-256 spans two PBKDF2 blocks.
        for (encoded, result) in [
            ("AQAAAAEAAAbXAAAAEAABAgMEBQYHCAkKCwwNDg9dkfDYQATE15446D/SFf1l4uTmw29qVXuGaIzi4fMixxrKmpJS13DBh8SwQOn/39k=", PasswordVerify::ValidNeedsRehash),
            ("AQAAAAIAAAbXAAAAEAABAgMEBQYHCAkKCwwNDg8EUUIsknXgPB3gVcnfbQcxvFX3RNq6DzOLapTCwLC9/gIPD0x0LgO5cHQQs3VUQ8Y=", PasswordVerify::Valid),
        ] {
            assert_eq!(verify(encoded, plain, 1751), Some(result));
            assert_eq!(verify(encoded, plain, 1752), Some(PasswordVerify::ValidNeedsRehash));
            assert_eq!(verify(encoded, "wrong", 1751), Some(PasswordVerify::Invalid));
        }
    }

    #[test]
    fn bounds_and_fresh_salts() {
        let long = "λ".repeat(128);
        let hash = encode(&long, 10);
        assert_ne!(hash, encode(&long, 10));
        assert_eq!(verify(&hash, &long, 10), Some(PasswordVerify::Valid));
        for i in [0, 1, 5, 9] {
            let mut bytes = STANDARD.decode(&hash).unwrap();
            bytes[i] = 255;
            assert_eq!(verify(&STANDARD.encode(bytes), &long, 10), None);
        }
        assert_eq!(verify("!", "", 10), None);
        assert!(PasswordPolicy::new(0).is_err());
    }
}
