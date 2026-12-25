//! Application state: the single source of truth for connections, runtime
//! status, categories, preferences, processing chains and message buffers.
//!
//! This module owns `AppState`'s lifecycle, locking and command orchestration.
//! Pure input/state validation lives in [`validation`]; DTO/export-row builders
//! (processing cache + category decoration) live in [`dto`].
//!
//! Locking model:
//! * `ops_lock` (async) serializes every operation that mutates state.json or
//!   the connection lifecycle (save/delete connection or category, preferences,
//!   connect, disconnect) and publishing (so a send cannot race a disconnect or
//!   reconnect). It may be held across awaits.
//! * `core` (sync `Mutex`) guards the in-memory data and is only held for short,
//!   non-async sections. Status events are emitted while it is held so that
//!   event order matches mutation order; a worker whose generation is stale can
//!   never write status/messages after a newer generation took over.
//! * Message-batch events are emitted by the single batch flusher task
//!   (`mqtt::spawn_batch_flusher`), outside the lock.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use tokio::sync::oneshot;

use crate::buffer::{MessageBuffer, StoredMessage};
use crate::categories;
use crate::i18n::{self, tr};
use crate::models::{
    Bootstrap, Category, CategoryInput, ConnectionInput, ConnectionRecord, ConnectionStatus,
    ConnectionStatusDto, ExportRequest, IncomingMessage, MessageDto, PersistedState, Preferences,
    PublishInput, Subscription, STATE_VERSION,
};
use crate::mqtt::{ControlMessage, PublishCommand, WorkerChannels, WorkerHandle};
use crate::storage::{self, ExportRow, PasswordStore};

mod dto;
mod validation;

use dto::{build_export_row, build_message_dto};
use validation::{
    immutable_changes, normalize_connection_input, validate_persisted_state, validate_preferences,
    validate_publish, PasswordAction,
};

/// Event sink abstraction so `AppState` can be unit-tested without a Tauri
/// runtime. The real implementation (`commands::TauriEventSink`) emits Tauri
/// events; tests record them in memory.
pub trait EventSink: Send + Sync {
    fn connection_status(&self, status: ConnectionStatusDto);
    fn message_batch(&self, messages: Vec<MessageDto>);
    fn subscription_error(&self, connection_id: &str, filter: &str, error: &str);
}

/// Shared application state managed by Tauri. Cheap to clone (`Arc` inside).
#[derive(Clone)]
pub struct AppState {
    inner: Arc<Inner>,
}

struct Inner {
    core: Mutex<Core>,
    ops_lock: tokio::sync::Mutex<()>,
    next_message_id: AtomicU64,
    sink: Arc<dyn EventSink>,
    passwords: Arc<dyn PasswordStore>,
    data_dir: PathBuf,
}

struct Core {
    connections: Vec<ConnectionRecord>,
    categories: Vec<Category>,
    preferences: Preferences,
    buffers: HashMap<String, MessageBuffer>,
    statuses: HashMap<String, ConnectionStatusDto>,
    workers: HashMap<String, WorkerHandle>,
    generations: HashMap<String, u64>,
    /// `(connectionId, messageId)` pairs awaiting the next 80ms batch flush.
    pending_batch: Vec<(String, u64)>,
    load_error: Option<String>,
}

impl Core {
    fn empty() -> Self {
        Self {
            connections: Vec::new(),
            categories: Vec::new(),
            preferences: Preferences::default(),
            buffers: HashMap::new(),
            statuses: HashMap::new(),
            workers: HashMap::new(),
            generations: HashMap::new(),
            pending_batch: Vec::new(),
            load_error: None,
        }
    }

    fn bootstrap(data_dir: &std::path::Path) -> Self {
        let mut core = Core::empty();
        if let Err(error) = std::fs::create_dir_all(data_dir) {
            core.load_error = Some(tr(
                format!(
                    "无法创建应用数据目录（{}）：{error}。请检查权限后重启应用。",
                    data_dir.display()
                ),
                format!(
                    "Cannot create the app data directory ({}): {error}. Check permissions and restart the app.",
                    data_dir.display()
                ),
            ));
            return core;
        }
        match storage::load_state(data_dir) {
            Ok(Some(persisted)) => match validate_persisted_state(&persisted) {
                Ok(()) => core.apply_persisted(persisted),
                Err(reason) => {
                    core.load_error = Some(tr(
                        format!(
                            "状态文件校验失败：{reason}。原文件已保留（{}），请修复或移走该文件后重启应用。",
                            storage::state_path(data_dir).display()
                        ),
                        format!(
                            "State file validation failed: {reason}. The original file was kept ({}); fix or move it away, then restart the app.",
                            storage::state_path(data_dir).display()
                        ),
                    ));
                }
            },
            Ok(None) => {
                // First launch: create a version-1 default file so the shape is
                // visible on disk. A failure here is reported via bootstrap and
                // never overwrites anything.
                if let Err(error) = storage::save_state(data_dir, &PersistedState::default()) {
                    core.load_error = Some(tr(
                        format!(
                            "初始化状态文件失败：{error}。请检查磁盘权限或可用空间后重启应用。"
                        ),
                        format!(
                            "Failed to initialize the state file: {error}. Check disk permissions or free space and restart the app."
                        ),
                    ));
                }
            }
            Err(error) => {
                core.load_error = Some(tr(
                    format!(
                        "状态文件读取失败：{error}。原文件已保留，请修复或移走该文件后重启应用。"
                    ),
                    format!(
                        "Failed to read the state file: {error}. The original file was kept; fix or move it away, then restart the app."
                    ),
                ));
            }
        }
        core
    }

    fn apply_persisted(&mut self, persisted: PersistedState) {
        let limit = persisted.preferences.message_limit_per_connection as usize;
        self.preferences = persisted.preferences;
        self.connections = persisted.connections;
        self.categories = persisted.categories;
        self.statuses.clear();
        self.buffers.clear();
        self.workers.clear();
        self.generations.clear();
        for record in &self.connections {
            let id = record.config.id.clone();
            self.buffers.insert(id.clone(), MessageBuffer::new(limit));
            self.statuses.insert(
                id.clone(),
                ConnectionStatusDto::new(&id, ConnectionStatus::Disconnected),
            );
            self.generations.insert(id, 0);
        }
    }

    fn status_for(&self, connection_id: &str) -> ConnectionStatusDto {
        self.statuses
            .get(connection_id)
            .cloned()
            .unwrap_or_else(|| {
                ConnectionStatusDto::new(connection_id, ConnectionStatus::Disconnected)
            })
    }

    fn is_active(&self, connection_id: &str) -> bool {
        self.workers.contains_key(connection_id)
            || self
                .statuses
                .get(connection_id)
                .map(|status| status.status != ConnectionStatus::Disconnected)
                .unwrap_or(false)
    }

    /// Increment and return the connection's worker generation.
    fn bump_generation(&mut self, connection_id: &str) -> u64 {
        let entry = self
            .generations
            .entry(connection_id.to_string())
            .or_insert(0);
        *entry += 1;
        *entry
    }

    /// Snapshot of the persisted document (`state.json` shape) from memory.
    fn persisted(&self) -> PersistedState {
        PersistedState {
            version: STATE_VERSION,
            connections: self.connections.clone(),
            categories: self.categories.clone(),
            preferences: self.preferences.clone(),
        }
    }

    /// Replace a connection's runtime status and return the DTO. This only
    /// updates the status dictionary; the caller decides whether to emit it.
    fn set_status(&mut self, dto: ConnectionStatusDto) -> ConnectionStatusDto {
        self.statuses.insert(dto.connection_id.clone(), dto.clone());
        dto
    }

    /// True when `generation` is the live worker generation of an existing
    /// connection. Guards every worker-originated status/message write.
    fn is_current(&self, connection_id: &str, generation: u64) -> bool {
        self.generations.get(connection_id) == Some(&generation)
            && self
                .connections
                .iter()
                .any(|record| record.config.id == connection_id)
    }
}

fn ensure_loaded(core: &Core) -> Result<(), String> {
    match &core.load_error {
        Some(error) => Err(error.clone()),
        None => Ok(()),
    }
}

impl AppState {
    /// Build the state from `data_dir`. Never panics on a corrupt or unreadable
    /// state file: the error is stored and returned by `get_bootstrap` (and by
    /// every other command) while the original file stays untouched.
    pub fn initialize(
        data_dir: PathBuf,
        passwords: Arc<dyn PasswordStore>,
        sink: Arc<dyn EventSink>,
    ) -> AppState {
        let core = Core::bootstrap(&data_dir);
        i18n::set_preference(core.preferences.language);
        AppState {
            inner: Arc::new(Inner {
                core: Mutex::new(core),
                ops_lock: tokio::sync::Mutex::new(()),
                next_message_id: AtomicU64::new(1),
                sink,
                passwords,
                data_dir,
            }),
        }
    }

    /// State that cannot be initialized at all (e.g. `app_data_dir()` failed).
    pub fn failed(
        message: String,
        passwords: Arc<dyn PasswordStore>,
        sink: Arc<dyn EventSink>,
    ) -> AppState {
        let mut core = Core::empty();
        core.load_error = Some(message);
        AppState {
            inner: Arc::new(Inner {
                core: Mutex::new(core),
                ops_lock: tokio::sync::Mutex::new(()),
                next_message_id: AtomicU64::new(1),
                sink,
                passwords,
                data_dir: PathBuf::new(),
            }),
        }
    }

    fn lock_core(&self) -> MutexGuard<'_, Core> {
        self.inner
            .core
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    // -----------------------------------------------------------------------
    // Bootstrapping
    // -----------------------------------------------------------------------

    pub fn get_bootstrap(&self) -> Result<Bootstrap, String> {
        let core = self.lock_core();
        ensure_loaded(&core)?;
        let statuses = core
            .connections
            .iter()
            .map(|record| core.status_for(&record.config.id))
            .collect();
        Ok(Bootstrap {
            version: STATE_VERSION,
            connections: core.connections.clone(),
            categories: core.categories.clone(),
            preferences: core.preferences.clone(),
            statuses,
        })
    }

    // -----------------------------------------------------------------------
    // Connections: save / delete / connect / disconnect
    // -----------------------------------------------------------------------

    pub async fn save_connection(
        &self,
        input: ConnectionInput,
    ) -> Result<ConnectionRecord, String> {
        let _guard = self.inner.ops_lock.lock().await;

        let (existing_idx, existing, active) = {
            let core = self.lock_core();
            ensure_loaded(&core)?;
            let idx = input
                .id
                .as_deref()
                .and_then(|id| core.connections.iter().position(|c| c.config.id == id));
            let existing = idx.map(|index| core.connections[index].clone());
            let active = existing
                .as_ref()
                .map(|record| core.is_active(&record.config.id))
                .unwrap_or(false);
            (idx, existing, active)
        };

        // New connections always get a backend-generated UUID; an input id that
        // matches no existing record is ignored (new connection).
        let id = match &existing {
            Some(record) => record.config.id.clone(),
            None => uuid::Uuid::new_v4().to_string(),
        };
        let normalized = normalize_connection_input(&input, id.clone())?;
        let new_config = normalized.config;
        let password_input = normalized.password;

        let old_has_password = existing
            .as_ref()
            .map(|record| record.has_password)
            .unwrap_or(false);
        let password_action = match password_input.as_deref() {
            None => PasswordAction::Keep,
            Some("") => PasswordAction::Clear,
            Some(password) => PasswordAction::Set(password.to_string()),
        };

        if let Some(old) = &existing {
            if active {
                let changed = immutable_changes(&old.config, &new_config);
                if !changed.is_empty() {
                    let separator = tr("、", ", ");
                    return Err(tr(
                        format!(
                            "连接进行中，不能修改连接参数：{}。请先断开连接后再修改。",
                            changed.join(&separator)
                        ),
                        format!(
                            "Cannot change connection settings while connected: {}. Disconnect first, then try again.",
                            changed.join(&separator)
                        ),
                    ));
                }
                match &password_action {
                    PasswordAction::Set(_) => {
                        return Err(tr(
                            "连接进行中，不能修改密码。请先断开连接后再修改。",
                            "Cannot change the password while connected. Disconnect first, then try again.",
                        ));
                    }
                    PasswordAction::Clear if old_has_password => {
                        return Err(tr(
                            "连接进行中，不能清除已保存的密码。请先断开连接后再修改。",
                            "Cannot clear the saved password while connected. Disconnect first, then try again.",
                        ));
                    }
                    _ => {}
                }
            }
        }

        let new_has_password = match &password_action {
            PasswordAction::Keep => old_has_password,
            PasswordAction::Clear => false,
            PasswordAction::Set(_) => true,
        };

        // Apply the Keychain change first, keeping enough information to roll
        // back if writing state.json fails.
        let previous_password = match &password_action {
            PasswordAction::Keep => None,
            _ => self.inner.passwords.get(&id).unwrap_or(None),
        };
        let mut password_touched = false;
        match &password_action {
            PasswordAction::Keep => {}
            PasswordAction::Clear => {
                self.inner.passwords.delete(&id).map_err(|error| {
                    tr(
                        format!("清除钥匙串中的密码失败：{error}"),
                        format!("Failed to clear the password from the Keychain: {error}"),
                    )
                })?;
                password_touched = true;
            }
            PasswordAction::Set(password) => {
                self.inner.passwords.set(&id, password).map_err(|error| {
                    tr(
                        format!("写入钥匙串密码失败：{error}"),
                        format!("Failed to write the password to the Keychain: {error}"),
                    )
                })?;
                password_touched = true;
            }
        }

        let new_record = ConnectionRecord::new(new_config.clone(), new_has_password);
        let persisted = {
            let core = self.lock_core();
            let mut persisted = core.persisted();
            match existing_idx {
                Some(index) => persisted.connections[index] = new_record.clone(),
                None => persisted.connections.push(new_record.clone()),
            }
            persisted
        };

        if let Err(error) = storage::save_state(&self.inner.data_dir, &persisted) {
            if password_touched {
                match previous_password {
                    Some(previous) => {
                        let _ = self.inner.passwords.set(&id, &previous);
                    }
                    None => {
                        let _ = self.inner.passwords.delete(&id);
                    }
                }
            }
            return Err(error);
        }

        {
            let mut core = self.lock_core();
            match existing_idx {
                Some(index) => core.connections[index] = new_record.clone(),
                None => {
                    let limit = core.preferences.message_limit_per_connection as usize;
                    core.connections.push(new_record.clone());
                    core.buffers
                        .entry(id.clone())
                        .or_insert_with(|| MessageBuffer::new(limit));
                    core.set_status(ConnectionStatusDto::new(
                        &id,
                        ConnectionStatus::Disconnected,
                    ));
                    core.generations.insert(id.clone(), 0);
                }
            }

            let subscriptions_changed = existing
                .as_ref()
                .map(|old| old.config.subscriptions != new_record.config.subscriptions)
                .unwrap_or(false);
            if active && subscriptions_changed {
                if let Some(worker) = core.workers.get(&id) {
                    let _ = worker.control_tx.send(ControlMessage::SubscriptionsChanged);
                }
            }
        }

        Ok(new_record)
    }

    pub async fn delete_connection(&self, id: &str) -> Result<(), String> {
        let _guard = self.inner.ops_lock.lock().await;

        let persisted = {
            let core = self.lock_core();
            ensure_loaded(&core)?;
            let index = core
                .connections
                .iter()
                .position(|record| record.config.id == id)
                .ok_or_else(|| {
                    tr(
                        format!("连接不存在：{id}"),
                        format!("Connection not found: {id}"),
                    )
                })?;
            let mut persisted = core.persisted();
            persisted.connections.remove(index);
            persisted
        };

        // Persist first: a failed write leaves the in-memory connection intact.
        storage::save_state(&self.inner.data_dir, &persisted)?;

        let old_worker = {
            let mut core = self.lock_core();
            let index = core
                .connections
                .iter()
                .position(|record| record.config.id == id)
                .ok_or_else(|| {
                    tr(
                        format!("连接不存在：{id}"),
                        format!("Connection not found: {id}"),
                    )
                })?;
            core.connections.remove(index);
            core.buffers.remove(id);
            core.statuses.remove(id);
            core.pending_batch.retain(|(cid, _)| cid != id);
            core.generations.remove(id);
            core.workers.remove(id)
        };

        // Invalidate and stop the old worker (generation was removed above, so
        // nothing it does from now on can write state or messages).
        if let Some(worker) = old_worker {
            self.stop_worker(worker).await;
        }

        // Delete the credential even if hasPassword said false: this also
        // cleans up a stale Keychain entry for the (random UUID) account.
        self.inner
            .passwords
            .delete(id)
            .map_err(|error| {
                tr(
                    format!(
                        "连接已删除，但清除钥匙串凭据失败：{error}。请在「钥匙串访问」中手动删除 service={} account={id} 的条目。",
                        storage::KEYCHAIN_SERVICE
                    ),
                    format!(
                        "The connection was deleted, but clearing its Keychain credential failed: {error}. In Keychain Access, remove the item with service={} account={id} manually.",
                        storage::KEYCHAIN_SERVICE
                    ),
                )
            })?;

        Ok(())
    }

    pub async fn connect(&self, id: &str) -> Result<(), String> {
        let _guard = self.inner.ops_lock.lock().await;

        let (old_worker, generation, config, has_password) = {
            let mut core = self.lock_core();
            ensure_loaded(&core)?;
            let index = core
                .connections
                .iter()
                .position(|record| record.config.id == id)
                .ok_or_else(|| {
                    tr(
                        format!("连接不存在：{id}"),
                        format!("Connection not found: {id}"),
                    )
                })?;
            let record = core.connections[index].clone();
            let old_worker = core.workers.remove(id);
            let generation = core.bump_generation(id);
            let dto = core.set_status(ConnectionStatusDto::new(id, ConnectionStatus::Connecting));
            self.inner.sink.connection_status(dto);
            (old_worker, generation, record.config, record.has_password)
        };

        // Stop the previous worker before starting the new one.
        if let Some(worker) = old_worker {
            self.stop_worker(worker).await;
        }

        let password = if has_password {
            match self.inner.passwords.get(id) {
                Ok(Some(password)) => Some(password),
                Ok(None) => {
                    let message = tr(
                        "未能从钥匙串读取已保存的密码：条目不存在。请重新编辑该连接并填写密码后再连接。",
                        "Could not read the saved password from the Keychain: the item does not exist. Edit the connection and enter a password again before connecting.",
                    );
                    self.fail_connecting(id, generation, &message);
                    return Err(message.to_string());
                }
                Err(error) => {
                    let message = tr(
                        format!("读取已保存的密码失败：{error}"),
                        format!("Failed to read the saved password: {error}"),
                    );
                    self.fail_connecting(id, generation, &message);
                    return Err(message);
                }
            }
        } else {
            None
        };

        let (control_tx, control_rx) = tokio::sync::mpsc::unbounded_channel();
        let (publish_tx, publish_rx) = tokio::sync::mpsc::unbounded_channel();
        let (start_tx, start_rx) = oneshot::channel();
        let join = tokio::spawn(crate::mqtt::run_worker(
            self.clone(),
            id.to_string(),
            generation,
            config,
            password,
            WorkerChannels {
                control_rx,
                publish_rx,
            },
            start_rx,
        ));
        {
            let mut core = self.lock_core();
            core.workers.insert(
                id.to_string(),
                WorkerHandle {
                    generation,
                    control_tx,
                    publish_tx,
                    join,
                },
            );
        }
        // Let the worker start only after its handle is registered.
        let _ = start_tx.send(());
        Ok(())
    }

    pub async fn disconnect(&self, id: &str) -> Result<(), String> {
        let _guard = self.inner.ops_lock.lock().await;

        let old_worker = {
            let mut core = self.lock_core();
            ensure_loaded(&core)?;
            if !core.connections.iter().any(|record| record.config.id == id) {
                return Err(tr(
                    format!("连接不存在：{id}"),
                    format!("Connection not found: {id}"),
                ));
            }
            let old_worker = core.workers.remove(id);
            core.bump_generation(id);
            let current = core.status_for(id);
            let changed = old_worker.is_some()
                || current.status != ConnectionStatus::Disconnected
                || current.error.is_some()
                || current.retry_in_ms.is_some();
            let dto = core.set_status(ConnectionStatusDto::new(id, ConnectionStatus::Disconnected));
            if changed {
                self.inner.sink.connection_status(dto);
            }
            old_worker
        };

        if let Some(worker) = old_worker {
            self.stop_worker(worker).await;
        }
        Ok(())
    }

    /// Ask a worker to stop gracefully (disconnect packet), awaiting its exit
    /// for up to ~1.5s, then aborting it. The caller has already invalidated
    /// its generation, so it cannot write state even before it exits.
    async fn stop_worker(&self, handle: WorkerHandle) {
        let WorkerHandle {
            control_tx,
            mut join,
            ..
        } = handle;
        let _ = control_tx.send(ControlMessage::Stop);
        drop(control_tx);
        if tokio::time::timeout(std::time::Duration::from_millis(1500), &mut join)
            .await
            .is_err()
        {
            join.abort();
            let _ = tokio::time::timeout(std::time::Duration::from_millis(300), &mut join).await;
        }
    }

    fn fail_connecting(&self, id: &str, generation: u64, message: &str) {
        let mut core = self.lock_core();
        if !core.is_current(id, generation) {
            return;
        }
        let dto = core.set_status(
            ConnectionStatusDto::new(id, ConnectionStatus::Disconnected).with_error(message),
        );
        self.inner.sink.connection_status(dto);
    }

    // -----------------------------------------------------------------------
    // Worker-facing, generation-guarded hooks
    // -----------------------------------------------------------------------

    /// Current subscriptions for a worker generation, if still current.
    pub fn subscriptions_for(
        &self,
        connection_id: &str,
        generation: u64,
    ) -> Option<Vec<Subscription>> {
        let core = self.lock_core();
        if !core.is_current(connection_id, generation) {
            return None;
        }
        core.connections
            .iter()
            .find(|record| record.config.id == connection_id)
            .map(|record| record.config.subscriptions.clone())
    }

    /// Mark the connection connected (called on CONNACK) and return the
    /// subscriptions to subscribe to. Returns `None` if this worker is stale.
    pub fn on_connected(&self, connection_id: &str, generation: u64) -> Option<Vec<Subscription>> {
        let mut core = self.lock_core();
        if !core.is_current(connection_id, generation) {
            return None;
        }
        let subscriptions = core
            .connections
            .iter()
            .find(|record| record.config.id == connection_id)?
            .config
            .subscriptions
            .clone();
        let dto = core.set_status(ConnectionStatusDto::new(
            connection_id,
            ConnectionStatus::Connected,
        ));
        self.inner.sink.connection_status(dto);
        Some(subscriptions)
    }

    /// Emit `reconnecting`; `retry_in_ms` is set while waiting for the backoff
    /// timer and cleared when the retry attempt starts.
    pub fn set_reconnecting(
        &self,
        connection_id: &str,
        generation: u64,
        error: &str,
        retry_in_ms: Option<u64>,
    ) -> bool {
        let mut core = self.lock_core();
        if !core.is_current(connection_id, generation) {
            return false;
        }
        let dto = core.set_status(
            ConnectionStatusDto::new(connection_id, ConnectionStatus::Reconnecting)
                .with_error(error)
                .with_retry(retry_in_ms),
        );
        self.inner.sink.connection_status(dto);
        true
    }

    /// Worker exit hook. If auto-reconnect is disabled the worker leaves with
    /// an error; this publishes `disconnected` + error and frees the active
    /// slot. A stale generation (manual disconnect/delete/reconnect) is a no-op.
    pub fn worker_exited(&self, connection_id: &str, generation: u64, error: Option<String>) {
        let mut core = self.lock_core();
        if !core.is_current(connection_id, generation) {
            return;
        }
        let is_own_handle = core
            .workers
            .get(connection_id)
            .map(|handle| handle.generation == generation)
            .unwrap_or(false);
        if is_own_handle {
            core.workers.remove(connection_id);
        }
        let mut dto = ConnectionStatusDto::new(connection_id, ConnectionStatus::Disconnected);
        dto.error = error;
        let dto = core.set_status(dto);
        self.inner.sink.connection_status(dto);
    }

    pub fn emit_subscription_error(
        &self,
        connection_id: &str,
        generation: u64,
        filter: &str,
        error: &str,
    ) -> bool {
        let core = self.lock_core();
        if !core.is_current(connection_id, generation) {
            return false;
        }
        self.inner
            .sink
            .subscription_error(connection_id, filter, error);
        true
    }

    /// Append one incoming PUBLISH to the connection's buffer, assigning the
    /// next global id. Returns false if this worker generation is stale (the
    /// message is dropped, satisfying "old workers never write messages").
    pub fn record_incoming(
        &self,
        connection_id: &str,
        generation: u64,
        incoming: IncomingMessage,
    ) -> bool {
        let mut core = self.lock_core();
        if core.load_error.is_some() || !core.is_current(connection_id, generation) {
            return false;
        }
        if !core.buffers.contains_key(connection_id) {
            return false;
        }

        let message_id = self.inner.next_message_id.fetch_add(1, Ordering::SeqCst);
        let stored = StoredMessage {
            id: message_id,
            connection_id: connection_id.to_string(),
            received_at: incoming.received_at,
            topic: incoming.topic,
            qos: incoming.qos.min(2),
            retain: incoming.retain,
            payload: incoming.payload,
            processing_cache: None,
        };
        if let Some(buffer) = core.buffers.get_mut(connection_id) {
            buffer.push(stored);
        }
        core.pending_batch
            .push((connection_id.to_string(), message_id));
        true
    }

    // -----------------------------------------------------------------------
    // Messages: snapshot, batch flush, clear
    // -----------------------------------------------------------------------

    /// Snapshot messages as DTOs, ascending by global id. `None` = all
    /// connections. Category ids and processing fields are computed from the
    /// *current* rules / chains at DTO build time.
    pub fn get_messages(&self, connection_id: Option<&str>) -> Result<Vec<MessageDto>, String> {
        let mut core = self.lock_core();
        ensure_loaded(&core)?;
        let Core {
            connections,
            categories,
            buffers,
            ..
        } = &mut *core;

        // `Some(id)` selects one connection, `None` selects all; the decoration
        // loop is shared so both paths always use the same DTO rules.
        let targets: Vec<&ConnectionRecord> = match connection_id {
            Some(cid) => connections
                .iter()
                .filter(|record| record.config.id == cid)
                .collect(),
            None => connections.iter().collect(),
        };
        let mut dtos: Vec<MessageDto> = Vec::new();
        for record in targets {
            let Some(buffer) = buffers.get_mut(&record.config.id) else {
                continue;
            };
            for stored in buffer.iter_mut() {
                dtos.push(build_message_dto(
                    stored,
                    &record.config.processing_chain,
                    categories,
                ));
            }
        }
        dtos.sort_by_key(|dto| dto.id);
        Ok(dtos)
    }

    /// Drain the pending batch and build fresh DTOs for it (current category
    /// rules and processing chains). Returns the number of DTOs emitted.
    pub fn flush_pending_batch(&self) -> usize {
        let messages = {
            let mut core = self.lock_core();
            if core.pending_batch.is_empty() {
                return 0;
            }
            let pending = std::mem::take(&mut core.pending_batch);
            let Core {
                connections,
                categories,
                buffers,
                ..
            } = &mut *core;
            let mut messages = Vec::with_capacity(pending.len());
            for (connection_id, message_id) in pending {
                let Some(record) = connections
                    .iter()
                    .find(|record| record.config.id == connection_id)
                else {
                    continue;
                };
                let Some(buffer) = buffers.get_mut(&connection_id) else {
                    continue;
                };
                let Some(stored) = buffer.get_mut(message_id) else {
                    // Evicted before the flush (or cleared) -> not emitted.
                    continue;
                };
                messages.push(build_message_dto(
                    stored,
                    &record.config.processing_chain,
                    categories,
                ));
            }
            messages
        };
        let count = messages.len();
        if count > 0 {
            self.inner.sink.message_batch(messages);
        }
        count
    }

    /// Clear message buffers. `None` clears every connection; `Some(id)` only
    /// that connection. Never touches subscriptions, categories or status.
    pub fn clear_messages(&self, connection_id: Option<&str>) -> Result<(), String> {
        let mut core = self.lock_core();
        ensure_loaded(&core)?;
        match connection_id {
            Some(cid) => {
                if let Some(buffer) = core.buffers.get_mut(cid) {
                    buffer.clear();
                }
                core.pending_batch.retain(|(id, _)| id != cid);
            }
            None => {
                for buffer in core.buffers.values_mut() {
                    buffer.clear();
                }
                core.pending_batch.clear();
            }
        }
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Categories
    // -----------------------------------------------------------------------

    pub async fn save_category(&self, input: CategoryInput) -> Result<Category, String> {
        let _guard = self.inner.ops_lock.lock().await;
        ensure_loaded(&self.lock_core())?;

        let name = input.name.trim();
        if name.is_empty() {
            return Err(tr("分类名称不能为空", "Category name is required"));
        }
        categories::validate_color(&input.color)?;
        for (index, filter) in input.filters.iter().enumerate() {
            categories::validate_filter(filter).map_err(|error| {
                tr(
                    format!("第 {} 条 topic 规则不合法：{error}", index + 1),
                    format!("Topic rule {} is invalid: {error}", index + 1),
                )
            })?;
        }

        let (existing_idx, mut categories_vec, mut persisted) = {
            let core = self.lock_core();
            ensure_loaded(&core)?;
            let existing_idx = input.id.as_deref().and_then(|id| {
                core.categories
                    .iter()
                    .position(|category| category.id == id)
            });
            (existing_idx, core.categories.clone(), core.persisted())
        };

        let id = match existing_idx {
            Some(index) => categories_vec[index].id.clone(),
            None => uuid::Uuid::new_v4().to_string(),
        };
        let category = Category {
            id,
            name: name.to_string(),
            color: input.color.trim().to_string(),
            filters: input.filters.clone(),
        };
        match existing_idx {
            Some(index) => categories_vec[index] = category.clone(),
            None => categories_vec.push(category.clone()),
        }

        persisted.categories = categories_vec.clone();
        storage::save_state(&self.inner.data_dir, &persisted)?;

        {
            let mut core = self.lock_core();
            core.categories = categories_vec;
        }
        Ok(category)
    }

    pub async fn delete_category(&self, id: &str) -> Result<(), String> {
        let _guard = self.inner.ops_lock.lock().await;

        // Two-phase like `save_category`: prepare the candidate under the core
        // lock, release it, do the slow fsync/rename with the lock released so
        // workers can keep receiving/flushing messages, then commit briefly.
        let (categories_vec, persisted) = {
            let core = self.lock_core();
            ensure_loaded(&core)?;
            let index = core
                .categories
                .iter()
                .position(|category| category.id == id)
                .ok_or_else(|| {
                    tr(
                        format!("分类不存在：{id}"),
                        format!("Category not found: {id}"),
                    )
                })?;
            let mut categories_vec = core.categories.clone();
            categories_vec.remove(index);
            let mut persisted = core.persisted();
            persisted.categories = categories_vec.clone();
            (categories_vec, persisted)
        };

        storage::save_state(&self.inner.data_dir, &persisted)?;

        {
            let mut core = self.lock_core();
            core.categories = categories_vec;
        }
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Preferences
    // -----------------------------------------------------------------------

    pub async fn update_preferences(
        &self,
        preferences: Preferences,
    ) -> Result<Preferences, String> {
        let _guard = self.inner.ops_lock.lock().await;
        ensure_loaded(&self.lock_core())?;

        validate_preferences(&preferences)?;
        let persisted = {
            let core = self.lock_core();
            ensure_loaded(&core)?;
            let mut persisted = core.persisted();
            persisted.preferences = preferences.clone();
            persisted
        };
        // Persist before applying: a failed write leaves memory and buffers as-is.
        storage::save_state(&self.inner.data_dir, &persisted)?;

        {
            let mut core = self.lock_core();
            core.preferences = preferences.clone();
            let limit = preferences.message_limit_per_connection as usize;
            for buffer in core.buffers.values_mut() {
                buffer.set_limit(limit);
            }
        }
        i18n::set_preference(preferences.language);
        Ok(preferences)
    }

    // -----------------------------------------------------------------------
    // Publish
    // -----------------------------------------------------------------------

    /// Send exactly one MQTT PUBLISH on the current connection's session.
    ///
    /// The request is routed to the worker that owns the live rumqttc client;
    /// it never bypasses worker generation/status. Offline or reconnecting
    /// connections reject the request immediately — packets are not queued for
    /// later delivery. `Ok(())` means the packet was accepted by the local
    /// connection (QoS 0) or queued for its MQTT QoS flow (QoS 1/2); it does
    /// not claim that the broker acknowledged it.
    pub async fn publish_message(&self, input: PublishInput) -> Result<(), String> {
        let validated = validate_publish(&input)?;
        // Serialize with connect/disconnect/delete so a send cannot race a
        // worker replacement. The worker only touches `core`, never this lock.
        let _guard = self.inner.ops_lock.lock().await;

        let (connection_name, publish_tx) = {
            let core = self.lock_core();
            ensure_loaded(&core)?;
            let connection_name = core
                .connections
                .iter()
                .find(|record| record.config.id == input.connection_id)
                .map(|record| record.config.name.clone())
                .ok_or_else(|| {
                    tr(
                        format!("连接不存在：{}", input.connection_id),
                        format!("Connection not found: {}", input.connection_id),
                    )
                })?;
            if core.status_for(&input.connection_id).status != ConnectionStatus::Connected {
                return Err(tr(
                    format!("服务「{connection_name}」当前未连接，报文未发送。请先连接后再试。"),
                    format!(
                        "Service “{connection_name}” is not connected; the message was not sent. Connect it and try again."
                    ),
                ));
            }
            let worker = core.workers.get(&input.connection_id).ok_or_else(|| {
                tr(
                    format!("服务「{connection_name}」的连接尚未就绪，报文未发送。请稍后重试。"),
                    format!(
                        "The connection for service “{connection_name}” is not ready; the message was not sent. Try again shortly."
                    ),
                )
            })?;
            (connection_name, worker.publish_tx.clone())
        };

        let (reply_tx, reply_rx) = oneshot::channel();
        let command = PublishCommand {
            topic: validated.topic,
            payload: validated.payload,
            qos: validated.qos,
            retain: validated.retain,
            reply: reply_tx,
        };
        if publish_tx.send(command).is_err() {
            return Err(tr(
                format!("服务「{connection_name}」的连接已断开，报文未发送。请确认连接状态后重试。"),
                format!(
                    "The connection for service “{connection_name}” was closed; the message was not sent. Check the connection state and try again."
                ),
            ));
        }

        match tokio::time::timeout(std::time::Duration::from_secs(8), reply_rx).await {
            Ok(Ok(Ok(()))) => Ok(()),
            Ok(Ok(Err(error))) => Err(error),
            Ok(Err(_)) => Err(tr(
                format!(
                    "服务「{connection_name}」的连接状态已变化，发送未完成。请确认连接状态后重试。"
                ),
                format!(
                    "The connection state for service “{connection_name}” changed; sending did not complete. Check the connection state and try again."
                ),
            )),
            Err(_) => Err(tr(
                format!(
                    "等待服务「{connection_name}」发送报文超时，报文可能未发出。请确认连接状态后重试。"
                ),
                format!(
                    "Timed out waiting for service “{connection_name}” to send the message; it may not have been sent. Check the connection state and try again."
                ),
            )),
        }
    }

    // -----------------------------------------------------------------------
    // Export
    // -----------------------------------------------------------------------

    /// Export exactly the given message ids, in the given order, using their
    /// full raw payloads from the buffer plus the current processing chain.
    pub fn export_messages(&self, request: ExportRequest) -> Result<(), String> {
        ensure_loaded(&self.lock_core())?;

        if request.message_ids.is_empty() {
            return Err(tr(
                "当前筛选结果为空，没有可导出的报文",
                "No messages match the current filters; nothing to export",
            ));
        }
        if request.path.trim().is_empty() {
            return Err(tr("导出路径不能为空", "Export path is required"));
        }

        let rows = {
            let mut core = self.lock_core();
            ensure_loaded(&core)?;
            let Core {
                connections,
                buffers,
                ..
            } = &mut *core;

            // id -> connection id index over the full current buffer.
            let mut index: HashMap<u64, String> = HashMap::new();
            for (connection_id, buffer) in buffers.iter() {
                for stored in buffer.iter() {
                    index.insert(stored.id, connection_id.clone());
                }
            }

            let mut missing: Vec<u64> = Vec::new();
            for id in &request.message_ids {
                if !index.contains_key(id) {
                    missing.push(*id);
                }
            }
            if !missing.is_empty() {
                let shown: Vec<String> = missing.iter().take(10).map(u64::to_string).collect();
                let extra = if missing.len() > 10 {
                    tr(
                        format!(" 等共 {} 条", missing.len()),
                        format!(" and {} more in total", missing.len()),
                    )
                } else {
                    String::new()
                };
                let separator = tr("、", ", ");
                return Err(tr(
                    format!(
                        "导出失败：找不到 messageId 为 {}{} 的报文（可能已被清空或超出缓冲上限），请刷新后重试。",
                        shown.join(&separator),
                        extra
                    ),
                    format!(
                        "Export failed: messages with messageId {}{} were not found (they may have been cleared or exceeded the buffer limit). Refresh and try again.",
                        shown.join(&separator),
                        extra
                    ),
                ));
            }

            let mut rows: Vec<ExportRow> = Vec::with_capacity(request.message_ids.len());
            for id in &request.message_ids {
                let connection_id = &index[id];
                let Some(record) = connections
                    .iter()
                    .find(|record| record.config.id == *connection_id)
                else {
                    continue;
                };
                let Some(buffer) = buffers.get_mut(connection_id) else {
                    continue;
                };
                let Some(stored) = buffer.get_mut(*id) else {
                    continue;
                };
                rows.push(build_export_row(
                    stored,
                    &record.config.name,
                    &record.config.processing_chain,
                ));
            }
            rows
        };

        let exported_at_ms = chrono::Utc::now().timestamp_millis();
        let bytes =
            storage::build_export_bytes(request.format, &rows, &request.filters, exported_at_ms)?;
        storage::write_export_file(&request.path, &bytes)
    }
}

#[cfg(test)]
mod e2e_tests;
#[cfg(test)]
mod tests;
