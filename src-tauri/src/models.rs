//! Domain models and IPC DTOs shared by commands, workers and storage.
//!
//! All wire-facing structs use `camelCase` field names and mirror the
//! TypeScript contracts in `src/lib/types.ts`.

use serde::{Deserialize, Serialize};

/// Version written to `state.json` and returned in `Bootstrap.version`.
pub const STATE_VERSION: u32 = 1;

/// Default / allowed bounds for the per-connection message buffer.
pub const DEFAULT_MESSAGE_LIMIT: i64 = 20_000;
pub const MIN_MESSAGE_LIMIT: i64 = 1_000;
pub const MAX_MESSAGE_LIMIT: i64 = 100_000;

/// Allowed values for the two typography sizes (mirrors
/// `src/lib/typography-options.ts`).
pub const UI_FONT_SIZES: [f64; 4] = [11.0, 12.0, 13.0, 14.0];
pub const MONO_FONT_SIZES: [f64; 8] = [10.0, 11.0, 11.5, 12.0, 13.0, 14.0, 15.0, 16.0];
pub const DEFAULT_UI_FONT_SIZE: f64 = 12.0;
pub const DEFAULT_MONO_FONT_SIZE: f64 = 11.5;

/// Default keep alive, used when an input omits the value.
pub const DEFAULT_KEEP_ALIVE_SECS: i64 = 60;

/// Maximum MQTT packet size we accept from a broker. `rumqttc` defaults to
/// 10 KiB which is far too small for a monitoring tool, so large payloads are
/// explicitly allowed (32 MiB, both directions).
pub const MAX_PACKET_SIZE: usize = 32 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ThemePreference {
    #[default]
    System,
    Light,
    Dark,
}

/// Interface language preference. `System` resolves to Simplified Chinese on
/// Chinese systems and English everywhere else.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum LanguagePreference {
    #[default]
    #[serde(rename = "system")]
    System,
    #[serde(rename = "zh-CN")]
    ZhCn,
    #[serde(rename = "en-US")]
    EnUs,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum UiFontPreference {
    #[default]
    System,
    Pingfang,
    Songti,
    Kaiti,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum MonoFontPreference {
    #[default]
    System,
    SfMono,
    Menlo,
    Monaco,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preferences {
    #[serde(default = "default_message_limit")]
    pub message_limit_per_connection: i64,
    #[serde(default)]
    pub theme: ThemePreference,
    #[serde(default)]
    pub language: LanguagePreference,
    #[serde(default)]
    pub ui_font: UiFontPreference,
    #[serde(default = "default_ui_font_size")]
    pub ui_font_size: f64,
    #[serde(default)]
    pub mono_font: MonoFontPreference,
    #[serde(default = "default_mono_font_size")]
    pub mono_font_size: f64,
}

fn default_message_limit() -> i64 {
    DEFAULT_MESSAGE_LIMIT
}

fn default_ui_font_size() -> f64 {
    DEFAULT_UI_FONT_SIZE
}

fn default_mono_font_size() -> f64 {
    DEFAULT_MONO_FONT_SIZE
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            message_limit_per_connection: DEFAULT_MESSAGE_LIMIT,
            theme: ThemePreference::System,
            language: LanguagePreference::System,
            ui_font: UiFontPreference::System,
            ui_font_size: DEFAULT_UI_FONT_SIZE,
            mono_font: MonoFontPreference::System,
            mono_font_size: DEFAULT_MONO_FONT_SIZE,
        }
    }
}

// ---------------------------------------------------------------------------
// MQTT connection configuration
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum MqttVersion {
    #[default]
    #[serde(rename = "3.1.1")]
    V311,
    #[serde(rename = "5")]
    V5,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ConnectionStatus {
    #[default]
    Disconnected,
    Connecting,
    Connected,
    Reconnecting,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Subscription {
    pub filter: String,
    pub qos: u8,
}

/// Lenient input form: numeric fields are `i64` (and have defaults) so that
/// out-of-range / missing values produce a readable Chinese validation error
/// instead of a serde deserialization error.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionInput {
    #[serde(default)]
    pub filter: String,
    #[serde(default)]
    pub qos: i64,
}

/// Input of `publish_message`. The payload travels as standard Base64 so
/// arbitrary bytes survive JSON serialization unchanged; QoS is a lenient
/// `i64` so malformed values get a readable Chinese validation error.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishInput {
    #[serde(default)]
    pub connection_id: String,
    #[serde(default)]
    pub topic: String,
    #[serde(default)]
    pub payload_base64: String,
    #[serde(default)]
    pub qos: i64,
    #[serde(default)]
    pub retain: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProcessorKind {
    Gzip,
    Base64,
    Hex,
}

impl ProcessorKind {
    pub fn label(self) -> &'static str {
        match self {
            ProcessorKind::Gzip => "gzip",
            ProcessorKind::Base64 => "base64",
            ProcessorKind::Hex => "hex",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "gzip" => Some(ProcessorKind::Gzip),
            "base64" => Some(ProcessorKind::Base64),
            "hex" => Some(ProcessorKind::Hex),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessorStep {
    pub id: String,
    pub kind: ProcessorKind,
}

/// Lenient input form of a processing step; `kind` is validated in
/// `processors::normalize_chain` so unsupported kinds get a Chinese message.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessorStepInput {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub kind: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionConfig {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub tls: bool,
    #[serde(default)]
    pub mqtt_version: MqttVersion,
    pub client_id: String,
    #[serde(default)]
    pub username: String,
    #[serde(default = "default_keep_alive_u16")]
    pub keep_alive_secs: u16,
    #[serde(default = "default_true")]
    pub clean_session: bool,
    #[serde(default = "default_true")]
    pub auto_reconnect: bool,
    #[serde(default)]
    pub subscriptions: Vec<Subscription>,
    #[serde(default)]
    pub processing_chain: Vec<ProcessorStep>,
}

fn default_keep_alive_u16() -> u16 {
    60
}

fn default_true() -> bool {
    true
}

/// A persisted connection plus the derived "has a password in Keychain" flag.
/// Serialized flattened so the JSON shape equals `ConnectionRecord`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionRecord {
    #[serde(flatten)]
    pub config: ConnectionConfig,
    #[serde(default)]
    pub has_password: bool,
}

impl ConnectionRecord {
    pub fn new(config: ConnectionConfig, has_password: bool) -> Self {
        Self {
            config,
            has_password,
        }
    }
}

/// `ConnectionInput`: all `ConnectionConfig` fields except the backend-owned
/// id, plus `password` (`None` keeps the stored password, `Some("")` clears
/// it, any other value sets it).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionInput {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: i64,
    #[serde(default)]
    pub tls: bool,
    #[serde(default)]
    pub mqtt_version: MqttVersion,
    #[serde(default)]
    pub client_id: String,
    #[serde(default)]
    pub username: String,
    #[serde(default = "default_keep_alive")]
    pub keep_alive_secs: i64,
    #[serde(default = "default_true")]
    pub clean_session: bool,
    #[serde(default = "default_true")]
    pub auto_reconnect: bool,
    #[serde(default)]
    pub subscriptions: Vec<SubscriptionInput>,
    #[serde(default)]
    pub processing_chain: Vec<ProcessorStepInput>,
    #[serde(default)]
    pub password: Option<String>,
}

fn default_keep_alive() -> i64 {
    DEFAULT_KEEP_ALIVE_SECS
}

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Category {
    pub id: String,
    pub name: String,
    pub color: String,
    pub filters: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoryInput {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub filters: Vec<String>,
}

// ---------------------------------------------------------------------------
// Message DTOs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProcessingStatus {
    /// No processing chain configured.
    Original,
    /// Processing chain ran successfully.
    Ok,
    /// Processing chain failed; the raw payload is still the authoritative value.
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageDto {
    pub id: u64,
    pub connection_id: String,
    pub received_at: i64,
    pub topic: String,
    pub qos: u8,
    pub retain: bool,
    pub payload_base64: String,
    pub payload_bytes: usize,
    pub category_ids: Vec<String>,
    pub processing_status: ProcessingStatus,
    pub processed_payload_base64: Option<String>,
    pub processed_payload_bytes: Option<usize>,
    pub processing_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionStatusDto {
    pub connection_id: String,
    pub status: ConnectionStatus,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub retry_in_ms: Option<u64>,
}

impl ConnectionStatusDto {
    /// Status DTO with no error and no retry countdown.
    pub fn new(connection_id: &str, status: ConnectionStatus) -> Self {
        Self {
            connection_id: connection_id.to_string(),
            status,
            error: None,
            retry_in_ms: None,
        }
    }

    pub fn with_error(mut self, error: impl Into<String>) -> Self {
        self.error = Some(error.into());
        self
    }

    pub fn with_retry(mut self, retry_in_ms: Option<u64>) -> Self {
        self.retry_in_ms = retry_in_ms;
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bootstrap {
    pub version: u32,
    pub connections: Vec<ConnectionRecord>,
    pub categories: Vec<Category>,
    pub preferences: Preferences,
    pub statuses: Vec<ConnectionStatusDto>,
}

// ---------------------------------------------------------------------------
// Export request DTOs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum CategoryMode {
    #[default]
    All,
    Uncategorized,
    Custom,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExportFilters {
    #[serde(default)]
    pub connection_id: Option<String>,
    #[serde(default)]
    pub connection_name: Option<String>,
    #[serde(default)]
    pub category_mode: CategoryMode,
    #[serde(default)]
    pub category_ids: Vec<String>,
    #[serde(default)]
    pub category_names: Vec<String>,
    #[serde(default)]
    pub topic: Option<String>,
    #[serde(default)]
    pub keyword: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    Json,
    Csv,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    pub format: ExportFormat,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub message_ids: Vec<u64>,
    #[serde(default)]
    pub filters: ExportFilters,
}

// ---------------------------------------------------------------------------
// State file
// ---------------------------------------------------------------------------

/// Shape of `state.json`. `connections` holds `ConnectionRecord` (config +
/// `hasPassword`); the password itself never appears here.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedState {
    pub version: u32,
    #[serde(default)]
    pub connections: Vec<ConnectionRecord>,
    #[serde(default)]
    pub categories: Vec<Category>,
    #[serde(default)]
    pub preferences: Preferences,
}

impl Default for PersistedState {
    fn default() -> Self {
        Self {
            version: STATE_VERSION,
            connections: Vec::new(),
            categories: Vec::new(),
            preferences: Preferences::default(),
        }
    }
}

// ---------------------------------------------------------------------------
// Internal runtime message (buffer entry)
// ---------------------------------------------------------------------------

/// A message as received from the broker, before DTO decoration.
#[derive(Debug, Clone)]
pub struct IncomingMessage {
    pub received_at: i64,
    pub topic: String,
    pub qos: u8,
    pub retain: bool,
    pub payload: Vec<u8>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connection_record_serializes_flat_camel_case() {
        let config = ConnectionConfig {
            id: "c1".into(),
            name: "本地".into(),
            host: "localhost".into(),
            port: 1883,
            tls: false,
            mqtt_version: MqttVersion::V311,
            client_id: "mqtt-watch-01234567".into(),
            username: "u".into(),
            keep_alive_secs: 60,
            clean_session: true,
            auto_reconnect: true,
            subscriptions: vec![Subscription {
                filter: "a/#".into(),
                qos: 1,
            }],
            processing_chain: vec![ProcessorStep {
                id: "s1".into(),
                kind: ProcessorKind::Gzip,
            }],
        };
        let record = ConnectionRecord::new(config, true);
        let value = serde_json::to_value(&record).unwrap();
        assert_eq!(value["id"], "c1");
        assert_eq!(value["mqttVersion"], "3.1.1");
        assert_eq!(value["clientId"], "mqtt-watch-01234567");
        assert_eq!(value["keepAliveSecs"], 60);
        assert_eq!(value["cleanSession"], true);
        assert_eq!(value["autoReconnect"], true);
        assert_eq!(value["hasPassword"], true);
        assert_eq!(value["processingChain"][0]["kind"], "gzip");
        assert!(value.get("password").is_none());

        let back: ConnectionRecord = serde_json::from_value(value).unwrap();
        assert_eq!(back, record);
    }

    #[test]
    fn mqtt_version_round_trips_contract_strings() {
        assert_eq!(
            serde_json::to_string(&MqttVersion::V311).unwrap(),
            "\"3.1.1\""
        );
        assert_eq!(serde_json::to_string(&MqttVersion::V5).unwrap(), "\"5\"");
        let v: MqttVersion = serde_json::from_str("\"5\"").unwrap();
        assert_eq!(v, MqttVersion::V5);
    }

    #[test]
    fn defaults_match_contract() {
        let prefs = Preferences::default();
        assert_eq!(prefs.message_limit_per_connection, 20_000);
        assert_eq!(prefs.theme, ThemePreference::System);
        assert_eq!(prefs.language, LanguagePreference::System);
        let input: ConnectionInput = serde_json::from_str("{}").unwrap();
        assert_eq!(input.keep_alive_secs, 60);
        assert_eq!(input.mqtt_version, MqttVersion::V311);
        assert!(input.clean_session);
        assert!(input.auto_reconnect);
        assert!(!input.tls);
        assert!(input.password.is_none());
    }

    #[test]
    fn language_preference_round_trips_and_old_state_defaults_to_system() {
        for (preference, expected) in [
            (LanguagePreference::System, "\"system\""),
            (LanguagePreference::ZhCn, "\"zh-CN\""),
            (LanguagePreference::EnUs, "\"en-US\""),
        ] {
            assert_eq!(serde_json::to_string(&preference).unwrap(), expected);
            let parsed: LanguagePreference = serde_json::from_str(expected).unwrap();
            assert_eq!(parsed, preference);
        }

        let old = serde_json::json!({
            "messageLimitPerConnection": 20000,
            "theme": "system",
            "uiFont": "system",
            "uiFontSize": 12.0,
            "monoFont": "system",
            "monoFontSize": 11.5,
        });
        let preferences: Preferences = serde_json::from_value(old).unwrap();
        assert_eq!(preferences.language, LanguagePreference::System);

        let value = serde_json::to_value(&preferences).unwrap();
        assert_eq!(value["language"], "system");
    }

    #[test]
    fn message_dto_always_has_nullable_processing_fields() {
        let dto = MessageDto {
            id: 1,
            connection_id: "c1".into(),
            received_at: 1,
            topic: "t".into(),
            qos: 0,
            retain: false,
            payload_base64: String::new(),
            payload_bytes: 0,
            category_ids: vec![],
            processing_status: ProcessingStatus::Original,
            processed_payload_base64: None,
            processed_payload_bytes: None,
            processing_error: None,
        };
        let value = serde_json::to_value(&dto).unwrap();
        for key in [
            "processedPayloadBase64",
            "processedPayloadBytes",
            "processingError",
        ] {
            assert!(value.get(key).is_some(), "missing key {key}");
            assert!(value[key].is_null(), "expected null for {key}");
        }
        assert_eq!(value["processingStatus"], "original");
    }
}
