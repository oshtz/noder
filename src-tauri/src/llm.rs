//! `llm_chat_completion`: one chat-completion command for every text provider.
//!
//! OpenAI, Gemini, Ollama and LM Studio all speak the OpenAI chat-completions
//! dialect; Anthropic's Messages API needs the request converted and the
//! response read differently. Everything except the HTTP round trip is a pure
//! function so it can be unit-tested without a network.

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tauri::State;

use crate::http_utils::{api_error, non_empty};
use crate::settings::{get_settings_cached, AppSettings};
use crate::state::AppState;

const OPENAI_CHAT_URL: &str = "https://api.openai.com/v1/chat/completions";
const GEMINI_CHAT_URL: &str =
    "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
const ANTHROPIC_MESSAGES_URL: &str = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION: &str = "2023-06-01";
/// `max_tokens` is mandatory on the Messages API; used when the caller sets none.
const ANTHROPIC_DEFAULT_MAX_TOKENS: u32 = 4096;
const OLLAMA_DEFAULT_BASE_URL: &str = "http://localhost:11434";
const LM_STUDIO_DEFAULT_BASE_URL: &str = "http://localhost:1234";

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LlmChatRequest {
    pub provider: String,
    pub model: String,
    pub messages: Vec<LlmMessage>,
    pub system: Option<String>,
    pub temperature: Option<f32>,
    pub max_tokens: Option<u32>,
}

/// `content` is either a string or an OpenAI-style parts array
/// (`{"type":"text",..}` / `{"type":"image_url","image_url":{"url":..}}`).
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct LlmMessage {
    pub role: String,
    pub content: Value,
}

#[derive(Debug, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LlmChatResponse {
    pub text: String,
    pub model: Option<String>,
    pub finish_reason: Option<String>,
    pub usage: Option<Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Provider {
    OpenAi,
    Gemini,
    Ollama,
    LmStudio,
    Anthropic,
}

impl Provider {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value.trim().to_ascii_lowercase().as_str() {
            "openai" => Ok(Self::OpenAi),
            "gemini" => Ok(Self::Gemini),
            "ollama" => Ok(Self::Ollama),
            "lmstudio" => Ok(Self::LmStudio),
            "anthropic" => Ok(Self::Anthropic),
            _ => Err(format!("Unsupported provider: {}", value.trim())),
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::OpenAi => "OpenAI",
            Self::Gemini => "Gemini",
            Self::Ollama => "Ollama",
            Self::LmStudio => "LM Studio",
            Self::Anthropic => "Anthropic",
        }
    }

    /// Name of the output-token limit field in the request body.
    fn token_limit_param(self) -> &'static str {
        match self {
            Self::OpenAi => "max_completion_tokens",
            _ => "max_tokens",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Auth {
    None,
    Bearer(String),
    AnthropicKey(String),
}

/// Where a request goes and how it authenticates.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Target {
    url: String,
    auth: Auth,
    /// Set for local servers (Ollama, LM Studio); used in the "is it running?" hint.
    local_base_url: Option<String>,
}

fn missing_key_error(provider: Provider) -> String {
    format!(
        "{} API key not configured. Please add it in Settings.",
        provider.label()
    )
}

fn require_key(provider: Provider, key: Option<&str>) -> Result<String, String> {
    non_empty(key)
        .map(str::to_string)
        .ok_or_else(|| missing_key_error(provider))
}

/// Normalises a user-configured server address to a bare base URL: trims
/// whitespace and trailing slashes, drops a trailing `/v1` (or a full
/// `/v1/chat/completions`), assumes `http://` when no scheme is given, and
/// falls back to `default` when nothing usable is configured.
pub fn normalize_base_url(configured: Option<&str>, default: &str) -> String {
    fn strip_suffix_ignore_case<'a>(value: &'a str, suffix: &str) -> &'a str {
        let split = value.len().saturating_sub(suffix.len());
        match value.get(split..) {
            Some(tail) if tail.eq_ignore_ascii_case(suffix) => &value[..split],
            _ => value,
        }
    }

    let raw = non_empty(configured).unwrap_or(default);
    let mut base = raw.trim_end_matches('/');
    base = strip_suffix_ignore_case(base, "/chat/completions").trim_end_matches('/');
    base = strip_suffix_ignore_case(base, "/v1").trim_end_matches('/');

    if base.is_empty() || base.ends_with(':') {
        return default.to_string();
    }
    if base.contains("://") {
        base.to_string()
    } else {
        format!("http://{}", base)
    }
}

/// Chat-completions endpoint of an OpenAI-compatible server at `base_url`
/// (as returned by `normalize_base_url`).
pub fn chat_completions_url(base_url: &str) -> String {
    format!("{}/v1/chat/completions", base_url)
}

fn local_target(
    provider: Provider,
    configured: Option<&str>,
    default: &str,
) -> Result<Target, String> {
    let base_url = normalize_base_url(configured, default);
    let url = chat_completions_url(&base_url);

    let valid = reqwest::Url::parse(&url)
        .is_ok_and(|parsed| matches!(parsed.scheme(), "http" | "https") && parsed.has_host());
    if !valid {
        return Err(format!(
            "Invalid {} base URL \"{}\". Please check it in Settings.",
            provider.label(),
            configured.unwrap_or(default).trim()
        ));
    }

    Ok(Target {
        url,
        auth: Auth::None,
        local_base_url: Some(base_url),
    })
}

fn resolve_target(provider: Provider, settings: &AppSettings) -> Result<Target, String> {
    match provider {
        Provider::OpenAi => Ok(Target {
            url: OPENAI_CHAT_URL.to_string(),
            auth: Auth::Bearer(require_key(provider, settings.openai_api_key.as_deref())?),
            local_base_url: None,
        }),
        Provider::Gemini => Ok(Target {
            url: GEMINI_CHAT_URL.to_string(),
            auth: Auth::Bearer(require_key(provider, settings.gemini_api_key.as_deref())?),
            local_base_url: None,
        }),
        Provider::Anthropic => Ok(Target {
            url: ANTHROPIC_MESSAGES_URL.to_string(),
            auth: Auth::AnthropicKey(require_key(
                provider,
                settings.anthropic_api_key.as_deref(),
            )?),
            local_base_url: None,
        }),
        Provider::Ollama => local_target(
            provider,
            settings.ollama_base_url.as_deref(),
            OLLAMA_DEFAULT_BASE_URL,
        ),
        Provider::LmStudio => local_target(
            provider,
            settings.lm_studio_base_url.as_deref(),
            LM_STUDIO_DEFAULT_BASE_URL,
        ),
    }
}

/// JSON number for an `f32` without the float-widening noise
/// (`0.7_f32 as f64` is `0.699999988079071`). `None` for NaN/infinity.
fn f32_to_json(value: f32) -> Option<Value> {
    if !value.is_finite() {
        return None;
    }
    value.to_string().parse::<f64>().ok().map(Value::from)
}

fn has_text(value: Option<&str>) -> Option<&str> {
    value.filter(|text| !text.trim().is_empty())
}

fn validate_request(request: &LlmChatRequest) -> Result<(), String> {
    if request.model.trim().is_empty() {
        return Err("No model selected.".to_string());
    }
    if request.messages.is_empty() {
        return Err("At least one message is required.".to_string());
    }
    Ok(())
}

/// Request body for the OpenAI-compatible providers.
pub fn build_openai_compatible_body(request: &LlmChatRequest, token_limit_param: &str) -> Value {
    let mut messages = Vec::with_capacity(request.messages.len() + 1);
    if let Some(system) = has_text(request.system.as_deref()) {
        messages.push(json!({ "role": "system", "content": system }));
    }
    messages.extend(
        request
            .messages
            .iter()
            .map(|message| json!({ "role": message.role, "content": message.content })),
    );

    let mut body = Map::new();
    body.insert("model".to_string(), json!(request.model.trim()));
    body.insert("messages".to_string(), Value::Array(messages));
    if let Some(temperature) = request.temperature.and_then(f32_to_json) {
        body.insert("temperature".to_string(), temperature);
    }
    if let Some(max_tokens) = request.max_tokens {
        body.insert(token_limit_param.to_string(), json!(max_tokens));
    }
    Value::Object(body)
}

/// Splits `data:<media type>[;param]*;base64,<data>` into `(media type, data)`.
/// Returns `None` for anything that is not a base64 data URL.
pub fn parse_base64_data_url(url: &str) -> Option<(String, String)> {
    let scheme = url.get(..5)?;
    if !scheme.eq_ignore_ascii_case("data:") {
        return None;
    }
    let (meta, data) = url[5..].split_once(',')?;

    let mut params = meta.split(';');
    let media_type = params.next()?.trim().to_ascii_lowercase();
    let is_base64 = params.any(|param| param.trim().eq_ignore_ascii_case("base64"));
    let data = data.trim();

    if media_type.is_empty() || !is_base64 || data.is_empty() {
        return None;
    }

    // `image/jpg` is a common mislabel the API rejects.
    let media_type = if media_type == "image/jpg" {
        "image/jpeg".to_string()
    } else {
        media_type
    };
    Some((media_type, data.to_string()))
}

/// OpenAI `image_url` part -> Anthropic `image` block.
fn anthropic_image_block(part: &Value) -> Result<Value, String> {
    let url = match part.get("image_url") {
        Some(Value::String(url)) => url.as_str(),
        Some(Value::Object(image)) => image.get("url").and_then(Value::as_str).unwrap_or(""),
        _ => "",
    }
    .trim();

    if let Some((media_type, data)) = parse_base64_data_url(url) {
        return Ok(json!({
            "type": "image",
            "source": { "type": "base64", "media_type": media_type, "data": data }
        }));
    }

    let lower = url.to_ascii_lowercase();
    if lower.starts_with("https://") || lower.starts_with("http://") {
        return Ok(json!({
            "type": "image",
            "source": { "type": "url", "url": url }
        }));
    }

    if url.is_empty() {
        Err("Image part is missing its URL.".to_string())
    } else {
        Err("Unsupported image URL: expected an http(s) URL or a base64 data URL.".to_string())
    }
}

/// One OpenAI-style content part -> Anthropic content block. `None` drops the
/// part (empty text blocks are rejected by the API).
fn anthropic_content_block(part: &Value) -> Result<Option<Value>, String> {
    if let Value::String(text) = part {
        return Ok((!text.is_empty()).then(|| json!({ "type": "text", "text": text })));
    }

    match part.get("type").and_then(Value::as_str) {
        Some("text") => {
            let is_non_empty = part
                .get("text")
                .and_then(Value::as_str)
                .is_some_and(|text| !text.is_empty());
            Ok(is_non_empty.then(|| part.clone()))
        }
        Some("image_url") => anthropic_image_block(part).map(Some),
        // Already Anthropic-shaped (e.g. `image`, `document`): pass through.
        _ => Ok(Some(part.clone())),
    }
}

fn anthropic_content(content: &Value) -> Result<Value, String> {
    match content {
        Value::String(_) => Ok(content.clone()),
        Value::Array(parts) => {
            let mut blocks = Vec::with_capacity(parts.len());
            for part in parts {
                if let Some(block) = anthropic_content_block(part)? {
                    blocks.push(block);
                }
            }
            Ok(Value::Array(blocks))
        }
        _ => Err("Message content must be a string or an array of content parts.".to_string()),
    }
}

/// Plain text of a message content value: the string itself, or the text parts
/// of a parts array joined together.
fn content_text(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| match part {
                Value::String(text) => Some(text.as_str()),
                _ => match part.get("type").and_then(Value::as_str) {
                    Some("text") | Some("output_text") | None => {
                        part.get("text").and_then(Value::as_str)
                    }
                    _ => None,
                },
            })
            .collect(),
        _ => String::new(),
    }
}

/// Converts OpenAI-style messages to the Messages API shape. Returns the
/// `system` prompt (the explicit one plus any `system`-role messages, in
/// order) and the remaining messages.
pub fn convert_anthropic_messages(
    system: Option<&str>,
    messages: &[LlmMessage],
) -> Result<(Option<String>, Vec<Value>), String> {
    let mut system_parts: Vec<String> = Vec::new();
    if let Some(system) = has_text(system) {
        system_parts.push(system.to_string());
    }

    let mut converted = Vec::with_capacity(messages.len());
    for message in messages {
        let role = message.role.trim();
        if role.eq_ignore_ascii_case("system") || role.eq_ignore_ascii_case("developer") {
            let text = content_text(&message.content);
            if !text.trim().is_empty() {
                system_parts.push(text);
            }
            continue;
        }
        converted.push(json!({
            "role": role,
            "content": anthropic_content(&message.content)?,
        }));
    }

    let system = (!system_parts.is_empty()).then(|| system_parts.join("\n\n"));
    Ok((system, converted))
}

/// Request body for Anthropic's Messages API.
pub fn build_anthropic_body(request: &LlmChatRequest) -> Result<Value, String> {
    let (system, messages) =
        convert_anthropic_messages(request.system.as_deref(), &request.messages)?;
    if messages.is_empty() {
        return Err("Anthropic requires at least one user message.".to_string());
    }

    let mut body = Map::new();
    body.insert("model".to_string(), json!(request.model.trim()));
    body.insert(
        "max_tokens".to_string(),
        json!(request.max_tokens.unwrap_or(ANTHROPIC_DEFAULT_MAX_TOKENS)),
    );
    if let Some(system) = system {
        body.insert("system".to_string(), json!(system));
    }
    if let Some(temperature) = request.temperature.and_then(f32_to_json) {
        body.insert("temperature".to_string(), temperature);
    }
    body.insert("messages".to_string(), Value::Array(messages));
    Ok(Value::Object(body))
}

fn build_request_body(provider: Provider, request: &LlmChatRequest) -> Result<Value, String> {
    validate_request(request)?;
    match provider {
        Provider::Anthropic => build_anthropic_body(request),
        _ => Ok(build_openai_compatible_body(
            request,
            provider.token_limit_param(),
        )),
    }
}

fn string_field(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

fn usage_field(value: &Value) -> Option<Value> {
    value.get("usage").filter(|usage| !usage.is_null()).cloned()
}

/// Reads an OpenAI-style chat-completions response.
pub fn parse_openai_compatible_response(
    provider_label: &str,
    response: &Value,
) -> Result<LlmChatResponse, String> {
    let choice = response
        .get("choices")
        .and_then(|choices| choices.get(0))
        .ok_or_else(|| format!("{} returned no choices in its response.", provider_label))?;

    let text = choice
        .get("message")
        .and_then(|message| message.get("content"))
        .map(content_text)
        .unwrap_or_default();

    Ok(LlmChatResponse {
        text,
        model: string_field(response, "model"),
        finish_reason: string_field(choice, "finish_reason"),
        usage: usage_field(response),
    })
}

/// Reads a Messages API response: the text of every `text` block, in order.
/// Other block types (thinking, tool use, ...) are ignored.
pub fn parse_anthropic_response(response: &Value) -> Result<LlmChatResponse, String> {
    let blocks = response
        .get("content")
        .and_then(Value::as_array)
        .ok_or("Anthropic returned no content in its response.")?;

    let text = blocks
        .iter()
        .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|block| block.get("text").and_then(Value::as_str))
        .collect();

    Ok(LlmChatResponse {
        text,
        model: string_field(response, "model"),
        finish_reason: string_field(response, "stop_reason"),
        usage: usage_field(response),
    })
}

fn parse_response(provider: Provider, response: &Value) -> Result<LlmChatResponse, String> {
    match provider {
        Provider::Anthropic => parse_anthropic_response(response),
        _ => parse_openai_compatible_response(provider.label(), response),
    }
}

/// Some models reject sampling parameters outright (current Claude models,
/// OpenAI reasoning models) or a value outside their range. When a 400 names
/// `temperature` and we sent one, the request is retried once without it.
fn should_retry_without_temperature(
    status: u16,
    response_body: &str,
    request_body: &Value,
) -> bool {
    status == 400
        && request_body.get("temperature").is_some()
        && response_body.to_ascii_lowercase().contains("temperature")
}

fn local_server_unreachable(provider: Provider, base_url: &str) -> String {
    format!(
        "{label} does not seem to be running at {base_url}. Start {label} or update its base URL in Settings, then try again.",
        label = provider.label(),
        base_url = base_url
    )
}

fn describe_send_error(provider: Provider, target: &Target, error: &reqwest::Error) -> String {
    if let Some(base_url) = target.local_base_url.as_deref() {
        if error.is_connect() {
            return local_server_unreachable(provider, base_url);
        }
    }
    if error.is_timeout() {
        return format!("{} request timed out.", provider.label());
    }
    format!("Failed to reach {}: {}", provider.label(), error)
}

async fn send_chat_request(
    client: &reqwest::Client,
    provider: Provider,
    target: &Target,
    body: &Value,
) -> Result<(reqwest::StatusCode, String), String> {
    let mut request = client.post(&target.url).json(body);
    request = match &target.auth {
        Auth::None => request,
        Auth::Bearer(key) => request.bearer_auth(key),
        Auth::AnthropicKey(key) => request
            .header("x-api-key", key)
            .header("anthropic-version", ANTHROPIC_VERSION),
    };

    let response = request
        .send()
        .await
        .map_err(|e| describe_send_error(provider, target, &e))?;

    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|e| format!("Failed to read {} response: {}", provider.label(), e))?;
    Ok((status, text))
}

#[tauri::command]
pub async fn llm_chat_completion(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    request: LlmChatRequest,
) -> Result<LlmChatResponse, String> {
    let provider = Provider::parse(&request.provider)?;
    let settings = get_settings_cached(&app_handle, &state).await?;
    let target = resolve_target(provider, &settings)?;
    let mut body = build_request_body(provider, &request)?;

    let (mut status, mut text) = send_chat_request(&state.http, provider, &target, &body).await?;

    if should_retry_without_temperature(status.as_u16(), &text, &body) {
        if let Some(fields) = body.as_object_mut() {
            fields.remove("temperature");
        }
        (status, text) = send_chat_request(&state.http, provider, &target, &body).await?;
    }

    if !status.is_success() {
        return Err(api_error(provider.label(), status, &text));
    }

    let response: Value = serde_json::from_str(&text)
        .map_err(|e| format!("Failed to parse {} response: {}", provider.label(), e))?;
    parse_response(provider, &response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::default_app_settings;

    fn message(role: &str, content: Value) -> LlmMessage {
        LlmMessage {
            role: role.to_string(),
            content,
        }
    }

    fn request(messages: Vec<LlmMessage>) -> LlmChatRequest {
        LlmChatRequest {
            provider: "openai".to_string(),
            model: "test-model".to_string(),
            messages,
            system: None,
            temperature: None,
            max_tokens: None,
        }
    }

    // --- request / response structs -------------------------------------

    #[test]
    fn request_deserializes_from_camel_case() {
        let request: LlmChatRequest = serde_json::from_value(json!({
            "provider": "anthropic",
            "model": "some-model",
            "messages": [
                { "role": "user", "content": "hi" },
                { "role": "user", "content": [{ "type": "text", "text": "parts" }] }
            ],
            "system": "be brief",
            "temperature": 0.5,
            "maxTokens": 256
        }))
        .unwrap();

        assert_eq!(request.provider, "anthropic");
        assert_eq!(request.max_tokens, Some(256));
        assert_eq!(request.temperature, Some(0.5));
        assert_eq!(request.system.as_deref(), Some("be brief"));
        assert_eq!(request.messages.len(), 2);
        assert!(request.messages[1].content.is_array());
    }

    #[test]
    fn request_optional_fields_may_be_omitted() {
        let request: LlmChatRequest = serde_json::from_value(json!({
            "provider": "ollama",
            "model": "llama3",
            "messages": [{ "role": "user", "content": "hi" }]
        }))
        .unwrap();

        assert!(request.system.is_none());
        assert!(request.temperature.is_none());
        assert!(request.max_tokens.is_none());
    }

    #[test]
    fn response_serializes_to_camel_case() {
        let response = LlmChatResponse {
            text: "hello".to_string(),
            model: Some("m".to_string()),
            finish_reason: Some("stop".to_string()),
            usage: Some(json!({ "total_tokens": 3 })),
        };

        assert_eq!(
            serde_json::to_value(&response).unwrap(),
            json!({
                "text": "hello",
                "model": "m",
                "finishReason": "stop",
                "usage": { "total_tokens": 3 }
            })
        );
    }

    // --- providers and targets -------------------------------------------

    #[test]
    fn parses_known_providers() {
        assert_eq!(Provider::parse("openai").unwrap(), Provider::OpenAi);
        assert_eq!(Provider::parse("gemini").unwrap(), Provider::Gemini);
        assert_eq!(Provider::parse("ollama").unwrap(), Provider::Ollama);
        assert_eq!(Provider::parse("lmstudio").unwrap(), Provider::LmStudio);
        assert_eq!(Provider::parse(" Anthropic ").unwrap(), Provider::Anthropic);
    }

    #[test]
    fn rejects_unknown_providers() {
        assert_eq!(
            Provider::parse("openrouter").unwrap_err(),
            "Unsupported provider: openrouter"
        );
        assert_eq!(Provider::parse("").unwrap_err(), "Unsupported provider: ");
    }

    #[test]
    fn hosted_providers_require_their_key() {
        let mut settings = default_app_settings();

        assert_eq!(
            resolve_target(Provider::OpenAi, &settings).unwrap_err(),
            "OpenAI API key not configured. Please add it in Settings."
        );
        assert_eq!(
            resolve_target(Provider::Gemini, &settings).unwrap_err(),
            "Gemini API key not configured. Please add it in Settings."
        );
        assert_eq!(
            resolve_target(Provider::Anthropic, &settings).unwrap_err(),
            "Anthropic API key not configured. Please add it in Settings."
        );

        settings.openai_api_key = Some("   ".to_string());
        assert!(resolve_target(Provider::OpenAi, &settings).is_err());
    }

    #[test]
    fn hosted_providers_use_fixed_endpoints_and_their_own_key() {
        let mut settings = default_app_settings();
        settings.openai_api_key = Some(" sk-openai ".to_string());
        settings.gemini_api_key = Some("gemini-key".to_string());
        settings.anthropic_api_key = Some("sk-ant".to_string());

        assert_eq!(
            resolve_target(Provider::OpenAi, &settings).unwrap(),
            Target {
                url: "https://api.openai.com/v1/chat/completions".to_string(),
                auth: Auth::Bearer("sk-openai".to_string()),
                local_base_url: None,
            }
        );
        assert_eq!(
            resolve_target(Provider::Gemini, &settings).unwrap(),
            Target {
                url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
                    .to_string(),
                auth: Auth::Bearer("gemini-key".to_string()),
                local_base_url: None,
            }
        );
        assert_eq!(
            resolve_target(Provider::Anthropic, &settings).unwrap(),
            Target {
                url: "https://api.anthropic.com/v1/messages".to_string(),
                auth: Auth::AnthropicKey("sk-ant".to_string()),
                local_base_url: None,
            }
        );
    }

    #[test]
    fn local_providers_need_no_key_and_use_configured_or_default_base() {
        let mut settings = default_app_settings();
        settings.ollama_base_url = None;
        settings.lm_studio_base_url = Some("http://192.168.1.20:5000/v1/".to_string());

        assert_eq!(
            resolve_target(Provider::Ollama, &settings).unwrap(),
            Target {
                url: "http://localhost:11434/v1/chat/completions".to_string(),
                auth: Auth::None,
                local_base_url: Some("http://localhost:11434".to_string()),
            }
        );
        assert_eq!(
            resolve_target(Provider::LmStudio, &settings).unwrap(),
            Target {
                url: "http://192.168.1.20:5000/v1/chat/completions".to_string(),
                auth: Auth::None,
                local_base_url: Some("http://192.168.1.20:5000".to_string()),
            }
        );
    }

    #[test]
    fn invalid_local_base_url_is_reported() {
        let mut settings = default_app_settings();
        settings.ollama_base_url = Some("ftp://example.com".to_string());

        let error = resolve_target(Provider::Ollama, &settings).unwrap_err();
        assert!(error.starts_with("Invalid Ollama base URL"), "{error}");
    }

    #[test]
    fn normalizes_base_urls() {
        let default = "http://localhost:11434";
        let cases = [
            (None, "http://localhost:11434"),
            (Some(""), "http://localhost:11434"),
            (Some("   "), "http://localhost:11434"),
            (Some("http://localhost:11434"), "http://localhost:11434"),
            (Some("http://localhost:11434/"), "http://localhost:11434"),
            (Some("http://localhost:11434///"), "http://localhost:11434"),
            (Some("http://localhost:11434/v1"), "http://localhost:11434"),
            (Some("http://localhost:11434/v1/"), "http://localhost:11434"),
            (Some("http://localhost:11434/V1"), "http://localhost:11434"),
            (
                Some("http://localhost:11434/v1/chat/completions"),
                "http://localhost:11434",
            ),
            (Some("  http://host:8080/  "), "http://host:8080"),
            (
                Some("https://llm.example.com/api/v1"),
                "https://llm.example.com/api",
            ),
            (Some("localhost:1234"), "http://localhost:1234"),
            (Some("127.0.0.1:1234/v1"), "http://127.0.0.1:1234"),
            (Some("/v1"), "http://localhost:11434"),
            (Some("/"), "http://localhost:11434"),
            // A path that merely ends in "v1" without the slash is left alone.
            (Some("http://host/apiv1"), "http://host/apiv1"),
        ];

        for (configured, expected) in cases {
            assert_eq!(
                normalize_base_url(configured, default),
                expected,
                "configured: {configured:?}"
            );
        }
    }

    #[test]
    fn builds_chat_completions_url() {
        assert_eq!(
            chat_completions_url("http://localhost:1234"),
            "http://localhost:1234/v1/chat/completions"
        );
    }

    // --- OpenAI-compatible request bodies --------------------------------

    #[test]
    fn openai_body_is_minimal_when_no_options_are_set() {
        let body = build_openai_compatible_body(
            &request(vec![message("user", json!("hello"))]),
            "max_tokens",
        );

        assert_eq!(
            body,
            json!({
                "model": "test-model",
                "messages": [{ "role": "user", "content": "hello" }]
            })
        );
    }

    #[test]
    fn openai_body_prepends_system_and_passes_content_through() {
        let parts = json!([
            { "type": "text", "text": "what is this?" },
            { "type": "image_url", "image_url": { "url": "data:image/png;base64,AAAA" } }
        ]);
        let mut req = request(vec![
            message("user", parts.clone()),
            message("assistant", json!("a cat")),
        ]);
        req.system = Some("You are terse.".to_string());

        let body = build_openai_compatible_body(&req, "max_tokens");

        assert_eq!(
            body["messages"],
            json!([
                { "role": "system", "content": "You are terse." },
                { "role": "user", "content": parts },
                { "role": "assistant", "content": "a cat" }
            ])
        );
    }

    #[test]
    fn openai_body_skips_blank_system_prompt() {
        let mut req = request(vec![message("user", json!("hello"))]);
        req.system = Some("  \n ".to_string());

        let body = build_openai_compatible_body(&req, "max_tokens");

        assert_eq!(body["messages"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn token_limit_field_depends_on_provider() {
        let mut req = request(vec![message("user", json!("hello"))]);
        req.max_tokens = Some(512);
        req.temperature = Some(0.7);

        let openai = build_request_body(Provider::OpenAi, &req).unwrap();
        assert_eq!(openai["max_completion_tokens"], json!(512));
        assert!(openai.get("max_tokens").is_none());
        assert_eq!(openai["temperature"], json!(0.7));

        for provider in [Provider::Gemini, Provider::Ollama, Provider::LmStudio] {
            let body = build_request_body(provider, &req).unwrap();
            assert_eq!(body["max_tokens"], json!(512), "{provider:?}");
            assert!(body.get("max_completion_tokens").is_none(), "{provider:?}");
            assert_eq!(body["temperature"], json!(0.7), "{provider:?}");
        }
    }

    #[test]
    fn temperature_is_serialized_without_float_noise() {
        let mut req = request(vec![message("user", json!("hello"))]);
        req.temperature = Some(0.7);
        let body = build_openai_compatible_body(&req, "max_tokens");
        assert!(serde_json::to_string(&body)
            .unwrap()
            .contains("\"temperature\":0.7}"));

        req.temperature = Some(0.0);
        let body = build_openai_compatible_body(&req, "max_tokens");
        assert_eq!(body["temperature"], json!(0.0));

        req.temperature = Some(f32::NAN);
        let body = build_openai_compatible_body(&req, "max_tokens");
        assert!(body.get("temperature").is_none());
    }

    #[test]
    fn requests_without_model_or_messages_are_rejected() {
        let mut req = request(vec![message("user", json!("hello"))]);
        req.model = "  ".to_string();
        assert_eq!(
            build_request_body(Provider::OpenAi, &req).unwrap_err(),
            "No model selected."
        );

        let req = request(vec![]);
        assert_eq!(
            build_request_body(Provider::Anthropic, &req).unwrap_err(),
            "At least one message is required."
        );
    }

    // --- OpenAI-compatible responses --------------------------------------

    #[test]
    fn parses_openai_string_content() {
        let response = json!({
            "id": "chatcmpl-1",
            "model": "gpt-test-2026",
            "choices": [{
                "index": 0,
                "message": { "role": "assistant", "content": "Hello there" },
                "finish_reason": "stop"
            }],
            "usage": { "prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7 }
        });

        assert_eq!(
            parse_openai_compatible_response("OpenAI", &response).unwrap(),
            LlmChatResponse {
                text: "Hello there".to_string(),
                model: Some("gpt-test-2026".to_string()),
                finish_reason: Some("stop".to_string()),
                usage: Some(
                    json!({ "prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7 })
                ),
            }
        );
    }

    #[test]
    fn parses_openai_parts_content_by_joining_text_parts() {
        let response = json!({
            "choices": [{
                "message": {
                    "role": "assistant",
                    "content": [
                        { "type": "text", "text": "Hello" },
                        { "type": "image_url", "image_url": { "url": "https://x/y.png" } },
                        { "type": "text", "text": ", world" }
                    ]
                },
                "finish_reason": "length"
            }]
        });

        let parsed = parse_openai_compatible_response("Gemini", &response).unwrap();
        assert_eq!(parsed.text, "Hello, world");
        assert_eq!(parsed.finish_reason.as_deref(), Some("length"));
        assert_eq!(parsed.model, None);
        assert_eq!(parsed.usage, None);
    }

    #[test]
    fn null_openai_content_becomes_empty_text() {
        let response = json!({
            "model": "m",
            "choices": [{
                "message": { "role": "assistant", "content": null },
                "finish_reason": "content_filter"
            }],
            "usage": null
        });

        let parsed = parse_openai_compatible_response("OpenAI", &response).unwrap();
        assert_eq!(parsed.text, "");
        assert_eq!(parsed.finish_reason.as_deref(), Some("content_filter"));
        assert_eq!(parsed.usage, None);
    }

    #[test]
    fn missing_choices_is_an_error() {
        for response in [
            json!({}),
            json!({ "choices": [] }),
            json!({ "choices": null }),
        ] {
            assert_eq!(
                parse_openai_compatible_response("Ollama", &response).unwrap_err(),
                "Ollama returned no choices in its response."
            );
        }
    }

    // --- Anthropic conversion ---------------------------------------------

    #[test]
    fn parses_base64_data_urls() {
        assert_eq!(
            parse_base64_data_url("data:image/png;base64,iVBORw0KGgo="),
            Some(("image/png".to_string(), "iVBORw0KGgo=".to_string()))
        );
        assert_eq!(
            parse_base64_data_url("data:IMAGE/JPG;charset=utf-8;base64,/9j/4AAQ"),
            Some(("image/jpeg".to_string(), "/9j/4AAQ".to_string()))
        );
        assert_eq!(parse_base64_data_url("data:image/png,rawdata"), None);
        assert_eq!(parse_base64_data_url("data:;base64,AAAA"), None);
        assert_eq!(parse_base64_data_url("data:image/png;base64,"), None);
        assert_eq!(parse_base64_data_url("data:image/png;base64"), None);
        assert_eq!(parse_base64_data_url("https://example.com/a.png"), None);
        assert_eq!(parse_base64_data_url(""), None);
    }

    #[test]
    fn anthropic_string_content_passes_through() {
        let (system, messages) = convert_anthropic_messages(
            None,
            &[
                message("user", json!("hi")),
                message("assistant", json!("hello")),
            ],
        )
        .unwrap();

        assert_eq!(system, None);
        assert_eq!(
            messages,
            vec![
                json!({ "role": "user", "content": "hi" }),
                json!({ "role": "assistant", "content": "hello" })
            ]
        );
    }

    #[test]
    fn anthropic_parts_are_converted_to_blocks() {
        let (_, messages) = convert_anthropic_messages(
            None,
            &[message(
                "user",
                json!([
                    { "type": "text", "text": "compare these" },
                    { "type": "image_url", "image_url": { "url": "data:image/png;base64,AAAA" } },
                    { "type": "image_url", "image_url": { "url": "https://example.com/cat.jpg" } },
                    { "type": "image_url", "image_url": "http://example.com/dog.webp" },
                    { "type": "text", "text": "" }
                ]),
            )],
        )
        .unwrap();

        assert_eq!(
            messages,
            vec![json!({
                "role": "user",
                "content": [
                    { "type": "text", "text": "compare these" },
                    {
                        "type": "image",
                        "source": { "type": "base64", "media_type": "image/png", "data": "AAAA" }
                    },
                    {
                        "type": "image",
                        "source": { "type": "url", "url": "https://example.com/cat.jpg" }
                    },
                    {
                        "type": "image",
                        "source": { "type": "url", "url": "http://example.com/dog.webp" }
                    }
                ]
            })]
        );
    }

    #[test]
    fn anthropic_native_blocks_pass_through_unchanged() {
        let native = json!({
            "type": "image",
            "source": { "type": "base64", "media_type": "image/webp", "data": "BBBB" }
        });
        let (_, messages) =
            convert_anthropic_messages(None, &[message("user", json!([native.clone()]))]).unwrap();

        assert_eq!(messages[0]["content"], json!([native]));
    }

    #[test]
    fn anthropic_rejects_unusable_image_urls() {
        for url in ["file:///etc/passwd", "data:image/png,notbase64", "blob:abc"] {
            let error = convert_anthropic_messages(
                None,
                &[message(
                    "user",
                    json!([{ "type": "image_url", "image_url": { "url": url } }]),
                )],
            )
            .unwrap_err();
            assert!(error.starts_with("Unsupported image URL"), "{url}: {error}");
        }

        let error =
            convert_anthropic_messages(None, &[message("user", json!([{ "type": "image_url" }]))])
                .unwrap_err();
        assert_eq!(error, "Image part is missing its URL.");
    }

    #[test]
    fn anthropic_rejects_non_string_non_array_content() {
        let error = convert_anthropic_messages(None, &[message("user", json!({ "text": "hi" }))])
            .unwrap_err();
        assert!(error.starts_with("Message content must be"));
    }

    #[test]
    fn anthropic_folds_system_messages_into_top_level_system() {
        let (system, messages) = convert_anthropic_messages(
            Some("Top-level rules."),
            &[
                message("system", json!("First system message.")),
                message("user", json!("hi")),
                message(
                    "system",
                    json!([
                        { "type": "text", "text": "Second, " },
                        { "type": "text", "text": "as parts." }
                    ]),
                ),
                message("assistant", json!("hello")),
                message("system", json!("   ")),
            ],
        )
        .unwrap();

        assert_eq!(
            system.as_deref(),
            Some("Top-level rules.\n\nFirst system message.\n\nSecond, as parts.")
        );
        assert_eq!(
            messages,
            vec![
                json!({ "role": "user", "content": "hi" }),
                json!({ "role": "assistant", "content": "hello" })
            ]
        );
    }

    #[test]
    fn anthropic_body_has_required_fields_and_default_max_tokens() {
        let body = build_anthropic_body(&request(vec![message("user", json!("hi"))])).unwrap();

        assert_eq!(
            body,
            json!({
                "model": "test-model",
                "max_tokens": 4096,
                "messages": [{ "role": "user", "content": "hi" }]
            })
        );
    }

    #[test]
    fn anthropic_body_includes_optional_fields_when_provided() {
        let mut req = request(vec![
            message("system", json!("From messages.")),
            message("user", json!("hi")),
        ]);
        req.system = Some("From request.".to_string());
        req.temperature = Some(0.2);
        req.max_tokens = Some(1000);

        let body = build_anthropic_body(&req).unwrap();

        assert_eq!(
            body,
            json!({
                "model": "test-model",
                "max_tokens": 1000,
                "system": "From request.\n\nFrom messages.",
                "temperature": 0.2,
                "messages": [{ "role": "user", "content": "hi" }]
            })
        );
        assert!(body.get("max_completion_tokens").is_none());
    }

    #[test]
    fn anthropic_body_needs_a_non_system_message() {
        let req = request(vec![message("system", json!("only system"))]);
        assert_eq!(
            build_anthropic_body(&req).unwrap_err(),
            "Anthropic requires at least one user message."
        );
    }

    // --- Anthropic responses ----------------------------------------------

    #[test]
    fn parses_anthropic_text_blocks_and_ignores_others() {
        let response = json!({
            "id": "msg_1",
            "type": "message",
            "role": "assistant",
            "model": "claude-test",
            "content": [
                { "type": "thinking", "thinking": "", "signature": "sig" },
                { "type": "text", "text": "Hello" },
                { "type": "tool_use", "id": "t1", "name": "x", "input": {} },
                { "type": "text", "text": " world" }
            ],
            "stop_reason": "end_turn",
            "stop_sequence": null,
            "usage": { "input_tokens": 10, "output_tokens": 4 }
        });

        assert_eq!(
            parse_anthropic_response(&response).unwrap(),
            LlmChatResponse {
                text: "Hello world".to_string(),
                model: Some("claude-test".to_string()),
                finish_reason: Some("end_turn".to_string()),
                usage: Some(json!({ "input_tokens": 10, "output_tokens": 4 })),
            }
        );
    }

    #[test]
    fn anthropic_response_without_text_blocks_yields_empty_text() {
        let response = json!({
            "model": "claude-test",
            "content": [],
            "stop_reason": "refusal"
        });

        let parsed = parse_anthropic_response(&response).unwrap();
        assert_eq!(parsed.text, "");
        assert_eq!(parsed.finish_reason.as_deref(), Some("refusal"));
        assert_eq!(parsed.usage, None);
    }

    #[test]
    fn anthropic_response_without_content_is_an_error() {
        let response = json!({ "type": "error", "error": { "message": "nope" } });
        assert_eq!(
            parse_anthropic_response(&response).unwrap_err(),
            "Anthropic returned no content in its response."
        );
    }

    // --- error handling -----------------------------------------------------

    #[test]
    fn retries_without_temperature_only_for_matching_400s() {
        let with_temperature = json!({ "model": "m", "temperature": 0.7 });
        let without_temperature = json!({ "model": "m" });
        let rejection = r#"{"error":{"message":"`temperature` is not supported for this model"}}"#;

        assert!(should_retry_without_temperature(
            400,
            rejection,
            &with_temperature
        ));
        assert!(should_retry_without_temperature(
            400,
            "Unsupported value: 'Temperature' does not support 0.7",
            &with_temperature
        ));
        assert!(!should_retry_without_temperature(
            400,
            rejection,
            &without_temperature
        ));
        assert!(!should_retry_without_temperature(
            401,
            rejection,
            &with_temperature
        ));
        assert!(!should_retry_without_temperature(
            400,
            "max_tokens is too large",
            &with_temperature
        ));
    }

    #[test]
    fn local_server_hint_names_the_server_and_address() {
        assert_eq!(
            local_server_unreachable(Provider::Ollama, "http://localhost:11434"),
            "Ollama does not seem to be running at http://localhost:11434. Start Ollama or update its base URL in Settings, then try again."
        );
        assert!(
            local_server_unreachable(Provider::LmStudio, "http://localhost:1234")
                .starts_with("LM Studio does not seem to be running at http://localhost:1234.")
        );
    }
}
