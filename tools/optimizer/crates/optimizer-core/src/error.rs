//! Structured optimizer errors.

use std::path::PathBuf;

/// Every failure the optimizer pipelines can report.
#[derive(Debug, thiserror::Error)]
pub enum OptimizerError {
    /// A filesystem operation failed.
    #[error("I/O error on {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    /// The input uses a feature this optimizer deliberately does not support.
    #[error("unsupported input: {0}")]
    UnsupportedInput(String),
    /// The input is malformed.
    #[error("invalid input: {0}")]
    InvalidInput(String),
    /// The input or an intermediate structure exceeds a documented limit.
    #[error("too large: {0}")]
    TooLarge(String),
    /// The output already exists and `--force` was not given.
    #[error("output already exists: {0} (use --force to replace it)")]
    OutputExists(PathBuf),
    /// The operation was cancelled through its [`crate::CancelToken`].
    #[error("cancelled")]
    Cancelled,
    /// LAZ compression or decompression failed.
    #[error("LAZ error: {0}")]
    Laz(String),
    /// An encoder (WebP, JSON, GLB) failed.
    #[error("encode error: {0}")]
    Encode(String),
    /// Moving the finished `.partial` output into place failed. The staged output is kept
    /// at `partial` so no work is lost; any previous output was restored when possible.
    #[error("could not move {partial} into place at {target}: {message}; the finished output was kept at {partial}")]
    CommitFailed { target: PathBuf, partial: PathBuf, message: String },
}

impl OptimizerError {
    /// Wraps an I/O error with the path it happened on.
    pub fn io(path: impl Into<PathBuf>, source: std::io::Error) -> Self {
        Self::Io { path: path.into(), source }
    }

    /// Stable machine-readable error code used in CLI JSON output.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Io { .. } => "io",
            Self::UnsupportedInput(_) => "unsupported_input",
            Self::InvalidInput(_) => "invalid_input",
            Self::TooLarge(_) => "too_large",
            Self::OutputExists(_) => "output_exists",
            Self::Cancelled => "cancelled",
            Self::Laz(_) => "laz",
            Self::Encode(_) => "encode",
            Self::CommitFailed { .. } => "commit_failed",
        }
    }

    /// Process exit code for the CLI (130 for cancellation, as for SIGINT).
    pub fn exit_code(&self) -> i32 {
        match self {
            Self::Cancelled => 130,
            Self::OutputExists(_) => 3,
            Self::UnsupportedInput(_) | Self::InvalidInput(_) | Self::TooLarge(_) => 2,
            _ => 1,
        }
    }
}

#[cfg(feature = "copc")]
impl From<laz::LasZipError> for OptimizerError {
    fn from(error: laz::LasZipError) -> Self {
        Self::Laz(error.to_string())
    }
}

/// Result alias for optimizer operations.
pub type Result<T> = std::result::Result<T, OptimizerError>;
