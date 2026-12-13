use crate::errors::LpError;
use anchor_lang::prelude::*;

/// Fixed point scale for prices: price = lamports per base unit * PRICE_SCALE.
pub const PRICE_SCALE: u128 = 1_000_000_000_000_000_000; // 1e18
pub const BPS: u128 = 10_000;

pub fn mul_div(a: u128, b: u128, c: u128) -> Result<u128> {
    require!(c > 0, LpError::MathOverflow);
    let r = U256::from_u128(a)
        .mul(&U256::from_u128(b))
        .div_u128(c)
        .ok_or(LpError::MathOverflow)?;
    r.to_u128().ok_or(error!(LpError::MathOverflow))
}

pub fn to_u64(v: u128) -> Result<u64> {
    u64::try_from(v).map_err(|_| error!(LpError::MathOverflow))
}

pub fn bps_of(amount: u64, bps: u16) -> Result<u64> {
    to_u64(mul_div(amount as u128, bps as u128, BPS)?)
}

/// Spot price of a virtual-reserve curve, fixed point.
pub fn curve_price(virtual_sol: u64, virtual_token: u64) -> Result<u128> {
    mul_div(virtual_sol as u128, PRICE_SCALE, virtual_token as u128)
}

/// Tokens out for an exact SOL input (constant product).
pub fn curve_tokens_out(vs: u64, vt: u64, sol_in: u64) -> Result<u64> {
    let denom = (vs as u128).checked_add(sol_in as u128).ok_or(LpError::MathOverflow)?;
    to_u64(mul_div(vt as u128, sol_in as u128, denom)?)
}

/// SOL out for an exact token input.
pub fn curve_sol_out(vs: u64, vt: u64, tokens_in: u64) -> Result<u64> {
    let denom = (vt as u128).checked_add(tokens_in as u128).ok_or(LpError::MathOverflow)?;
    to_u64(mul_div(vs as u128, tokens_in as u128, denom)?)
}

/// SOL needed to take an exact token output (rounded up).
pub fn curve_sol_for_tokens(vs: u64, vt: u64, tokens_out: u64) -> Result<u64> {
    require!(tokens_out < vt, LpError::MathOverflow);
    let denom = (vt as u128) - (tokens_out as u128);
    let v = mul_div(vs as u128, tokens_out as u128, denom)?;
    to_u64(v.checked_add(1).ok_or(LpError::MathOverflow)?)
}

pub fn isqrt(n: u128) -> u128 {
    if n < 2 {
        return n;
    }
    let mut x = (n as f64).sqrt() as u128;
    // refine
    loop {
        let y = (x + n / x) / 2;
        if y >= x {
            break;
        }
        x = y;
    }
    while x.checked_mul(x).map(|v| v > n).unwrap_or(true) {
        x -= 1;
    }
    while (x + 1).checked_mul(x + 1).map(|v| v <= n).unwrap_or(false) {
        x += 1;
    }
    x
}

/// sqrt(b/a) as Q64.64 (Meteora DAMM v2 convention: price = token_b / token_a).
pub fn sqrt_price_q64(amount_a: u64, amount_b: u64) -> Result<u128> {
    require!(amount_a > 0 && amount_b > 0, LpError::MathOverflow);
    // sqrt((b << 64) / a) << 32
    let ratio = ((amount_b as u128) << 64)
        .checked_div(amount_a as u128)
        .ok_or(LpError::MathOverflow)?;
    let s = isqrt(ratio);
    s.checked_shl(32).ok_or(error!(LpError::MathOverflow))
}

/// Price (PRICE_SCALE) from a Q64.64 sqrt price.
pub fn price_from_sqrt_q64(sqrt_price: u128) -> Result<u128> {
    let sq = U256::from_u128(sqrt_price).mul(&U256::from_u128(sqrt_price));
    let scaled = sq.mul(&U256::from_u128(PRICE_SCALE)).shr128();
    scaled.to_u128().ok_or(error!(LpError::MathOverflow))
}

/// Liquidity for a concentrated range given both amounts (min of the two sides),
/// matching cp-amm get_delta_amount_a/b formulas.
pub fn damm_liquidity(
    amount_a: u64,
    amount_b: u64,
    sqrt_price: u128,
    sqrt_min: u128,
    sqrt_max: u128,
) -> Result<u128> {
    require!(sqrt_price > sqrt_min && sqrt_price < sqrt_max, LpError::MathOverflow);
    // L_b = b << 128 / (sqrt_p - sqrt_min)
    let lb = U256::from_u128(amount_b as u128)
        .shl128()
        .div_u128(sqrt_price - sqrt_min)
        .ok_or(LpError::MathOverflow)?;
    // L_a = a * sqrt_p * sqrt_max / (sqrt_max - sqrt_p)
    let la = U256::from_u128(amount_a as u128)
        .mul(&U256::from_u128(sqrt_price))
        .mul(&U256::from_u128(sqrt_max))
        .div_u128(sqrt_max - sqrt_price)
        .ok_or(LpError::MathOverflow)?;
    let l = if la.lt(&lb) { la } else { lb };
    let l = l.to_u128().ok_or(LpError::MathOverflow)?;
    // safety margin so the program-side round-up never exceeds what we hold
    Ok(l - l / 1_000_000 - 1)
}

/// Minimal 256-bit unsigned integer (4 x u64 limbs, little endian) for mul/div.
#[derive(Clone, Copy, Debug)]
pub struct U256(pub [u64; 4]);

impl U256 {
    pub fn from_u128(v: u128) -> Self {
        U256([v as u64, (v >> 64) as u64, 0, 0])
    }
    pub fn to_u128(&self) -> Option<u128> {
        if self.0[2] != 0 || self.0[3] != 0 {
            return None;
        }
        Some((self.0[0] as u128) | ((self.0[1] as u128) << 64))
    }
    pub fn lt(&self, o: &U256) -> bool {
        for i in (0..4).rev() {
            if self.0[i] != o.0[i] {
                return self.0[i] < o.0[i];
            }
        }
        false
    }
    /// Wrapping-free multiply; overflow beyond 256 bits saturates the top limb flag.
    pub fn mul(&self, o: &U256) -> U256 {
        let mut r = [0u64; 8];
        for i in 0..4 {
            let mut carry: u128 = 0;
            for j in 0..4 {
                let cur = r[i + j] as u128 + (self.0[i] as u128) * (o.0[j] as u128) + carry;
                r[i + j] = cur as u64;
                carry = cur >> 64;
            }
            r[i + 4] = r[i + 4].wrapping_add(carry as u64);
        }
        if r[4] != 0 || r[5] != 0 || r[6] != 0 || r[7] != 0 {
            return U256([u64::MAX; 4]);
        }
        U256([r[0], r[1], r[2], r[3]])
    }
    pub fn shl128(&self) -> U256 {
        U256([0, 0, self.0[0], self.0[1]])
    }
    pub fn shr128(&self) -> U256 {
        U256([self.0[2], self.0[3], 0, 0])
    }
    /// Long division by a u128 divisor (bitwise).
    pub fn div_u128(&self, d: u128) -> Option<U256> {
        if d == 0 || self.0 == [u64::MAX; 4] {
            return None;
        }
        let mut q = [0u64; 4];
        let mut rem: u128 = 0;
        let mut rem_hi = false; // tracks bit 128 of remainder
        for i in (0..256).rev() {
            let bit = (self.0[i / 64] >> (i % 64)) & 1;
            rem_hi = rem_hi || (rem >> 127) == 1;
            rem = (rem << 1) | bit as u128;
            if rem_hi || rem >= d {
                rem = rem.wrapping_sub(d);
                rem_hi = false;
                q[i / 64] |= 1 << (i % 64);
            }
        }
        Some(U256(q))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mul_div_works() {
        assert_eq!(mul_div(10, 20, 3).unwrap(), 66);
        assert_eq!(mul_div(u128::MAX, 2, 4).unwrap(), u128::MAX / 2);
        let v = U256::from_u128(5).shl128().div_u128(3u128 << 64).unwrap().to_u128().unwrap();
        assert_eq!(v, (5u128 << 64) / 3);
    }
    #[test]
    fn sqrt_ok() {
        assert_eq!(isqrt(1 << 64), 1 << 32);
        assert_eq!(isqrt(99), 9);
        let s = sqrt_price_q64(4, 1).unwrap();
        assert_eq!(s, 1u128 << 63);
        let p = price_from_sqrt_q64(s).unwrap();
        assert_eq!(p, PRICE_SCALE / 4);
    }
}
