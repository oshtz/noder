use reqwest::StatusCode;

/// Upper bound on how much of a provider's error body is surfaced to the UI.
pub const MAX_ERROR_BODY_CHARS: usize = 2000;

/// Truncates on a character boundary, marking the cut with an ellipsis.
pub fn truncate_chars(text: &str, max_chars: usize) -> String {
    match text.char_indices().nth(max_chars) {
        Some((byte_index, _)) => format!("{}...", &text[..byte_index]),
        None => text.to_string(),
    }
}

/// `"<Provider> API error (<status code>): <body, truncated>"`.
pub fn api_error(provider: &str, status: StatusCode, body: &str) -> String {
    format!(
        "{} API error ({}): {}",
        provider,
        status.as_u16(),
        truncate_chars(body.trim(), MAX_ERROR_BODY_CHARS)
    )
}

/// Returns the trimmed key, or `None` when it is missing or blank.
pub fn non_empty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncate_leaves_short_text_alone() {
        assert_eq!(truncate_chars("hello", 5), "hello");
        assert_eq!(truncate_chars("", 5), "");
    }

    #[test]
    fn truncate_cuts_on_char_boundaries() {
        assert_eq!(truncate_chars("hello world", 5), "hello...");
        assert_eq!(truncate_chars("héllo wörld", 2), "hé...");
        assert_eq!(truncate_chars("日本語テキスト", 3), "日本語...");
    }

    #[test]
    fn api_error_includes_status_and_truncated_body() {
        let message = api_error("OpenAI", StatusCode::UNAUTHORIZED, "  bad key \n");
        assert_eq!(message, "OpenAI API error (401): bad key");

        let long_body = "x".repeat(MAX_ERROR_BODY_CHARS + 500);
        let message = api_error("fal.ai", StatusCode::BAD_GATEWAY, &long_body);
        assert!(message.starts_with("fal.ai API error (502): xxx"));
        assert!(message.ends_with("..."));
        assert!(message.chars().count() < MAX_ERROR_BODY_CHARS + 100);
    }

    #[test]
    fn non_empty_trims_and_filters_blank_values() {
        assert_eq!(non_empty(Some("  key  ")), Some("key"));
        assert_eq!(non_empty(Some("   ")), None);
        assert_eq!(non_empty(None), None);
    }
}
