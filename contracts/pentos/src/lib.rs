//! Pentos: AI agents bound to the verified human (ME ID) who answers for them.
//!
//! See `docs/Pentos_Build_Spec.pdf`, section 8, for the full contract spec.

pub mod contract;
pub mod error;
pub mod msg;
pub mod reputation;
pub mod sig;
pub mod state;

pub use crate::error::ContractError;
