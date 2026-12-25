//! Local configuration persistence, Keychain access and message export.
//!
//! * `state.json` lives under Tauri's `app_data_dir()` and is written
//!   atomically: serialized to a temp file in the same directory, fsynced,
//!   then renamed over the target.
//! * Passwords live only in the macOS Keychain (service
//!   `com.kdylan.mqttwatch`, account = connection id); `state.json` only ever
//!   contains the boolean `hasPassword` flag, never the secret.
//! * Export produces the JSON / CSV documents described in §2.7.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use chrono::{Local, SecondsFormat, TimeZone};
use serde::Serialize;

use crate::i18n::tr;
use crate::models::{ExportFilters, ExportFormat, PersistedState, ProcessingStatus};

/// File name of the persisted state under `app_data_dir()`.
pub const STATE_FILE_NAME: &str = "state.json";

/// Keychain service used for every stored broker password.
pub const KEYCHAIN_SERVICE: &str = "com.kdylan.mqttwatch";

/// Value written to the JSON export's `app` field.
pub const EXPORT_APP_NAME: &str = "MQTT Watch";

const CSV_HEADER: &str = "receivedAt,connection,topic,qos,retain,payloadText,payloadBase64,processingStatus,processingError,processedPayloadBytes,processedPayloadText,processedPayloadBase64";

// ---------------------------------------------------------------------------
// state.json
// ---------------------------------------------------------------------------

pub fn state_path(data_dir: &Path) -> PathBuf {
    data_dir.join(STATE_FILE_NAME)
}

/// Read `state.json`. `Ok(None)` means the file does not exist yet.
///
/// A malformed file is never touched or overwritten here; the caller turns
/// the error into the bootstrap failure message and keeps the original file.
pub fn load_state(data_dir: &Path) -> Result<Option<PersistedState>, String> {
    let path = state_path(data_dir);
    match std::fs::read(&path) {
        Ok(bytes) => match serde_json::from_slice::<PersistedState>(&bytes) {
            Ok(state) => Ok(Some(state)),
            Err(error) => Err(tr(
                format!("无法解析状态文件 {}：{error}", path.display()),
                format!("Cannot parse the state file {}: {error}", path.display()),
            )),
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(tr(
            format!("无法读取状态文件 {}：{error}", path.display()),
            format!("Cannot read the state file {}: {error}", path.display()),
        )),
    }
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Atomically write `state.json`: temp file in the same directory → fsync →
/// rename. Creates the data directory if needed.
pub fn save_state(data_dir: &Path, state: &PersistedState) -> Result<(), String> {
    std::fs::create_dir_all(data_dir).map_err(|error| {
        tr(
            format!("无法创建应用数据目录（{}）：{error}", data_dir.display()),
            format!(
                "Cannot create the app data directory ({}): {error}",
                data_dir.display()
            ),
        )
    })?;

    let json = serde_json::to_vec_pretty(state).map_err(|error| {
        tr(
            format!("序列化状态失败：{error}"),
            format!("Failed to serialize state: {error}"),
        )
    })?;
    let target = state_path(data_dir);
    let temp = data_dir.join(format!(
        ".{STATE_FILE_NAME}.tmp-{}-{}",
        std::process::id(),
        TEMP_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));

    let write_result = (|| -> std::io::Result<()> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp)?;
        file.write_all(&json)?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(error) = write_result {
        let _ = std::fs::remove_file(&temp);
        return Err(tr(
            format!("写入状态文件失败（{}）：{error}", target.display()),
            format!(
                "Failed to write the state file ({}): {error}",
                target.display()
            ),
        ));
    }

    if let Err(error) = std::fs::rename(&temp, &target) {
        let _ = std::fs::remove_file(&temp);
        return Err(tr(
            format!("替换状态文件失败（{}）：{error}", target.display()),
            format!(
                "Failed to replace the state file ({}): {error}",
                target.display()
            ),
        ));
    }

    // Best-effort directory fsync so the rename survives a crash.
    #[cfg(unix)]
    {
        if let Ok(directory) = std::fs::File::open(data_dir) {
            let _ = directory.sync_all();
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Keychain
// ---------------------------------------------------------------------------

/// Abstraction over the OS credential store so tests never touch the real
/// macOS Keychain.
pub trait PasswordStore: Send + Sync {
    /// `Ok(None)` means no credential is stored for this connection.
    fn get(&self, connection_id: &str) -> Result<Option<String>, String>;
    fn set(&self, connection_id: &str, password: &str) -> Result<(), String>;
    /// Deleting a credential that does not exist is a successful no-op.
    fn delete(&self, connection_id: &str) -> Result<(), String>;
}

/// macOS Keychain backed store: service `com.kdylan.mqttwatch`, account =
/// connection id. Other platforms are not part of the first release.
pub struct KeychainPasswordStore;

fn keychain_entry(connection_id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, connection_id).map_err(|error| {
        tr(
            format!(
                "无法访问 macOS 钥匙串（service={KEYCHAIN_SERVICE}，account={connection_id}）：{error}"
            ),
            format!(
                "Cannot access the macOS Keychain (service={KEYCHAIN_SERVICE}, account={connection_id}): {error}"
            ),
        )
    })
}

impl PasswordStore for KeychainPasswordStore {
    fn get(&self, connection_id: &str) -> Result<Option<String>, String> {
        let entry = keychain_entry(connection_id)?;
        match entry.get_password() {
            Ok(password) => Ok(Some(password)),
            Err(error) => {
                if matches!(error, keyring::Error::NoEntry) {
                    Ok(None)
                } else {
                    Err(tr(
                        format!("读取钥匙串密码失败：{error}"),
                        format!("Failed to read the Keychain password: {error}"),
                    ))
                }
            }
        }
    }

    fn set(&self, connection_id: &str, password: &str) -> Result<(), String> {
        let entry = keychain_entry(connection_id)?;
        entry.set_password(password).map_err(|error| {
            tr(
                format!("写入钥匙串密码失败：{error}"),
                format!("Failed to write the Keychain password: {error}"),
            )
        })
    }

    fn delete(&self, connection_id: &str) -> Result<(), String> {
        let entry = keychain_entry(connection_id)?;
        match entry.delete_credential() {
            Ok(()) => Ok(()),
            Err(error) => {
                if matches!(error, keyring::Error::NoEntry) {
                    Ok(())
                } else {
                    Err(tr(
                        format!("删除钥匙串凭据失败：{error}"),
                        format!("Failed to delete the Keychain credential: {error}"),
                    ))
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/// One fully-resolved message ready to be rendered into an export document.
/// Built by `AppState` from the buffer (raw payload) plus the current
/// processing chain; export never reads anything back from the frontend.
#[derive(Debug, Clone)]
pub struct ExportRow {
    pub sequence: u64,
    pub received_at_ms: i64,
    pub connection_id: String,
    pub connection_name: String,
    pub topic: String,
    pub qos: u8,
    pub retain: bool,
    pub payload: Vec<u8>,
    pub processing_status: ProcessingStatus,
    pub processing_error: Option<String>,
    pub processed_payload: Option<Vec<u8>>,
}

/// Format Unix epoch milliseconds as local ISO 8601 with an explicit numeric
/// timezone offset, e.g. `2026-12-23T18:54:49.123+08:00`.
pub fn format_local_iso(epoch_ms: i64) -> String {
    let local = Local.timestamp_millis_opt(epoch_ms).earliest().or_else(|| {
        chrono::DateTime::from_timestamp_millis(epoch_ms).map(|utc| utc.with_timezone(&Local))
    });
    match local {
        Some(datetime) => datetime.to_rfc3339_opts(SecondsFormat::Millis, false),
        None => epoch_ms.to_string(),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportJsonDocument<'a> {
    app: &'static str,
    exported_at: String,
    filters: &'a ExportFilters,
    messages: Vec<ExportJsonMessage>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportJsonMessage {
    sequence: u64,
    received_at: String,
    connection_id: String,
    connection_name: String,
    topic: String,
    qos: u8,
    retain: bool,
    payload_bytes: usize,
    payload_base64: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    payload_text: Option<String>,
    processing_status: ProcessingStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    processing_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    processed_payload_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    processed_payload_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    processed_payload_base64: Option<String>,
}

/// Processing fields of one export row, resolved with the rules shared by the
/// JSON and CSV writers: only `ok` rows expose processed values (bytes, text if
/// valid UTF-8, base64); only `error` rows expose an error message; `original`
/// exposes neither.
struct ResolvedProcessing<'a> {
    status: &'static str,
    error: Option<&'a str>,
    processed: Option<&'a [u8]>,
}

impl<'a> ResolvedProcessing<'a> {
    fn from_row(row: &'a ExportRow) -> Self {
        let processed = if row.processing_status == ProcessingStatus::Ok {
            row.processed_payload.as_deref()
        } else {
            None
        };
        let error = if row.processing_status == ProcessingStatus::Error {
            row.processing_error.as_deref()
        } else {
            None
        };
        let status = match row.processing_status {
            ProcessingStatus::Original => "original",
            ProcessingStatus::Ok => "ok",
            ProcessingStatus::Error => "error",
        };
        Self {
            status,
            error,
            processed,
        }
    }

    fn processed_bytes(&self) -> Option<usize> {
        self.processed.map(<[u8]>::len)
    }

    fn processed_text(&self) -> Option<&'a str> {
        self.processed
            .and_then(|bytes| std::str::from_utf8(bytes).ok())
    }

    fn processed_base64(&self) -> Option<String> {
        self.processed.map(|bytes| STANDARD.encode(bytes))
    }
}

fn build_json_export(
    rows: &[ExportRow],
    filters: &ExportFilters,
    exported_at_ms: i64,
) -> Result<Vec<u8>, String> {
    let mut messages = Vec::with_capacity(rows.len());
    for row in rows {
        let payload_text = std::str::from_utf8(&row.payload).ok().map(str::to_owned);
        let processing = ResolvedProcessing::from_row(row);

        messages.push(ExportJsonMessage {
            sequence: row.sequence,
            received_at: format_local_iso(row.received_at_ms),
            connection_id: row.connection_id.clone(),
            connection_name: row.connection_name.clone(),
            topic: row.topic.clone(),
            qos: row.qos,
            retain: row.retain,
            payload_bytes: row.payload.len(),
            payload_base64: STANDARD.encode(&row.payload),
            payload_text,
            processing_status: row.processing_status,
            processing_error: processing.error.map(str::to_owned),
            processed_payload_bytes: processing.processed_bytes(),
            processed_payload_text: processing.processed_text().map(str::to_owned),
            processed_payload_base64: processing.processed_base64(),
        });
    }

    let document = ExportJsonDocument {
        app: EXPORT_APP_NAME,
        exported_at: format_local_iso(exported_at_ms),
        filters,
        messages,
    };
    serde_json::to_vec_pretty(&document).map_err(|error| {
        tr(
            format!("序列化导出 JSON 失败：{error}"),
            format!("Failed to serialize export JSON: {error}"),
        )
    })
}

fn csv_escape(field: &str) -> String {
    if field.contains(',') || field.contains('"') || field.contains('\n') || field.contains('\r') {
        let mut escaped = String::with_capacity(field.len() + 2);
        escaped.push('"');
        for ch in field.chars() {
            if ch == '"' {
                escaped.push('"');
            }
            escaped.push(ch);
        }
        escaped.push('"');
        escaped
    } else {
        field.to_string()
    }
}

fn build_csv_export(rows: &[ExportRow]) -> Vec<u8> {
    let mut text = String::new();
    text.push_str(CSV_HEADER);
    text.push_str("\r\n");

    for row in rows {
        let received_at = format_local_iso(row.received_at_ms);
        let payload_text = std::str::from_utf8(&row.payload).unwrap_or("");
        let payload_base64 = STANDARD.encode(&row.payload);
        let processing = ResolvedProcessing::from_row(row);
        let processed_bytes = processing
            .processed_bytes()
            .map(|bytes| bytes.to_string())
            .unwrap_or_default();
        let processed_text = processing.processed_text().unwrap_or("");
        let processed_base64 = processing.processed_base64().unwrap_or_default();
        let qos = row.qos.to_string();
        let retain = if row.retain { "true" } else { "false" };

        let fields: [&str; 12] = [
            &received_at,
            &row.connection_name,
            &row.topic,
            &qos,
            retain,
            payload_text,
            &payload_base64,
            processing.status,
            processing.error.unwrap_or(""),
            &processed_bytes,
            processed_text,
            &processed_base64,
        ];
        for (index, field) in fields.iter().enumerate() {
            if index > 0 {
                text.push(',');
            }
            text.push_str(&csv_escape(field));
        }
        text.push_str("\r\n");
    }

    // UTF-8 BOM so Excel / Numbers detect the encoding.
    let mut bytes = Vec::with_capacity(text.len() + 3);
    bytes.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    bytes.extend_from_slice(text.as_bytes());
    bytes
}

/// Render an export document for the given format.
pub fn build_export_bytes(
    format: ExportFormat,
    rows: &[ExportRow],
    filters: &ExportFilters,
    exported_at_ms: i64,
) -> Result<Vec<u8>, String> {
    match format {
        ExportFormat::Json => build_json_export(rows, filters, exported_at_ms),
        ExportFormat::Csv => Ok(build_csv_export(rows)),
    }
}

/// Write export bytes to the exact path chosen by the user. The backend never
/// rewrites or extends the path; failures are returned as displayable errors.
pub fn write_export_file(path: &str, bytes: &[u8]) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err(tr("导出路径不能为空", "Export path is required"));
    }
    std::fs::write(path, bytes).map_err(|error| {
        tr(
            format!("写入导出文件失败（{path}）：{error}"),
            format!("Failed to write the export file ({path}): {error}"),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{
        Category, CategoryMode, ConnectionConfig, ConnectionRecord, MonoFontPreference,
        MqttVersion, Preferences, ProcessorKind, ProcessorStep, Subscription, ThemePreference,
        UiFontPreference,
    };
    use crate::test_utils::TempDir;

    fn sample_state() -> PersistedState {
        let config = ConnectionConfig {
            id: "conn-1".into(),
            name: "本地 broker".into(),
            host: "127.0.0.1".into(),
            port: 1883,
            tls: false,
            mqtt_version: MqttVersion::V311,
            client_id: "mqtt-watch-01234567".into(),
            username: "user".into(),
            keep_alive_secs: 30,
            clean_session: false,
            auto_reconnect: true,
            subscriptions: vec![Subscription {
                filter: "factory/+/state".into(),
                qos: 1,
            }],
            processing_chain: vec![ProcessorStep {
                id: "p1".into(),
                kind: ProcessorKind::Gzip,
            }],
        };
        PersistedState {
            version: 1,
            connections: vec![ConnectionRecord::new(config, true)],
            categories: vec![Category {
                id: "cat-1".into(),
                name: "告警".into(),
                color: "#ef4444".into(),
                filters: vec!["factory/+/alarm".into()],
            }],
            preferences: Preferences {
                message_limit_per_connection: 5000,
                theme: ThemePreference::Dark,
                language: crate::models::LanguagePreference::System,
                ui_font: UiFontPreference::Songti,
                ui_font_size: 13.0,
                mono_font: MonoFontPreference::Menlo,
                mono_font_size: 14.0,
            },
        }
    }

    /// Base row: original processing, no error, no processed payload.
    fn row(
        sequence: u64,
        connection_id: &str,
        connection_name: &str,
        topic: &str,
        payload: &[u8],
    ) -> ExportRow {
        ExportRow {
            sequence,
            received_at_ms: 1_700_000_000_123 + sequence as i64,
            connection_id: connection_id.to_string(),
            connection_name: connection_name.to_string(),
            topic: topic.to_string(),
            qos: 1,
            retain: true,
            payload: payload.to_vec(),
            processing_status: ProcessingStatus::Original,
            processing_error: None,
            processed_payload: None,
        }
    }

    fn with_processing(
        row: ExportRow,
        status: ProcessingStatus,
        error: Option<&str>,
        processed_payload: Option<&[u8]>,
    ) -> ExportRow {
        ExportRow {
            processing_status: status,
            processing_error: error.map(str::to_string),
            processed_payload: processed_payload.map(|bytes| bytes.to_vec()),
            ..row
        }
    }

    #[test]
    fn state_round_trips_through_atomic_write() {
        let dir = TempDir::new("state-roundtrip");
        let state = sample_state();
        save_state(dir.path(), &state).unwrap();

        let path = state_path(dir.path());
        assert!(path.exists());
        let loaded = load_state(dir.path()).unwrap().unwrap();
        assert_eq!(loaded, state);
        assert_eq!(loaded.version, 1);

        // No temp files left behind after the atomic rename.
        let leftovers: Vec<String> = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with(".state.json.tmp"))
            .collect();
        assert!(leftovers.is_empty(), "leftover temp files: {leftovers:?}");

        // Saving again replaces the content atomically.
        let mut updated = state.clone();
        updated.preferences.theme = ThemePreference::Light;
        updated.connections[0].config.name = "改名".into();
        save_state(dir.path(), &updated).unwrap();
        assert_eq!(load_state(dir.path()).unwrap().unwrap(), updated);
    }

    #[test]
    fn missing_state_file_is_not_an_error() {
        let dir = TempDir::new("state-missing");
        assert!(load_state(dir.path()).unwrap().is_none());
    }

    #[test]
    fn corrupt_state_file_is_reported_and_left_untouched() {
        let dir = TempDir::new("state-corrupt");
        let path = state_path(dir.path());
        let original = b"{ this is not json";
        std::fs::write(&path, original).unwrap();
        let error = load_state(dir.path()).unwrap_err();
        assert!(error.contains("无法解析状态文件"), "{error}");
        assert_eq!(std::fs::read(&path).unwrap(), original);

        // A structurally valid JSON that is not a state file is also rejected.
        std::fs::write(&path, b"{\"version\": 1}").unwrap();
        assert!(load_state(dir.path()).unwrap().is_some()); // all inner fields default
        std::fs::write(&path, b"{\"version\": \"one\"}").unwrap();
        let error = load_state(dir.path()).unwrap_err();
        assert!(error.contains("无法解析状态文件"), "{error}");
        assert_eq!(std::fs::read(&path).unwrap(), b"{\"version\": \"one\"}");
    }

    #[test]
    fn state_file_contains_has_password_but_no_secret() {
        let dir = TempDir::new("state-nopass");
        save_state(dir.path(), &sample_state()).unwrap();
        let text = std::fs::read_to_string(state_path(dir.path())).unwrap();
        assert!(!text.contains("hunter2"), "secret leaked into state.json");
        assert!(
            !text.contains("secret-password"),
            "secret leaked into state.json"
        );

        let value: serde_json::Value = serde_json::from_str(&text).unwrap();
        for connection in value["connections"].as_array().unwrap() {
            let object = connection.as_object().unwrap();
            assert!(
                !object.contains_key("password"),
                "state.json must not contain password"
            );
            assert_eq!(object["hasPassword"], true);
        }
    }

    #[test]
    fn save_state_reports_unwritable_location() {
        let dir = TempDir::new("state-unwritable");
        let blocker = dir.path().join("not-a-directory");
        std::fs::write(&blocker, b"x").unwrap();
        let error = save_state(&blocker, &sample_state()).unwrap_err();
        assert!(error.contains("无法创建应用数据目录"), "{error}");
    }

    #[test]
    fn local_iso_timestamp_has_millis_and_numeric_offset() {
        let ms = 1_700_000_000_123i64;
        let formatted = format_local_iso(ms);
        assert!(formatted.contains(".123"), "{formatted}");
        assert!(!formatted.ends_with('Z'), "{formatted}");
        let parsed = chrono::DateTime::parse_from_rfc3339(&formatted).unwrap();
        assert_eq!(parsed.timestamp_millis(), ms);
        assert!(formatted.contains('T'));
    }

    #[test]
    fn json_export_contains_contract_fields_and_omits_unavailable_ones() {
        let rows = vec![
            row(
                7,
                "conn-1",
                "本地, \"测试\"",
                "工厂/线1/告警",
                "你好, \"世界\"\n第二行".as_bytes(),
            ),
            with_processing(
                row(9, "conn-2", "binary", "a,b\"c", &[0x00, 0xFF, 0xFE, 0x80]),
                ProcessingStatus::Ok,
                None,
                Some("处理,结果".as_bytes()),
            ),
            with_processing(
                row(10, "conn-1", "本地, \"测试\"", "x", "原文".as_bytes()),
                ProcessingStatus::Error,
                Some(
                    "第 2 步 base64（步骤 id：s2）处理失败：第 1 个字符 '!' 不是合法的 Base64 字符",
                ),
                None,
            ),
        ];
        let filters = ExportFilters {
            connection_id: Some("conn-1".into()),
            connection_name: Some("本地".into()),
            category_mode: CategoryMode::Custom,
            category_ids: vec!["cat-1".into()],
            category_names: vec!["告警".into()],
            topic: Some("工厂/#".into()),
            keyword: "告警 \"x\"".into(),
        };
        let bytes =
            build_export_bytes(ExportFormat::Json, &rows, &filters, 1_700_000_002_000).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();

        let top: Vec<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(top, vec!["app", "exportedAt", "filters", "messages"]);
        assert_eq!(value["app"], "MQTT Watch");
        assert_eq!(value["exportedAt"], format_local_iso(1_700_000_002_000));
        assert_eq!(value["filters"], serde_json::to_value(&filters).unwrap());
        let filters_obj = value["filters"].as_object().unwrap();
        for key in [
            "connectionId",
            "connectionName",
            "categoryMode",
            "categoryIds",
            "categoryNames",
            "topic",
            "keyword",
        ] {
            assert!(filters_obj.contains_key(key), "missing filter key {key}");
        }

        let messages = value["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 3);

        // Row 0: original processing, valid UTF-8 text, no processed fields.
        let m0 = &messages[0];
        assert_eq!(m0["sequence"], 7);
        assert_eq!(m0["receivedAt"], format_local_iso(1_700_000_000_130));
        assert_eq!(m0["connectionId"], "conn-1");
        assert_eq!(m0["connectionName"], "本地, \"测试\"");
        assert_eq!(m0["topic"], "工厂/线1/告警");
        assert_eq!(m0["qos"], 1);
        assert_eq!(m0["retain"], true);
        assert_eq!(m0["payloadBytes"], "你好, \"世界\"\n第二行".len());
        assert_eq!(
            STANDARD
                .decode(m0["payloadBase64"].as_str().unwrap())
                .unwrap(),
            "你好, \"世界\"\n第二行".as_bytes()
        );
        assert_eq!(m0["payloadText"], "你好, \"世界\"\n第二行");
        assert_eq!(m0["processingStatus"], "original");
        let m0_obj = m0.as_object().unwrap();
        for key in [
            "processingError",
            "processedPayloadBytes",
            "processedPayloadText",
            "processedPayloadBase64",
        ] {
            assert!(
                !m0_obj.contains_key(key),
                "unexpected key {key} for original"
            );
        }

        // Row 1: ok processing, binary payload (no payloadText), processed text.
        let m1 = &messages[1];
        assert_eq!(m1["sequence"], 9);
        assert_eq!(m1["connectionName"], "binary");
        assert_eq!(m1["payloadBytes"], 4);
        assert_eq!(
            STANDARD
                .decode(m1["payloadBase64"].as_str().unwrap())
                .unwrap(),
            vec![0x00, 0xFF, 0xFE, 0x80]
        );
        assert!(m1.get("payloadText").is_none());
        assert_eq!(m1["processingStatus"], "ok");
        assert_eq!(m1["processedPayloadBytes"], "处理,结果".len());
        assert_eq!(m1["processedPayloadText"], "处理,结果");
        assert_eq!(
            STANDARD
                .decode(m1["processedPayloadBase64"].as_str().unwrap())
                .unwrap(),
            "处理,结果".as_bytes()
        );
        assert!(m1.get("processingError").is_none());

        // Row 2: error processing, original payload text still present.
        let m2 = &messages[2];
        assert_eq!(m2["processingStatus"], "error");
        assert_eq!(m2["payloadText"], "原文");
        assert_eq!(
            m2["processingError"],
            rows[2].processing_error.as_deref().unwrap()
        );
        let m2_obj = m2.as_object().unwrap();
        for key in [
            "processedPayloadBytes",
            "processedPayloadText",
            "processedPayloadBase64",
        ] {
            assert!(!m2_obj.contains_key(key), "unexpected key {key} for error");
        }
    }

    #[test]
    fn json_export_keeps_binary_payload_base64_complete() {
        let payload: Vec<u8> = (0u8..=255u8).collect();
        let rows = vec![row(1, "c", "c", "bin/#", &payload)];
        let bytes = build_export_bytes(
            ExportFormat::Json,
            &rows,
            &ExportFilters::default(),
            1_700_000_000_000,
        )
        .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let encoded = value["messages"][0]["payloadBase64"].as_str().unwrap();
        assert_eq!(encoded, STANDARD.encode(&payload));
        assert_eq!(STANDARD.decode(encoded).unwrap(), payload);
        assert!(value["messages"][0].get("payloadText").is_none());
    }

    /// Minimal RFC 4180 parser used to assert the CSV output round-trips.
    fn parse_csv(bytes: &[u8]) -> Vec<Vec<String>> {
        assert_eq!(&bytes[..3], &[0xEF, 0xBB, 0xBF], "missing UTF-8 BOM");
        let text = std::str::from_utf8(&bytes[3..]).unwrap();
        let mut rows = Vec::new();
        let mut row = Vec::new();
        let mut field = String::new();
        let mut in_quotes = false;
        let mut chars = text.chars().peekable();
        while let Some(ch) = chars.next() {
            if in_quotes {
                if ch == '"' {
                    if chars.peek() == Some(&'"') {
                        field.push('"');
                        chars.next();
                    } else {
                        in_quotes = false;
                    }
                } else {
                    field.push(ch);
                }
            } else {
                match ch {
                    '"' if field.is_empty() => in_quotes = true,
                    '"' => field.push('"'),
                    ',' => row.push(std::mem::take(&mut field)),
                    '\r' => {
                        if chars.peek() == Some(&'\n') {
                            chars.next();
                        }
                        row.push(std::mem::take(&mut field));
                        rows.push(std::mem::take(&mut row));
                    }
                    '\n' => {
                        row.push(std::mem::take(&mut field));
                        rows.push(std::mem::take(&mut row));
                    }
                    other => field.push(other),
                }
            }
        }
        assert!(field.is_empty(), "unterminated field: {field:?}");
        assert!(row.is_empty(), "unterminated row: {row:?}");
        rows
    }

    #[test]
    fn csv_export_is_rfc4180_with_bom_crlf_and_exact_columns() {
        let rows = vec![
            row(
                7,
                "conn-1",
                "本地, \"测试\"",
                "工厂/线1/告警",
                "你好, \"世界\"\n第二行".as_bytes(),
            ),
            with_processing(
                row(9, "conn-2", "binary", "a,b\"c", &[0x00, 0xFF, 0xFE, 0x80]),
                ProcessingStatus::Ok,
                None,
                Some("处理,结果".as_bytes()),
            ),
            with_processing(
                row(10, "conn-1", "本地, \"测试\"", "x", "原文".as_bytes()),
                ProcessingStatus::Error,
                Some("第 2 步 base64 处理失败：第 1 个字符 '!' 不是合法的 Base64 字符"),
                None,
            ),
        ];
        let bytes = build_export_bytes(
            ExportFormat::Csv,
            &rows,
            &ExportFilters::default(),
            1_700_000_000_000,
        )
        .unwrap();
        assert_eq!(&bytes[..3], &[0xEF, 0xBB, 0xBF]);
        // 4 records (header + 3) each terminated by CRLF; the embedded LF in
        // payloadText is inside quotes and must not add CRLF terminators.
        let text = std::str::from_utf8(&bytes[3..]).unwrap();
        assert_eq!(text.matches("\r\n").count(), 4, "{text:?}");

        let parsed = parse_csv(&bytes);
        assert_eq!(parsed.len(), 4);
        assert_eq!(
            parsed[0],
            vec![
                "receivedAt",
                "connection",
                "topic",
                "qos",
                "retain",
                "payloadText",
                "payloadBase64",
                "processingStatus",
                "processingError",
                "processedPayloadBytes",
                "processedPayloadText",
                "processedPayloadBase64",
            ]
        );

        // Row 0: quoting / embedded newline / Chinese / comma / doubled quote.
        let r0 = &parsed[1];
        assert_eq!(r0.len(), 12);
        assert_eq!(r0[0], format_local_iso(rows[0].received_at_ms));
        assert_eq!(r0[1], "本地, \"测试\"");
        assert_eq!(r0[2], "工厂/线1/告警");
        assert_eq!(r0[3], "1");
        assert_eq!(r0[4], "true");
        assert_eq!(r0[5], "你好, \"世界\"\n第二行");
        assert_eq!(STANDARD.decode(&r0[6]).unwrap(), rows[0].payload);
        assert_eq!(r0[7], "original");
        assert_eq!(r0[8], "");
        assert_eq!(r0[9], "");
        assert_eq!(r0[10], "");
        assert_eq!(r0[11], "");

        // Row 1: binary payload -> empty payloadText, processed fields filled.
        let r1 = &parsed[2];
        assert_eq!(r1[1], "binary");
        assert_eq!(r1[2], "a,b\"c");
        assert_eq!(r1[5], "");
        assert_eq!(
            STANDARD.decode(&r1[6]).unwrap(),
            vec![0x00, 0xFF, 0xFE, 0x80]
        );
        assert_eq!(r1[7], "ok");
        assert_eq!(r1[8], "");
        assert_eq!(r1[9], "处理,结果".len().to_string());
        assert_eq!(r1[10], "处理,结果");
        assert_eq!(STANDARD.decode(&r1[11]).unwrap(), "处理,结果".as_bytes());

        // Row 2: error -> processingError filled, processed fields empty.
        let r2 = &parsed[3];
        assert_eq!(r2[5], "原文");
        assert_eq!(r2[7], "error");
        assert_eq!(r2[8], rows[2].processing_error.as_deref().unwrap());
        assert_eq!(r2[9], "");
        assert_eq!(r2[10], "");
        assert_eq!(r2[11], "");
    }

    #[test]
    fn csv_export_preserves_all_binary_bytes_through_base64() {
        let payload: Vec<u8> = (0u8..=255u8).collect();
        let rows = vec![row(1, "c", "c", "bin/#", &payload)];
        let bytes = build_export_bytes(
            ExportFormat::Csv,
            &rows,
            &ExportFilters::default(),
            1_700_000_000_000,
        )
        .unwrap();
        let parsed = parse_csv(&bytes);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[1][5], "");
        assert_eq!(parsed[1][6], STANDARD.encode(&payload));
        assert_eq!(STANDARD.decode(&parsed[1][6]).unwrap(), payload);
    }

    #[test]
    fn csv_escapes_quotes_and_leading_trailing_spaces_are_preserved() {
        let rows = vec![row(1, "c", "  spaced  ", "t", b"leading space")];
        let bytes = build_export_bytes(
            ExportFormat::Csv,
            &rows,
            &ExportFilters::default(),
            1_700_000_000_000,
        )
        .unwrap();
        let parsed = parse_csv(&bytes);
        assert_eq!(parsed[1][1], "  spaced  ");
        assert_eq!(parsed[1][5], "leading space");
    }

    /// Manual smoke test against the real macOS Keychain. Ignored by default
    /// because unit tests must not depend on it. Creates a randomly-named
    /// account and deletes it before returning.
    #[test]
    #[ignore = "touches the real macOS Keychain; run manually with --ignored"]
    fn keychain_store_round_trips_a_real_entry() {
        let store = KeychainPasswordStore;
        let account = format!("backend-selftest-{}", uuid::Uuid::new_v4());
        assert_eq!(store.get(&account).unwrap(), None);
        store.set(&account, "selftest-secret").unwrap();
        assert_eq!(
            store.get(&account).unwrap().as_deref(),
            Some("selftest-secret")
        );
        store.delete(&account).unwrap();
        assert_eq!(store.get(&account).unwrap(), None);
        // Deleting a missing entry is a no-op.
        store.delete(&account).unwrap();
    }

    #[test]
    fn write_export_file_writes_exact_path_and_reports_failures() {
        let dir = TempDir::new("export-write");
        let path = dir.path().join("result.json");
        write_export_file(path.to_str().unwrap(), b"{\"ok\":true}").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"{\"ok\":true}");

        let error = write_export_file("   ", b"x").unwrap_err();
        assert!(error.contains("不能为空"), "{error}");

        let blocked = dir.path().join("missing-dir").join("out.csv");
        let error = write_export_file(blocked.to_str().unwrap(), b"x").unwrap_err();
        assert!(error.contains("写入导出文件失败"), "{error}");

        let directory_path = dir.path().to_str().unwrap();
        let error = write_export_file(directory_path, b"x").unwrap_err();
        assert!(error.contains("写入导出文件失败"), "{error}");
    }
}
