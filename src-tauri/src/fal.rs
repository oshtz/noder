//! fal.ai queue API: submit a request, poll its status, fetch the result,
//! cancel it. The follow-up URLs come back from fal and are handed to us again
//! by the frontend, so every one is validated before the API key is attached.

use std::time::Duration;

use reqwest::{Method, StatusCode, Url};
use serde::Serialize;
use serde_json::Value;
use tauri::State;

use crate::http_utils::{api_error, non_empty};
use crate::settings::{get_settings_cached, AppSettings};
use crate::state::{AppState, SHORT_REQUEST_TIMEOUT};

const FAL_QUEUE_HOST: &str = "queue.fal.run";
const PROVIDER_LABEL: &str = "fal.ai";
/// Public (unauthenticated) endpoint serving a model's OpenAPI document.
const FAL_SCHEMA_URL: &str = "https://fal.ai/api/openapi/queue/openapi.json";
const SCHEMA_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FalQueueHandle {
    pub request_id: String,
    pub status_url: String,
    pub response_url: String,
    pub cancel_url: String,
}

fn fal_key(settings: &AppSettings) -> Result<String, String> {
    non_empty(settings.fal_api_key.as_deref())
        .map(str::to_string)
        .ok_or_else(|| "fal.ai API key not configured. Please add it in Settings.".to_string())
}

/// Accepts fal model ids such as `fal-ai/flux/dev`: non-empty, only
/// `[A-Za-z0-9._/-]`, no `..`, no leading/trailing or doubled `/`.
/// Returns the trimmed id.
pub fn validate_fal_model(model: &str) -> Result<&str, String> {
    let model = model.trim();

    let valid = !model.is_empty()
        && model
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '/' | '-'))
        && !model.contains("..")
        && model.split('/').all(|segment| !segment.is_empty());

    if valid {
        Ok(model)
    } else {
        Err(format!("Invalid fal.ai model id: \"{}\"", model))
    }
}

/// Parses `raw` and accepts it only if it is `https://queue.fal.run/...` with
/// no credentials and no explicit port. The request is then made with the
/// returned `Url`, so what was validated is exactly what is contacted.
pub fn validate_fal_queue_url(raw: &str) -> Result<Url, String> {
    let rejected = || {
        format!(
            "Refusing to send the fal.ai API key to a URL outside https://{}/.",
            FAL_QUEUE_HOST
        )
    };

    let url = Url::parse(raw.trim()).map_err(|_| rejected())?;

    let allowed = url.scheme() == "https"
        && url.host_str() == Some(FAL_QUEUE_HOST)
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none();

    if allowed {
        Ok(url)
    } else {
        Err(rejected())
    }
}

fn submit_url(model: &str) -> Result<Url, String> {
    let model = validate_fal_model(model)?;
    validate_fal_queue_url(&format!("https://{}/{}", FAL_QUEUE_HOST, model))
}

/// URL of the public OpenAPI document for `model`, with the id query-encoded.
fn schema_url(model: &str) -> Result<Url, String> {
    let model = validate_fal_model(model)?;
    Url::parse_with_params(FAL_SCHEMA_URL, [("endpoint_id", model)])
        .map_err(|e| format!("Failed to build fal.ai schema URL: {}", e))
}

/// Reads the queue handle out of fal's submit response.
pub fn parse_submit_response(response: &Value) -> Result<FalQueueHandle, String> {
    let field = |name: &str| -> Result<String, String> {
        response
            .get(name)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .ok_or_else(|| format!("fal.ai response is missing \"{}\".", name))
    };

    Ok(FalQueueHandle {
        request_id: field("request_id")?,
        status_url: field("status_url")?,
        response_url: field("response_url")?,
        cancel_url: field("cancel_url")?,
    })
}

/// Cancelling succeeds on any 2xx. A 4xx saying the request already finished
/// (fal answers 400 `ALREADY_COMPLETED`) is also fine: there is nothing left
/// to cancel.
pub fn interpret_cancel_response(status: StatusCode, body: &str) -> Result<(), String> {
    if status.is_success() {
        return Ok(());
    }

    let normalized = body.to_ascii_uppercase().replace([' ', '-'], "_");
    if status.is_client_error() && normalized.contains("ALREADY_COMPLETED") {
        return Ok(());
    }

    Err(api_error(PROVIDER_LABEL, status, body))
}

fn parse_json(body: &str) -> Result<Value, String> {
    serde_json::from_str(body).map_err(|e| format!("Failed to parse fal.ai response: {}", e))
}

/// Sends an authenticated request to an already validated fal URL and returns
/// the status and body.
async fn fal_request(
    state: &AppState,
    api_key: &str,
    method: Method,
    url: Url,
    body: Option<&Value>,
    timeout: Option<Duration>,
) -> Result<(StatusCode, String), String> {
    let mut request = state
        .http
        .request(method, url)
        .header("Authorization", format!("Key {}", api_key));
    if let Some(body) = body {
        request = request.json(body);
    }
    if let Some(timeout) = timeout {
        request = request.timeout(timeout);
    }

    let response = request.send().await.map_err(|e| {
        if e.is_timeout() {
            "fal.ai request timed out.".to_string()
        } else {
            format!("Failed to reach fal.ai: {}", e)
        }
    })?;

    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|e| format!("Failed to read fal.ai response: {}", e))?;
    Ok((status, text))
}

fn success_json(status: StatusCode, body: &str) -> Result<Value, String> {
    if !status.is_success() {
        return Err(api_error(PROVIDER_LABEL, status, body));
    }
    parse_json(body)
}

#[tauri::command]
pub async fn fal_submit(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    model: String,
    input: Value,
) -> Result<FalQueueHandle, String> {
    let url = submit_url(&model)?;
    let settings = get_settings_cached(&app_handle, &state).await?;
    let api_key = fal_key(&settings)?;

    let (status, body) =
        fal_request(&state, &api_key, Method::POST, url, Some(&input), None).await?;

    parse_submit_response(&success_json(status, &body)?)
}

#[tauri::command]
pub async fn fal_status(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    status_url: String,
) -> Result<Value, String> {
    let url = validate_fal_queue_url(&status_url)?;
    let settings = get_settings_cached(&app_handle, &state).await?;
    let api_key = fal_key(&settings)?;

    let (status, body) = fal_request(
        &state,
        &api_key,
        Method::GET,
        url,
        None,
        Some(SHORT_REQUEST_TIMEOUT),
    )
    .await?;

    success_json(status, &body)
}

#[tauri::command]
pub async fn fal_result(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    response_url: String,
) -> Result<Value, String> {
    let url = validate_fal_queue_url(&response_url)?;
    let settings = get_settings_cached(&app_handle, &state).await?;
    let api_key = fal_key(&settings)?;

    let (status, body) = fal_request(&state, &api_key, Method::GET, url, None, None).await?;

    success_json(status, &body)
}

#[tauri::command]
pub async fn fal_cancel(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    cancel_url: String,
) -> Result<(), String> {
    let url = validate_fal_queue_url(&cancel_url)?;
    let settings = get_settings_cached(&app_handle, &state).await?;
    let api_key = fal_key(&settings)?;

    let (status, body) = fal_request(
        &state,
        &api_key,
        Method::PUT,
        url,
        None,
        Some(SHORT_REQUEST_TIMEOUT),
    )
    .await?;

    interpret_cancel_response(status, &body)
}

/// Fetches the OpenAPI document describing `model`'s inputs and outputs.
/// The endpoint is public, so no API key is read or sent.
#[tauri::command]
pub async fn fal_model_schema(state: State<'_, AppState>, model: String) -> Result<Value, String> {
    let url = schema_url(&model)?;

    let response = state
        .http
        .get(url)
        .timeout(SCHEMA_REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                "fal.ai request timed out.".to_string()
            } else {
                format!("Failed to reach fal.ai: {}", e)
            }
        })?;

    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|e| format!("Failed to read fal.ai response: {}", e))?;

    success_json(status, &body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::default_app_settings;
    use serde_json::json;

    #[test]
    fn accepts_real_model_ids() {
        for model in [
            "fal-ai/flux/dev",
            "fal-ai/flux-pro/v1.1-ultra",
            "fal-ai/kling-video/v2.1/master/image-to-video",
            "owner_name/model.v2",
            "single",
        ] {
            assert_eq!(validate_fal_model(model), Ok(model), "{model}");
        }
        assert_eq!(
            validate_fal_model("  fal-ai/flux/dev \n"),
            Ok("fal-ai/flux/dev")
        );
    }

    #[test]
    fn rejects_malformed_model_ids() {
        for model in [
            "",
            "   ",
            "/fal-ai/flux",
            "fal-ai/flux/",
            "fal-ai//flux",
            "fal-ai/../secret",
            "..",
            "fal-ai/flux..dev",
            "fal-ai/flux?x=1",
            "fal-ai/flux#frag",
            "fal-ai/flux dev",
            "fal-ai\\flux",
            "fal-ai/flux%2e%2e",
            "fal-ai/flux@evil.com",
            "fal-ai/flux:8080",
            "fal-ai/flüx",
        ] {
            assert!(
                validate_fal_model(model).is_err(),
                "{model:?} should be rejected"
            );
        }
    }

    #[test]
    fn submit_url_is_built_on_the_queue_host() {
        assert_eq!(
            submit_url("fal-ai/flux/dev").unwrap().as_str(),
            "https://queue.fal.run/fal-ai/flux/dev"
        );
        assert!(submit_url("../x").is_err());
    }

    #[test]
    fn schema_url_query_encodes_the_model_id() {
        assert_eq!(
            schema_url("fal-ai/kling-video/v2.1/pro/image-to-video")
                .unwrap()
                .as_str(),
            "https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=fal-ai%2Fkling-video%2Fv2.1%2Fpro%2Fimage-to-video"
        );
        assert_eq!(
            schema_url("  fal-ai/flux/dev \n").unwrap().as_str(),
            "https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=fal-ai%2Fflux%2Fdev"
        );

        let url = schema_url("owner_name/model.v2").unwrap();
        assert_eq!(url.scheme(), "https");
        assert_eq!(url.host_str(), Some("fal.ai"));
        assert_eq!(url.path(), "/api/openapi/queue/openapi.json");
        assert_eq!(
            url.query_pairs().collect::<Vec<_>>(),
            vec![("endpoint_id".into(), "owner_name/model.v2".into())]
        );
    }

    #[test]
    fn schema_url_rejects_invalid_model_ids() {
        for model in [
            "",
            "fal-ai/flux&x=1",
            "fal-ai/flux?x=1",
            "fal-ai/flux#frag",
            "fal-ai/../secret",
            "fal-ai/flux dev",
        ] {
            assert!(
                schema_url(model)
                    .unwrap_err()
                    .starts_with("Invalid fal.ai model id"),
                "{model:?} should be rejected"
            );
        }
    }

    #[test]
    fn schema_responses_are_returned_unchanged_or_reported() {
        let body = r#"{"openapi":"3.0.4","paths":{"/fal-ai/flux/dev":{"post":{}}}}"#;
        assert_eq!(
            success_json(StatusCode::OK, body).unwrap(),
            json!({ "openapi": "3.0.4", "paths": { "/fal-ai/flux/dev": { "post": {} } } })
        );
        assert_eq!(
            success_json(StatusCode::NOT_FOUND, r#"{"detail":"Endpoint not found"}"#).unwrap_err(),
            r#"fal.ai API error (404): {"detail":"Endpoint not found"}"#
        );
        assert!(success_json(StatusCode::OK, "<!DOCTYPE html>")
            .unwrap_err()
            .starts_with("Failed to parse fal.ai response"));
    }

    #[test]
    fn accepts_queue_urls() {
        for url in [
            "https://queue.fal.run/fal-ai/flux/requests/abc-123/status",
            "https://queue.fal.run/fal-ai/flux/requests/abc-123",
            "https://queue.fal.run/fal-ai/flux/requests/abc-123/cancel",
            "https://queue.fal.run/fal-ai/flux/requests/abc-123/status?logs=1",
            "https://queue.fal.run:443/fal-ai/flux/requests/abc-123",
            "HTTPS://QUEUE.FAL.RUN/fal-ai/flux/requests/abc-123",
            "  https://queue.fal.run/fal-ai/flux/requests/abc-123  ",
        ] {
            let parsed = validate_fal_queue_url(url).unwrap_or_else(|e| panic!("{url}: {e}"));
            assert_eq!(parsed.scheme(), "https");
            assert_eq!(parsed.host_str(), Some("queue.fal.run"));
        }
    }

    #[test]
    fn rejects_urls_that_would_leak_the_key() {
        for url in [
            "",
            "not a url",
            "queue.fal.run/fal-ai/flux",
            "/fal-ai/flux/requests/abc",
            "http://queue.fal.run/fal-ai/flux/requests/abc",
            "ftp://queue.fal.run/x",
            "https://fal.run/fal-ai/flux",
            "https://api.fal.ai/fal-ai/flux",
            "https://evil.example/fal-ai/flux",
            "https://queue.fal.run.evil.example/x",
            "https://evilqueue.fal.run/x",
            "https://queue.fal.run@evil.example/x",
            "https://user:pass@queue.fal.run/x",
            "https://user@queue.fal.run/x",
            "https://evil.example/?https://queue.fal.run/x",
            "https://evil.example#@queue.fal.run/x",
            "https://evil.example\\@queue.fal.run/x",
            "https://queue.fal.run:8443/x",
            "https://queue.fal.run.:443/x",
            "https://queue.fal.run%2eevil.example/x",
            "https://127.0.0.1/x",
            "https://[::1]/x",
            "file:///etc/passwd",
            "javascript:alert(1)",
        ] {
            assert!(
                validate_fal_queue_url(url).is_err(),
                "{url:?} should be rejected"
            );
        }
    }

    #[test]
    fn parses_submit_response_into_camel_case_handle() {
        let handle = parse_submit_response(&json!({
            "status": "IN_QUEUE",
            "request_id": "abc-123",
            "response_url": "https://queue.fal.run/fal-ai/flux/requests/abc-123",
            "status_url": "https://queue.fal.run/fal-ai/flux/requests/abc-123/status",
            "cancel_url": "https://queue.fal.run/fal-ai/flux/requests/abc-123/cancel",
            "queue_position": 0
        }))
        .unwrap();

        assert_eq!(
            serde_json::to_value(&handle).unwrap(),
            json!({
                "requestId": "abc-123",
                "statusUrl": "https://queue.fal.run/fal-ai/flux/requests/abc-123/status",
                "responseUrl": "https://queue.fal.run/fal-ai/flux/requests/abc-123",
                "cancelUrl": "https://queue.fal.run/fal-ai/flux/requests/abc-123/cancel"
            })
        );
    }

    #[test]
    fn submit_response_missing_fields_is_an_error() {
        let error = parse_submit_response(&json!({ "request_id": "abc" })).unwrap_err();
        assert_eq!(error, "fal.ai response is missing \"status_url\".");

        let error = parse_submit_response(&json!({ "detail": "nope" })).unwrap_err();
        assert_eq!(error, "fal.ai response is missing \"request_id\".");
    }

    #[test]
    fn cancel_treats_success_and_already_completed_as_ok() {
        assert!(interpret_cancel_response(StatusCode::OK, "").is_ok());
        assert!(interpret_cancel_response(
            StatusCode::ACCEPTED,
            r#"{"status":"CANCELLATION_REQUESTED"}"#
        )
        .is_ok());
        assert!(interpret_cancel_response(
            StatusCode::BAD_REQUEST,
            r#"{"status":"ALREADY_COMPLETED"}"#
        )
        .is_ok());
        assert!(interpret_cancel_response(
            StatusCode::CONFLICT,
            r#"{"detail":"Request already completed"}"#
        )
        .is_ok());
    }

    #[test]
    fn cancel_reports_other_failures() {
        assert_eq!(
            interpret_cancel_response(StatusCode::NOT_FOUND, r#"{"detail":"Not found"}"#)
                .unwrap_err(),
            r#"fal.ai API error (404): {"detail":"Not found"}"#
        );
        assert!(interpret_cancel_response(StatusCode::UNAUTHORIZED, "no").is_err());
        // A server error mentioning completion is still an error.
        assert!(interpret_cancel_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            r#"{"status":"ALREADY_COMPLETED"}"#
        )
        .is_err());
    }

    #[test]
    fn non_success_responses_include_status_and_body() {
        assert_eq!(
            success_json(
                StatusCode::UNPROCESSABLE_ENTITY,
                r#"{"detail":"bad prompt"}"#
            )
            .unwrap_err(),
            r#"fal.ai API error (422): {"detail":"bad prompt"}"#
        );
        assert_eq!(
            success_json(StatusCode::ACCEPTED, r#"{"status":"IN_PROGRESS"}"#).unwrap(),
            json!({ "status": "IN_PROGRESS" })
        );
        assert!(success_json(StatusCode::OK, "<html>")
            .unwrap_err()
            .starts_with("Failed to parse fal.ai response"));
    }

    #[test]
    fn fal_key_is_required() {
        let mut settings = default_app_settings();
        assert_eq!(
            fal_key(&settings).unwrap_err(),
            "fal.ai API key not configured. Please add it in Settings."
        );

        settings.fal_api_key = Some(" key-id:secret ".to_string());
        assert_eq!(fal_key(&settings).unwrap(), "key-id:secret");
    }
}
