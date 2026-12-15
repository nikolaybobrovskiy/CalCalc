//! UTC Clock trait (`SystemUtcClock` for production, `FakeClock` for deterministic tests).

use std::sync::atomic::{AtomicI64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use ak0_compat::Instant;

pub trait Clock: Send + Sync + 'static {
    fn utc_now(&self) -> Instant;

    fn local_today(&self) -> ak0_compat::Date {
        let (y, m, d, ..) = self.utc_now().to_ymdhms_ticks();
        ak0_compat::Date::from_ymd(y, m, d).unwrap()
    }
}

pub struct SystemUtcClock;

impl Clock for SystemUtcClock {
    #[cfg(windows)]
    fn local_today(&self) -> ak0_compat::Date {
        let mut t = std::mem::MaybeUninit::uninit();
        // SAFETY: GetLocalTime always initializes the provided SYSTEMTIME.
        let t = unsafe {
            windows_sys::Win32::System::SystemInformation::GetLocalTime(t.as_mut_ptr());
            t.assume_init()
        };
        ak0_compat::Date::from_ymd(t.wYear.into(), t.wMonth as u8, t.wDay as u8).unwrap()
    }

    #[cfg(unix)]
    fn local_today(&self) -> ak0_compat::Date {
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs() as libc::time_t;
        let mut t = std::mem::MaybeUninit::uninit();
        // SAFETY: localtime_r writes into our own tm and returns null on error.
        let t = unsafe {
            assert!(!libc::localtime_r(&secs, t.as_mut_ptr()).is_null());
            t.assume_init()
        };
        ak0_compat::Date::from_ymd(t.tm_year + 1900, (t.tm_mon + 1) as u8, t.tm_mday as u8).unwrap()
    }

    fn utc_now(&self) -> Instant {
        let dur = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock before UNIX_EPOCH");
        Instant::from_unix_secs_and_nanos(dur.as_secs() as i64, dur.subsec_nanos())
            .expect("system clock out of 0001..=9999 Instant range")
    }
}

/// Deterministic controllable UTC clock for exact LWW / tie-breaking tests.
pub struct FakeClock {
    ticks: AtomicI64,
    step_ticks: AtomicI64,
}

impl FakeClock {
    pub fn fixed(instant: Instant) -> Self {
        Self {
            ticks: AtomicI64::new(instant.to_ticks()),
            step_ticks: AtomicI64::new(0),
        }
    }

    pub fn stepping(start: Instant, step_ticks: i64) -> Self {
        Self {
            ticks: AtomicI64::new(start.to_ticks()),
            step_ticks: AtomicI64::new(step_ticks),
        }
    }

    pub fn set(&self, instant: Instant) {
        self.ticks.store(instant.to_ticks(), Ordering::SeqCst);
    }

    pub fn advance_ticks(&self, delta: i64) {
        self.ticks.fetch_add(delta, Ordering::SeqCst);
    }
}

impl Clock for FakeClock {
    fn utc_now(&self) -> Instant {
        let step = self.step_ticks.load(Ordering::SeqCst);
        let cur = if step == 0 {
            self.ticks.load(Ordering::SeqCst)
        } else {
            self.ticks.fetch_add(step, Ordering::SeqCst)
        };
        Instant::from_ticks(cur).expect("FakeClock out of Instant range")
    }
}
