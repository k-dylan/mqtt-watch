mod buffer;
mod categories;
mod commands;
mod i18n;
mod models;
mod mqtt;
#[cfg(target_os = "macos")]
mod native_context_menu;
mod processors;
mod state;
mod storage;

#[cfg(test)]
mod test_utils;

use std::sync::Arc;

use tauri::Manager;

use crate::commands::TauriEventSink;
use crate::state::{AppState, EventSink};
use crate::storage::{KeychainPasswordStore, PasswordStore};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            native_context_menu::install_native_context_menu_guard();

            let sink: Arc<dyn EventSink> = Arc::new(TauriEventSink::new(app.handle().clone()));
            let passwords: Arc<dyn PasswordStore> = Arc::new(KeychainPasswordStore);

            let state = match app.path().app_data_dir() {
                Ok(data_dir) => AppState::initialize(data_dir, passwords, sink),
                Err(error) => AppState::failed(
                    i18n::tr(
                        format!("无法定位应用数据目录：{error}"),
                        format!("Unable to locate the app data directory: {error}"),
                    ),
                    passwords,
                    sink,
                ),
            };

            app.manage(state.clone());

            // 80ms message-batch aggregation runs for the lifetime of the app.
            mqtt::spawn_batch_flusher(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_bootstrap,
            commands::save_connection,
            commands::delete_connection,
            commands::connect_connection,
            commands::disconnect_connection,
            commands::save_category,
            commands::delete_category,
            commands::update_preferences,
            commands::publish_message,
            commands::get_messages,
            commands::clear_messages,
            commands::export_messages,
        ])
        .run(tauri::generate_context!())
        .expect("error while running MQTT Watch");
}
