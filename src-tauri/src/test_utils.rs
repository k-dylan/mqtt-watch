//! Test-only helpers shared by unit tests (temporary directories, in-memory
//! password store, recording event sink).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use crate::models::{ConnectionStatusDto, MessageDto};
use crate::state::EventSink;
use crate::storage::PasswordStore;

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Unique temporary directory removed on drop.
pub struct TempDir {
    path: PathBuf,
}

impl TempDir {
    pub fn new(label: &str) -> Self {
        let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "mqtt-watch-test-{}-{}-{}",
            std::process::id(),
            label,
            counter
        ));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// In-memory stand-in for the macOS Keychain. Tests never touch the real one.
#[derive(Default)]
pub struct MemoryPasswordStore {
    passwords: Mutex<HashMap<String, String>>,
}

#[allow(dead_code)]
impl MemoryPasswordStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn contains(&self, connection_id: &str) -> bool {
        self.passwords.lock().unwrap().contains_key(connection_id)
    }

    pub fn peek(&self, connection_id: &str) -> Option<String> {
        self.passwords.lock().unwrap().get(connection_id).cloned()
    }
}

impl PasswordStore for MemoryPasswordStore {
    fn get(&self, connection_id: &str) -> Result<Option<String>, String> {
        Ok(self.passwords.lock().unwrap().get(connection_id).cloned())
    }

    fn set(&self, connection_id: &str, password: &str) -> Result<(), String> {
        self.passwords
            .lock()
            .unwrap()
            .insert(connection_id.to_string(), password.to_string());
        Ok(())
    }

    fn delete(&self, connection_id: &str) -> Result<(), String> {
        self.passwords.lock().unwrap().remove(connection_id);
        Ok(())
    }
}

/// Captures everything the backend emits through the event sink.
#[derive(Default)]
pub struct RecordingSink {
    pub statuses: Mutex<Vec<ConnectionStatusDto>>,
    pub batches: Mutex<Vec<Vec<MessageDto>>>,
    pub subscription_errors: Mutex<Vec<(String, String, String)>>,
}

#[allow(dead_code)]
impl RecordingSink {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn statuses(&self) -> Vec<ConnectionStatusDto> {
        self.statuses.lock().unwrap().clone()
    }

    pub fn last_status(&self) -> Option<ConnectionStatusDto> {
        self.statuses.lock().unwrap().last().cloned()
    }

    pub fn batches(&self) -> Vec<Vec<MessageDto>> {
        self.batches.lock().unwrap().clone()
    }

    pub fn flat_messages(&self) -> Vec<MessageDto> {
        self.batches
            .lock()
            .unwrap()
            .iter()
            .flat_map(|batch| batch.iter().cloned())
            .collect()
    }

    pub fn subscription_errors(&self) -> Vec<(String, String, String)> {
        self.subscription_errors.lock().unwrap().clone()
    }
}

impl EventSink for RecordingSink {
    fn connection_status(&self, status: ConnectionStatusDto) {
        self.statuses.lock().unwrap().push(status);
    }

    fn message_batch(&self, messages: Vec<MessageDto>) {
        self.batches.lock().unwrap().push(messages);
    }

    fn subscription_error(&self, connection_id: &str, filter: &str, error: &str) {
        self.subscription_errors.lock().unwrap().push((
            connection_id.to_string(),
            filter.to_string(),
            error.to_string(),
        ));
    }
}
