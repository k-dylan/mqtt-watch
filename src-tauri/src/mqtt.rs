//! MQTT connection workers, subscriptions and reconnect handling.
//!
//! One supervisor task runs per active connection (`run_worker`). It owns the
//! reconnect policy (1 → 2 → … → 30 s backoff, reset on successful CONNACK,
//! stopped by a manual disconnect), and spawns a short-lived "network task"
//! per connection attempt that only polls rumqttc's event loop and forwards
//! protocol events over an unbounded channel. The supervisor is therefore free
//! to `select!` over network events, control messages and the backoff timer
//! without ever cancelling a `poll()` future mid-flight.
//!
//! Both MQTT 3.1.1 (`rumqttc::*`) and MQTT 5 (`rumqttc::v5::*`) are supported
//! through a small protocol-neutral `NetEvent` / `NetClient` layer.

use std::collections::{HashMap, VecDeque};
use std::time::Duration;

use rumqttc::v5::mqttbytes::v5::ConnectReturnCode as V5ConnectReturnCode;
use rumqttc::v5::mqttbytes::v5::Packet as V5Packet;
use rumqttc::v5::mqttbytes::v5::SubscribeReasonCode as V5SubscribeReasonCode;
use rumqttc::v5::mqttbytes::QoS as V5QoS;
use rumqttc::v5::{
    AsyncClient as V5AsyncClient, ConnectionError as V5ConnectionError, Event as V5Event,
    EventLoop as V5EventLoop, MqttOptions as V5MqttOptions,
};
use rumqttc::{
    AsyncClient as V4AsyncClient, ConnectReturnCode as V4ConnectReturnCode,
    ConnectionError as V4ConnectionError, Event as V4Event, EventLoop as V4EventLoop,
    MqttOptions as V4MqttOptions, Outgoing, Packet as V4Packet, QoS as V4QoS,
    SubscribeReasonCode as V4SubscribeReasonCode, Transport,
};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::i18n::tr;
use crate::models::{
    ConnectionConfig, IncomingMessage, MqttVersion, Subscription, MAX_PACKET_SIZE,
};
use crate::state::AppState;

/// Timer interval for `message-batch` aggregation.
pub const BATCH_INTERVAL_MS: u64 = 80;
/// First reconnect delay; doubles each failure.
pub const INITIAL_BACKOFF_MS: u64 = 1_000;
/// Backoff cap.
pub const MAX_BACKOFF_MS: u64 = 30_000;
/// TCP/TLS connect + flush timeout per attempt.
const CONNECT_TIMEOUT_SECS: u64 = 10;
/// Capacity of the AsyncClient -> EventLoop request channel.
const REQUEST_CHANNEL_CAPACITY: usize = 64;

// ---------------------------------------------------------------------------
// Worker control / handle types
// ---------------------------------------------------------------------------

/// Messages sent from `AppState` (commands) to a worker supervisor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ControlMessage {
    /// Saved subscriptions changed while the connection is active; the
    /// supervisor should diff them against what it last requested.
    SubscriptionsChanged,
    /// Manual disconnect / reconnect / delete: stop promptly.
    Stop,
}

/// One publish request sent from `AppState` to the worker that owns the live
/// connection. The command holds a one-shot reply so the Tauri command can
/// report whether the session accepted the packet for sending.
pub struct PublishCommand {
    pub topic: String,
    pub payload: Vec<u8>,
    pub qos: u8,
    pub retain: bool,
    pub reply: oneshot::Sender<Result<(), String>>,
}

/// Inbound channels owned by one worker: lifecycle controls plus publish
/// requests. Bundled so `run_worker` stays within the argument-count lint.
pub struct WorkerChannels {
    pub control_rx: UnboundedReceiver<ControlMessage>,
    pub publish_rx: UnboundedReceiver<PublishCommand>,
}

/// Registered handle of one running worker.
pub struct WorkerHandle {
    pub generation: u64,
    pub control_tx: UnboundedSender<ControlMessage>,
    /// Requests handled by the session loop while a client is available. Used
    /// by `AppState::publish_message`; closing it means the worker is gone.
    pub publish_tx: UnboundedSender<PublishCommand>,
    pub join: JoinHandle<()>,
}

// ---------------------------------------------------------------------------
// 80ms message batch flusher
// ---------------------------------------------------------------------------

/// Spawn the single task that drains pending message ids every ~80ms and emits
/// one `message-batch` event per tick (through the state's event sink).
pub fn spawn_batch_flusher(state: AppState) {
    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_millis(BATCH_INTERVAL_MS));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            state.flush_pending_batch();
        }
    });
}

// ---------------------------------------------------------------------------
// Protocol-neutral client / events
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
enum SubAckCode {
    Success,
    Failure(String),
}

#[derive(Debug)]
enum NetEvent {
    ConnAck,
    Publish {
        topic: String,
        qos: u8,
        retain: bool,
        payload: Vec<u8>,
    },
    SubAck {
        pkid: u16,
        codes: Vec<SubAckCode>,
        reason: Option<String>,
    },
    /// An outgoing SUBSCRIBE packet was written by rumqttc; `pkid` lets the
    /// supervisor map a later SUBACK to the filter(s) it requested.
    SubscribeSent {
        pkid: u16,
    },
    BrokerDisconnect(String),
}

enum NetClient {
    V4(V4AsyncClient),
    V5(V5AsyncClient),
}

impl NetClient {
    async fn subscribe(&self, filter: &str, qos: u8) -> Result<(), String> {
        match self {
            NetClient::V4(client) => client
                .subscribe(filter.to_string(), qos_v4(qos))
                .await
                .map_err(|error| error.to_string()),
            NetClient::V5(client) => client
                .subscribe(filter.to_string(), qos_v5(qos))
                .await
                .map_err(|error| error.to_string()),
        }
    }

    async fn unsubscribe(&self, filter: &str) -> Result<(), String> {
        match self {
            NetClient::V4(client) => client
                .unsubscribe(filter.to_string())
                .await
                .map_err(|error| error.to_string()),
            NetClient::V5(client) => client
                .unsubscribe(filter.to_string())
                .await
                .map_err(|error| error.to_string()),
        }
    }

    async fn disconnect(&self) -> Result<(), String> {
        match self {
            NetClient::V4(client) => client.disconnect().await.map_err(|error| error.to_string()),
            NetClient::V5(client) => client.disconnect().await.map_err(|error| error.to_string()),
        }
    }

    /// Hand one PUBLISH packet to rumqttc's request queue. This does NOT wait
    /// for a broker acknowledgement (QoS 0 has none; QoS 1/2 acknowledgements
    /// are handled internally by the event loop).
    async fn publish(
        &self,
        topic: String,
        qos: u8,
        retain: bool,
        payload: Vec<u8>,
    ) -> Result<(), String> {
        match self {
            NetClient::V4(client) => client
                .publish(topic, qos_v4(qos), retain, payload)
                .await
                .map_err(|error| error.to_string()),
            NetClient::V5(client) => client
                .publish(topic, qos_v5(qos), retain, payload)
                .await
                .map_err(|error| error.to_string()),
        }
    }
}

/// Aborts the network task when the session (or the supervisor itself) is
/// dropped, so aborting a supervisor never leaks an event loop task.
struct SessionTask(JoinHandle<()>);

impl Drop for SessionTask {
    fn drop(&mut self) {
        self.0.abort();
    }
}

struct Session {
    client: NetClient,
    events: UnboundedReceiver<Result<NetEvent, String>>,
    _task: SessionTask,
}

fn qos_v4(qos: u8) -> V4QoS {
    match qos {
        0 => V4QoS::AtMostOnce,
        1 => V4QoS::AtLeastOnce,
        _ => V4QoS::ExactlyOnce,
    }
}

fn qos_v5(qos: u8) -> V5QoS {
    match qos {
        0 => V5QoS::AtMostOnce,
        1 => V5QoS::AtLeastOnce,
        _ => V5QoS::ExactlyOnce,
    }
}

fn qos_to_u8_v4(qos: V4QoS) -> u8 {
    match qos {
        V4QoS::AtMostOnce => 0,
        V4QoS::AtLeastOnce => 1,
        V4QoS::ExactlyOnce => 2,
    }
}

fn qos_to_u8_v5(qos: V5QoS) -> u8 {
    match qos {
        V5QoS::AtMostOnce => 0,
        V5QoS::AtLeastOnce => 1,
        V5QoS::ExactlyOnce => 2,
    }
}

// ---------------------------------------------------------------------------
// Session construction (options, TLS, network task)
// ---------------------------------------------------------------------------

fn build_transport(tls: bool) -> Result<Transport, String> {
    if !tls {
        return Ok(Transport::Tcp);
    }
    // rumqttc's default rustls configuration loads the platform trust store
    // (macOS Keychain roots via rustls-native-certs) and validates the broker
    // certificate + hostname. It `.expect()`s when loading roots fails; catch
    // that so a broken trust store becomes a displayable error instead of a
    // panicking worker.
    match std::panic::catch_unwind(Transport::tls_with_default_config) {
        Ok(transport) => Ok(transport),
        Err(_) => Err(tr(
            "TLS 初始化失败：无法加载系统根证书",
            "TLS initialization failed: cannot load the system root certificates",
        )),
    }
}

fn build_v4_options(
    config: &ConnectionConfig,
    password: Option<&str>,
) -> Result<V4MqttOptions, String> {
    let mut options =
        V4MqttOptions::new(config.client_id.clone(), config.host.clone(), config.port);
    options.set_keep_alive(Duration::from_secs(config.keep_alive_secs as u64));
    options.set_clean_session(config.clean_session);
    options.set_max_packet_size(MAX_PACKET_SIZE, MAX_PACKET_SIZE);
    options.set_transport(build_transport(config.tls)?);
    if !config.username.is_empty() || password.is_some() {
        options.set_credentials(config.username.clone(), password.unwrap_or(""));
    }
    Ok(options)
}

fn build_v5_options(
    config: &ConnectionConfig,
    password: Option<&str>,
) -> Result<V5MqttOptions, String> {
    let mut options =
        V5MqttOptions::new(config.client_id.clone(), config.host.clone(), config.port);
    options.set_keep_alive(Duration::from_secs(config.keep_alive_secs as u64));
    options.set_clean_start(config.clean_session);
    options.set_connection_timeout(CONNECT_TIMEOUT_SECS);
    options.set_max_packet_size(Some(MAX_PACKET_SIZE as u32));
    options.set_transport(build_transport(config.tls)?);
    if !config.username.is_empty() || password.is_some() {
        options.set_credentials(config.username.clone(), password.unwrap_or(""));
    }
    Ok(options)
}

fn spawn_session(config: &ConnectionConfig, password: Option<&str>) -> Result<Session, String> {
    let (event_tx, event_rx) = tokio::sync::mpsc::unbounded_channel::<Result<NetEvent, String>>();
    match config.mqtt_version {
        MqttVersion::V311 => {
            let options = build_v4_options(config, password)?;
            let (client, mut eventloop) = V4AsyncClient::new(options, REQUEST_CHANNEL_CAPACITY);
            let mut network_options = rumqttc::NetworkOptions::new();
            network_options.set_connection_timeout(CONNECT_TIMEOUT_SECS);
            eventloop.set_network_options(network_options);
            let task = tokio::spawn(run_v4_network(eventloop, event_tx));
            Ok(Session {
                client: NetClient::V4(client),
                events: event_rx,
                _task: SessionTask(task),
            })
        }
        MqttVersion::V5 => {
            let options = build_v5_options(config, password)?;
            let (client, eventloop) = V5AsyncClient::new(options, REQUEST_CHANNEL_CAPACITY);
            let task = tokio::spawn(run_v5_network(eventloop, event_tx));
            Ok(Session {
                client: NetClient::V5(client),
                events: event_rx,
                _task: SessionTask(task),
            })
        }
    }
}

async fn run_v4_network(mut eventloop: V4EventLoop, tx: UnboundedSender<Result<NetEvent, String>>) {
    loop {
        match eventloop.poll().await {
            Ok(event) => {
                let Some(net_event) = map_v4_event(event) else {
                    continue;
                };
                let is_disconnect = matches!(net_event, NetEvent::BrokerDisconnect(_));
                if tx.send(Ok(net_event)).is_err() {
                    break;
                }
                if is_disconnect {
                    break;
                }
            }
            Err(error) => {
                let _ = tx.send(Err(format_v4_connection_error(&error)));
                break;
            }
        }
    }
}

async fn run_v5_network(mut eventloop: V5EventLoop, tx: UnboundedSender<Result<NetEvent, String>>) {
    loop {
        match eventloop.poll().await {
            Ok(event) => {
                let Some(net_event) = map_v5_event(event) else {
                    continue;
                };
                let is_disconnect = matches!(net_event, NetEvent::BrokerDisconnect(_));
                if tx.send(Ok(net_event)).is_err() {
                    break;
                }
                if is_disconnect {
                    break;
                }
            }
            Err(error) => {
                let _ = tx.send(Err(format_v5_connection_error(&error)));
                break;
            }
        }
    }
}

fn map_v4_event(event: V4Event) -> Option<NetEvent> {
    match event {
        V4Event::Incoming(V4Packet::ConnAck(_)) => Some(NetEvent::ConnAck),
        V4Event::Incoming(V4Packet::Publish(publish)) => Some(NetEvent::Publish {
            topic: publish.topic,
            qos: qos_to_u8_v4(publish.qos),
            retain: publish.retain,
            payload: publish.payload.to_vec(),
        }),
        V4Event::Incoming(V4Packet::SubAck(suback)) => Some(NetEvent::SubAck {
            pkid: suback.pkid,
            codes: suback
                .return_codes
                .into_iter()
                .map(|code| match code {
                    V4SubscribeReasonCode::Success(_) => SubAckCode::Success,
                    V4SubscribeReasonCode::Failure => SubAckCode::Failure(tr(
                        "Broker 拒绝订阅（返回码 0x80）",
                        "Broker rejected the subscription (return code 0x80)",
                    )),
                })
                .collect(),
            reason: None,
        }),
        V4Event::Incoming(V4Packet::Disconnect) => Some(NetEvent::BrokerDisconnect(tr(
            "Broker 主动断开了连接",
            "Broker closed the connection",
        ))),
        V4Event::Outgoing(Outgoing::Subscribe(pkid)) => Some(NetEvent::SubscribeSent { pkid }),
        _ => None,
    }
}

fn map_v5_event(event: V5Event) -> Option<NetEvent> {
    match event {
        V5Event::Incoming(V5Packet::ConnAck(_)) => Some(NetEvent::ConnAck),
        V5Event::Incoming(V5Packet::Publish(publish)) => Some(NetEvent::Publish {
            // MQTT topic names are UTF-8 on the wire; be lossy rather than fail.
            topic: String::from_utf8_lossy(&publish.topic).into_owned(),
            qos: qos_to_u8_v5(publish.qos),
            retain: publish.retain,
            payload: publish.payload.to_vec(),
        }),
        V5Event::Incoming(V5Packet::SubAck(suback)) => {
            let reason = suback
                .properties
                .as_ref()
                .and_then(|properties| properties.reason_string.clone());
            Some(NetEvent::SubAck {
                pkid: suback.pkid,
                codes: suback
                    .return_codes
                    .into_iter()
                    .map(map_v5_suback_code)
                    .collect(),
                reason,
            })
        }
        V5Event::Incoming(V5Packet::Disconnect(disconnect)) => {
            let detail = disconnect
                .properties
                .as_ref()
                .and_then(|properties| properties.reason_string.clone());
            let message = match detail {
                Some(text) if !text.is_empty() => tr(
                    format!(
                        "Broker 主动断开连接（原因码：{:?}；说明：{text}）",
                        disconnect.reason_code
                    ),
                    format!(
                        "Broker closed the connection (reason code: {:?}; reason: {text})",
                        disconnect.reason_code
                    ),
                ),
                _ => tr(
                    format!(
                        "Broker 主动断开连接（原因码：{:?}）",
                        disconnect.reason_code
                    ),
                    format!(
                        "Broker closed the connection (reason code: {:?})",
                        disconnect.reason_code
                    ),
                ),
            };
            Some(NetEvent::BrokerDisconnect(message))
        }
        V5Event::Outgoing(Outgoing::Subscribe(pkid)) => Some(NetEvent::SubscribeSent { pkid }),
        _ => None,
    }
}

fn map_v5_suback_code(code: V5SubscribeReasonCode) -> SubAckCode {
    use V5SubscribeReasonCode::*;
    match code {
        Success(_) => SubAckCode::Success,
        Failure | Unspecified => SubAckCode::Failure(tr(
            "Broker 拒绝订阅：未指定原因",
            "Broker rejected the subscription: unspecified reason",
        )),
        ImplementationSpecific => SubAckCode::Failure(tr(
            "Broker 拒绝订阅：实现相关原因",
            "Broker rejected the subscription: implementation-specific reason",
        )),
        NotAuthorized => SubAckCode::Failure(tr(
            "Broker 拒绝订阅：未授权",
            "Broker rejected the subscription: not authorized",
        )),
        TopicFilterInvalid => SubAckCode::Failure(tr(
            "Broker 拒绝订阅：topic filter 无效",
            "Broker rejected the subscription: invalid topic filter",
        )),
        PkidInUse => SubAckCode::Failure(tr(
            "Broker 拒绝订阅：报文标识符已被占用",
            "Broker rejected the subscription: packet identifier already in use",
        )),
        QuotaExceeded => SubAckCode::Failure(tr(
            "Broker 拒绝订阅：超出配额",
            "Broker rejected the subscription: quota exceeded",
        )),
        SharedSubscriptionsNotSupported => SubAckCode::Failure(tr(
            "Broker 不支持共享订阅",
            "Broker does not support shared subscriptions",
        )),
        SubscriptionIdNotSupported => SubAckCode::Failure(tr(
            "Broker 不支持订阅标识符",
            "Broker does not support subscription identifiers",
        )),
        WildcardSubscriptionsNotSupported => SubAckCode::Failure(tr(
            "Broker 不支持通配符订阅",
            "Broker does not support wildcard subscriptions",
        )),
    }
}

fn io_error_text(error: &std::io::Error) -> String {
    use std::io::ErrorKind;
    let hint = match error.kind() {
        ErrorKind::ConnectionRefused => tr(
            "连接被拒绝（请检查 host 与端口，以及 broker 是否已启动）",
            "Connection refused (check the host and port, and whether the broker is running)",
        ),
        ErrorKind::TimedOut => tr("连接超时", "Connection timed out"),
        ErrorKind::ConnectionReset
        | ErrorKind::ConnectionAborted
        | ErrorKind::UnexpectedEof
        | ErrorKind::BrokenPipe => tr("连接被对端关闭", "Connection closed by peer"),
        _ => tr("网络 I/O 错误", "Network I/O error"),
    };
    tr(format!("{hint}：{error}"), format!("{hint}: {error}"))
}

fn v4_return_code_text(code: &V4ConnectReturnCode) -> String {
    match code {
        V4ConnectReturnCode::Success => tr("成功", "Success"),
        V4ConnectReturnCode::RefusedProtocolVersion => tr(
            "broker 不接受该 MQTT 协议版本",
            "Broker does not accept this MQTT protocol version",
        ),
        V4ConnectReturnCode::BadClientId => tr("Client ID 被拒绝", "Client ID rejected"),
        V4ConnectReturnCode::ServiceUnavailable => tr("服务不可用", "Service unavailable"),
        V4ConnectReturnCode::BadUserNamePassword => {
            tr("用户名或密码错误", "Bad username or password")
        }
        V4ConnectReturnCode::NotAuthorized => tr("未授权", "Not authorized"),
    }
}

fn v5_return_code_text(code: &V5ConnectReturnCode) -> String {
    use V5ConnectReturnCode::*;
    match code {
        Success => tr("成功", "Success"),
        RefusedProtocolVersion | UnsupportedProtocolVersion => tr(
            "broker 不接受该 MQTT 协议版本",
            "Broker does not accept this MQTT protocol version",
        ),
        BadClientId | ClientIdentifierNotValid => tr("Client ID 被拒绝", "Client ID rejected"),
        ServiceUnavailable | ServerUnavailable => tr("服务不可用", "Service unavailable"),
        BadUserNamePassword => tr("用户名或密码错误", "Bad username or password"),
        NotAuthorized => tr("未授权", "Not authorized"),
        Banned => tr("客户端被禁止连接", "Client is banned"),
        ServerBusy => tr("服务端繁忙", "Server busy"),
        QuotaExceeded => tr("超出配额", "Quota exceeded"),
        PacketTooLarge => tr("报文过大", "Packet too large"),
        MalformedPacket => tr("报文格式错误", "Malformed packet"),
        ProtocolError => tr("协议错误", "Protocol error"),
        other => format!("{other:?}"),
    }
}

#[allow(unreachable_patterns)]
fn format_v4_connection_error(error: &V4ConnectionError) -> String {
    match error {
        V4ConnectionError::ConnectionRefused(code) => tr(
            format!("Broker 拒绝连接：{}", v4_return_code_text(code)),
            format!(
                "Broker refused the connection: {}",
                v4_return_code_text(code)
            ),
        ),
        V4ConnectionError::NetworkTimeout => tr(
            "连接超时：10 秒内未建立连接",
            "Connection timed out: not established within 10 seconds",
        ),
        V4ConnectionError::FlushTimeout => tr("发送数据超时", "Timed out sending data"),
        V4ConnectionError::Io(io) => io_error_text(io),
        V4ConnectionError::Tls(tls) => tr(
            format!("TLS 握手失败：{tls}"),
            format!("TLS handshake failed: {tls}"),
        ),
        V4ConnectionError::MqttState(state) => tr(
            format!("MQTT 状态错误：{state}"),
            format!("MQTT state error: {state}"),
        ),
        V4ConnectionError::NotConnAck(_) => tr(
            "Broker 返回了非预期的首个报文（应为 CONNACK）",
            "Broker returned an unexpected first packet (expected CONNACK)",
        ),
        V4ConnectionError::RequestsDone => tr("连接已关闭", "Connection closed"),
        other => tr(
            format!("连接失败：{other}"),
            format!("Connection failed: {other}"),
        ),
    }
}

#[allow(unreachable_patterns)]
fn format_v5_connection_error(error: &V5ConnectionError) -> String {
    match error {
        V5ConnectionError::ConnectionRefused(code) => tr(
            format!("Broker 拒绝连接：{}", v5_return_code_text(code)),
            format!(
                "Broker refused the connection: {}",
                v5_return_code_text(code)
            ),
        ),
        V5ConnectionError::Timeout(_) => tr(
            "连接超时：10 秒内未建立连接",
            "Connection timed out: not established within 10 seconds",
        ),
        V5ConnectionError::Io(io) => io_error_text(io),
        V5ConnectionError::Tls(tls) => tr(
            format!("TLS 握手失败：{tls}"),
            format!("TLS handshake failed: {tls}"),
        ),
        V5ConnectionError::MqttState(state) => tr(
            format!("MQTT 状态错误：{state}"),
            format!("MQTT state error: {state}"),
        ),
        V5ConnectionError::NotConnAck(_) => tr(
            "Broker 返回了非预期的首个报文（应为 CONNACK）",
            "Broker returned an unexpected first packet (expected CONNACK)",
        ),
        V5ConnectionError::RequestsDone => tr("连接已关闭", "Connection closed"),
        other => tr(
            format!("连接失败：{other}"),
            format!("Connection failed: {other}"),
        ),
    }
}

// ---------------------------------------------------------------------------
// Supervisor
// ---------------------------------------------------------------------------

enum SessionEnd {
    /// Manual stop (the command already updated status / generation).
    Stopped,
    /// This worker's generation is no longer current; exit silently.
    Stale,
    /// The attempt/connection failed; carries a displayable Chinese message.
    Failed(String),
}

fn next_backoff_ms(current: u64) -> u64 {
    current.saturating_mul(2).min(MAX_BACKOFF_MS)
}

/// Supervisor task for one connection generation.
pub async fn run_worker(
    state: AppState,
    connection_id: String,
    generation: u64,
    config: ConnectionConfig,
    password: Option<String>,
    WorkerChannels {
        mut control_rx,
        mut publish_rx,
    }: WorkerChannels,
    start_rx: oneshot::Receiver<()>,
) {
    // Wait until AppState has registered this worker's handle (avoids the
    // "worker exited before its handle was inserted" race).
    let _ = start_rx.await;

    let mut exit_error: Option<String> = None;
    let mut backoff_ms: u64 = INITIAL_BACKOFF_MS;

    'worker: loop {
        let error = match spawn_session(&config, password.as_deref()) {
            Ok(mut session) => {
                match run_session(
                    &state,
                    &connection_id,
                    generation,
                    &mut session,
                    &mut control_rx,
                    &mut publish_rx,
                    &mut backoff_ms,
                )
                .await
                {
                    SessionEnd::Stopped | SessionEnd::Stale => break 'worker,
                    SessionEnd::Failed(error) => error,
                }
            }
            // Building the session failed (e.g. TLS trust store unreadable).
            Err(error) => error,
        };

        if !config.auto_reconnect {
            exit_error = Some(error);
            break 'worker;
        }

        let delay_ms = backoff_ms;
        backoff_ms = next_backoff_ms(backoff_ms);

        if !state.set_reconnecting(&connection_id, generation, &error, Some(delay_ms)) {
            break 'worker;
        }
        if !wait_backoff(&mut control_rx, &mut publish_rx, delay_ms).await {
            break 'worker;
        }
        // The retry attempt is starting: clear the countdown but keep the last
        // error visible until the new attempt connects.
        if !state.set_reconnecting(&connection_id, generation, &error, None) {
            break 'worker;
        }
    }

    state.worker_exited(&connection_id, generation, exit_error);
}

/// Wait out the reconnect backoff while still reacting to control messages.
/// Returns false when the worker must stop.
async fn wait_backoff(
    control_rx: &mut UnboundedReceiver<ControlMessage>,
    publish_rx: &mut UnboundedReceiver<PublishCommand>,
    delay_ms: u64,
) -> bool {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(delay_ms);
    loop {
        tokio::select! {
            _ = tokio::time::sleep_until(deadline) => return true,
            control = control_rx.recv() => match control {
                Some(ControlMessage::Stop) | None => return false,
                Some(ControlMessage::SubscriptionsChanged) => continue,
            },
            command = publish_rx.recv() => match command {
                // A reconnect is already pending. Never hold the packet for
                // later delivery: tell the caller immediately it was not sent.
                Some(command) => {
                    let _ = command.reply.send(Err(tr(
                        "连接正在重连中，报文未发送。请等待连接恢复后再试。",
                        "The connection is reconnecting; the message was not sent. Wait for the connection to recover and try again.",
                    )));
                }
                None => return false,
            },
        }
    }
}

/// Bookkeeping for requested and in-flight subscriptions on one session.
///
/// One filter is sent per SUBSCRIBE packet, so a SUBACK's code list maps 1:1 to
/// that filter. rumqttc's `Outgoing::Subscribe(pkid)` event carries only the
/// packet id (not the filters), so enqueued requests are kept in a FIFO and
/// matched to outgoing packet ids in order.
#[derive(Default)]
struct SubscriptionTracker {
    /// Last requested QoS per filter (in flight or acknowledged). Updated when
    /// a SUBSCRIBE is enqueued and rolled back when the broker rejects it.
    requested: HashMap<String, u8>,
    /// Filters of SUBSCRIBE requests enqueued but not yet emitted as outgoing
    /// packets, in request order.
    queued: VecDeque<(String, u8)>,
    /// packet id -> the single (filter, requested QoS) it belongs to.
    in_flight: HashMap<u16, (String, u8)>,
}

impl SubscriptionTracker {
    fn new() -> Self {
        Self::default()
    }

    /// Forget everything. Called on every CONNACK: the session starts without
    /// our subscriptions, then the full saved list is requested again.
    fn reset(&mut self) {
        self.requested.clear();
        self.queued.clear();
        self.in_flight.clear();
    }

    /// A SUBSCRIBE for `filter`/`qos` was successfully enqueued.
    fn on_subscribe_enqueued(&mut self, filter: &str, qos: u8) {
        self.requested.insert(filter.to_string(), qos);
        self.queued.push_back((filter.to_string(), qos));
    }

    /// `Outgoing::Subscribe(pkid)`: bind the packet id to the oldest queued request.
    fn on_outgoing_subscribe(&mut self, pkid: u16) {
        if let Some((filter, qos)) = self.queued.pop_front() {
            self.in_flight.insert(pkid, (filter, qos));
        }
    }

    /// Consume the request a SUBACK belongs to.
    fn take_suback(&mut self, pkid: u16) -> Option<(String, u8)> {
        self.in_flight.remove(&pkid)
    }

    /// The broker rejected the request (or returned no code for it). Forget it
    /// only if it is still the latest request for that filter: a late SUBACK
    /// for an older QoS must not wipe a newer re-subscribe already in flight.
    fn reject(&mut self, filter: &str, requested_qos: u8) -> bool {
        if self.requested.get(filter) == Some(&requested_qos) {
            self.requested.remove(filter);
            true
        } else {
            false
        }
    }

    #[cfg(test)]
    fn has_requested(&self, filter: &str, qos: u8) -> bool {
        self.requested.get(filter) == Some(&qos)
    }

    /// Requested filters that are no longer desired (sorted so the emitted
    /// UNSUBSCRIBE order is deterministic).
    fn filters_to_unsubscribe(&self, desired: &[Subscription]) -> Vec<String> {
        let mut removals: Vec<String> = self
            .requested
            .keys()
            .filter(|filter| !desired.iter().any(|sub| sub.filter == **filter))
            .cloned()
            .collect();
        removals.sort();
        removals
    }

    /// Desired subscriptions that are new or whose QoS differs from the last
    /// requested value. The returned refs borrow only `desired`.
    fn subscriptions_to_send<'a>(&self, desired: &'a [Subscription]) -> Vec<&'a Subscription> {
        desired
            .iter()
            .filter(|sub| self.requested.get(&sub.filter) != Some(&sub.qos))
            .collect()
    }

    /// The UNSUBSCRIBE for `filter` was attempted (whether or not enqueueing
    /// succeeded); the filter is no longer requested.
    fn on_unsubscribe_enqueued(&mut self, filter: &str) {
        self.requested.remove(filter);
    }
}

async fn run_session(
    state: &AppState,
    connection_id: &str,
    generation: u64,
    session: &mut Session,
    control_rx: &mut UnboundedReceiver<ControlMessage>,
    publish_rx: &mut UnboundedReceiver<PublishCommand>,
    backoff_ms: &mut u64,
) -> SessionEnd {
    let Session { client, events, .. } = session;

    let mut connected = false;
    let mut tracker = SubscriptionTracker::new();

    loop {
        tokio::select! {
            biased;
            control = control_rx.recv() => match control {
                Some(ControlMessage::SubscriptionsChanged) => {
                    if connected {
                        let Some(desired) = state.subscriptions_for(connection_id, generation) else {
                            return SessionEnd::Stale;
                        };
                        apply_subscription_diff(
                            state,
                            client,
                            connection_id,
                            generation,
                            &mut tracker,
                            &desired,
                        )
                        .await;
                    }
                }
                Some(ControlMessage::Stop) | None => {
                    graceful_disconnect(client).await;
                    return SessionEnd::Stopped;
                }
            },
            command = publish_rx.recv() => match command {
                Some(PublishCommand { topic, payload, qos, retain, reply }) => {
                    if !connected {
                        let _ = reply.send(Err(tr(
                            "连接尚未就绪，报文未发送。请等待连接完成后重试。",
                            "The connection is not ready; the message was not sent. Wait for it to connect and try again.",
                        )));
                    } else {
                        let result = match tokio::time::timeout(
                            Duration::from_secs(5),
                            client.publish(topic, qos, retain, payload),
                        )
                        .await
                        {
                            Ok(Ok(())) => Ok(()),
                            Ok(Err(error)) => Err(tr(
                                format!("发送报文失败：{error}"),
                                format!("Failed to send the message: {error}"),
                            )),
                            Err(_) => Err(tr(
                                "等待连接发送队列超时，报文可能未发出。请确认连接状态后重试。",
                                "Timed out waiting for the connection's send queue; the message may not have been sent. Check the connection state and try again.",
                            )),
                        };
                        let _ = reply.send(result);
                    }
                }
                None => {
                    graceful_disconnect(client).await;
                    return SessionEnd::Stopped;
                }
            },
            message = events.recv() => match message {
                Some(Ok(NetEvent::ConnAck)) => {
                    let Some(subscriptions) = state.on_connected(connection_id, generation) else {
                        return SessionEnd::Stale;
                    };
                    connected = true;
                    *backoff_ms = INITIAL_BACKOFF_MS;
                    tracker.reset();
                    // Every CONNACK (initial connect and each reconnect)
                    // re-subscribes the full saved subscription list.
                    for subscription in &subscriptions {
                        request_subscribe(
                            state,
                            client,
                            connection_id,
                            generation,
                            &mut tracker,
                            &subscription.filter,
                            subscription.qos,
                        )
                        .await;
                    }
                }
                Some(Ok(NetEvent::Publish { topic, qos, retain, payload })) => {
                    let incoming = IncomingMessage {
                        received_at: chrono::Utc::now().timestamp_millis(),
                        topic,
                        qos,
                        retain,
                        payload,
                    };
                    if !state.record_incoming(connection_id, generation, incoming) {
                        return SessionEnd::Stale;
                    }
                }
                Some(Ok(NetEvent::SubscribeSent { pkid })) => {
                    tracker.on_outgoing_subscribe(pkid);
                }
                Some(Ok(NetEvent::SubAck { pkid, codes, reason })) => {
                    handle_suback(
                        state,
                        connection_id,
                        generation,
                        &mut tracker,
                        pkid,
                        &codes,
                        reason.as_deref(),
                    );
                }
                Some(Ok(NetEvent::BrokerDisconnect(error))) => {
                    return SessionEnd::Failed(error);
                }
                Some(Err(error)) => return SessionEnd::Failed(error),
                None => {
                    return SessionEnd::Failed(tr(
                        "网络事件任务意外结束",
                        "Network event task ended unexpectedly",
                    ));
                }
            },
        }
    }
}

/// Enqueue one SUBSCRIBE (one filter per packet so SUBACK codes map 1:1) and
/// remember it as "requested". Returns whether it was enqueued.
async fn request_subscribe(
    state: &AppState,
    client: &NetClient,
    connection_id: &str,
    generation: u64,
    tracker: &mut SubscriptionTracker,
    filter: &str,
    qos: u8,
) -> bool {
    match client.subscribe(filter, qos).await {
        Ok(()) => {
            tracker.on_subscribe_enqueued(filter, qos);
            true
        }
        Err(error) => {
            state.emit_subscription_error(
                connection_id,
                generation,
                filter,
                &tr(
                    format!("发送订阅请求失败：{error}"),
                    format!("Failed to send the subscribe request: {error}"),
                ),
            );
            false
        }
    }
}

/// Apply a saved-subscription change while connected: UNSUBSCRIBE removed
/// filters, SUBSCRIBE added ones and filters whose QoS changed.
async fn apply_subscription_diff(
    state: &AppState,
    client: &NetClient,
    connection_id: &str,
    generation: u64,
    tracker: &mut SubscriptionTracker,
    desired: &[Subscription],
) {
    for filter in tracker.filters_to_unsubscribe(desired) {
        match client.unsubscribe(&filter).await {
            Ok(()) => {
                tracker.on_unsubscribe_enqueued(&filter);
            }
            Err(error) => {
                state.emit_subscription_error(
                    connection_id,
                    generation,
                    &filter,
                    &tr(
                        format!("发送取消订阅请求失败：{error}"),
                        format!("Failed to send the unsubscribe request: {error}"),
                    ),
                );
                tracker.on_unsubscribe_enqueued(&filter);
            }
        }
    }

    for subscription in tracker.subscriptions_to_send(desired) {
        request_subscribe(
            state,
            client,
            connection_id,
            generation,
            tracker,
            &subscription.filter,
            subscription.qos,
        )
        .await;
    }
}

/// Handle the SUBACK for the single-filter SUBSCRIBE identified by `pkid`.
/// A failure (or a missing code) emits `subscription-error` for that filter and
/// forgets the request unless a newer request for the same filter is in flight.
fn handle_suback(
    state: &AppState,
    connection_id: &str,
    generation: u64,
    tracker: &mut SubscriptionTracker,
    pkid: u16,
    codes: &[SubAckCode],
    reason: Option<&str>,
) {
    let Some((filter, requested_qos)) = tracker.take_suback(pkid) else {
        return;
    };
    match codes.first() {
        Some(SubAckCode::Success) => {}
        Some(SubAckCode::Failure(message)) => {
            let mut full = message.clone();
            if let Some(reason) = reason {
                if !reason.is_empty() {
                    full = tr(
                        format!("{full}（Broker 说明：{reason}）"),
                        format!("{full} (broker reason: {reason})"),
                    );
                }
            }
            state.emit_subscription_error(connection_id, generation, &filter, &full);
            // Do not silently treat a rejected subscription as in effect.
            tracker.reject(&filter, requested_qos);
        }
        None => {
            state.emit_subscription_error(
                connection_id,
                generation,
                &filter,
                &tr(
                    "Broker 的 SUBACK 返回码数量少于订阅数，无法确认该订阅结果",
                    "The broker's SUBACK returned fewer return codes than subscriptions; the subscription result cannot be confirmed",
                ),
            );
            tracker.reject(&filter, requested_qos);
        }
    }
}

async fn graceful_disconnect(client: &NetClient) {
    let _ = tokio::time::timeout(Duration::from_millis(300), client.disconnect()).await;
    // Let the network task poll once more so the DISCONNECT packet is flushed
    // before the task is aborted as the session is dropped.
    tokio::time::sleep(Duration::from_millis(80)).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn subscription(filter: &str, qos: u8) -> Subscription {
        Subscription {
            filter: filter.to_string(),
            qos,
        }
    }

    #[test]
    fn tracker_maps_outgoing_pkids_to_requests_in_fifo_order() {
        let mut tracker = SubscriptionTracker::new();
        tracker.on_subscribe_enqueued("a/#", 0);
        tracker.on_subscribe_enqueued("b/#", 1);
        tracker.on_outgoing_subscribe(7);
        tracker.on_outgoing_subscribe(8);

        assert_eq!(tracker.take_suback(8), Some(("b/#".to_string(), 1)));
        assert_eq!(tracker.take_suback(7), Some(("a/#".to_string(), 0)));
        // A duplicate / late SUBACK for an already-consumed pkid is ignored.
        assert_eq!(tracker.take_suback(7), None);
        // Outgoing event with nothing queued is a no-op.
        tracker.on_outgoing_subscribe(9);
        assert_eq!(tracker.take_suback(9), None);
    }

    #[test]
    fn tracker_late_suback_does_not_clear_a_newer_request() {
        let mut tracker = SubscriptionTracker::new();
        tracker.on_subscribe_enqueued("a/#", 0);
        tracker.on_outgoing_subscribe(1);
        // QoS changed to 1 before the first SUBACK arrived.
        tracker.on_subscribe_enqueued("a/#", 1);
        tracker.on_outgoing_subscribe(2);

        // Late failure for the old QoS 0 request must not forget the newer QoS 1.
        let (filter, old_qos) = tracker.take_suback(1).unwrap();
        assert_eq!(filter, "a/#");
        assert_eq!(old_qos, 0);
        assert!(!tracker.reject(&filter, old_qos));
        assert!(tracker.has_requested("a/#", 1));

        // Failure for the current request does forget it (not silently "granted").
        let (filter, current_qos) = tracker.take_suback(2).unwrap();
        assert_eq!(current_qos, 1);
        assert!(tracker.reject(&filter, current_qos));
        assert!(!tracker.has_requested("a/#", 1));
        assert!(!tracker.reject(&filter, current_qos));
    }

    #[test]
    fn tracker_diff_reports_unsubscribes_qos_changes_and_additions() {
        let mut tracker = SubscriptionTracker::new();
        tracker.on_subscribe_enqueued("keep/#", 0);
        tracker.on_subscribe_enqueued("qos/#", 0);
        tracker.on_subscribe_enqueued("remove/#", 0);

        let desired = vec![
            subscription("keep/#", 0),
            subscription("qos/#", 2),
            subscription("new/#", 1),
        ];
        assert_eq!(tracker.filters_to_unsubscribe(&desired), vec!["remove/#"]);
        let to_send: Vec<(String, u8)> = tracker
            .subscriptions_to_send(&desired)
            .into_iter()
            .map(|sub| (sub.filter.clone(), sub.qos))
            .collect();
        assert_eq!(
            to_send,
            vec![("qos/#".to_string(), 2), ("new/#".to_string(), 1)]
        );

        tracker.on_unsubscribe_enqueued("remove/#");
        assert!(!tracker.has_requested("remove/#", 0));
        assert_eq!(
            tracker.filters_to_unsubscribe(&desired),
            Vec::<String>::new()
        );
    }

    #[test]
    fn tracker_reset_forgets_requests_in_flight_and_queued() {
        let mut tracker = SubscriptionTracker::new();
        tracker.on_subscribe_enqueued("a/#", 0);
        tracker.on_outgoing_subscribe(1);
        tracker.on_subscribe_enqueued("b/#", 2);

        tracker.reset();
        assert_eq!(tracker.take_suback(1), None);
        assert!(!tracker.has_requested("a/#", 0));
        assert!(!tracker.has_requested("b/#", 2));
        // Nothing queued remains: an outgoing subscribe maps to nothing.
        tracker.on_outgoing_subscribe(5);
        assert_eq!(tracker.take_suback(5), None);
        // After reset every desired subscription is (re)requested.
        let desired = vec![subscription("a/#", 0), subscription("b/#", 2)];
        assert_eq!(tracker.subscriptions_to_send(&desired).len(), 2);
    }

    #[test]
    fn backoff_doubles_from_one_second_and_caps_at_thirty() {
        let mut delay = INITIAL_BACKOFF_MS;
        let mut schedule = Vec::new();
        for _ in 0..8 {
            schedule.push(delay);
            delay = next_backoff_ms(delay);
        }
        assert_eq!(
            schedule,
            vec![1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]
        );
    }

    #[test]
    fn broker_refusal_codes_are_translated_to_chinese() {
        assert!(
            v4_return_code_text(&V4ConnectReturnCode::BadUserNamePassword)
                .contains("用户名或密码错误")
        );
        assert!(v4_return_code_text(&V4ConnectReturnCode::NotAuthorized).contains("未授权"));
        assert!(v5_return_code_text(&V5ConnectReturnCode::NotAuthorized).contains("未授权"));
        assert!(
            v5_return_code_text(&V5ConnectReturnCode::BadUserNamePassword)
                .contains("用户名或密码错误")
        );
        assert!(v5_return_code_text(&V5ConnectReturnCode::Banned).contains("禁止"));
    }

    #[test]
    fn tls_transport_builds_from_the_system_trust_store() {
        // Loading macOS system roots must not panic and must yield a rustls
        // transport configured with certificate verification (rumqttc default).
        let transport = build_transport(true).expect("system trust store should load");
        assert!(matches!(transport, Transport::Tls(_)));
        assert!(matches!(build_transport(false).unwrap(), Transport::Tcp));
    }

    #[test]
    fn io_and_timeout_errors_are_translated_to_actionable_chinese() {
        let refused = V4ConnectionError::Io(std::io::Error::new(
            std::io::ErrorKind::ConnectionRefused,
            "refused",
        ));
        let text = format_v4_connection_error(&refused);
        assert!(text.contains("连接被拒绝"), "{text}");
        assert!(text.contains("检查 host 与端口"), "{text}");

        let timeout = V4ConnectionError::NetworkTimeout;
        assert!(format_v4_connection_error(&timeout).contains("连接超时"));

        let reset = V5ConnectionError::Io(std::io::Error::new(
            std::io::ErrorKind::ConnectionReset,
            "reset by peer",
        ));
        assert!(format_v5_connection_error(&reset).contains("连接被对端关闭"));
    }

    #[test]
    fn v5_suback_reason_codes_become_readable_failures() {
        let code = map_v5_suback_code(V5SubscribeReasonCode::NotAuthorized);
        assert!(matches!(code, SubAckCode::Failure(message) if message.contains("未授权")));
        let code = map_v5_suback_code(V5SubscribeReasonCode::Success(V5QoS::AtLeastOnce));
        assert_eq!(code, SubAckCode::Success);
        let code = map_v5_suback_code(V5SubscribeReasonCode::WildcardSubscriptionsNotSupported);
        assert!(matches!(code, SubAckCode::Failure(message) if message.contains("通配符")));
    }

    #[tokio::test]
    async fn publish_requests_during_reconnect_backoff_are_rejected_without_queueing() {
        let (control_tx, mut control_rx) = tokio::sync::mpsc::unbounded_channel::<ControlMessage>();
        let (publish_tx, mut publish_rx) = tokio::sync::mpsc::unbounded_channel::<PublishCommand>();
        let (reply_tx, reply_rx) = oneshot::channel();
        publish_tx
            .send(PublishCommand {
                topic: "a/b".to_string(),
                payload: b"hello".to_vec(),
                qos: 1,
                retain: false,
                reply: reply_tx,
            })
            .unwrap();

        let backoff =
            tokio::spawn(async move { wait_backoff(&mut control_rx, &mut publish_rx, 500).await });
        let reply = tokio::time::timeout(Duration::from_millis(250), reply_rx)
            .await
            .expect("publish during backoff must be answered immediately")
            .expect("worker must reply to the publish request");
        let error = reply.unwrap_err();
        assert!(error.contains("重连中"), "{error}");
        backoff.await.unwrap();
        drop((control_tx, publish_tx));
    }
}
