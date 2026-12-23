//! Pure validation and normalization helpers for connection inputs and the
//! persisted state document.
//!
//! Kept separate from `AppState` so the rules can be read, audited and tested
//! without touching locks, storage or the Keychain.

use std::collections::HashSet;

use crate::categories;
use crate::models::{
    ConnectionConfig, ConnectionInput, PersistedState, Preferences, Subscription,
    MAX_MESSAGE_LIMIT, MIN_MESSAGE_LIMIT, STATE_VERSION,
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

pub(super) fn validate_preferences(preferences: &Preferences) -> Result<(), String> {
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
pub(super) fn validate_persisted_state(state: &PersistedState) -> Result<(), String> {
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
            return Err(format!(
                "第 {position} 个订阅的 QoS 必须为 0、1 或 2（当前：{qos}）"
            ));
        }
        categories::validate_filter(filter)
            .map_err(|error| format!("第 {position} 个订阅的 filter 不合法：{error}"))?;
        if !seen.insert(filter) {
            return Err(format!(
                "订阅 filter 重复：{filter}（同一条连接内不允许重复 filter）"
            ));
        }
    }
    Ok(())
}
