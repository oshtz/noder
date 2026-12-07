use std::fs;
use std::path::{Path, PathBuf};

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

fn workflow_path(dir: &Path, safe_id: &str) -> PathBuf {
    dir.join(format!("{}.json", safe_id))
}

fn workflow_exists_error(name: &str) -> String {
    format!(
        "{} A workflow named \"{}\" already exists.",
        WORKFLOW_EXISTS_PREFIX, name
    )
}

fn read_workflow_file(path: &Path) -> Result<Workflow, String> {
    let content = fs::read_to_string(path).map_err(|e| e.to_string())?;
    serde_json::from_str(&content).map_err(|e| e.to_string())
}

fn write_workflow_file(path: &Path, workflow: &Workflow) -> Result<(), String> {
    let json = serde_json::to_string_pretty(workflow).map_err(|e| e.to_string())?;
    write_atomic(path, json.as_bytes()).map_err(|e| format!("Failed to write workflow: {}", e))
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

    if overwrite == Some(false) && file_path.exists() {
        return Err(workflow_exists_error(trimmed_name));
    }

    let workflow = Workflow {
        name: trimmed_name.to_string(),
        id: safe_id,
        data,
    };
    write_workflow_file(&file_path, &workflow)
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
            Ok(workflow) => workflows.push(workflow),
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

pub fn load_workflow_in(dir: &Path, id: &str) -> Result<Workflow, String> {
    let safe_id = sanitize_workflow_id(id.trim());
    read_workflow_file(&workflow_path(dir, &safe_id))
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

    let mut workflow = read_workflow_file(&old_path)?;
    workflow.name = trimmed_name.to_string();
    workflow.id = safe_new_id.clone();

    let same_id = safe_old_id == safe_new_id;
    // Ids differing only by case map to one file on case-insensitive
    // filesystems; that is still "this workflow", not a conflict.
    let same_file = same_id || is_same_file(&old_path, &new_path);

    if !same_file && new_path.exists() {
        return Err(workflow_exists_error(trimmed_name));
    }

    if same_file {
        // Update in place; never delete, the old path *is* the workflow.
        write_workflow_file(&old_path, &workflow)?;
        if !same_id {
            fs::rename(&old_path, &new_path).map_err(|e| e.to_string())?;
        }
        return Ok(());
    }

    write_workflow_file(&new_path, &workflow)?;
    fs::remove_file(&old_path).map_err(|e| {
        format!(
            "Workflow was saved as \"{}\" but the old file could not be removed: {}",
            trimmed_name, e
        )
    })
}

pub fn delete_workflow_in(dir: &Path, id: &str) -> Result<(), String> {
    let safe_id = sanitize_workflow_id(id.trim());
    fs::remove_file(workflow_path(dir, &safe_id)).map_err(|e| e.to_string())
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
        assert_eq!(file_names(dir.path()), vec!["Flow.json".to_string()]);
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
}
