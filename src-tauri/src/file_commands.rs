use std::fs::{self, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};

use base64::{engine::general_purpose, Engine as _};
use chrono::Utc;
use tauri::{Manager, State};

use crate::http_utils::non_empty;
use crate::media_tools::{classify_input, decode_data_url, validate_local_input, InputSource};
use crate::path_utils::{sanitize_extension, sanitize_filename, sanitize_relative_path};
use crate::settings::get_settings_cached;
use crate::state::{AppState, DOWNLOAD_TIMEOUT};

/// Largest file `read_file_as_base64` will load into memory.
const MAX_BASE64_FILE_BYTES: u64 = 200 * 1024 * 1024;

/// Picks the folder a file should be written to, given the user's Downloads
/// and app-data directories. No folder (or a blank one) means
/// `Downloads/noder`; an absolute folder must sit inside one of the two
/// directories; a relative one is sanitised and placed under Downloads.
fn resolve_destination_in(
    download_dir: &Path,
    app_data_dir: &Path,
    destination_folder: Option<&str>,
) -> Result<PathBuf, String> {
    let base_dir = download_dir.join("noder");

    if let Some(folder) = destination_folder {
        let trimmed = folder.trim();
        if trimmed.is_empty() {
            return Ok(base_dir);
        }

        let candidate = PathBuf::from(trimmed);
        if candidate.is_absolute() {
            if candidate.starts_with(download_dir) || candidate.starts_with(app_data_dir) {
                return Ok(candidate);
            }
            return Err(
                "Destination folder must be within Downloads or app data directory.".to_string(),
            );
        }

        let relative = sanitize_relative_path(trimmed);
        if relative.as_os_str().is_empty() {
            return Ok(base_dir);
        }

        let first_segment = relative
            .components()
            .next()
            .and_then(|c| c.as_os_str().to_str())
            .unwrap_or("");
        let root = if first_segment.eq_ignore_ascii_case("downloads") {
            download_dir.parent().unwrap_or(download_dir).to_path_buf()
        } else {
            download_dir.to_path_buf()
        };

        return Ok(root.join(relative));
    }

    Ok(base_dir)
}

/// Output folder for generated files: `Downloads/noder` by default, or the
/// user-chosen `destination_folder` (see [`resolve_destination_in`]). The
/// folder is not created here.
pub(crate) fn resolve_destination_folder(
    app_handle: &tauri::AppHandle,
    destination_folder: Option<String>,
) -> Result<PathBuf, String> {
    let download_dir = app_handle
        .path()
        .download_dir()
        .map_err(|e| format!("Failed to get downloads directory: {}", e))?;
    let app_data_dir = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to get app data directory: {}", e))?;

    resolve_destination_in(&download_dir, &app_data_dir, destination_folder.as_deref())
}

/// `file_name` with `<separator><n>` inserted before the extension; `n == 0`
/// leaves the name unchanged.
fn numbered_file_name(file_name: &str, separator: char, n: u32) -> String {
    if n == 0 {
        return file_name.to_string();
    }

    let path = Path::new(file_name);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("file");
    let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");

    if ext.is_empty() {
        format!("{}{}{}", stem, separator, n)
    } else {
        format!("{}{}{}.{}", stem, separator, n, ext)
    }
}

/// First of `name`, `name_1`, `name_2`, ... that does not exist in `dir`.
fn unique_file_path(dir: &Path, file_name: &str) -> PathBuf {
    let mut counter = 0;
    loop {
        let candidate = dir.join(numbered_file_name(file_name, '_', counter));
        if !candidate.exists() {
            return candidate;
        }
        counter += 1;
    }
}

/// Creates a new, empty file in `dir` named `file_name`, or, when that name
/// is taken, `name-1.ext`, `name-2.ext`, ... An existing file is never
/// touched, and because the file is created here, callers racing for the same
/// name can never be handed the same path.
pub(crate) fn create_unique_file(dir: &Path, file_name: &str) -> io::Result<PathBuf> {
    let mut counter = 0;
    loop {
        let candidate = dir.join(numbered_file_name(file_name, '-', counter));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(_) => return Ok(candidate),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => counter += 1,
            Err(error) => return Err(error),
        }
    }
}

/// GET request for a media URL using the shared client and download timeout.
/// Replicate file URLs need the API key, so it is attached for those (and
/// only those).
pub(crate) async fn download_request(
    app_handle: &tauri::AppHandle,
    state: &AppState,
    url: &str,
) -> Result<reqwest::RequestBuilder, String> {
    let mut request = state.http.get(url).timeout(DOWNLOAD_TIMEOUT);

    if url.starts_with("https://api.replicate.com/") {
        let settings = get_settings_cached(app_handle, state).await?;
        match non_empty(settings.replicate_api_key.as_deref()) {
            Some(api_key) => request = request.bearer_auth(api_key),
            None => {
                return Err(
                    "Replicate API key not configured but required for file download".to_string(),
                );
            }
        }
    }

    Ok(request)
}

/// What `download_and_save_file` writes into the destination folder.
#[derive(Debug)]
enum SaveContent {
    Bytes(Vec<u8>),
    CopyFrom(PathBuf),
}

/// Extension for the default file name of something fetched from `url`: the
/// text after the last `.` before any query string, `png` when that is empty.
fn extension_from_download_url(url: &str) -> String {
    let raw_extension = url
        .split('?')
        .next()
        .and_then(|s| s.split('.').last())
        .unwrap_or("png");
    let extension = sanitize_extension(raw_extension);
    if extension.is_empty() {
        "png".to_string()
    } else {
        extension
    }
}

/// Content and default extension for a source that needs no network: a
/// `data:` URL is decoded (extension from its MIME type), a local file is
/// copied as is (extension from its path).
fn load_offline_source(source: InputSource) -> Result<(SaveContent, String), String> {
    match source {
        InputSource::Data(data_url) => {
            let (bytes, extension) = decode_data_url(&data_url)?;
            Ok((SaveContent::Bytes(bytes), extension.to_string()))
        }
        InputSource::Local(path) => {
            let path = validate_local_input(&path)?;
            let extension = path
                .extension()
                .and_then(|ext| ext.to_str())
                .map(sanitize_extension)
                .filter(|ext| !ext.is_empty())
                .unwrap_or_else(|| "bin".to_string());
            Ok((SaveContent::CopyFrom(path), extension))
        }
        InputSource::Http(_) => Err("This source has to be downloaded.".to_string()),
    }
}

/// Writes `content` into `dest_folder` (created when missing) under the given
/// file name, or `noder-output-<timestamp>.<default_extension>` without one.
/// Never overwrites: a taken name gets `-1`, `-2`, ... before its extension.
fn store_file(
    dest_folder: &Path,
    filename: Option<&str>,
    default_extension: &str,
    timestamp: i64,
    content: &SaveContent,
) -> Result<PathBuf, String> {
    if !dest_folder.exists() {
        fs::create_dir_all(dest_folder)
            .map_err(|e| format!("Failed to create destination folder: {}", e))?;
    }

    let file_name = match filename {
        Some(name) => sanitize_filename(name),
        None => sanitize_filename(&format!("noder-output-{}.{}", timestamp, default_extension)),
    };

    let file_path = create_unique_file(dest_folder, &file_name)
        .map_err(|e| format!("Failed to write file: {}", e))?;

    let written = match content {
        SaveContent::Bytes(bytes) => {
            fs::write(&file_path, bytes).map_err(|e| format!("Failed to write file: {}", e))
        }
        SaveContent::CopyFrom(source) => fs::copy(source, &file_path)
            .map(|_| ())
            .map_err(|e| format!("Failed to copy file: {}", e)),
    };

    if let Err(error) = written {
        let _ = fs::remove_file(&file_path);
        return Err(error);
    }
    Ok(file_path)
}

/// Saves `url` into the destination folder and returns the saved file's path.
/// `url` is an http(s) URL (downloaded), a base64 `data:` URL (decoded) or
/// the absolute path of an existing local file (copied).
#[tauri::command]
pub async fn download_and_save_file(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    url: String,
    filename: Option<String>,
    destination_folder: Option<String>,
) -> Result<String, String> {
    let (content, default_extension) = match classify_input(&url)? {
        InputSource::Http(url) => {
            let response = download_request(&app_handle, &state, &url)
                .await?
                .send()
                .await
                .map_err(|e| format!("Failed to download file: {}", e))?;

            let status = response.status();
            if !status.is_success() {
                let error_body = response.text().await.unwrap_or_default();
                return Err(format!(
                    "Download failed with status: {} - {}",
                    status, error_body
                ));
            }

            let bytes = response
                .bytes()
                .await
                .map_err(|e| format!("Failed to read file bytes: {}", e))?;

            (
                SaveContent::Bytes(bytes.to_vec()),
                extension_from_download_url(&url),
            )
        }
        offline => load_offline_source(offline)?,
    };

    let dest_folder = resolve_destination_folder(&app_handle, destination_folder)?;
    let timestamp = Utc::now().timestamp();

    let file_path = tauri::async_runtime::spawn_blocking(move || {
        store_file(
            &dest_folder,
            filename.as_deref(),
            &default_extension,
            timestamp,
            &content,
        )
    })
    .await
    .map_err(|e| format!("Failed to write file: {}", e))??;

    Ok(file_path.to_string_lossy().to_string())
}

/// MIME type for a media file, chosen by its extension (case-insensitive).
fn mime_type_for_path(file_path: &Path) -> &'static str {
    let extension = file_path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();

    match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "flac" => "audio/flac",
        _ => "application/octet-stream",
    }
}

/// Reads `file_path` into a `data:<mime>;base64,...` URL, refusing files
/// larger than `max_bytes` before any of their content is loaded.
fn read_file_as_data_url(file_path: &Path, max_bytes: u64) -> Result<String, String> {
    let metadata = fs::metadata(file_path).map_err(|e| format!("Failed to read file: {}", e))?;
    if !metadata.is_file() {
        return Err("Failed to read file: not a regular file".to_string());
    }
    if metadata.len() > max_bytes {
        return Err(format!(
            "File is too large to load ({:.1} MB). The limit is {} MB.",
            metadata.len() as f64 / (1024.0 * 1024.0),
            max_bytes / (1024 * 1024)
        ));
    }

    let bytes = fs::read(file_path).map_err(|e| format!("Failed to read file: {}", e))?;
    let base64_data = general_purpose::STANDARD.encode(&bytes);

    Ok(format!(
        "data:{};base64,{}",
        mime_type_for_path(file_path),
        base64_data
    ))
}

#[tauri::command]
pub async fn read_file_as_base64(file_path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        read_file_as_data_url(Path::new(&file_path), MAX_BASE64_FILE_BYTES)
    })
    .await
    .map_err(|e| format!("Failed to read file: {}", e))?
}

#[tauri::command]
pub async fn save_uploaded_file(
    app_handle: tauri::AppHandle,
    filename: String,
    data: String,
) -> Result<String, String> {
    let base64_data = if data.starts_with("data:") {
        data.split(',').nth(1).ok_or("Invalid data URL format")?
    } else {
        &data
    };

    let bytes = general_purpose::STANDARD
        .decode(base64_data)
        .map_err(|e| format!("Failed to decode base64 data: {}", e))?;

    let download_dir = app_handle
        .path()
        .download_dir()
        .map_err(|e| format!("Failed to get downloads directory: {}", e))?;
    let dest_folder = download_dir.join("noder").join("uploads");

    if !dest_folder.exists() {
        fs::create_dir_all(&dest_folder)
            .map_err(|e| format!("Failed to create destination folder: {}", e))?;
    }

    let safe_filename = sanitize_filename(&filename);

    let file_path = unique_file_path(&dest_folder, &safe_filename);

    fs::write(&file_path, &bytes).map_err(|e| format!("Failed to write file: {}", e))?;

    Ok(file_path.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fs_utils::test_support::TestDir;

    #[test]
    fn mime_types_cover_common_media_case_insensitively() {
        let cases = [
            ("a.png", "image/png"),
            ("a.JPG", "image/jpeg"),
            ("a.jpeg", "image/jpeg"),
            ("a.gif", "image/gif"),
            ("a.WebP", "image/webp"),
            ("a.bmp", "image/bmp"),
            ("a.svg", "image/svg+xml"),
            ("a.avif", "image/avif"),
            ("a.mp4", "video/mp4"),
            ("a.webm", "video/webm"),
            ("a.MOV", "video/quicktime"),
            ("a.mp3", "audio/mpeg"),
            ("a.WAV", "audio/wav"),
            ("a.ogg", "audio/ogg"),
            ("a.m4a", "audio/mp4"),
            ("a.aac", "audio/aac"),
            ("a.flac", "audio/flac"),
            ("/some/dir.png/clip.final.Mp3", "audio/mpeg"),
            ("a.xyz", "application/octet-stream"),
            ("png", "application/octet-stream"),
            ("no-extension", "application/octet-stream"),
        ];

        for (path, expected) in cases {
            assert_eq!(mime_type_for_path(Path::new(path)), expected, "{path}");
        }
    }

    #[test]
    fn reads_file_as_data_url() {
        let dir = TestDir::new("base64");
        let path = dir.path().join("Hello World.PNG");
        fs::write(&path, b"hello").unwrap();

        assert_eq!(
            read_file_as_data_url(&path, MAX_BASE64_FILE_BYTES).unwrap(),
            "data:image/png;base64,aGVsbG8="
        );
    }

    #[test]
    fn refuses_files_over_the_size_limit() {
        let dir = TestDir::new("base64-limit");
        let path = dir.path().join("big.mp4");
        fs::write(&path, vec![0_u8; 3 * 1024 * 1024]).unwrap();

        let error = read_file_as_data_url(&path, 2 * 1024 * 1024).unwrap_err();
        assert_eq!(
            error,
            "File is too large to load (3.0 MB). The limit is 2 MB."
        );

        // Exactly at the limit is still allowed.
        assert!(read_file_as_data_url(&path, 3 * 1024 * 1024).is_ok());
    }

    #[test]
    fn missing_files_and_directories_are_errors() {
        let dir = TestDir::new("base64-missing");

        let error = read_file_as_data_url(&dir.path().join("nope.png"), 1024).unwrap_err();
        assert!(error.starts_with("Failed to read file:"), "{error}");

        let error = read_file_as_data_url(dir.path(), 1024).unwrap_err();
        assert_eq!(error, "Failed to read file: not a regular file");
    }

    #[test]
    fn destination_defaults_to_downloads_noder() {
        let downloads = Path::new("/home/u/Downloads");
        let app_data = Path::new("/home/u/.local/share/noder");

        for folder in [None, Some(""), Some("   "), Some("../.."), Some("./")] {
            assert_eq!(
                resolve_destination_in(downloads, app_data, folder).unwrap(),
                downloads.join("noder"),
                "{folder:?}"
            );
        }
    }

    #[test]
    fn relative_destinations_are_sanitised_and_kept_under_downloads() {
        let downloads = Path::new("/home/u/Downloads");
        let app_data = Path::new("/home/u/.local/share/noder");

        assert_eq!(
            resolve_destination_in(downloads, app_data, Some("noder/clips")).unwrap(),
            downloads.join("noder").join("clips")
        );
        // A leading "Downloads" segment refers to the Downloads folder itself.
        assert_eq!(
            resolve_destination_in(downloads, app_data, Some("Downloads/noder")).unwrap(),
            downloads.join("noder")
        );
        assert_eq!(
            resolve_destination_in(downloads, app_data, Some("../../etc/cron.d")).unwrap(),
            downloads.join("etc").join("cron_d")
        );
    }

    #[cfg(unix)]
    #[test]
    fn absolute_destinations_must_be_inside_downloads_or_app_data() {
        let downloads = Path::new("/home/u/Downloads");
        let app_data = Path::new("/home/u/.local/share/noder");

        assert_eq!(
            resolve_destination_in(downloads, app_data, Some("/home/u/Downloads/x")).unwrap(),
            PathBuf::from("/home/u/Downloads/x")
        );
        assert_eq!(
            resolve_destination_in(downloads, app_data, Some("/home/u/.local/share/noder/out"))
                .unwrap(),
            PathBuf::from("/home/u/.local/share/noder/out")
        );
        assert_eq!(
            resolve_destination_in(downloads, app_data, Some("/etc")).unwrap_err(),
            "Destination folder must be within Downloads or app data directory."
        );
    }

    #[test]
    fn numbered_names_keep_the_extension() {
        assert_eq!(numbered_file_name("clip.mp4", '-', 0), "clip.mp4");
        assert_eq!(numbered_file_name("clip.mp4", '-', 1), "clip-1.mp4");
        assert_eq!(numbered_file_name("clip.mp4", '_', 1), "clip_1.mp4");
        assert_eq!(numbered_file_name("my.clip.mp4", '-', 12), "my.clip-12.mp4");
        assert_eq!(numbered_file_name("clip", '-', 2), "clip-2");
    }

    #[test]
    fn upload_names_get_an_underscore_suffix() {
        let dir = TestDir::new("unique-upload");

        assert_eq!(
            unique_file_path(dir.path(), "a.png"),
            dir.path().join("a.png")
        );
        fs::write(dir.path().join("a.png"), b"1").unwrap();
        fs::write(dir.path().join("a_1.png"), b"2").unwrap();
        assert_eq!(
            unique_file_path(dir.path(), "a.png"),
            dir.path().join("a_2.png")
        );
    }

    #[test]
    fn created_files_never_replace_an_existing_one() {
        let dir = TestDir::new("unique-create");
        fs::write(dir.path().join("b.mp4"), b"original").unwrap();

        let first = create_unique_file(dir.path(), "b.mp4").unwrap();
        let second = create_unique_file(dir.path(), "b.mp4").unwrap();
        let other = create_unique_file(dir.path(), "c").unwrap();
        let other_again = create_unique_file(dir.path(), "c").unwrap();

        assert_eq!(first, dir.path().join("b-1.mp4"));
        assert_eq!(second, dir.path().join("b-2.mp4"));
        assert_eq!(other, dir.path().join("c"));
        assert_eq!(other_again, dir.path().join("c-1"));
        assert!(first.is_file() && second.is_file() && other.is_file());
        assert_eq!(fs::read(dir.path().join("b.mp4")).unwrap(), b"original");

        // A gap in the numbering is filled rather than skipped.
        fs::remove_file(&first).unwrap();
        assert_eq!(create_unique_file(dir.path(), "b.mp4").unwrap(), first);

        assert!(create_unique_file(&dir.path().join("missing-dir"), "c.mp4").is_err());
    }

    #[test]
    fn download_extension_comes_from_the_url() {
        let cases = [
            ("https://cdn.example/out/image.webp", "webp"),
            ("https://cdn.example/out/clip.MP4?token=a.b", "MP4"),
            ("https://cdn.example/out/archive.tar.gz", "gz"),
            ("https://cdn.example/out/trailing.", "png"),
        ];
        for (url, expected) in cases {
            assert_eq!(extension_from_download_url(url), expected, "{url}");
        }
    }

    fn offline(source: &str) -> Result<(SaveContent, String), String> {
        load_offline_source(classify_input(source)?)
    }

    #[test]
    fn data_urls_are_decoded_and_saved_with_the_mime_extension() {
        let dir = TestDir::new("save-data-url");
        let dest = dir.path().join("out").join("nested");

        let (content, extension) = offline("data:audio/mpeg;base64,aGVsbG8=").unwrap();
        assert_eq!(extension, "mp3");

        let saved = store_file(&dest, None, &extension, 1_700_000_000, &content).unwrap();
        assert_eq!(saved, dest.join("noder-output-1700000000.mp3"));
        assert_eq!(fs::read(&saved).unwrap(), b"hello");

        // Saved again within the same second: a new file, not an overwrite.
        let (content, extension) = offline("data:audio/mpeg;base64,d29ybGQ=").unwrap();
        let again = store_file(&dest, None, &extension, 1_700_000_000, &content).unwrap();
        assert_eq!(again, dest.join("noder-output-1700000000-1.mp3"));
        assert_eq!(fs::read(&again).unwrap(), b"world");
        assert_eq!(fs::read(&saved).unwrap(), b"hello");

        let (_, extension) = offline("data:application/x-unknown;base64,aGVsbG8=").unwrap();
        assert_eq!(extension, "bin");
        assert!(offline("data:image/png;base64,***").is_err());
        assert!(offline("data:text/plain,hello").is_err());
    }

    #[test]
    fn local_files_are_copied_and_one_filename_serves_a_list() {
        let dir = TestDir::new("save-local");
        let dest = dir.path().join("dest");
        let source_a = dir.path().join("Source Clip.MOV");
        let source_b = dir.path().join("no-extension");
        fs::write(&source_a, b"movie-a").unwrap();
        fs::write(&source_b, b"movie-b").unwrap();

        let (content, extension) = offline(source_a.to_str().unwrap()).unwrap();
        assert_eq!(extension, "MOV");
        let default_named = store_file(&dest, None, &extension, 42, &content).unwrap();
        assert_eq!(default_named, dest.join("noder-output-42.MOV"));
        assert_eq!(fs::read(&default_named).unwrap(), b"movie-a");

        // The same user-chosen name for several files numbers them.
        let first = store_file(&dest, Some("final cut.mov"), &extension, 42, &content).unwrap();
        let (content_b, extension_b) = offline(source_b.to_str().unwrap()).unwrap();
        assert_eq!(extension_b, "bin");
        let second =
            store_file(&dest, Some("final cut.mov"), &extension_b, 42, &content_b).unwrap();
        assert_eq!(first, dest.join("final cut.mov"));
        assert_eq!(second, dest.join("final cut-1.mov"));
        assert_eq!(fs::read(&first).unwrap(), b"movie-a");
        assert_eq!(fs::read(&second).unwrap(), b"movie-b");

        // The sources are copied, not moved.
        assert_eq!(fs::read(&source_a).unwrap(), b"movie-a");
        assert_eq!(fs::read(&source_b).unwrap(), b"movie-b");

        // Saving a file onto its own folder and name makes a numbered copy.
        let (content, extension) = offline(first.to_str().unwrap()).unwrap();
        let copy = store_file(&dest, Some("final cut.mov"), &extension, 42, &content).unwrap();
        assert_eq!(copy, dest.join("final cut-2.mov"));
        assert_eq!(fs::read(&first).unwrap(), b"movie-a");
    }

    #[test]
    fn unusable_sources_are_rejected_without_leaving_files_behind() {
        let dir = TestDir::new("save-rejects");
        let dest = dir.path().join("dest");

        let missing = dir.path().join("missing.png");
        assert!(offline(missing.to_str().unwrap())
            .unwrap_err()
            .starts_with("File not found:"));
        assert!(offline(dir.path().to_str().unwrap())
            .unwrap_err()
            .starts_with("Not a file:"));
        assert!(offline("file:///etc/hosts").is_err());
        assert!(offline("relative/file.png").is_err());
        assert!(offline("").is_err());

        // A source that disappears before the copy leaves no empty target.
        let content = SaveContent::CopyFrom(missing);
        let error = store_file(&dest, Some("x.png"), "png", 1, &content).unwrap_err();
        assert!(error.starts_with("Failed to copy file:"), "{error}");
        assert_eq!(fs::read_dir(&dest).unwrap().count(), 0);
    }
}
