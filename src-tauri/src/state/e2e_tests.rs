//! Real end-to-end tests for the connection supervisor.
//!
//! * Mosquitto-backed tests use the locally installed `mosquitto` /
//!   `mosquitto_pub` on ephemeral loopback ports (never a fixed port). If the
//!   binaries are not installed the test prints a notice and returns.
//! * A scripted in-process MQTT 3.1.1 broker covers the SUBACK failure path
//!   (mosquitto always grants subscriptions and only filters delivery, so it
//!   cannot produce a failing SUBACK) and asserts the exact wire-level
//!   SUBSCRIBE / UNSUBSCRIBE packets sent for live subscription edits.

use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::TcpListener as TokioTcpListener;
use tokio::task::JoinHandle;

use super::*;
use crate::models::{MqttVersion, ProcessingStatus, SubscriptionInput};
use crate::mqtt::INITIAL_BACKOFF_MS;
use crate::test_utils::{
    edit_input, free_port, input, make_state, start_flusher, wait_messages, wait_status,
    wait_status_since, wait_until, TempDir,
};

// ---------------------------------------------------------------------------
// Mosquitto process helpers
// ---------------------------------------------------------------------------

fn mosquitto_available() -> bool {
    Command::new("mosquitto")
        .arg("-h")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .is_ok()
}

struct Broker {
    child: Child,
    port: u16,
    log_path: PathBuf,
    _dir: TempDir,
}

impl Broker {
    fn start(port: u16, label: &str) -> Broker {
        let dir = TempDir::new(label);
        let conf_path = dir.path().join("mosquitto.conf");
        let log_path = dir.path().join("mosquitto.log");
        let conf = format!(
            "listener {port} 127.0.0.1\nallow_anonymous true\npersistence false\nlog_dest file {}\n",
            log_path.display()
        );
        std::fs::write(&conf_path, conf).unwrap();
        let log = std::fs::File::create(&log_path).unwrap();
        let log_err = log.try_clone().unwrap();
        let child = Command::new("mosquitto")
            .arg("-c")
            .arg(&conf_path)
            .stdout(Stdio::from(log))
            .stderr(Stdio::from(log_err))
            .spawn()
            .expect("spawn mosquitto");
        let mut broker = Broker {
            child,
            port,
            log_path,
            _dir: dir,
        };
        broker.wait_ready(Duration::from_secs(6));
        broker
    }

    fn wait_ready(&mut self, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        loop {
            if let Ok(Some(status)) = self.child.try_wait() {
                let log = std::fs::read_to_string(&self.log_path).unwrap_or_default();
                panic!("mosquitto exited early ({status}):\n{log}");
            }
            let addr = SocketAddr::from(([127, 0, 0, 1], self.port));
            if TcpStream::connect_timeout(&addr, Duration::from_millis(100)).is_ok() {
                return;
            }
            if Instant::now() >= deadline {
                let log = std::fs::read_to_string(&self.log_path).unwrap_or_default();
                panic!("mosquitto not ready on port {}:\n{log}", self.port);
            }
            std::thread::sleep(Duration::from_millis(30));
        }
    }

    fn kill(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for Broker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

async fn wait_port_closed(port: u16) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    loop {
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        if TcpStream::connect_timeout(&addr, Duration::from_millis(50)).is_err() {
            return;
        }
        if tokio::time::Instant::now() >= deadline {
            panic!("port {port} did not close in time");
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

fn publish(port: u16, topic: &str, payload: &str, qos: u8, retain: bool) {
    let mut command = Command::new("mosquitto_pub");
    command.args([
        "-p",
        &port.to_string(),
        "-t",
        topic,
        "-m",
        payload,
        "-q",
        &qos.to_string(),
    ]);
    if retain {
        command.arg("-r");
    }
    let output = command.output().expect("spawn mosquitto_pub");
    assert!(
        output.status.success(),
        "mosquitto_pub failed: {}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

// ---------------------------------------------------------------------------
// E2E 1: mosquitto — MQTT 3.1.1 + MQTT 5, subscriptions, retained, QoS
// ---------------------------------------------------------------------------

#[tokio::test]
async fn mosquitto_v4_and_v5_connections_receive_subscribed_messages() {
    if !mosquitto_available() {
        eprintln!("skipping mosquitto E2E: mosquitto not installed");
        return;
    }
    let port = free_port();
    let mut broker = Broker::start(port, "e2e-basic-broker");
    let (_dir, state, _store, sink) = make_state("e2e-basic-state");
    let flusher = start_flusher(&state);

    // Retained messages published before subscribing: delivered on subscribe
    // with retain=true.
    publish(port, "retain/info", "retained-value", 0, true);
    publish(port, "v5/info", "five", 0, true);

    let mut v4 = input("E2E 3.1.1");
    v4.port = port as i64;
    v4.client_id = format!("mw-e2e-v4-{}", uuid::Uuid::new_v4().simple());
    v4.subscriptions = vec![
        SubscriptionInput {
            filter: "retain/#".to_string(),
            qos: 0,
        },
        SubscriptionInput {
            filter: "factory/+/state".to_string(),
            qos: 1,
        },
        SubscriptionInput {
            filter: "alarm/#".to_string(),
            qos: 0,
        },
    ];
    let mut v5 = input("E2E 5");
    v5.port = port as i64;
    v5.mqtt_version = MqttVersion::V5;
    v5.client_id = format!("mw-e2e-v5-{}", uuid::Uuid::new_v4().simple());
    v5.subscriptions = vec![
        SubscriptionInput {
            filter: "v5/#".to_string(),
            qos: 0,
        },
        SubscriptionInput {
            filter: "factory/+/state".to_string(),
            qos: 1,
        },
    ];

    let rec4 = state.save_connection(v4).await.unwrap();
    let rec5 = state.save_connection(v5).await.unwrap();
    let id4 = rec4.config.id.clone();
    let id5 = rec5.config.id.clone();

    state.connect(&id4).await.unwrap();
    state.connect(&id5).await.unwrap();
    wait_status(
        &sink,
        &id4,
        |status| status.status == ConnectionStatus::Connected,
        Duration::from_secs(8),
    )
    .await;
    wait_status(
        &sink,
        &id5,
        |status| status.status == ConnectionStatus::Connected,
        Duration::from_secs(8),
    )
    .await;

    // Retained delivery proves SUBSCRIBE reached the broker for both versions.
    let v4_initial = wait_messages(&state, &id4, 1, Duration::from_secs(5)).await;
    let retained = v4_initial
        .iter()
        .find(|m| m.topic == "retain/info")
        .expect("retained message delivered to v4");
    assert!(retained.retain, "retained delivery must have retain=true");
    assert_eq!(
        STANDARD.decode(&retained.payload_base64).unwrap(),
        b"retained-value"
    );
    let v5_initial = wait_messages(&state, &id5, 1, Duration::from_secs(5)).await;
    let five = v5_initial
        .iter()
        .find(|m| m.topic == "v5/info")
        .expect("retained message delivered to v5");
    assert!(five.retain);

    // Let the other subscriptions complete their SUBACK round-trips.
    tokio::time::sleep(Duration::from_millis(300)).await;

    publish(
        port,
        "factory/l1/state",
        "{\"temp\":21,\"unit\":\"℃\"}",
        1,
        false,
    );
    publish(port, "alarm/fire", "smoke!", 0, false);
    publish(port, "other/unrelated", "ignored", 0, false);

    wait_messages(&state, &id4, 3, Duration::from_secs(5)).await;
    wait_messages(&state, &id5, 2, Duration::from_secs(5)).await;
    tokio::time::sleep(Duration::from_millis(300)).await;

    let v4_messages = state.get_messages(Some(&id4)).unwrap();
    let v5_messages = state.get_messages(Some(&id5)).unwrap();
    assert_eq!(
        v4_messages.len(),
        3,
        "v4 topics: {:?}",
        v4_messages.iter().map(|m| &m.topic).collect::<Vec<_>>()
    );
    assert_eq!(
        v5_messages.len(),
        2,
        "v5 topics: {:?}",
        v5_messages.iter().map(|m| &m.topic).collect::<Vec<_>>()
    );

    for messages in [&v4_messages, &v5_messages] {
        let state_message = messages
            .iter()
            .find(|m| m.topic == "factory/l1/state")
            .expect("factory state message");
        assert_eq!(state_message.qos, 1);
        assert!(!state_message.retain);
        assert_eq!(
            STANDARD.decode(&state_message.payload_base64).unwrap(),
            "{\"temp\":21,\"unit\":\"℃\"}".as_bytes()
        );
        assert_eq!(
            state_message.payload_bytes,
            "{\"temp\":21,\"unit\":\"℃\"}".len()
        );
        assert_eq!(state_message.processing_status, ProcessingStatus::Original);
        assert!(state_message.category_ids.is_empty());
        assert!(
            !messages.iter().any(|m| m.topic == "other/unrelated"),
            "non-matching topic must not be delivered"
        );
        assert!(sink
            .subscription_errors()
            .iter()
            .all(|(cid, _, _)| cid != &id4 && cid != &id5));
    }
    let alarm = v4_messages
        .iter()
        .find(|m| m.topic == "alarm/fire")
        .expect("alarm message");
    assert_eq!(alarm.qos, 0);
    assert_eq!(STANDARD.decode(&alarm.payload_base64).unwrap(), b"smoke!");

    // message-batch events were produced and contain the messages (80ms flusher
    // is driven at 20ms here for fast tests; the batch shape is what matters).
    let batches = sink.batches();
    assert!(!batches.is_empty());
    let batched: Vec<&MessageDto> = batches.iter().flatten().collect();
    assert!(batched.iter().any(|m| m.topic == "factory/l1/state"));
    assert!(batched.iter().any(|m| m.topic == "alarm/fire"));
    let batched_ids: std::collections::HashSet<u64> = batched.iter().map(|m| m.id).collect();
    for message in v4_messages.iter().chain(v5_messages.iter()) {
        assert!(
            batched_ids.contains(&message.id),
            "message {} missing from message-batch events",
            message.id
        );
    }

    // get_messages(None) is globally ascending by id.
    let all = state.get_messages(None).unwrap();
    assert!(all.windows(2).all(|pair| pair[0].id < pair[1].id));
    assert_eq!(all.len(), 5);

    state.disconnect(&id4).await.unwrap();
    state.disconnect(&id5).await.unwrap();
    wait_status(
        &sink,
        &id4,
        |status| status.status == ConnectionStatus::Disconnected,
        Duration::from_secs(2),
    )
    .await;
    wait_status(
        &sink,
        &id5,
        |status| status.status == ConnectionStatus::Disconnected,
        Duration::from_secs(2),
    )
    .await;
    flusher.abort();
    broker.kill();
}

// ---------------------------------------------------------------------------
// E2E 2: mosquitto — reconnect/resubscribe, backoff reset, manual disconnect
// ---------------------------------------------------------------------------

#[tokio::test]
async fn mosquitto_reconnect_resubscribes_resets_backoff_and_manual_disconnect_stops() {
    if !mosquitto_available() {
        eprintln!("skipping mosquitto E2E: mosquitto not installed");
        return;
    }
    let port = free_port();
    let mut broker = Broker::start(port, "e2e-reconnect-broker-1");
    let (_dir, state, _store, sink) = make_state("e2e-reconnect-state");
    let flusher = start_flusher(&state);

    let mut a = input("自动重连");
    a.port = port as i64;
    a.client_id = format!("mw-e2e-ra-{}", uuid::Uuid::new_v4().simple());
    a.auto_reconnect = true;
    a.subscriptions = vec![SubscriptionInput {
        filter: "reconnect/#".to_string(),
        qos: 0,
    }];
    let mut b = input("不重连");
    b.port = port as i64;
    b.client_id = format!("mw-e2e-rb-{}", uuid::Uuid::new_v4().simple());
    b.auto_reconnect = false;
    b.subscriptions = vec![SubscriptionInput {
        filter: "reconnect/#".to_string(),
        qos: 0,
    }];
    let rec_a = state.save_connection(a).await.unwrap();
    let rec_b = state.save_connection(b).await.unwrap();
    let id_a = rec_a.config.id.clone();
    let id_b = rec_b.config.id.clone();

    state.connect(&id_a).await.unwrap();
    state.connect(&id_b).await.unwrap();
    wait_status(
        &sink,
        &id_a,
        |status| status.status == ConnectionStatus::Connected,
        Duration::from_secs(8),
    )
    .await;
    wait_status(
        &sink,
        &id_b,
        |status| status.status == ConnectionStatus::Connected,
        Duration::from_secs(8),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(350)).await;

    publish(port, "reconnect/one", "one", 0, false);
    wait_messages(&state, &id_a, 1, Duration::from_secs(4)).await;
    wait_messages(&state, &id_b, 1, Duration::from_secs(4)).await;

    // Kill the broker: A (autoReconnect) goes to reconnecting with 1s backoff;
    // B (no autoReconnect) ends disconnected with an error.
    broker.kill();
    let status_b = wait_status(
        &sink,
        &id_b,
        |status| status.status == ConnectionStatus::Disconnected && status.error.is_some(),
        Duration::from_secs(5),
    )
    .await;
    assert!(
        !status_b.error.as_deref().unwrap_or("").is_empty(),
        "B should report why it disconnected"
    );
    assert!(status_b.retry_in_ms.is_none());
    let status_a = wait_status(
        &sink,
        &id_a,
        |status| {
            status.status == ConnectionStatus::Reconnecting
                && status.retry_in_ms == Some(INITIAL_BACKOFF_MS)
        },
        Duration::from_secs(5),
    )
    .await;
    assert!(!status_a.error.as_deref().unwrap_or("").is_empty());
    assert_eq!(
        state.lock_core().workers.len(),
        1,
        "only A's worker should remain"
    );
    // B's connection is now editable since its worker exited.
    let b_record = state
        .get_bootstrap()
        .unwrap()
        .connections
        .into_iter()
        .find(|record| record.config.id == id_b)
        .unwrap();
    let mut edit_b = edit_input(&b_record);
    edit_b.name = "不重连（已断开）".to_string();
    state.save_connection(edit_b).await.unwrap();

    // Restart the broker on the same port: A reconnects after the 1s backoff
    // and re-subscribes all saved filters. Look only at newly appended statuses
    // so the earlier "connected" event cannot satisfy the wait.
    wait_port_closed(port).await;
    let before_restart = sink.statuses().len();
    let mut broker2 = Broker::start(port, "e2e-reconnect-broker-2");
    wait_status_since(
        &sink,
        &id_a,
        before_restart,
        |status| status.status == ConnectionStatus::Connected,
        Duration::from_secs(10),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    publish(port, "reconnect/two", "two", 0, false);
    let messages_a = wait_messages(&state, &id_a, 2, Duration::from_secs(5)).await;
    assert_eq!(
        messages_a
            .iter()
            .filter(|m| m.topic == "reconnect/two")
            .count(),
        1,
        "subscription must be restored after reconnect"
    );
    let messages_b = state.get_messages(Some(&id_b)).unwrap();
    assert_eq!(
        messages_b.len(),
        1,
        "B must not reconnect (no new messages)"
    );

    // Kill again: backoff was reset on successful connect, so the next
    // reconnect delay is 1 second again (not 2s). Only a status appended after
    // this point counts (the first reconnect also used 1s).
    let before_second_kill = sink.statuses().len();
    broker2.kill();
    wait_status_since(
        &sink,
        &id_a,
        before_second_kill,
        |status| {
            status.status == ConnectionStatus::Reconnecting
                && status.retry_in_ms == Some(INITIAL_BACKOFF_MS)
        },
        Duration::from_secs(5),
    )
    .await;

    // Manual disconnect stops the loop even if the broker comes back.
    state.disconnect(&id_a).await.unwrap();
    let count_after_disconnect = sink.statuses().len();
    let last = sink.last_status().unwrap();
    assert_eq!(last.connection_id, id_a);
    assert_eq!(last.status, ConnectionStatus::Disconnected);
    assert!(last.error.is_none());
    assert!(last.retry_in_ms.is_none());

    wait_port_closed(port).await;
    let _broker3 = Broker::start(port, "e2e-reconnect-broker-3");
    tokio::time::sleep(Duration::from_millis(1_800)).await;
    assert_eq!(
        sink.statuses().len(),
        count_after_disconnect,
        "worker kept reconnecting after manual disconnect: {:?}",
        sink.statuses()
    );
    assert!(state.lock_core().workers.is_empty());
    assert_eq!(state.get_messages(Some(&id_a)).unwrap().len(), 2);

    flusher.abort();
}

// ---------------------------------------------------------------------------
// Scripted MQTT 3.1.1 broker (SUBACK failure + wire-level subscription diff)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
struct BrokerLog {
    connects: usize,
    subscribes: Vec<Vec<(String, u8)>>,
    unsubscribes: Vec<Vec<String>>,
}

struct ScriptedBroker {
    port: u16,
    log: Arc<Mutex<BrokerLog>>,
    writer: Arc<tokio::sync::Mutex<Option<OwnedWriteHalf>>>,
    task: JoinHandle<()>,
}

impl Drop for ScriptedBroker {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl ScriptedBroker {
    async fn start(denied: &[&str]) -> ScriptedBroker {
        let listener = TokioTcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let log = Arc::new(Mutex::new(BrokerLog::default()));
        let writer: Arc<tokio::sync::Mutex<Option<OwnedWriteHalf>>> =
            Arc::new(tokio::sync::Mutex::new(None));
        let denied: Vec<String> = denied.iter().map(|value| value.to_string()).collect();
        let task_log = log.clone();
        let task_writer = writer.clone();
        let task = tokio::spawn(async move {
            let Ok((stream, _peer)) = listener.accept().await else {
                return;
            };
            let (mut reader, write_half) = stream.into_split();
            *task_writer.lock().await = Some(write_half);
            loop {
                let Ok((packet_type, payload)) = read_mqtt_packet(&mut reader).await else {
                    break;
                };
                match packet_type {
                    // CONNECT -> CONNACK (session present = 0, return code = 0)
                    1 => {
                        task_log.lock().unwrap().connects += 1;
                        write_raw(&task_writer, &[0x20, 0x02, 0x00, 0x00]).await;
                    }
                    // SUBSCRIBE -> per-filter SUBACK; denied filters get 0x80.
                    8 => {
                        let (pkid, filters) = parse_subscribe(&payload);
                        task_log.lock().unwrap().subscribes.push(filters.clone());
                        let mut body = pkid.to_be_bytes().to_vec();
                        for (filter, _qos) in &filters {
                            if denied.iter().any(|value| value == filter) {
                                body.push(0x80);
                            } else {
                                body.push(0x00);
                            }
                        }
                        let mut packet = vec![0x90, body.len() as u8];
                        packet.extend_from_slice(&body);
                        write_raw(&task_writer, &packet).await;
                    }
                    // UNSUBSCRIBE -> UNSUBACK
                    10 => {
                        let (pkid, filters) = parse_unsubscribe(&payload);
                        task_log.lock().unwrap().unsubscribes.push(filters);
                        let mut packet = vec![0xB0, 0x02];
                        packet.extend_from_slice(&pkid.to_be_bytes());
                        write_raw(&task_writer, &packet).await;
                    }
                    // PINGREQ -> PINGRESP
                    12 => {
                        write_raw(&task_writer, &[0xD0, 0x00]).await;
                    }
                    // DISCONNECT
                    14 => break,
                    _ => {}
                }
            }
            *task_writer.lock().await = None;
        });
        ScriptedBroker {
            port,
            log,
            writer,
            task,
        }
    }

    fn log(&self) -> BrokerLog {
        self.log.lock().unwrap().clone()
    }

    /// Push a QoS 0 PUBLISH from the broker to the connected client.
    async fn publish(&self, topic: &str, payload: &[u8]) -> bool {
        let mut guard = self.writer.lock().await;
        let Some(writer) = guard.as_mut() else {
            return false;
        };
        let mut body = Vec::new();
        body.extend_from_slice(&(topic.len() as u16).to_be_bytes());
        body.extend_from_slice(topic.as_bytes());
        body.extend_from_slice(payload);
        let mut packet = vec![0x30];
        encode_remaining_length(body.len(), &mut packet);
        packet.extend_from_slice(&body);
        writer.write_all(&packet).await.is_ok()
    }
}

async fn write_raw(writer: &Arc<tokio::sync::Mutex<Option<OwnedWriteHalf>>>, bytes: &[u8]) -> bool {
    let mut guard = writer.lock().await;
    match guard.as_mut() {
        Some(writer) => writer.write_all(bytes).await.is_ok(),
        None => false,
    }
}

async fn read_mqtt_packet(reader: &mut OwnedReadHalf) -> std::io::Result<(u8, Vec<u8>)> {
    let mut first = [0u8; 1];
    reader.read_exact(&mut first).await?;
    let packet_type = first[0] >> 4;
    let mut length = 0usize;
    let mut multiplier = 1usize;
    loop {
        let mut byte = [0u8; 1];
        reader.read_exact(&mut byte).await?;
        length += ((byte[0] & 0x7F) as usize) * multiplier;
        if byte[0] & 0x80 == 0 {
            break;
        }
        multiplier *= 128;
        if multiplier > 128 * 128 * 128 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "remaining length too large",
            ));
        }
    }
    let mut payload = vec![0u8; length];
    reader.read_exact(&mut payload).await?;
    Ok((packet_type, payload))
}

fn parse_subscribe(payload: &[u8]) -> (u16, Vec<(String, u8)>) {
    let pkid = u16::from_be_bytes([payload[0], payload[1]]);
    let mut index = 2usize;
    let mut filters = Vec::new();
    while index + 2 <= payload.len() {
        let length = u16::from_be_bytes([payload[index], payload[index + 1]]) as usize;
        index += 2;
        let filter = String::from_utf8_lossy(&payload[index..index + length]).into_owned();
        index += length;
        let qos = payload[index];
        index += 1;
        filters.push((filter, qos));
    }
    (pkid, filters)
}

fn parse_unsubscribe(payload: &[u8]) -> (u16, Vec<String>) {
    let pkid = u16::from_be_bytes([payload[0], payload[1]]);
    let mut index = 2usize;
    let mut filters = Vec::new();
    while index + 2 <= payload.len() {
        let length = u16::from_be_bytes([payload[index], payload[index + 1]]) as usize;
        index += 2;
        let filter = String::from_utf8_lossy(&payload[index..index + length]).into_owned();
        index += length;
        filters.push(filter);
    }
    (pkid, filters)
}

fn encode_remaining_length(mut length: usize, out: &mut Vec<u8>) {
    loop {
        let mut byte = (length % 128) as u8;
        length /= 128;
        if length > 0 {
            byte |= 0x80;
        }
        out.push(byte);
        if length == 0 {
            break;
        }
    }
}

// ---------------------------------------------------------------------------
// E2E 3: SUBACK failure -> subscription-error; live subscription edits
// ---------------------------------------------------------------------------

#[tokio::test]
async fn suback_failure_is_reported_and_live_subscription_edits_reach_the_broker() {
    let broker = ScriptedBroker::start(&["denied/#"]).await;
    let (_dir, state, _store, sink) = make_state("e2e-scripted-suback");
    let flusher = start_flusher(&state);

    let mut request = input("脚本 broker");
    request.port = broker.port as i64;
    request.client_id = "mw-e2e-scripted".to_string();
    request.subscriptions = vec![
        SubscriptionInput {
            filter: "allowed/#".to_string(),
            qos: 0,
        },
        SubscriptionInput {
            filter: "removable/#".to_string(),
            qos: 0,
        },
        SubscriptionInput {
            filter: "denied/#".to_string(),
            qos: 0,
        },
    ];
    let record = state.save_connection(request).await.unwrap();
    let id = record.config.id.clone();

    state.connect(&id).await.unwrap();
    wait_status(
        &sink,
        &id,
        |status| status.status == ConnectionStatus::Connected,
        Duration::from_secs(5),
    )
    .await;

    // Wait until all three SUBSCRIBE packets were received by the scripted
    // broker and the failing SUBACK arrived.
    wait_until(
        || {
            let subscribes: usize = broker.log().subscribes.iter().map(Vec::len).sum();
            subscribes >= 3 && !sink.subscription_errors().is_empty()
        },
        Duration::from_secs(5),
        "3 SUBSCRIBE packets and one subscription-error",
    )
    .await;
    // Give a moment for any further SUBACKs (there should be no extra errors).
    tokio::time::sleep(Duration::from_millis(150)).await;

    let errors = sink.subscription_errors();
    assert_eq!(errors.len(), 1, "only denied/# should fail: {errors:?}");
    assert_eq!(errors[0].0, id);
    assert_eq!(
        errors[0].1, "denied/#",
        "SUBACK failure must be attributed to the right filter"
    );
    assert!(errors[0].2.contains("Broker 拒绝订阅"), "{}", errors[0].2);

    // Delivery on a granted subscription works; a message on the denied topic
    // is not sent by the broker (the filter is not subscribed).
    assert!(broker.publish("allowed/hello", b"world").await);
    let messages = wait_messages(&state, &id, 1, Duration::from_secs(3)).await;
    assert_eq!(messages[0].topic, "allowed/hello");
    assert_eq!(
        STANDARD.decode(&messages[0].payload_base64).unwrap(),
        b"world"
    );

    // Live edit: remove removable/#, change allowed/# QoS 0 -> 1, add added/#.
    // Each must hit the broker immediately (no reconnect).
    let live = state.get_bootstrap().unwrap().connections[0].clone();
    let mut edit = edit_input(&live);
    edit.subscriptions = vec![
        SubscriptionInput {
            filter: "allowed/#".to_string(),
            qos: 1,
        },
        SubscriptionInput {
            filter: "added/#".to_string(),
            qos: 0,
        },
    ];
    state.save_connection(edit).await.unwrap();

    wait_until(
        || {
            let log = broker.log();
            let resubscribed = log
                .subscribes
                .iter()
                .flatten()
                .any(|(filter, qos)| filter == "allowed/#" && *qos == 1);
            let added = log
                .subscribes
                .iter()
                .flatten()
                .any(|(filter, _)| filter == "added/#");
            let removed = log
                .unsubscribes
                .iter()
                .flatten()
                .any(|filter| filter == "removable/#");
            resubscribed && added && removed
        },
        Duration::from_secs(4),
        "UNSUBSCRIBE removable/#, SUBSCRIBE added/# and re-SUBSCRIBE allowed/# with QoS 1",
    )
    .await;
    let log = broker.log();
    assert!(
        !log.unsubscribes
            .iter()
            .flatten()
            .any(|filter| filter == "denied/#"),
        "the rejected filter was never granted, so there is nothing to unsubscribe"
    );
    assert_eq!(log.connects, 1, "subscription edits must not reconnect");

    // Newly added subscription receives messages; the existing one still does.
    assert!(broker.publish("added/hello", b"added").await);
    assert!(broker.publish("allowed/again", b"again").await);
    let messages = wait_messages(&state, &id, 3, Duration::from_secs(3)).await;
    assert_eq!(
        messages
            .iter()
            .map(|m| m.topic.as_str())
            .collect::<Vec<_>>(),
        vec!["allowed/hello", "added/hello", "allowed/again"]
    );
    let batched: Vec<MessageDto> = sink.batches().into_iter().flatten().collect();
    assert_eq!(batched.len(), 3);

    state.disconnect(&id).await.unwrap();
    wait_status(
        &sink,
        &id,
        |status| status.status == ConnectionStatus::Disconnected,
        Duration::from_secs(2),
    )
    .await;
    flusher.abort();
}

// ---------------------------------------------------------------------------
// E2E 4: mosquitto — AppState::publish_message over MQTT 3.1.1 and MQTT 5
// ---------------------------------------------------------------------------

#[tokio::test]
async fn mosquitto_publish_message_reaches_subscribers_with_exact_bytes_qos_and_retain() {
    if !mosquitto_available() {
        eprintln!("skipping mosquitto E2E: mosquitto not installed");
        return;
    }
    let port = free_port();
    let mut broker = Broker::start(port, "e2e-publish-broker");
    let (_dir, state, _store, sink) = make_state("e2e-publish-state");
    let flusher = start_flusher(&state);

    let mut receiver = input("E2E 发布接收者");
    receiver.port = port as i64;
    receiver.client_id = format!("mw-e2e-pub-rx-{}", uuid::Uuid::new_v4().simple());
    receiver.subscriptions = vec![SubscriptionInput {
        filter: "publish/#".to_string(),
        qos: 2,
    }];

    let mut v4_publisher = input("E2E 发布 3.1.1");
    v4_publisher.port = port as i64;
    v4_publisher.client_id = format!("mw-e2e-pub-v4-{}", uuid::Uuid::new_v4().simple());
    v4_publisher.subscriptions = Vec::new();

    let mut v5_publisher = input("E2E 发布 5");
    v5_publisher.port = port as i64;
    v5_publisher.mqtt_version = MqttVersion::V5;
    v5_publisher.client_id = format!("mw-e2e-pub-v5-{}", uuid::Uuid::new_v4().simple());
    v5_publisher.subscriptions = Vec::new();

    let receiver_id = state.save_connection(receiver).await.unwrap().config.id;
    let v4_id = state.save_connection(v4_publisher).await.unwrap().config.id;
    let v5_id = state.save_connection(v5_publisher).await.unwrap().config.id;

    for id in [&receiver_id, &v4_id, &v5_id] {
        state.connect(id).await.unwrap();
        wait_status(
            &sink,
            id,
            |status| status.status == ConnectionStatus::Connected,
            Duration::from_secs(8),
        )
        .await;
    }
    // Let the receiver's SUBSCRIBE round-trip finish before publishing.
    tokio::time::sleep(Duration::from_millis(250)).await;

    // MQTT 3.1.1, QoS 1, arbitrary bytes (including NUL / non-UTF-8).
    let binary = vec![0u8, 0xff, b'\r', b'\n', 0x7b, 0x80];
    state
        .publish_message(PublishInput {
            connection_id: v4_id.clone(),
            topic: "publish/v4/binary".to_string(),
            payload_base64: STANDARD.encode(&binary),
            qos: 1,
            retain: false,
        })
        .await
        .unwrap();

    let after_v4 = wait_messages(&state, &receiver_id, 1, Duration::from_secs(5)).await;
    let v4_message = after_v4
        .iter()
        .find(|m| m.topic == "publish/v4/binary")
        .expect("subscriber receives the MQTT 3.1.1 publish");
    assert_eq!(STANDARD.decode(&v4_message.payload_base64).unwrap(), binary);
    assert_eq!(v4_message.payload_bytes, binary.len());
    assert_eq!(v4_message.qos, 1);

    // MQTT 5, QoS 2, retained message. The existing subscriber receives the
    // live publication; a later subscriber receives it as a retained delivery.
    state
        .publish_message(PublishInput {
            connection_id: v5_id.clone(),
            topic: "publish/v5/retained".to_string(),
            payload_base64: STANDARD.encode("held for later"),
            qos: 2,
            retain: true,
        })
        .await
        .unwrap();

    let after_v5 = wait_messages(&state, &receiver_id, 2, Duration::from_secs(5)).await;
    let v5_message = after_v5
        .iter()
        .find(|m| m.topic == "publish/v5/retained")
        .expect("subscriber receives the MQTT 5 publish");
    assert_eq!(
        STANDARD.decode(&v5_message.payload_base64).unwrap(),
        b"held for later"
    );
    assert_eq!(v5_message.qos, 2);

    let mut late_subscriber = input("E2E 发布迟订阅者");
    late_subscriber.port = port as i64;
    late_subscriber.client_id = format!("mw-e2e-pub-late-{}", uuid::Uuid::new_v4().simple());
    late_subscriber.subscriptions = vec![SubscriptionInput {
        filter: "publish/v5/retained".to_string(),
        qos: 1,
    }];
    let late_id = state
        .save_connection(late_subscriber)
        .await
        .unwrap()
        .config
        .id;
    state.connect(&late_id).await.unwrap();
    wait_status(
        &sink,
        &late_id,
        |status| status.status == ConnectionStatus::Connected,
        Duration::from_secs(8),
    )
    .await;
    let retained_delivery = wait_messages(&state, &late_id, 1, Duration::from_secs(5)).await;
    assert_eq!(retained_delivery.len(), 1);
    assert_eq!(retained_delivery[0].topic, "publish/v5/retained");
    assert!(
        retained_delivery[0].retain,
        "a new subscriber must receive the message as retained"
    );
    assert_eq!(
        STANDARD
            .decode(&retained_delivery[0].payload_base64)
            .unwrap(),
        b"held for later"
    );
    assert_eq!(retained_delivery[0].qos, 1);

    // Once disconnected, the same command is rejected instead of queued.
    state.disconnect(&v4_id).await.unwrap();
    wait_status(
        &sink,
        &v4_id,
        |status| status.status == ConnectionStatus::Disconnected,
        Duration::from_secs(2),
    )
    .await;
    let error = state
        .publish_message(PublishInput {
            connection_id: v4_id.clone(),
            topic: "publish/v4/after-disconnect".to_string(),
            payload_base64: STANDARD.encode("must not arrive"),
            qos: 0,
            retain: false,
        })
        .await
        .unwrap_err();
    assert!(error.contains("未连接"), "{error}");

    for id in [&receiver_id, &v5_id, &late_id] {
        state.disconnect(id).await.unwrap();
    }
    flusher.abort();
    broker.kill();
}
