use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use crate::settings::AppSettings;

/// How long to wait for a TCP/TLS connection before giving up.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Overall per-request ceiling. Generous on purpose: file uploads and slow
/// local models can legitimately take minutes.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(600);
/// Ceiling for small JSON calls that are polled or expected to answer quickly.
pub const SHORT_REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// Ceiling for downloading generated media to disk.
pub const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(3600);

#[derive(Default)]
struct SettingsCache {
    value: Option<Arc<AppSettings>>,
    /// Bumped on every invalidation so a load that started before a save
    /// cannot write its (stale) result back into the cache afterwards.
    generation: u64,
}

/// App-wide state managed by Tauri: one pooled HTTP client plus a cached copy
/// of the settings (including the API keys read from the OS keyring).
pub struct AppState {
    pub http: reqwest::Client,
    settings: Mutex<SettingsCache>,
}

impl AppState {
    pub fn new() -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .user_agent(concat!("noder/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| format!("Failed to create HTTP client: {}", e))?;

        Ok(Self {
            http,
            settings: Mutex::new(SettingsCache::default()),
        })
    }

    fn cache(&self) -> MutexGuard<'_, SettingsCache> {
        self.settings
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn cached_settings(&self) -> Option<Arc<AppSettings>> {
        self.cache().value.clone()
    }

    /// Token to pass back to `store_settings` once a load has finished.
    pub fn settings_generation(&self) -> u64 {
        self.cache().generation
    }

    /// Caches `settings` unless the cache was invalidated since `generation`
    /// was read. Always returns the freshly loaded value.
    pub fn store_settings(&self, generation: u64, settings: AppSettings) -> Arc<AppSettings> {
        let settings = Arc::new(settings);
        let mut cache = self.cache();
        if cache.generation == generation {
            cache.value = Some(Arc::clone(&settings));
        }
        settings
    }

    pub fn invalidate_settings(&self) {
        let mut cache = self.cache();
        cache.value = None;
        cache.generation = cache.generation.wrapping_add(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::default_app_settings;

    fn settings_with_key(key: &str) -> AppSettings {
        let mut settings = default_app_settings();
        settings.replicate_api_key = Some(key.to_string());
        settings
    }

    #[test]
    fn caches_loaded_settings() {
        let state = AppState::new().unwrap();
        assert!(state.cached_settings().is_none());

        let generation = state.settings_generation();
        state.store_settings(generation, settings_with_key("one"));

        let cached = state.cached_settings().expect("settings should be cached");
        assert_eq!(cached.replicate_api_key.as_deref(), Some("one"));
    }

    #[test]
    fn invalidation_clears_the_cache() {
        let state = AppState::new().unwrap();
        let generation = state.settings_generation();
        state.store_settings(generation, settings_with_key("one"));

        state.invalidate_settings();

        assert!(state.cached_settings().is_none());
    }

    #[test]
    fn load_that_raced_with_a_save_is_not_cached() {
        let state = AppState::new().unwrap();

        // A load starts, then a save invalidates the cache before it finishes.
        let stale_generation = state.settings_generation();
        state.invalidate_settings();
        let returned = state.store_settings(stale_generation, settings_with_key("stale"));

        // The caller still gets what it loaded, but it must not be cached.
        assert_eq!(returned.replicate_api_key.as_deref(), Some("stale"));
        assert!(state.cached_settings().is_none());

        let generation = state.settings_generation();
        state.store_settings(generation, settings_with_key("fresh"));
        assert_eq!(
            state
                .cached_settings()
                .unwrap()
                .replicate_api_key
                .as_deref(),
            Some("fresh")
        );
    }
}
