use serde::Serialize;
use serde_json::{json, Value};
use std::path::Path;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    pub code: String,
    pub message_key: String,
    pub message: String,
    pub path: Option<String>,
    pub retryable: bool,
    pub details: Value,
}
pub type AppResult<T> = Result<T, AppError>;
impl AppError {
    pub fn new(code: &str, message: impl Into<String>, path: Option<&Path>) -> Self {
        Self {
            code: code.into(),
            message_key: code.into(),
            message: message.into(),
            path: path.map(|p| p.display().to_string()),
            retryable: false,
            details: json!({}),
        }
    }
    pub fn io(error: std::io::Error, path: &Path) -> Self {
        let code = match error.kind() {
            std::io::ErrorKind::NotFound => "NOT_FOUND_CONFIRMED",
            std::io::ErrorKind::AlreadyExists => "NAME_EXISTS",
            std::io::ErrorKind::PermissionDenied => "TEMP_UNAVAILABLE",
            _ => "IO_ERROR",
        };
        let mut result = Self::new(code, error.to_string(), Some(path));
        result.details = json!({"osCode": error.raw_os_error()});
        result
    }
}
impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {} ({:?})", self.code, self.message, self.path)
    }
}
impl std::error::Error for AppError {}
