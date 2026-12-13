// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::{generate_context, generate_handler, Builder};

mod comfyui;
mod fal;
mod file_commands;
mod fs_utils;
mod http_utils;
mod llm;
mod media_tools;
mod path_utils;
mod replicate;
mod settings;
mod state;
mod updates;
mod workflows;

fn main() {
    let app_state = state::AppState::new().expect("failed to initialise application state");

    Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_sql::Builder::default().build())
        .manage(app_state)
        .manage(comfyui::ComfyUi::default())
        .invoke_handler(generate_handler![
            // Workflows
            workflows::save_workflow,
            workflows::list_workflows,
            workflows::load_workflow,
            workflows::list_workflow_versions,
            workflows::load_workflow_version,
            workflows::rename_workflow,
            workflows::delete_workflow,
            // Settings
            settings::save_settings,
            settings::load_settings,
            // Text providers
            llm::llm_chat_completion,
            // Replicate
            replicate::replicate_create_prediction,
            replicate::replicate_get_prediction,
            replicate::replicate_cancel_prediction,
            replicate::replicate_get_model,
            replicate::replicate_list_models,
            replicate::replicate_upload_file,
            replicate::replicate_delete_file,
            // fal.ai queue
            fal::fal_submit,
            fal::fal_status,
            fal::fal_result,
            fal::fal_cancel,
            fal::fal_model_schema,
            // ComfyUI
            comfyui::comfyui_submit,
            comfyui::comfyui_result,
            comfyui::comfyui_cancel,
            // Updates
            updates::fetch_github_release,
            updates::fetch_update_manifest,
            updates::download_update,
            updates::verify_update_sha256,
            updates::apply_update,
            updates::extract_app_zip,
            // Files
            file_commands::download_and_save_file,
            file_commands::read_file_as_base64,
            file_commands::save_uploaded_file,
            // Local media tools (ffmpeg)
            media_tools::media_tools_status,
            media_tools::media_extract_frame,
            media_tools::media_join,
            media_tools::media_add_audio,
            media_tools::media_trim,
            media_tools::media_files_exist
        ])
        .run(generate_context!())
        .expect("error while running tauri application");
}
