//! Local media processing with the user's own ffmpeg: grab a frame, join
//! clips, add or mix audio, trim. Nothing here talks to a provider; inputs are
//! local files, `data:` URLs or plain http(s) downloads, and every ffmpeg
//! invocation is an argument vector (never a shell string).

use std::ffi::OsStr;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose, Engine as _};
use chrono::Utc;
use reqwest::header::CONTENT_TYPE;
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::file_commands::{create_unique_file, download_request, resolve_destination_folder};
use crate::path_utils::{sanitize_extension, sanitize_filename};
use crate::settings::get_settings_cached;
use crate::state::AppState;

/// Error returned by every command except the status one when ffmpeg cannot
/// be located. The UI matches on the `FFMPEG_NOT_FOUND:` prefix.
const FFMPEG_NOT_FOUND: &str =
    "FFMPEG_NOT_FOUND: ffmpeg was not found. Install ffmpeg or set its path in Settings.";

#[cfg(windows)]
const FFMPEG_EXECUTABLE: &str = "ffmpeg.exe";
#[cfg(not(windows))]
const FFMPEG_EXECUTABLE: &str = "ffmpeg";

/// ffmpeg is killed when a single run takes longer than this.
const FFMPEG_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// Ceiling for `ffmpeg -i <file>` probes.
const PROBE_TIMEOUT: Duration = Duration::from_secs(60);
/// Ceiling for `ffmpeg -version`.
const VERSION_TIMEOUT: Duration = Duration::from_secs(10);
const POLL_INTERVAL: Duration = Duration::from_millis(20);

/// Largest input that will be downloaded from a URL.
const MAX_INPUT_DOWNLOAD_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// How much of ffmpeg's stderr is surfaced when it fails.
const STDERR_TAIL_CHARS: usize = 600;
/// How much of each output stream is kept in memory (the most recent bytes).
const MAX_CAPTURED_OUTPUT_BYTES: usize = 4 * 1024 * 1024;

/// Rounds odd frame sizes down to even ones, which H.264 (yuv420p) requires,
/// and converts full-range ("yuvj") sources to the usual limited range.
const EVEN_SCALE_FILTER: &str = "scale=trunc(iw/2)*2:trunc(ih/2)*2:out_range=tv";
/// Common audio format every clip is converted to before concat/mix.
const AUDIO_NORMALIZE_FILTER: &str =
    "aformat=sample_rates=48000:sample_fmts=fltp:channel_layouts=stereo";
/// Video codecs that can be stream-copied into an MP4 container.
const MP4_COPY_CODECS: [&str; 4] = ["h264", "hevc", "mpeg4", "av1"];
/// Extensions treated as "the user typed a media extension" when a requested
/// output file name is given the right one.
const MEDIA_EXTENSIONS: [&str; 18] = [
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "mp4", "mov", "m4v", "webm", "mkv", "avi", "mp3",
    "wav", "m4a", "aac", "ogg", "flac",
];

static WORK_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

// ---------------------------------------------------------------------------
// Requests and responses
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MediaToolsStatus {
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MediaFileResponse {
    pub path: String,
}

#[derive(Debug, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MediaJoinResponse {
    pub path: String,
    pub duration_seconds: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractFrameRequest {
    pub input: String,
    /// `"first"` or `"last"`. Ignored when `time_seconds` is given.
    #[serde(default)]
    pub position: String,
    pub time_seconds: Option<f64>,
    pub output_folder: Option<String>,
    pub filename: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinRequest {
    pub inputs: Vec<String>,
    pub output_folder: Option<String>,
    pub filename: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddAudioRequest {
    pub video: String,
    pub audio: String,
    /// `"replace"` or `"mix"`.
    pub mode: String,
    pub output_folder: Option<String>,
    pub filename: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrimRequest {
    pub input: String,
    pub start_seconds: f64,
    pub duration_seconds: Option<f64>,
    pub output_folder: Option<String>,
    pub filename: Option<String>,
}

// ---------------------------------------------------------------------------
// Finding ffmpeg
// ---------------------------------------------------------------------------

/// Folders searched after the configured path and `PATH`. macOS GUI apps do
/// not inherit the shell's `PATH`, so Homebrew's folders have to be named.
fn well_known_ffmpeg_dirs() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        let mut dirs = vec![PathBuf::from(r"C:\ffmpeg\bin")];
        for variable in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(root) = std::env::var_os(variable).filter(|value| !value.is_empty()) {
                dirs.push(PathBuf::from(root).join("ffmpeg").join("bin"));
            }
        }
        dirs
    }
    #[cfg(not(windows))]
    {
        ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]
            .iter()
            .map(PathBuf::from)
            .collect()
    }
}

/// Places ffmpeg may live, most preferred first: the configured path (the
/// executable itself, or a folder containing it), every `PATH` entry, then
/// the well-known folders.
fn ffmpeg_candidates(
    configured: Option<&str>,
    path_var: Option<&OsStr>,
    well_known_dirs: &[PathBuf],
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();

    if let Some(configured) = configured
        .map(|value| value.trim().trim_matches('"').trim())
        .filter(|value| !value.is_empty())
    {
        let configured = PathBuf::from(configured);
        if configured.is_absolute() {
            candidates.push(configured.clone());
            candidates.push(configured.join(FFMPEG_EXECUTABLE));
        }
    }

    if let Some(path_var) = path_var {
        candidates.extend(
            std::env::split_paths(path_var)
                .filter(|dir| !dir.as_os_str().is_empty())
                .map(|dir| dir.join(FFMPEG_EXECUTABLE)),
        );
    }

    candidates.extend(
        well_known_dirs
            .iter()
            .map(|dir| dir.join(FFMPEG_EXECUTABLE)),
    );
    candidates
}

fn first_usable(candidates: Vec<PathBuf>, is_usable: impl Fn(&Path) -> bool) -> Option<PathBuf> {
    candidates
        .into_iter()
        .find(|candidate| is_usable(candidate))
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// The ffmpeg executable to use, or `None` when there is none.
fn locate_ffmpeg(configured: Option<&str>) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH");
    first_usable(
        ffmpeg_candidates(configured, path_var.as_deref(), &well_known_ffmpeg_dirs()),
        is_executable_file,
    )
}

/// `"ffmpeg version 7.1.1 Copyright ..."` -> `"7.1.1"`.
fn parse_ffmpeg_version(output: &str) -> Option<String> {
    output
        .lines()
        .next()?
        .trim()
        .strip_prefix("ffmpeg version ")?
        .split_whitespace()
        .next()
        .map(str::to_string)
}

fn ffmpeg_status(ffmpeg: Option<PathBuf>) -> MediaToolsStatus {
    let Some(ffmpeg) = ffmpeg else {
        return MediaToolsStatus {
            available: false,
            path: None,
            version: None,
        };
    };

    let path = Some(path_string(&ffmpeg));
    match run_process(&ffmpeg, &["-version".to_string()], VERSION_TIMEOUT) {
        Ok(output) if output.success => MediaToolsStatus {
            available: true,
            path,
            version: parse_ffmpeg_version(&String::from_utf8_lossy(&output.stdout)),
        },
        _ => MediaToolsStatus {
            available: false,
            path,
            version: None,
        },
    }
}

// ---------------------------------------------------------------------------
// Running ffmpeg
// ---------------------------------------------------------------------------

struct ProcessOutput {
    success: bool,
    stdout: Vec<u8>,
    stderr: String,
}

fn path_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// Seconds as ffmpeg takes them on the command line (millisecond precision).
fn seconds_arg(seconds: f64) -> String {
    format!("{:.3}", seconds)
}

/// Options every processing run starts with.
fn base_args() -> Vec<String> {
    ["-y", "-hide_banner", "-nostdin"]
        .iter()
        .map(|arg| arg.to_string())
        .collect()
}

fn push_args(args: &mut Vec<String>, more: &[&str]) {
    args.extend(more.iter().map(|arg| arg.to_string()));
}

fn push_video_encode_args(args: &mut Vec<String>) {
    push_args(
        args,
        &[
            "-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p",
        ],
    );
}

fn push_audio_encode_args(args: &mut Vec<String>) {
    push_args(args, &["-c:a", "aac", "-b:a", "192k"]);
}

/// The last `max_chars` characters of `text`, cut on a character boundary.
fn tail_chars(text: &str, max_chars: usize) -> &str {
    let count = text.chars().count();
    if count <= max_chars {
        return text;
    }
    match text.char_indices().nth(count - max_chars) {
        Some((index, _)) => &text[index..],
        None => "",
    }
}

fn ffmpeg_failure(stderr: &str) -> String {
    let tail = tail_chars(stderr.trim(), STDERR_TAIL_CHARS).trim_start();
    if tail.is_empty() {
        "ffmpeg failed: it exited with an error and no output".to_string()
    } else {
        format!("ffmpeg failed: {}", tail)
    }
}

/// Drains `stream` on its own thread, keeping the most recent bytes.
fn spawn_reader<R: Read + Send + 'static>(stream: Option<R>) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut collected = Vec::new();
        let Some(mut stream) = stream else {
            return collected;
        };
        let mut buffer = [0_u8; 8192];
        loop {
            match stream.read(&mut buffer) {
                Ok(0) => break,
                Ok(read) => {
                    collected.extend_from_slice(&buffer[..read]);
                    if collected.len() > 2 * MAX_CAPTURED_OUTPUT_BYTES {
                        let excess = collected.len() - MAX_CAPTURED_OUTPUT_BYTES;
                        collected.drain(..excess);
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        if collected.len() > MAX_CAPTURED_OUTPUT_BYTES {
            let excess = collected.len() - MAX_CAPTURED_OUTPUT_BYTES;
            collected.drain(..excess);
        }
        collected
    })
}

/// Runs `ffmpeg` with `args` (no shell involved), killing it after `timeout`.
/// A non-zero exit is reported through `ProcessOutput::success`, not as an
/// error. Blocking.
fn run_process(ffmpeg: &Path, args: &[String], timeout: Duration) -> Result<ProcessOutput, String> {
    let mut command = Command::new(ffmpeg);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: keep a console window from flashing up.
        command.creation_flags(0x0800_0000);
    }

    let mut child = command
        .spawn()
        .map_err(|e| format!("Failed to start ffmpeg ({}): {}", ffmpeg.display(), e))?;

    let stdout_reader = spawn_reader(child.stdout.take());
    let stderr_reader = spawn_reader(child.stderr.take());
    let deadline = Instant::now() + timeout;

    let waited = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) if Instant::now() >= deadline => break Err("ffmpeg timed out".to_string()),
            Ok(None) => thread::sleep(POLL_INTERVAL),
            Err(e) => break Err(format!("Failed to wait for ffmpeg: {}", e)),
        }
    };

    if waited.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }

    // The pipes close once the process is gone, which ends both readers.
    let stdout = stdout_reader.join().unwrap_or_default();
    let stderr = stderr_reader.join().unwrap_or_default();
    let status = waited?;

    Ok(ProcessOutput {
        success: status.success(),
        stdout,
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
    })
}

fn run_ffmpeg_with_timeout(
    ffmpeg: &Path,
    args: &[String],
    timeout: Duration,
) -> Result<ProcessOutput, String> {
    let output = run_process(ffmpeg, args, timeout)?;
    if output.success {
        Ok(output)
    } else {
        Err(ffmpeg_failure(&output.stderr))
    }
}

/// Runs a processing job: 15 minute limit, `ffmpeg failed: ...` on a non-zero
/// exit.
fn run_ffmpeg(ffmpeg: &Path, args: &[String]) -> Result<ProcessOutput, String> {
    run_ffmpeg_with_timeout(ffmpeg, args, FFMPEG_TIMEOUT)
}

// ---------------------------------------------------------------------------
// Probing (ffmpeg -i, no ffprobe)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
struct VideoInfo {
    codec: String,
    /// Display size, i.e. after any 90 degree rotation has been applied.
    width: u32,
    height: u32,
    fps: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
struct MediaInfo {
    duration_seconds: Option<f64>,
    video: Option<VideoInfo>,
    has_audio: bool,
}

/// `"01:02:03.45"` -> `3723.45`. `"N/A"` and anything malformed -> `None`.
fn parse_duration(text: &str) -> Option<f64> {
    let mut parts = text.trim().split(':');
    let hours: f64 = parts.next()?.trim().parse().ok()?;
    let minutes: f64 = parts.next()?.trim().parse().ok()?;
    let seconds: f64 = parts.next()?.trim().parse().ok()?;
    if parts.next().is_some() {
        return None;
    }

    let total = hours * 3600.0 + minutes * 60.0 + seconds;
    (total.is_finite() && total >= 0.0).then_some(total)
}

/// `"1920x1080 [SAR 1:1 DAR 16:9]"` -> `(1920, 1080)`.
fn parse_resolution(token: &str) -> Option<(u32, u32)> {
    let word = token.split_whitespace().next()?;
    let (width, height) = word.split_once('x')?;
    if width.is_empty()
        || height.is_empty()
        || !width.bytes().all(|b| b.is_ascii_digit())
        || !height.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }

    let width: u32 = width.parse().ok()?;
    let height: u32 = height.parse().ok()?;
    (width > 0 && height > 0).then_some((width, height))
}

/// `"29.97"` -> `29.97`, `"30k"` -> `30000.0`.
fn parse_rate_number(text: &str) -> Option<f64> {
    let text = text.trim();
    let (number, scale) = match text.strip_suffix('k') {
        Some(number) => (number, 1000.0),
        None => (text, 1.0),
    };
    let value = number.parse::<f64>().ok()? * scale;
    (value.is_finite() && value > 0.0).then_some(value)
}

/// Frame rate from a `Stream ... Video:` description: the `fps` figure, or
/// `tbr` when ffmpeg printed no `fps`.
fn parse_frame_rate(description: &str) -> Option<f64> {
    let with_suffix = |suffix: &str| {
        description.split(',').find_map(|token| {
            token
                .trim()
                .strip_suffix(suffix)
                .and_then(parse_rate_number)
        })
    };
    with_suffix(" fps").or_else(|| with_suffix(" tbr"))
}

/// Everything after `Video:` on a stream line.
fn parse_video_stream(description: &str) -> Option<VideoInfo> {
    let codec = description
        .trim_start()
        .split([' ', ','])
        .next()
        .filter(|codec| !codec.is_empty())?
        .to_ascii_lowercase();
    let (width, height) = description.split(',').find_map(parse_resolution)?;

    Some(VideoInfo {
        codec,
        width,
        height,
        fps: parse_frame_rate(description),
    })
}

/// Rotation in degrees from a line under a video stream: either the display
/// matrix side data (`rotation of -90.00 degrees`) or the older `rotate`
/// metadata tag.
fn parse_rotation(line: &str) -> Option<f64> {
    let lower = line.trim().to_ascii_lowercase();

    if let Some(index) = lower.find("rotation of ") {
        return lower[index + "rotation of ".len()..]
            .split_whitespace()
            .next()?
            .parse()
            .ok();
    }

    let (key, value) = lower.split_once(':')?;
    if key.trim() == "rotate" {
        return value.trim().parse().ok();
    }
    None
}

fn is_quarter_turn(degrees: f64) -> bool {
    (degrees.rem_euclid(180.0) - 90.0).abs() < 1.0
}

/// Parses what `ffmpeg -hide_banner -i <file>` prints on stderr. `None` when
/// ffmpeg did not manage to open the file at all.
fn parse_probe_output(stderr: &str) -> Option<MediaInfo> {
    let mut saw_input = false;
    let mut duration_seen = false;
    let mut info = MediaInfo {
        duration_seconds: None,
        video: None,
        has_audio: false,
    };
    // True while reading the lines that belong to the chosen video stream.
    let mut in_video_stream = false;
    let mut rotation_applied = false;

    for line in stderr.lines().map(str::trim) {
        if line.starts_with("Input #") {
            saw_input = true;
            continue;
        }
        if !saw_input {
            continue;
        }

        if let Some(rest) = line.strip_prefix("Duration:") {
            if !duration_seen {
                duration_seen = true;
                info.duration_seconds = rest.split(',').next().and_then(parse_duration);
            }
            continue;
        }

        if line.starts_with("Stream #") {
            in_video_stream = false;
            if let Some(index) = line.find(": Video:") {
                // Cover art in audio files is reported as a video stream.
                if info.video.is_none() && !line.contains("(attached pic)") {
                    info.video = parse_video_stream(&line[index + ": Video:".len()..]);
                    in_video_stream = info.video.is_some();
                }
            } else if line.contains(": Audio:") {
                info.has_audio = true;
            }
            continue;
        }

        if in_video_stream && !rotation_applied {
            if let Some(degrees) = parse_rotation(line) {
                rotation_applied = true;
                if is_quarter_turn(degrees) {
                    if let Some(video) = info.video.as_mut() {
                        std::mem::swap(&mut video.width, &mut video.height);
                    }
                }
            }
        }
    }

    saw_input.then_some(info)
}

fn probe_args(input: &Path) -> Vec<String> {
    vec![
        "-hide_banner".to_string(),
        "-i".to_string(),
        path_string(input),
    ]
}

/// Probes `input`. ffmpeg exits non-zero here by design ("At least one output
/// file must be specified"), so only the printed stream info matters.
fn probe(ffmpeg: &Path, input: &Path) -> Result<MediaInfo, String> {
    let output = run_process(ffmpeg, &probe_args(input), PROBE_TIMEOUT)?;
    parse_probe_output(&output.stderr).ok_or_else(|| {
        format!(
            "Could not read media file: {}",
            tail_chars(output.stderr.trim(), STDERR_TAIL_CHARS).trim_start()
        )
    })
}

/// Largest even number not above `value` (at least 2).
fn even_dimension(value: u32) -> u32 {
    (value - value % 2).max(2)
}

/// Frame rate as an ffmpeg rational/number. NTSC rates are printed rounded by
/// ffmpeg (29.97, 23.98), so they are mapped back to their exact fractions.
fn frame_rate_arg(fps: Option<f64>) -> String {
    const DEFAULT_FRAME_RATE: &str = "30";

    let Some(fps) = fps.filter(|fps| fps.is_finite() && *fps >= 1.0 && *fps <= 240.0) else {
        return DEFAULT_FRAME_RATE.to_string();
    };

    for (numerator, denominator) in [(24000, 1001), (30000, 1001), (60000, 1001), (120000, 1001)] {
        if (fps - f64::from(numerator) / f64::from(denominator)).abs() < 0.011 {
            return format!("{}/{}", numerator, denominator);
        }
    }

    if (fps - fps.round()).abs() < 0.005 {
        return format!("{}", fps.round() as u32);
    }

    let text = format!("{:.3}", fps);
    text.trim_end_matches('0').trim_end_matches('.').to_string()
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum InputSource {
    Http(String),
    Data(String),
    Local(PathBuf),
}

fn starts_with_ignore_case(text: &str, prefix: &str) -> bool {
    text.get(..prefix.len())
        .is_some_and(|start| start.eq_ignore_ascii_case(prefix))
}

/// The URL scheme `text` starts with, if any. Single letters are Windows
/// drive letters (`C:\...`), not schemes.
fn url_scheme(text: &str) -> Option<&str> {
    let (scheme, _) = text.split_once(':')?;
    let mut chars = scheme.chars();
    let valid = scheme.len() >= 2
        && chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
    valid.then_some(scheme)
}

/// Decides how an input string is to be fetched. Only http(s) URLs, `data:`
/// URLs and absolute paths are accepted.
pub(crate) fn classify_input(input: &str) -> Result<InputSource, String> {
    let input = input.trim();
    if input.is_empty() {
        return Err("No input was given.".to_string());
    }

    if starts_with_ignore_case(input, "data:") {
        return Ok(InputSource::Data(input.to_string()));
    }
    if starts_with_ignore_case(input, "http://") || starts_with_ignore_case(input, "https://") {
        return Ok(InputSource::Http(input.to_string()));
    }
    if let Some(scheme) = url_scheme(input) {
        return Err(format!(
            "Unsupported URL scheme \"{}:\". Use an http(s) URL, a data: URL or an absolute file path.",
            scheme
        ));
    }

    let path = PathBuf::from(input);
    if path.is_absolute() {
        Ok(InputSource::Local(path))
    } else {
        Err("Use an http(s) URL, a data: URL or an absolute file path.".to_string())
    }
}

pub(crate) fn validate_local_input(path: &Path) -> Result<PathBuf, String> {
    match fs::metadata(path) {
        Ok(metadata) if metadata.is_file() => Ok(path.to_path_buf()),
        Ok(_) => Err(format!("Not a file: {}", path.display())),
        Err(_) => Err(format!("File not found: {}", path.display())),
    }
}

/// File extension for a media MIME type; `"bin"` when unknown (ffmpeg detects
/// the format from the content anyway).
fn extension_for_mime(mime: &str) -> &'static str {
    let mime = mime.split(';').next().unwrap_or("").trim();
    match mime.to_ascii_lowercase().as_str() {
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        "video/quicktime" => "mov",
        "video/x-matroska" => "mkv",
        "video/x-msvideo" => "avi",
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/bmp" => "bmp",
        "audio/mpeg" | "audio/mp3" => "mp3",
        "audio/wav" | "audio/x-wav" | "audio/wave" => "wav",
        "audio/ogg" => "ogg",
        "audio/mp4" | "audio/x-m4a" | "audio/m4a" => "m4a",
        "audio/aac" => "aac",
        "audio/flac" | "audio/x-flac" => "flac",
        "audio/webm" => "webm",
        _ => "bin",
    }
}

/// Decodes a base64 `data:` URL into its bytes and a file extension chosen
/// from its MIME type.
pub(crate) fn decode_data_url(data_url: &str) -> Result<(Vec<u8>, &'static str), String> {
    let rest = data_url
        .get(5..)
        .filter(|_| starts_with_ignore_case(data_url, "data:"))
        .ok_or("Invalid data URL.")?;
    let (header, payload) = rest
        .split_once(',')
        .ok_or("Invalid data URL: the data part is missing.")?;

    let mut parameters = header.split(';');
    let mime = parameters.next().unwrap_or("");
    if !parameters.any(|parameter| parameter.trim().eq_ignore_ascii_case("base64")) {
        return Err("Only base64-encoded data URLs are supported.".to_string());
    }

    let bytes = general_purpose::STANDARD
        .decode(payload.trim())
        .map_err(|e| format!("Failed to decode data URL: {}", e))?;
    if bytes.is_empty() {
        return Err("The data URL is empty.".to_string());
    }

    Ok((bytes, extension_for_mime(mime)))
}

/// Extension of the last path segment of `url`, when it looks like one.
fn extension_from_url(url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(url).ok()?;
    let segment = parsed.path_segments()?.next_back()?;
    let (_, extension) = segment.rsplit_once('.')?;
    let extension = sanitize_extension(extension).to_ascii_lowercase();
    (!extension.is_empty() && extension.len() <= 5).then_some(extension)
}

/// Scratch directory for downloaded/decoded inputs, deleted (with everything
/// in it) when dropped, so it goes away on success, failure and panic alike.
struct TempWorkDir {
    path: PathBuf,
}

impl TempWorkDir {
    fn new() -> Result<Self, String> {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.as_nanos())
            .unwrap_or(0);
        let path = std::env::temp_dir().join(format!(
            "noder-media-{}-{}-{}",
            std::process::id(),
            nanos,
            WORK_DIR_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&path)
            .map_err(|e| format!("Failed to create temporary folder: {}", e))?;
        Ok(Self { path })
    }

    fn input_path(&self, index: usize, extension: &str) -> PathBuf {
        self.path.join(format!("input-{}.{}", index, extension))
    }
}

impl Drop for TempWorkDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn write_data_url_input(
    data_url: &str,
    work: &TempWorkDir,
    index: usize,
) -> Result<PathBuf, String> {
    let (bytes, extension) = decode_data_url(data_url)?;
    let path = work.input_path(index, extension);
    fs::write(&path, bytes).map_err(|e| format!("Failed to write temporary file: {}", e))?;
    Ok(path)
}

fn too_large_error(max_bytes: u64) -> String {
    format!(
        "Download is too large. The limit is {:.1} GB.",
        max_bytes as f64 / (1024.0 * 1024.0 * 1024.0)
    )
}

/// Streams the response of `request` into the work directory, refusing
/// non-2xx answers and anything over `max_bytes`.
async fn download_input(
    request: reqwest::RequestBuilder,
    url: &str,
    work: &TempWorkDir,
    index: usize,
    max_bytes: u64,
) -> Result<PathBuf, String> {
    let mut response = request.send().await.map_err(|e| {
        if e.is_timeout() {
            "Download timed out.".to_string()
        } else {
            format!("Download failed: {}", e.without_url())
        }
    })?;

    let status = response.status();
    if !status.is_success() {
        return Err(format!("Download failed: the server answered {}.", status));
    }
    if response.content_length().unwrap_or(0) > max_bytes {
        return Err(too_large_error(max_bytes));
    }

    let extension = extension_from_url(url).unwrap_or_else(|| {
        response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(extension_for_mime)
            .unwrap_or("bin")
            .to_string()
    });
    let path = work.input_path(index, &extension);
    let mut file =
        fs::File::create(&path).map_err(|e| format!("Failed to write temporary file: {}", e))?;

    let mut written: u64 = 0;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("Download failed: {}", e.without_url()))?
    {
        written += chunk.len() as u64;
        if written > max_bytes {
            return Err(too_large_error(max_bytes));
        }
        file.write_all(&chunk)
            .map_err(|e| format!("Failed to write temporary file: {}", e))?;
    }
    file.flush()
        .map_err(|e| format!("Failed to write temporary file: {}", e))?;

    if written == 0 {
        return Err("Download failed: the server sent an empty file.".to_string());
    }
    Ok(path)
}

/// Turns one input string into a readable local file. `label` names the input
/// in error messages ("Clip 2", "Audio", ...).
async fn resolve_input(
    app_handle: &tauri::AppHandle,
    state: &AppState,
    input: &str,
    label: &str,
    work: &TempWorkDir,
    index: usize,
) -> Result<PathBuf, String> {
    let resolved = match classify_input(input) {
        Ok(InputSource::Local(path)) => validate_local_input(&path),
        Ok(InputSource::Data(data_url)) => write_data_url_input(&data_url, work, index),
        Ok(InputSource::Http(url)) => match download_request(app_handle, state, &url).await {
            Ok(request) => {
                download_input(request, &url, work, index, MAX_INPUT_DOWNLOAD_BYTES).await
            }
            Err(error) => Err(error),
        },
        Err(error) => Err(error),
    };

    resolved.map_err(|error| format!("{}: {}", label, error))
}

// ---------------------------------------------------------------------------
// Outputs
// ---------------------------------------------------------------------------

/// Name of the file to write: the requested name (sanitised, and given the
/// operation's extension) or `noder-<operation>-<timestamp>.<extension>`.
fn output_file_name(
    requested: Option<&str>,
    operation: &str,
    extension: &str,
    timestamp: i64,
) -> String {
    let Some(requested) = requested.map(str::trim).filter(|name| !name.is_empty()) else {
        return format!("noder-{}-{}.{}", operation, timestamp, extension);
    };

    let safe = sanitize_filename(requested);
    let path = Path::new(&safe);
    let current = path.extension().and_then(|ext| ext.to_str()).unwrap_or("");
    let is_media_extension = MEDIA_EXTENSIONS
        .iter()
        .any(|known| current.eq_ignore_ascii_case(known));

    // "clip.mov" becomes "clip.mp4"; "take.2" keeps its dot: "take.2.mp4".
    let stem = if is_media_extension {
        path.file_stem()
            .and_then(|stem| stem.to_str())
            .unwrap_or("file")
    } else {
        safe.as_str()
    };
    format!("{}.{}", stem, extension)
}

fn has_content(path: &Path) -> bool {
    fs::metadata(path).is_ok_and(|metadata| metadata.is_file() && metadata.len() > 0)
}

/// Reserves a fresh file in `output_dir` (never an existing one), lets `job`
/// fill it, and removes it again if the job fails or leaves it empty.
fn produce_output<T>(
    output_dir: &Path,
    requested_name: Option<&str>,
    operation: &str,
    extension: &str,
    job: impl FnOnce(&Path) -> Result<T, String>,
) -> Result<(PathBuf, T), String> {
    fs::create_dir_all(output_dir)
        .map_err(|e| format!("Failed to create destination folder: {}", e))?;

    let file_name = output_file_name(requested_name, operation, extension, Utc::now().timestamp());
    let output = create_unique_file(output_dir, &file_name)
        .map_err(|e| format!("Failed to create output file: {}", e))?;

    let result = job(&output).and_then(|value| {
        if has_content(&output) {
            Ok(value)
        } else {
            Err("ffmpeg did not produce an output file.".to_string())
        }
    });

    match result {
        Ok(value) => Ok((output, value)),
        Err(error) => {
            let _ = fs::remove_file(&output);
            Err(error)
        }
    }
}

// ---------------------------------------------------------------------------
// Extract frame
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq)]
enum FrameSelection {
    First,
    Last,
    At(f64),
}

/// `time_seconds` wins over `position` when both are given.
fn frame_selection(position: &str, time_seconds: Option<f64>) -> Result<FrameSelection, String> {
    if let Some(time) = time_seconds {
        if !time.is_finite() || time < 0.0 {
            return Err("The frame time must be zero or greater.".to_string());
        }
        return Ok(FrameSelection::At(time));
    }

    match position.trim().to_ascii_lowercase().as_str() {
        "" | "first" => Ok(FrameSelection::First),
        "last" => Ok(FrameSelection::Last),
        other => Err(format!(
            "Unknown frame position \"{}\". Use \"first\" or \"last\".",
            other
        )),
    }
}

/// Arguments that write one PNG. For `Last`, ffmpeg seeks to one second
/// before the end and keeps overwriting the image, so the final frame wins.
fn extract_frame_args(input: &Path, selection: FrameSelection, output: &Path) -> Vec<String> {
    let mut args = base_args();
    match selection {
        FrameSelection::First => {}
        FrameSelection::Last => push_args(&mut args, &["-sseof", "-1"]),
        FrameSelection::At(time) => {
            args.push("-ss".to_string());
            args.push(seconds_arg(time));
        }
    }
    args.push("-i".to_string());
    args.push(path_string(input));
    push_args(&mut args, &["-map", "0:v:0"]);
    if selection != FrameSelection::Last {
        push_args(&mut args, &["-frames:v", "1"]);
    }
    push_args(&mut args, &["-update", "1"]);
    args.push(path_string(output));
    args
}

/// Decodes the whole input, overwriting the image with every frame. Slower,
/// but works where seeking from the end does not.
fn last_frame_fallback_args(input: &Path, output: &Path) -> Vec<String> {
    let mut args = base_args();
    args.push("-i".to_string());
    args.push(path_string(input));
    push_args(&mut args, &["-map", "0:v:0", "-update", "1"]);
    args.push(path_string(output));
    args
}

fn extract_frame(
    ffmpeg: &Path,
    input: &Path,
    selection: FrameSelection,
    output: &Path,
) -> Result<(), String> {
    let quick = run_ffmpeg(ffmpeg, &extract_frame_args(input, selection, output));

    if selection == FrameSelection::Last {
        // Seeking from the end yields nothing when the last second holds no
        // video frame (or the format cannot seek); decode everything instead.
        if quick.is_err() || !has_content(output) {
            run_ffmpeg(ffmpeg, &last_frame_fallback_args(input, output))?;
        }
    } else {
        quick?;
    }

    if has_content(output) {
        return Ok(());
    }
    Err(match selection {
        FrameSelection::At(time) => format!(
            "No frame found at {}s. The clip is probably shorter than that.",
            seconds_arg(time)
        ),
        _ => "No video frame could be extracted from the input.".to_string(),
    })
}

fn extract_frame_job(
    ffmpeg: &Path,
    input: &Path,
    selection: FrameSelection,
    output_dir: &Path,
    filename: Option<&str>,
) -> Result<PathBuf, String> {
    produce_output(output_dir, filename, "frame", "png", |output| {
        extract_frame(ffmpeg, input, selection, output)
    })
    .map(|(path, ())| path)
}

// ---------------------------------------------------------------------------
// Join
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
struct JoinClip {
    has_audio: bool,
    duration_seconds: Option<f64>,
}

/// What the joined file looks like: the first clip's (even) frame size and
/// frame rate, plus what is known about each clip's audio.
#[derive(Debug, Clone, PartialEq)]
struct JoinPlan {
    width: u32,
    height: u32,
    frame_rate: String,
    clips: Vec<JoinClip>,
}

impl JoinPlan {
    fn has_audio(&self) -> bool {
        self.clips.iter().any(|clip| clip.has_audio)
    }
}

const JOIN_NEEDS_TWO_CLIPS: &str = "Join needs at least two clips";

fn plan_join(infos: &[MediaInfo]) -> Result<JoinPlan, String> {
    if infos.len() < 2 {
        return Err(JOIN_NEEDS_TWO_CLIPS.to_string());
    }

    let mut first_video = None;
    for (index, info) in infos.iter().enumerate() {
        match &info.video {
            Some(video) => {
                first_video.get_or_insert(video);
            }
            None => return Err(format!("Clip {} has no video stream.", index + 1)),
        }
    }
    let first_video = first_video.ok_or(JOIN_NEEDS_TWO_CLIPS)?;

    let plan = JoinPlan {
        width: even_dimension(first_video.width),
        height: even_dimension(first_video.height),
        frame_rate: frame_rate_arg(first_video.fps),
        clips: infos
            .iter()
            .map(|info| JoinClip {
                has_audio: info.has_audio,
                duration_seconds: info.duration_seconds,
            })
            .collect(),
    };

    if plan.has_audio() {
        for (index, clip) in plan.clips.iter().enumerate() {
            let known = clip.duration_seconds.is_some_and(|d| d > 0.0);
            if !clip.has_audio && !known {
                return Err(format!(
                    "Could not determine the duration of clip {}.",
                    index + 1
                ));
            }
        }
    }

    Ok(plan)
}

/// Filter graph that brings every clip to the plan's size, frame rate, pixel
/// format and colour range (scaled to fit, padded, square pixels, limited
/// range, so full-range and limited-range clips mix), gives silent clips
/// silence of their own length when any clip has audio, and concatenates.
/// Ends in `[v]` and, with audio, `[a]`.
fn join_filter_graph(plan: &JoinPlan) -> String {
    let with_audio = plan.has_audio();
    let (width, height) = (plan.width, plan.height);
    let mut chains = Vec::new();
    let mut concat_inputs = String::new();

    for (index, clip) in plan.clips.iter().enumerate() {
        chains.push(format!(
            "[{index}:v:0]scale={width}:{height}:force_original_aspect_ratio=decrease:out_range=tv,\
             pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={fps},format=yuv420p,\
             setpts=PTS-STARTPTS[v{index}]",
            fps = plan.frame_rate,
        ));
        concat_inputs.push_str(&format!("[v{index}]"));

        if with_audio {
            if clip.has_audio {
                chains.push(format!(
                    "[{index}:a:0]{AUDIO_NORMALIZE_FILTER},asetpts=PTS-STARTPTS[a{index}]"
                ));
            } else {
                chains.push(format!(
                    "anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration={}[a{index}]",
                    seconds_arg(clip.duration_seconds.unwrap_or(0.0)),
                ));
            }
            concat_inputs.push_str(&format!("[a{index}]"));
        }
    }

    chains.push(format!(
        "{concat_inputs}concat=n={}:v=1:a={}[v]{}",
        plan.clips.len(),
        u8::from(with_audio),
        if with_audio { "[a]" } else { "" },
    ));
    chains.join(";")
}

fn join_args(inputs: &[PathBuf], plan: &JoinPlan, output: &Path) -> Vec<String> {
    let mut args = base_args();
    for input in inputs {
        args.push("-i".to_string());
        args.push(path_string(input));
    }
    args.push("-filter_complex".to_string());
    args.push(join_filter_graph(plan));
    push_args(&mut args, &["-map", "[v]"]);
    if plan.has_audio() {
        push_args(&mut args, &["-map", "[a]"]);
    }
    push_video_encode_args(&mut args);
    if plan.has_audio() {
        push_audio_encode_args(&mut args);
    }
    push_args(&mut args, &["-movflags", "+faststart"]);
    args.push(path_string(output));
    args
}

/// Joins `inputs` into `output` and returns the result's duration.
fn join_clips(ffmpeg: &Path, inputs: &[PathBuf], output: &Path) -> Result<f64, String> {
    if inputs.len() < 2 {
        return Err(JOIN_NEEDS_TWO_CLIPS.to_string());
    }

    let mut infos = Vec::with_capacity(inputs.len());
    for (index, input) in inputs.iter().enumerate() {
        infos.push(probe(ffmpeg, input).map_err(|e| format!("Clip {}: {}", index + 1, e))?);
    }
    let plan = plan_join(&infos)?;

    run_ffmpeg(ffmpeg, &join_args(inputs, &plan, output))?;

    let measured = probe(ffmpeg, output)
        .ok()
        .and_then(|info| info.duration_seconds);
    Ok(measured.unwrap_or_else(|| infos.iter().filter_map(|info| info.duration_seconds).sum()))
}

fn join_job(
    ffmpeg: &Path,
    inputs: &[PathBuf],
    output_dir: &Path,
    filename: Option<&str>,
) -> Result<(PathBuf, f64), String> {
    produce_output(output_dir, filename, "join", "mp4", |output| {
        join_clips(ffmpeg, inputs, output)
    })
}

// ---------------------------------------------------------------------------
// Add audio
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AudioMode {
    Replace,
    Mix,
}

fn parse_audio_mode(mode: &str) -> Result<AudioMode, String> {
    match mode.trim().to_ascii_lowercase().as_str() {
        "replace" => Ok(AudioMode::Replace),
        "mix" => Ok(AudioMode::Mix),
        other => Err(format!(
            "Unknown audio mode \"{}\". Use \"replace\" or \"mix\".",
            other
        )),
    }
}

#[derive(Debug, Clone, PartialEq)]
struct AddAudioPlan {
    /// Mix the new audio with the video's own track (which therefore exists).
    mix_with_original: bool,
    /// Stream-copy the video instead of re-encoding it.
    copy_video: bool,
    /// Length of the video; the output is cut/padded to exactly this.
    duration_seconds: Option<f64>,
}

fn plan_add_audio(
    video: &MediaInfo,
    audio: &MediaInfo,
    mode: AudioMode,
) -> Result<AddAudioPlan, String> {
    let Some(stream) = &video.video else {
        return Err("The video input has no video stream.".to_string());
    };
    if !audio.has_audio {
        return Err("The audio input has no audio stream.".to_string());
    }

    Ok(AddAudioPlan {
        mix_with_original: mode == AudioMode::Mix && video.has_audio,
        copy_video: MP4_COPY_CODECS.contains(&stream.codec.as_str()),
        duration_seconds: video.duration_seconds.filter(|d| *d > 0.0),
    })
}

/// Input 0 is the video, input 1 the audio. The new audio is padded with
/// silence without end and the output is then cut at the video's length, so
/// audio that is too long is cut and audio that is too short is padded.
fn add_audio_args(video: &Path, audio: &Path, plan: &AddAudioPlan, output: &Path) -> Vec<String> {
    let mut chains = Vec::new();
    if !plan.copy_video {
        chains.push(format!("[0:v:0]{EVEN_SCALE_FILTER}[v]"));
    }
    if plan.mix_with_original {
        chains.push(format!("[0:a:0]{AUDIO_NORMALIZE_FILTER},apad[a0]"));
        chains.push(format!("[1:a:0]{AUDIO_NORMALIZE_FILTER},apad[a1]"));
        // amix halves each of its two inputs; volume=2 restores a plain sum
        // (works on ffmpeg builds that predate amix's `normalize` option).
        chains.push(
            "[a0][a1]amix=inputs=2:duration=longest:dropout_transition=0,volume=2[a]".to_string(),
        );
    } else {
        chains.push("[1:a:0]apad[a]".to_string());
    }

    let mut args = base_args();
    args.push("-i".to_string());
    args.push(path_string(video));
    args.push("-i".to_string());
    args.push(path_string(audio));
    args.push("-filter_complex".to_string());
    args.push(chains.join(";"));
    if plan.copy_video {
        push_args(&mut args, &["-map", "0:v:0", "-map", "[a]", "-c:v", "copy"]);
    } else {
        push_args(&mut args, &["-map", "[v]", "-map", "[a]"]);
        push_video_encode_args(&mut args);
    }
    push_audio_encode_args(&mut args);
    match plan.duration_seconds {
        Some(duration) => {
            args.push("-t".to_string());
            args.push(seconds_arg(duration));
        }
        None => args.push("-shortest".to_string()),
    }
    push_args(&mut args, &["-movflags", "+faststart"]);
    args.push(path_string(output));
    args
}

fn add_audio(
    ffmpeg: &Path,
    video: &Path,
    audio: &Path,
    mode: AudioMode,
    output: &Path,
) -> Result<(), String> {
    let video_info = probe(ffmpeg, video).map_err(|e| format!("Video: {}", e))?;
    let audio_info = probe(ffmpeg, audio).map_err(|e| format!("Audio: {}", e))?;
    let plan = plan_add_audio(&video_info, &audio_info, mode)?;

    let copied = run_ffmpeg(ffmpeg, &add_audio_args(video, audio, &plan, output));
    if copied.is_ok() || !plan.copy_video {
        return copied.map(|_| ());
    }

    // The codec is fine for MP4 but this particular stream could not be
    // copied (missing timestamps and the like): re-encode it instead.
    let reencode = AddAudioPlan {
        copy_video: false,
        ..plan
    };
    run_ffmpeg(ffmpeg, &add_audio_args(video, audio, &reencode, output)).map(|_| ())
}

fn add_audio_job(
    ffmpeg: &Path,
    video: &Path,
    audio: &Path,
    mode: AudioMode,
    output_dir: &Path,
    filename: Option<&str>,
) -> Result<PathBuf, String> {
    produce_output(output_dir, filename, "audio", "mp4", |output| {
        add_audio(ffmpeg, video, audio, mode, output)
    })
    .map(|(path, ())| path)
}

// ---------------------------------------------------------------------------
// Trim
// ---------------------------------------------------------------------------

fn validate_trim(
    start_seconds: f64,
    duration_seconds: Option<f64>,
    info: &MediaInfo,
) -> Result<(), String> {
    if !start_seconds.is_finite() || start_seconds < 0.0 {
        return Err("The trim start must be zero or greater.".to_string());
    }
    if duration_seconds.is_some_and(|d| !d.is_finite() || d <= 0.0) {
        return Err("The trim duration must be greater than zero.".to_string());
    }
    if info.video.is_none() {
        return Err("The input has no video stream.".to_string());
    }
    if let Some(total) = info.duration_seconds {
        if start_seconds >= total {
            return Err(format!(
                "The trim start ({}s) is past the end of the clip ({}s).",
                seconds_arg(start_seconds),
                seconds_arg(total)
            ));
        }
    }
    Ok(())
}

/// Re-encodes (rather than stream-copies) so the cut lands on the exact frame
/// instead of the nearest keyframe.
fn trim_args(
    input: &Path,
    start_seconds: f64,
    duration_seconds: Option<f64>,
    has_audio: bool,
    output: &Path,
) -> Vec<String> {
    let mut args = base_args();
    args.push("-ss".to_string());
    args.push(seconds_arg(start_seconds));
    args.push("-i".to_string());
    args.push(path_string(input));
    if let Some(duration) = duration_seconds {
        args.push("-t".to_string());
        args.push(seconds_arg(duration));
    }
    push_args(&mut args, &["-map", "0:v:0"]);
    if has_audio {
        push_args(&mut args, &["-map", "0:a:0"]);
    }
    push_args(&mut args, &["-vf", EVEN_SCALE_FILTER]);
    push_video_encode_args(&mut args);
    if has_audio {
        push_audio_encode_args(&mut args);
    }
    push_args(&mut args, &["-movflags", "+faststart"]);
    args.push(path_string(output));
    args
}

fn trim_clip(
    ffmpeg: &Path,
    input: &Path,
    start_seconds: f64,
    duration_seconds: Option<f64>,
    output: &Path,
) -> Result<(), String> {
    let info = probe(ffmpeg, input)?;
    validate_trim(start_seconds, duration_seconds, &info)?;
    run_ffmpeg(
        ffmpeg,
        &trim_args(
            input,
            start_seconds,
            duration_seconds,
            info.has_audio,
            output,
        ),
    )
    .map(|_| ())
}

fn trim_job(
    ffmpeg: &Path,
    input: &Path,
    start_seconds: f64,
    duration_seconds: Option<f64>,
    output_dir: &Path,
    filename: Option<&str>,
) -> Result<PathBuf, String> {
    produce_output(output_dir, filename, "trim", "mp4", |output| {
        trim_clip(ffmpeg, input, start_seconds, duration_seconds, output)
    })
    .map(|(path, ())| path)
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// The `ffmpeg_path` setting, if any. Settings that cannot be loaded simply
/// mean "not configured": the media tools do not depend on them otherwise.
async fn configured_ffmpeg_path(app_handle: &tauri::AppHandle, state: &AppState) -> Option<String> {
    get_settings_cached(app_handle, state)
        .await
        .ok()
        .and_then(|settings| settings.ffmpeg_path.clone())
}

/// What every processing command needs before it looks at its inputs.
struct MediaSession {
    ffmpeg: PathBuf,
    output_dir: PathBuf,
    work: TempWorkDir,
}

async fn start_session(
    app_handle: &tauri::AppHandle,
    state: &AppState,
    output_folder: Option<String>,
) -> Result<MediaSession, String> {
    let configured = configured_ffmpeg_path(app_handle, state).await;
    let ffmpeg = locate_ffmpeg(configured.as_deref()).ok_or(FFMPEG_NOT_FOUND)?;
    let output_dir = resolve_destination_folder(app_handle, output_folder)?;
    let work = TempWorkDir::new()?;

    Ok(MediaSession {
        ffmpeg,
        output_dir,
        work,
    })
}

async fn run_blocking<T: Send + 'static>(
    job: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(job)
        .await
        .map_err(|e| format!("Media task failed: {}", e))?
}

/// Whether ffmpeg is usable, where it is and which version. Never fails.
#[tauri::command]
pub async fn media_tools_status(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<MediaToolsStatus, String> {
    let configured = configured_ffmpeg_path(&app_handle, &state).await;

    let status = tauri::async_runtime::spawn_blocking(move || {
        ffmpeg_status(locate_ffmpeg(configured.as_deref()))
    })
    .await
    .unwrap_or(MediaToolsStatus {
        available: false,
        path: None,
        version: None,
    });

    Ok(status)
}

#[tauri::command]
pub async fn media_extract_frame(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    request: ExtractFrameRequest,
) -> Result<MediaFileResponse, String> {
    let selection = frame_selection(&request.position, request.time_seconds)?;
    let session = start_session(&app_handle, &state, request.output_folder).await?;
    let input = resolve_input(
        &app_handle,
        &state,
        &request.input,
        "Input",
        &session.work,
        0,
    )
    .await?;
    let filename = request.filename;

    let path = run_blocking(move || {
        // `session` (and its temp folder) lives until the job is done.
        extract_frame_job(
            &session.ffmpeg,
            &input,
            selection,
            &session.output_dir,
            filename.as_deref(),
        )
    })
    .await?;

    Ok(MediaFileResponse {
        path: path_string(&path),
    })
}

#[tauri::command]
pub async fn media_join(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    request: JoinRequest,
) -> Result<MediaJoinResponse, String> {
    if request.inputs.len() < 2 {
        return Err(JOIN_NEEDS_TWO_CLIPS.to_string());
    }
    let session = start_session(&app_handle, &state, request.output_folder).await?;

    let mut inputs = Vec::with_capacity(request.inputs.len());
    for (index, input) in request.inputs.iter().enumerate() {
        let label = format!("Clip {}", index + 1);
        inputs.push(resolve_input(&app_handle, &state, input, &label, &session.work, index).await?);
    }
    let filename = request.filename;

    let (path, duration_seconds) = run_blocking(move || {
        join_job(
            &session.ffmpeg,
            &inputs,
            &session.output_dir,
            filename.as_deref(),
        )
    })
    .await?;

    Ok(MediaJoinResponse {
        path: path_string(&path),
        duration_seconds,
    })
}

#[tauri::command]
pub async fn media_add_audio(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    request: AddAudioRequest,
) -> Result<MediaFileResponse, String> {
    let mode = parse_audio_mode(&request.mode)?;
    let session = start_session(&app_handle, &state, request.output_folder).await?;
    let video = resolve_input(
        &app_handle,
        &state,
        &request.video,
        "Video",
        &session.work,
        0,
    )
    .await?;
    let audio = resolve_input(
        &app_handle,
        &state,
        &request.audio,
        "Audio",
        &session.work,
        1,
    )
    .await?;
    let filename = request.filename;

    let path = run_blocking(move || {
        add_audio_job(
            &session.ffmpeg,
            &video,
            &audio,
            mode,
            &session.output_dir,
            filename.as_deref(),
        )
    })
    .await?;

    Ok(MediaFileResponse {
        path: path_string(&path),
    })
}

#[tauri::command]
pub async fn media_trim(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    request: TrimRequest,
) -> Result<MediaFileResponse, String> {
    let session = start_session(&app_handle, &state, request.output_folder).await?;
    let input = resolve_input(
        &app_handle,
        &state,
        &request.input,
        "Input",
        &session.work,
        0,
    )
    .await?;
    let (start_seconds, duration_seconds) = (request.start_seconds, request.duration_seconds);
    let filename = request.filename;

    let path = run_blocking(move || {
        trim_job(
            &session.ffmpeg,
            &input,
            start_seconds,
            duration_seconds,
            &session.output_dir,
            filename.as_deref(),
        )
    })
    .await?;

    Ok(MediaFileResponse {
        path: path_string(&path),
    })
}

/// Whether one media reference can still be used: an http(s) or `data:` URL
/// counts as present (it is not fetched), an absolute path must be an
/// existing regular file, and anything else (blank, relative, other schemes)
/// is absent.
fn media_file_exists(entry: &str) -> bool {
    match classify_input(entry) {
        Ok(InputSource::Http(_)) | Ok(InputSource::Data(_)) => true,
        Ok(InputSource::Local(path)) => fs::metadata(&path).is_ok_and(|m| m.is_file()),
        Err(_) => false,
    }
}

/// One flag per entry of `paths`, in the same order.
#[tauri::command]
pub async fn media_files_exist(paths: Vec<String>) -> Vec<bool> {
    paths.iter().map(|entry| media_file_exists(entry)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fs_utils::test_support::TestDir;
    use std::net::TcpListener;
    use std::sync::OnceLock;

    // -- fixtures: what `ffmpeg -hide_banner -i <file>` prints ---------------

    /// ffmpeg 9, H.264 + mono AAC.
    const PROBE_H264_AAC: &str = "\
Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'a.mp4':
  Metadata:
    major_brand     : isom
    minor_version   : 512
    compatible_brands: isomiso2avc1mp41
    encoder         : Lavf63.1.102
  Duration: 00:00:02.00, start: 0.000000, bitrate: 128 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 320x240 [SAR 1:1 DAR 4:3], 45 kb/s, 25 fps, 25 tbr, 12800 tbn (default)
    Metadata:
      handler_name    : VideoHandler
      encoder         : Lavc63.1.102 libx264
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, mono, fltp, 69 kb/s (default)
    Metadata:
      handler_name    : SoundHandler
At least one output file must be specified
";

    /// ffmpeg 9, video only, NTSC frame rate.
    const PROBE_NO_AUDIO_NTSC: &str = "\
Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'b.mp4':
  Metadata:
    major_brand     : isom
    minor_version   : 512
    compatible_brands: isomiso2avc1mp41
    encoder         : Lavf63.1.102
  Duration: 00:00:01.00, start: 0.000000, bitrate: 55 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 160x120 [SAR 1:1 DAR 4:3], 47 kb/s, 29.97 fps, 29.97 tbr, 30k tbn (default)
    Metadata:
      handler_name    : VideoHandler
      encoder         : Lavc63.1.102 libx264
At least one output file must be specified
";

    /// ffmpeg 9, MJPEG in AVI, "24 fps", commas inside the pixel format.
    const PROBE_MJPEG_24: &str = "\
Input #0, avi, from 'c.avi':
  Metadata:
    software        : Lavf63.1.102
  Duration: 00:00:01.00, start: 0.000000, bitrate: 1087 kb/s
  Stream #0:0: Video: mjpeg (Baseline) (MJPG / 0x47504A4D), yuvj444p(pc, bt470bg/unknown/unknown), 202x150 [SAR 1:1 DAR 101:75], 1081 kb/s, 24 fps, 24 tbr, 24 tbn
At least one output file must be specified
";

    /// ffmpeg 4.4 on a portrait phone recording: over an hour long, odd
    /// width, audio listed first, rotation reported twice (tag + side data).
    const PROBE_ROTATED_PHONE: &str = "\
Input #0, mov,mp4,m4a,3gp,3g2,mj2, from '/Users/me/Movies/IMG_0042.MOV':
  Metadata:
    major_brand     : qt  
    minor_version   : 0
    compatible_brands: qt  
    creation_time   : 2024-05-01T10:11:12.000000Z
    com.apple.quicktime.make: Apple
    com.apple.quicktime.model: iPhone 13
  Duration: 01:02:03.45, start: 0.000000, bitrate: 7663 kb/s
    Stream #0:0(und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp, 178 kb/s (default)
    Metadata:
      creation_time   : 2024-05-01T10:11:12.000000Z
      handler_name    : Core Media Audio
    Stream #0:1(und): Video: hevc (Main) (hvc1 / 0x31637668), yuv420p(tv, bt709), 853x480, 7469 kb/s, 29.98 fps, 29.97 tbr, 600 tbn, 600 tbc (default)
    Metadata:
      rotate          : 90
      creation_time   : 2024-05-01T10:11:12.000000Z
      handler_name    : Core Media Video
      encoder         : HEVC
    Side data:
      displaymatrix: rotation of -90.00 degrees
At least one output file must be specified
";

    /// ffmpeg 9 spelling of the rotation side data.
    const PROBE_ROTATED_NEW: &str = "\
Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'rot.mp4':
  Duration: 00:00:02.00, start: 0.000000, bitrate: 128 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 320x240 [SAR 1:1 DAR 4:3], 45 kb/s, 25 fps, 25 tbr, 12800 tbn (default)
    Metadata:
      handler_name    : VideoHandler
      encoder         : Lavc63.1.102 libx264
    Side data:
      Display Matrix: rotation of 90.00 degrees
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, mono, fltp, 69 kb/s (default)
    Metadata:
      handler_name    : SoundHandler
At least one output file must be specified
";

    /// Upside-down clip: rotated, but the frame size stays as it is.
    const PROBE_ROTATED_180: &str = "\
Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'flip.mp4':
  Duration: 00:00:04.50, start: 0.000000, bitrate: 900 kb/s
  Stream #0:0[0x1](und): Video: h264 (Main) (avc1 / 0x31637661), yuv420p(tv, bt709, progressive), 1280x720, 890 kb/s, 60 fps, 60 tbr, 15360 tbn (default)
    Side data:
      Display Matrix: rotation of -180.00 degrees
";

    /// Browser recording: no duration, no fps figure, only a bogus tbr.
    const PROBE_WEBM_NO_DURATION: &str = "\
Input #0, matroska,webm, from 'recording.webm':
  Metadata:
    encoder         : Chrome
  Duration: N/A, start: 0.000000, bitrate: N/A
  Stream #0:0(eng): Video: vp9 (Profile 0), yuv420p(tv), 1280x720, SAR 1:1 DAR 16:9, 1k tbr, 1k tbn (default)
    Metadata:
      DURATION        : 00:00:07.433000000
  Stream #0:1(eng): Audio: opus, 48000 Hz, mono, fltp (default)
";

    /// Audio file with embedded cover art (reported as a video stream).
    const PROBE_MP3_COVER_ART: &str = "\
Input #0, mp3, from 'song.mp3':
  Metadata:
    title           : Duration: of things
    encoder         : Lavf58.76.100
  Duration: 00:03:25.04, start: 0.025057, bitrate: 320 kb/s
  Stream #0:0: Audio: mp3, 44100 Hz, stereo, fltp, 320 kb/s
  Stream #0:1: Video: mjpeg (Baseline), yuvj420p(pc, bt470bg/unknown/unknown), 600x600 [SAR 72:72 DAR 1:1], 90k tbr, 90k tbn (attached pic)
    Metadata:
      comment         : Cover (front)
At least one output file must be specified
";

    const PROBE_UNREADABLE: &str = "\
[in#0 @ 0x9c500c000] Error opening input: Invalid data found when processing input
Error opening input file g.mp4.
Error opening input files: Invalid data found when processing input
";

    fn info(stderr: &str) -> MediaInfo {
        parse_probe_output(stderr).expect("probe output should parse")
    }

    fn video(codec: &str, width: u32, height: u32, fps: Option<f64>) -> Option<VideoInfo> {
        Some(VideoInfo {
            codec: codec.to_string(),
            width,
            height,
            fps,
        })
    }

    fn strs(args: &[String]) -> Vec<&str> {
        args.iter().map(String::as_str).collect()
    }

    // -- finding ffmpeg -----------------------------------------------------

    #[test]
    fn version_is_the_token_after_ffmpeg_version() {
        let cases = [
            (
                "ffmpeg version 9.0.2 Copyright (c) 2000-2026 the FFmpeg developers\nbuilt with Apple clang",
                Some("9.0.2"),
            ),
            (
                "ffmpeg version 4.4.2-0ubuntu0.22.04.1 Copyright (c) 2000-2021 the FFmpeg developers",
                Some("4.4.2-0ubuntu0.22.04.1"),
            ),
            (
                "ffmpeg version N-113007-g8d24a28d06-20231218 Copyright (c) 2000-2023\r\n",
                Some("N-113007-g8d24a28d06-20231218"),
            ),
            ("  ffmpeg version n6.1.1  ", Some("n6.1.1")),
            ("ffprobe version 6.0", None),
            ("ffmpeg version ", None),
            ("", None),
        ];
        for (output, expected) in cases {
            assert_eq!(
                parse_ffmpeg_version(output).as_deref(),
                expected,
                "{output:?}"
            );
        }
    }

    #[test]
    fn candidates_are_ordered_setting_then_path_then_well_known() {
        let root = std::env::temp_dir();
        let configured = root.join("custom").join(FFMPEG_EXECUTABLE);
        let path_var =
            std::env::join_paths([root.join("bin-a"), root.join("bin-b")]).expect("valid PATH");
        let well_known = [root.join("known")];

        let candidates = ffmpeg_candidates(
            Some(&format!("  \"{}\"  ", configured.display())),
            Some(path_var.as_os_str()),
            &well_known,
        );

        assert_eq!(
            candidates,
            vec![
                configured.clone(),
                // The setting may also name the folder that holds ffmpeg.
                configured.join(FFMPEG_EXECUTABLE),
                root.join("bin-a").join(FFMPEG_EXECUTABLE),
                root.join("bin-b").join(FFMPEG_EXECUTABLE),
                root.join("known").join(FFMPEG_EXECUTABLE),
            ]
        );
    }

    #[test]
    fn blank_or_relative_setting_is_ignored() {
        let well_known = [std::env::temp_dir().join("known")];
        let expected = vec![well_known[0].join(FFMPEG_EXECUTABLE)];

        for configured in [
            None,
            Some(""),
            Some("   "),
            Some("ffmpeg"),
            Some("bin/ffmpeg"),
        ] {
            assert_eq!(
                ffmpeg_candidates(configured, None, &well_known),
                expected,
                "{configured:?}"
            );
        }
    }

    #[test]
    fn first_usable_candidate_wins_and_missing_ffmpeg_is_none() {
        let candidates = || {
            vec![
                PathBuf::from("/a/ffmpeg"),
                PathBuf::from("/b/ffmpeg"),
                PathBuf::from("/c/ffmpeg"),
            ]
        };

        assert_eq!(
            first_usable(candidates(), |path| !path.starts_with("/a")),
            Some(PathBuf::from("/b/ffmpeg"))
        );
        assert_eq!(first_usable(candidates(), |_| false), None);
        assert_eq!(first_usable(Vec::new(), |_| true), None);
    }

    #[test]
    fn configured_folder_or_file_is_found_before_anything_else() {
        let dir = TestDir::new("media-locate");
        let fake = dir.path().join(FFMPEG_EXECUTABLE);
        fs::write(&fake, b"#!/bin/sh\n").unwrap();

        // Not executable yet (on unix), and a directory is never a match.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert!(!is_executable_file(&fake));
            fs::set_permissions(&fake, fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert!(is_executable_file(&fake));
        assert!(!is_executable_file(dir.path()));
        assert!(!is_executable_file(&dir.path().join("missing")));

        assert_eq!(locate_ffmpeg(fake.to_str()), Some(fake.clone()));
        assert_eq!(locate_ffmpeg(dir.path().to_str()), Some(fake));
    }

    #[test]
    fn status_without_ffmpeg_is_unavailable_and_camel_case() {
        let status = ffmpeg_status(None);
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            serde_json::json!({ "available": false, "path": null, "version": null })
        );

        // A path that cannot be run is reported, but not as available.
        let dir = TestDir::new("media-status");
        let broken = dir.path().join("not-ffmpeg");
        fs::write(&broken, b"not a program").unwrap();
        let status = ffmpeg_status(Some(broken.clone()));
        assert!(!status.available);
        assert_eq!(status.path, Some(path_string(&broken)));
        assert_eq!(status.version, None);
    }

    #[test]
    fn not_found_error_has_the_prefix_the_ui_matches_on() {
        assert_eq!(
            FFMPEG_NOT_FOUND,
            "FFMPEG_NOT_FOUND: ffmpeg was not found. Install ffmpeg or set its path in Settings."
        );
    }

    // -- requests and responses ----------------------------------------------

    #[test]
    fn requests_are_read_from_camel_case_json() {
        let request: ExtractFrameRequest = serde_json::from_value(serde_json::json!({
            "input": "/clips/a.mp4",
            "position": "last",
            "timeSeconds": 1.5,
            "outputFolder": "noder/frames",
            "filename": "still.png"
        }))
        .unwrap();
        assert_eq!(request.input, "/clips/a.mp4");
        assert_eq!(request.position, "last");
        assert_eq!(request.time_seconds, Some(1.5));
        assert_eq!(request.output_folder.as_deref(), Some("noder/frames"));
        assert_eq!(request.filename.as_deref(), Some("still.png"));

        let request: ExtractFrameRequest =
            serde_json::from_value(serde_json::json!({ "input": "/clips/a.mp4" })).unwrap();
        assert_eq!(request.position, "");
        assert!(request.time_seconds.is_none() && request.output_folder.is_none());

        let request: JoinRequest = serde_json::from_value(serde_json::json!({
            "inputs": ["/a.mp4", "https://x.example/b.mp4"],
            "outputFolder": null
        }))
        .unwrap();
        assert_eq!(request.inputs.len(), 2);
        assert!(request.output_folder.is_none() && request.filename.is_none());

        let request: AddAudioRequest = serde_json::from_value(serde_json::json!({
            "video": "/a.mp4", "audio": "/b.mp3", "mode": "mix", "outputFolder": "x"
        }))
        .unwrap();
        assert_eq!(
            (request.video.as_str(), request.audio.as_str()),
            ("/a.mp4", "/b.mp3")
        );
        assert_eq!(request.mode, "mix");
        assert_eq!(request.output_folder.as_deref(), Some("x"));

        let request: TrimRequest = serde_json::from_value(serde_json::json!({
            "input": "/a.mp4", "startSeconds": 0.5, "durationSeconds": 2
        }))
        .unwrap();
        assert_eq!(request.start_seconds, 0.5);
        assert_eq!(request.duration_seconds, Some(2.0));

        assert!(
            serde_json::from_value::<TrimRequest>(serde_json::json!({ "input": "/a.mp4" }))
                .is_err()
        );
    }

    #[test]
    fn responses_are_written_as_camel_case_json() {
        assert_eq!(
            serde_json::to_value(MediaJoinResponse {
                path: "/out/joined.mp4".to_string(),
                duration_seconds: 4.5,
            })
            .unwrap(),
            serde_json::json!({ "path": "/out/joined.mp4", "durationSeconds": 4.5 })
        );
        assert_eq!(
            serde_json::to_value(MediaFileResponse {
                path: "/out/frame.png".to_string(),
            })
            .unwrap(),
            serde_json::json!({ "path": "/out/frame.png" })
        );
        assert_eq!(
            serde_json::to_value(MediaToolsStatus {
                available: true,
                path: Some("/opt/homebrew/bin/ffmpeg".to_string()),
                version: Some("7.1".to_string()),
            })
            .unwrap(),
            serde_json::json!({
                "available": true, "path": "/opt/homebrew/bin/ffmpeg", "version": "7.1"
            })
        );
    }

    // -- probing ------------------------------------------------------------

    #[test]
    fn durations_parse_including_hours() {
        assert_eq!(parse_duration("00:00:02.00"), Some(2.0));
        assert_eq!(parse_duration(" 00:01:30.50 "), Some(90.5));
        assert_eq!(parse_duration("01:02:03.45"), Some(3723.45));
        assert_eq!(parse_duration("100:00:00.00"), Some(360_000.0));
        assert_eq!(parse_duration("N/A"), None);
        assert_eq!(parse_duration(""), None);
        assert_eq!(parse_duration("00:02.00"), None);
        assert_eq!(parse_duration("00:00:00:02"), None);
        assert_eq!(parse_duration("-1:00:00"), None);
    }

    #[test]
    fn resolution_tokens_are_recognised() {
        assert_eq!(
            parse_resolution(" 1920x1080 [SAR 1:1 DAR 16:9]"),
            Some((1920, 1080))
        );
        assert_eq!(parse_resolution("853x480"), Some((853, 480)));
        assert_eq!(parse_resolution(" h264 (High) (avc1 / 0x31637661)"), None);
        assert_eq!(parse_resolution("0x31637661)"), None);
        assert_eq!(parse_resolution("0x0"), None);
        assert_eq!(parse_resolution(" yuv420p(tv"), None);
        assert_eq!(parse_resolution(" 25 fps"), None);
        assert_eq!(parse_resolution(""), None);
    }

    #[test]
    fn frame_rates_parse_with_fractions_and_k_suffix() {
        assert_eq!(
            parse_frame_rate("h264, yuv420p, 320x240, 45 kb/s, 25 fps, 25 tbr"),
            Some(25.0)
        );
        assert_eq!(
            parse_frame_rate("h264, 160x120, 29.97 fps, 30 tbr, 30k tbn"),
            Some(29.97)
        );
        assert_eq!(
            parse_frame_rate("mjpeg, 202x150, 24 fps, 24 tbr, 24 tbn"),
            Some(24.0)
        );
        assert_eq!(
            parse_frame_rate("h264, 640x360, 1k fps, 1k tbr"),
            Some(1000.0)
        );
        // Without an fps figure, tbr is the best guess.
        assert_eq!(
            parse_frame_rate("vp9, 1280x720, 59.94 tbr, 1k tbn"),
            Some(59.94)
        );
        assert_eq!(
            parse_frame_rate("mjpeg, 600x600, 90k tbn (attached pic)"),
            None
        );
        assert_eq!(parse_rate_number("0"), None);
        assert_eq!(parse_rate_number("fast"), None);
    }

    #[test]
    fn probes_a_clip_with_video_and_audio() {
        assert_eq!(
            info(PROBE_H264_AAC),
            MediaInfo {
                duration_seconds: Some(2.0),
                video: video("h264", 320, 240, Some(25.0)),
                has_audio: true,
            }
        );
    }

    #[test]
    fn probes_a_clip_without_audio_at_29_97() {
        assert_eq!(
            info(PROBE_NO_AUDIO_NTSC),
            MediaInfo {
                duration_seconds: Some(1.0),
                video: video("h264", 160, 120, Some(29.97)),
                has_audio: false,
            }
        );
    }

    #[test]
    fn probes_24_fps_with_commas_inside_the_pixel_format() {
        assert_eq!(
            info(PROBE_MJPEG_24),
            MediaInfo {
                duration_seconds: Some(1.0),
                video: video("mjpeg", 202, 150, Some(24.0)),
                has_audio: false,
            }
        );
    }

    #[test]
    fn probes_a_rotated_odd_size_clip_longer_than_an_hour() {
        // 853x480 stored, shown rotated by 90 degrees: 480 wide, 853 high.
        // The rotation is reported twice and must only be applied once.
        assert_eq!(
            info(PROBE_ROTATED_PHONE),
            MediaInfo {
                duration_seconds: Some(3723.45),
                video: video("hevc", 480, 853, Some(29.98)),
                has_audio: true,
            }
        );
        assert_eq!(
            info(PROBE_ROTATED_NEW).video,
            video("h264", 240, 320, Some(25.0))
        );
        assert!(info(PROBE_ROTATED_NEW).has_audio);
        assert_eq!(
            info(PROBE_ROTATED_180).video,
            video("h264", 1280, 720, Some(60.0))
        );
        assert_eq!(info(PROBE_ROTATED_180).duration_seconds, Some(4.5));
    }

    #[test]
    fn rotation_lines_are_recognised_in_both_spellings() {
        assert_eq!(
            parse_rotation("      displaymatrix: rotation of -90.00 degrees"),
            Some(-90.0)
        );
        assert_eq!(
            parse_rotation("      Display Matrix: rotation of 90.00 degrees"),
            Some(90.0)
        );
        assert_eq!(parse_rotation("      rotate          : 270"), Some(270.0));
        assert_eq!(parse_rotation("      handler_name    : VideoHandler"), None);
        assert_eq!(parse_rotation("      encoder         : rotate"), None);

        for degrees in [90.0, -90.0, 270.0, -270.0, 450.0] {
            assert!(is_quarter_turn(degrees), "{degrees}");
        }
        for degrees in [0.0, 180.0, -180.0, 360.0, 45.0] {
            assert!(!is_quarter_turn(degrees), "{degrees}");
        }
    }

    #[test]
    fn probes_unknown_duration_and_tbr_only_streams() {
        // The stream-level "DURATION" tag is not the container duration.
        assert_eq!(
            info(PROBE_WEBM_NO_DURATION),
            MediaInfo {
                duration_seconds: None,
                video: video("vp9", 1280, 720, Some(1000.0)),
                has_audio: true,
            }
        );
    }

    #[test]
    fn cover_art_is_not_a_video_stream() {
        // Also: a metadata value that says "Duration:" is not the duration.
        assert_eq!(
            info(PROBE_MP3_COVER_ART),
            MediaInfo {
                duration_seconds: Some(205.04),
                video: None,
                has_audio: true,
            }
        );
    }

    #[test]
    fn unreadable_input_is_not_a_probe_result() {
        assert_eq!(parse_probe_output(PROBE_UNREADABLE), None);
        assert_eq!(parse_probe_output(""), None);
    }

    #[test]
    fn probe_passes_the_path_as_a_single_argument() {
        assert_eq!(
            probe_args(Path::new("/clips/my clip; rm -rf $HOME.mp4")),
            ["-hide_banner", "-i", "/clips/my clip; rm -rf $HOME.mp4"]
        );
    }

    #[test]
    fn frame_rate_argument_restores_ntsc_fractions() {
        let cases = [
            (Some(25.0), "25"),
            (Some(24.0), "24"),
            (Some(30.0), "30"),
            (Some(60.0), "60"),
            (Some(29.97), "30000/1001"),
            (Some(29.98), "30000/1001"),
            (Some(23.98), "24000/1001"),
            (Some(23.976), "24000/1001"),
            (Some(59.94), "60000/1001"),
            (Some(119.88), "120000/1001"),
            (Some(12.5), "12.5"),
            (Some(16.667), "16.667"),
            // Missing or absurd rates fall back to 30.
            (None, "30"),
            (Some(1000.0), "30"),
            (Some(0.0), "30"),
            (Some(f64::NAN), "30"),
        ];
        for (fps, expected) in cases {
            assert_eq!(frame_rate_arg(fps), expected, "{fps:?}");
        }
    }

    #[test]
    fn dimensions_are_rounded_down_to_even() {
        assert_eq!(even_dimension(1920), 1920);
        assert_eq!(even_dimension(853), 852);
        assert_eq!(even_dimension(3), 2);
        assert_eq!(even_dimension(1), 2);
        assert_eq!(even_dimension(0), 2);
    }

    // -- running ------------------------------------------------------------

    #[test]
    fn seconds_are_formatted_with_millisecond_precision() {
        assert_eq!(seconds_arg(0.0), "0.000");
        assert_eq!(seconds_arg(1.5), "1.500");
        assert_eq!(seconds_arg(3723.4567), "3723.457");
    }

    #[test]
    fn every_run_starts_with_the_common_options() {
        assert_eq!(base_args(), ["-y", "-hide_banner", "-nostdin"]);
    }

    #[test]
    fn tail_keeps_the_last_characters_on_a_boundary() {
        assert_eq!(tail_chars("hello", 10), "hello");
        assert_eq!(tail_chars("hello", 5), "hello");
        assert_eq!(tail_chars("hello world", 5), "world");
        assert_eq!(tail_chars("日本語テキスト", 3), "キスト");
        assert_eq!(tail_chars("abc", 0), "");
        assert_eq!(tail_chars("", 5), "");
    }

    #[test]
    fn failures_carry_the_end_of_stderr() {
        assert_eq!(
            ffmpeg_failure("  frame=1\nError opening input: No such file or directory\n\n"),
            "ffmpeg failed: frame=1\nError opening input: No such file or directory"
        );
        assert_eq!(
            ffmpeg_failure(""),
            "ffmpeg failed: it exited with an error and no output"
        );

        let long = format!("{}THE END", "x".repeat(5000));
        let message = ffmpeg_failure(&long);
        assert!(message.starts_with("ffmpeg failed: xxx"));
        assert!(message.ends_with("THE END"));
        assert_eq!(
            message.chars().count(),
            "ffmpeg failed: ".len() + STDERR_TAIL_CHARS
        );
    }

    #[test]
    fn a_program_that_cannot_start_is_reported() {
        let dir = TestDir::new("media-nostart");
        let missing = dir.path().join("no-such-ffmpeg");
        let error = run_ffmpeg(&missing, &base_args()).err().unwrap();
        assert!(error.starts_with("Failed to start ffmpeg ("), "{error}");
    }

    // -- inputs -------------------------------------------------------------

    #[test]
    fn inputs_are_classified_by_kind() {
        assert_eq!(
            classify_input("  https://cdn.example/a.mp4?x=1 "),
            Ok(InputSource::Http(
                "https://cdn.example/a.mp4?x=1".to_string()
            ))
        );
        assert_eq!(
            classify_input("HTTP://localhost:8188/view?filename=a.png"),
            Ok(InputSource::Http(
                "HTTP://localhost:8188/view?filename=a.png".to_string()
            ))
        );
        assert_eq!(
            classify_input("data:video/mp4;base64,AAAA"),
            Ok(InputSource::Data("data:video/mp4;base64,AAAA".to_string()))
        );
        assert!(matches!(
            classify_input("DATA:image/png;base64,AAAA"),
            Ok(InputSource::Data(_))
        ));

        let absolute = std::env::temp_dir().join("some clip.mp4");
        assert_eq!(
            classify_input(absolute.to_str().unwrap()),
            Ok(InputSource::Local(absolute))
        );
    }

    #[test]
    fn other_schemes_and_relative_paths_are_rejected() {
        for input in [
            "file:///etc/passwd",
            "ftp://example.com/a.mp4",
            "blob:http://localhost:1420/3f6c",
            "asset://localhost/Users/me/a.mp4",
            "concat:/a.mp4|/b.mp4",
            "javascript:alert(1)",
            "rtmp://example.com/live",
            "pipe:0",
        ] {
            let error = classify_input(input).unwrap_err();
            assert!(
                error.starts_with("Unsupported URL scheme \""),
                "{input}: {error}"
            );
        }

        for input in [
            "clips/a.mp4",
            "./a.mp4",
            "../a.mp4",
            "a.mp4",
            "~/a.mp4",
            "-i",
        ] {
            assert_eq!(
                classify_input(input).unwrap_err(),
                "Use an http(s) URL, a data: URL or an absolute file path.",
                "{input}"
            );
        }

        assert_eq!(classify_input("").unwrap_err(), "No input was given.");
        assert_eq!(classify_input("  \n").unwrap_err(), "No input was given.");
    }

    #[test]
    fn drive_letters_are_not_url_schemes() {
        assert_eq!(url_scheme(r"C:\clips\a.mp4"), None);
        assert_eq!(url_scheme("/clips/a:b.mp4"), None);
        assert_eq!(url_scheme("clips/a.mp4"), None);
        assert_eq!(url_scheme("file:///a.mp4"), Some("file"));
        assert_eq!(url_scheme("x-custom+v1.2:thing"), Some("x-custom+v1.2"));
    }

    #[test]
    fn local_inputs_must_be_existing_files() {
        let dir = TestDir::new("media-local");
        let file = dir.path().join("clip.mp4");
        fs::write(&file, b"x").unwrap();

        assert_eq!(validate_local_input(&file), Ok(file.clone()));
        assert_eq!(
            validate_local_input(&dir.path().join("missing.mp4")).unwrap_err(),
            format!(
                "File not found: {}",
                dir.path().join("missing.mp4").display()
            )
        );
        assert_eq!(
            validate_local_input(dir.path()).unwrap_err(),
            format!("Not a file: {}", dir.path().display())
        );
    }

    #[test]
    fn mime_types_map_to_extensions() {
        let cases = [
            ("video/mp4", "mp4"),
            ("VIDEO/MP4", "mp4"),
            ("video/webm", "webm"),
            ("video/quicktime", "mov"),
            ("video/x-matroska", "mkv"),
            ("image/png", "png"),
            ("image/jpeg", "jpg"),
            ("image/webp", "webp"),
            ("image/gif", "gif"),
            ("audio/mpeg", "mp3"),
            ("audio/wav", "wav"),
            ("audio/x-wav", "wav"),
            ("audio/ogg", "ogg"),
            ("audio/mp4", "m4a"),
            ("audio/aac", "aac"),
            ("audio/flac", "flac"),
            (" audio/mpeg ; charset=binary", "mp3"),
            ("application/octet-stream", "bin"),
            ("", "bin"),
        ];
        for (mime, expected) in cases {
            assert_eq!(extension_for_mime(mime), expected, "{mime}");
        }
    }

    #[test]
    fn data_urls_are_decoded_with_an_extension_from_the_mime_type() {
        assert_eq!(
            decode_data_url("data:video/mp4;base64,aGVsbG8="),
            Ok((b"hello".to_vec(), "mp4"))
        );
        assert_eq!(
            decode_data_url("data:audio/mpeg;name=a.mp3;BASE64,aGVsbG8="),
            Ok((b"hello".to_vec(), "mp3"))
        );
        assert_eq!(
            decode_data_url("data:;base64,aGVsbG8=\n"),
            Ok((b"hello".to_vec(), "bin"))
        );

        assert_eq!(
            decode_data_url("data:text/plain,hello").unwrap_err(),
            "Only base64-encoded data URLs are supported."
        );
        assert_eq!(
            decode_data_url("data:video/mp4;base64").unwrap_err(),
            "Invalid data URL: the data part is missing."
        );
        assert_eq!(
            decode_data_url("data:video/mp4;base64,").unwrap_err(),
            "The data URL is empty."
        );
        assert!(decode_data_url("data:video/mp4;base64,@@@not-base64@@@")
            .unwrap_err()
            .starts_with("Failed to decode data URL:"));
        assert_eq!(decode_data_url("nope").unwrap_err(), "Invalid data URL.");
    }

    #[test]
    fn url_extensions_ignore_queries_and_nonsense() {
        let cases = [
            ("https://cdn.example/out/clip.MP4?token=a.b", Some("mp4")),
            ("https://cdn.example/out/song.mp3#t=1", Some("mp3")),
            ("https://cdn.example/out/archive.tar.gz", Some("gz")),
            ("https://cdn.example/files/abc123", None),
            ("https://cdn.example/v1.2/files/abc123", None),
            ("https://cdn.example/a.verylongextension", None),
            ("https://cdn.example/", None),
            ("https://cdn.example", None),
            ("not a url", None),
        ];
        for (url, expected) in cases {
            assert_eq!(extension_from_url(url).as_deref(), expected, "{url}");
        }
    }

    #[test]
    fn temp_work_dir_is_unique_and_removed_on_drop() {
        let first = TempWorkDir::new().unwrap();
        let second = TempWorkDir::new().unwrap();
        assert_ne!(first.path, second.path);
        assert!(first.path.is_dir() && second.path.is_dir());

        let decoded = write_data_url_input("data:image/png;base64,aGVsbG8=", &first, 3).unwrap();
        assert_eq!(decoded, first.path.join("input-3.png"));
        assert_eq!(fs::read(&decoded).unwrap(), b"hello");
        assert!(write_data_url_input("data:image/png;base64,!!!", &first, 4).is_err());

        let (first_path, second_path) = (first.path.clone(), second.path.clone());
        drop(first);
        assert!(!first_path.exists());
        assert!(second_path.is_dir());

        // Also removed when the work fails part-way (here: a panic).
        let unwound = std::panic::catch_unwind(move || {
            let _work = second;
            panic!("boom");
        });
        assert!(unwound.is_err());
        assert!(!second_path.exists());
    }

    #[test]
    fn files_exist_reports_each_entry() {
        let dir = TestDir::new("media-exists");
        let file = dir.path().join("clip one.mp4");
        fs::write(&file, b"x").unwrap();
        let missing = dir.path().join("gone.mp4");

        let paths = vec![
            path_string(&file),
            path_string(&missing),
            path_string(dir.path()),
            String::new(),
            "   ".to_string(),
            "https://cdn.example/a.mp4".to_string(),
            "http://localhost:8188/view?filename=a.png".to_string(),
            "data:image/png;base64,AAAA".to_string(),
            "relative/clip.mp4".to_string(),
            "blob:http://localhost:1420/3f6c".to_string(),
            format!("  {}  ", file.display()),
        ];
        let flags = tauri::async_runtime::block_on(media_files_exist(paths));

        assert_eq!(
            flags,
            vec![true, false, false, false, false, true, true, true, false, false, true]
        );
        assert!(tauri::async_runtime::block_on(media_files_exist(Vec::new())).is_empty());
    }

    // -- downloads (against a throwaway local server, never the internet) ----

    /// Serves `response` to the first connection on a random local port.
    fn serve_once(response: Vec<u8>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").expect("local port");
        let address = listener.local_addr().unwrap();
        thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut request = Vec::new();
                let mut buffer = [0_u8; 2048];
                while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                    match stream.read(&mut buffer) {
                        Ok(0) | Err(_) => break,
                        Ok(read) => request.extend_from_slice(&buffer[..read]),
                    }
                }
                let _ = stream.write_all(&response);
                let _ = stream.flush();
            }
        });
        format!("http://{}", address)
    }

    fn http_response(status: &str, headers: &[&str], body: &[u8]) -> Vec<u8> {
        let mut response = format!("HTTP/1.1 {}\r\nConnection: close\r\n", status).into_bytes();
        for header in headers {
            response.extend_from_slice(format!("{}\r\n", header).as_bytes());
        }
        response.extend_from_slice(b"\r\n");
        response.extend_from_slice(body);
        response
    }

    fn download(url: &str, work: &TempWorkDir, max_bytes: u64) -> Result<PathBuf, String> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("test client");
        tauri::async_runtime::block_on(download_input(client.get(url), url, work, 0, max_bytes))
    }

    #[test]
    fn downloads_are_streamed_into_the_work_dir() {
        let work = TempWorkDir::new().unwrap();

        let base = serve_once(http_response(
            "200 OK",
            &["Content-Type: video/mp4", "Content-Length: 11"],
            b"video-bytes",
        ));
        let url = format!("{}/outputs/clip.MOV?sig=abc.def", base);
        let path = download(&url, &work, 1024).unwrap();
        assert_eq!(path, work.path.join("input-0.mov"));
        assert_eq!(fs::read(&path).unwrap(), b"video-bytes");

        // No extension in the URL: the content type decides.
        let base = serve_once(http_response(
            "200 OK",
            &["Content-Type: audio/mpeg", "Content-Length: 3"],
            b"mp3",
        ));
        let path = download(&format!("{}/files/abc123", base), &work, 1024).unwrap();
        assert_eq!(path, work.path.join("input-0.mp3"));
        assert_eq!(fs::read(&path).unwrap(), b"mp3");
    }

    #[test]
    fn failed_downloads_are_readable_errors() {
        let work = TempWorkDir::new().unwrap();

        let base = serve_once(http_response(
            "404 Not Found",
            &["Content-Length: 9"],
            b"not here!",
        ));
        assert_eq!(
            download(&format!("{}/a.mp4", base), &work, 1024).unwrap_err(),
            "Download failed: the server answered 404 Not Found."
        );

        let base = serve_once(http_response("500 Internal Server Error", &[], b""));
        assert_eq!(
            download(&format!("{}/a.mp4", base), &work, 1024).unwrap_err(),
            "Download failed: the server answered 500 Internal Server Error."
        );

        let base = serve_once(http_response("200 OK", &["Content-Length: 0"], b""));
        assert_eq!(
            download(&format!("{}/a.mp4", base), &work, 1024).unwrap_err(),
            "Download failed: the server sent an empty file."
        );

        // Nothing is listening on this port any more.
        let closed = {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            format!("http://{}/a.mp4", listener.local_addr().unwrap())
        };
        let error = download(&closed, &work, 1024).unwrap_err();
        assert!(error.starts_with("Download failed: "), "{error}");
        assert!(!error.contains("127.0.0.1"), "{error}");
    }

    #[test]
    fn downloads_over_the_size_limit_are_refused() {
        let work = TempWorkDir::new().unwrap();
        let body = vec![7_u8; 64];

        // Announced up front.
        let base = serve_once(http_response("200 OK", &["Content-Length: 64"], &body));
        let error = download(&format!("{}/a.mp4", base), &work, 10).unwrap_err();
        assert!(error.starts_with("Download is too large."), "{error}");

        // Not announced: caught while streaming.
        let base = serve_once(http_response("200 OK", &[], &body));
        let error = download(&format!("{}/a.mp4", base), &work, 10).unwrap_err();
        assert!(error.starts_with("Download is too large."), "{error}");

        // Exactly at the limit is fine.
        let base = serve_once(http_response("200 OK", &["Content-Length: 64"], &body));
        assert!(download(&format!("{}/a.mp4", base), &work, 64).is_ok());

        assert_eq!(
            too_large_error(MAX_INPUT_DOWNLOAD_BYTES),
            "Download is too large. The limit is 2.0 GB."
        );
    }

    // -- outputs ------------------------------------------------------------

    #[test]
    fn output_names_default_to_operation_and_timestamp() {
        assert_eq!(
            output_file_name(None, "join", "mp4", 1_700_000_000),
            "noder-join-1700000000.mp4"
        );
        assert_eq!(
            output_file_name(Some("   "), "frame", "png", 42),
            "noder-frame-42.png"
        );
    }

    #[test]
    fn requested_output_names_are_sanitised_and_get_the_right_extension() {
        let cases = [
            ("my clip", "mp4", "my clip.mp4"),
            ("clip.mp4", "mp4", "clip.mp4"),
            ("clip.MP4", "mp4", "clip.mp4"),
            ("clip.mov", "mp4", "clip.mp4"),
            ("frame.jpeg", "png", "frame.png"),
            ("take.2", "mp4", "take.2.mp4"),
            ("  spaced.png  ", "png", "spaced.png"),
            ("we?ird*na<me>.png", "png", "we_ird_na_me_.png"),
            ("../../etc/passwd", "png", "passwd.png"),
            ("ünïcode.mp4", "mp4", "_n_code.mp4"),
            ("???", "mp4", "___.mp4"),
            ("", "mp4", "noder-join-1.mp4"),
        ];
        for (requested, extension, expected) in cases {
            assert_eq!(
                output_file_name(Some(requested), "join", extension, 1),
                expected,
                "{requested}"
            );
        }
    }

    #[test]
    fn outputs_never_overwrite_and_failures_leave_nothing_behind() {
        let dir = TestDir::new("media-output");
        let out_dir = dir.path().join("made").join("on demand");
        let write = |text: &'static str| {
            move |path: &Path| fs::write(path, text).map_err(|e| e.to_string())
        };

        let (first, ()) =
            produce_output(&out_dir, Some("result"), "join", "mp4", write("one")).unwrap();
        let (second, ()) =
            produce_output(&out_dir, Some("result.mp4"), "join", "mp4", write("two")).unwrap();
        let (third, ()) =
            produce_output(&out_dir, Some("result.mov"), "join", "mp4", write("three")).unwrap();
        assert_eq!(first, out_dir.join("result.mp4"));
        assert_eq!(second, out_dir.join("result-1.mp4"));
        assert_eq!(third, out_dir.join("result-2.mp4"));
        assert_eq!(fs::read_to_string(&first).unwrap(), "one");
        assert_eq!(fs::read_to_string(&second).unwrap(), "two");
        assert_eq!(fs::read_to_string(&third).unwrap(), "three");

        // The job's own value is passed through.
        let (_, value) = produce_output(&out_dir, None, "trim", "mp4", |path| {
            fs::write(path, "x").map_err(|e| e.to_string())?;
            Ok(12.5)
        })
        .unwrap();
        assert_eq!(value, 12.5);
        let count_before = fs::read_dir(&out_dir).unwrap().count();
        assert_eq!(count_before, 4);

        // A failing job: its error is returned and the reserved file removed,
        // even if the job had started writing to it.
        let error = produce_output(&out_dir, Some("broken"), "join", "mp4", |path| {
            fs::write(path, "partial").unwrap();
            Err::<(), _>("ffmpeg failed: boom".to_string())
        })
        .unwrap_err();
        assert_eq!(error, "ffmpeg failed: boom");
        assert!(!out_dir.join("broken.mp4").exists());

        // A job that claims success without writing anything.
        let error = produce_output(&out_dir, Some("empty"), "join", "mp4", |_| Ok(())).unwrap_err();
        assert_eq!(error, "ffmpeg did not produce an output file.");
        assert!(!out_dir.join("empty.mp4").exists());

        assert_eq!(fs::read_dir(&out_dir).unwrap().count(), count_before);
    }

    // -- extract frame: arguments ---------------------------------------------

    #[test]
    fn frame_selection_prefers_the_time_over_the_position() {
        assert_eq!(frame_selection("first", None), Ok(FrameSelection::First));
        assert_eq!(frame_selection(" LAST ", None), Ok(FrameSelection::Last));
        assert_eq!(frame_selection("", None), Ok(FrameSelection::First));
        assert_eq!(
            frame_selection("last", Some(1.25)),
            Ok(FrameSelection::At(1.25))
        );
        assert_eq!(
            frame_selection("whatever", Some(0.0)),
            Ok(FrameSelection::At(0.0))
        );

        assert_eq!(
            frame_selection("middle", None).unwrap_err(),
            "Unknown frame position \"middle\". Use \"first\" or \"last\"."
        );
        for time in [-0.5, f64::NAN, f64::INFINITY] {
            assert_eq!(
                frame_selection("first", Some(time)).unwrap_err(),
                "The frame time must be zero or greater."
            );
        }
    }

    #[test]
    fn extract_frame_arguments() {
        let input = Path::new("/clips/in put.mp4");
        let output = Path::new("/out/frame.png");

        assert_eq!(
            strs(&extract_frame_args(input, FrameSelection::First, output)),
            [
                "-y",
                "-hide_banner",
                "-nostdin",
                "-i",
                "/clips/in put.mp4",
                "-map",
                "0:v:0",
                "-frames:v",
                "1",
                "-update",
                "1",
                "/out/frame.png",
            ]
        );
        assert_eq!(
            strs(&extract_frame_args(
                input,
                FrameSelection::At(12.3456),
                output
            )),
            [
                "-y",
                "-hide_banner",
                "-nostdin",
                "-ss",
                "12.346",
                "-i",
                "/clips/in put.mp4",
                "-map",
                "0:v:0",
                "-frames:v",
                "1",
                "-update",
                "1",
                "/out/frame.png",
            ]
        );
        // Last: start a second before the end and let every frame overwrite
        // the image, so no frame limit.
        assert_eq!(
            strs(&extract_frame_args(input, FrameSelection::Last, output)),
            [
                "-y",
                "-hide_banner",
                "-nostdin",
                "-sseof",
                "-1",
                "-i",
                "/clips/in put.mp4",
                "-map",
                "0:v:0",
                "-update",
                "1",
                "/out/frame.png",
            ]
        );
        assert_eq!(
            strs(&last_frame_fallback_args(input, output)),
            [
                "-y",
                "-hide_banner",
                "-nostdin",
                "-i",
                "/clips/in put.mp4",
                "-map",
                "0:v:0",
                "-update",
                "1",
                "/out/frame.png",
            ]
        );
    }

    // -- join: plan and arguments ---------------------------------------------

    fn clip_info(
        width: u32,
        height: u32,
        fps: f64,
        duration: Option<f64>,
        has_audio: bool,
    ) -> MediaInfo {
        MediaInfo {
            duration_seconds: duration,
            video: video("h264", width, height, Some(fps)),
            has_audio,
        }
    }

    #[test]
    fn join_plan_takes_size_and_rate_from_the_first_clip() {
        let plan = plan_join(&[
            clip_info(853, 481, 29.97, Some(2.0), true),
            clip_info(1920, 1080, 60.0, Some(1.5), false),
        ])
        .unwrap();

        assert_eq!(
            plan,
            JoinPlan {
                width: 852,
                height: 480,
                frame_rate: "30000/1001".to_string(),
                clips: vec![
                    JoinClip {
                        has_audio: true,
                        duration_seconds: Some(2.0)
                    },
                    JoinClip {
                        has_audio: false,
                        duration_seconds: Some(1.5)
                    },
                ],
            }
        );
        assert!(plan.has_audio());
    }

    #[test]
    fn join_plan_rejects_unusable_input_sets() {
        assert_eq!(plan_join(&[]).unwrap_err(), "Join needs at least two clips");
        assert_eq!(
            plan_join(&[clip_info(320, 240, 25.0, Some(1.0), true)]).unwrap_err(),
            "Join needs at least two clips"
        );
        assert_eq!(
            plan_join(&[
                clip_info(320, 240, 25.0, Some(1.0), true),
                info(PROBE_MP3_COVER_ART)
            ])
            .unwrap_err(),
            "Clip 2 has no video stream."
        );
        // Silence can only be generated for a clip whose length is known.
        assert_eq!(
            plan_join(&[
                clip_info(320, 240, 25.0, Some(1.0), true),
                clip_info(320, 240, 25.0, None, false),
            ])
            .unwrap_err(),
            "Could not determine the duration of clip 2."
        );
        // ... which does not matter when nothing has audio,
        assert!(plan_join(&[
            clip_info(320, 240, 25.0, None, false),
            clip_info(320, 240, 25.0, None, false),
        ])
        .is_ok());
        // ... or when the clip of unknown length brings its own audio.
        assert!(plan_join(&[
            clip_info(320, 240, 25.0, Some(1.0), false),
            clip_info(320, 240, 25.0, None, true),
        ])
        .is_ok());
    }

    const JOIN_VIDEO_1080P_NTSC: &str =
        "scale=1920:1080:force_original_aspect_ratio=decrease:out_range=tv,\
pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30000/1001,format=yuv420p,setpts=PTS-STARTPTS";
    const JOIN_AUDIO: &str =
        "aformat=sample_rates=48000:sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS";

    #[test]
    fn join_arguments_for_mixed_audio_and_silent_clips() {
        let plan = plan_join(&[
            clip_info(1921, 1081, 29.97, Some(5.0), true),
            clip_info(640, 360, 24.0, Some(1.5), false),
            clip_info(1080, 1920, 60.0, Some(3.25), true),
        ])
        .unwrap();
        let inputs = [
            PathBuf::from("/clips/a.mp4"),
            PathBuf::from("/tmp/noder-media-1/input-1.webm"),
            PathBuf::from("/clips/c d.mov"),
        ];

        let graph = format!(
            "[0:v:0]{v}[v0];[0:a:0]{a}[a0];\
             [1:v:0]{v}[v1];anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=1.500[a1];\
             [2:v:0]{v}[v2];[2:a:0]{a}[a2];\
             [v0][a0][v1][a1][v2][a2]concat=n=3:v=1:a=1[v][a]",
            v = JOIN_VIDEO_1080P_NTSC,
            a = JOIN_AUDIO,
        );
        assert_eq!(join_filter_graph(&plan), graph);

        assert_eq!(
            strs(&join_args(&inputs, &plan, Path::new("/out/joined.mp4"))),
            [
                "-y",
                "-hide_banner",
                "-nostdin",
                "-i",
                "/clips/a.mp4",
                "-i",
                "/tmp/noder-media-1/input-1.webm",
                "-i",
                "/clips/c d.mov",
                "-filter_complex",
                graph.as_str(),
                "-map",
                "[v]",
                "-map",
                "[a]",
                "-c:v",
                "libx264",
                "-preset",
                "fast",
                "-crf",
                "18",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-movflags",
                "+faststart",
                "/out/joined.mp4",
            ]
        );
    }

    #[test]
    fn join_arguments_without_any_audio_have_no_audio_track() {
        let plan = plan_join(&[
            clip_info(320, 240, 25.0, Some(2.0), false),
            clip_info(160, 120, 30.0, None, false),
        ])
        .unwrap();
        let inputs = [PathBuf::from("/clips/a.mp4"), PathBuf::from("/clips/b.mp4")];
        let video_chain = "scale=320:240:force_original_aspect_ratio=decrease:out_range=tv,\
pad=320:240:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=25,format=yuv420p,setpts=PTS-STARTPTS";
        let graph = format!(
            "[0:v:0]{video_chain}[v0];[1:v:0]{video_chain}[v1];[v0][v1]concat=n=2:v=1:a=0[v]"
        );

        assert_eq!(join_filter_graph(&plan), graph);
        assert_eq!(
            strs(&join_args(&inputs, &plan, Path::new("/out/joined.mp4"))),
            [
                "-y",
                "-hide_banner",
                "-nostdin",
                "-i",
                "/clips/a.mp4",
                "-i",
                "/clips/b.mp4",
                "-filter_complex",
                graph.as_str(),
                "-map",
                "[v]",
                "-c:v",
                "libx264",
                "-preset",
                "fast",
                "-crf",
                "18",
                "-pix_fmt",
                "yuv420p",
                "-movflags",
                "+faststart",
                "/out/joined.mp4",
            ]
        );
    }

    // -- add audio: plan and arguments ----------------------------------------

    fn audio_only(duration: f64) -> MediaInfo {
        MediaInfo {
            duration_seconds: Some(duration),
            video: None,
            has_audio: true,
        }
    }

    #[test]
    fn audio_modes_are_parsed() {
        assert_eq!(parse_audio_mode("replace"), Ok(AudioMode::Replace));
        assert_eq!(parse_audio_mode(" Mix "), Ok(AudioMode::Mix));
        assert_eq!(
            parse_audio_mode("duck").unwrap_err(),
            "Unknown audio mode \"duck\". Use \"replace\" or \"mix\"."
        );
        assert!(parse_audio_mode("").is_err());
    }

    #[test]
    fn add_audio_plan_follows_the_video() {
        let with_audio = clip_info(320, 240, 25.0, Some(2.0), true);
        let silent = clip_info(320, 240, 25.0, Some(2.0), false);
        let music = audio_only(30.0);

        let plan = |video: &MediaInfo, mode| plan_add_audio(video, &music, mode).unwrap();

        assert_eq!(
            plan(&with_audio, AudioMode::Replace),
            AddAudioPlan {
                mix_with_original: false,
                copy_video: true,
                duration_seconds: Some(2.0)
            }
        );
        assert_eq!(
            plan(&with_audio, AudioMode::Mix),
            AddAudioPlan {
                mix_with_original: true,
                copy_video: true,
                duration_seconds: Some(2.0)
            }
        );
        // Mixing into a silent video is a plain replace.
        assert_eq!(
            plan(&silent, AudioMode::Mix),
            plan(&silent, AudioMode::Replace)
        );
        assert!(!plan(&silent, AudioMode::Mix).mix_with_original);

        // Codecs MP4 cannot carry are re-encoded; unknown length is passed on.
        let mjpeg = info(PROBE_MJPEG_24);
        assert!(!plan(&mjpeg, AudioMode::Replace).copy_video);
        let webm = info(PROBE_WEBM_NO_DURATION);
        assert_eq!(
            plan(&webm, AudioMode::Mix),
            AddAudioPlan {
                mix_with_original: true,
                copy_video: false,
                duration_seconds: None
            }
        );
        assert!(plan(&info(PROBE_ROTATED_PHONE), AudioMode::Replace).copy_video);

        assert_eq!(
            plan_add_audio(&music, &music, AudioMode::Replace).unwrap_err(),
            "The video input has no video stream."
        );
        assert_eq!(
            plan_add_audio(&with_audio, &silent, AudioMode::Replace).unwrap_err(),
            "The audio input has no audio stream."
        );
    }

    #[test]
    fn add_audio_arguments_for_replace_copy_the_video() {
        let plan = AddAudioPlan {
            mix_with_original: false,
            copy_video: true,
            duration_seconds: Some(2.0),
        };
        assert_eq!(
            strs(&add_audio_args(
                Path::new("/clips/v.mp4"),
                Path::new("/clips/music.mp3"),
                &plan,
                Path::new("/out/o.mp4")
            )),
            [
                "-y",
                "-hide_banner",
                "-nostdin",
                "-i",
                "/clips/v.mp4",
                "-i",
                "/clips/music.mp3",
                "-filter_complex",
                "[1:a:0]apad[a]",
                "-map",
                "0:v:0",
                "-map",
                "[a]",
                "-c:v",
                "copy",
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-t",
                "2.000",
                "-movflags",
                "+faststart",
                "/out/o.mp4",
            ]
        );
    }

    #[test]
    fn add_audio_arguments_for_mix() {
        let plan = AddAudioPlan {
            mix_with_original: true,
            copy_video: true,
            duration_seconds: Some(7.25),
        };
        assert_eq!(
            strs(&add_audio_args(
                Path::new("/clips/v.mp4"),
                Path::new("/clips/music.mp3"),
                &plan,
                Path::new("/out/o.mp4")
            )),
            [
                "-y", "-hide_banner", "-nostdin",
                "-i", "/clips/v.mp4", "-i", "/clips/music.mp3",
                "-filter_complex",
                "[0:a:0]aformat=sample_rates=48000:sample_fmts=fltp:channel_layouts=stereo,apad[a0];\
                 [1:a:0]aformat=sample_rates=48000:sample_fmts=fltp:channel_layouts=stereo,apad[a1];\
                 [a0][a1]amix=inputs=2:duration=longest:dropout_transition=0,volume=2[a]",
                "-map", "0:v:0", "-map", "[a]",
                "-c:v", "copy",
                "-c:a", "aac", "-b:a", "192k",
                "-t", "7.250",
                "-movflags", "+faststart",
                "/out/o.mp4",
            ]
        );
    }

    #[test]
    fn add_audio_arguments_when_reencoding_a_clip_of_unknown_length() {
        let plan = AddAudioPlan {
            mix_with_original: false,
            copy_video: false,
            duration_seconds: None,
        };
        assert_eq!(
            strs(&add_audio_args(
                Path::new("/clips/v.webm"),
                Path::new("/clips/music.mp3"),
                &plan,
                Path::new("/out/o.mp4")
            )),
            [
                "-y",
                "-hide_banner",
                "-nostdin",
                "-i",
                "/clips/v.webm",
                "-i",
                "/clips/music.mp3",
                "-filter_complex",
                "[0:v:0]scale=trunc(iw/2)*2:trunc(ih/2)*2:out_range=tv[v];[1:a:0]apad[a]",
                "-map",
                "[v]",
                "-map",
                "[a]",
                "-c:v",
                "libx264",
                "-preset",
                "fast",
                "-crf",
                "18",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-shortest",
                "-movflags",
                "+faststart",
                "/out/o.mp4",
            ]
        );
    }

    // -- trim: validation and arguments ---------------------------------------

    #[test]
    fn trim_requests_are_validated() {
        let clip = clip_info(320, 240, 25.0, Some(2.0), true);

        assert_eq!(validate_trim(0.0, None, &clip), Ok(()));
        assert_eq!(validate_trim(1.999, Some(100.0), &clip), Ok(()));
        assert_eq!(
            validate_trim(50.0, Some(1.0), &info(PROBE_WEBM_NO_DURATION)),
            Ok(())
        );

        for start in [-0.1, f64::NAN, f64::NEG_INFINITY] {
            assert_eq!(
                validate_trim(start, None, &clip).unwrap_err(),
                "The trim start must be zero or greater."
            );
        }
        for duration in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            assert_eq!(
                validate_trim(0.0, Some(duration), &clip).unwrap_err(),
                "The trim duration must be greater than zero."
            );
        }
        assert_eq!(
            validate_trim(2.0, None, &clip).unwrap_err(),
            "The trim start (2.000s) is past the end of the clip (2.000s)."
        );
        assert_eq!(
            validate_trim(0.0, None, &audio_only(10.0)).unwrap_err(),
            "The input has no video stream."
        );
    }

    #[test]
    fn trim_arguments_reencode_for_frame_accuracy() {
        assert_eq!(
            strs(&trim_args(
                Path::new("/clips/in.mov"),
                1.5,
                Some(2.25),
                true,
                Path::new("/out/t.mp4")
            )),
            [
                "-y",
                "-hide_banner",
                "-nostdin",
                "-ss",
                "1.500",
                "-i",
                "/clips/in.mov",
                "-t",
                "2.250",
                "-map",
                "0:v:0",
                "-map",
                "0:a:0",
                "-vf",
                "scale=trunc(iw/2)*2:trunc(ih/2)*2:out_range=tv",
                "-c:v",
                "libx264",
                "-preset",
                "fast",
                "-crf",
                "18",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-movflags",
                "+faststart",
                "/out/t.mp4",
            ]
        );
        // To the end of a silent clip: no -t, no audio options.
        assert_eq!(
            strs(&trim_args(
                Path::new("/clips/in.mov"),
                0.0,
                None,
                false,
                Path::new("/out/t.mp4")
            )),
            [
                "-y",
                "-hide_banner",
                "-nostdin",
                "-ss",
                "0.000",
                "-i",
                "/clips/in.mov",
                "-map",
                "0:v:0",
                "-vf",
                "scale=trunc(iw/2)*2:trunc(ih/2)*2:out_range=tv",
                "-c:v",
                "libx264",
                "-preset",
                "fast",
                "-crf",
                "18",
                "-pix_fmt",
                "yuv420p",
                "-movflags",
                "+faststart",
                "/out/t.mp4",
            ]
        );
    }

    // =========================================================================
    // Integration tests against a real ffmpeg. They generate tiny synthetic
    // clips with lavfi and are skipped (not failed) when no usable ffmpeg is
    // installed.
    // =========================================================================

    /// The real ffmpeg, located the same way the app does it, provided it has
    /// the encoders the commands rely on. Prints a SKIPPED line otherwise.
    fn real_ffmpeg(test: &str) -> Option<PathBuf> {
        static FFMPEG: OnceLock<Option<PathBuf>> = OnceLock::new();
        let ffmpeg = FFMPEG.get_or_init(|| {
            // Lets the skip path be exercised on a machine that has ffmpeg.
            if std::env::var_os("NODER_TEST_WITHOUT_FFMPEG").is_some() {
                return None;
            }
            let ffmpeg = locate_ffmpeg(None)?;
            let args = ["-hide_banner".to_string(), "-encoders".to_string()];
            let output = run_process(&ffmpeg, &args, VERSION_TIMEOUT).ok()?;
            let encoders = String::from_utf8_lossy(&output.stdout).into_owned();
            let usable = output.success
                && ["libx264", " aac ", " png ", " mjpeg "]
                    .iter()
                    .all(|encoder| encoders.contains(encoder));
            usable.then_some(ffmpeg)
        });
        match ffmpeg {
            Some(path) => eprintln!("RAN {test} against {}", path.display()),
            None => eprintln!("SKIPPED {test}: no usable ffmpeg found"),
        }
        ffmpeg.clone()
    }

    /// Runs ffmpeg with the common options plus `args`, panicking on failure.
    fn ff(ffmpeg: &Path, args: &[&str]) -> ProcessOutput {
        let mut all = base_args();
        push_args(&mut all, args);
        run_ffmpeg(ffmpeg, &all).unwrap_or_else(|e| panic!("fixture command {args:?}: {e}"))
    }

    /// H.264 test pattern, optionally with a sine tone given as
    /// `(sample_rate, channels)`.
    fn make_clip(
        ffmpeg: &Path,
        path: &Path,
        size: &str,
        rate: &str,
        seconds: &str,
        audio: Option<(&str, &str)>,
    ) {
        let video = format!("testsrc=size={size}:rate={rate}:duration={seconds}");
        let out = path.to_str().unwrap();
        match audio {
            Some((sample_rate, channels)) => {
                let tone =
                    format!("sine=frequency=440:sample_rate={sample_rate}:duration={seconds}");
                ff(
                    ffmpeg,
                    &[
                        "-f",
                        "lavfi",
                        "-i",
                        &video,
                        "-f",
                        "lavfi",
                        "-i",
                        &tone,
                        "-c:v",
                        "libx264",
                        "-preset",
                        "ultrafast",
                        "-pix_fmt",
                        "yuv420p",
                        "-c:a",
                        "aac",
                        "-ac",
                        channels,
                        "-shortest",
                        out,
                    ],
                );
            }
            None => {
                ff(
                    ffmpeg,
                    &[
                        "-f",
                        "lavfi",
                        "-i",
                        &video,
                        "-c:v",
                        "libx264",
                        "-preset",
                        "ultrafast",
                        "-pix_fmt",
                        "yuv420p",
                        out,
                    ],
                );
            }
        }
    }

    /// One second of red followed by half a second of blue, 10 fps, a single
    /// keyframe at the start.
    fn make_red_then_blue(ffmpeg: &Path, path: &Path) {
        ff(
            ffmpeg,
            &[
                "-f",
                "lavfi",
                "-i",
                "color=c=red:size=64x48:rate=10:duration=1",
                "-f",
                "lavfi",
                "-i",
                "color=c=blue:size=64x48:rate=10:duration=0.5",
                "-filter_complex",
                "[0:v][1:v]concat=n=2:v=1:a=0[v]",
                "-map",
                "[v]",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-g",
                "600",
                "-pix_fmt",
                "yuv420p",
                path.to_str().unwrap(),
            ],
        );
    }

    fn make_tone(ffmpeg: &Path, path: &Path, seconds: &str) {
        let tone = format!("sine=frequency=880:sample_rate=44100:duration={seconds}");
        ff(
            ffmpeg,
            &["-f", "lavfi", "-i", &tone, path.to_str().unwrap()],
        );
    }

    fn make_silence(ffmpeg: &Path, path: &Path, seconds: &str) {
        ff(
            ffmpeg,
            &[
                "-f",
                "lavfi",
                "-i",
                "anullsrc=channel_layout=mono:sample_rate=44100",
                "-t",
                seconds,
                path.to_str().unwrap(),
            ],
        );
    }

    #[derive(Debug, PartialEq)]
    enum Colour {
        Red,
        Blue,
        Other(u8, u8, u8),
    }

    /// Colour of the top-left pixel of an image or of a clip's first frame.
    fn first_pixel(ffmpeg: &Path, media: &Path) -> Colour {
        let output = ff(
            ffmpeg,
            &[
                "-i",
                media.to_str().unwrap(),
                "-frames:v",
                "1",
                "-f",
                "rawvideo",
                "-pix_fmt",
                "rgb24",
                "-",
            ],
        );
        let (r, g, b) = (output.stdout[0], output.stdout[1], output.stdout[2]);
        if r > 180 && g < 90 && b < 90 {
            Colour::Red
        } else if b > 180 && r < 90 && g < 90 {
            Colour::Blue
        } else {
            Colour::Other(r, g, b)
        }
    }

    /// Mean volume of the first audio track in dB (silence is about -91).
    fn mean_volume(ffmpeg: &Path, media: &Path) -> f64 {
        let output = ff(
            ffmpeg,
            &[
                "-i",
                media.to_str().unwrap(),
                "-map",
                "0:a:0",
                "-af",
                "volumedetect",
                "-f",
                "null",
                "-",
            ],
        );
        let (_, after) = output
            .stderr
            .split_once("mean_volume:")
            .expect("volumedetect output");
        after.split_whitespace().next().unwrap().parse().unwrap()
    }

    fn assert_close(actual: Option<f64>, expected: f64, tolerance: f64) {
        let actual = actual.expect("duration should be known");
        assert!(
            (actual - expected).abs() <= tolerance,
            "expected about {expected}s, got {actual}s"
        );
    }

    fn is_png(path: &Path) -> bool {
        fs::read(path).is_ok_and(|bytes| bytes.starts_with(b"\x89PNG\r\n\x1a\n"))
    }

    fn file_names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = match fs::read_dir(dir) {
            Ok(entries) => entries
                .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                .collect(),
            Err(_) => Vec::new(),
        };
        names.sort();
        names
    }

    #[test]
    fn real_status_reports_path_and_version() {
        let Some(ffmpeg) = real_ffmpeg("real_status_reports_path_and_version") else {
            return;
        };

        let status = ffmpeg_status(Some(ffmpeg.clone()));
        assert!(status.available);
        assert_eq!(status.path, Some(path_string(&ffmpeg)));
        let version = status.version.expect("version should be parsed");
        assert!(!version.is_empty() && !version.contains(' '), "{version:?}");
    }

    #[test]
    fn real_probe_reads_generated_clips() {
        let Some(ffmpeg) = real_ffmpeg("real_probe_reads_generated_clips") else {
            return;
        };
        let dir = TestDir::new("media-it-probe");

        let with_audio = dir.path().join("with audio.mp4");
        make_clip(
            &ffmpeg,
            &with_audio,
            "320x240",
            "25",
            "2",
            Some(("44100", "1")),
        );
        let probed = probe(&ffmpeg, &with_audio).unwrap();
        assert_eq!(probed.video, video("h264", 320, 240, Some(25.0)));
        assert!(probed.has_audio);
        assert_close(probed.duration_seconds, 2.0, 0.1);

        let silent = dir.path().join("silent.mp4");
        make_clip(&ffmpeg, &silent, "160x120", "30000/1001", "1", None);
        let probed = probe(&ffmpeg, &silent).unwrap();
        assert_eq!(probed.video, video("h264", 160, 120, Some(29.97)));
        assert!(!probed.has_audio);
        assert_close(probed.duration_seconds, 1.0, 0.1);

        let tone = dir.path().join("tone.wav");
        make_tone(&ffmpeg, &tone, "1.5");
        let probed = probe(&ffmpeg, &tone).unwrap();
        assert_eq!(probed.video, None);
        assert!(probed.has_audio);
        assert_close(probed.duration_seconds, 1.5, 0.1);

        let garbage = dir.path().join("garbage.mp4");
        fs::write(&garbage, b"this is not a video").unwrap();
        let error = probe(&ffmpeg, &garbage).unwrap_err();
        assert!(error.starts_with("Could not read media file: "), "{error}");
        assert!(error.contains("Invalid data"), "{error}");
    }

    #[test]
    fn real_failures_and_timeouts_are_reported() {
        let Some(ffmpeg) = real_ffmpeg("real_failures_and_timeouts_are_reported") else {
            return;
        };
        let dir = TestDir::new("media-it-run");

        let mut args = base_args();
        push_args(
            &mut args,
            &[
                "-i",
                dir.path().join("missing.mp4").to_str().unwrap(),
                "-f",
                "null",
                "-",
            ],
        );
        let error = run_ffmpeg(&ffmpeg, &args).err().unwrap();
        assert!(error.starts_with("ffmpeg failed: "), "{error}");
        assert!(error.contains("No such file or directory"), "{error}");
        assert!(error.chars().count() <= "ffmpeg failed: ".len() + STDERR_TAIL_CHARS);

        // An endless encode is killed once the time limit passes.
        let mut args = base_args();
        push_args(
            &mut args,
            &[
                "-f",
                "lavfi",
                "-i",
                "testsrc=size=64x48:rate=25",
                "-f",
                "null",
                "-",
            ],
        );
        let started = Instant::now();
        let error = run_ffmpeg_with_timeout(&ffmpeg, &args, Duration::from_millis(400))
            .err()
            .unwrap();
        assert_eq!(error, "ffmpeg timed out");
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn real_extract_first_last_and_timed_frames() {
        let Some(ffmpeg) = real_ffmpeg("real_extract_first_last_and_timed_frames") else {
            return;
        };
        let dir = TestDir::new("media-it-frame");
        let out = dir.path().join("out");
        let clip = dir.path().join("red then blue.mp4");
        make_red_then_blue(&ffmpeg, &clip);

        let first = extract_frame_job(&ffmpeg, &clip, FrameSelection::First, &out, None).unwrap();
        assert!(is_png(&first));
        assert_eq!(first.parent(), Some(out.as_path()));
        let name = first.file_name().unwrap().to_str().unwrap();
        assert!(
            name.starts_with("noder-frame-") && name.ends_with(".png"),
            "{name}"
        );
        assert_eq!(first_pixel(&ffmpeg, &first), Colour::Red);

        let last = extract_frame_job(
            &ffmpeg,
            &clip,
            FrameSelection::Last,
            &out,
            Some("My Frame.jpg"),
        )
        .unwrap();
        assert_eq!(last, out.join("My Frame.png"));
        assert!(is_png(&last));
        assert_eq!(first_pixel(&ffmpeg, &last), Colour::Blue);

        // Same name again: a new file, the earlier one untouched.
        let at_half = extract_frame_job(
            &ffmpeg,
            &clip,
            FrameSelection::At(0.5),
            &out,
            Some("My Frame"),
        )
        .unwrap();
        assert_eq!(at_half, out.join("My Frame-1.png"));
        assert_eq!(first_pixel(&ffmpeg, &at_half), Colour::Red);
        assert_eq!(first_pixel(&ffmpeg, &last), Colour::Blue);

        let at_late =
            extract_frame_job(&ffmpeg, &clip, FrameSelection::At(1.2), &out, None).unwrap();
        assert_eq!(first_pixel(&ffmpeg, &at_late), Colour::Blue);

        // Past the end: an error, and no empty file is left behind.
        let before = file_names(&out);
        let error = extract_frame_job(&ffmpeg, &clip, FrameSelection::At(30.0), &out, Some("late"))
            .unwrap_err();
        assert_eq!(
            error,
            "No frame found at 30.000s. The clip is probably shorter than that."
        );
        assert_eq!(file_names(&out), before);
    }

    #[test]
    fn real_extract_last_frame_of_awkward_clips() {
        let Some(ffmpeg) = real_ffmpeg("real_extract_last_frame_of_awkward_clips") else {
            return;
        };
        let dir = TestDir::new("media-it-lastframe");
        let out = dir.path().join("out");

        // Shorter than the one second ffmpeg seeks back from the end.
        let short = dir.path().join("short.mp4");
        make_clip(&ffmpeg, &short, "64x48", "25", "0.4", None);
        let frame = extract_frame_job(&ffmpeg, &short, FrameSelection::Last, &out, None).unwrap();
        assert!(is_png(&frame));

        // Video ends two seconds before the audio does, so the last second of
        // the file has no video frame at all: the full-decode fallback kicks in.
        let red_blue = dir.path().join("rb.mp4");
        make_red_then_blue(&ffmpeg, &red_blue);
        let tone = dir.path().join("tone.wav");
        make_tone(&ffmpeg, &tone, "3.5");
        let long_audio = dir.path().join("long audio.mp4");
        ff(
            &ffmpeg,
            &[
                "-i",
                red_blue.to_str().unwrap(),
                "-i",
                tone.to_str().unwrap(),
                "-map",
                "0:v:0",
                "-map",
                "1:a:0",
                "-c:v",
                "copy",
                "-c:a",
                "aac",
                long_audio.to_str().unwrap(),
            ],
        );
        assert_close(
            probe(&ffmpeg, &long_audio).unwrap().duration_seconds,
            3.5,
            0.15,
        );
        let frame =
            extract_frame_job(&ffmpeg, &long_audio, FrameSelection::Last, &out, None).unwrap();
        assert_eq!(first_pixel(&ffmpeg, &frame), Colour::Blue);

        // An audio file has no frame to give.
        let before = file_names(&out);
        let error =
            extract_frame_job(&ffmpeg, &tone, FrameSelection::First, &out, None).unwrap_err();
        assert!(error.starts_with("ffmpeg failed: "), "{error}");
        assert!(extract_frame_job(&ffmpeg, &tone, FrameSelection::Last, &out, None).is_err());
        assert_eq!(file_names(&out), before);
    }

    #[test]
    fn real_join_of_mixed_clips() {
        let Some(ffmpeg) = real_ffmpeg("real_join_of_mixed_clips") else {
            return;
        };
        let dir = TestDir::new("media-it-join");
        let out = dir.path().join("out");

        // Different sizes, frame rates, codecs, pixel formats, audio layouts,
        // and two clips with no audio at all.
        let a = dir.path().join("a.mp4");
        make_clip(&ffmpeg, &a, "320x240", "25", "2", Some(("44100", "1")));
        let b = dir.path().join("b.mp4");
        make_clip(&ffmpeg, &b, "160x120", "30000/1001", "1", None);
        let c = dir.path().join("c.avi");
        ff(
            &ffmpeg,
            &[
                "-f",
                "lavfi",
                "-i",
                "testsrc=size=202x150:rate=24:duration=1",
                "-c:v",
                "mjpeg",
                "-pix_fmt",
                "yuvj444p",
                c.to_str().unwrap(),
            ],
        );
        let d = dir.path().join("d portrait.mp4");
        make_clip(&ffmpeg, &d, "240x320", "50", "1", Some(("48000", "2")));

        let inputs = [a.clone(), b.clone(), c.clone(), d.clone()];
        let (joined, duration) = join_job(&ffmpeg, &inputs, &out, Some("joined")).unwrap();

        assert_eq!(joined, out.join("joined.mp4"));
        assert!(fs::metadata(&joined).unwrap().len() > 0);
        let probed = probe(&ffmpeg, &joined).unwrap();
        assert_eq!(probed.video, video("h264", 320, 240, Some(25.0)));
        assert!(probed.has_audio);
        assert_close(probed.duration_seconds, 5.0, 0.3);
        assert_close(Some(duration), 5.0, 0.3);
        assert_eq!(Some(duration), probed.duration_seconds);
        // H.264 in limited-range yuv420p (one input was full-range MJPEG),
        // stereo AAC, and the index up front (+faststart).
        let description = run_process(&ffmpeg, &probe_args(&joined), PROBE_TIMEOUT)
            .unwrap()
            .stderr;
        assert!(description.contains(" yuv420p"), "{description}");
        assert!(!description.contains("yuvj420p"), "{description}");
        assert!(description.contains("Audio: aac"), "{description}");
        assert!(description.contains("48000 Hz, stereo"), "{description}");
        let bytes = fs::read(&joined).unwrap();
        let position = |tag: &[u8]| bytes.windows(4).position(|window| window == tag);
        assert!(position(b"moov").unwrap() < position(b"mdat").unwrap());
        // The silent clips really got silence, the others kept their tone.
        assert!(mean_volume(&ffmpeg, &joined) > -60.0);

        // Order matters: starting with the portrait clip gives portrait output.
        let (portrait_first, duration) =
            join_job(&ffmpeg, &[d.clone(), a.clone()], &out, Some("joined")).unwrap();
        assert_eq!(portrait_first, out.join("joined-1.mp4"));
        let probed = probe(&ffmpeg, &portrait_first).unwrap();
        assert_eq!(probed.video, video("h264", 240, 320, Some(50.0)));
        assert_close(Some(duration), 3.0, 0.3);
    }

    #[test]
    fn real_join_without_audio_and_with_odd_sizes() {
        let Some(ffmpeg) = real_ffmpeg("real_join_without_audio_and_with_odd_sizes") else {
            return;
        };
        let dir = TestDir::new("media-it-join-silent");
        let out = dir.path().join("out");

        // First clip has odd dimensions: the output is rounded down to even.
        let odd = dir.path().join("odd.avi");
        ff(
            &ffmpeg,
            &[
                "-f",
                "lavfi",
                "-i",
                "testsrc=size=201x151:rate=24:duration=1",
                "-c:v",
                "mjpeg",
                "-pix_fmt",
                "yuvj444p",
                odd.to_str().unwrap(),
            ],
        );
        assert_eq!(
            probe(&ffmpeg, &odd).unwrap().video,
            video("mjpeg", 201, 151, Some(24.0))
        );
        let b = dir.path().join("b.mp4");
        make_clip(&ffmpeg, &b, "160x120", "30000/1001", "1", None);

        let (joined, duration) = join_job(&ffmpeg, &[odd.clone(), b.clone()], &out, None).unwrap();
        let name = joined.file_name().unwrap().to_str().unwrap();
        assert!(
            name.starts_with("noder-join-") && name.ends_with(".mp4"),
            "{name}"
        );
        let probed = probe(&ffmpeg, &joined).unwrap();
        assert_eq!(probed.video, video("h264", 200, 150, Some(24.0)));
        assert!(
            !probed.has_audio,
            "no input had audio, so the output has none"
        );
        assert_close(Some(duration), 2.0, 0.2);

        // Errors leave no output behind.
        let before = file_names(&out);
        assert_eq!(
            join_job(&ffmpeg, &[b.clone()], &out, None).unwrap_err(),
            "Join needs at least two clips"
        );
        let tone = dir.path().join("tone.wav");
        make_tone(&ffmpeg, &tone, "1");
        assert_eq!(
            join_job(&ffmpeg, &[b.clone(), tone], &out, None).unwrap_err(),
            "Clip 2 has no video stream."
        );
        let garbage = dir.path().join("garbage.mp4");
        fs::write(&garbage, b"nope").unwrap();
        let error = join_job(&ffmpeg, &[garbage, b], &out, None).unwrap_err();
        assert!(
            error.starts_with("Clip 1: Could not read media file: "),
            "{error}"
        );
        assert_eq!(file_names(&out), before);
    }

    #[test]
    fn real_join_honours_rotation_of_the_first_clip() {
        let Some(ffmpeg) = real_ffmpeg("real_join_honours_rotation_of_the_first_clip") else {
            return;
        };
        let dir = TestDir::new("media-it-join-rotated");
        let out = dir.path().join("out");

        let landscape = dir.path().join("landscape.mp4");
        make_clip(&ffmpeg, &landscape, "320x240", "25", "1", None);
        let rotated = dir.path().join("rotated.mp4");
        let mut args = base_args();
        push_args(
            &mut args,
            &[
                "-display_rotation",
                "90",
                "-i",
                landscape.to_str().unwrap(),
                "-c",
                "copy",
                rotated.to_str().unwrap(),
            ],
        );
        if run_ffmpeg(&ffmpeg, &args).is_err() {
            eprintln!("SKIPPED rotation part: this ffmpeg has no -display_rotation");
            return;
        }

        // Stored 320x240, displayed 240x320.
        assert_eq!(
            probe(&ffmpeg, &rotated).unwrap().video,
            video("h264", 240, 320, Some(25.0))
        );

        let (joined, _) = join_job(&ffmpeg, &[rotated, landscape], &out, None).unwrap();
        let probed = probe(&ffmpeg, &joined).unwrap();
        assert_eq!(probed.video, video("h264", 240, 320, Some(25.0)));
        assert_close(probed.duration_seconds, 2.0, 0.2);
    }

    #[test]
    fn real_add_audio_replace_keeps_the_video_length() {
        let Some(ffmpeg) = real_ffmpeg("real_add_audio_replace_keeps_the_video_length") else {
            return;
        };
        let dir = TestDir::new("media-it-audio-replace");
        let out = dir.path().join("out");

        let clip = dir.path().join("clip.mp4");
        make_clip(&ffmpeg, &clip, "320x240", "25", "2", Some(("44100", "1")));
        let silent_clip = dir.path().join("silent.mp4");
        make_clip(&ffmpeg, &silent_clip, "160x120", "30", "1", None);
        let long_tone = dir.path().join("long.wav");
        make_tone(&ffmpeg, &long_tone, "4");
        let short_tone = dir.path().join("short.mp3");
        make_tone(&ffmpeg, &short_tone, "0.5");
        let silence = dir.path().join("silence.wav");
        make_silence(&ffmpeg, &silence, "3");

        // Audio longer than the video is cut.
        let cut =
            add_audio_job(&ffmpeg, &clip, &long_tone, AudioMode::Replace, &out, None).unwrap();
        let name = cut.file_name().unwrap().to_str().unwrap();
        assert!(
            name.starts_with("noder-audio-") && name.ends_with(".mp4"),
            "{name}"
        );
        let probed = probe(&ffmpeg, &cut).unwrap();
        assert_eq!(probed.video, video("h264", 320, 240, Some(25.0)));
        assert!(probed.has_audio);
        assert_close(probed.duration_seconds, 2.0, 0.1);

        // The video was stream-copied, not re-encoded: the copying command
        // works as is (no fallback involved) and the frames are untouched.
        let plan = plan_add_audio(
            &probe(&ffmpeg, &clip).unwrap(),
            &probe(&ffmpeg, &long_tone).unwrap(),
            AudioMode::Replace,
        )
        .unwrap();
        assert!(plan.copy_video);
        let direct = dir.path().join("direct.mp4");
        run_ffmpeg(&ffmpeg, &add_audio_args(&clip, &long_tone, &plan, &direct)).unwrap();
        let video_packets = |media: &Path| {
            ff(
                &ffmpeg,
                &[
                    "-i",
                    media.to_str().unwrap(),
                    "-map",
                    "0:v:0",
                    "-c",
                    "copy",
                    "-f",
                    "h264",
                    "-",
                ],
            )
            .stdout
        };
        assert!(!video_packets(&clip).is_empty());
        assert_eq!(video_packets(&cut), video_packets(&clip));
        assert_eq!(video_packets(&direct), video_packets(&clip));

        // Audio shorter than the video is padded with silence.
        let padded = add_audio_job(
            &ffmpeg,
            &clip,
            &short_tone,
            AudioMode::Replace,
            &out,
            Some("padded"),
        )
        .unwrap();
        assert_eq!(padded, out.join("padded.mp4"));
        assert_close(probe(&ffmpeg, &padded).unwrap().duration_seconds, 2.0, 0.1);

        // A video without audio gains a track.
        let gained = add_audio_job(
            &ffmpeg,
            &silent_clip,
            &long_tone,
            AudioMode::Replace,
            &out,
            None,
        )
        .unwrap();
        let probed = probe(&ffmpeg, &gained).unwrap();
        assert!(probed.has_audio);
        assert_close(probed.duration_seconds, 1.0, 0.1);
        assert!(mean_volume(&ffmpeg, &gained) > -60.0);

        // Replace really drops the original tone: replacing it with silence
        // leaves silence.
        let silenced =
            add_audio_job(&ffmpeg, &clip, &silence, AudioMode::Replace, &out, None).unwrap();
        assert!(mean_volume(&ffmpeg, &clip) > -60.0);
        assert!(mean_volume(&ffmpeg, &silenced) < -80.0);
        assert_close(
            probe(&ffmpeg, &silenced).unwrap().duration_seconds,
            2.0,
            0.1,
        );

        // Another video works as the audio source; a silent one does not.
        assert!(
            add_audio_job(&ffmpeg, &silent_clip, &clip, AudioMode::Replace, &out, None).is_ok()
        );
        let before = file_names(&out);
        assert_eq!(
            add_audio_job(&ffmpeg, &clip, &silent_clip, AudioMode::Replace, &out, None)
                .unwrap_err(),
            "The audio input has no audio stream."
        );
        assert_eq!(
            add_audio_job(
                &ffmpeg,
                &long_tone,
                &long_tone,
                AudioMode::Replace,
                &out,
                None
            )
            .unwrap_err(),
            "The video input has no video stream."
        );
        assert_eq!(file_names(&out), before);
    }

    #[test]
    fn real_add_audio_mix_keeps_the_original_track() {
        let Some(ffmpeg) = real_ffmpeg("real_add_audio_mix_keeps_the_original_track") else {
            return;
        };
        let dir = TestDir::new("media-it-audio-mix");
        let out = dir.path().join("out");

        let clip = dir.path().join("clip.mp4");
        // Stereo, like the mix itself, so levels can be compared like for like.
        make_clip(&ffmpeg, &clip, "320x240", "25", "2", Some(("44100", "2")));
        let silent_clip = dir.path().join("silent.mp4");
        make_clip(&ffmpeg, &silent_clip, "160x120", "30", "1", None);
        let silence = dir.path().join("silence.wav");
        make_silence(&ffmpeg, &silence, "5");
        let short_tone = dir.path().join("short.wav");
        make_tone(&ffmpeg, &short_tone, "0.5");

        // Mixing silence in keeps the clip's own tone at its original level
        // (replace, tested above, would leave silence).
        let mixed = add_audio_job(&ffmpeg, &clip, &silence, AudioMode::Mix, &out, None).unwrap();
        let probed = probe(&ffmpeg, &mixed).unwrap();
        assert_eq!(probed.video, video("h264", 320, 240, Some(25.0)));
        assert!(probed.has_audio);
        assert_close(probed.duration_seconds, 2.0, 0.1);
        let (original, after) = (mean_volume(&ffmpeg, &clip), mean_volume(&ffmpeg, &mixed));
        assert!(
            (original - after).abs() < 1.5,
            "{original} dB before, {after} dB after"
        );

        // Shorter new audio still gives the full video length.
        let short = add_audio_job(&ffmpeg, &clip, &short_tone, AudioMode::Mix, &out, None).unwrap();
        assert_close(probe(&ffmpeg, &short).unwrap().duration_seconds, 2.0, 0.1);

        // A video without audio: mix behaves like replace.
        let gained = add_audio_job(
            &ffmpeg,
            &silent_clip,
            &short_tone,
            AudioMode::Mix,
            &out,
            None,
        )
        .unwrap();
        let probed = probe(&ffmpeg, &gained).unwrap();
        assert!(probed.has_audio);
        assert_close(probed.duration_seconds, 1.0, 0.1);
    }

    #[test]
    fn real_add_audio_reencodes_video_mp4_cannot_carry() {
        let Some(ffmpeg) = real_ffmpeg("real_add_audio_reencodes_video_mp4_cannot_carry") else {
            return;
        };
        let dir = TestDir::new("media-it-audio-reencode");
        let out = dir.path().join("out");

        let mjpeg = dir.path().join("odd.avi");
        ff(
            &ffmpeg,
            &[
                "-f",
                "lavfi",
                "-i",
                "testsrc=size=201x151:rate=24:duration=1",
                "-c:v",
                "mjpeg",
                "-pix_fmt",
                "yuvj444p",
                mjpeg.to_str().unwrap(),
            ],
        );
        let tone = dir.path().join("tone.wav");
        make_tone(&ffmpeg, &tone, "3");

        let result = add_audio_job(&ffmpeg, &mjpeg, &tone, AudioMode::Replace, &out, None).unwrap();
        let probed = probe(&ffmpeg, &result).unwrap();
        assert_eq!(probed.video, video("h264", 200, 150, Some(24.0)));
        assert!(probed.has_audio);
        assert_close(probed.duration_seconds, 1.0, 0.1);
    }

    #[test]
    fn real_trim_is_frame_accurate() {
        let Some(ffmpeg) = real_ffmpeg("real_trim_is_frame_accurate") else {
            return;
        };
        let dir = TestDir::new("media-it-trim");
        let out = dir.path().join("out");

        let clip = dir.path().join("clip.mp4");
        make_clip(&ffmpeg, &clip, "320x240", "25", "2", Some(("44100", "1")));

        let middle = trim_job(&ffmpeg, &clip, 0.5, Some(1.0), &out, Some("middle.mov")).unwrap();
        assert_eq!(middle, out.join("middle.mp4"));
        let probed = probe(&ffmpeg, &middle).unwrap();
        assert_eq!(probed.video, video("h264", 320, 240, Some(25.0)));
        assert!(probed.has_audio);
        assert_close(probed.duration_seconds, 1.0, 0.1);

        // No duration: to the end. A duration past the end is simply capped.
        let tail = trim_job(&ffmpeg, &clip, 1.2, None, &out, None).unwrap();
        let name = tail.file_name().unwrap().to_str().unwrap();
        assert!(
            name.starts_with("noder-trim-") && name.ends_with(".mp4"),
            "{name}"
        );
        assert_close(probe(&ffmpeg, &tail).unwrap().duration_seconds, 0.8, 0.1);
        let capped = trim_job(&ffmpeg, &clip, 1.5, Some(60.0), &out, None).unwrap();
        assert_close(probe(&ffmpeg, &capped).unwrap().duration_seconds, 0.5, 0.1);

        // The clip's only keyframe is at 0 (red); cutting at 1.0s must start
        // on the first blue frame, which a keyframe copy could not do.
        let red_blue = dir.path().join("rb.mp4");
        make_red_then_blue(&ffmpeg, &red_blue);
        assert_eq!(first_pixel(&ffmpeg, &red_blue), Colour::Red);
        let blue = trim_job(&ffmpeg, &red_blue, 1.0, None, &out, None).unwrap();
        assert_eq!(first_pixel(&ffmpeg, &blue), Colour::Blue);
        let probed = probe(&ffmpeg, &blue).unwrap();
        assert!(!probed.has_audio);
        assert_close(probed.duration_seconds, 0.5, 0.1);
        let still_red = trim_job(&ffmpeg, &red_blue, 0.9, Some(0.1), &out, None).unwrap();
        assert_eq!(first_pixel(&ffmpeg, &still_red), Colour::Red);

        // Odd frame sizes are rounded down so H.264 accepts them.
        let odd = dir.path().join("odd.avi");
        ff(
            &ffmpeg,
            &[
                "-f",
                "lavfi",
                "-i",
                "testsrc=size=201x151:rate=24:duration=1",
                "-c:v",
                "mjpeg",
                "-pix_fmt",
                "yuvj444p",
                odd.to_str().unwrap(),
            ],
        );
        let even = trim_job(&ffmpeg, &odd, 0.25, Some(0.5), &out, None).unwrap();
        let probed = probe(&ffmpeg, &even).unwrap();
        assert_eq!(probed.video, video("h264", 200, 150, Some(24.0)));
        assert_close(probed.duration_seconds, 0.5, 0.1);

        // Invalid requests leave nothing behind.
        let before = file_names(&out);
        assert_eq!(
            trim_job(&ffmpeg, &clip, 5.0, None, &out, None).unwrap_err(),
            "The trim start (5.000s) is past the end of the clip (2.000s)."
        );
        assert_eq!(
            trim_job(&ffmpeg, &clip, 0.0, Some(0.0), &out, None).unwrap_err(),
            "The trim duration must be greater than zero."
        );
        assert_eq!(file_names(&out), before);
    }

    #[test]
    fn real_data_url_input_runs_through_ffmpeg() {
        let Some(ffmpeg) = real_ffmpeg("real_data_url_input_runs_through_ffmpeg") else {
            return;
        };
        let dir = TestDir::new("media-it-dataurl");
        let out = dir.path().join("out");
        let clip = dir.path().join("rb.mp4");
        make_red_then_blue(&ffmpeg, &clip);

        // The way the frontend hands over an in-memory clip.
        let data_url = format!(
            "data:video/mp4;base64,{}",
            general_purpose::STANDARD.encode(fs::read(&clip).unwrap())
        );
        let work = TempWorkDir::new().unwrap();
        let work_path = work.path.clone();
        let input = write_data_url_input(&data_url, &work, 0).unwrap();
        assert_eq!(input, work_path.join("input-0.mp4"));

        let frame = extract_frame_job(&ffmpeg, &input, FrameSelection::Last, &out, None).unwrap();
        assert_eq!(first_pixel(&ffmpeg, &frame), Colour::Blue);

        // The temp copy goes away with the work dir; the result stays.
        drop(work);
        assert!(!work_path.exists());
        assert!(is_png(&frame));
    }
}
