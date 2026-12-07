use std::fs;

use reqwest::header::CONTENT_TYPE;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::http_utils::non_empty;
use crate::settings::{get_settings_cached, AppSettings};
use crate::state::{AppState, SHORT_REQUEST_TIMEOUT};

const API_BASE: &str = "https://api.replicate.com/v1";
const KEY_MISSING: &str = "Replicate API key not configured";
const KEY_MISSING_WITH_HINT: &str = "Replicate API key not configured. Please add it in Settings.";
/// Cap on pages fetched from the paginated models endpoint (~100 models each).
const MAX_MODEL_PAGES: usize = 20;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ReplicatePrediction {
    id: String,
    status: String,
    output: Option<serde_json::Value>,
    error: Option<String>,
    logs: Option<String>,
    #[serde(default)]
    metrics: Option<serde_json::Value>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ReplicateModel {
    owner: String,
    name: String,
    description: Option<String>,
    visibility: String,
    github_url: Option<String>,
    paper_url: Option<String>,
    license_url: Option<String>,
    run_count: i64,
    cover_image_url: Option<String>,
    default_example: Option<serde_json::Value>,
    latest_version: Option<serde_json::Value>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ReplicateModelsResponse {
    next: Option<String>,
    previous: Option<String>,
    results: Vec<ReplicateModel>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ReplicateFileUpload {
    id: String,
    name: String,
    content_type: String,
    size: i64,
    urls: ReplicateFileUrls,
    created_at: String,
    expires_at: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ReplicateFileUrls {
    get: String,
}

fn api_key<'a>(settings: &'a AppSettings, missing: &str) -> Result<&'a str, String> {
    non_empty(settings.replicate_api_key.as_deref()).ok_or_else(|| missing.to_string())
}

/// Endpoint and body for creating a prediction. `model` is one of
/// `owner/model` (official models, model-scoped endpoint, no version),
/// `owner/model:version`, or a bare version id (both: general endpoint with
/// the model string as `version`).
fn prediction_request(model: &str, input: serde_json::Value) -> (String, serde_json::Value) {
    let has_version = model.contains(':') || !model.contains('/');
    if has_version {
        (
            format!("{}/predictions", API_BASE),
            serde_json::json!({ "version": model, "input": input }),
        )
    } else {
        (
            format!("{}/models/{}/predictions", API_BASE, model),
            serde_json::json!({ "input": input }),
        )
    }
}

/// Keeps a user-supplied value from breaking out of a quoted multipart header.
fn multipart_header_value(value: &str) -> String {
    value
        .chars()
        .filter(|c| *c != '\r' && *c != '\n')
        .collect::<String>()
        .replace('"', "%22")
}

fn multipart_file_body(
    boundary: &str,
    filename: &str,
    content_type: &str,
    file_bytes: &[u8],
) -> Vec<u8> {
    let mut body = Vec::with_capacity(file_bytes.len() + 512);

    body.extend_from_slice(format!("--{}\r\n", boundary).as_bytes());
    body.extend_from_slice(
        format!(
            "Content-Disposition: form-data; name=\"content\"; filename=\"{}\"\r\n",
            multipart_header_value(filename)
        )
        .as_bytes(),
    );
    body.extend_from_slice(
        format!(
            "Content-Type: {}\r\n\r\n",
            multipart_header_value(content_type)
        )
        .as_bytes(),
    );
    body.extend_from_slice(file_bytes);
    body.extend_from_slice(b"\r\n");

    // Metadata field (empty object).
    body.extend_from_slice(format!("--{}\r\n", boundary).as_bytes());
    body.extend_from_slice(b"Content-Disposition: form-data; name=\"metadata\"\r\n");
    body.extend_from_slice(b"Content-Type: application/json\r\n\r\n");
    body.extend_from_slice(b"{}\r\n");

    body.extend_from_slice(format!("--{}--\r\n", boundary).as_bytes());
    body
}

/// Only follow pagination links that stay on the Replicate API, so the API
/// key is never sent anywhere else.
fn is_replicate_api_url(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|parsed| {
        parsed.scheme() == "https" && parsed.host_str() == Some("api.replicate.com")
    })
}

/// Sends the request and returns the body of a successful response.
async fn send(request: reqwest::RequestBuilder, action: &str) -> Result<String, String> {
    let response = request
        .send()
        .await
        .map_err(|e| format!("Failed to {}: {}", action, e))?;

    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|e| format!("Failed to read response: {}", e))?;

    if !status.is_success() {
        return Err(api_error_message(&status.to_string(), &body));
    }
    Ok(body)
}

/// Replicate answers errors with JSON whose "detail" says what was wrong
/// ("- input.seed: Invalid type..."). Show that, not the whole body.
fn api_error_message(status: &str, body: &str) -> String {
    let detail = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|value| {
            value
                .get("detail")
                .and_then(|d| d.as_str())
                .map(str::to_string)
        })
        .map(|detail| {
            detail
                .lines()
                .map(|line| line.trim().trim_start_matches("- ").trim())
                .filter(|line| !line.is_empty())
                .collect::<Vec<_>>()
                .join("; ")
        })
        .filter(|detail| !detail.is_empty());
    format!(
        "Replicate API error ({}): {}",
        status,
        detail.as_deref().unwrap_or(body)
    )
}

fn parse<T: DeserializeOwned>(body: &str, what: &str) -> Result<T, String> {
    serde_json::from_str(body).map_err(|e| format!("Failed to parse {}: {}", what, e))
}

#[tauri::command]
pub async fn replicate_create_prediction(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    model: String,
    input: serde_json::Value,
) -> Result<ReplicatePrediction, String> {
    let settings = get_settings_cached(&app_handle, &state).await?;
    let api_key = api_key(&settings, KEY_MISSING_WITH_HINT)?;

    let (endpoint, request_body) = prediction_request(&model, input);

    let body = send(
        state
            .http
            .post(&endpoint)
            .bearer_auth(api_key)
            .json(&request_body),
        "create prediction",
    )
    .await?;

    parse(&body, "prediction response")
}

#[tauri::command]
pub async fn replicate_get_prediction(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    prediction_id: String,
) -> Result<ReplicatePrediction, String> {
    let settings = get_settings_cached(&app_handle, &state).await?;
    let api_key = api_key(&settings, KEY_MISSING)?;

    let url = format!("{}/predictions/{}", API_BASE, prediction_id);
    let body = send(
        state
            .http
            .get(&url)
            .bearer_auth(api_key)
            .timeout(SHORT_REQUEST_TIMEOUT),
        "get prediction",
    )
    .await?;

    parse(&body, "prediction")
}

#[tauri::command]
pub async fn replicate_cancel_prediction(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    prediction_id: String,
) -> Result<ReplicatePrediction, String> {
    let settings = get_settings_cached(&app_handle, &state).await?;
    let api_key = api_key(&settings, KEY_MISSING)?;

    let url = format!("{}/predictions/{}/cancel", API_BASE, prediction_id);
    let body = send(
        state
            .http
            .post(&url)
            .bearer_auth(api_key)
            .timeout(SHORT_REQUEST_TIMEOUT),
        "cancel prediction",
    )
    .await?;

    parse(&body, "prediction")
}

#[tauri::command]
pub async fn replicate_get_model(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    owner: String,
    model_name: String,
) -> Result<ReplicateModel, String> {
    let settings = get_settings_cached(&app_handle, &state).await?;
    let api_key = api_key(&settings, KEY_MISSING_WITH_HINT)?;

    let url = format!("{}/models/{}/{}", API_BASE, owner, model_name);
    let body = send(
        state
            .http
            .get(&url)
            .bearer_auth(api_key)
            .timeout(SHORT_REQUEST_TIMEOUT),
        "get model",
    )
    .await?;

    parse(&body, "model")
}

#[tauri::command]
pub async fn replicate_list_models(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    collection_slug: Option<String>,
) -> Result<ReplicateModelsResponse, String> {
    let settings = get_settings_cached(&app_handle, &state).await?;
    let api_key = api_key(&settings, KEY_MISSING_WITH_HINT)?;

    if let Some(slug) = collection_slug {
        // Collection endpoint: `{ models: [...] }`, everything in one response.
        let url = format!("{}/collections/{}", API_BASE, slug);
        let body = send(
            state
                .http
                .get(&url)
                .bearer_auth(api_key)
                .timeout(SHORT_REQUEST_TIMEOUT),
            "list models",
        )
        .await?;

        let collection: serde_json::Value = parse(&body, "collection response")?;
        let models = collection["models"]
            .as_array()
            .ok_or("Collection response missing models array")?;

        // Entries that do not match the expected shape are skipped.
        let results = models
            .iter()
            .filter_map(|model| serde_json::from_value(model.clone()).ok())
            .collect();

        return Ok(ReplicateModelsResponse {
            next: None,
            previous: None,
            results,
        });
    }

    // General models endpoint: paginated, so walk a bounded number of pages.
    let mut results: Vec<ReplicateModel> = Vec::new();
    let mut next_url = Some(format!("{}/models", API_BASE));
    let mut pages = 0;

    while let Some(url) = next_url.take() {
        if pages >= MAX_MODEL_PAGES || !is_replicate_api_url(&url) {
            break;
        }

        let body = send(
            state
                .http
                .get(&url)
                .bearer_auth(api_key)
                .timeout(SHORT_REQUEST_TIMEOUT),
            "list models",
        )
        .await?;

        let page: ReplicateModelsResponse = parse(&body, "models response")?;
        results.extend(page.results);
        next_url = page.next;
        pages += 1;
    }

    Ok(ReplicateModelsResponse {
        next: None,
        previous: None,
        results,
    })
}

#[tauri::command]
pub async fn replicate_upload_file(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    file_path: String,
    filename: String,
    content_type: String,
) -> Result<ReplicateFileUpload, String> {
    let settings = get_settings_cached(&app_handle, &state).await?;
    let api_key = api_key(&settings, KEY_MISSING)?;

    let file_bytes = tauri::async_runtime::spawn_blocking(move || fs::read(&file_path))
        .await
        .map_err(|e| format!("Failed to read file: {}", e))?
        .map_err(|e| format!("Failed to read file: {}", e))?;

    let boundary = format!(
        "----NoderFormBoundary{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
    );
    let body = multipart_file_body(&boundary, &filename, &content_type, &file_bytes);
    drop(file_bytes);

    let response_body = send(
        state
            .http
            .post(format!("{}/files", API_BASE))
            .bearer_auth(api_key)
            .header(
                CONTENT_TYPE,
                format!("multipart/form-data; boundary={}", boundary),
            )
            .body(body),
        "upload file",
    )
    .await?;

    parse(&response_body, "file upload response")
}

#[tauri::command]
pub async fn replicate_delete_file(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    file_id: String,
) -> Result<(), String> {
    let settings = get_settings_cached(&app_handle, &state).await?;
    let api_key = api_key(&settings, KEY_MISSING)?;

    let url = format!("{}/files/{}", API_BASE, file_id);
    send(
        state
            .http
            .delete(&url)
            .bearer_auth(api_key)
            .timeout(SHORT_REQUEST_TIMEOUT),
        "delete file",
    )
    .await?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::default_app_settings;
    use serde_json::json;

    #[test]
    fn official_model_uses_model_scoped_endpoint_without_version() {
        let (endpoint, body) = prediction_request("black-forest-labs/flux-dev", json!({"p": 1}));
        assert_eq!(
            endpoint,
            "https://api.replicate.com/v1/models/black-forest-labs/flux-dev/predictions"
        );
        assert_eq!(body, json!({ "input": { "p": 1 } }));
    }

    #[test]
    fn versioned_model_uses_general_endpoint_with_version() {
        let (endpoint, body) = prediction_request("owner/model:abc123", json!({}));
        assert_eq!(endpoint, "https://api.replicate.com/v1/predictions");
        assert_eq!(
            body,
            json!({ "version": "owner/model:abc123", "input": {} })
        );
    }

    #[test]
    fn bare_version_id_uses_general_endpoint_with_version() {
        let (endpoint, body) = prediction_request("abc123", json!({}));
        assert_eq!(endpoint, "https://api.replicate.com/v1/predictions");
        assert_eq!(body, json!({ "version": "abc123", "input": {} }));
    }

    #[test]
    fn multipart_body_has_file_and_metadata_parts() {
        let body = multipart_file_body("BOUNDARY", "cat.png", "image/png", b"PNGDATA");
        let text = String::from_utf8(body).unwrap();
        assert_eq!(
            text,
            "--BOUNDARY\r\n\
             Content-Disposition: form-data; name=\"content\"; filename=\"cat.png\"\r\n\
             Content-Type: image/png\r\n\r\n\
             PNGDATA\r\n\
             --BOUNDARY\r\n\
             Content-Disposition: form-data; name=\"metadata\"\r\n\
             Content-Type: application/json\r\n\r\n\
             {}\r\n\
             --BOUNDARY--\r\n"
        );
    }

    #[test]
    fn multipart_headers_cannot_be_broken_by_user_input() {
        let body = multipart_file_body(
            "B",
            "evil\".png\r\nX-Injected: 1",
            "image/png\r\nX-Other: 2",
            b"",
        );
        let text = String::from_utf8(body).unwrap();
        assert!(text.contains("filename=\"evil%22.pngX-Injected: 1\"\r\n"));
        assert!(text.contains("Content-Type: image/pngX-Other: 2\r\n\r\n"));
        assert!(!text.contains("\r\nX-Injected"));
        assert!(!text.contains("\r\nX-Other"));
    }

    #[test]
    fn api_errors_show_what_replicate_said_was_wrong() {
        let body = r#"{"detail":"- input.seed: Invalid type. Expected: integer, given: null\n","status":422,"title":"Input validation failed","invalid_fields":[]}"#;
        assert_eq!(
            api_error_message("422 Unprocessable Entity", body),
            "Replicate API error (422 Unprocessable Entity): input.seed: Invalid type. Expected: integer, given: null"
        );
        assert_eq!(
            api_error_message("502 Bad Gateway", "upstream down"),
            "Replicate API error (502 Bad Gateway): upstream down"
        );
    }

    #[test]
    fn pagination_links_must_stay_on_the_replicate_api() {
        assert!(is_replicate_api_url(
            "https://api.replicate.com/v1/models?cursor=abc"
        ));
        assert!(!is_replicate_api_url(
            "http://api.replicate.com/v1/models?cursor=abc"
        ));
        assert!(!is_replicate_api_url("https://evil.example/v1/models"));
        assert!(!is_replicate_api_url(
            "https://api.replicate.com.evil.example/v1/models"
        ));
        assert!(!is_replicate_api_url("not a url"));
    }

    #[test]
    fn blank_api_key_counts_as_missing() {
        let mut settings = default_app_settings();
        assert_eq!(api_key(&settings, KEY_MISSING).unwrap_err(), KEY_MISSING);

        settings.replicate_api_key = Some("   ".to_string());
        assert_eq!(
            api_key(&settings, KEY_MISSING_WITH_HINT).unwrap_err(),
            KEY_MISSING_WITH_HINT
        );

        settings.replicate_api_key = Some(" r8_token ".to_string());
        assert_eq!(api_key(&settings, KEY_MISSING).unwrap(), "r8_token");
    }
}
