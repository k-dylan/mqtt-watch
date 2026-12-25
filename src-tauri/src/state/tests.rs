//! Unit tests for `AppState`: validation, keychain semantics, connection
//! lifecycle guards, buffers, DTO recomputation, preferences, export, state
//! recovery, stale generations and the reconnect supervisor.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;

use super::*;
use crate::models::{
    CategoryMode, ExportFilters, ExportFormat, MonoFontPreference, MqttVersion, ProcessingStatus,
    ProcessorKind, ProcessorStepInput, SubscriptionInput, ThemePreference, UiFontPreference,
    DEFAULT_MESSAGE_LIMIT,
};
use crate::mqtt::INITIAL_BACKOFF_MS;
use crate::test_utils::{
    edit_input, free_port, gzip, incoming, input, make_state, push, wait_status,
    MemoryPasswordStore, RecordingSink, TempDir,
};

type ControlLog = Arc<Mutex<Vec<ControlMessage>>>;

// ---------------------------------------------------------------------------
// Worker helper (needs the private core lock)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
struct RecordedPublish {
    topic: String,
    payload: Vec<u8>,
    qos: u8,
    retain: bool,
}

type PublishLog = Arc<Mutex<Vec<RecordedPublish>>>;

/// Register a live dummy worker for `connection_id` (so the state treats the
/// connection as active) and return its generation plus a log of the control
/// messages it received. The dummy consumes `Stop` so `disconnect` completes
/// immediately without waiting for the real worker timeout.
fn mark_active(state: &AppState, connection_id: &str) -> (u64, ControlLog) {
    let (generation, log, _publish_log) = mark_active_with_publish(state, connection_id, Ok(()));
    (generation, log)
}

/// Like `mark_active`, but records publish requests and answers each with
/// `reply`. Used to test the command -> worker reply path without a broker.
fn mark_active_with_publish(
    state: &AppState,
    connection_id: &str,
    reply: Result<(), String>,
) -> (u64, ControlLog, PublishLog) {
    let mut core = state.lock_core();
    let generation = core.bump_generation(connection_id);
    let (control_tx, mut control_rx) = tokio::sync::mpsc::unbounded_channel::<ControlMessage>();
    let (publish_tx, mut publish_rx) = tokio::sync::mpsc::unbounded_channel::<PublishCommand>();
    let log: ControlLog = Arc::new(Mutex::new(Vec::new()));
    let task_log = log.clone();
    let publish_log: PublishLog = Arc::new(Mutex::new(Vec::new()));
    let task_publish_log = publish_log.clone();
    let join = tokio::spawn(async move {
        loop {
            tokio::select! {
                message = control_rx.recv() => match message {
                    Some(message) => {
                        let stop = message == ControlMessage::Stop;
                        task_log.lock().unwrap().push(message);
                        if stop {
                            break;
                        }
                    }
                    None => break,
                },
                command = publish_rx.recv() => match command {
                    Some(command) => {
                        task_publish_log.lock().unwrap().push(RecordedPublish {
                            topic: command.topic.clone(),
                            payload: command.payload.clone(),
                            qos: command.qos,
                            retain: command.retain,
                        });
                        let _ = command.reply.send(reply.clone());
                    }
                    None => break,
                },
            }
        }
    });
    core.workers.insert(
        connection_id.to_string(),
        WorkerHandle {
            generation,
            control_tx,
            publish_tx,
            join,
        },
    );
    core.set_status(ConnectionStatusDto::new(
        connection_id,
        ConnectionStatus::Connected,
    ));
    (generation, log, publish_log)
}

fn control_messages(log: &ControlLog) -> Vec<ControlMessage> {
    log.lock().unwrap().clone()
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

#[tokio::test]
async fn first_bootstrap_has_defaults_and_writes_state_file() {
    let (dir, state, _store, _sink) = make_state("bootstrap-empty");
    let bootstrap = state.get_bootstrap().unwrap();
    assert_eq!(bootstrap.version, STATE_VERSION);
    assert!(bootstrap.connections.is_empty());
    assert!(bootstrap.categories.is_empty());
    assert_eq!(bootstrap.preferences, Preferences::default());
    assert_eq!(
        bootstrap.preferences.message_limit_per_connection,
        DEFAULT_MESSAGE_LIMIT
    );
    assert!(bootstrap.statuses.is_empty());

    let text = std::fs::read_to_string(dir.path().join("state.json")).unwrap();
    let on_disk: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(on_disk["version"], 1);
    assert_eq!(on_disk["preferences"]["messageLimitPerConnection"], 20_000);
    assert_eq!(on_disk["preferences"]["theme"], "system");
    assert_eq!(on_disk["preferences"]["uiFont"], "system");
    assert_eq!(on_disk["preferences"]["uiFontSize"], 12.0);
    assert_eq!(on_disk["preferences"]["monoFont"], "system");
    assert_eq!(on_disk["preferences"]["monoFontSize"], 11.5);
    assert!(on_disk["connections"].as_array().unwrap().is_empty());
    assert!(on_disk.get("password").is_none());
}

// ---------------------------------------------------------------------------
// save_connection: ids, persistence, password / Keychain
// ---------------------------------------------------------------------------

#[tokio::test]
async fn save_connection_generates_uuid_ignores_input_id_and_persists() {
    let (dir, state, store, _sink) = make_state("save-connection-basic");
    let mut request = input("本地 broker");
    request.id = Some("client-supplied-id".to_string());
    request.host = " 127.0.0.1 ".to_string();
    request.name = "  本地 broker  ".to_string();
    request.client_id = " mqtt-watch-01234567 ".to_string();

    let record = state.save_connection(request).await.unwrap();
    assert_ne!(record.config.id, "client-supplied-id");
    uuid::Uuid::parse_str(&record.config.id).unwrap();
    assert!(!record.has_password);
    assert_eq!(record.config.name, "本地 broker");
    assert_eq!(record.config.host, "127.0.0.1");
    assert_eq!(record.config.client_id, "mqtt-watch-01234567");
    assert_eq!(record.config.subscriptions[0].filter, "factory/+/state");
    assert_eq!(record.config.subscriptions[0].qos, 1);

    let bootstrap = state.get_bootstrap().unwrap();
    assert_eq!(bootstrap.connections, vec![record.clone()]);
    assert_eq!(bootstrap.statuses.len(), 1);
    assert_eq!(bootstrap.statuses[0].connection_id, record.config.id);
    assert_eq!(bootstrap.statuses[0].status, ConnectionStatus::Disconnected);
    assert!(bootstrap.statuses[0].error.is_none());
    assert!(bootstrap.statuses[0].retry_in_ms.is_none());

    // The record round-trips through state.json (fresh AppState from the same dir).
    let state2 = AppState::initialize(
        dir.path().to_path_buf(),
        store.clone(),
        Arc::new(RecordingSink::new()),
    );
    assert_eq!(
        state2.get_bootstrap().unwrap().connections,
        bootstrap.connections
    );
}

#[tokio::test]
async fn password_only_lives_in_the_keychain_and_has_password_tracks_it() {
    let (dir, state, store, _sink) = make_state("password-keychain");
    let mut request = input("带密码");
    request.password = Some("hunter2".to_string());
    let record = state.save_connection(request).await.unwrap();
    let id = record.config.id.clone();

    assert!(record.has_password);
    assert_eq!(store.peek(&id).as_deref(), Some("hunter2"));

    // state.json contains the boolean flag but never the secret.
    let text = std::fs::read_to_string(dir.path().join("state.json")).unwrap();
    assert!(!text.contains("hunter2"), "secret leaked into state.json");
    let value: serde_json::Value = serde_json::from_str(&text).unwrap();
    let saved = &value["connections"][0];
    assert!(saved["hasPassword"].as_bool().unwrap());
    assert!(saved.as_object().unwrap().get("password").is_none());
    assert!(state.get_bootstrap().unwrap().connections[0].has_password);

    // password: null keeps the existing credential.
    let mut keep = edit_input(&record);
    keep.name = "改名但保留密码".to_string();
    keep.password = None;
    let kept = state.save_connection(keep).await.unwrap();
    assert!(kept.has_password);
    assert_eq!(store.peek(&id).as_deref(), Some("hunter2"));
    assert_eq!(kept.config.name, "改名但保留密码");

    // password: "" clears it.
    let mut clear = edit_input(&kept);
    clear.password = Some(String::new());
    let cleared = state.save_connection(clear).await.unwrap();
    assert!(!cleared.has_password);
    assert_eq!(store.peek(&id), None);

    // a non-empty password sets it again.
    let mut reset = edit_input(&cleared);
    reset.password = Some("new-secret".to_string());
    let reset_record = state.save_connection(reset).await.unwrap();
    assert!(reset_record.has_password);
    assert_eq!(store.peek(&id).as_deref(), Some("new-secret"));
    let text = std::fs::read_to_string(dir.path().join("state.json")).unwrap();
    assert!(!text.contains("new-secret"));

    // hasPassword survives a reload from disk.
    let state2 = AppState::initialize(
        dir.path().to_path_buf(),
        store.clone(),
        Arc::new(RecordingSink::new()),
    );
    let bootstrap = state2.get_bootstrap().unwrap();
    assert!(bootstrap.connections[0].has_password);
    assert_eq!(store.peek(&id).as_deref(), Some("new-secret"));

    // A new connection with password "" has no credential at all.
    let mut fresh = input("新建无密码");
    fresh.password = Some(String::new());
    let fresh_record = state.save_connection(fresh).await.unwrap();
    assert!(!fresh_record.has_password);
    assert_eq!(store.peek(&fresh_record.config.id), None);
}

// ---------------------------------------------------------------------------
// save_connection: validation
// ---------------------------------------------------------------------------

#[tokio::test]
async fn save_connection_validates_input_with_chinese_errors() {
    let (_dir, state, _store, _sink) = make_state("validate-connection");

    let mut bad = input("ok");
    bad.name = "   ".to_string();
    assert!(state
        .save_connection(bad)
        .await
        .unwrap_err()
        .contains("服务名称不能为空"));

    let mut bad = input("ok");
    bad.host = " ".to_string();
    assert!(state
        .save_connection(bad)
        .await
        .unwrap_err()
        .contains("host 不能为空"));

    let mut bad = input("ok");
    bad.client_id = String::new();
    assert!(state
        .save_connection(bad)
        .await
        .unwrap_err()
        .contains("Client ID 不能为空"));

    for port in [0i64, 65_536, -1] {
        let mut bad = input("ok");
        bad.port = port;
        let error = state.save_connection(bad).await.unwrap_err();
        assert!(error.contains("端口必须是 1–65535"), "port {port}: {error}");
    }
    for keep_alive in [-1i64, 65_536] {
        let mut bad = input("ok");
        bad.keep_alive_secs = keep_alive;
        let error = state.save_connection(bad).await.unwrap_err();
        assert!(
            error.contains("Keep Alive 必须是 0–65535"),
            "keep_alive {keep_alive}: {error}"
        );
    }

    let mut bad = input("ok");
    bad.subscriptions = vec![SubscriptionInput {
        filter: "a/#".to_string(),
        qos: 3,
    }];
    let error = state.save_connection(bad).await.unwrap_err();
    assert!(
        error.contains("第 1 个订阅的 QoS 必须为 0、1 或 2"),
        "{error}"
    );

    let mut bad = input("ok");
    bad.subscriptions = vec![SubscriptionInput {
        filter: "a/#/b".to_string(),
        qos: 0,
    }];
    let error = state.save_connection(bad).await.unwrap_err();
    assert!(error.contains("第 1 个订阅的 filter 不合法"), "{error}");
    assert!(error.contains("第 3 个字符"), "{error}");

    let mut bad = input("ok");
    bad.subscriptions = vec![
        SubscriptionInput {
            filter: "a/#".to_string(),
            qos: 0,
        },
        SubscriptionInput {
            filter: "a/#".to_string(),
            qos: 1,
        },
    ];
    let error = state.save_connection(bad).await.unwrap_err();
    assert!(error.contains("订阅 filter 重复：a/#"), "{error}");
    assert!(error.contains("不允许重复 filter"), "{error}");

    let mut bad = input("ok");
    bad.processing_chain = vec![ProcessorStepInput {
        id: "s1".to_string(),
        kind: "rot13".to_string(),
    }];
    let error = state.save_connection(bad).await.unwrap_err();
    assert!(error.contains("第 1 步"), "{error}");
    assert!(error.contains("rot13"), "{error}");
    assert!(error.contains("不受支持"), "{error}");

    let mut bad = input("ok");
    bad.processing_chain = vec![ProcessorStepInput {
        id: "  ".to_string(),
        kind: "gzip".to_string(),
    }];
    assert!(state
        .save_connection(bad)
        .await
        .unwrap_err()
        .contains("缺少步骤 id"));

    let mut bad = input("ok");
    bad.processing_chain = vec![
        ProcessorStepInput {
            id: "same".to_string(),
            kind: "gzip".to_string(),
        },
        ProcessorStepInput {
            id: "same".to_string(),
            kind: "hex".to_string(),
        },
    ];
    let error = state.save_connection(bad).await.unwrap_err();
    assert!(error.contains("第 2 步"), "{error}");
    assert!(error.contains("重复"), "{error}");

    // Nothing was persisted by the invalid attempts.
    assert!(state.get_bootstrap().unwrap().connections.is_empty());

    // Boundary values are accepted.
    let mut boundary = input("边界");
    boundary.port = 65_535;
    boundary.keep_alive_secs = 0;
    boundary.subscriptions = vec![SubscriptionInput {
        filter: "a/#".to_string(),
        qos: 2,
    }];
    let record = state.save_connection(boundary).await.unwrap();
    assert_eq!(record.config.port, 65_535);
    assert_eq!(record.config.keep_alive_secs, 0);
    assert_eq!(record.config.subscriptions[0].qos, 2);

    let mut low = input("边界2");
    low.port = 1;
    low.keep_alive_secs = 65_535;
    low.subscriptions = Vec::new();
    assert!(state.save_connection(low).await.is_ok());
}

#[tokio::test]
async fn save_connection_updates_existing_and_treats_unknown_id_as_new() {
    let (_dir, state, _store, _sink) = make_state("save-update");
    let original = state.save_connection(input("原名")).await.unwrap();
    let id = original.config.id.clone();

    let mut update = edit_input(&original);
    update.name = "新名".to_string();
    update.subscriptions = vec![SubscriptionInput {
        filter: "a/#".to_string(),
        qos: 2,
    }];
    update.processing_chain = vec![ProcessorStepInput {
        id: "p1".to_string(),
        kind: "gzip".to_string(),
    }];
    let updated = state.save_connection(update).await.unwrap();
    assert_eq!(updated.config.id, id);
    assert_eq!(updated.config.name, "新名");
    assert_eq!(updated.config.subscriptions[0].filter, "a/#");
    assert_eq!(updated.config.subscriptions[0].qos, 2);
    assert_eq!(updated.config.processing_chain[0].kind, ProcessorKind::Gzip);
    assert_eq!(state.get_bootstrap().unwrap().connections.len(), 1);

    // Per §4.3: creating ignores a passed id and generates a UUID.
    let mut fresh = input("另一个");
    fresh.id = Some("not-an-existing-id".to_string());
    let created = state.save_connection(fresh).await.unwrap();
    assert_ne!(created.config.id, "not-an-existing-id");
    assert_ne!(created.config.id, id);
    uuid::Uuid::parse_str(&created.config.id).unwrap();
    assert_eq!(state.get_bootstrap().unwrap().connections.len(), 2);
}

// ---------------------------------------------------------------------------
// save_connection: active-connection locking and immediate subscription apply
// ---------------------------------------------------------------------------

#[tokio::test]
async fn active_connection_allows_name_subscriptions_and_processing_chain_changes() {
    let (_dir, state, _store, _sink) = make_state("active-allowed");
    let mut request = input("原名");
    request.password = Some("pw".to_string());
    let saved = state.save_connection(request).await.unwrap();
    let id = saved.config.id.clone();
    let (_generation, log) = mark_active(&state, &id);

    // Name + subscriptions + processing chain may change while active; the
    // worker is told to re-apply subscriptions immediately.
    let mut update = edit_input(&saved);
    update.name = "改名".to_string();
    update.subscriptions = vec![SubscriptionInput {
        filter: "a/#".to_string(),
        qos: 2,
    }];
    update.processing_chain = vec![ProcessorStepInput {
        id: "p1".to_string(),
        kind: "hex".to_string(),
    }];
    let updated = state.save_connection(update).await.unwrap();
    assert_eq!(updated.config.id, id);
    assert_eq!(updated.config.name, "改名");
    assert_eq!(updated.config.subscriptions[0].filter, "a/#");
    assert_eq!(updated.config.processing_chain[0].kind, ProcessorKind::Hex);
    assert!(
        updated.has_password,
        "null password keeps the stored credential"
    );

    tokio::task::yield_now().await;
    assert_eq!(
        control_messages(&log),
        vec![ControlMessage::SubscriptionsChanged]
    );

    // A name-only save must not signal a subscription change.
    let mut rename_only = edit_input(&updated);
    rename_only.name = "只改名".to_string();
    let renamed = state.save_connection(rename_only).await.unwrap();
    assert_eq!(renamed.config.name, "只改名");
    tokio::task::yield_now().await;
    assert_eq!(
        control_messages(&log),
        vec![ControlMessage::SubscriptionsChanged]
    );

    // Changing only the processing chain must not signal either.
    let mut chain_only = edit_input(&renamed);
    chain_only.processing_chain = vec![ProcessorStepInput {
        id: "p2".to_string(),
        kind: "base64".to_string(),
    }];
    state.save_connection(chain_only).await.unwrap();
    tokio::task::yield_now().await;
    assert_eq!(
        control_messages(&log),
        vec![ControlMessage::SubscriptionsChanged]
    );
}

#[tokio::test]
async fn active_connection_rejects_connection_parameter_changes() {
    let (_dir, state, _store, _sink) = make_state("active-locked");
    let mut request = input("锁定测试");
    request.password = Some("pw".to_string());
    let saved = state.save_connection(request).await.unwrap();
    let id = saved.config.id.clone();
    mark_active(&state, &id);

    type InputMutation = (&'static str, Box<dyn Fn(&mut ConnectionInput)>);
    let mutations: Vec<InputMutation> = vec![
        (
            "host",
            Box::new(|i: &mut ConnectionInput| i.host = "127.0.0.2".to_string()),
        ),
        ("端口", Box::new(|i: &mut ConnectionInput| i.port = 1884)),
        ("TLS", Box::new(|i: &mut ConnectionInput| i.tls = true)),
        (
            "MQTT 版本",
            Box::new(|i: &mut ConnectionInput| i.mqtt_version = MqttVersion::V5),
        ),
        (
            "Client ID",
            Box::new(|i: &mut ConnectionInput| i.client_id = "other-client".to_string()),
        ),
        (
            "用户名",
            Box::new(|i: &mut ConnectionInput| i.username = "user".to_string()),
        ),
        (
            "Keep Alive",
            Box::new(|i: &mut ConnectionInput| i.keep_alive_secs = 61),
        ),
        (
            "Clean Session",
            Box::new(|i: &mut ConnectionInput| i.clean_session = false),
        ),
        (
            "自动重连",
            Box::new(|i: &mut ConnectionInput| i.auto_reconnect = false),
        ),
    ];
    for (label, mutate) in &mutations {
        let mut bad = edit_input(&saved);
        mutate(&mut bad);
        let error = state.save_connection(bad).await.unwrap_err();
        assert!(error.contains("连接进行中"), "{label}: {error}");
        assert!(error.contains("请先断开连接"), "{label}: {error}");
        assert!(error.contains(*label), "{label}: {error}");
    }

    // Multiple changed parameters are all named in the error.
    let mut multi = edit_input(&saved);
    multi.host = "127.0.0.9".to_string();
    multi.port = 1884;
    let error = state.save_connection(multi).await.unwrap_err();
    assert!(error.contains("host"), "{error}");
    assert!(error.contains("端口"), "{error}");

    // Password changes are rejected while active.
    let mut set_password = edit_input(&saved);
    set_password.password = Some("new-password".to_string());
    let error = state.save_connection(set_password).await.unwrap_err();
    assert!(error.contains("不能修改密码"), "{error}");

    let mut clear_password = edit_input(&saved);
    clear_password.password = Some(String::new());
    let error = state.save_connection(clear_password).await.unwrap_err();
    assert!(error.contains("不能清除已保存的密码"), "{error}");

    // Nothing leaked through: configuration is still the originally saved one.
    let current = state.get_bootstrap().unwrap().connections;
    assert_eq!(current, vec![saved.clone()]);

    // Once the connection is inactive again, parameter changes are accepted.
    {
        let mut core = state.lock_core();
        core.workers.remove(&id);
        core.set_status(ConnectionStatusDto::new(
            &id,
            ConnectionStatus::Disconnected,
        ));
    }
    let mut editable = edit_input(&saved);
    editable.host = "127.0.0.2".to_string();
    editable.port = 2883;
    editable.password = Some("new-password".to_string());
    let updated = state.save_connection(editable).await.unwrap();
    assert_eq!(updated.config.host, "127.0.0.2");
    assert_eq!(updated.config.port, 2883);
    assert!(updated.has_password);
}

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------

#[tokio::test]
async fn save_category_validates_and_supports_crud() {
    let (dir, state, store, sink) = make_state("categories-crud");

    // New category: name/colour trimmed, id generated (client id ignored),
    // duplicate rules are allowed and the returned shape matches Category.
    let c1 = state
        .save_category(CategoryInput {
            id: None,
            name: "  告警  ".to_string(),
            color: " #EF4444 ".to_string(),
            filters: vec!["factory/+/alarm".to_string(), "factory/+/alarm".to_string()],
        })
        .await
        .unwrap();
    assert_eq!(c1.name, "告警");
    assert_eq!(c1.color, "#EF4444");
    assert_eq!(c1.filters.len(), 2);
    uuid::Uuid::parse_str(&c1.id).unwrap();

    let c2 = state
        .save_category(CategoryInput {
            id: Some("client-generated".to_string()),
            name: "状态".to_string(),
            color: "#22c55e".to_string(),
            filters: vec!["factory/#".to_string()],
        })
        .await
        .unwrap();
    assert_ne!(c2.id, "client-generated");
    uuid::Uuid::parse_str(&c2.id).unwrap();

    // Validation errors are Chinese and field-specific.
    let error = state
        .save_category(CategoryInput {
            id: None,
            name: "   ".to_string(),
            color: "#000000".to_string(),
            filters: vec![],
        })
        .await
        .unwrap_err();
    assert!(error.contains("分类名称不能为空"), "{error}");

    for bad_color in ["red", "#12345", "#gggggg", "2563eb"] {
        let error = state
            .save_category(CategoryInput {
                id: None,
                name: "x".to_string(),
                color: bad_color.to_string(),
                filters: vec![],
            })
            .await
            .unwrap_err();
        assert!(error.contains("颜色"), "{bad_color}: {error}");
        assert!(error.contains("#RRGGBB"), "{bad_color}: {error}");
    }

    let error = state
        .save_category(CategoryInput {
            id: None,
            name: "坏规则".to_string(),
            color: "#000000".to_string(),
            filters: vec!["ok/#".to_string(), "bad/#/x".to_string()],
        })
        .await
        .unwrap_err();
    assert!(error.contains("第 2 条 topic 规则不合法"), "{error}");
    assert!(error.contains("第 5 个字符"), "{error}");

    // Update keeps the id and position.
    let c1_updated = state
        .save_category(CategoryInput {
            id: Some(c1.id.clone()),
            name: "告警更新".to_string(),
            color: "#000000".to_string(),
            filters: vec!["a/#".to_string()],
        })
        .await
        .unwrap();
    assert_eq!(c1_updated.id, c1.id);
    assert_eq!(c1_updated.name, "告警更新");
    let categories = state.get_bootstrap().unwrap().categories;
    assert_eq!(categories.len(), 2);
    assert_eq!(categories[0].id, c1.id);
    assert_eq!(categories[0].name, "告警更新");
    assert_eq!(categories[1].id, c2.id);

    // Persisted across reload.
    let state2 = AppState::initialize(
        dir.path().to_path_buf(),
        store.clone(),
        Arc::new(RecordingSink::new()),
    );
    assert_eq!(state2.get_bootstrap().unwrap().categories, categories);

    // Delete persists and is reflected in bootstrap and state.json.
    state2.delete_category(&c1.id).await.unwrap();
    let remaining = state2.get_bootstrap().unwrap().categories;
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, c2.id);
    let text = std::fs::read_to_string(dir.path().join("state.json")).unwrap();
    let on_disk: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(on_disk["categories"].as_array().unwrap().len(), 1);

    let error = state2.delete_category(&c1.id).await.unwrap_err();
    assert!(error.contains("分类不存在"), "{error}");

    // Category saves must not emit connection/message events.
    assert!(sink.statuses().is_empty());
    assert!(sink.batches().is_empty());
}

/// `delete_category` must persist outside the core lock and, if the write
/// fails, leave both memory and state.json untouched.
#[cfg(unix)]
#[tokio::test]
async fn delete_category_write_failure_leaves_state_and_file_untouched() {
    use std::os::unix::fs::PermissionsExt;

    let (dir, state, _store, _sink) = make_state("delete-category-write-failure");
    let category = state
        .save_category(CategoryInput {
            id: None,
            name: "告警".to_string(),
            color: "#ef4444".to_string(),
            filters: vec!["factory/#".to_string()],
        })
        .await
        .unwrap();
    let before = std::fs::read(dir.path().join("state.json")).unwrap();

    // Make the data dir read-only so the atomic temp file cannot be created.
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o500)).unwrap();
    let error = state.delete_category(&category.id).await.unwrap_err();
    // Restore write permission before assertions / temp-dir cleanup.
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();

    assert!(error.contains("写入状态文件失败"), "{error}");
    // Failure must not pollute in-memory state nor the persisted file.
    assert_eq!(
        state.get_bootstrap().unwrap().categories,
        vec![category.clone()]
    );
    assert_eq!(
        std::fs::read(dir.path().join("state.json")).unwrap(),
        before
    );
    // The category is still deletable once writing works again.
    state.delete_category(&category.id).await.unwrap();
    assert!(state.get_bootstrap().unwrap().categories.is_empty());
}

// ---------------------------------------------------------------------------
// delete_connection
// ---------------------------------------------------------------------------

#[tokio::test]
async fn delete_connection_clears_buffer_pending_events_and_credentials() {
    let (dir, state, store, sink) = make_state("delete-connection");
    let mut request = input("待删除");
    request.password = Some("pw".to_string());
    let record = state.save_connection(request).await.unwrap();
    let id = record.config.id.clone();
    let (generation, _log) = mark_active(&state, &id);

    push(&state, &id, generation, "a/b", b"one");
    push(&state, &id, generation, "a/b", b"two");
    assert_eq!(state.get_messages(Some(&id)).unwrap().len(), 2);

    // Do not flush first: pending batch entries for this connection must go too.
    state.delete_connection(&id).await.unwrap();
    assert_eq!(store.peek(&id), None);

    let bootstrap = state.get_bootstrap().unwrap();
    assert!(bootstrap.connections.is_empty());
    assert!(bootstrap.statuses.is_empty());
    assert!(state.get_messages(None).unwrap().is_empty());
    assert!(state.get_messages(Some(&id)).unwrap().is_empty());
    assert_eq!(state.flush_pending_batch(), 0);
    assert!(
        sink.batches().is_empty(),
        "deleted connection emitted a batch"
    );
    assert!(!state.record_incoming(&id, generation, incoming("a/b", b"late")));

    let error = state.delete_connection(&id).await.unwrap_err();
    assert!(error.contains("连接不存在"), "{error}");

    let text = std::fs::read_to_string(dir.path().join("state.json")).unwrap();
    assert!(!text.contains(&id));
    let on_disk: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert!(on_disk["connections"].as_array().unwrap().is_empty());
}

// ---------------------------------------------------------------------------
// Buffers: clear scope, ids
// ---------------------------------------------------------------------------

#[tokio::test]
async fn buffer_clear_scope_follows_connection_and_preserves_ids() {
    let (_dir, state, _store, _sink) = make_state("clear-scope");
    let r1 = state.save_connection(input("c1")).await.unwrap();
    let id1 = r1.config.id.clone();
    let r2 = state.save_connection(input("c2")).await.unwrap();
    let id2 = r2.config.id.clone();
    let (g1, _l1) = mark_active(&state, &id1);
    let (g2, _l2) = mark_active(&state, &id2);

    push(&state, &id1, g1, "c1/a", b"1");
    push(&state, &id1, g1, "c1/b", b"2");
    push(&state, &id2, g2, "c2/a", b"3");

    let all = state.get_messages(None).unwrap();
    assert_eq!(all.iter().map(|m| m.id).collect::<Vec<_>>(), vec![1, 2, 3]);
    assert_eq!(
        all.iter().map(|m| m.topic.as_str()).collect::<Vec<_>>(),
        vec!["c1/a", "c1/b", "c2/a"]
    );
    assert_eq!(
        state
            .get_messages(Some(&id1))
            .unwrap()
            .iter()
            .map(|m| m.id)
            .collect::<Vec<_>>(),
        vec![1, 2]
    );
    assert_eq!(
        state
            .get_messages(Some(&id2))
            .unwrap()
            .iter()
            .map(|m| m.id)
            .collect::<Vec<_>>(),
        vec![3]
    );

    // Clear only c1: c2 is untouched.
    state.clear_messages(Some(&id1)).unwrap();
    assert!(state.get_messages(Some(&id1)).unwrap().is_empty());
    assert_eq!(
        state
            .get_messages(Some(&id2))
            .unwrap()
            .iter()
            .map(|m| m.id)
            .collect::<Vec<_>>(),
        vec![3]
    );

    // Configuration and runtime status are untouched by clearing messages.
    let bootstrap = state.get_bootstrap().unwrap();
    assert_eq!(bootstrap.connections.len(), 2);
    assert_eq!(
        bootstrap.connections[0].config.subscriptions[0].filter,
        "factory/+/state"
    );
    assert_eq!(bootstrap.statuses[0].status, ConnectionStatus::Connected);

    // Clear all.
    state.clear_messages(None).unwrap();
    assert!(state.get_messages(None).unwrap().is_empty());
    state.clear_messages(Some("unknown-connection")).unwrap();

    // The global id counter is not reset by clearing.
    push(&state, &id2, g2, "c2/b", b"4");
    let remaining = state.get_messages(None).unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, 4);
    assert_eq!(remaining[0].topic, "c2/b");
}

// ---------------------------------------------------------------------------
// DTO recomputation: categories + processing chain + cache invalidation
// ---------------------------------------------------------------------------

#[tokio::test]
async fn message_dto_reflects_current_categories_and_processing_chain() {
    let (_dir, state, _store, sink) = make_state("dto-recompute");

    let mut request = input("处理测试");
    request.processing_chain = vec![ProcessorStepInput {
        id: "gunzip".to_string(),
        kind: "gzip".to_string(),
    }];
    let record = state.save_connection(request).await.unwrap();
    let id = record.config.id.clone();
    let (generation, _log) = mark_active(&state, &id);

    let alarm = state
        .save_category(CategoryInput {
            id: None,
            name: "告警".to_string(),
            color: "#ef4444".to_string(),
            filters: vec!["factory/+/alarm".to_string()],
        })
        .await
        .unwrap();
    let status = state
        .save_category(CategoryInput {
            id: None,
            name: "状态".to_string(),
            color: "#22c55e".to_string(),
            filters: vec!["factory/#".to_string()],
        })
        .await
        .unwrap();

    let gz = gzip(b"hello");
    push(&state, &id, generation, "factory/l1/alarm", &gz);
    push(&state, &id, generation, "factory/l1/state", b"not gzip");
    push(&state, &id, generation, "other/x", b"plain");

    // The batch is built from the rules/chain current when flushed.
    assert_eq!(state.flush_pending_batch(), 3);
    let batches = sink.batches();
    assert_eq!(batches.len(), 1);
    let batch = &batches[0];
    assert_eq!(batch.len(), 3);

    // Message 1: matches both categories; gzip processing succeeds.
    assert_eq!(
        batch[0].category_ids,
        vec![alarm.id.clone(), status.id.clone()]
    );
    assert_eq!(batch[0].processing_status, ProcessingStatus::Ok);
    assert_eq!(batch[0].processed_payload_bytes, Some(5));
    assert_eq!(
        batch[0].processed_payload_base64.as_deref(),
        Some(STANDARD.encode(b"hello").as_str())
    );
    assert!(batch[0].processing_error.is_none());
    assert_eq!(batch[0].payload_bytes, gz.len());
    assert_eq!(batch[0].payload_base64, STANDARD.encode(&gz));

    // Message 2: only category "状态"; gzip fails, raw payload kept unchanged.
    assert_eq!(batch[1].category_ids, vec![status.id.clone()]);
    assert_eq!(batch[1].processing_status, ProcessingStatus::Error);
    let error = batch[1].processing_error.as_deref().unwrap();
    assert!(error.contains("第 1 步 gzip"), "{error}");
    assert!(error.contains("gzip 解压失败"), "{error}");
    assert!(batch[1].processed_payload_base64.is_none());
    assert!(batch[1].processed_payload_bytes.is_none());
    assert_eq!(batch[1].payload_base64, STANDARD.encode(b"not gzip"));

    // Message 3: uncategorized.
    assert!(batch[2].category_ids.is_empty());
    assert_eq!(batch[2].processing_status, ProcessingStatus::Error);

    // Editing category rules and deleting a category re-categorizes buffered
    // messages on the next snapshot (no re-subscription involved).
    state
        .save_category(CategoryInput {
            id: Some(alarm.id.clone()),
            name: "告警".to_string(),
            color: "#ef4444".to_string(),
            filters: vec!["factory/+/state".to_string(), "other/#".to_string()],
        })
        .await
        .unwrap();
    state.delete_category(&status.id).await.unwrap();

    let snapshot = state.get_messages(Some(&id)).unwrap();
    assert_eq!(snapshot.len(), 3);
    assert!(snapshot[0].category_ids.is_empty());
    assert_eq!(snapshot[1].category_ids, vec![alarm.id.clone()]);
    assert_eq!(snapshot[2].category_ids, vec![alarm.id.clone()]);

    // Clearing the chain re-computes to "original" and keeps the raw payload.
    let live = state.get_bootstrap().unwrap().connections[0].clone();
    let mut no_chain = edit_input(&live);
    no_chain.processing_chain = Vec::new();
    state.save_connection(no_chain).await.unwrap();
    let snapshot = state.get_messages(Some(&id)).unwrap();
    for dto in &snapshot {
        assert_eq!(dto.processing_status, ProcessingStatus::Original);
        assert!(dto.processed_payload_base64.is_none());
        assert!(dto.processed_payload_bytes.is_none());
        assert!(dto.processing_error.is_none());
    }
    assert_eq!(snapshot[0].payload_base64, STANDARD.encode(&gz));
    // Saving a new chain does not re-emit old batches.
    assert_eq!(sink.batches().len(), 1);

    // Restoring gzip re-processes from the raw payload (cache invalidated by
    // signature), so message 1 succeeds again and message 2 fails again.
    let live = state.get_bootstrap().unwrap().connections[0].clone();
    let mut with_chain = edit_input(&live);
    with_chain.processing_chain = vec![ProcessorStepInput {
        id: "gunzip".to_string(),
        kind: "gzip".to_string(),
    }];
    state.save_connection(with_chain).await.unwrap();
    let snapshot = state.get_messages(Some(&id)).unwrap();
    assert_eq!(snapshot[0].processing_status, ProcessingStatus::Ok);
    assert_eq!(
        snapshot[0].processed_payload_base64.as_deref(),
        Some(STANDARD.encode(b"hello").as_str())
    );
    assert_eq!(snapshot[1].processing_status, ProcessingStatus::Error);
    assert_eq!(snapshot[1].payload_base64, STANDARD.encode(b"not gzip"));
    assert_eq!(
        sink.batches().len(),
        1,
        "chain change must not emit old messages"
    );
}

#[tokio::test]
async fn pending_batch_is_built_with_rules_current_at_flush_time() {
    let (_dir, state, _store, sink) = make_state("pending-fresh");
    let record = state.save_connection(input("c")).await.unwrap();
    let id = record.config.id.clone();
    let (generation, _log) = mark_active(&state, &id);

    let rule = state
        .save_category(CategoryInput {
            id: None,
            name: "全部".to_string(),
            color: "#000000".to_string(),
            filters: vec!["#".to_string()],
        })
        .await
        .unwrap();

    push(&state, &id, generation, "a/b", b"aGVsbG8=");
    // Change the rule before the 80ms flush: the pending batch must use the
    // rule that is current at flush time.
    state
        .save_category(CategoryInput {
            id: Some(rule.id.clone()),
            name: "全部".to_string(),
            color: "#000000".to_string(),
            filters: vec!["x/#".to_string()],
        })
        .await
        .unwrap();
    assert_eq!(state.flush_pending_batch(), 1);
    let batches = sink.batches();
    assert_eq!(batches.len(), 1);
    assert!(batches[0][0].category_ids.is_empty());
    assert_eq!(state.flush_pending_batch(), 0);

    // A message cleared before the flush is not emitted.
    push(&state, &id, generation, "x/y", b"z");
    state.clear_messages(Some(&id)).unwrap();
    assert_eq!(state.flush_pending_batch(), 0);
    assert_eq!(sink.batches().len(), 1);

    // A chain change before the flush is honored too.
    push(&state, &id, generation, "x/y", b"aGVsbG8=");
    let live = state.get_bootstrap().unwrap().connections[0].clone();
    let mut with_chain = edit_input(&live);
    with_chain.processing_chain = vec![ProcessorStepInput {
        id: "b64".to_string(),
        kind: "base64".to_string(),
    }];
    state.save_connection(with_chain).await.unwrap();
    assert_eq!(state.flush_pending_batch(), 1);
    let batches = sink.batches();
    assert_eq!(batches.len(), 2);
    assert_eq!(batches[1][0].processing_status, ProcessingStatus::Ok);
    assert_eq!(
        batches[1][0].processed_payload_base64.as_deref(),
        Some(STANDARD.encode(b"hello").as_str())
    );
}

// ---------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------

#[tokio::test]
async fn preferences_validate_bounds_trim_buffers_and_persist() {
    let (dir, state, store, sink) = make_state("preferences");
    let record = state.save_connection(input("p")).await.unwrap();
    let id = record.config.id.clone();
    let (generation, _log) = mark_active(&state, &id);

    for index in 0..1_005u32 {
        push(&state, &id, generation, "t", format!("m{index}").as_bytes());
    }
    assert_eq!(state.flush_pending_batch(), 1_005);
    assert_eq!(state.get_messages(None).unwrap().len(), 1_005);

    for bad_limit in [999i64, 100_001, 0, -5] {
        let error = state
            .update_preferences(Preferences {
                message_limit_per_connection: bad_limit,
                theme: ThemePreference::System,
                ..Preferences::default()
            })
            .await
            .unwrap_err();
        assert!(
            error.contains("每连接报文上限必须在 1000–100000 之间"),
            "limit {bad_limit}: {error}"
        );
    }
    // Rejected preferences leave state and buffers untouched.
    assert_eq!(state.get_messages(None).unwrap().len(), 1_005);
    assert_eq!(
        state
            .get_bootstrap()
            .unwrap()
            .preferences
            .message_limit_per_connection,
        20_000
    );

    // Lowering the limit trims immediately to the newest 1000 messages.
    let prefs = Preferences {
        message_limit_per_connection: 1_000,
        theme: ThemePreference::Dark,
        language: crate::models::LanguagePreference::System,
        ui_font: UiFontPreference::Kaiti,
        ui_font_size: 13.0,
        mono_font: MonoFontPreference::Menlo,
        mono_font_size: 14.0,
    };
    let returned = state.update_preferences(prefs.clone()).await.unwrap();
    assert_eq!(returned, prefs);
    let snapshot = state.get_messages(None).unwrap();
    assert_eq!(snapshot.len(), 1_000);
    assert_eq!(snapshot.first().unwrap().id, 6);
    assert_eq!(snapshot.last().unwrap().id, 1_005);
    assert_eq!(state.lock_core().buffers[&id].limit(), 1_000);
    assert_eq!(state.get_bootstrap().unwrap().preferences, prefs);

    // Persisted across reload; message buffers are not.
    let state2 = AppState::initialize(
        dir.path().to_path_buf(),
        store.clone(),
        Arc::new(RecordingSink::new()),
    );
    assert_eq!(state2.get_bootstrap().unwrap().preferences, prefs);
    assert_eq!(state2.lock_core().buffers[&id].limit(), 1_000);
    assert!(state2.get_messages(None).unwrap().is_empty());

    // Raising the limit keeps what is left and accepts theme-only changes.
    let raised = Preferences {
        message_limit_per_connection: 2_000,
        theme: ThemePreference::Light,
        ui_font_size: 14.0,
        ..prefs.clone()
    };
    state.update_preferences(raised.clone()).await.unwrap();
    assert_eq!(state.get_bootstrap().unwrap().preferences, raised);
    assert_eq!(state.get_messages(None).unwrap().len(), 1_000);

    // Sink only saw the batch that was flushed before preferences changed.
    assert_eq!(sink.batches().len(), 1);
}

#[test]
fn preferences_missing_typography_fields_fall_back_to_defaults() {
    let prefs: Preferences =
        serde_json::from_str(r#"{"messageLimitPerConnection":20000,"theme":"system"}"#).unwrap();
    assert_eq!(prefs, Preferences::default());
}

#[tokio::test]
async fn preferences_reject_unknown_typography_sizes() {
    let (_dir, state, _store, _sink) = make_state("preferences-typography");
    let mut prefs = Preferences::default();

    for bad_size in [10.9, 14.5, f64::NAN] {
        prefs.ui_font_size = bad_size;
        let error = state.update_preferences(prefs.clone()).await.unwrap_err();
        assert!(error.contains("界面字号必须为"), "size {bad_size}: {error}");
    }
    prefs.ui_font_size = 12.0;
    for bad_size in [9.5, 16.5, f64::NAN] {
        prefs.mono_font_size = bad_size;
        let error = state.update_preferences(prefs.clone()).await.unwrap_err();
        assert!(
            error.contains("报文/代码字号必须为"),
            "size {bad_size}: {error}"
        );
    }
    prefs.mono_font_size = 11.5;

    prefs.ui_font = UiFontPreference::Songti;
    prefs.ui_font_size = 14.0;
    prefs.mono_font = MonoFontPreference::Monaco;
    prefs.mono_font_size = 16.0;
    assert_eq!(
        state.update_preferences(prefs.clone()).await.unwrap(),
        prefs
    );
    assert_eq!(state.get_bootstrap().unwrap().preferences, prefs);
}

// ---------------------------------------------------------------------------
// Export through AppState
// ---------------------------------------------------------------------------

#[tokio::test]
async fn export_messages_preserves_order_reads_raw_payload_and_rejects_missing_ids() {
    let (dir, state, _store, _sink) = make_state("export-state");

    let mut first = input("本地");
    first.processing_chain = vec![ProcessorStepInput {
        id: "b64".to_string(),
        kind: "base64".to_string(),
    }];
    let rec1 = state.save_connection(first).await.unwrap();
    let rec2 = state.save_connection(input("第二台")).await.unwrap();
    let id1 = rec1.config.id.clone();
    let id2 = rec2.config.id.clone();
    let (g1, _l1) = mark_active(&state, &id1);
    let (g2, _l2) = mark_active(&state, &id2);

    push(&state, &id1, g1, "t/1", b"aGVsbG8=");
    push(&state, &id1, g1, "t/2", b"!!!");
    push(&state, &id2, g2, "t/3", b"\xff\xfeplain,\"x\"\nline");
    assert_eq!(
        state
            .get_messages(None)
            .unwrap()
            .iter()
            .map(|m| m.id)
            .collect::<Vec<_>>(),
        vec![1, 2, 3]
    );

    let filters = ExportFilters {
        connection_id: Some(id1.clone()),
        connection_name: Some("本地".to_string()),
        category_mode: CategoryMode::Custom,
        category_ids: vec!["cat-1".to_string()],
        category_names: vec!["告警".to_string()],
        topic: Some("t/#".to_string()),
        keyword: "hello".to_string(),
    };

    // JSON export in the explicitly requested order [3, 1, 2].
    let json_path = dir.path().join("out.json");
    state
        .export_messages(ExportRequest {
            format: ExportFormat::Json,
            path: json_path.to_string_lossy().into_owned(),
            message_ids: vec![3, 1, 2],
            filters: filters.clone(),
        })
        .unwrap();
    let value: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&json_path).unwrap()).unwrap();
    assert_eq!(value["app"], "MQTT Watch");
    assert_eq!(value["filters"], serde_json::to_value(&filters).unwrap());
    chrono::DateTime::parse_from_rfc3339(value["exportedAt"].as_str().unwrap()).unwrap();
    let messages = value["messages"].as_array().unwrap();
    assert_eq!(
        messages
            .iter()
            .map(|message| message["sequence"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        vec![3, 1, 2]
    );
    assert_eq!(messages[0]["connectionName"], "第二台");
    assert_eq!(messages[1]["connectionName"], "本地");
    assert_eq!(messages[2]["connectionName"], "本地");

    // Message 3 (second connection): original payload, invalid UTF-8 -> HEX only.
    assert_eq!(
        STANDARD
            .decode(messages[0]["payloadBase64"].as_str().unwrap())
            .unwrap(),
        b"\xff\xfeplain,\"x\"\nline".to_vec()
    );
    assert_eq!(messages[0]["processingStatus"], "original");
    assert!(messages[0].get("payloadText").is_none());
    assert!(messages[0].get("processedPayloadBase64").is_none());

    // Message 1: raw payload exported intact even though processing produced "hello".
    assert_eq!(
        STANDARD
            .decode(messages[1]["payloadBase64"].as_str().unwrap())
            .unwrap(),
        b"aGVsbG8=".to_vec()
    );
    assert_eq!(messages[1]["payloadText"], "aGVsbG8=");
    assert_eq!(messages[1]["processingStatus"], "ok");
    assert_eq!(messages[1]["processedPayloadText"], "hello");
    assert_eq!(messages[1]["processedPayloadBytes"], 5);
    assert_eq!(
        STANDARD
            .decode(messages[1]["processedPayloadBase64"].as_str().unwrap())
            .unwrap(),
        b"hello".to_vec()
    );
    assert!(messages[1].get("processingError").is_none());

    // Message 2: failed processing -> error + raw payload; no processed fields.
    assert_eq!(
        STANDARD
            .decode(messages[2]["payloadBase64"].as_str().unwrap())
            .unwrap(),
        b"!!!".to_vec()
    );
    assert_eq!(messages[2]["processingStatus"], "error");
    assert!(messages[2]["processingError"]
        .as_str()
        .unwrap()
        .contains("第 1 步 base64"));
    assert!(messages[2].get("processedPayloadBase64").is_none());
    assert!(messages[2].get("processedPayloadText").is_none());
    assert!(messages[2].get("processedPayloadBytes").is_none());

    // CSV export: same order, BOM, CRLF, header.
    let csv_path = dir.path().join("out.csv");
    state
        .export_messages(ExportRequest {
            format: ExportFormat::Csv,
            path: csv_path.to_string_lossy().into_owned(),
            message_ids: vec![1, 3],
            filters: filters.clone(),
        })
        .unwrap();
    let csv_bytes = std::fs::read(&csv_path).unwrap();
    assert_eq!(&csv_bytes[..3], &[0xEF, 0xBB, 0xBF]);
    let csv_text = std::str::from_utf8(&csv_bytes[3..]).unwrap();
    assert!(csv_text.starts_with(
        "receivedAt,connection,topic,qos,retain,payloadText,payloadBase64,processingStatus,processingError,processedPayloadBytes,processedPayloadText,processedPayloadBase64\r\n"
    ));
    assert_eq!(csv_text.matches("\r\n").count(), 3, "header + 2 rows");
    assert!(csv_text.contains("本地"));
    assert!(csv_text.contains("第二台"));
    assert!(
        csv_text.find("t/1").unwrap() < csv_text.find("t/3").unwrap(),
        "CSV must follow messageIds order"
    );

    // Missing ids are an error; no file is silently produced.
    let missing_path = dir.path().join("missing.json");
    let error = state
        .export_messages(ExportRequest {
            format: ExportFormat::Json,
            path: missing_path.to_string_lossy().into_owned(),
            message_ids: vec![3, 999, 1000],
            filters: filters.clone(),
        })
        .unwrap_err();
    assert!(error.contains("999"), "{error}");
    assert!(error.contains("1000"), "{error}");
    assert!(error.contains("找不到"), "{error}");
    assert!(!missing_path.exists());

    // Empty selection / empty path / unwritable path are rejected with clear text.
    let error = state
        .export_messages(ExportRequest {
            format: ExportFormat::Json,
            path: missing_path.to_string_lossy().into_owned(),
            message_ids: Vec::new(),
            filters: filters.clone(),
        })
        .unwrap_err();
    assert!(error.contains("为空"), "{error}");
    let error = state
        .export_messages(ExportRequest {
            format: ExportFormat::Json,
            path: "   ".to_string(),
            message_ids: vec![1],
            filters: filters.clone(),
        })
        .unwrap_err();
    assert!(error.contains("导出路径不能为空"), "{error}");
    let bad_path = dir.path().join("no-such-dir").join("out.json");
    let error = state
        .export_messages(ExportRequest {
            format: ExportFormat::Json,
            path: bad_path.to_string_lossy().into_owned(),
            message_ids: vec![1],
            filters: filters.clone(),
        })
        .unwrap_err();
    assert!(error.contains("写入导出文件失败"), "{error}");

    // Export must not clear or alter the buffers.
    assert_eq!(state.get_messages(None).unwrap().len(), 3);

    // Export uses the processing chain current at export time.
    let live = state.get_bootstrap().unwrap().connections[0].clone();
    let mut no_chain = edit_input(&live);
    no_chain.processing_chain = Vec::new();
    state.save_connection(no_chain).await.unwrap();
    let after_chain_path = dir.path().join("after-chain.json");
    state
        .export_messages(ExportRequest {
            format: ExportFormat::Json,
            path: after_chain_path.to_string_lossy().into_owned(),
            message_ids: vec![1],
            filters,
        })
        .unwrap();
    let value: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&after_chain_path).unwrap()).unwrap();
    assert_eq!(value["messages"][0]["processingStatus"], "original");
    assert!(value["messages"][0].get("processedPayloadBase64").is_none());
    assert_eq!(
        STANDARD
            .decode(value["messages"][0]["payloadBase64"].as_str().unwrap())
            .unwrap(),
        b"aGVsbG8=".to_vec()
    );
}

// ---------------------------------------------------------------------------
// State load failure handling
// ---------------------------------------------------------------------------

#[tokio::test]
async fn corrupt_state_file_is_preserved_and_blocks_all_commands() {
    let dir = TempDir::new("corrupt-state");
    let path = dir.path().join("state.json");
    let original = b"{ definitely not json";
    std::fs::write(&path, original).unwrap();

    let store = Arc::new(MemoryPasswordStore::new());
    let sink = Arc::new(RecordingSink::new());
    let state = AppState::initialize(dir.path().to_path_buf(), store.clone(), sink.clone());

    let error = state.get_bootstrap().unwrap_err();
    assert!(error.contains("状态文件读取失败"), "{error}");
    assert!(error.contains("原文件已保留"), "{error}");
    assert_eq!(std::fs::read(&path).unwrap(), original);

    // Every command refuses and never overwrites the broken file.
    let mut request = input("新连接");
    request.password = Some("pw".to_string());
    assert!(state
        .save_connection(request)
        .await
        .unwrap_err()
        .contains("状态文件"));
    assert!(state
        .save_category(CategoryInput {
            id: None,
            name: "x".to_string(),
            color: "#000000".to_string(),
            filters: vec![],
        })
        .await
        .unwrap_err()
        .contains("状态文件"));
    assert!(state
        .update_preferences(Preferences::default())
        .await
        .unwrap_err()
        .contains("状态文件"));
    assert!(state.connect("any").await.unwrap_err().contains("状态文件"));
    assert!(state
        .disconnect("any")
        .await
        .unwrap_err()
        .contains("状态文件"));
    assert!(state
        .delete_connection("any")
        .await
        .unwrap_err()
        .contains("状态文件"));
    assert!(state
        .delete_category("any")
        .await
        .unwrap_err()
        .contains("状态文件"));
    assert!(state.get_messages(None).unwrap_err().contains("状态文件"));
    assert!(state.clear_messages(None).unwrap_err().contains("状态文件"));
    assert!(state
        .export_messages(ExportRequest {
            format: ExportFormat::Json,
            path: dir.path().join("x.json").to_string_lossy().into_owned(),
            message_ids: vec![1],
            filters: ExportFilters::default(),
        })
        .unwrap_err()
        .contains("状态文件"));
    assert_eq!(std::fs::read(&path).unwrap(), original);
    assert_eq!(store.peek("any"), None);
}

#[tokio::test]
async fn semantically_invalid_state_is_rejected_and_preserved() {
    // A structurally valid file with an invalid filter is a load failure too.
    let dir = TempDir::new("invalid-state");
    let mut persisted = PersistedState::default();
    let config = normalize_connection_input(&input("坏连接"), "conn-bad".to_string())
        .unwrap()
        .config;
    let mut record = ConnectionRecord::new(config, false);
    record.config.subscriptions = vec![Subscription {
        filter: "a/#/b".to_string(),
        qos: 0,
    }];
    persisted.connections.push(record);
    storage::save_state(dir.path(), &persisted).unwrap();
    let before = std::fs::read(dir.path().join("state.json")).unwrap();

    let state = AppState::initialize(
        dir.path().to_path_buf(),
        Arc::new(MemoryPasswordStore::new()),
        Arc::new(RecordingSink::new()),
    );
    let error = state.get_bootstrap().unwrap_err();
    assert!(error.contains("状态文件校验失败"), "{error}");
    assert!(error.contains("第 3 个字符"), "{error}");
    assert!(error.contains("原文件已保留"), "{error}");
    assert_eq!(
        std::fs::read(dir.path().join("state.json")).unwrap(),
        before
    );

    // Unsupported version is reported and the file is left alone.
    let dir2 = TempDir::new("invalid-version");
    let persisted = PersistedState {
        version: 2,
        ..PersistedState::default()
    };
    storage::save_state(dir2.path(), &persisted).unwrap();
    let before2 = std::fs::read(dir2.path().join("state.json")).unwrap();
    let state2 = AppState::initialize(
        dir2.path().to_path_buf(),
        Arc::new(MemoryPasswordStore::new()),
        Arc::new(RecordingSink::new()),
    );
    let error = state2.get_bootstrap().unwrap_err();
    assert!(error.contains("不支持的 version"), "{error}");
    assert_eq!(
        std::fs::read(dir2.path().join("state.json")).unwrap(),
        before2
    );
}

#[tokio::test]
async fn restart_restores_configuration_but_messages_are_memory_only() {
    let dir = TempDir::new("restart");
    let store = Arc::new(MemoryPasswordStore::new());
    let sink = Arc::new(RecordingSink::new());
    let state = AppState::initialize(dir.path().to_path_buf(), store.clone(), sink.clone());

    let mut request = input("重启测试");
    request.password = Some("secret".to_string());
    request.processing_chain = vec![ProcessorStepInput {
        id: "g".to_string(),
        kind: "gzip".to_string(),
    }];
    let record = state.save_connection(request).await.unwrap();
    let id = record.config.id.clone();
    let category = state
        .save_category(CategoryInput {
            id: None,
            name: "告警".to_string(),
            color: "#ef4444".to_string(),
            filters: vec!["a/#".to_string()],
        })
        .await
        .unwrap();
    state
        .update_preferences(Preferences {
            message_limit_per_connection: 4_321,
            theme: ThemePreference::Light,
            ..Preferences::default()
        })
        .await
        .unwrap();

    let (generation, _log) = mark_active(&state, &id);
    push(&state, &id, generation, "a/b", b"hello");
    state.flush_pending_batch();
    assert_eq!(state.get_messages(None).unwrap().len(), 1);

    let state2 = AppState::initialize(
        dir.path().to_path_buf(),
        store.clone(),
        Arc::new(RecordingSink::new()),
    );
    let bootstrap = state2.get_bootstrap().unwrap();
    assert_eq!(bootstrap.connections.len(), 1);
    assert_eq!(
        bootstrap.connections[0].config.processing_chain[0].kind,
        ProcessorKind::Gzip
    );
    assert!(bootstrap.connections[0].has_password);
    assert_eq!(store.peek(&id).as_deref(), Some("secret"));
    assert_eq!(bootstrap.categories, vec![category]);
    assert_eq!(bootstrap.preferences.message_limit_per_connection, 4_321);
    assert_eq!(bootstrap.preferences.theme, ThemePreference::Light);
    assert_eq!(bootstrap.statuses.len(), 1);
    assert_eq!(bootstrap.statuses[0].status, ConnectionStatus::Disconnected);
    assert!(bootstrap.statuses[0].error.is_none());
    assert!(bootstrap.statuses[0].retry_in_ms.is_none());
    // Message buffers are in memory only.
    assert!(state2.get_messages(None).unwrap().is_empty());
    assert_eq!(state2.lock_core().buffers[&id].limit(), 4_321);
}

// ---------------------------------------------------------------------------
// Worker hooks, stale generations, status events
// ---------------------------------------------------------------------------

#[tokio::test]
async fn stale_generations_cannot_write_status_messages_or_errors() {
    let (_dir, state, _store, sink) = make_state("stale-generation");
    let record = state.save_connection(input("c")).await.unwrap();
    let id = record.config.id.clone();
    let (generation, log) = mark_active(&state, &id);

    // Manual disconnect bumps the generation and removes the worker.
    state.disconnect(&id).await.unwrap();
    tokio::task::yield_now().await;
    assert!(control_messages(&log).contains(&ControlMessage::Stop));

    let statuses_before = sink.statuses().len();
    let errors_before = sink.subscription_errors().len();

    assert!(state.subscriptions_for(&id, generation).is_none());
    assert!(state.on_connected(&id, generation).is_none());
    assert!(!state.set_reconnecting(&id, generation, "不应出现", Some(1_000)));
    assert!(!state.emit_subscription_error(&id, generation, "a/#", "不应出现"));
    assert!(!state.record_incoming(&id, generation, incoming("a/b", b"late")));
    state.worker_exited(&id, generation, Some("不应出现".to_string()));

    tokio::task::yield_now().await;
    assert_eq!(
        sink.statuses().len(),
        statuses_before,
        "stale worker emitted a status"
    );
    assert_eq!(
        sink.subscription_errors().len(),
        errors_before,
        "stale worker emitted a subscription error"
    );
    assert!(state.get_messages(None).unwrap().is_empty());
    let bootstrap = state.get_bootstrap().unwrap();
    assert_eq!(bootstrap.statuses[0].status, ConnectionStatus::Disconnected);
    assert!(bootstrap.statuses[0].error.is_none());
}

#[tokio::test]
async fn worker_status_hooks_emit_expected_dtos() {
    let (_dir, state, _store, sink) = make_state("worker-hooks");
    let record = state.save_connection(input("c")).await.unwrap();
    let id = record.config.id.clone();
    let (generation, _log) = mark_active(&state, &id);

    // Connected + subscriptions returned for initial subscribe-all.
    let subscriptions = state.on_connected(&id, generation).unwrap();
    assert_eq!(subscriptions, record.config.subscriptions);
    let connected = sink.last_status().unwrap();
    assert_eq!(connected.connection_id, id);
    assert_eq!(connected.status, ConnectionStatus::Connected);
    assert!(connected.error.is_none());
    assert!(connected.retry_in_ms.is_none());

    // Reconnecting while waiting for the backoff: error + retryInMs.
    assert!(state.set_reconnecting(&id, generation, "连接被拒绝", Some(1_000)));
    let reconnecting = sink.last_status().unwrap();
    assert_eq!(reconnecting.status, ConnectionStatus::Reconnecting);
    assert_eq!(reconnecting.error.as_deref(), Some("连接被拒绝"));
    assert_eq!(reconnecting.retry_in_ms, Some(1_000));

    // Retry attempt starting: retryInMs cleared, error kept until connected.
    assert!(state.set_reconnecting(&id, generation, "连接被拒绝", None));
    let retrying = sink.last_status().unwrap();
    assert_eq!(retrying.status, ConnectionStatus::Reconnecting);
    assert_eq!(retrying.error.as_deref(), Some("连接被拒绝"));
    assert!(retrying.retry_in_ms.is_none());

    // SUBACK failures go out as subscription-error with the filter and a
    // displayable Chinese reason.
    assert!(state.emit_subscription_error(&id, generation, "a/#", "Broker 拒绝订阅：未授权"));
    assert_eq!(
        sink.subscription_errors(),
        vec![(
            id.clone(),
            "a/#".to_string(),
            "Broker 拒绝订阅：未授权".to_string()
        )]
    );

    let bootstrap = state.get_bootstrap().unwrap();
    assert_eq!(bootstrap.statuses[0].status, ConnectionStatus::Reconnecting);
    assert_eq!(bootstrap.statuses[0].error.as_deref(), Some("连接被拒绝"));

    // Natural worker exit (autoReconnect=false failure): disconnected + error,
    // worker slot released, connection becomes editable again.
    state.worker_exited(&id, generation, Some("连接失败：连接被拒绝".to_string()));
    let last = sink.last_status().unwrap();
    assert_eq!(last.status, ConnectionStatus::Disconnected);
    assert_eq!(last.error.as_deref(), Some("连接失败：连接被拒绝"));
    assert!(last.retry_in_ms.is_none());
    assert!(!state.lock_core().is_active(&id));
    let live = state.get_bootstrap().unwrap().connections[0].clone();
    let mut editable = edit_input(&live);
    editable.host = "127.0.0.9".to_string();
    let updated = state.save_connection(editable).await.unwrap();
    assert_eq!(updated.config.host, "127.0.0.9");
}

// ---------------------------------------------------------------------------
// Connection lifecycle: missing keychain password + real supervisor retries
// ---------------------------------------------------------------------------

#[tokio::test]
async fn connect_fails_cleanly_when_saved_password_is_missing_from_keychain() {
    let dir = TempDir::new("connect-missing-password");
    let store1 = Arc::new(MemoryPasswordStore::new());
    let state1 = AppState::initialize(
        dir.path().to_path_buf(),
        store1,
        Arc::new(RecordingSink::new()),
    );
    let mut request = input("带密码");
    request.password = Some("pw".to_string());
    let record = state1.save_connection(request).await.unwrap();
    let id = record.config.id.clone();

    // New process: state.json says hasPassword=true, but the keychain is empty.
    let store2 = Arc::new(MemoryPasswordStore::new());
    let sink2 = Arc::new(RecordingSink::new());
    let state2 = AppState::initialize(dir.path().to_path_buf(), store2, sink2.clone());

    let error = state2.connect(&id).await.unwrap_err();
    assert!(error.contains("钥匙串"), "{error}");
    assert!(error.contains("密码"), "{error}");

    let bootstrap = state2.get_bootstrap().unwrap();
    assert_eq!(bootstrap.statuses[0].status, ConnectionStatus::Disconnected);
    assert!(bootstrap.statuses[0]
        .error
        .as_deref()
        .unwrap_or("")
        .contains("钥匙串"));
    let last = sink2.last_status().unwrap();
    assert_eq!(last.status, ConnectionStatus::Disconnected);
    assert!(last.error.is_some());
    // No worker was left behind; the connection is inactive and repeat
    // disconnect is safe.
    assert!(state2.lock_core().workers.is_empty());
    state2.disconnect(&id).await.unwrap();
    let last = sink2.last_status().unwrap();
    assert_eq!(last.status, ConnectionStatus::Disconnected);
    assert!(last.error.is_none());
    let statuses_after = sink2.statuses().len();
    state2.disconnect(&id).await.unwrap();
    assert_eq!(sink2.statuses().len(), statuses_after);

    // Connecting an unknown connection is a Chinese error too.
    assert!(state2
        .connect("no-such-id")
        .await
        .unwrap_err()
        .contains("连接不存在"));
    assert!(state2
        .disconnect("no-such-id")
        .await
        .unwrap_err()
        .contains("连接不存在"));
}

#[tokio::test]
async fn supervisor_reconnects_refused_ports_and_manual_disconnect_stops_retries() {
    let (_dir, state, _store, sink) = make_state("supervisor-refused");
    let port_a = free_port();
    let port_b = free_port();

    let mut a = input("自动重连");
    a.port = port_a as i64;
    a.auto_reconnect = true;
    a.subscriptions = Vec::new();
    let mut b = input("不重连");
    b.port = port_b as i64;
    b.auto_reconnect = false;
    b.subscriptions = Vec::new();
    let rec_a = state.save_connection(a).await.unwrap();
    let rec_b = state.save_connection(b).await.unwrap();
    let id_a = rec_a.config.id.clone();
    let id_b = rec_b.config.id.clone();

    // Repeated connect must leave exactly one worker for id_a.
    state.connect(&id_a).await.unwrap();
    state.connect(&id_a).await.unwrap();
    assert_eq!(state.lock_core().workers.len(), 1);
    state.connect(&id_b).await.unwrap();
    assert_eq!(state.lock_core().workers.len(), 2);

    // autoReconnect=true: first failure -> reconnecting with 1s backoff + error.
    let status_a = wait_status(
        &sink,
        &id_a,
        |status| {
            status.status == ConnectionStatus::Reconnecting
                && status.retry_in_ms == Some(INITIAL_BACKOFF_MS)
        },
        Duration::from_secs(8),
    )
    .await;
    let error_a = status_a.error.as_deref().unwrap_or("");
    assert!(error_a.contains("连接被拒绝"), "{error_a}");

    // autoReconnect=false: final failure -> disconnected + error, no retry.
    let status_b = wait_status(
        &sink,
        &id_b,
        |status| status.status == ConnectionStatus::Disconnected && status.error.is_some(),
        Duration::from_secs(8),
    )
    .await;
    let error_b = status_b.error.as_deref().unwrap_or("");
    assert!(error_b.contains("连接被拒绝"), "{error_b}");
    assert!(status_b.retry_in_ms.is_none());
    assert_eq!(
        state.lock_core().workers.len(),
        1,
        "the non-reconnecting worker should have released its slot"
    );

    let bootstrap = state.get_bootstrap().unwrap();
    let status_of = |id: &str| {
        bootstrap
            .statuses
            .iter()
            .find(|status| status.connection_id == id)
            .cloned()
            .unwrap()
    };
    assert_eq!(status_of(&id_a).status, ConnectionStatus::Reconnecting);
    assert_eq!(status_of(&id_b).status, ConnectionStatus::Disconnected);
    assert!(status_of(&id_b).error.is_some());

    // Manual disconnect stops the reconnect loop: no event after the would-be
    // 1s retry window.
    state.disconnect(&id_a).await.unwrap();
    let count_after_disconnect = sink.statuses().len();
    let last = sink.last_status().unwrap();
    assert_eq!(last.connection_id, id_a);
    assert_eq!(last.status, ConnectionStatus::Disconnected);
    assert!(last.error.is_none());
    assert!(last.retry_in_ms.is_none());
    tokio::time::sleep(Duration::from_millis(1_400)).await;
    assert_eq!(
        sink.statuses().len(),
        count_after_disconnect,
        "worker kept emitting after manual disconnect: {:?}",
        sink.statuses()
    );
    assert!(state.lock_core().workers.is_empty());

    // autoReconnect=false left its connection editable (host change accepted).
    let b_record = state
        .get_bootstrap()
        .unwrap()
        .connections
        .into_iter()
        .find(|record| record.config.id == id_b)
        .unwrap();
    let mut edit = edit_input(&b_record);
    edit.host = "127.0.0.2".to_string();
    let updated = state.save_connection(edit).await.unwrap();
    assert_eq!(updated.config.host, "127.0.0.2");

    // Repeated disconnect stays safe and does not repeat events.
    state.disconnect(&id_b).await.unwrap();
    let after = sink.statuses().len();
    state.disconnect(&id_b).await.unwrap();
    assert_eq!(sink.statuses().len(), after);
}

// ---------------------------------------------------------------------------
// Publish: validation and the AppState -> worker request/reply path
// ---------------------------------------------------------------------------

#[test]
fn publish_validation_preserves_bytes_and_rejects_bad_inputs() {
    use crate::models::MAX_PACKET_SIZE;

    let mut request = PublishInput {
        connection_id: "c1".to_string(),
        topic: "factory/line-1/command".to_string(),
        payload_base64: STANDARD.encode([0u8, 0xff, b'\n', b' ', b'a']),
        qos: 2,
        retain: true,
    };
    let validated = validate_publish(&request).unwrap();
    assert_eq!(validated.topic, "factory/line-1/command");
    assert_eq!(validated.payload, vec![0u8, 0xff, b'\n', b' ', b'a']);
    assert_eq!(validated.qos, 2);
    assert!(validated.retain);

    // Empty payload is a valid MQTT publish (the usual way to clear a retained
    // message when the retain flag is set).
    request.payload_base64 = String::new();
    assert!(validate_publish(&request).unwrap().payload.is_empty());

    request.topic = String::new();
    assert!(validate_publish(&request).unwrap_err().contains("不能为空"));
    request.topic = "a/+/b".to_string();
    assert!(validate_publish(&request).unwrap_err().contains("通配符"));
    request.topic = "a/#".to_string();
    assert!(validate_publish(&request).unwrap_err().contains("通配符"));
    request.topic = "a\0b".to_string();
    assert!(validate_publish(&request).unwrap_err().contains("空字符"));
    request.topic = "x".repeat(65_536);
    assert!(validate_publish(&request).unwrap_err().contains("65535"));
    request.topic = "valid/topic".to_string();

    request.qos = -1;
    assert!(validate_publish(&request).unwrap_err().contains("QoS"));
    request.qos = 3;
    assert!(validate_publish(&request).unwrap_err().contains("QoS"));
    request.qos = 0;

    request.payload_base64 = "not base64!".to_string();
    assert!(validate_publish(&request).unwrap_err().contains("Base64"));

    // Topic + payload must leave room for the MQTT header within the same
    // 32 MiB packet ceiling used by the client.
    request.payload_base64 = STANDARD.encode(vec![0u8; MAX_PACKET_SIZE]);
    assert!(validate_publish(&request).unwrap_err().contains("32 MiB"));
}

#[tokio::test]
async fn publish_message_sends_exact_topic_payload_qos_and_retain_to_the_worker() {
    let (_dir, state, _store, _sink) = make_state("publish-success");
    let record = state.save_connection(input("发布测试")).await.unwrap();
    let id = record.config.id.clone();
    let (_generation, _control_log, publish_log) = mark_active_with_publish(&state, &id, Ok(()));

    let bytes = vec![0u8, 0xff, b'\n', b' ', b'x'];
    state
        .publish_message(PublishInput {
            connection_id: id.clone(),
            topic: "factory/line-1/command".to_string(),
            payload_base64: STANDARD.encode(&bytes),
            qos: 1,
            retain: true,
        })
        .await
        .unwrap();

    let recorded = publish_log.lock().unwrap().clone();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].topic, "factory/line-1/command");
    assert_eq!(recorded[0].payload, bytes);
    assert_eq!(recorded[0].qos, 1);
    assert!(recorded[0].retain);
}

#[tokio::test]
async fn publish_message_rejects_offline_unknown_and_reconnecting_connections() {
    let (_dir, state, _store, _sink) = make_state("publish-offline");
    let record = state.save_connection(input("发布测试")).await.unwrap();
    let id = record.config.id.clone();
    let request = |connection_id: &str| PublishInput {
        connection_id: connection_id.to_string(),
        topic: "a/b".to_string(),
        payload_base64: STANDARD.encode(b"hello"),
        qos: 0,
        retain: false,
    };

    let error = state.publish_message(request(&id)).await.unwrap_err();
    assert!(error.contains("发布测试"), "{error}");
    assert!(error.contains("未连接"), "{error}");

    let missing = state
        .publish_message(request("does-not-exist"))
        .await
        .unwrap_err();
    assert!(missing.contains("连接不存在"), "{missing}");

    let (_generation, _control_log, publish_log) = mark_active_with_publish(&state, &id, Ok(()));
    {
        let mut core = state.lock_core();
        core.set_status(ConnectionStatusDto::new(
            &id,
            ConnectionStatus::Reconnecting,
        ));
    }
    let error = state.publish_message(request(&id)).await.unwrap_err();
    assert!(error.contains("未连接"), "{error}");
    assert!(
        publish_log.lock().unwrap().is_empty(),
        "a reconnecting connection must not queue a publish"
    );
}

#[tokio::test]
async fn publish_message_surfaces_worker_rejection() {
    let (_dir, state, _store, _sink) = make_state("publish-rejected");
    let record = state.save_connection(input("发布测试")).await.unwrap();
    let id = record.config.id.clone();
    let (_generation, _control_log, _publish_log) =
        mark_active_with_publish(&state, &id, Err("Broker 拒绝了这次发布".to_string()));

    let error = state
        .publish_message(PublishInput {
            connection_id: id,
            topic: "a/b".to_string(),
            payload_base64: STANDARD.encode(b"hello"),
            qos: 1,
            retain: false,
        })
        .await
        .unwrap_err();
    assert_eq!(error, "Broker 拒绝了这次发布");
}
