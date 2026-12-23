//! Tauri command boundary.
//!
//! Connection, subscription, category and message operations are exposed
//! from this module. Network and persistence work belongs in the other
//! backend modules.

#[tauri::command]
pub fn ping() -> &'static str {
    "ok"
}
