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

/// Registered handle of one running worker.
pub struct WorkerHandle {
    pub generation: u64,
    pub control_tx: UnboundedSender<ControlMessage>,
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
    match std::panic::catch_unwind(|| Transport::tls_with_default_config()) {
        Ok(transport) => Ok(transport),
        Err(_) => Err("TLS 初始化失败：无法加载系统根证书".to_string()),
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
                    V4SubscribeReasonCode::Failure => {
                        SubAckCode::Failure("Broker 拒绝订阅（返回码 0x80）".to_string())
                    }
                })
                .collect(),
            reason: None,
        }),
        V4Event::Incoming(V4Packet::Disconnect) => Some(NetEvent::BrokerDisconnect(
            "Broker 主动断开了连接".to_string(),
        )),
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
                Some(text) if !text.is_empty() => format!(
                    "Broker 主动断开连接（原因码：{:?}；说明：{text}）",
                    disconnect.reason_code
                ),
                _ => format!(
                    "Broker 主动断开连接（原因码：{:?}）",
                    disconnect.reason_code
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
        Failure | Unspecified => SubAckCode::Failure("Broker 拒绝订阅：未指定原因".to_string()),
        ImplementationSpecific => SubAckCode::Failure("Broker 拒绝订阅：实现相关原因".to_string()),
        NotAuthorized => SubAckCode::Failure("Broker 拒绝订阅：未授权".to_string()),
        TopicFilterInvalid => SubAckCode::Failure("Broker 拒绝订阅：topic filter 无效".to_string()),
        PkidInUse => SubAckCode::Failure("Broker 拒绝订阅：报文标识符已被占用".to_string()),
        QuotaExceeded => SubAckCode::Failure("Broker 拒绝订阅：超出配额".to_string()),
        SharedSubscriptionsNotSupported => SubAckCode::Failure("Broker 不支持共享订阅".to_string()),
        SubscriptionIdNotSupported => SubAckCode::Failure("Broker 不支持订阅标识符".to_string()),
        WildcardSubscriptionsNotSupported => {
            SubAckCode::Failure("Broker 不支持通配符订阅".to_string())
        }
    }
}

fn io_error_text(error: &std::io::Error) -> String {
    use std::io::ErrorKind;
    let hint = match error.kind() {
        ErrorKind::ConnectionRefused => "连接被拒绝（请检查 host 与端口，以及 broker 是否已启动）",
        ErrorKind::TimedOut => "连接超时",
        ErrorKind::ConnectionReset
        | ErrorKind::ConnectionAborted
        | ErrorKind::UnexpectedEof
        | ErrorKind::BrokenPipe => "连接被对端关闭",
        _ => "网络 I/O 错误",
    };
    format!("{hint}：{error}")
}

fn v4_return_code_text(code: &V4ConnectReturnCode) -> String {
    match code {
        V4ConnectReturnCode::Success => "成功".to_string(),
        V4ConnectReturnCode::RefusedProtocolVersion => "broker 不接受该 MQTT 协议版本".to_string(),
        V4ConnectReturnCode::BadClientId => "Client ID 被拒绝".to_string(),
        V4ConnectReturnCode::ServiceUnavailable => "服务不可用".to_string(),
        V4ConnectReturnCode::BadUserNamePassword => "用户名或密码错误".to_string(),
        V4ConnectReturnCode::NotAuthorized => "未授权".to_string(),
    }
}

fn v5_return_code_text(code: &V5ConnectReturnCode) -> String {
    use V5ConnectReturnCode::*;
    match code {
        Success => "成功".to_string(),
        RefusedProtocolVersion | UnsupportedProtocolVersion => {
            "broker 不接受该 MQTT 协议版本".to_string()
        }
        BadClientId | ClientIdentifierNotValid => "Client ID 被拒绝".to_string(),
        ServiceUnavailable | ServerUnavailable => "服务不可用".to_string(),
        BadUserNamePassword => "用户名或密码错误".to_string(),
        NotAuthorized => "未授权".to_string(),
        Banned => "客户端被禁止连接".to_string(),
        ServerBusy => "服务端繁忙".to_string(),
        QuotaExceeded => "超出配额".to_string(),
        PacketTooLarge => "报文过大".to_string(),
        MalformedPacket => "报文格式错误".to_string(),
        ProtocolError => "协议错误".to_string(),
        other => format!("{other:?}"),
    }
}

#[allow(unreachable_patterns)]
fn format_v4_connection_error(error: &V4ConnectionError) -> String {
    match error {
        V4ConnectionError::ConnectionRefused(code) => {
            format!("Broker 拒绝连接：{}", v4_return_code_text(code))
        }
        V4ConnectionError::NetworkTimeout => "连接超时：10 秒内未建立连接".to_string(),
        V4ConnectionError::FlushTimeout => "发送数据超时".to_string(),
        V4ConnectionError::Io(io) => io_error_text(io),
        V4ConnectionError::Tls(tls) => format!("TLS 握手失败：{tls}"),
        V4ConnectionError::MqttState(state) => format!("MQTT 状态错误：{state}"),
        V4ConnectionError::NotConnAck(_) => {
            "Broker 返回了非预期的首个报文（应为 CONNACK）".to_string()
        }
        V4ConnectionError::RequestsDone => "连接已关闭".to_string(),
        other => format!("连接失败：{other}"),
    }
}

#[allow(unreachable_patterns)]
fn format_v5_connection_error(error: &V5ConnectionError) -> String {
    match error {
        V5ConnectionError::ConnectionRefused(code) => {
            format!("Broker 拒绝连接：{}", v5_return_code_text(code))
        }
        V5ConnectionError::Timeout(_) => "连接超时：10 秒内未建立连接".to_string(),
        V5ConnectionError::Io(io) => io_error_text(io),
        V5ConnectionError::Tls(tls) => format!("TLS 握手失败：{tls}"),
        V5ConnectionError::MqttState(state) => format!("MQTT 状态错误：{state}"),
        V5ConnectionError::NotConnAck(_) => {
            "Broker 返回了非预期的首个报文（应为 CONNACK）".to_string()
        }
        V5ConnectionError::RequestsDone => "连接已关闭".to_string(),
        other => format!("连接失败：{other}"),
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
    mut control_rx: UnboundedReceiver<ControlMessage>,
    start_rx: oneshot::Receiver<()>,
) {
    // Wait until AppState has registered this worker's handle (avoids the
    // "worker exited before its handle was inserted" race).
    let _ = start_rx.await;

    let mut exit_error: Option<String> = None;
    let mut backoff_ms: u64 = INITIAL_BACKOFF_MS;

    'worker: loop {
        let failure = match spawn_session(&config, password.as_deref()) {
            Ok(mut session) => {
                match run_session(
                    &state,
                    &connection_id,
                    generation,
                    &mut session,
                    &mut control_rx,
                    &mut backoff_ms,
                )
                .await
                {
                    SessionEnd::Stopped | SessionEnd::Stale => break 'worker,
                    SessionEnd::Failed(error) => Some(error),
                }
            }
            // Building the session failed (e.g. TLS trust store unreadable).
            Err(error) => Some(error),
        };

        let Some(error) = failure else {
            break 'worker;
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
        if !wait_backoff(&mut control_rx, delay_ms).await {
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
async fn wait_backoff(control_rx: &mut UnboundedReceiver<ControlMessage>, delay_ms: u64) -> bool {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(delay_ms);
    loop {
        tokio::select! {
            _ = tokio::time::sleep_until(deadline) => return true,
            control = control_rx.recv() => match control {
                Some(ControlMessage::Stop) | None => return false,
                Some(ControlMessage::SubscriptionsChanged) => continue,
            }
        }
    }
}

async fn run_session(
    state: &AppState,
    connection_id: &str,
    generation: u64,
    session: &mut Session,
    control_rx: &mut UnboundedReceiver<ControlMessage>,
    backoff_ms: &mut u64,
) -> SessionEnd {
    let Session { client, events, .. } = session;

    let mut connected = false;
    // Last requested QoS per filter. Updated when a SUBSCRIBE is enqueued and
    // rolled back when the broker rejects it via SUBACK.
    let mut sent: HashMap<String, u8> = HashMap::new();
    // Filters of SUBSCRIBE requests enqueued but not yet emitted as outgoing
    // packets, in request order. `Outgoing::Subscribe(pkid)` carries only the
    // packet id (not the filters), so we align the two FIFO streams.
    let mut pending_subscribe_groups: VecDeque<(String, u8)> = VecDeque::new();
    // pkid -> requested filters, filled when `Outgoing::Subscribe(pkid)` shows up.
    let mut pending_subacks: HashMap<u16, Vec<(String, u8)>> = HashMap::new();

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
                            &mut sent,
                            &mut pending_subscribe_groups,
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
            message = events.recv() => match message {
                Some(Ok(NetEvent::ConnAck)) => {
                    let Some(subscriptions) = state.on_connected(connection_id, generation) else {
                        return SessionEnd::Stale;
                    };
                    connected = true;
                    *backoff_ms = INITIAL_BACKOFF_MS;
                    sent.clear();
                    pending_subscribe_groups.clear();
                    pending_subacks.clear();
                    // Every CONNACK (initial connect and each reconnect)
                    // re-subscribes the full saved subscription list.
                    for subscription in &subscriptions {
                        request_subscribe(
                            state,
                            client,
                            connection_id,
                            generation,
                            &mut sent,
                            &mut pending_subscribe_groups,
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
                    if let Some(group) = pending_subscribe_groups.pop_front() {
                        pending_subacks.insert(pkid, vec![group]);
                    }
                }
                Some(Ok(NetEvent::SubAck { pkid, codes, reason })) => {
                    handle_suback(
                        state,
                        connection_id,
                        generation,
                        &mut pending_subacks,
                        &mut sent,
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
                    return SessionEnd::Failed("网络事件任务意外结束".to_string());
                }
            },
        }
    }
}

/// Enqueue one SUBSCRIBE (one filter per packet so SUBACK codes map 1:1) and
/// remember it as "requested". Returns whether it was enqueued.
#[allow(clippy::too_many_arguments)]
async fn request_subscribe(
    state: &AppState,
    client: &NetClient,
    connection_id: &str,
    generation: u64,
    sent: &mut HashMap<String, u8>,
    pending_subscribe_groups: &mut VecDeque<(String, u8)>,
    filter: &str,
    qos: u8,
) -> bool {
    match client.subscribe(filter, qos).await {
        Ok(()) => {
            sent.insert(filter.to_string(), qos);
            pending_subscribe_groups.push_back((filter.to_string(), qos));
            true
        }
        Err(error) => {
            state.emit_subscription_error(
                connection_id,
                generation,
                filter,
                &format!("发送订阅请求失败：{error}"),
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
    sent: &mut HashMap<String, u8>,
    pending_subscribe_groups: &mut VecDeque<(String, u8)>,
    desired: &[Subscription],
) {
    let desired_qos: HashMap<&str, u8> = desired
        .iter()
        .map(|subscription| (subscription.filter.as_str(), subscription.qos))
        .collect();

    let mut removals: Vec<String> = sent
        .keys()
        .filter(|filter| !desired_qos.contains_key(filter.as_str()))
        .cloned()
        .collect();
    removals.sort();

    for filter in removals {
        match client.unsubscribe(&filter).await {
            Ok(()) => {
                sent.remove(&filter);
            }
            Err(error) => {
                state.emit_subscription_error(
                    connection_id,
                    generation,
                    &filter,
                    &format!("发送取消订阅请求失败：{error}"),
                );
                sent.remove(&filter);
            }
        }
    }

    for subscription in desired {
        if sent.get(&subscription.filter) != Some(&subscription.qos) {
            request_subscribe(
                state,
                client,
                connection_id,
                generation,
                sent,
                pending_subscribe_groups,
                &subscription.filter,
                subscription.qos,
            )
            .await;
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_suback(
    state: &AppState,
    connection_id: &str,
    generation: u64,
    pending_subacks: &mut HashMap<u16, Vec<(String, u8)>>,
    sent: &mut HashMap<String, u8>,
    pkid: u16,
    codes: &[SubAckCode],
    reason: Option<&str>,
) {
    let Some(group) = pending_subacks.remove(&pkid) else {
        return;
    };
    for (index, (filter, requested_qos)) in group.iter().enumerate() {
        match codes.get(index) {
            Some(SubAckCode::Success) => {}
            Some(SubAckCode::Failure(message)) => {
                let mut full = message.clone();
                if let Some(reason) = reason {
                    if !reason.is_empty() {
                        full = format!("{full}（Broker 说明：{reason}）");
                    }
                }
                state.emit_subscription_error(connection_id, generation, filter, &full);
                // Do not silently treat a rejected subscription as in effect.
                if sent.get(filter) == Some(requested_qos) {
                    sent.remove(filter);
                }
            }
            None => {
                state.emit_subscription_error(
                    connection_id,
                    generation,
                    filter,
                    "Broker 的 SUBACK 返回码数量少于订阅数，无法确认该订阅结果",
                );
                if sent.get(filter) == Some(requested_qos) {
                    sent.remove(filter);
                }
            }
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
}
