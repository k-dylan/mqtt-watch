//! Application state: the single source of truth for connections, runtime
//! status, categories, preferences, processing chains and message buffers.
//!
//! Locking model:
//! * `ops_lock` (async) serializes every operation that mutates state.json or
//!   the connection lifecycle (save/delete connection or category, preferences,
//!   connect, disconnect). It may be held across awaits.
//! * `core` (sync `Mutex`) guards the in-memory data and is only held for short,
//!   non-async sections. Status events are emitted while it is held so that
//!   event order matches mutation order; a worker whose generation is stale can
//!   never write status/messages after a newer generation took over.
//! * Message-batch events are emitted by the single batch flusher task
//!   (`mqtt::spawn_batch_flusher`), outside the lock.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use tokio::sync::oneshot;

use crate::buffer::{MessageBuffer, ProcessingCache, StoredMessage};
use crate::categories;
use crate::models::{
    Bootstrap, Category, CategoryInput, ConnectionConfig, ConnectionInput, ConnectionRecord,
    ConnectionStatus, ConnectionStatusDto, ExportRequest, IncomingMessage, MessageDto,
    PersistedState, Preferences, ProcessingStatus, ProcessorStep, Subscription, MAX_MESSAGE_LIMIT,
    MIN_MESSAGE_LIMIT, STATE_VERSION,
};
use crate::mqtt::{ControlMessage, WorkerHandle};
use crate::processors::{self, ProcessingOutcome};
use crate::storage::{self, ExportRow, PasswordStore};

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
            core.load_error = Some(format!(
                "无法创建应用数据目录（{}）：{error}。请检查权限后重启应用。",
                data_dir.display()
            ));
            return core;
        }
        match storage::load_state(data_dir) {
            Ok(Some(persisted)) => match validate_persisted_state(&persisted) {
                Ok(()) => core.apply_persisted(persisted),
                Err(reason) => {
                    core.load_error = Some(format!(
                        "状态文件校验失败：{reason}。原文件已保留（{}），请修复或移走该文件后重启应用。",
                        storage::state_path(data_dir).display()
                    ));
                }
            },
            Ok(None) => {
                // First launch: create a version-1 default file so the shape is
                // visible on disk. A failure here is reported via bootstrap and
                // never overwrites anything.
                if let Err(error) = storage::save_state(data_dir, &PersistedState::default()) {
                    core.load_error = Some(format!(
                        "初始化状态文件失败：{error}。请检查磁盘权限或可用空间后重启应用。"
                    ));
                }
            }
            Err(error) => {
                core.load_error = Some(format!(
                    "状态文件读取失败：{error}。原文件已保留，请修复或移走该文件后重启应用。"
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
                ConnectionStatusDto {
                    connection_id: id.clone(),
                    status: ConnectionStatus::Disconnected,
                    error: None,
                    retry_in_ms: None,
                },
            );
            self.generations.insert(id, 0);
        }
    }

    fn status_for(&self, connection_id: &str) -> ConnectionStatusDto {
        self.statuses
            .get(connection_id)
            .cloned()
            .unwrap_or(ConnectionStatusDto {
                connection_id: connection_id.to_string(),
                status: ConnectionStatus::Disconnected,
                error: None,
                retry_in_ms: None,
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
                    return Err(format!(
                        "连接进行中，不能修改连接参数：{}。请先断开连接后再修改。",
                        changed.join("、")
                    ));
                }
                match &password_action {
                    PasswordAction::Set(_) => {
                        return Err("连接进行中，不能修改密码。请先断开连接后再修改。".to_string());
                    }
                    PasswordAction::Clear if old_has_password => {
                        return Err(
                            "连接进行中，不能清除已保存的密码。请先断开连接后再修改。".to_string()
                        );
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
                self.inner
                    .passwords
                    .delete(&id)
                    .map_err(|error| format!("清除钥匙串中的密码失败：{error}"))?;
                password_touched = true;
            }
            PasswordAction::Set(password) => {
                self.inner
                    .passwords
                    .set(&id, password)
                    .map_err(|error| format!("写入钥匙串密码失败：{error}"))?;
                password_touched = true;
            }
        }

        let new_record = ConnectionRecord::new(new_config.clone(), new_has_password);
        let persisted = {
            let core = self.lock_core();
            let mut connections = core.connections.clone();
            match existing_idx {
                Some(index) => connections[index] = new_record.clone(),
                None => connections.push(new_record.clone()),
            }
            PersistedState {
                version: STATE_VERSION,
                connections,
                categories: core.categories.clone(),
                preferences: core.preferences.clone(),
            }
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
                    core.statuses.insert(
                        id.clone(),
                        ConnectionStatusDto {
                            connection_id: id.clone(),
                            status: ConnectionStatus::Disconnected,
                            error: None,
                            retry_in_ms: None,
                        },
                    );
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
                .ok_or_else(|| format!("连接不存在：{id}"))?;
            let mut connections = core.connections.clone();
            connections.remove(index);
            PersistedState {
                version: STATE_VERSION,
                connections,
                categories: core.categories.clone(),
                preferences: core.preferences.clone(),
            }
        };

        // Persist first: a failed write leaves the in-memory connection intact.
        storage::save_state(&self.inner.data_dir, &persisted)?;

        let old_worker = {
            let mut core = self.lock_core();
            let index = core
                .connections
                .iter()
                .position(|record| record.config.id == id)
                .ok_or_else(|| format!("连接不存在：{id}"))?;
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
                format!(
                    "连接已删除，但清除钥匙串凭据失败：{error}。请在「钥匙串访问」中手动删除 service={} account={id} 的条目。",
                    storage::KEYCHAIN_SERVICE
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
                .ok_or_else(|| format!("连接不存在：{id}"))?;
            let record = core.connections[index].clone();
            let old_worker = core.workers.remove(id);
            let generation = core.bump_generation(id);
            let dto = ConnectionStatusDto {
                connection_id: id.to_string(),
                status: ConnectionStatus::Connecting,
                error: None,
                retry_in_ms: None,
            };
            core.statuses.insert(id.to_string(), dto.clone());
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
                    let message = "未能从钥匙串读取已保存的密码：条目不存在。请重新编辑该连接并填写密码后再连接。";
                    self.fail_connecting(id, generation, message);
                    return Err(message.to_string());
                }
                Err(error) => {
                    let message = format!("读取已保存的密码失败：{error}");
                    self.fail_connecting(id, generation, &message);
                    return Err(message);
                }
            }
        } else {
            None
        };

        let (control_tx, control_rx) = tokio::sync::mpsc::unbounded_channel();
        let (start_tx, start_rx) = oneshot::channel();
        let join = tokio::spawn(crate::mqtt::run_worker(
            self.clone(),
            id.to_string(),
            generation,
            config,
            password,
            control_rx,
            start_rx,
        ));
        {
            let mut core = self.lock_core();
            core.workers.insert(
                id.to_string(),
                WorkerHandle {
                    generation,
                    control_tx,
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
                return Err(format!("连接不存在：{id}"));
            }
            let old_worker = core.workers.remove(id);
            core.bump_generation(id);
            let current = core.status_for(id);
            let changed = old_worker.is_some()
                || current.status != ConnectionStatus::Disconnected
                || current.error.is_some()
                || current.retry_in_ms.is_some();
            let dto = ConnectionStatusDto {
                connection_id: id.to_string(),
                status: ConnectionStatus::Disconnected,
                error: None,
                retry_in_ms: None,
            };
            core.statuses.insert(id.to_string(), dto.clone());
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
        if core.generations.get(id) != Some(&generation) {
            return;
        }
        if !core.connections.iter().any(|record| record.config.id == id) {
            return;
        }
        let dto = ConnectionStatusDto {
            connection_id: id.to_string(),
            status: ConnectionStatus::Disconnected,
            error: Some(message.to_string()),
            retry_in_ms: None,
        };
        core.statuses.insert(id.to_string(), dto.clone());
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
        if core.generations.get(connection_id) != Some(&generation) {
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
        if core.generations.get(connection_id) != Some(&generation) {
            return None;
        }
        let subscriptions = core
            .connections
            .iter()
            .find(|record| record.config.id == connection_id)?
            .config
            .subscriptions
            .clone();
        let dto = ConnectionStatusDto {
            connection_id: connection_id.to_string(),
            status: ConnectionStatus::Connected,
            error: None,
            retry_in_ms: None,
        };
        core.statuses.insert(connection_id.to_string(), dto.clone());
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
        if core.generations.get(connection_id) != Some(&generation) {
            return false;
        }
        if !core
            .connections
            .iter()
            .any(|record| record.config.id == connection_id)
        {
            return false;
        }
        let dto = ConnectionStatusDto {
            connection_id: connection_id.to_string(),
            status: ConnectionStatus::Reconnecting,
            error: Some(error.to_string()),
            retry_in_ms,
        };
        core.statuses.insert(connection_id.to_string(), dto.clone());
        self.inner.sink.connection_status(dto);
        true
    }

    /// Worker exit hook. If auto-reconnect is disabled the worker leaves with
    /// an error; this publishes `disconnected` + error and frees the active
    /// slot. A stale generation (manual disconnect/delete/reconnect) is a no-op.
    pub fn worker_exited(&self, connection_id: &str, generation: u64, error: Option<String>) {
        let mut core = self.lock_core();
        if core.generations.get(connection_id) != Some(&generation) {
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
        if !core
            .connections
            .iter()
            .any(|record| record.config.id == connection_id)
        {
            return;
        }
        let dto = ConnectionStatusDto {
            connection_id: connection_id.to_string(),
            status: ConnectionStatus::Disconnected,
            error,
            retry_in_ms: None,
        };
        core.statuses.insert(connection_id.to_string(), dto.clone());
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
        if core.generations.get(connection_id) != Some(&generation) {
            return false;
        }
        if !core
            .connections
            .iter()
            .any(|record| record.config.id == connection_id)
        {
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
        if core.load_error.is_some() {
            return false;
        }
        if core.generations.get(connection_id) != Some(&generation) {
            return false;
        }
        if !core
            .connections
            .iter()
            .any(|record| record.config.id == connection_id)
        {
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

        let mut dtos: Vec<MessageDto> = Vec::new();
        match connection_id {
            Some(cid) => {
                if let Some(record) = connections.iter().find(|record| record.config.id == cid) {
                    if let Some(buffer) = buffers.get_mut(cid) {
                        for stored in buffer.iter_mut() {
                            dtos.push(build_message_dto(
                                stored,
                                &record.config.processing_chain,
                                categories,
                            ));
                        }
                    }
                }
            }
            None => {
                for record in connections.iter() {
                    if let Some(buffer) = buffers.get_mut(&record.config.id) {
                        for stored in buffer.iter_mut() {
                            dtos.push(build_message_dto(
                                stored,
                                &record.config.processing_chain,
                                categories,
                            ));
                        }
                    }
                }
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

        let name = input.name.trim();
        if name.is_empty() {
            return Err("分类名称不能为空".to_string());
        }
        categories::validate_color(&input.color)?;
        for (index, filter) in input.filters.iter().enumerate() {
            categories::validate_filter(filter)
                .map_err(|error| format!("第 {} 条 topic 规则不合法：{error}", index + 1))?;
        }

        let (existing_idx, mut categories_vec, persisted_base) = {
            let core = self.lock_core();
            ensure_loaded(&core)?;
            let existing_idx = input.id.as_deref().and_then(|id| {
                core.categories
                    .iter()
                    .position(|category| category.id == id)
            });
            (
                existing_idx,
                core.categories.clone(),
                (core.connections.clone(), core.preferences.clone()),
            )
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

        let persisted = PersistedState {
            version: STATE_VERSION,
            connections: persisted_base.0,
            categories: categories_vec.clone(),
            preferences: persisted_base.1,
        };
        storage::save_state(&self.inner.data_dir, &persisted)?;

        {
            let mut core = self.lock_core();
            core.categories = categories_vec;
        }
        Ok(category)
    }

    pub async fn delete_category(&self, id: &str) -> Result<(), String> {
        let _guard = self.inner.ops_lock.lock().await;

        let categories_vec = {
            let core = self.lock_core();
            ensure_loaded(&core)?;
            let index = core
                .categories
                .iter()
                .position(|category| category.id == id)
                .ok_or_else(|| format!("分类不存在：{id}"))?;
            let mut categories_vec = core.categories.clone();
            categories_vec.remove(index);
            let persisted = PersistedState {
                version: STATE_VERSION,
                connections: core.connections.clone(),
                categories: categories_vec.clone(),
                preferences: core.preferences.clone(),
            };
            storage::save_state(&self.inner.data_dir, &persisted)?;
            categories_vec
        };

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

        validate_preferences(&preferences)?;
        let persisted = {
            let core = self.lock_core();
            ensure_loaded(&core)?;
            PersistedState {
                version: STATE_VERSION,
                connections: core.connections.clone(),
                categories: core.categories.clone(),
                preferences: preferences.clone(),
            }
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
        Ok(preferences)
    }

    // -----------------------------------------------------------------------
    // Export
    // -----------------------------------------------------------------------

    /// Export exactly the given message ids, in the given order, using their
    /// full raw payloads from the buffer plus the current processing chain.
    pub fn export_messages(&self, request: ExportRequest) -> Result<(), String> {
        if request.message_ids.is_empty() {
            return Err("当前筛选结果为空，没有可导出的报文".to_string());
        }
        if request.path.trim().is_empty() {
            return Err("导出路径不能为空".to_string());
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
                    format!(" 等共 {} 条", missing.len())
                } else {
                    String::new()
                };
                return Err(format!(
                    "导出失败：找不到 messageId 为 {}{} 的报文（可能已被清空或超出缓冲上限），请刷新后重试。",
                    shown.join("、"),
                    extra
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
                let outcome = outcome_for(stored, &record.config.processing_chain);
                let (processing_status, processing_error, processed_payload) =
                    split_outcome(outcome);
                rows.push(ExportRow {
                    sequence: stored.id,
                    received_at_ms: stored.received_at,
                    connection_id: stored.connection_id.clone(),
                    connection_name: record.config.name.clone(),
                    topic: stored.topic.clone(),
                    qos: stored.qos,
                    retain: stored.retain,
                    payload: stored.payload.clone(),
                    processing_status,
                    processing_error,
                    processed_payload,
                });
            }
            rows
        };

        let exported_at_ms = chrono::Utc::now().timestamp_millis();
        let bytes =
            storage::build_export_bytes(request.format, &rows, &request.filters, exported_at_ms)?;
        storage::write_export_file(&request.path, &bytes)
    }
}

// ---------------------------------------------------------------------------
// Validation / normalization helpers
// ---------------------------------------------------------------------------

enum PasswordAction {
    Keep,
    Clear,
    Set(String),
}

struct NormalizedConnectionInput {
    config: ConnectionConfig,
    password: Option<String>,
}

fn normalize_connection_input(
    input: &ConnectionInput,
    id: String,
) -> Result<NormalizedConnectionInput, String> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err("服务名称不能为空".to_string());
    }
    let host = input.host.trim();
    if host.is_empty() {
        return Err("host 不能为空".to_string());
    }
    let client_id = input.client_id.trim();
    if client_id.is_empty() {
        return Err("Client ID 不能为空".to_string());
    }
    if !(1..=65_535).contains(&input.port) {
        return Err(format!(
            "端口必须是 1–65535 之间的整数（当前：{}）",
            input.port
        ));
    }
    if !(0..=65_535).contains(&input.keep_alive_secs) {
        return Err(format!(
            "Keep Alive 必须是 0–65535 之间的整数（当前：{}）",
            input.keep_alive_secs
        ));
    }

    let mut subscriptions: Vec<Subscription> = Vec::with_capacity(input.subscriptions.len());
    let mut seen_filters: HashSet<&str> = HashSet::new();
    for (index, subscription) in input.subscriptions.iter().enumerate() {
        let position = index + 1;
        if !(0..=2).contains(&subscription.qos) {
            return Err(format!(
                "第 {position} 个订阅的 QoS 必须为 0、1 或 2（当前：{}）",
                subscription.qos
            ));
        }
        categories::validate_filter(&subscription.filter)
            .map_err(|error| format!("第 {position} 个订阅的 filter 不合法：{error}"))?;
        if !seen_filters.insert(subscription.filter.as_str()) {
            return Err(format!(
                "订阅 filter 重复：{}（同一条连接内不允许重复 filter）",
                subscription.filter
            ));
        }
        subscriptions.push(Subscription {
            filter: subscription.filter.clone(),
            qos: subscription.qos as u8,
        });
    }

    let processing_chain = processors::normalize_chain(&input.processing_chain)?;

    Ok(NormalizedConnectionInput {
        config: ConnectionConfig {
            id,
            name: name.to_string(),
            host: host.to_string(),
            port: input.port as u16,
            tls: input.tls,
            mqtt_version: input.mqtt_version,
            client_id: client_id.to_string(),
            username: input.username.clone(),
            keep_alive_secs: input.keep_alive_secs as u16,
            clean_session: input.clean_session,
            auto_reconnect: input.auto_reconnect,
            subscriptions,
            processing_chain,
        },
        password: input.password.clone(),
    })
}

/// Connection parameters that may not change while a connection is active.
fn immutable_changes(old: &ConnectionConfig, new: &ConnectionConfig) -> Vec<&'static str> {
    let mut changed = Vec::new();
    if old.host != new.host {
        changed.push("host");
    }
    if old.port != new.port {
        changed.push("端口");
    }
    if old.tls != new.tls {
        changed.push("TLS");
    }
    if old.mqtt_version != new.mqtt_version {
        changed.push("MQTT 版本");
    }
    if old.client_id != new.client_id {
        changed.push("Client ID");
    }
    if old.username != new.username {
        changed.push("用户名");
    }
    if old.keep_alive_secs != new.keep_alive_secs {
        changed.push("Keep Alive");
    }
    if old.clean_session != new.clean_session {
        changed.push("Clean Session");
    }
    if old.auto_reconnect != new.auto_reconnect {
        changed.push("自动重连");
    }
    changed
}

fn validate_preferences(preferences: &Preferences) -> Result<(), String> {
    let limit = preferences.message_limit_per_connection;
    if !(MIN_MESSAGE_LIMIT..=MAX_MESSAGE_LIMIT).contains(&limit) {
        return Err(format!(
            "每连接报文上限必须在 {MIN_MESSAGE_LIMIT}–{MAX_MESSAGE_LIMIT} 之间（当前：{limit}）"
        ));
    }
    Ok(())
}

/// Validate the whole state loaded from disk. Any semantic problem is treated
/// as a load failure so the original file is preserved for manual repair.
fn validate_persisted_state(state: &PersistedState) -> Result<(), String> {
    if state.version != STATE_VERSION {
        return Err(format!(
            "不支持的 version：{}（当前仅支持 version {STATE_VERSION}）",
            state.version
        ));
    }
    validate_preferences(&state.preferences)
        .map_err(|error| format!("preferences 不合法：{error}"))?;

    let mut connection_ids: HashSet<&str> = HashSet::new();
    for (index, record) in state.connections.iter().enumerate() {
        let config = &record.config;
        let label = if config.name.trim().is_empty() {
            format!("第 {} 个连接", index + 1)
        } else {
            format!("连接「{}」", config.name.trim())
        };
        if config.id.trim().is_empty() {
            return Err(format!("{label} 缺少 id"));
        }
        if !connection_ids.insert(config.id.as_str()) {
            return Err(format!("连接 id 重复：{}", config.id));
        }
        if config.name.trim().is_empty() {
            return Err(format!("{label} 的名称不能为空"));
        }
        if config.host.trim().is_empty() {
            return Err(format!("{label} 的 host 不能为空"));
        }
        if config.client_id.trim().is_empty() {
            return Err(format!("{label} 的 Client ID 不能为空"));
        }
        if config.port == 0 {
            return Err(format!("{label} 的端口必须在 1–65535 之间"));
        }
        validate_subscriptions(&config.subscriptions)
            .map_err(|error| format!("{label}：{error}"))?;
        processors::validate_chain(&config.processing_chain)
            .map_err(|error| format!("{label}：{error}"))?;
    }

    let mut category_ids: HashSet<&str> = HashSet::new();
    for (index, category) in state.categories.iter().enumerate() {
        let label = if category.name.trim().is_empty() {
            format!("第 {} 个分类", index + 1)
        } else {
            format!("分类「{}」", category.name.trim())
        };
        if category.id.trim().is_empty() {
            return Err(format!("{label} 缺少 id"));
        }
        if !category_ids.insert(category.id.as_str()) {
            return Err(format!("分类 id 重复：{}", category.id));
        }
        if category.name.trim().is_empty() {
            return Err(format!("{label} 的名称不能为空"));
        }
        categories::validate_color(&category.color).map_err(|error| format!("{label}：{error}"))?;
        for (rule_index, filter) in category.filters.iter().enumerate() {
            categories::validate_filter(filter).map_err(|error| {
                format!(
                    "{label} 的第 {} 条 topic 规则不合法：{error}",
                    rule_index + 1
                )
            })?;
        }
    }
    Ok(())
}

fn validate_subscriptions(subscriptions: &[Subscription]) -> Result<(), String> {
    let mut seen: HashSet<&str> = HashSet::new();
    for (index, subscription) in subscriptions.iter().enumerate() {
        let position = index + 1;
        if subscription.qos > 2 {
            return Err(format!(
                "第 {position} 个订阅的 QoS 必须为 0、1 或 2（当前：{}）",
                subscription.qos
            ));
        }
        categories::validate_filter(&subscription.filter)
            .map_err(|error| format!("第 {position} 个订阅的 filter 不合法：{error}"))?;
        if !seen.insert(subscription.filter.as_str()) {
            return Err(format!(
                "订阅 filter 重复：{}（同一条连接内不允许重复 filter）",
                subscription.filter
            ));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// DTO builders
// ---------------------------------------------------------------------------

/// Run (or reuse the cached result of) the connection's processing chain for
/// one stored message. The cache is keyed by the chain signature, so changing
/// the chain invalidates it for every buffered message.
fn outcome_for(stored: &mut StoredMessage, chain: &[ProcessorStep]) -> ProcessingOutcome {
    if chain.is_empty() {
        return ProcessingOutcome::Original;
    }
    let signature = processors::chain_signature(chain);
    if let Some(cache) = &stored.processing_cache {
        if cache.signature == signature {
            return cache.outcome.clone();
        }
    }
    let outcome = processors::run_chain(chain, &stored.payload);
    stored.processing_cache = Some(ProcessingCache {
        signature,
        outcome: outcome.clone(),
    });
    outcome
}

fn split_outcome(
    outcome: ProcessingOutcome,
) -> (ProcessingStatus, Option<String>, Option<Vec<u8>>) {
    match outcome {
        ProcessingOutcome::Original => (ProcessingStatus::Original, None, None),
        ProcessingOutcome::Ok(bytes) => (ProcessingStatus::Ok, None, Some(bytes)),
        ProcessingOutcome::Error(error) => (ProcessingStatus::Error, Some(error), None),
    }
}

fn build_message_dto(
    stored: &mut StoredMessage,
    chain: &[ProcessorStep],
    categories: &[Category],
) -> MessageDto {
    let outcome = outcome_for(stored, chain);
    let (processing_status, processing_error, processed_payload) = split_outcome(outcome);
    MessageDto {
        id: stored.id,
        connection_id: stored.connection_id.clone(),
        received_at: stored.received_at,
        topic: stored.topic.clone(),
        qos: stored.qos,
        retain: stored.retain,
        payload_base64: STANDARD.encode(&stored.payload),
        payload_bytes: stored.payload.len(),
        category_ids: categories::resolve_category_ids(&stored.topic, categories),
        processing_status,
        processed_payload_base64: processed_payload
            .as_ref()
            .map(|bytes| STANDARD.encode(bytes)),
        processed_payload_bytes: processed_payload.as_ref().map(Vec::len),
        processing_error,
    }
}

#[cfg(test)]
mod e2e_tests;
#[cfg(test)]
mod tests;
