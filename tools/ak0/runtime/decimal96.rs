#[allow(dead_code)]
pub mod decimal96 {
    //! Pure safe Rust .NET-compatible 96-bit decimal arithmetic (`std` only).
    //!
    //! Layout matches `System.Decimal.GetBits()` word-for-word: `[lo, mid, hi, flags]`.
    //! All functions return `Result<_, i32>` with canonical AK0 ABI v2 status codes.

    pub const STATUS_OK: i32 = 0;
    pub const STATUS_PRECONDITION_FAILED: i32 = 1;
    pub const STATUS_INVALID_BUFFER: i32 = 2;
    pub const STATUS_PANIC: i32 = 3;
    pub const STATUS_DECIMAL_OVERFLOW: i32 = 4;
    pub const STATUS_DIVIDE_BY_ZERO: i32 = 5;
    pub const STATUS_INVALID_DECIMAL: i32 = 6;

    pub const ROUND_TO_EVEN: i64 = 0;
    pub const ROUND_AWAY_FROM_ZERO: i64 = 1;

    const SIGN_MASK: u32 = 0x8000_0000;
    const SCALE_MASK: u32 = 0x00FF_0000;
    const RESERVED_MASK: u32 = !(SIGN_MASK | SCALE_MASK);
    const MAX_SCALE: u8 = 28;
    const MAX_U96: u128 = (1u128 << 96) - 1;

    const POW10: [u128; 29] = [
        1,
        10,
        100,
        1_000,
        10_000,
        100_000,
        1_000_000,
        10_000_000,
        100_000_000,
        1_000_000_000,
        10_000_000_000,
        100_000_000_000,
        1_000_000_000_000,
        10_000_000_000_000,
        100_000_000_000_000,
        1_000_000_000_000_000,
        10_000_000_000_000_000,
        100_000_000_000_000_000,
        1_000_000_000_000_000_000,
        10_000_000_000_000_000_000,
        100_000_000_000_000_000_000,
        1_000_000_000_000_000_000_000,
        10_000_000_000_000_000_000_000,
        100_000_000_000_000_000_000_000,
        1_000_000_000_000_000_000_000_000,
        10_000_000_000_000_000_000_000_000,
        100_000_000_000_000_000_000_000_000,
        1_000_000_000_000_000_000_000_000_000,
        10_000_000_000_000_000_000_000_000_000,
    ];

    #[repr(C)]
    #[derive(Copy, Clone, Debug, PartialEq, Eq, Default)]
    pub struct Dec96 {
        pub lo: u32,
        pub mid: u32,
        pub hi: u32,
        pub flags: u32,
    }

    const _: () = assert!(core::mem::size_of::<Dec96>() == 16);
    const _: () = assert!(core::mem::align_of::<Dec96>() == 4);

    impl Dec96 {
        pub const fn from_parts(lo: u32, mid: u32, hi: u32, flags: u32) -> Self {
            Self { lo, mid, hi, flags }
        }
    }

    #[derive(Copy, Clone, Debug, PartialEq, Eq)]
    struct Unpacked {
        m: u128, // always <= MAX_U96
        scale: u8,
        neg: bool,
    }

    impl Unpacked {
        fn from_raw(raw: Dec96) -> Result<Self, i32> {
            if (raw.flags & RESERVED_MASK) != 0 {
                return Err(STATUS_INVALID_DECIMAL);
            }
            let scale = ((raw.flags >> 16) & 0xFF) as u8;
            if scale > MAX_SCALE {
                return Err(STATUS_INVALID_DECIMAL);
            }
            let neg = (raw.flags & SIGN_MASK) != 0;
            let m = (raw.lo as u128) | ((raw.mid as u128) << 32) | ((raw.hi as u128) << 64);
            Ok(Self { m, scale, neg })
        }

        fn to_raw(self) -> Dec96 {
            debug_assert!(self.m <= MAX_U96);
            debug_assert!(self.scale <= MAX_SCALE);
            let lo = self.m as u32;
            let mid = (self.m >> 32) as u32;
            let hi = (self.m >> 64) as u32;
            let flags = ((self.scale as u32) << 16) | if self.neg { SIGN_MASK } else { 0 };
            Dec96 { lo, mid, hi, flags }
        }
    }

    /// Minimal exact unsigned 256-bit integer (four u64 limbs, little-endian).
    #[derive(Copy, Clone, Debug, PartialEq, Eq)]
    struct U256([u64; 4]);

    impl U256 {
        fn from_u128(v: u128) -> Self {
            Self([v as u64, (v >> 64) as u64, 0, 0])
        }

        fn is_zero(self) -> bool {
            (self.0[0] | self.0[1] | self.0[2] | self.0[3]) == 0
        }

        fn fits_u96(self) -> bool {
            self.0[3] == 0 && self.0[2] == 0 && (self.0[1] >> 32) == 0
        }

        fn to_u128_unchecked(self) -> u128 {
            debug_assert!(self.0[2] == 0 && self.0[3] == 0);
            (self.0[0] as u128) | ((self.0[1] as u128) << 64)
        }

        fn cmp_val(self, other: Self) -> i64 {
            for i in (0..4).rev() {
                if self.0[i] < other.0[i] {
                    return -1;
                }
                if self.0[i] > other.0[i] {
                    return 1;
                }
            }
            0
        }

        fn add(self, other: Self) -> Self {
            let mut out = [0u64; 4];
            let mut carry = 0u128;
            for i in 0..4 {
                let sum = (self.0[i] as u128) + (other.0[i] as u128) + carry;
                out[i] = sum as u64;
                carry = sum >> 64;
            }
            debug_assert!(carry == 0);
            Self(out)
        }

        fn sub(self, other: Self) -> Self {
            debug_assert!(self.cmp_val(other) >= 0);
            let mut out = [0u64; 4];
            let mut borrow = 0i128;
            for i in 0..4 {
                let diff = (self.0[i] as i128) - (other.0[i] as i128) - borrow;
                if diff < 0 {
                    out[i] = (diff + (1i128 << 64)) as u64;
                    borrow = 1;
                } else {
                    out[i] = diff as u64;
                    borrow = 0;
                }
            }
            debug_assert!(borrow == 0);
            Self(out)
        }

        fn mul_u128(a: u128, b: u128) -> Self {
            let a0 = a as u64 as u128;
            let a1 = (a >> 64) as u128;
            let b0 = b as u64 as u128;
            let b1 = (b >> 64) as u128;

            let p00 = a0 * b0;
            let p01 = a0 * b1;
            let p10 = a1 * b0;
            let p11 = a1 * b1;

            let l0 = p00 as u64;
            let mid1 = (p00 >> 64) + (p01 as u64 as u128) + (p10 as u64 as u128);
            let l1 = mid1 as u64;
            let mid2 = (mid1 >> 64) + (p01 >> 64) + (p10 >> 64) + (p11 as u64 as u128);
            let l2 = mid2 as u64;
            let l3 = ((mid2 >> 64) + (p11 >> 64)) as u64;
            Self([l0, l1, l2, l3])
        }

        fn div_rem_u64(self, d: u64) -> (Self, u64) {
            debug_assert!(d > 0);
            let d128 = d as u128;
            let mut q = [0u64; 4];
            let mut rem = 0u128;
            for i in (0..4).rev() {
                let cur = (rem << 64) | (self.0[i] as u128);
                q[i] = (cur / d128) as u64;
                rem = cur % d128;
            }
            (Self(q), rem as u64)
        }

        fn add_u64(self, rhs: u64) -> Self {
            let mut out = self.0;
            let mut carry = rhs as u128;
            for limb in &mut out {
                let sum = (*limb as u128) + carry;
                *limb = sum as u64;
                carry = sum >> 64;
                if carry == 0 {
                    break;
                }
            }
            debug_assert!(carry == 0);
            Self(out)
        }
    }

    /// Divide `val` by 10^k with exact single-rounded Banker's rounding (ToEven).
    fn div_pow10_round_to_even(mut val: U256, k: u32) -> U256 {
        if k == 0 {
            return val;
        }
        let mut sticky = false;
        let mut rem_digits = k;
        while rem_digits > 1 {
            let chunk = (rem_digits - 1).min(9);
            let div = POW10[chunk as usize] as u64;
            let (q, r) = val.div_rem_u64(div);
            if r != 0 {
                sticky = true;
            }
            val = q;
            rem_digits -= chunk;
        }
        let (mut q, last_digit) = val.div_rem_u64(10);
        let round_up = last_digit > 5 || (last_digit == 5 && (sticky || (q.0[0] & 1) == 1));
        if round_up {
            q = q.add_u64(1);
        }
        q
    }

    /// Reduce a positive U256 magnitude with current `scale` into `(u128 <= MAX_U96, scale <= 28)`
    /// using exact single-rounded ToEven, matching .NET `DecCalc.ScaleResult`.
    fn scale_to_u96(val: U256, scale: i32) -> Result<(u128, u8), i32> {
        if val.is_zero() {
            let sc = scale.clamp(0, MAX_SCALE as i32) as u8;
            return Ok((0, sc));
        }
        let mut drop: u32 = if scale > MAX_SCALE as i32 {
            (scale - MAX_SCALE as i32) as u32
        } else {
            0
        };

        // Callers pass at most 192-bit products (96x96) or 190-bit aligned sums/differences.
        loop {
            if (drop as i32) > scale {
                return Err(STATUS_DECIMAL_OVERFLOW);
            }
            let rounded = div_pow10_round_to_even(val, drop);
            if rounded.fits_u96() {
                let final_scale = (scale - drop as i32) as u8;
                return Ok((rounded.to_u128_unchecked(), final_scale));
            }
            drop += 1;
            if (drop as i32) > scale {
                return Err(STATUS_DECIMAL_OVERFLOW);
            }
        }
    }

    fn cmp_unpacked(a: Unpacked, b: Unpacked) -> i64 {
        if a.m == 0 && b.m == 0 {
            return 0;
        }
        if a.m == 0 {
            return if b.neg { 1 } else { -1 };
        }
        if b.m == 0 {
            return if a.neg { -1 } else { 1 };
        }
        if a.neg != b.neg {
            return if a.neg { -1 } else { 1 };
        }
        let mag_cmp = if a.scale == b.scale {
            a.m.cmp(&b.m) as i64
        } else if a.scale > b.scale {
            let diff = (a.scale - b.scale) as usize;
            let va = U256::from_u128(a.m);
            let vb = U256::mul_u128(b.m, POW10[diff]);
            va.cmp_val(vb)
        } else {
            let diff = (b.scale - a.scale) as usize;
            let va = U256::mul_u128(a.m, POW10[diff]);
            let vb = U256::from_u128(b.m);
            va.cmp_val(vb)
        };
        if a.neg { -mag_cmp } else { mag_cmp }
    }

    fn add_sub_unpacked(mut a: Unpacked, mut b: Unpacked, is_sub: bool) -> Result<Unpacked, i32> {
        if is_sub {
            b.neg = !b.neg;
        }

        let orig_eq_scale = a.scale == b.scale;
        if a.scale < b.scale {
            core::mem::swap(&mut a, &mut b);
        }

        if a.m == 0 && b.m == 0 {
            return Ok(Unpacked {
                m: 0,
                scale: a.scale,
                neg: a.neg,
            });
        }

        let diff = (a.scale - b.scale) as usize;
        let va = U256::from_u128(a.m);
        let vb = if diff == 0 {
            U256::from_u128(b.m)
        } else {
            U256::mul_u128(b.m, POW10[diff])
        };

        if a.neg == b.neg {
            let sum = va.add(vb);
            let (m, scale) = scale_to_u96(sum, a.scale as i32)?;
            Ok(Unpacked {
                m,
                scale,
                neg: a.neg,
            })
        } else {
            let ord = va.cmp_val(vb);
            if ord == 0 {
                // Matches .NET DecCalc.DecAddSub sign on exact non-zero cancellation:
                // equal scales keep the original left operand's sign;
                // unequal scales keep the smaller-scale operand's sign (after sub sign flip).
                let zero_neg = if orig_eq_scale { a.neg } else { b.neg };
                return Ok(Unpacked {
                    m: 0,
                    scale: a.scale,
                    neg: zero_neg,
                });
            }
            let (mag, neg) = if ord > 0 {
                (va.sub(vb), a.neg)
            } else {
                (vb.sub(va), b.neg)
            };
            let (m, scale) = scale_to_u96(mag, a.scale as i32)?;
            Ok(Unpacked { m, scale, neg })
        }
    }

    fn mul_unpacked(a: Unpacked, b: Unpacked) -> Result<Unpacked, i32> {
        let neg = a.neg ^ b.neg;
        let scale_sum = (a.scale as i32) + (b.scale as i32);
        let a_wide = a.m > u32::MAX as u128;
        let b_wide = b.m > u32::MAX as u128;

        // Matches .NET DecCalc.VarDecMul 32x32 fast path:
        // any 32x32 product with scale > 47 (28 + 19) is guaranteed < 0.5e-28 and returns canonical +0.
        if !a_wide && !b_wide && scale_sum > 47 {
            return Ok(Unpacked {
                m: 0,
                scale: 0,
                neg: false,
            });
        }

        if a.m == 0 || b.m == 0 {
            if !a_wide && !b_wide {
                let sc = scale_sum.min(MAX_SCALE as i32) as u8;
                return Ok(Unpacked {
                    m: 0,
                    scale: sc,
                    neg,
                });
            } else {
                return Ok(Unpacked {
                    m: 0,
                    scale: 0,
                    neg: false,
                });
            }
        }

        let prod = U256::mul_u128(a.m, b.m);
        let (m, scale) = scale_to_u96(prod, scale_sum)?;
        Ok(Unpacked { m, scale, neg })
    }

    fn div_unpacked(a: Unpacked, b: Unpacked) -> Result<Unpacked, i32> {
        if b.m == 0 {
            return Err(STATUS_DIVIDE_BY_ZERO);
        }
        let neg = a.neg ^ b.neg;
        let mut scale: i32 = (a.scale as i32) - (b.scale as i32);

        if a.m == 0 {
            let sc = scale.max(0) as u8;
            return Ok(Unpacked {
                m: 0,
                scale: sc,
                neg,
            });
        }

        let mut q = a.m / b.m;
        let mut r = a.m % b.m;

        loop {
            if r == 0 {
                if scale >= 0 {
                    break;
                }
                let next_q = q.checked_mul(10).ok_or(STATUS_DECIMAL_OVERFLOW)?;
                if next_q > MAX_U96 {
                    return Err(STATUS_DECIMAL_OVERFLOW);
                }
                q = next_q;
                scale += 1;
                continue;
            }

            if scale == MAX_SCALE as i32 {
                break;
            }

            let r10 = r * 10;
            let digit = r10 / b.m;
            let candidate = q * 10 + digit;
            if candidate > MAX_U96 {
                break;
            }
            q = candidate;
            r = r10 % b.m;
            scale += 1;
        }

        if scale < 0 {
            return Err(STATUS_DECIMAL_OVERFLOW);
        }

        if r != 0 {
            let twice_r = r * 2;
            let round_up = twice_r > b.m || (twice_r == b.m && (q & 1) == 1);
            if round_up {
                q += 1;
                if q > MAX_U96 {
                    if scale == 0 {
                        return Err(STATUS_DECIMAL_OVERFLOW);
                    }
                    let q10 = q / 10;
                    let rem10 = q % 10;
                    q = if rem10 > 5 || (rem10 == 5 && (q10 & 1) == 1) {
                        q10 + 1
                    } else {
                        q10
                    };
                    scale -= 1;
                }
            }
            // Matches .NET VarDecDiv Unscale behavior for inexact quotients:
            // underflow to zero resets scale to 0 (preserving sign), and trailing decimal zeros are stripped.
            if q == 0 {
                scale = 0;
            } else {
                while scale > 0 && q % 10 == 0 {
                    q /= 10;
                    scale -= 1;
                }
            }
        }

        Ok(Unpacked {
            m: q,
            scale: scale as u8,
            neg,
        })
    }

    fn round_unpacked(a: Unpacked, digits: i64, mode: i64) -> Result<Unpacked, i32> {
        if !(0..=28).contains(&digits) || (mode != ROUND_TO_EVEN && mode != ROUND_AWAY_FROM_ZERO) {
            return Err(STATUS_PRECONDITION_FAILED);
        }
        let target = digits as u8;
        if a.scale <= target {
            return Ok(a);
        }
        let drop = (a.scale - target) as usize;
        let div = POW10[drop];
        let mut q = a.m / div;
        let r = a.m % div;
        let half = div / 2;
        let round_up = if mode == ROUND_AWAY_FROM_ZERO {
            r >= half
        } else {
            r > half || (r == half && (q & 1) == 1)
        };
        if round_up {
            q += 1;
        }
        debug_assert!(q <= MAX_U96);
        Ok(Unpacked {
            m: q,
            scale: target,
            neg: a.neg,
        })
    }

    fn has_max_decimals_unpacked(a: Unpacked, digits: i64) -> Result<bool, i32> {
        if !(0..=28).contains(&digits) {
            return Err(STATUS_PRECONDITION_FAILED);
        }
        let target = digits as u8;
        if a.scale <= target {
            return Ok(true);
        }
        let drop = (a.scale - target) as usize;
        Ok(a.m % POW10[drop] == 0)
    }

    // -----------------------------------------------------------------------
    // Public safe Rust runtime API for AK0 generated kernels
    // -----------------------------------------------------------------------

    pub fn validate(a: Dec96) -> Result<(), i32> {
        Unpacked::from_raw(a).map(|_| ())
    }

    pub const fn from_i64(v: i64) -> Dec96 {
        let mag = v.unsigned_abs();
        let flags = if v < 0 { SIGN_MASK } else { 0 };
        Dec96 {
            lo: mag as u32,
            mid: (mag >> 32) as u32,
            hi: 0,
            flags,
        }
    }

    pub fn add(a: Dec96, b: Dec96) -> Result<Dec96, i32> {
        let ua = Unpacked::from_raw(a)?;
        let ub = Unpacked::from_raw(b)?;
        add_sub_unpacked(ua, ub, false).map(Unpacked::to_raw)
    }

    pub fn sub(a: Dec96, b: Dec96) -> Result<Dec96, i32> {
        let ua = Unpacked::from_raw(a)?;
        let ub = Unpacked::from_raw(b)?;
        add_sub_unpacked(ua, ub, true).map(Unpacked::to_raw)
    }

    pub fn mul(a: Dec96, b: Dec96) -> Result<Dec96, i32> {
        let ua = Unpacked::from_raw(a)?;
        let ub = Unpacked::from_raw(b)?;
        mul_unpacked(ua, ub).map(Unpacked::to_raw)
    }

    pub fn div(a: Dec96, b: Dec96) -> Result<Dec96, i32> {
        let ua = Unpacked::from_raw(a)?;
        let ub = Unpacked::from_raw(b)?;
        div_unpacked(ua, ub).map(Unpacked::to_raw)
    }

    pub fn cmp(a: Dec96, b: Dec96) -> Result<i64, i32> {
        let ua = Unpacked::from_raw(a)?;
        let ub = Unpacked::from_raw(b)?;
        Ok(cmp_unpacked(ua, ub))
    }

    pub fn round(a: Dec96, digits: i64, mode: i64) -> Result<Dec96, i32> {
        let ua = Unpacked::from_raw(a)?;
        round_unpacked(ua, digits, mode).map(Unpacked::to_raw)
    }

    pub fn has_max_decimals(a: Dec96, digits: i64) -> Result<bool, i32> {
        let ua = Unpacked::from_raw(a)?;
        has_max_decimals_unpacked(ua, digits)
    }
}
