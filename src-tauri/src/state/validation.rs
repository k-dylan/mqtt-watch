//! Pure validation and normalization helpers for connection inputs and the
//! persisted state document.
//!
//! Kept separate from `AppState` so the rules can be read, audited and tested
//! without touching locks, storage or the Keychain.

use std::collections::HashSet;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;

use crate::categories;
use crate::i18n::{tr, tr_static};
use crate::models::{
    ConnectionConfig, ConnectionInput, PersistedState, Preferences, PublishInput, Subscription,
    MAX_MESSAGE_LIMIT, MAX_PACKET_SIZE, MIN_MESSAGE_LIMIT, MONO_FONT_SIZES, STATE_VERSION,
    UI_FONT_SIZES,
};
use crate::processors;

/// Password change requested by a `ConnectionInput`.
pub(super) enum PasswordAction {
    Keep,
    Clear,
    Set(String),
}

/// Validated `ConnectionInput` plus its backend-assigned id.
pub(super) struct NormalizedConnectionInput {
    pub(super) config: ConnectionConfig,
    pub(super) password: Option<String>,
}

pub(super) fn normalize_connection_input(
    input: &ConnectionInput,
    id: String,
) -> Result<NormalizedConnectionInput, String> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err(tr("服务名称不能为空", "Service name is required"));
    }
    let host = input.host.trim();
    if host.is_empty() {
        return Err(tr("host 不能为空", "Host is required"));
    }
    let client_id = input.client_id.trim();
    if client_id.is_empty() {
        return Err(tr("Client ID 不能为空", "Client ID is required"));
    }
    if !(1..=65_535).contains(&input.port) {
        return Err(tr(
            format!("端口必须是 1–65535 之间的整数（当前：{}）", input.port),
            format!(
                "Port must be an integer between 1 and 65535 (current: {})",
                input.port
            ),
        ));
    }
    if !(0..=65_535).contains(&input.keep_alive_secs) {
        return Err(tr(
            format!(
                "Keep Alive 必须是 0–65535 之间的整数（当前：{}）",
                input.keep_alive_secs
            ),
            format!(
                "Keep Alive must be an integer between 0 and 65535 (current: {})",
                input.keep_alive_secs
            ),
        ));
    }

    validate_subscription_list(
        input
            .subscriptions
            .iter()
            .map(|subscription| (subscription.filter.as_str(), subscription.qos)),
    )?;
    let subscriptions: Vec<Subscription> = input
        .subscriptions
        .iter()
        .map(|subscription| Subscription {
            filter: subscription.filter.clone(),
            qos: subscription.qos as u8,
        })
        .collect();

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
pub(super) fn immutable_changes(
    old: &ConnectionConfig,
    new: &ConnectionConfig,
) -> Vec<&'static str> {
    let mut changed = Vec::new();
    if old.host != new.host {
        changed.push("host");
    }
    if old.port != new.port {
        changed.push(tr_static("端口", "port"));
    }
    if old.tls != new.tls {
        changed.push("TLS");
    }
    if old.mqtt_version != new.mqtt_version {
        changed.push(tr_static("MQTT 版本", "MQTT version"));
    }
    if old.client_id != new.client_id {
        changed.push("Client ID");
    }
    if old.username != new.username {
        changed.push(tr_static("用户名", "username"));
    }
    if old.keep_alive_secs != new.keep_alive_secs {
        changed.push("Keep Alive");
    }
    if old.clean_session != new.clean_session {
        changed.push("Clean Session");
    }
    if old.auto_reconnect != new.auto_reconnect {
        changed.push(tr_static("自动重连", "auto reconnect"));
    }
    changed
}

pub(super) fn validate_preferences(preferences: &Preferences) -> Result<(), String> {
    let limit = preferences.message_limit_per_connection;
    if !(MIN_MESSAGE_LIMIT..=MAX_MESSAGE_LIMIT).contains(&limit) {
        return Err(tr(
            format!(
                "每连接报文上限必须在 {MIN_MESSAGE_LIMIT}–{MAX_MESSAGE_LIMIT} 之间（当前：{limit}）"
            ),
            format!(
                "Messages per connection must be between {MIN_MESSAGE_LIMIT} and {MAX_MESSAGE_LIMIT} (current: {limit})"
            ),
        ));
    }
    if !UI_FONT_SIZES.contains(&preferences.ui_font_size) {
        return Err(tr(
            format!(
                "界面字号必须为 11、12、13 或 14（当前：{}）",
                preferences.ui_font_size
            ),
            format!(
                "Interface font size must be 11, 12, 13 or 14 (current: {})",
                preferences.ui_font_size
            ),
        ));
    }
    if !MONO_FONT_SIZES.contains(&preferences.mono_font_size) {
        return Err(tr(
            format!(
                "报文/代码字号必须为 10、11、11.5、12、13、14、15 或 16（当前：{}）",
                preferences.mono_font_size
            ),
            format!(
                "Payload / code font size must be 10, 11, 11.5, 12, 13, 14, 15 or 16 (current: {})",
                preferences.mono_font_size
            ),
        ));
    }
    Ok(())
}

/// Validate the whole state loaded from disk. Any semantic problem is treated
/// as a load failure so the original file is preserved for manual repair.
pub(super) fn validate_persisted_state(state: &PersistedState) -> Result<(), String> {
    if state.version != STATE_VERSION {
        return Err(tr(
            format!(
                "不支持的 version：{}（当前仅支持 version {STATE_VERSION}）",
                state.version
            ),
            format!(
                "Unsupported version: {} (only version {STATE_VERSION} is supported)",
                state.version
            ),
        ));
    }
    validate_preferences(&state.preferences).map_err(|error| {
        tr(
            format!("preferences 不合法：{error}"),
            format!("Invalid preferences: {error}"),
        )
    })?;

    let mut connection_ids: HashSet<&str> = HashSet::new();
    for (index, record) in state.connections.iter().enumerate() {
        let config = &record.config;
        let label = if config.name.trim().is_empty() {
            tr(
                format!("第 {} 个连接", index + 1),
                format!("connection {}", index + 1),
            )
        } else {
            tr(
                format!("连接「{}」", config.name.trim()),
                format!("connection “{}”", config.name.trim()),
            )
        };
        if config.id.trim().is_empty() {
            return Err(tr(
                format!("{label} 缺少 id"),
                format!("{label} is missing an id"),
            ));
        }
        if !connection_ids.insert(config.id.as_str()) {
            return Err(tr(
                format!("连接 id 重复：{}", config.id),
                format!("Duplicate connection id: {}", config.id),
            ));
        }
        if config.name.trim().is_empty() {
            return Err(tr(
                format!("{label} 的名称不能为空"),
                format!("{label} name is required"),
            ));
        }
        if config.host.trim().is_empty() {
            return Err(tr(
                format!("{label} 的 host 不能为空"),
                format!("{label} host is required"),
            ));
        }
        if config.client_id.trim().is_empty() {
            return Err(tr(
                format!("{label} 的 Client ID 不能为空"),
                format!("{label} Client ID is required"),
            ));
        }
        if config.port == 0 {
            return Err(tr(
                format!("{label} 的端口必须在 1–65535 之间"),
                format!("{label} port must be between 1 and 65535"),
            ));
        }
        validate_subscriptions(&config.subscriptions)
            .map_err(|error| tr(format!("{label}：{error}"), format!("{label}: {error}")))?;
        processors::validate_chain(&config.processing_chain)
            .map_err(|error| tr(format!("{label}：{error}"), format!("{label}: {error}")))?;
    }

    let mut category_ids: HashSet<&str> = HashSet::new();
    for (index, category) in state.categories.iter().enumerate() {
        let label = if category.name.trim().is_empty() {
            tr(
                format!("第 {} 个分类", index + 1),
                format!("category {}", index + 1),
            )
        } else {
            tr(
                format!("分类「{}」", category.name.trim()),
                format!("category “{}”", category.name.trim()),
            )
        };
        if category.id.trim().is_empty() {
            return Err(tr(
                format!("{label} 缺少 id"),
                format!("{label} is missing an id"),
            ));
        }
        if !category_ids.insert(category.id.as_str()) {
            return Err(tr(
                format!("分类 id 重复：{}", category.id),
                format!("Duplicate category id: {}", category.id),
            ));
        }
        if category.name.trim().is_empty() {
            return Err(tr(
                format!("{label} 的名称不能为空"),
                format!("{label} name is required"),
            ));
        }
        categories::validate_color(&category.color)
            .map_err(|error| tr(format!("{label}：{error}"), format!("{label}: {error}")))?;
        for (rule_index, filter) in category.filters.iter().enumerate() {
            categories::validate_filter(filter).map_err(|error| {
                tr(
                    format!(
                        "{label} 的第 {} 条 topic 规则不合法：{error}",
                        rule_index + 1
                    ),
                    format!("{label}: topic rule {} is invalid: {error}", rule_index + 1),
                )
            })?;
        }
    }
    Ok(())
}

fn validate_subscriptions(subscriptions: &[Subscription]) -> Result<(), String> {
    validate_subscription_list(
        subscriptions
            .iter()
            .map(|subscription| (subscription.filter.as_str(), i64::from(subscription.qos))),
    )
}

/// Shared subscription validation for command inputs (qos as an unvalidated
/// `i64`) and persisted state (qos as `u8`). Enforces QoS 0–2, MQTT filter
/// syntax (with character position) and no duplicate filters within one list.
fn validate_subscription_list<'a, I>(subscriptions: I) -> Result<(), String>
where
    I: IntoIterator<Item = (&'a str, i64)>,
{
    let mut seen: HashSet<&str> = HashSet::new();
    for (index, (filter, qos)) in subscriptions.into_iter().enumerate() {
        let position = index + 1;
        if !(0..=2).contains(&qos) {
            return Err(tr(
                format!("第 {position} 个订阅的 QoS 必须为 0、1 或 2（当前：{qos}）"),
                format!("Subscription {position} QoS must be 0, 1 or 2 (current: {qos})"),
            ));
        }
        categories::validate_filter(filter).map_err(|error| {
            tr(
                format!("第 {position} 个订阅的 filter 不合法：{error}"),
                format!("Subscription {position} filter is invalid: {error}"),
            )
        })?;
        if !seen.insert(filter) {
            return Err(tr(
                format!("订阅 filter 重复：{filter}（同一条连接内不允许重复 filter）"),
                format!(
                    "Duplicate subscription filter: {filter} (filters must be unique within a connection)"
                ),
            ));
        }
    }
    Ok(())
}

/// A validated publish request, with the payload decoded exactly once.
#[derive(Debug)]
pub(super) struct ValidatedPublish {
    pub(super) topic: String,
    pub(super) payload: Vec<u8>,
    pub(super) qos: u8,
    pub(super) retain: bool,
}

/// Validate a topic name (not a filter): non-empty, no wildcards / NUL, fits
/// the MQTT UTF-8 length limit. Publish topics must always be exact.
pub(super) fn validate_publish_topic(topic: &str) -> Result<(), String> {
    if topic.is_empty() {
        return Err(tr("Topic 不能为空", "Topic is required"));
    }
    if topic.contains('+') || topic.contains('#') {
        return Err(tr(
            "发布 Topic 不能包含通配符「+」或「#」",
            "A publish topic cannot contain the wildcards “+” or “#”",
        ));
    }
    if topic.contains('\0') {
        return Err(tr(
            "Topic 不能包含空字符（U+0000）",
            "Topic cannot contain a NUL character (U+0000)",
        ));
    }
    if topic.len() > 65_535 {
        return Err(tr(
            format!(
                "Topic 过长：UTF-8 编码后为 {} 字节，超过 65535 字节上限",
                topic.len()
            ),
            format!(
                "Topic is too long: {} bytes in UTF-8, over the 65,535-byte limit",
                topic.len()
            ),
        ));
    }
    Ok(())
}

/// Validate the whole `publish_message` input. `payload_base64` is the single
/// source of truth for the bytes that go on the wire; no whitespace trimming or
/// newline appending happens here.
pub(super) fn validate_publish(input: &PublishInput) -> Result<ValidatedPublish, String> {
    if !(0..=2).contains(&input.qos) {
        return Err(tr(
            format!("QoS 必须为 0、1 或 2（当前：{}）", input.qos),
            format!("QoS must be 0, 1 or 2 (current: {})", input.qos),
        ));
    }
    validate_publish_topic(&input.topic)?;

    let payload = STANDARD
        .decode(input.payload_base64.as_bytes())
        .map_err(|error| {
            tr(
                format!("payload 的 Base64 数据无法解码：{error}"),
                format!("The payload Base64 data cannot be decoded: {error}"),
            )
        })?;

    // Leave room for the fixed header, topic field, packet id and (MQTT 5)
    // empty properties; rumqttc enforces the same 32 MiB outgoing cap.
    if input.topic.len() + payload.len() + 64 > MAX_PACKET_SIZE {
        return Err(tr(
            "payload 过大：Topic 与 payload 合计超过 32 MiB 报文上限",
            "Payload is too large: topic and payload exceed the 32 MiB packet limit",
        ));
    }

    Ok(ValidatedPublish {
        topic: input.topic.clone(),
        payload,
        qos: input.qos as u8,
        retain: input.retain,
    })
}
