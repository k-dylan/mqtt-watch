//! Test-only helpers shared by unit tests and E2E tests: temporary
//! directories, in-memory password store, recording event sink, state/input
//! fixtures and async polling helpers.

use std::collections::HashMap;
use std::io::Write;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use flate2::write::GzEncoder;
use flate2::Compression;
use tokio::task::JoinHandle;

use crate::models::{
    ConnectionInput, ConnectionRecord, ConnectionStatusDto, IncomingMessage, MessageDto,
    MqttVersion, ProcessorStepInput, SubscriptionInput,
};
use crate::state::{AppState, EventSink};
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

impl MemoryPasswordStore {
    pub fn new() -> Self {
        Self::default()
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

// ---------------------------------------------------------------------------
// State / input fixtures
// ---------------------------------------------------------------------------

/// Build an `AppState` backed by an isolated temp data dir, an in-memory
/// password store and a recording sink. The returned temp dir guard must be
/// kept alive for the duration of the test.
pub fn make_state(
    label: &str,
) -> (
    TempDir,
    AppState,
    Arc<MemoryPasswordStore>,
    Arc<RecordingSink>,
) {
    let dir = TempDir::new(label);
    let store = Arc::new(MemoryPasswordStore::new());
    let sink = Arc::new(RecordingSink::new());
    let state = AppState::initialize(dir.path().to_path_buf(), store.clone(), sink.clone());
    (dir, state, store, sink)
}

/// Default `ConnectionInput` used across tests: localhost:1883, MQTT 3.1.1,
/// keepAlive 60 and one `factory/+/state` QoS 1 subscription.
pub fn input(name: &str) -> ConnectionInput {
    ConnectionInput {
        id: None,
        name: name.to_string(),
        host: "127.0.0.1".to_string(),
        port: 1883,
        tls: false,
        mqtt_version: MqttVersion::V311,
        client_id: "mqtt-watch-01234567".to_string(),
        username: String::new(),
        keep_alive_secs: 60,
        clean_session: true,
        auto_reconnect: true,
        subscriptions: vec![SubscriptionInput {
            filter: "factory/+/state".to_string(),
            qos: 1,
        }],
        processing_chain: Vec::new(),
        password: None,
    }
}

/// Turn an existing record into an edit input that keeps every field as-is
/// (`password: None` preserves a stored credential).
pub fn edit_input(record: &ConnectionRecord) -> ConnectionInput {
    let config = &record.config;
    ConnectionInput {
        id: Some(config.id.clone()),
        name: config.name.clone(),
        host: config.host.clone(),
        port: config.port as i64,
        tls: config.tls,
        mqtt_version: config.mqtt_version,
        client_id: config.client_id.clone(),
        username: config.username.clone(),
        keep_alive_secs: config.keep_alive_secs as i64,
        clean_session: config.clean_session,
        auto_reconnect: config.auto_reconnect,
        subscriptions: config
            .subscriptions
            .iter()
            .map(|subscription| SubscriptionInput {
                filter: subscription.filter.clone(),
                qos: subscription.qos as i64,
            })
            .collect(),
        processing_chain: config
            .processing_chain
            .iter()
            .map(|step| ProcessorStepInput {
                id: step.id.clone(),
                kind: step.kind.label().to_string(),
            })
            .collect(),
        password: None,
    }
}

pub fn incoming(topic: &str, payload: &[u8]) -> IncomingMessage {
    IncomingMessage {
        received_at: 1_700_000_000_000,
        topic: topic.to_string(),
        qos: 0,
        retain: false,
        payload: payload.to_vec(),
    }
}

pub fn gzip(data: &[u8]) -> Vec<u8> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(data).unwrap();
    encoder.finish().unwrap()
}

pub fn push(state: &AppState, connection_id: &str, generation: u64, topic: &str, payload: &[u8]) {
    assert!(
        state.record_incoming(connection_id, generation, incoming(topic, payload)),
        "record_incoming rejected for {connection_id} generation {generation}"
    );
}

/// Bind an ephemeral loopback port and return its number (no fixed ports).
pub fn free_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.local_addr().unwrap().port()
}

/// Drive the 80ms batch flusher manually (faster 20ms tick for tests).
pub fn start_flusher(state: &AppState) -> JoinHandle<()> {
    let state = state.clone();
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_millis(20));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            ticker.tick().await;
            state.flush_pending_batch();
        }
    })
}

// ---------------------------------------------------------------------------
// Async polling helpers
// ---------------------------------------------------------------------------

pub async fn wait_status<F>(
    sink: &RecordingSink,
    connection_id: &str,
    predicate: F,
    timeout: Duration,
) -> ConnectionStatusDto
where
    F: Fn(&ConnectionStatusDto) -> bool,
{
    wait_status_since(sink, connection_id, 0, predicate, timeout).await
}

/// Wait for a matching status appended at or after index `since` (used when
/// an earlier event with the same shape already exists).
pub async fn wait_status_since<F>(
    sink: &RecordingSink,
    connection_id: &str,
    since: usize,
    predicate: F,
    timeout: Duration,
) -> ConnectionStatusDto
where
    F: Fn(&ConnectionStatusDto) -> bool,
{
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let statuses = sink.statuses();
        if let Some(found) = statuses
            .iter()
            .skip(since)
            .rev()
            .find(|status| status.connection_id == connection_id && predicate(status))
        {
            return found.clone();
        }
        if tokio::time::Instant::now() >= deadline {
            panic!(
                "timed out waiting for status of {connection_id} since index {since}; got {:?}",
                sink.statuses()
            );
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

pub async fn wait_messages(
    state: &AppState,
    connection_id: &str,
    min_count: usize,
    timeout: Duration,
) -> Vec<MessageDto> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let messages = state.get_messages(Some(connection_id)).unwrap();
        if messages.len() >= min_count {
            return messages;
        }
        if tokio::time::Instant::now() >= deadline {
            panic!(
                "timed out waiting for {min_count} message(s) on {connection_id}; got {}: {:?}",
                messages.len(),
                messages.iter().map(|m| &m.topic).collect::<Vec<_>>()
            );
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

pub async fn wait_until<F>(mut predicate: F, timeout: Duration, what: &str)
where
    F: FnMut() -> bool,
{
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if predicate() {
            return;
        }
        if tokio::time::Instant::now() >= deadline {
            panic!("timed out waiting for {what}");
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}
