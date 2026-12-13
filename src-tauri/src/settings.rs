use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::{Manager, State};

use crate::fs_utils::write_atomic;
use crate::state::AppState;

const KEYRING_SERVICE: &str = "com.oshtz.noder";

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct FloatingButtonPosition {
    x: f32,
    y: f32,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AppSettings {
    pub replicate_api_key: Option<String>,
    pub fal_api_key: Option<String>,
    pub openai_api_key: Option<String>,
    pub openrouter_api_key: Option<String>,
    pub anthropic_api_key: Option<String>,
    pub gemini_api_key: Option<String>,
    pub ollama_base_url: Option<String>,
    pub lm_studio_base_url: Option<String>,
    pub comfyui_base_url: Option<String>,
    pub default_save_location: Option<String>,
    pub show_templates: Option<bool>,
    pub show_assistant_panel: Option<bool>,
    pub show_editor_toolbar: Option<bool>,
    pub run_button_unlocked: Option<bool>,
    pub run_button_position: Option<FloatingButtonPosition>,
    pub default_text_model: Option<String>,
    pub default_image_model: Option<String>,
    pub default_video_model: Option<String>,
    pub default_audio_model: Option<String>,
    pub default_upscaler_model: Option<String>,
    pub edge_type: Option<String>,
    pub default_text_provider: Option<String>,
    pub default_image_provider: Option<String>,
    pub default_video_provider: Option<String>,
    pub default_audio_provider: Option<String>,
    pub default_upscaler_provider: Option<String>,
    /// Optional path to the ffmpeg executable (or the folder containing it)
    /// for the local media tools. Absent in settings files written before the
    /// field existed.
    #[serde(default, alias = "ffmpegPath")]
    pub ffmpeg_path: Option<String>,
}

pub fn default_app_settings() -> AppSettings {
    AppSettings {
        replicate_api_key: None,
        fal_api_key: None,
        openai_api_key: None,
        openrouter_api_key: None,
        anthropic_api_key: None,
        gemini_api_key: None,
        ollama_base_url: Some("http://localhost:11434".to_string()),
        lm_studio_base_url: Some("http://localhost:1234".to_string()),
        comfyui_base_url: None,
        default_save_location: None,
        show_templates: None,
        show_assistant_panel: None,
        show_editor_toolbar: None,
        run_button_unlocked: None,
        run_button_position: None,
        default_text_model: None,
        default_image_model: None,
        default_video_model: None,
        default_audio_model: None,
        default_upscaler_model: None,
        edge_type: None,
        default_text_provider: None,
        default_image_provider: None,
        default_video_provider: None,
        default_audio_provider: None,
        default_upscaler_provider: None,
        ffmpeg_path: None,
    }
}

fn has_plaintext_api_keys(settings: &AppSettings) -> bool {
    settings
        .replicate_api_key
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty())
        || settings
            .fal_api_key
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty())
        || settings
            .openai_api_key
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty())
        || settings
            .openrouter_api_key
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty())
        || settings
            .anthropic_api_key
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty())
        || settings
            .gemini_api_key
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty())
}

fn strip_api_keys(settings: &mut AppSettings) {
    settings.replicate_api_key = None;
    settings.fal_api_key = None;
    settings.openai_api_key = None;
    settings.openrouter_api_key = None;
    settings.anthropic_api_key = None;
    settings.gemini_api_key = None;
}

fn keyring_entry(name: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, name)
        .map_err(|e| format!("Failed to open secure storage entry '{}': {}", name, e))
}

fn load_api_key(name: &str) -> Result<Option<String>, String> {
    match keyring_entry(name)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!(
            "Failed to read '{}' from secure storage: {}",
            name, e
        )),
    }
}

fn save_api_key(name: &str, value: Option<&String>) -> Result<(), String> {
    let entry = keyring_entry(name)?;
    match value
        .map(|entry| entry.trim())
        .filter(|entry| !entry.is_empty())
    {
        Some(secret) => entry
            .set_password(secret)
            .map_err(|e| format!("Failed to save '{}' to secure storage: {}", name, e)),
        None => match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!(
                "Failed to remove '{}' from secure storage: {}",
                name, e
            )),
        },
    }
}

fn save_api_keys(settings: &AppSettings) -> Result<(), String> {
    save_api_key("replicate_api_key", settings.replicate_api_key.as_ref())?;
    save_api_key("fal_api_key", settings.fal_api_key.as_ref())?;
    save_api_key("openai_api_key", settings.openai_api_key.as_ref())?;
    save_api_key("openrouter_api_key", settings.openrouter_api_key.as_ref())?;
    save_api_key("anthropic_api_key", settings.anthropic_api_key.as_ref())?;
    save_api_key("gemini_api_key", settings.gemini_api_key.as_ref())
}

fn load_api_keys(settings: &mut AppSettings) -> Result<(), String> {
    settings.replicate_api_key = load_api_key("replicate_api_key")?;
    settings.fal_api_key = load_api_key("fal_api_key")?;
    settings.openai_api_key = load_api_key("openai_api_key")?;
    settings.openrouter_api_key = load_api_key("openrouter_api_key")?;
    settings.anthropic_api_key = load_api_key("anthropic_api_key")?;
    settings.gemini_api_key = load_api_key("gemini_api_key")?;
    Ok(())
}

fn settings_file_path(app_handle: &tauri::AppHandle) -> Result<PathBuf, String> {
    let app_data = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to get app data directory: {}", e))?;
    Ok(app_data.join("settings.json"))
}

/// Persists everything except the API keys, atomically.
fn write_settings_file(settings_file: &Path, settings: &AppSettings) -> Result<(), String> {
    let mut persisted_settings = settings.clone();
    strip_api_keys(&mut persisted_settings);

    let json = serde_json::to_string_pretty(&persisted_settings)
        .map_err(|e| format!("Failed to serialize settings: {}", e))?;

    write_atomic(settings_file, json.as_bytes())
        .map_err(|e| format!("Failed to write settings file: {}", e))
}

/// Reads the settings file, or `None` when it does not exist yet.
fn read_settings_file(settings_file: &Path) -> Result<Option<AppSettings>, String> {
    if !settings_file.exists() {
        return Ok(None);
    }

    let content = fs::read_to_string(settings_file)
        .map_err(|e| format!("Failed to read settings file: {}", e))?;

    serde_json::from_str(&content)
        .map(Some)
        .map_err(|e| format!("Failed to parse settings: {}", e))
}

/// Full (uncached) load: settings file plus the keyring entries. Migrates any
/// plaintext keys still sitting in the file into the keyring. Blocking.
fn load_settings_from_disk(settings_file: &Path) -> Result<AppSettings, String> {
    let mut settings = match read_settings_file(settings_file)? {
        Some(settings) => settings,
        None => default_app_settings(),
    };

    if has_plaintext_api_keys(&settings) {
        save_api_keys(&settings)?;
        write_settings_file(settings_file, &settings)
            .map_err(|e| format!("Failed to migrate settings file: {}", e))?;
    }

    load_api_keys(&mut settings)?;

    Ok(settings)
}

/// Reloads settings from disk and the keyring and refreshes the cache.
async fn refresh_settings(
    app_handle: &tauri::AppHandle,
    state: &AppState,
) -> Result<Arc<AppSettings>, String> {
    let settings_file = settings_file_path(app_handle)?;
    let generation = state.settings_generation();

    let settings =
        tauri::async_runtime::spawn_blocking(move || load_settings_from_disk(&settings_file))
            .await
            .map_err(|e| format!("Failed to load settings: {}", e))??;

    Ok(state.store_settings(generation, settings))
}

/// Settings for provider commands: served from the in-memory cache, loading
/// from disk and the keyring only when the cache is empty (first use, or after
/// `save_settings` invalidated it).
pub async fn get_settings_cached(
    app_handle: &tauri::AppHandle,
    state: &AppState,
) -> Result<Arc<AppSettings>, String> {
    if let Some(settings) = state.cached_settings() {
        return Ok(settings);
    }
    refresh_settings(app_handle, state).await
}

#[tauri::command]
pub async fn save_settings(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    settings: AppSettings,
) -> Result<(), String> {
    let settings_file = settings_file_path(&app_handle)?;

    // Invalidate before and after: before so nothing keeps serving the old
    // keys while the write is in flight, after so a load that overlapped the
    // write cannot leave a half-updated snapshot in the cache.
    state.invalidate_settings();
    let result = tauri::async_runtime::spawn_blocking(move || {
        save_api_keys(&settings)?;
        write_settings_file(&settings_file, &settings)
    })
    .await
    .map_err(|e| format!("Failed to save settings: {}", e))
    .and_then(|result| result);
    state.invalidate_settings();

    result
}

/// Always re-reads the file and keyring so the UI sees current values, and
/// refreshes the cache used by provider commands as a side effect.
#[tauri::command]
pub async fn load_settings(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<AppSettings, String> {
    let settings = refresh_settings(&app_handle, &state).await?;
    Ok((*settings).clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fs_utils::test_support::TestDir;

    #[test]
    fn settings_file_round_trips_without_api_keys() {
        let dir = TestDir::new("settings");
        let settings_file = dir.path().join("settings.json");

        assert!(read_settings_file(&settings_file).unwrap().is_none());

        let mut settings = default_app_settings();
        settings.openai_api_key = Some("sk-secret".to_string());
        settings.fal_api_key = Some("fal-secret".to_string());
        settings.ollama_base_url = Some("http://localhost:9999".to_string());
        settings.default_text_model = Some("some-model".to_string());

        write_settings_file(&settings_file, &settings).unwrap();

        let raw = fs::read_to_string(&settings_file).unwrap();
        assert!(!raw.contains("sk-secret"));
        assert!(!raw.contains("fal-secret"));

        let loaded = read_settings_file(&settings_file).unwrap().unwrap();
        assert!(loaded.openai_api_key.is_none());
        assert!(loaded.fal_api_key.is_none());
        assert_eq!(
            loaded.ollama_base_url.as_deref(),
            Some("http://localhost:9999")
        );
        assert_eq!(loaded.default_text_model.as_deref(), Some("some-model"));

        // The caller's copy keeps its keys; only the persisted copy is stripped.
        assert_eq!(settings.openai_api_key.as_deref(), Some("sk-secret"));
    }

    #[test]
    fn ffmpeg_path_is_optional_and_round_trips() {
        let dir = TestDir::new("settings-ffmpeg");
        let settings_file = dir.path().join("settings.json");

        // A settings file written before the field existed still loads.
        let mut legacy = serde_json::to_value(default_app_settings()).unwrap();
        legacy.as_object_mut().unwrap().remove("ffmpeg_path");
        fs::write(&settings_file, legacy.to_string()).unwrap();
        let loaded = read_settings_file(&settings_file).unwrap().unwrap();
        assert!(loaded.ffmpeg_path.is_none());

        let mut settings = default_app_settings();
        settings.ffmpeg_path = Some("/opt/homebrew/bin/ffmpeg".to_string());
        write_settings_file(&settings_file, &settings).unwrap();
        let raw = fs::read_to_string(&settings_file).unwrap();
        assert!(raw.contains("\"ffmpeg_path\": \"/opt/homebrew/bin/ffmpeg\""));
        let loaded = read_settings_file(&settings_file).unwrap().unwrap();
        assert_eq!(
            loaded.ffmpeg_path.as_deref(),
            Some("/opt/homebrew/bin/ffmpeg")
        );

        // The camelCase spelling is accepted on input as well.
        let mut camel = legacy.clone();
        camel["ffmpegPath"] = serde_json::json!("C:\\ffmpeg\\bin\\ffmpeg.exe");
        let parsed: AppSettings = serde_json::from_value(camel).unwrap();
        assert_eq!(
            parsed.ffmpeg_path.as_deref(),
            Some("C:\\ffmpeg\\bin\\ffmpeg.exe")
        );
    }

    #[test]
    fn corrupt_settings_file_is_reported() {
        let dir = TestDir::new("settings-corrupt");
        let settings_file = dir.path().join("settings.json");
        fs::write(&settings_file, "{ not json").unwrap();

        let error = read_settings_file(&settings_file).unwrap_err();
        assert!(error.starts_with("Failed to parse settings"));
    }

    #[test]
    fn detects_non_empty_plaintext_api_keys() {
        let mut settings = default_app_settings();
        assert!(!has_plaintext_api_keys(&settings));

        settings.replicate_api_key = Some("   ".to_string());
        assert!(!has_plaintext_api_keys(&settings));

        settings.replicate_api_key = Some("replicate-token".to_string());
        assert!(has_plaintext_api_keys(&settings));
    }

    #[test]
    fn strip_api_keys_removes_all_secret_fields() {
        let mut settings = default_app_settings();
        settings.replicate_api_key = Some("replicate-token".to_string());
        settings.fal_api_key = Some("fal-token".to_string());
        settings.openai_api_key = Some("openai-token".to_string());
        settings.openrouter_api_key = Some("openrouter-token".to_string());
        settings.anthropic_api_key = Some("anthropic-token".to_string());
        settings.gemini_api_key = Some("gemini-token".to_string());

        strip_api_keys(&mut settings);

        assert!(settings.replicate_api_key.is_none());
        assert!(settings.fal_api_key.is_none());
        assert!(settings.openai_api_key.is_none());
        assert!(settings.openrouter_api_key.is_none());
        assert!(settings.anthropic_api_key.is_none());
        assert!(settings.gemini_api_key.is_none());
    }
}
