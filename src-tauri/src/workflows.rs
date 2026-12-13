use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tauri::Manager;

use crate::fs_utils::{is_temp_file, write_atomic};
use crate::path_utils::sanitize_workflow_id;

/// Prefix of the error returned when a save or rename would clobber another
/// workflow. The frontend matches on it.
pub const WORKFLOW_EXISTS_PREFIX: &str = "WORKFLOW_EXISTS:";

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub struct Workflow {
    pub name: String,
    pub id: String,
    pub data: serde_json::Value,
}

const VERSION_LIMIT: usize = 30;
static VERSION_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowVersion {
    version_id: String,
    saved_at: i64,
    node_count: usize,
    edge_count: usize,
}

// The on-disk envelope owns the index. Publishing a new workflow and its
// history is one atomic write, and a rename carries the index with it.
#[derive(Serialize, Deserialize)]
struct StoredWorkflow {
    #[serde(flatten)]
    workflow: Workflow,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    versions: Vec<WorkflowVersion>,
}

impl Workflow {
    // Older releases renamed only the outer envelope. Never let the stale
    // document identity send subsequent saves back to the old workflow.
    fn align_identity(&mut self) {
        for (key, value) in [("id", &self.id), ("name", &self.name)] {
            if let Some(field) = self.data.get_mut(key) {
                *field = value.clone().into();
            }
            if let Some(field) = self
                .data
                .get_mut("metadata")
                .and_then(|meta| meta.get_mut(key))
            {
                *field = value.clone().into();
            }
        }
    }
}

fn workflow_path(dir: &Path, safe_id: &str) -> PathBuf {
    dir.join(format!("{}.json", safe_id))
}

fn workflow_exists_error(name: &str) -> String {
    format!(
        "{} A workflow named \"{}\" already exists.",
        WORKFLOW_EXISTS_PREFIX, name
    )
}

fn read_workflow_file(path: &Path) -> Result<StoredWorkflow, String> {
    let content = fs::read_to_string(path).map_err(|e| e.to_string())?;
    let mut stored: StoredWorkflow = serde_json::from_str(&content).map_err(|e| e.to_string())?;
    stored.workflow.align_identity();
    Ok(stored)
}

fn write_workflow_file(path: &Path, workflow: &impl Serialize) -> Result<(), String> {
    let json = serde_json::to_string_pretty(workflow).map_err(|e| e.to_string())?;
    write_atomic(path, json.as_bytes()).map_err(|e| format!("Failed to write workflow: {}", e))
}

fn version_path(dir: &Path, version_id: &str) -> Result<PathBuf, String> {
    if version_id.is_empty() || !version_id.bytes().all(|b| b.is_ascii_digit() || b == b'-') {
        return Err("Invalid workflow version".to_string());
    }
    Ok(dir.join(".versions").join(format!("{version_id}.json")))
}

// Avoid cloning entire documents (which can include inline media) just to
// ignore timestamps, pan and zoom.
fn same_content(a: &serde_json::Value, b: &serde_json::Value) -> bool {
    fn content(data: &serde_json::Value) -> impl Iterator<Item = (&String, &serde_json::Value)> {
        data.as_object()
            .into_iter()
            .flatten()
            .filter(|(k, _)| !matches!(k.as_str(), "viewport" | "metadata"))
    }
    fn metadata(data: &serde_json::Value) -> serde_json::Value {
        let mut meta = data["metadata"].clone();
        if let Some(fields) = meta.as_object_mut() {
            fields.remove("updatedAt");
            fields.remove("createdAt");
        }
        meta
    }
    if !a.is_object() || !b.is_object() {
        return a == b;
    }
    content(a).eq(content(b)) && metadata(a) == metadata(b)
}

fn archive(dir: &Path, file_path: &Path, workflow: &Workflow) -> Result<WorkflowVersion, String> {
    let saved_at = workflow.data["metadata"]["updatedAt"]
        .as_str()
        .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
        .map(|time| time.timestamp_millis())
        .or_else(|| {
            fs::metadata(file_path)
                .and_then(|m| m.modified())
                .ok()
                .map(|time| DateTime::<Utc>::from(time).timestamp_millis())
        })
        .unwrap_or_else(|| Utc::now().timestamp_millis());
    let version_id = format!(
        "{}-{}-{}",
        Utc::now().timestamp_micros(),
        std::process::id(),
        VERSION_COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    // Store only the old document, never its index of earlier snapshots.
    write_workflow_file(&version_path(dir, &version_id)?, workflow)?;
    Ok(WorkflowVersion {
        version_id,
        saved_at,
        node_count: workflow.data["nodes"].as_array().map_or(0, Vec::len),
        edge_count: workflow.data["edges"].as_array().map_or(0, Vec::len),
    })
}

fn remove_version(dir: &Path, version: &WorkflowVersion) {
    if let Ok(path) = version_path(dir, &version.version_id) {
        if let Err(error) = fs::remove_file(path) {
            eprintln!("Could not remove old workflow version: {error}");
        }
    }
}

/// True when both paths exist and name the same file on disk. This is how two
/// ids that differ only by letter case are recognised as one workflow on a
/// case-insensitive filesystem (the macOS and Windows default).
fn is_same_file(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        match (fs::metadata(a), fs::metadata(b)) {
            (Ok(meta_a), Ok(meta_b)) => {
                meta_a.dev() == meta_b.dev() && meta_a.ino() == meta_b.ino()
            }
            _ => false,
        }
    }
    #[cfg(not(unix))]
    {
        match (fs::canonicalize(a), fs::canonicalize(b)) {
            (Ok(path_a), Ok(path_b)) => path_a == path_b,
            _ => false,
        }
    }
}

pub fn save_workflow_in(
    dir: &Path,
    name: &str,
    data: serde_json::Value,
    overwrite: Option<bool>,
) -> Result<(), String> {
    let trimmed_name = name.trim();
    if trimmed_name.is_empty() {
        return Err("Workflow name cannot be empty".to_string());
    }

    fs::create_dir_all(dir).map_err(|e| e.to_string())?;

    let safe_id = sanitize_workflow_id(trimmed_name);
    let file_path = workflow_path(dir, &safe_id);

    let exists = file_path.try_exists().map_err(|e| e.to_string())?;
    if overwrite == Some(false) && exists {
        return Err(workflow_exists_error(trimmed_name));
    }

    let mut workflow = Workflow {
        name: trimmed_name.to_string(),
        id: safe_id,
        data,
    };
    workflow.align_identity();
    let mut versions = Vec::new();
    let mut archived = false;
    if exists {
        let previous = read_workflow_file(&file_path)?;
        versions = previous.versions;
        if !same_content(&previous.workflow.data, &workflow.data) {
            versions.insert(0, archive(dir, &file_path, &previous.workflow)?);
            archived = true;
        }
    }
    // Never prune the old history until the new document has committed.
    let expired = versions.split_off(versions.len().min(VERSION_LIMIT));
    let stored = StoredWorkflow { workflow, versions };
    if let Err(error) = write_workflow_file(&file_path, &stored) {
        if archived {
            remove_version(dir, &stored.versions[0]);
        }
        return Err(error);
    }
    for version in expired {
        remove_version(dir, &version);
    }
    Ok(())
}

/// Lists every readable workflow, sorted by name. A file that cannot be read
/// or parsed is skipped with a warning instead of failing the whole listing.
pub fn list_workflows_in(dir: &Path) -> Result<Vec<Workflow>, String> {
    if !dir.exists() {
        return Ok(vec![]);
    }

    let mut workflows = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let path = match entry {
            Ok(entry) => entry.path(),
            Err(e) => {
                eprintln!("Skipping unreadable workflow directory entry: {}", e);
                continue;
            }
        };

        if is_temp_file(&path)
            || path.extension().and_then(|ext| ext.to_str()) != Some("json")
            || path.is_dir()
        {
            continue;
        }

        match read_workflow_file(&path) {
            Ok(stored) => workflows.push(stored.workflow),
            Err(e) => eprintln!("Skipping unreadable workflow {}: {}", path.display(), e),
        }
    }

    workflows.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(workflows)
}

fn read_saved(dir: &Path, id: &str) -> Result<StoredWorkflow, String> {
    let safe_id = sanitize_workflow_id(id.trim());
    read_workflow_file(&workflow_path(dir, &safe_id))
}

pub fn load_workflow_in(dir: &Path, id: &str) -> Result<Workflow, String> {
    Ok(read_saved(dir, id)?.workflow)
}

fn load_workflow_version_in(dir: &Path, id: &str, version_id: &str) -> Result<Workflow, String> {
    let stored = read_saved(dir, id)?;
    if !stored.versions.iter().any(|v| v.version_id == version_id) {
        return Err("This version is no longer available.".to_string());
    }
    let mut snapshot = read_workflow_file(&version_path(dir, version_id)?)?.workflow;
    snapshot.id = stored.workflow.id;
    snapshot.name = stored.workflow.name;
    snapshot.align_identity();
    Ok(snapshot)
}

pub fn rename_workflow_in(dir: &Path, id: &str, new_name: &str) -> Result<(), String> {
    let trimmed_name = new_name.trim();
    if trimmed_name.is_empty() {
        return Err("Workflow name cannot be empty".to_string());
    }

    let safe_old_id = sanitize_workflow_id(id.trim());
    let safe_new_id = sanitize_workflow_id(trimmed_name);
    let old_path = workflow_path(dir, &safe_old_id);
    let new_path = workflow_path(dir, &safe_new_id);

    let mut stored = read_workflow_file(&old_path)?;
    stored.workflow.name = trimmed_name.to_string();
    stored.workflow.id = safe_new_id.clone();
    stored.workflow.align_identity();

    let same_id = safe_old_id == safe_new_id;
    // Ids differing only by case map to one file on case-insensitive
    // filesystems; that is still "this workflow", not a conflict.
    let same_file = same_id || is_same_file(&old_path, &new_path);

    if !same_file && new_path.exists() {
        return Err(workflow_exists_error(trimmed_name));
    }

    if same_file {
        // Update in place; never delete, the old path *is* the workflow.
        write_workflow_file(&old_path, &stored)?;
        if !same_id {
            fs::rename(&old_path, &new_path).map_err(|e| e.to_string())?;
        }
        return Ok(());
    }

    write_workflow_file(&new_path, &stored)?;
    fs::remove_file(&old_path).map_err(|e| {
        // Keep only one live owner of the immutable snapshot files.
        if fs::remove_file(&new_path).is_ok() {
            return format!("Failed to rename workflow: {e}");
        }
        format!(
            "Workflow was saved as \"{}\" but the old file could not be removed: {}",
            trimmed_name, e
        )
    })
}

pub fn delete_workflow_in(dir: &Path, id: &str) -> Result<(), String> {
    let safe_id = sanitize_workflow_id(id.trim());
    let path = workflow_path(dir, &safe_id);
    let stored = read_workflow_file(&path);
    fs::remove_file(path).map_err(|e| e.to_string())?;
    if let Ok(stored) = stored {
        for version in stored.versions {
            remove_version(dir, &version);
        }
    }
    Ok(())
}

fn workflows_dir(app_handle: &tauri::AppHandle) -> Result<PathBuf, String> {
    let app_data = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to get app data directory: {}", e))?;
    Ok(app_data.join("workflows"))
}

#[tauri::command]
pub fn save_workflow(
    app_handle: tauri::AppHandle,
    name: String,
    data: serde_json::Value,
    overwrite: Option<bool>,
) -> Result<(), String> {
    save_workflow_in(&workflows_dir(&app_handle)?, &name, data, overwrite)
}

#[tauri::command]
pub fn list_workflows(app_handle: tauri::AppHandle) -> Result<Vec<Workflow>, String> {
    list_workflows_in(&workflows_dir(&app_handle)?)
}

#[tauri::command]
pub fn load_workflow(app_handle: tauri::AppHandle, id: String) -> Result<Workflow, String> {
    load_workflow_in(&workflows_dir(&app_handle)?, &id)
}

#[tauri::command]
pub fn list_workflow_versions(
    app_handle: tauri::AppHandle,
    id: String,
) -> Result<Vec<WorkflowVersion>, String> {
    Ok(read_saved(&workflows_dir(&app_handle)?, &id)?.versions)
}

#[tauri::command]
pub fn load_workflow_version(
    app_handle: tauri::AppHandle,
    id: String,
    version_id: String,
) -> Result<Workflow, String> {
    load_workflow_version_in(&workflows_dir(&app_handle)?, &id, &version_id)
}

#[tauri::command]
pub fn rename_workflow(
    app_handle: tauri::AppHandle,
    id: String,
    new_name: String,
) -> Result<(), String> {
    rename_workflow_in(&workflows_dir(&app_handle)?, &id, &new_name)
}

#[tauri::command]
pub fn delete_workflow(app_handle: tauri::AppHandle, id: String) -> Result<(), String> {
    delete_workflow_in(&workflows_dir(&app_handle)?, &id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fs_utils::test_support::TestDir;
    use serde_json::json;

    fn file_names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .expect("dir should be readable")
            .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        names.sort();
        names
    }

    fn names(workflows: &[Workflow]) -> Vec<&str> {
        workflows.iter().map(|w| w.name.as_str()).collect()
    }

    #[test]
    fn save_then_load_round_trips_and_leaves_no_temp_files() {
        let dir = TestDir::new("wf-roundtrip");
        // The workflows directory itself does not exist yet.
        let workflows = dir.path().join("workflows");
        let data = json!({ "nodes": [{ "id": "n1" }], "edges": [] });

        save_workflow_in(&workflows, "  My Flow  ", data.clone(), None).unwrap();

        assert_eq!(file_names(&workflows), vec!["My Flow.json".to_string()]);

        let loaded = load_workflow_in(&workflows, "My Flow").unwrap();
        assert_eq!(
            loaded,
            Workflow {
                name: "My Flow".to_string(),
                id: "My Flow".to_string(),
                data,
            }
        );
    }

    #[test]
    fn save_overwrites_by_default_and_when_asked() {
        let dir = TestDir::new("wf-overwrite");

        save_workflow_in(dir.path(), "Flow", json!({ "v": 1 }), None).unwrap();
        save_workflow_in(dir.path(), "Flow", json!({ "v": 2 }), None).unwrap();
        assert_eq!(
            load_workflow_in(dir.path(), "Flow").unwrap().data,
            json!({ "v": 2 })
        );

        save_workflow_in(dir.path(), "Flow", json!({ "v": 3 }), Some(true)).unwrap();
        assert_eq!(
            load_workflow_in(dir.path(), "Flow").unwrap().data,
            json!({ "v": 3 })
        );
        assert_eq!(file_names(dir.path()), vec![".versions", "Flow.json"]);
    }

    #[test]
    fn save_with_overwrite_false_reports_conflict_and_keeps_existing_data() {
        let dir = TestDir::new("wf-conflict");

        save_workflow_in(dir.path(), "Flow", json!({ "v": 1 }), Some(false)).unwrap();

        let error =
            save_workflow_in(dir.path(), " Flow ", json!({ "v": 2 }), Some(false)).unwrap_err();
        assert!(
            error.starts_with(WORKFLOW_EXISTS_PREFIX),
            "unexpected error: {error}"
        );

        // Different names that sanitize to the same id ("Fl_w") collide too.
        save_workflow_in(dir.path(), "Fl?w", json!({}), Some(false)).unwrap();
        let error = save_workflow_in(dir.path(), "Fl/w", json!({}), Some(false)).unwrap_err();
        assert!(
            error.starts_with(WORKFLOW_EXISTS_PREFIX),
            "unexpected error: {error}"
        );

        assert_eq!(
            load_workflow_in(dir.path(), "Flow").unwrap().data,
            json!({ "v": 1 })
        );
    }

    #[test]
    fn save_rejects_empty_names() {
        let dir = TestDir::new("wf-empty");
        let error = save_workflow_in(dir.path(), "   ", json!({}), None).unwrap_err();
        assert_eq!(error, "Workflow name cannot be empty");
        assert!(file_names(dir.path()).is_empty());
    }

    #[test]
    fn list_skips_corrupt_and_temp_files() {
        let dir = TestDir::new("wf-list");

        save_workflow_in(dir.path(), "beta", json!({}), None).unwrap();
        save_workflow_in(dir.path(), "Alpha", json!({}), None).unwrap();
        fs::write(dir.path().join("broken.json"), "{ definitely not json").unwrap();
        fs::write(dir.path().join("wrong-shape.json"), "[1, 2, 3]").unwrap();
        fs::write(dir.path().join(".Alpha.json.123.456-0.tmp"), "{\"na").unwrap();
        fs::write(dir.path().join("notes.txt"), "not a workflow").unwrap();
        fs::create_dir(dir.path().join("folder.json")).unwrap();

        let workflows = list_workflows_in(dir.path()).unwrap();

        assert_eq!(names(&workflows), vec!["Alpha", "beta"]);
    }

    #[test]
    fn list_of_missing_directory_is_empty() {
        let dir = TestDir::new("wf-missing");
        let workflows = list_workflows_in(&dir.path().join("nope")).unwrap();
        assert!(workflows.is_empty());
    }

    #[test]
    fn rename_moves_the_workflow() {
        let dir = TestDir::new("wf-rename");
        save_workflow_in(dir.path(), "Old", json!({ "v": 1 }), None).unwrap();

        rename_workflow_in(dir.path(), "Old", " New Name ").unwrap();

        assert_eq!(file_names(dir.path()), vec!["New Name.json".to_string()]);
        let loaded = load_workflow_in(dir.path(), "New Name").unwrap();
        assert_eq!(loaded.name, "New Name");
        assert_eq!(loaded.id, "New Name");
        assert_eq!(loaded.data, json!({ "v": 1 }));
        assert!(load_workflow_in(dir.path(), "Old").is_err());
    }

    #[test]
    fn rename_onto_another_workflow_reports_conflict_and_changes_nothing() {
        let dir = TestDir::new("wf-rename-conflict");
        save_workflow_in(dir.path(), "First", json!({ "v": 1 }), None).unwrap();
        save_workflow_in(dir.path(), "Second", json!({ "v": 2 }), None).unwrap();

        let error = rename_workflow_in(dir.path(), "First", "Second").unwrap_err();

        assert!(
            error.starts_with(WORKFLOW_EXISTS_PREFIX),
            "unexpected error: {error}"
        );
        let first = load_workflow_in(dir.path(), "First").unwrap();
        assert_eq!(
            (first.name.as_str(), &first.data),
            ("First", &json!({ "v": 1 }))
        );
        let second = load_workflow_in(dir.path(), "Second").unwrap();
        assert_eq!(
            (second.name.as_str(), &second.data),
            ("Second", &json!({ "v": 2 }))
        );
    }

    #[test]
    fn rename_to_same_id_updates_name_in_place() {
        let dir = TestDir::new("wf-rename-same");
        // "a/b" and "a?b" both sanitize to the id "a_b".
        save_workflow_in(dir.path(), "a/b", json!({ "v": 1 }), None).unwrap();
        assert_eq!(file_names(dir.path()), vec!["a_b.json".to_string()]);

        rename_workflow_in(dir.path(), "a_b", "  a?b  ").unwrap();

        assert_eq!(file_names(dir.path()), vec!["a_b.json".to_string()]);
        let loaded = load_workflow_in(dir.path(), "a_b").unwrap();
        assert_eq!(loaded.name, "a?b");
        assert_eq!(loaded.id, "a_b");
        assert_eq!(loaded.data, json!({ "v": 1 }));
    }

    #[test]
    fn rename_changing_only_case_keeps_the_workflow() {
        // On a case-insensitive filesystem both ids are the same file; the
        // rename must neither report a conflict nor delete the workflow.
        let dir = TestDir::new("wf-rename-case");
        save_workflow_in(dir.path(), "My Flow", json!({ "v": 1 }), None).unwrap();

        rename_workflow_in(dir.path(), "My Flow", "my flow").unwrap();

        assert_eq!(file_names(dir.path()), vec!["my flow.json".to_string()]);
        let workflows = list_workflows_in(dir.path()).unwrap();
        assert_eq!(workflows.len(), 1);
        assert_eq!(workflows[0].name, "my flow");
        assert_eq!(workflows[0].id, "my flow");
        assert_eq!(workflows[0].data, json!({ "v": 1 }));
    }

    #[test]
    fn rename_of_missing_workflow_fails() {
        let dir = TestDir::new("wf-rename-missing");
        assert!(rename_workflow_in(dir.path(), "ghost", "anything").is_err());
        assert!(file_names(dir.path()).is_empty());
    }

    #[test]
    fn delete_removes_only_the_named_workflow() {
        let dir = TestDir::new("wf-delete");
        save_workflow_in(dir.path(), "Keep", json!({}), None).unwrap();
        save_workflow_in(dir.path(), "Drop", json!({}), None).unwrap();

        delete_workflow_in(dir.path(), "Drop").unwrap();

        assert_eq!(file_names(dir.path()), vec!["Keep.json".to_string()]);
        assert!(delete_workflow_in(dir.path(), "Drop").is_err());
    }

    #[test]
    fn ids_cannot_escape_the_workflows_directory() {
        let dir = TestDir::new("wf-traversal");
        let workflows = dir.path().join("workflows");
        fs::create_dir_all(&workflows).unwrap();
        fs::write(dir.path().join("secret.json"), "{}").unwrap();

        save_workflow_in(&workflows, "../escape", json!({}), None).unwrap();

        assert_eq!(file_names(&workflows), vec!["___escape.json".to_string()]);
        assert!(load_workflow_in(&workflows, "../secret").is_err());
        assert!(delete_workflow_in(&workflows, "../secret").is_err());
        assert!(dir.path().join("secret.json").exists());
    }

    #[test]
    fn saves_prior_graph_only_for_meaningful_changes() {
        let tmp = TestDir::new("wf-version");
        let dir = tmp.path();
        let mut data = json!({
            "metadata": {"updatedAt":"2025-01-01T00:00:00Z"},
            "nodes":[{"id":"a"}, {"id":"b"}], "edges":[{"source":"a","target":"b"}]
        });
        save_workflow_in(dir, "One", data.clone(), None).unwrap();
        data["metadata"]["updatedAt"] = json!("2026-01-01T00:00:00Z");
        data["viewport"] = json!({"zoom":2});
        save_workflow_in(dir, "One", data.clone(), None).unwrap();
        assert!(save_workflow_in(dir, "One", json!({}), Some(false)).is_err());
        assert_eq!(file_names(dir), vec!["One.json"]);
        save_workflow_in(dir, "One", json!({"nodes":[]}), Some(true)).unwrap();
        let versions = read_saved(dir, "One").unwrap().versions;
        assert_eq!(versions.len(), 1);
        let id = &versions[0].version_id;
        assert_eq!(
            serde_json::to_value(&versions[0]).unwrap(),
            json!({
                "versionId":id, "savedAt":1767225600000i64, "nodeCount":2, "edgeCount":1
            })
        );
        let snapshot = load_workflow_version_in(dir, "One", id).unwrap();
        assert_eq!(snapshot.data, data);
        assert_eq!(
            load_workflow_in(dir, "One").unwrap().data,
            json!({"nodes":[]})
        );
        assert_eq!(names(&list_workflows_in(dir).unwrap()), vec!["One"]);
        assert!(load_workflow_version_in(dir, "One", "../One").is_err());
        assert!(version_path(dir, "../One").is_err());
    }

    #[test]
    fn rename_keeps_versions_and_delete_does_not_reuse_them() {
        let tmp = TestDir::new("wf-version-rename");
        let dir = tmp.path();
        for name in ["A", "B"] {
            let original = json!({"id":name, "name":name, "metadata":{"name":name}, "nodes":[]});
            save_workflow_in(dir, name, original.clone(), None).unwrap();
            let mut changed = original;
            changed["nodes"] = json!([{"id":"a"}]);
            save_workflow_in(dir, name, changed, None).unwrap();
        }
        let id = &read_saved(dir, "A").unwrap().versions[0].version_id;
        assert!(load_workflow_version_in(dir, "B", id).is_err());
        assert!(rename_workflow_in(dir, "A", "B").is_err());
        rename_workflow_in(dir, "A", "N/w").unwrap();
        let current = load_workflow_in(dir, "N_w").unwrap();
        let old = load_workflow_version_in(dir, "N_w", id).unwrap();
        for flow in [current, old] {
            assert_eq!(flow.id, "N_w");
            assert_eq!(flow.name, "N/w");
            assert_eq!(flow.data["metadata"]["name"], flow.name);
            assert_eq!(flow.data["name"], flow.name);
            assert_eq!(flow.data["id"], flow.id);
        }
        delete_workflow_in(dir, "N_w").unwrap();
        assert!(!version_path(dir, id).unwrap().exists());
        assert_eq!(file_names(&dir.join(".versions")).len(), 1);
        save_workflow_in(dir, "N/w", json!({}), None).unwrap();
        assert!(read_saved(dir, "N_w").unwrap().versions.is_empty());
    }

    #[test]
    fn legacy_rename_is_normalized_on_read() {
        let tmp = TestDir::new("wf-version-legacy");
        let dir = tmp.path();
        let data = json!({"id":"Old","name":"Old","metadata":{"name":"Old"}});
        fs::write(
            dir.join("New.json"),
            json!({"id":"New","name":"New","data":data}).to_string(),
        )
        .unwrap();
        let loaded = load_workflow_in(dir, "New").unwrap();
        assert_eq!(loaded.data["id"], "New");
        assert_eq!(loaded.data["metadata"]["name"], "New");
        assert_eq!(list_workflows_in(dir).unwrap(), vec![loaded]);
    }

    #[test]
    fn versions_are_bounded_and_newest_first() {
        let tmp = TestDir::new("wf-version-limit");
        let dir = tmp.path();
        for i in 0..=VERSION_LIMIT + 2 {
            save_workflow_in(dir, "A", json!({"value":i}), None).unwrap();
        }
        let versions = read_saved(dir, "A").unwrap().versions;
        assert_eq!(versions.len(), VERSION_LIMIT);
        assert_eq!(file_names(&dir.join(".versions")).len(), VERSION_LIMIT);
        for (i, version) in versions.iter().enumerate() {
            let old = load_workflow_version_in(dir, "A", &version.version_id).unwrap();
            assert_eq!(old.data["value"], VERSION_LIMIT + 1 - i);
        }
    }

    #[test]
    fn archive_failure_preserves_the_original() {
        let tmp = TestDir::new("wf-version-failure");
        let dir = tmp.path();
        save_workflow_in(dir, "Safe", json!({"v":1}), None).unwrap();
        fs::write(dir.join(".versions"), "blocked").unwrap();
        assert!(save_workflow_in(dir, "Safe", json!({"v":2}), None).is_err());
        let saved = read_saved(dir, "Safe").unwrap();
        assert_eq!(saved.workflow.data["v"], 1);
        assert!(saved.versions.is_empty());
    }
}
