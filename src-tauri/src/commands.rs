//! Tauri command boundary.
//!
//! Every `#[tauri::command]` below is a thin adapter over `AppState`; network
//! work lives in `mqtt`, persistence in `storage`, pure rules in `categories`
//! and `processors`. Failures are returned as displayable Chinese strings and
//! Tauri rejects the JS `invoke` promise with them.
//!
//! Command signatures (all args camelCase on the JS side, per §4.3):
//! * `get_bootstrap()` → `Bootstrap`
//! * `save_connection({ input })` → `ConnectionRecord`
//! * `delete_connection({ id })` → `null`
//! * `connect_connection({ id })` → `null`
//! * `disconnect_connection({ id })` → `null`
//! * `save_category({ input })` → `Category`
//! * `delete_category({ id })` → `null`
//! * `update_preferences({ preferences })` → `Preferences`
//! * `publish_message({ input })` → `null`
//! * `get_messages({ connectionId? })` → `MessageDto[]`
//! * `clear_messages({ connectionId? })` → `null`
//! * `export_messages({ request })` → `null`
//!
//! Events emitted via `AppHandle::emit`:
//! * `connection-status` → `ConnectionStatusDto`
//! * `message-batch` → `{ messages: MessageDto[] }`
//! * `subscription-error` → `{ connectionId, filter, error }`

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::models::{
    Bootstrap, Category, CategoryInput, ConnectionInput, ConnectionRecord, ConnectionStatusDto,
    ExportRequest, MessageDto, Preferences, PublishInput,
};
use crate::state::{AppState, EventSink};

/// Emits backend events to the WebView through `AppHandle::emit`.
pub struct TauriEventSink {
    app: AppHandle,
}

impl TauriEventSink {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MessageBatchEvent {
    messages: Vec<MessageDto>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SubscriptionErrorEvent {
    connection_id: String,
    filter: String,
    error: String,
}

impl EventSink for TauriEventSink {
    fn connection_status(&self, status: ConnectionStatusDto) {
        let _ = self.app.emit("connection-status", status);
    }

    fn message_batch(&self, messages: Vec<MessageDto>) {
        let _ = self
            .app
            .emit("message-batch", MessageBatchEvent { messages });
    }

    fn subscription_error(&self, connection_id: &str, filter: &str, error: &str) {
        let _ = self.app.emit(
            "subscription-error",
            SubscriptionErrorEvent {
                connection_id: connection_id.to_string(),
                filter: filter.to_string(),
                error: error.to_string(),
            },
        );
    }
}

#[tauri::command]
pub async fn get_bootstrap(state: State<'_, AppState>) -> Result<Bootstrap, String> {
    state.get_bootstrap()
}

#[tauri::command]
pub async fn save_connection(
    state: State<'_, AppState>,
    input: ConnectionInput,
) -> Result<ConnectionRecord, String> {
    state.save_connection(input).await
}

#[tauri::command]
pub async fn delete_connection(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state.delete_connection(&id).await
}

#[tauri::command]
pub async fn connect_connection(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state.connect(&id).await
}

#[tauri::command]
pub async fn disconnect_connection(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state.disconnect(&id).await
}

#[tauri::command]
pub async fn save_category(
    state: State<'_, AppState>,
    input: CategoryInput,
) -> Result<Category, String> {
    state.save_category(input).await
}

#[tauri::command]
pub async fn delete_category(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state.delete_category(&id).await
}

#[tauri::command]
pub async fn update_preferences(
    state: State<'_, AppState>,
    preferences: Preferences,
) -> Result<Preferences, String> {
    state.update_preferences(preferences).await
}

#[tauri::command]
pub async fn publish_message(
    state: State<'_, AppState>,
    input: PublishInput,
) -> Result<(), String> {
    state.publish_message(input).await
}

#[tauri::command]
pub async fn get_messages(
    state: State<'_, AppState>,
    connection_id: Option<String>,
) -> Result<Vec<MessageDto>, String> {
    state.get_messages(connection_id.as_deref())
}

#[tauri::command]
pub async fn clear_messages(
    state: State<'_, AppState>,
    connection_id: Option<String>,
) -> Result<(), String> {
    state.clear_messages(connection_id.as_deref())
}

#[tauri::command]
pub async fn export_messages(
    state: State<'_, AppState>,
    request: ExportRequest,
) -> Result<(), String> {
    state.export_messages(request)
}
