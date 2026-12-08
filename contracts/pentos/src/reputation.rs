//! Reputation (spec 8.9): an integer 0..=1000 computed at query time from
//! on-chain facts only. No floats.
//!
//! score = clamp(500 + min(2 * tenure_days, 300) - 100 * reports_against - 20 * revocations, 0, 1000)
//! and 0 whenever the principal's binding has lapsed.

pub const BASE: i64 = 500;
pub const TENURE_BONUS_MAX: u64 = 300;
pub const REPORT_PENALTY: i64 = 100;
pub const REVOCATION_PENALTY: i64 = 20;
pub const MAX_SCORE: i64 = 1000;

pub fn score(tenure_days: u64, reports_against: u32, revocations: u32, bound: bool) -> u32 {
    if !bound {
        return 0;
    }
    let tenure_bonus = tenure_days.saturating_mul(2).min(TENURE_BONUS_MAX) as i64;
    let raw = BASE + tenure_bonus
        - REPORT_PENALTY * reports_against as i64
        - REVOCATION_PENALTY * revocations as i64;
    raw.clamp(0, MAX_SCORE) as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fresh_principal_scores_500() {
        assert_eq!(score(0, 0, 0, true), 500);
    }

    #[test]
    fn tenure_bonus_caps_at_300() {
        assert_eq!(score(10, 0, 0, true), 520);
        assert_eq!(score(150, 0, 0, true), 800);
        assert_eq!(score(10_000, 0, 0, true), 800);
        assert_eq!(score(u64::MAX, 0, 0, true), 800);
    }

    #[test]
    fn penalties_and_clamp() {
        assert_eq!(score(0, 1, 0, true), 400);
        assert_eq!(score(0, 0, 1, true), 480);
        assert_eq!(score(0, 10, 0, true), 0);
        assert_eq!(score(0, u32::MAX, u32::MAX, true), 0);
    }

    #[test]
    fn unbound_is_zero() {
        assert_eq!(score(100, 0, 0, false), 0);
    }
}
