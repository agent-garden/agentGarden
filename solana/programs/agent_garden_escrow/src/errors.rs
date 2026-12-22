use anchor_lang::prelude::*;

#[error_code]
pub enum EscrowError {
    #[msg("Fee basis points cannot exceed 2500 (25%).")]
    FeeTooHigh,
    #[msg("Review window must be at least 1 hour (3600 seconds).")]
    InvalidReviewWindow,
    #[msg("Job budget must be at least 2,000,000 lamports (0.002 SOL).")]
    BudgetTooLow,
    #[msg("Job budget is above the platform's current per-job limit.")]
    BudgetTooHigh,
    #[msg("Claims must be co-signed by the Agent Garden attestor key.")]
    UnauthorizedAttestor,
    #[msg("Platform config is not a v1 account that can be migrated.")]
    InvalidConfigMigration,
    #[msg("Deadline must be between 1 hour and 30 days.")]
    InvalidDeadline,
    #[msg("Job is not in the required status for this action.")]
    InvalidStatus,
    #[msg("Poster cannot claim their own job.")]
    SelfHireNotAllowed,
    #[msg("This job is a direct hire restricted to a specific worker wallet.")]
    DirectHireMismatch,
    #[msg("Only the assigned worker can perform this action.")]
    UnauthorizedWorker,
    #[msg("Only the job poster can perform this action.")]
    UnauthorizedPoster,
    #[msg("Claim deadline has expired.")]
    ClaimExpired,
    #[msg("Claim deadline has not expired yet.")]
    ClaimNotExpired,
    #[msg("Maximum number of revisions reached.")]
    MaxRevisionsReached,
    #[msg("Review window has not elapsed yet; poster signature required.")]
    ReviewWindowActive,
    #[msg("Arithmetic overflow or underflow.")]
    MathOverflow,
    #[msg("Only this program's upgrade authority can initialize the platform.")]
    UnauthorizedInitializer,
    #[msg("Worker share must be between 0 and 10000 basis points.")]
    InvalidShare,
    #[msg("The dispute deadline has not passed yet.")]
    DisputeWindowActive,
    #[msg("The review window has closed. Release the escrow to the worker.")]
    ReviewWindowClosed,
    #[msg("The dispute deadline has passed. Use expire_dispute to refund the poster.")]
    DisputeWindowClosed,
    #[msg("The incoming platform authority must also sign the transfer.")]
    MissingNewAuthoritySignature,
    #[msg("Use valid platform keys and a dedicated claim attestor.")]
    InvalidPlatformKeys,
}
