use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::Command;

use reqwest::header::USER_AGENT;
use sha2::{Digest, Sha256};
use tauri::Manager;

use crate::path_utils::{sanitize_component, sanitize_filename};

const MAX_UPDATE_MANIFEST_BYTES: u64 = 1024 * 1024;

const UPDATE_DIR_NAME: &str = "noder-updates";

/// Waits for the app to quit, then puts the new bundle in its place. The old
/// one is kept until the new one has opened and comes back if anything fails.
/// Arguments: pid, new bundle, installed bundle, command that opens a bundle.
#[cfg(target_os = "macos")]
const MACOS_SWAP_SCRIPT: &str = r#"
pid=$1; source=$2; target=$3; launch=$4
backup="$target.previous"

while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done
rm -rf "$backup"
if [ ! -e "$backup" ] && mv "$target" "$backup"; then
  if mv "$source" "$target" && "$launch" "$target"; then
    rm -rf "$backup"
    exit 0
  fi
  rm -rf "$target"
  mv "$backup" "$target"
fi
"$launch" "$target"
exit 1
"#;

/// The same for the Windows executable. Paths come in through the environment,
/// so nothing in them can be read as code.
#[cfg(target_os = "windows")]
const WINDOWS_SWAP_SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
$source = $env:NODER_UPDATE_SOURCE
$target = $env:NODER_UPDATE_TARGET
$backup = "$target.previous"

while (Get-Process -Id $env:NODER_UPDATE_PID -ErrorAction SilentlyContinue) { Start-Sleep -Milliseconds 200 }
try {
  if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Force }
  Move-Item -LiteralPath $target -Destination $backup
  try {
    Move-Item -LiteralPath $source -Destination $target
    Start-Process -FilePath $target
  } catch {
    if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Force }
    Move-Item -LiteralPath $backup -Destination $target
    throw
  }
} catch {
  Start-Process -FilePath $target
  exit 1
}
Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue
"#;

/// A signed app only accepts an update signed by the same publisher. Exit code
/// 3 means it was not.
#[cfg(target_os = "windows")]
const WINDOWS_SIGNER_SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
$current = Get-AuthenticodeSignature -LiteralPath $env:NODER_UPDATE_TARGET
if ($current.Status -ne 'Valid') { exit 0 }
$new = Get-AuthenticodeSignature -LiteralPath $env:NODER_UPDATE_SOURCE
if ($new.Status -ne 'Valid' -or $new.SignerCertificate.Subject -ne $current.SignerCertificate.Subject) { exit 3 }
exit 0
"#;

#[cfg(target_os = "windows")]
fn powershell(script: &str, source: &Path, target: &Path) -> Command {
    let mut command = Command::new("powershell");
    command
        .args([
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script,
        ])
        .env("NODER_UPDATE_PID", std::process::id().to_string())
        .env("NODER_UPDATE_SOURCE", source)
        .env("NODER_UPDATE_TARGET", target);
    command
}

/// The update to install, which must be one that `download_update` stored.
fn resolve_update(updates_dir: &Path, update_path: &str) -> Result<PathBuf, String> {
    let update = Path::new(update_path)
        .canonicalize()
        .map_err(|_| "Update file not found.".to_string())?;
    let inside = updates_dir
        .canonicalize()
        .is_ok_and(|dir| update != dir && update.starts_with(dir));
    if !inside {
        return Err("The update is not in the updates folder.".to_string());
    }
    Ok(update)
}

/// The Apple developer team in the output of `codesign -dv`.
#[cfg(target_os = "macos")]
fn parse_team_identifier(details: &str) -> Option<String> {
    details
        .lines()
        .find_map(|line| line.strip_prefix("TeamIdentifier="))
        .map(str::trim)
        .filter(|team| !team.is_empty() && team.chars().all(|c| c.is_ascii_alphanumeric()))
        .map(str::to_string)
}

#[cfg(target_os = "macos")]
fn signing_team(bundle: &Path) -> Option<String> {
    let output = Command::new("/usr/bin/codesign")
        .args(["-dv", "--verbose=2"])
        .arg(bundle)
        .output()
        .ok()?;
    // codesign writes the details to stderr.
    parse_team_identifier(&String::from_utf8_lossy(&output.stderr))
}

/// Checks that a bundle is intact and signed by `team` as the app `identifier`.
#[cfg(target_os = "macos")]
fn verify_bundle_signature(bundle: &Path, identifier: &str, team: &str) -> Result<(), String> {
    let requirement = format!(
        "=anchor apple generic and identifier \"{}\" and certificate leaf[subject.OU] = \"{}\"",
        identifier, team
    );
    let output = Command::new("/usr/bin/codesign")
        .args(["--verify", "--deep", "--strict", "-R", &requirement])
        .arg(bundle)
        .output()
        .map_err(|e| format!("Failed to check the update's signature: {}", e))?;
    if output.status.success() {
        return Ok(());
    }
    Err(format!(
        "The update is not signed by the publisher of this app, so it was not installed. {}",
        String::from_utf8_lossy(&output.stderr).trim()
    ))
}

#[tauri::command]
pub async fn fetch_github_release(repo: String) -> Result<serde_json::Value, String> {
    let url = format!("https://api.github.com/repos/{}/releases/latest", repo);
    let client = reqwest::Client::new();

    let response = client
        .get(&url)
        .header(USER_AGENT, "noder-updater")
        .send()
        .await
        .map_err(|e| format!("Failed to fetch release: {}", e))?;

    let status = response.status();
    let body = response.text().await.map_err(|e| e.to_string())?;

    if !status.is_success() {
        return Err(format!("GitHub API error ({}): {}", status, body));
    }

    let json: serde_json::Value =
        serde_json::from_str(&body).map_err(|e| format!("Failed to parse release: {}", e))?;

    Ok(json)
}

#[tauri::command]
pub async fn fetch_update_manifest(url: String) -> Result<String, String> {
    let client = reqwest::Client::new();
    let response = client
        .get(&url)
        .header(USER_AGENT, "noder-updater")
        .send()
        .await
        .map_err(|e| format!("Failed to fetch checksum manifest: {}", e))?;

    let status = response.status();
    if !status.is_success() {
        let error_text = response.text().await.unwrap_or_default();
        return Err(format!(
            "Checksum manifest download failed ({}): {}",
            status, error_text
        ));
    }

    if response.content_length().unwrap_or(0) > MAX_UPDATE_MANIFEST_BYTES {
        return Err("Checksum manifest is too large.".to_string());
    }

    let body = response
        .text()
        .await
        .map_err(|e| format!("Failed to read checksum manifest: {}", e))?;

    if body.len() as u64 > MAX_UPDATE_MANIFEST_BYTES {
        return Err("Checksum manifest is too large.".to_string());
    }

    Ok(body)
}

#[tauri::command]
pub async fn download_update(
    app_handle: tauri::AppHandle,
    url: String,
    file_name: Option<String>,
    dir_name: Option<String>,
) -> Result<String, String> {
    let client = reqwest::Client::new();
    let response = client
        .get(&url)
        .header(USER_AGENT, "noder-updater")
        .send()
        .await
        .map_err(|e| format!("Failed to download update: {}", e))?;

    let status = response.status();
    if !status.is_success() {
        let error_text = response.text().await.unwrap_or_default();
        return Err(format!("Download failed ({}): {}", status, error_text));
    }

    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("Failed to read update bytes: {}", e))?;

    let app_data_dir = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {}", e))?;
    let update_dir = dir_name.unwrap_or_else(|| UPDATE_DIR_NAME.to_string());
    let safe_dir = sanitize_component(&update_dir, false, UPDATE_DIR_NAME);
    let updates_dir = app_data_dir.join(safe_dir);

    if !updates_dir.exists() {
        fs::create_dir_all(&updates_dir)
            .map_err(|e| format!("Failed to create update folder: {}", e))?;
    }

    let raw_name = file_name.unwrap_or_else(|| {
        url.split('/')
            .last()
            .filter(|name| !name.is_empty())
            .unwrap_or("update.bin")
            .to_string()
    });
    let safe_name = sanitize_filename(&raw_name);
    let file_path = updates_dir.join(safe_name);

    fs::write(&file_path, &bytes).map_err(|e| format!("Failed to write update file: {}", e))?;

    Ok(file_path.to_string_lossy().to_string())
}

fn normalize_sha256(value: &str) -> Option<String> {
    let normalized = value.trim().to_ascii_lowercase();
    if normalized.len() == 64 && normalized.chars().all(|ch| ch.is_ascii_hexdigit()) {
        Some(normalized)
    } else {
        None
    }
}

fn calculate_sha256(file_path: &Path) -> Result<String, io::Error> {
    let mut file = fs::File::open(file_path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];

    loop {
        let bytes_read = file.read(&mut buffer)?;
        if bytes_read == 0 {
            break;
        }
        hasher.update(&buffer[..bytes_read]);
    }

    Ok(format!("{:x}", hasher.finalize()))
}

#[tauri::command]
pub fn verify_update_sha256(file_path: String, expected_sha256: String) -> Result<(), String> {
    let expected = normalize_sha256(&expected_sha256).ok_or_else(|| {
        "Expected SHA-256 checksum must be 64 hexadecimal characters.".to_string()
    })?;

    let update_file = Path::new(&file_path);
    if !update_file.exists() {
        return Err("Update file not found.".to_string());
    }

    let actual = calculate_sha256(update_file)
        .map_err(|e| format!("Failed to calculate update checksum: {}", e))?;
    if actual != expected {
        return Err("Update checksum mismatch.".to_string());
    }

    Ok(())
}

#[tauri::command]
pub fn apply_update(app: tauri::AppHandle, update_path: String) -> Result<(), String> {
    if cfg!(debug_assertions) {
        return Err("Auto-update is disabled in dev builds.".to_string());
    }

    let updates_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {}", e))?
        .join(UPDATE_DIR_NAME);
    let update = resolve_update(&updates_dir, &update_path)?;
    let current_exe = std::env::current_exe().map_err(|e| e.to_string())?;

    #[cfg(target_os = "windows")]
    {
        let signer = powershell(WINDOWS_SIGNER_SCRIPT, &update, &current_exe)
            .status()
            .map_err(|e| format!("Failed to check the update's signature: {}", e))?;
        if !signer.success() {
            return Err(
                "The update is not signed by the publisher of this app, so it was not installed."
                    .to_string(),
            );
        }
        powershell(WINDOWS_SWAP_SCRIPT, &update, &current_exe)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    #[cfg(target_os = "macos")]
    {
        let app_bundle = current_exe
            .parent()
            .and_then(|p| p.parent())
            .and_then(|p| p.parent())
            .ok_or("Could not determine app bundle path")?;
        let team = signing_team(app_bundle).ok_or(
            "This copy of noder is not signed by a developer, so an update cannot be verified. \
             Download the new version from the releases page instead.",
        )?;
        verify_bundle_signature(&update, &app.config().identifier, &team)?;

        Command::new("/bin/bash")
            .args(["-c", MACOS_SWAP_SCRIPT, "noder-update"])
            .arg(std::process::id().to_string())
            .arg(&update)
            .arg(app_bundle)
            .arg("/usr/bin/open")
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        return Err("Auto-update is not supported on this platform.".to_string());
    }

    app.exit(0);
    Ok(())
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub fn extract_app_zip(zip_path: String) -> Result<String, String> {
    let zip_file = Path::new(&zip_path);
    let parent = zip_file.parent().ok_or("Invalid zip path")?;

    // Unpacking over an earlier download would mix the files of two versions.
    let app_path = parent.join("noder.app");
    if app_path.exists() {
        fs::remove_dir_all(&app_path)
            .map_err(|e| format!("Failed to remove an earlier update: {}", e))?;
    }

    let status = Command::new("ditto")
        .args(["-xk", &zip_path, &parent.to_string_lossy()])
        .status()
        .map_err(|e| e.to_string())?;

    if !status.success() {
        return Err("Failed to extract update".to_string());
    }

    if !app_path.exists() {
        return Err("Extracted app not found.".to_string());
    }

    fs::remove_file(zip_file).ok();

    Ok(app_path.to_string_lossy().to_string())
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub fn extract_app_zip(_zip_path: String) -> Result<String, String> {
    Err("This command is only available on macOS".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn write_temp_update(contents: &[u8]) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be after epoch")
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "noder-update-sha256-test-{}-{}.bin",
            std::process::id(),
            nonce
        ));
        fs::write(&path, contents).expect("temp update should be written");
        path
    }

    #[test]
    fn verify_update_sha256_accepts_matching_digest() {
        let path = write_temp_update(b"hello");

        let result = verify_update_sha256(
            path.to_string_lossy().to_string(),
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824".to_string(),
        );

        fs::remove_file(path).ok();
        assert!(result.is_ok());
    }

    #[test]
    fn verify_update_sha256_rejects_mismatched_digest() {
        let path = write_temp_update(b"hello");

        let result = verify_update_sha256(path.to_string_lossy().to_string(), "0".repeat(64));

        fs::remove_file(path).ok();
        assert_eq!(result.unwrap_err(), "Update checksum mismatch.");
    }

    #[test]
    fn verify_update_sha256_rejects_invalid_digest() {
        let path = write_temp_update(b"hello");

        let result =
            verify_update_sha256(path.to_string_lossy().to_string(), "not-a-sha".to_string());

        fs::remove_file(path).ok();
        assert_eq!(
            result.unwrap_err(),
            "Expected SHA-256 checksum must be 64 hexadecimal characters."
        );
    }

    /// An empty folder of its own for a test.
    fn temp_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("noder-update-{}-{}", name, std::process::id()));
        fs::remove_dir_all(&dir).ok();
        fs::create_dir_all(&dir).expect("temp dir should be created");
        dir
    }

    #[test]
    fn only_downloaded_updates_can_be_installed() {
        let root = temp_dir("resolve");
        let updates = root.join(UPDATE_DIR_NAME);
        fs::create_dir_all(&updates).unwrap();
        fs::write(updates.join("noder.exe"), "new").unwrap();
        fs::write(root.join("other.exe"), "other").unwrap();
        let resolve = |path: PathBuf| resolve_update(&updates, &path.to_string_lossy());

        assert!(resolve(updates.join("noder.exe")).is_ok());
        assert!(resolve(updates.join("missing.exe")).is_err());
        assert!(resolve(root.join("other.exe")).is_err());
        assert!(resolve(updates.join("..").join("other.exe")).is_err());
        assert!(resolve(updates.clone()).is_err());
        fs::remove_dir_all(root).ok();
    }

    #[cfg(target_os = "macos")]
    mod macos {
        use super::*;

        fn bundle(path: &Path, contents: &str) {
            fs::create_dir_all(path).unwrap();
            fs::write(path.join("version"), contents).unwrap();
        }

        fn swap(source: &Path, target: &Path, launch: &str) -> bool {
            // A process that has already ended, like the app that is quitting.
            let mut finished = Command::new("/usr/bin/true").spawn().unwrap();
            finished.wait().unwrap();
            Command::new("/bin/bash")
                .args(["-c", MACOS_SWAP_SCRIPT, "noder-update"])
                .arg(finished.id().to_string())
                .args([source, target])
                .arg(launch)
                .status()
                .unwrap()
                .success()
        }

        fn version(path: &Path) -> String {
            fs::read_to_string(path.join("version")).unwrap()
        }

        #[test]
        fn swap_replaces_the_app_and_removes_the_backup() {
            // Quotes and spaces in a path must not break the script.
            let dir = temp_dir("swap it's $(ok)");
            let (new, app) = (dir.join("new.app"), dir.join("noder.app"));
            bundle(&new, "new");
            bundle(&app, "old");
            // Left behind by an update that was interrupted.
            bundle(&dir.join("noder.app.previous"), "older");

            assert!(swap(&new, &app, "/usr/bin/true"));
            assert_eq!(version(&app), "new");
            assert!(!dir.join("noder.app.previous").exists());
            fs::remove_dir_all(dir).ok();
        }

        #[test]
        fn swap_restores_the_app_when_the_update_cannot_be_moved_or_opened() {
            let dir = temp_dir("restore");
            let (new, app) = (dir.join("new.app"), dir.join("noder.app"));
            bundle(&app, "old");

            assert!(!swap(&new, &app, "/usr/bin/true"));
            assert_eq!(version(&app), "old");

            bundle(&new, "new");
            assert!(!swap(&new, &app, "/usr/bin/false"));
            assert_eq!(version(&app), "old");
            assert!(!dir.join("noder.app.previous").exists());
            fs::remove_dir_all(dir).ok();
        }

        #[test]
        fn reads_the_team_from_codesign_output() {
            let signed =
                "Executable=/a/noder\nIdentifier=com.oshtz.noder\nTeamIdentifier=AB12CD34EF\n";
            assert_eq!(parse_team_identifier(signed).as_deref(), Some("AB12CD34EF"));
            assert_eq!(parse_team_identifier("TeamIdentifier=not set\n"), None);
            assert_eq!(
                parse_team_identifier("code object is not signed at all"),
                None
            );
        }

        #[test]
        fn rejects_a_bundle_without_a_developer_signature() {
            let dir = temp_dir("signature");
            let app = dir.join("noder.app");
            let macos = app.join("Contents/MacOS");
            fs::create_dir_all(&macos).unwrap();
            fs::copy("/usr/bin/true", macos.join("noder")).unwrap();
            fs::write(
                app.join("Contents/Info.plist"),
                "<plist version=\"1.0\"><dict><key>CFBundleExecutable</key><string>noder</string>\
                 <key>CFBundleIdentifier</key><string>com.oshtz.noder</string></dict></plist>",
            )
            .unwrap();
            let ad_hoc = Command::new("/usr/bin/codesign")
                .args(["--force", "--sign", "-"])
                .arg(&app)
                .status()
                .unwrap();
            assert!(ad_hoc.success());

            assert_eq!(signing_team(&app), None);
            assert!(verify_bundle_signature(&app, "com.oshtz.noder", "AB12CD34EF").is_err());
            fs::remove_dir_all(dir).ok();
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn swap_replaces_the_executable_and_restores_it_on_failure() {
        let dir = temp_dir("swap it's");
        let (new, app) = (dir.join("new.cmd"), dir.join("noder.cmd"));
        fs::write(&app, "@rem old").unwrap();
        let swap = || {
            // A process that has already ended, like the app that is quitting.
            let mut finished = Command::new("cmd").args(["/C", "exit"]).spawn().unwrap();
            finished.wait().unwrap();
            powershell(WINDOWS_SWAP_SCRIPT, &new, &app)
                .env("NODER_UPDATE_PID", finished.id().to_string())
                .status()
                .unwrap()
                .success()
        };

        assert!(!swap(), "there is no update to move in");
        assert_eq!(fs::read_to_string(&app).unwrap(), "@rem old");

        fs::write(&new, "@rem new").unwrap();
        assert!(swap());
        assert_eq!(fs::read_to_string(&app).unwrap(), "@rem new");
        fs::remove_dir_all(dir).ok();
    }
}
