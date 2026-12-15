//! Bounded, process-local admission control. An in-flight attempt already costs a slot.
use serde::Deserialize;
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Limits {
    pub window_seconds: u32,
    pub max_buckets: usize,
    pub subject: usize,
    pub address: usize,
    pub global: usize,
    pub sliding: bool,
}

#[derive(Debug, Default)]
struct Buckets {
    serial: u64,
    entries: HashMap<String, VecDeque<(Instant, u64)>>,
}

#[derive(Debug)]
pub struct Limiter {
    policy: Limits,
    buckets: Mutex<Buckets>,
}

/// Consumed only once; dropping (including cancellation) counts as failure.
#[derive(Debug)]
pub struct Reservation(Arc<Limiter>, [String; 3], u64);

impl Limiter {
    pub fn new(policy: Limits) -> Arc<Self> {
        Arc::new(Self {
            policy,
            buckets: Mutex::default(),
        })
    }

    pub fn reserve(self: &Arc<Self>, key: &str, address: &str) -> Option<Reservation> {
        self.at(key, address, Instant::now())
    }

    fn at(self: &Arc<Self>, key: &str, address: &str, now: Instant) -> Option<Reservation> {
        let p = &self.policy;
        let mut state = self.buckets.lock().ok()?;
        state.entries.retain(|_, q| {
            while q.front().is_some_and(|(expiry, _)| *expiry <= now) {
                q.pop_front();
            }
            !q.is_empty()
        });
        let keys = [format!("s:{key}"), format!("a:{address}"), "*".to_owned()];
        let mut count = state.entries.len();
        for (k, limit) in keys.iter().zip([p.subject, p.address, p.global]) {
            let bucket = state.entries.get(k);
            if bucket.map_or(0, VecDeque::len) >= limit {
                return None;
            }
            count += usize::from(bucket.is_none());
        }
        if count > p.max_buckets || p.window_seconds == 0 {
            return None;
        }
        state.serial = state.serial.checked_add(1)?;
        let serial = state.serial;
        let expires = now + Duration::from_secs(p.window_seconds.into());
        for k in &keys {
            let q = state.entries.entry(k.clone()).or_default();
            let expiry = if p.sliding {
                expires
            } else {
                q.front().map_or(expires, |x| x.0)
            };
            q.push_back((expiry, serial));
        }
        Some(Reservation(self.clone(), keys, serial))
    }
}

impl Reservation {
    pub fn refund(self) {
        if let Ok(mut state) = self.0.buckets.lock() {
            for k in self.1 {
                if let Some(q) = state.entries.get_mut(&k) {
                    q.retain(|(_, serial)| *serial != self.2);
                    if q.is_empty() {
                        state.entries.remove(&k);
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn limits(sliding: bool) -> Limits {
        Limits {
            window_seconds: 10,
            max_buckets: 9,
            subject: 2,
            address: 3,
            global: 4,
            sliding,
        }
    }

    #[test]
    fn old_refund_cannot_erase_new_failures() {
        for sliding in [false, true] {
            let l = Limiter::new(limits(sliding));
            let t = Instant::now();
            let first = l.at("x", "y", t).unwrap();
            l.at("x", "y", t + Duration::from_secs(8)).unwrap();
            let later = t + Duration::from_secs(10);
            l.at("x", "y", later).unwrap();
            first.refund();
            assert_eq!(l.at("x", "y", later).is_none(), sliding);
        }
    }

    #[test]
    fn atomic_three_way_reservation() {
        let l = Limiter::new(limits(false));
        let ok = l.reserve("x", "a").unwrap();
        l.reserve("x", "b").unwrap();
        assert!(l.reserve("x", "c").is_none());
        ok.refund();
        l.reserve("x", "b").unwrap();
        l.reserve("y", "b").unwrap();
        assert!(l.reserve("z", "b").is_none());
        l.reserve("z", "c").unwrap();
        assert!(l.reserve("zz", "d").is_none());
        let tiny = Limiter::new(Limits {
            max_buckets: 3,
            ..limits(false)
        });
        tiny.reserve("x", "y").unwrap();
        assert!(tiny.reserve("x", "z").is_none());
    }
}
