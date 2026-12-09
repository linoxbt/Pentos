use cosmwasm_std::{OverflowError, StdError};
use thiserror::Error;

/// Error names are stable: the relayer and gateway parse them out of
/// simulation / tx failure logs (spec 8.8). Do not rename variants.
#[derive(Error, Debug, PartialEq)]
pub enum ContractError {
    #[error("{0}")]
    Std(#[from] StdError),

    #[error("{0}")]
    Overflow(#[from] OverflowError),

    #[error("Unauthorized")]
    Unauthorized,

    #[error("InvalidSignature")]
    InvalidSignature,

    #[error("AttestationExpired")]
    AttestationExpired,

    #[error("DidAlreadyBound")]
    DidAlreadyBound,

    /// The admin unbound this address from this DID (Unbind); it cannot bind
    /// the DID again. Added in 0.3.0.
    #[error("DidUnbound")]
    DidUnbound,

    /// The sender is already bound to a different DID. Not in spec 8.8; added
    /// so one address can never hold two DIDs.
    #[error("AddressAlreadyBound")]
    AddressAlreadyBound,

    #[error("NotBound")]
    NotBound,

    #[error("AgentExists")]
    AgentExists,

    #[error("AgentNotFound")]
    AgentNotFound,

    #[error("AgentInvalid: {reason}")]
    AgentInvalid { reason: String },

    #[error("TooManyAgents")]
    TooManyAgents,

    #[error("BatchTooLarge")]
    BatchTooLarge,

    #[error("InvalidScope")]
    InvalidScope,

    #[error("InvalidPubkey")]
    InvalidPubkey,

    /// Generic shape validation failure (hex length, label length, url, expiry...).
    #[error("InvalidField: {field}")]
    InvalidField { field: String },

    #[error("BadNonce: expected {expected}")]
    BadNonce { expected: u64 },

    #[error("IntentExpired")]
    IntentExpired,

    #[error("AgentCapExceeded")]
    AgentCapExceeded,

    #[error("HumanCapExceeded")]
    HumanCapExceeded,

    #[error("InsufficientVault")]
    InsufficientVault,

    #[error("InsufficientBond")]
    InsufficientBond,

    #[error("WrongDenom")]
    WrongDenom,

    #[error("ServiceExists")]
    ServiceExists,

    #[error("ServiceNotFound")]
    ServiceNotFound,

    #[error("ReceiptExists")]
    ReceiptExists,

    #[error("FutureEpoch")]
    FutureEpoch,

    #[error("PipeInField")]
    PipeInField,

    /// Funds were attached to a message that does not accept them (only
    /// Deposit and PostBond are payable).
    #[error("NonPayable")]
    NonPayable,

    /// RegisterAgents with an empty `agents` list.
    #[error("EmptyBatch")]
    EmptyBatch,

    /// `migrate` refused: state of another contract, or a downgrade.
    #[error("InvalidMigration: {reason}")]
    InvalidMigration { reason: String },
}

impl ContractError {
    pub fn field(name: &str) -> Self {
        ContractError::InvalidField {
            field: name.to_string(),
        }
    }

    pub fn invalid(reason: &str) -> Self {
        ContractError::AgentInvalid {
            reason: reason.to_string(),
        }
    }
}
