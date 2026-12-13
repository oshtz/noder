use std::collections::HashSet;
use std::fs;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use chrono::Utc;
use reqwest::{redirect::Policy, Client, RequestBuilder, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tauri::State;

use crate::file_commands::{create_unique_file, resolve_destination_folder};
use crate::settings::get_settings_cached;
use crate::state::{AppState, SHORT_REQUEST_TIMEOUT};

const MAX_JSON_BYTES: usize = 16 * 1024 * 1024;
const MAX_BATCH_BYTES: usize = 200 * 1024 * 1024;

type Job = (String, String);
type ImageBatch = Vec<(&'static str, Vec<u8>)>;

#[derive(Default)]
pub struct ComfyUi {
    http: OnceLock<Result<Client, reqwest::Error>>,
    jobs: Mutex<HashSet<Job>>,
}

impl ComfyUi {
    fn http(&self) -> Result<&Client, String> {
        self.http
            .get_or_init(|| {
                Client::builder()
                    .redirect(Policy::none())
                    .connect_timeout(Duration::from_secs(10))
                    .timeout(SHORT_REQUEST_TIMEOUT)
                    .build()
            })
            .as_ref()
            .map_err(|_| "Could not initialize the ComfyUI client.".to_string())
    }

    fn jobs(&self) -> MutexGuard<'_, HashSet<Job>> {
        self.jobs.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn owned_job(&self, server: String, id: String) -> Result<Job, String> {
        let job = (server, id);
        if !self.jobs().contains(&job) {
            return Err("Unknown ComfyUI job for this server and session.".into());
        }
        Ok(job)
    }
}

fn server_base(configured: Option<&str>, requested: &str) -> Result<String, String> {
    let base = configured.unwrap_or_default().trim().trim_end_matches('/');
    if base.is_empty() || base != requested.trim().trim_end_matches('/') {
        return Err("Set the ComfyUI server in Settings and run again.".into());
    }
    let invalid = "Use an HTTP(S) ComfyUI URL without credentials, query or fragment.";
    let url = Url::parse(base).map_err(|_| invalid)?;
    let (_, rest) = base.split_once("://").ok_or(invalid)?;
    if !matches!(url.scheme(), "http" | "https")
        || rest.starts_with('/')
        || rest.split('/').next().unwrap_or_default().contains('@')
        || base.contains('\\')
        || base.chars().any(char::is_control)
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid.into());
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

// Keep URLs, workflow contents and server response bodies out of errors.
async fn request_bytes(request: RequestBuilder, limit: usize) -> Result<Vec<u8>, String> {
    let mut response = request
        .send()
        .await
        .map_err(|_| "Cannot reach ComfyUI. Check the server URL and connection.")?;
    if !response.status().is_success() {
        return Err(format!(
            "ComfyUI returned HTTP {}. Check the workflow and server log.",
            response.status().as_u16()
        ));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Could not read ComfyUI response.")?
    {
        if chunk.len() > limit - bytes.len() {
            return Err("ComfyUI response exceeds the size limit.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

async fn request_json(request: RequestBuilder) -> Result<Value, String> {
    let bytes = request_bytes(request, MAX_JSON_BYTES).await?;
    serde_json::from_slice(&bytes).map_err(|_| "Expected JSON from the ComfyUI server.".into())
}

fn submitted_id(response: &Value) -> Result<String, String> {
    // IDs are later used as one /history path segment.
    response["prompt_id"]
        .as_str()
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 128
                && id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        })
        .map(str::to_owned)
        .ok_or_else(|| "ComfyUI did not return a valid prompt ID.".into())
}

#[tauri::command]
pub async fn comfyui_submit(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    comfy: State<'_, ComfyUi>,
    server: String,
    prompt: Map<String, Value>,
) -> Result<String, String> {
    let settings = get_settings_cached(&app_handle, &state).await?;
    let base = server_base(settings.comfyui_base_url.as_deref(), &server)?;
    if prompt.is_empty()
        || prompt
            .values()
            .any(|node| !node["class_type"].is_string() || !node["inputs"].is_object())
    {
        return Err("Use an API-format ComfyUI workflow.".into());
    }
    let payload =
        serde_json::to_vec(&json!({"prompt": prompt})).map_err(|_| "Invalid ComfyUI prompt.")?;
    if payload.len() > MAX_JSON_BYTES {
        return Err("ComfyUI prompt exceeds 16 MiB.".into());
    }
    let request = comfy
        .http()?
        .post(format!("{base}/prompt"))
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(payload);
    let response = request_json(request).await?;
    let id = submitted_id(&response)?;
    comfy.jobs().insert((base, id.clone()));
    Ok(id)
}

#[derive(Deserialize, Serialize)]
struct Image {
    filename: String,
    #[serde(default)]
    subfolder: String,
    #[serde(rename = "type")]
    kind: String,
}

impl Image {
    fn valid(&self) -> bool {
        let safe = |s: &str| {
            !matches!(s, "" | "." | "..") && !s.contains(':') && !s.chars().any(char::is_control)
        };
        matches!(self.kind.as_str(), "output" | "temp")
            && safe(&self.filename)
            && !self.filename.contains(['/', '\\'])
            && (self.subfolder.is_empty() || self.subfolder.split(['/', '\\']).all(safe))
    }
}

fn history_images(history: Value, id: &str, output_id: &str) -> Result<Option<Vec<Image>>, String> {
    if history.as_object().is_some_and(Map::is_empty) {
        return Ok(None);
    }
    let entry = history
        .get(id)
        .ok_or("Unexpected ComfyUI history response.")?;
    let status = &entry["status"];
    if status["status_str"] != "success" || status["completed"] != true {
        return Err("ComfyUI execution failed or was interrupted. Check the server log.".into());
    }
    let images = Vec::<Image>::deserialize(&entry["outputs"][output_id]["images"])
        .map_err(|_| "Expected images from the selected ComfyUI output node.")?;
    if images.is_empty() || images.len() > 64 || !images.iter().all(Image::valid) {
        return Err("Expected 1–64 valid output or preview images from ComfyUI.".into());
    }
    Ok(Some(images))
}

fn image_extension(bytes: &[u8]) -> Result<&'static str, String> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Ok("png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Ok("jpg")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Ok("webp")
    } else {
        Err("Expected a PNG, JPEG or WebP image from ComfyUI.".into())
    }
}

async fn fetch_batch(
    comfy: &ComfyUi,
    job: &Job,
    output_id: &str,
) -> Result<Option<ImageBatch>, String> {
    let history = request_json(comfy.http()?.get(format!("{}/history/{}", job.0, job.1))).await?;
    let Some(images) = history_images(history, &job.1, output_id)? else {
        return Ok(None);
    };
    let mut remaining = MAX_BATCH_BYTES;
    let mut batch = Vec::new();
    for image in images {
        if !comfy.jobs().contains(job) {
            return Err("ComfyUI job cancelled.".into());
        }
        let view = comfy.http()?.get(format!("{}/view", job.0)).query(&image);
        let bytes = request_bytes(view, remaining).await?;
        remaining -= bytes.len();
        batch.push((image_extension(&bytes)?, bytes));
    }
    Ok(Some(batch))
}

#[tauri::command]
pub async fn comfyui_result(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    comfy: State<'_, ComfyUi>,
    server: String,
    prompt_id: String,
    output_id: String,
) -> Result<Option<Vec<String>>, String> {
    let settings = get_settings_cached(&app_handle, &state).await?;
    let base = server_base(settings.comfyui_base_url.as_deref(), &server)?;
    let job = comfy.owned_job(base, prompt_id)?;
    let result = fetch_batch(&comfy, &job, &output_id).await;
    // A pending job stays pollable. Only the first terminal poll may write files.
    if !matches!(result, Ok(None)) && !comfy.jobs().remove(&job) {
        return Err("ComfyUI job cancelled or already collected.".into());
    }
    let Some(batch) = result? else {
        return Ok(None);
    };
    let folder = resolve_destination_folder(&app_handle, settings.default_save_location.clone())?;
    tauri::async_runtime::spawn_blocking(move || {
        fs::create_dir_all(&folder).map_err(|_| "Could not create ComfyUI output folder.")?;
        let mut paths = Vec::new();
        for (extension, bytes) in batch {
            let filename = format!(
                "noder-comfyui-{}.{extension}",
                Utc::now().timestamp_micros()
            );
            let path = create_unique_file(&folder, &filename)
                .map_err(|_| "Could not create ComfyUI image file.")?;
            if fs::write(&path, bytes).is_err() {
                let _ = fs::remove_file(&path);
                return Err("Could not save ComfyUI image.".into());
            }
            paths.push(path.to_string_lossy().into_owned());
        }
        Ok(Some(paths))
    })
    .await
    .map_err(|_| "Could not save ComfyUI images.")?
}

#[tauri::command]
pub async fn comfyui_cancel(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    comfy: State<'_, ComfyUi>,
    server: String,
    prompt_id: String,
) -> Result<(), String> {
    let settings = get_settings_cached(&app_handle, &state).await?;
    let base = server_base(settings.comfyui_base_url.as_deref(), &server)?;
    let job = comfy.owned_job(base, prompt_id)?;
    // /interrupt can stop another user's active workflow on a shared server.
    if comfy.jobs().remove(&job) {
        let request = comfy
            .http()?
            .post(format!("{}/queue", job.0))
            .json(&json!({"delete": [job.1]}));
        request_bytes(request, MAX_JSON_BYTES).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_configured_http_server_is_allowed() {
        let base = "https://server.example/comfy";
        assert_eq!(
            server_base(Some(base), " https://server.example/comfy/ ").unwrap(),
            base
        );
        assert!(server_base(None, base).is_err());
        assert!(server_base(Some(base), "https://other.example").is_err());
        for invalid in [
            "file:///tmp",
            "http://user:pass@host",
            "http://host?x=1",
            "http://host/#anchor",
        ] {
            assert!(server_base(Some(invalid), invalid).is_err());
        }
    }

    #[test]
    fn prompt_ids_are_single_path_segments() {
        assert_eq!(
            submitted_id(&json!({"prompt_id": "ab-123"})).unwrap(),
            "ab-123"
        );
        for id in ["", "..", "../queue", "a/b", "?query", "%2f"] {
            assert!(submitted_id(&json!({"prompt_id": id})).is_err());
        }
    }

    fn finished(images: Value) -> Value {
        json!({"id": {
            "status": {"status_str": "success", "completed": true},
            "outputs": {"9": {"images": images}}
        }})
    }

    #[test]
    fn pending_failed_and_empty_results_are_distinct() {
        assert!(history_images(json!({}), "id", "9").unwrap().is_none());
        assert!(history_images(
            json!({"id": {"status": {"status_str": "error"}}}),
            "id",
            "9"
        )
        .is_err());
        assert!(history_images(finished(json!([])), "id", "9").is_err());
        assert!(history_images(finished(json!("unexpected")), "id", "9").is_err());
    }

    #[test]
    fn only_selected_output_or_preview_images_are_accepted() {
        let images = json!([
            {"filename":"a & b.png", "subfolder":"folder/nested", "type":"output"},
            {"filename":"b.png", "subfolder":"", "type":"temp"}
        ]);
        assert!(history_images(finished(images.clone()), "id", "8").is_err());
        let parsed = history_images(finished(images.clone()), "id", "9")
            .unwrap()
            .unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), images);
        for image in [
            json!({"filename":"../a.png", "type":"output"}),
            json!({"filename":"a.png", "type":"input"}),
            json!({"filename":"a.png", "type":"temp", "subfolder":"../other"}),
            json!({"filename":"a.png", "type":"output", "subfolder":"C:\\tmp"}),
        ] {
            assert!(history_images(finished(json!([image])), "id", "9").is_err());
        }
        assert!(image_extension(b"<html>").is_err());
        assert_eq!(image_extension(b"\x89PNG\r\n\x1a\n").unwrap(), "png");
    }
}
