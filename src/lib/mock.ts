/**
 * 仅用于开发期浏览器走查的内存演示后端（`?mock=1`，见 ipc.ts）。
 * 不参与生产构建路径，也不在 Tauri WebView 中启用。
 * 它的存在只是为了在没有 Rust 后端时也能完整点检界面与交互；
 * 真正的数据源、分类匹配、处理链与导出始终由 Rust 后端负责。
 */
import { base64ToBytes } from "./payload";
import { MAX_PUBLISH_PACKET_BYTES, validatePublishTopic } from "./publish";
import { setLanguagePreference, t } from "./i18n";
import {
  DEFAULT_TYPOGRAPHY,
  isMonoFontSize,
  isUiFontSize,
} from "./typography-options";
import type {
  Bootstrap,
  Category,
  CategoryInput,
  ConnectionInput,
  ConnectionRecord,
  ConnectionStatus,
  ConnectionStatusDto,
  ExportRequest,
  MessageDto,
  Preferences,
  ProcessorStep,
  PublishInput,
} from "./types";

type EventHandler = (payload: unknown) => void;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function textBytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function bytesToHexText(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function hexTextToBytes(text: string): Uint8Array | null {
  const cleaned = text.replace(/\s+/g, "").replace(/^0x/i, "");
  if (cleaned.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(cleaned)) return null;
  const out = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function gzipCompress(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function gzipDecompress(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

type ChainResult =
  | { status: "original" }
  | { status: "ok"; processed: Uint8Array }
  | { status: "error"; error: string };

async function runChain(chain: ProcessorStep[], raw: Uint8Array): Promise<ChainResult> {
  if (chain.length === 0) return { status: "original" };
  let data: Uint8Array = raw;
  for (const step of chain) {
    try {
      if (step.kind === "base64") {
        const text = new TextDecoder().decode(data).replace(/\s+/g, "");
        const decoded = base64ToBytes(text);
        if (!decoded) throw new Error(t("不是合法的 Base64 文本"));
        data = decoded;
      } else if (step.kind === "hex") {
        const decoded = hexTextToBytes(new TextDecoder().decode(data));
        if (!decoded) throw new Error(t("HEX 文本包含非法字符或长度为奇数"));
        data = decoded;
      } else {
        data = await gzipDecompress(data);
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return {
        status: "error",
        error:
          step.kind === "gzip"
            ? t("gzip 解压失败：数据不是合法的 gzip 格式或已损坏")
            : t("{kind} 处理失败：{reason}", { kind: step.kind, reason }),
      };
    }
  }
  return { status: "ok", processed: data };
}

/** 将「希望处理后的原始数据」编码成链的输入，供演示数据使用。 */
async function encodeForChain(chain: ProcessorStep[], wanted: Uint8Array): Promise<Uint8Array> {
  let data = wanted;
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const kind = chain[i].kind;
    if (kind === "base64") {
      data = textBytes(bytesToBase64(data));
    } else if (kind === "hex") {
      data = textBytes(bytesToHexText(data));
    } else {
      data = await gzipCompress(data);
    }
  }
  return data;
}

/** 仅 mock 使用的最小 MQTT filter 匹配（真实匹配在 Rust 端）。 */
function mockFilterMatches(filter: string, topic: string): boolean {
  const f = filter.split("/");
  const t = topic.split("/");
  for (let i = 0; i < f.length; i += 1) {
    if (f[i] === "#") return true;
    if (i >= t.length) return false;
    if (f[i] !== "+" && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

function randomInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function pick<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}

function isoLocal(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(
    Math.floor(abs / 60),
  )}:${pad(abs % 60)}`;
}

const MOCK_LOCAL = "conn-local";
const MOCK_LINE = "conn-line";

export class MockBackend {
  private connections: ConnectionRecord[] = [];
  private categories: Category[] = [];
  private preferences: Preferences = {
    messageLimitPerConnection: 20000,
    theme: "system",
    language: "system",
    ...DEFAULT_TYPOGRAPHY,
  };
  private messages: MessageDto[] = [];
  private statuses = new Map<string, ConnectionStatusDto>();
  private listeners = new Map<string, Set<EventHandler>>();
  private passwords = new Map<string, string>();
  private nextMessageId = 1;
  private generators = new Map<string, number>();
  private timers = new Map<string, number[]>();
  private connectSeq = new Map<string, number>();
  private seeded: Promise<void>;

  constructor() {
    // 仅开发走查用：`?mock=1&seed=empty` 以空状态启动，方便检查首次进入引导。
    if (new URLSearchParams(window.location.search).get("seed") === "empty") {
      this.seeded = Promise.resolve();
      return;
    }
    const now = Date.now();
    this.connections = [
      {
        id: MOCK_LOCAL,
        name: "本地开发 Broker",
        host: "127.0.0.1",
        port: 1883,
        tls: false,
        mqttVersion: "3.1.1",
        clientId: "mqtt-watch-3f9a2c1d",
        username: "",
        keepAliveSecs: 60,
        cleanSession: true,
        autoReconnect: true,
        subscriptions: [
          { filter: "factory/+/state", qos: 1 },
          { filter: "factory/+/alarm", qos: 1 },
          { filter: "devices/+/heartbeat", qos: 0 },
          { filter: "telemetry/#", qos: 0 },
          { filter: "logs/#", qos: 0 },
          { filter: "system/#", qos: 0 },
        ],
        processingChain: [],
        hasPassword: false,
      },
      {
        id: MOCK_LINE,
        name: "产线测试 Broker",
        host: "10.20.8.31",
        port: 8883,
        tls: true,
        mqttVersion: "5",
        clientId: "mqtt-watch-a81b04e2",
        username: "watcher",
        keepAliveSecs: 45,
        cleanSession: false,
        autoReconnect: true,
        subscriptions: [
          { filter: "test/#", qos: 1 },
          { filter: "factory/+/alarm", qos: 1 },
          { filter: "factory/+/state", qos: 0 },
        ],
        processingChain: [
          { id: "seed-step-b64", kind: "base64" },
          { id: "seed-step-gzip", kind: "gzip" },
        ],
        hasPassword: true,
      },
      {
        id: "conn-gw",
        name: "边缘网关（实验室）",
        host: "192.168.1.40",
        port: 1883,
        tls: false,
        mqttVersion: "3.1.1",
        clientId: "mqtt-watch-77c0de19",
        username: "",
        keepAliveSecs: 60,
        cleanSession: true,
        autoReconnect: false,
        subscriptions: [
          { filter: "gw/+/telemetry", qos: 0 },
          { filter: "gw/+/status", qos: 1 },
        ],
        processingChain: [{ id: "seed-step-hex", kind: "hex" }],
        hasPassword: false,
      },
    ];
    this.passwords.set(MOCK_LINE, "demo-secret");
    this.categories = [
      { id: "cat-alarm", name: "告警", color: "#e11d48", filters: ["factory/+/alarm", "devices/+/alarm"] },
      { id: "cat-state", name: "状态", color: "#0d9488", filters: ["factory/#"] },
      { id: "cat-heartbeat", name: "设备心跳", color: "#2563eb", filters: ["devices/+/heartbeat"] },
      { id: "cat-telemetry", name: "遥测数据", color: "#7c3aed", filters: ["telemetry/#", "gw/+/telemetry"] },
      { id: "cat-log", name: "运行日志", color: "#d97706", filters: ["logs/#"] },
    ];
    this.statuses.set(MOCK_LOCAL, {
      connectionId: MOCK_LOCAL,
      status: "connected",
      error: null,
      retryInMs: null,
    });
    this.statuses.set(MOCK_LINE, {
      connectionId: MOCK_LINE,
      status: "reconnecting",
      error:
        t("连接被 broker 重置：Connection reset by peer（演示数据）。正在按 1s → 2s → 4s 退避重连。"),
      retryInMs: 2000,
    });
    this.statuses.set("conn-gw", {
      connectionId: "conn-gw",
      status: "disconnected",
      error: null,
      retryInMs: null,
    });
    this.seeded = this.seed(now).then(() => {
      for (const [id, st] of this.statuses) {
        if (st.status === "connected") this.startGenerator(id);
      }
    });
  }

  /* ------------------------------ 事件 ------------------------------ */

  on(event: string, handler: EventHandler): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  private emit(event: string, payload: unknown): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const handler of Array.from(set)) {
      try {
        handler(payload);
      } catch {
        /* mock 里忽略监听器异常 */
      }
    }
  }

  /* ------------------------------ 辅助 ------------------------------ */

  private categorize(topic: string): string[] {
    return this.categories
      .filter((cat) => cat.filters.some((f) => mockFilterMatches(f, topic)))
      .map((cat) => cat.id);
  }

  private recordOf(conn: Omit<ConnectionRecord, "hasPassword">): ConnectionRecord {
    return { ...conn, hasPassword: this.passwords.has(conn.id) && (this.passwords.get(conn.id) ?? "") !== "" };
  }

  private enforceLimit(connectionId: string): void {
    const limit = this.preferences.messageLimitPerConnection;
    const scoped = this.messages.filter((m) => m.connectionId === connectionId);
    if (scoped.length <= limit) return;
    const cutoff = scoped.length - limit;
    let seen = 0;
    this.messages = this.messages.filter((m) => {
      if (m.connectionId !== connectionId) return true;
      seen += 1;
      return seen > cutoff;
    });
  }

  private async ingest(
    connectionId: string,
    topic: string,
    raw: Uint8Array,
    opts: { qos?: 0 | 1 | 2; retain?: boolean; receivedAt?: number } = {},
  ): Promise<MessageDto | null> {
    const conn = this.connections.find((c) => c.id === connectionId);
    if (!conn) return null;
    const result = await runChain(conn.processingChain, raw);
    const dto: MessageDto = {
      id: this.nextMessageId,
      connectionId,
      receivedAt: opts.receivedAt ?? Date.now(),
      topic,
      qos: opts.qos ?? 0,
      retain: opts.retain ?? false,
      payloadBase64: bytesToBase64(raw),
      payloadBytes: raw.length,
      categoryIds: this.categorize(topic),
      processingStatus: result.status,
      processedPayloadBase64: result.status === "ok" ? bytesToBase64(result.processed) : null,
      processedPayloadBytes: result.status === "ok" ? result.processed.length : null,
      processingError: result.status === "error" ? result.error : null,
    };
    this.nextMessageId += 1;
    this.messages.push(dto);
    this.enforceLimit(connectionId);
    return dto;
  }

  private pendingTimers(id: string): number[] {
    let list = this.timers.get(id);
    if (!list) {
      list = [];
      this.timers.set(id, list);
    }
    return list;
  }

  private schedule(id: string, fn: () => void, ms: number): void {
    const timer = window.setTimeout(() => {
      fn();
    }, ms);
    this.pendingTimers(id).push(timer);
  }

  private clearTimers(id: string): void {
    const list = this.timers.get(id);
    if (list) {
      for (const timer of list) window.clearTimeout(timer);
      this.timers.delete(id);
    }
  }

  private stopGenerator(id: string): void {
    const timer = this.generators.get(id);
    if (timer !== undefined) {
      window.clearInterval(timer);
      this.generators.delete(id);
    }
  }

  private startGenerator(id: string): void {
    this.stopGenerator(id);
    if (!this.connections.some((c) => c.id === id)) return;
    const timer = window.setInterval(() => {
      void this.generateNext(id);
    }, id === MOCK_LOCAL ? 1500 : 2600);
    this.generators.set(id, timer);
  }

  private binarySample(seed: number): Uint8Array {
    const head = [0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03];
    const bytes = new Uint8Array(36);
    bytes.set(head, 0);
    for (let i = head.length; i < bytes.length; i += 1) {
      bytes[i] = (seed * 31 + i * 47 + randomInt(0, 255)) & 0xff;
    }
    bytes[12] = 0xff;
    bytes[13] = 0xfe;
    return bytes;
  }

  private async generateNext(connectionId: string): Promise<void> {
    const conn = this.connections.find((c) => c.id === connectionId);
    if (!conn) return;
    if (this.statuses.get(connectionId)?.status !== "connected") return;
    // 没有订阅就不会收到报文（与真实 MQTT 行为一致）。
    if (conn.subscriptions.length === 0) return;
    const now = Date.now();
    let topic: string;
    let raw: Uint8Array;
    let qos: 0 | 1 | 2 = 0;
    let retain = false;

    if (connectionId === MOCK_LOCAL) {
      const roll = Math.random();
      if (roll < 0.34) {
        const line = pick(["line-1", "line-2", "line-3"]);
        topic = `factory/${line}/state`;
        qos = 1;
        raw = textBytes(
          JSON.stringify({
            device: line,
            state: Math.random() < 0.78 ? "running" : "idle",
            rpm: randomInt(1100, 1600),
            tempC: Number((38 + Math.random() * 12).toFixed(1)),
            ts: isoLocal(new Date(now)),
          }),
        );
      } else if (roll < 0.52) {
        const gw = pick(["gw-01", "gw-02"]);
        topic = `devices/${gw}/heartbeat`;
        raw = textBytes(
          JSON.stringify({
            gw,
            uptime: randomInt(120000, 260000),
            rssi: randomInt(-78, -52),
            fw: "1.4.2",
          }),
        );
      } else if (roll < 0.66) {
        topic = "logs/app/info";
        raw = textBytes(
          `[INFO] ${isoLocal(new Date(now))} 批次 B-${randomInt(1000, 9999)} 完成 · 良品率 ${(
            92 +
            Math.random() * 6
          ).toFixed(1)}%`,
        );
      } else if (roll < 0.78) {
        topic = "telemetry/raw/binary";
        raw = this.binarySample(randomInt(1, 99));
      } else if (roll < 0.88) {
        const line = pick(["line-1", "line-2", "line-3"]);
        topic = `factory/${line}/alarm`;
        qos = 1;
        raw = textBytes(
          JSON.stringify({
            code: `E-${randomInt(200, 399)}`,
            level: "critical",
            message: "主轴温度超限，请检查冷却回路",
            device: line,
            value: Number((80 + Math.random() * 12).toFixed(1)),
            threshold: 80,
          }),
        );
      } else if (roll < 0.94) {
        topic = "system/notice";
        raw = textBytes(`配置热加载完成 · 订阅与处理链保持不变 · ${isoLocal(new Date(now))}`);
      } else {
        topic = "factory";
        raw = textBytes(
          JSON.stringify({
            site: "苏州一厂",
            shift: "白班",
            lines: 3,
            updatedAt: isoLocal(new Date(now)),
          }),
        );
        retain = true;
      }
    } else if (connectionId === MOCK_LINE) {
      if (Math.random() < 0.12) {
        topic = "test/payload/broken";
        raw = textBytes(bytesToBase64(textBytes("not-a-gzip-stream")));
      } else {
        topic = Math.random() < 0.5 ? "test/payload/state" : "factory/line-2/alarm";
        const payload =
          topic === "test/payload/state"
            ? { gate: "A", pressure: Number((0.5 + Math.random() * 0.3).toFixed(2)), ok: true, note: "产线测试数据" }
            : { code: "E-311", level: "critical", message: "气密测试未通过", device: "line-2" };
        raw = await encodeForChain(conn.processingChain, textBytes(JSON.stringify(payload)));
        qos = 1;
      }
    } else {
      const subs = conn.subscriptions;
      const base = subs.length > 0 ? pick(subs).filter : "gw/+/telemetry";
      topic = base
        .replace(/\+/g, () => pick(["gw-01", "gw-02"]))
        .replace("#", "telemetry/raw");
      qos = 1;
      raw = await encodeForChain(
        conn.processingChain,
        textBytes(JSON.stringify({ node: "gw", value: Number(Math.random().toFixed(3)), ts: isoLocal(new Date(now)) })),
      );
    }

    const dto = await this.ingest(connectionId, topic, raw, { qos, retain, receivedAt: now });
    if (dto) this.emit("message-batch", { messages: [dto] });
  }

  /* ------------------------------ 种子数据 ------------------------------ */

  private async seed(now: number): Promise<void> {
    let tick = 0;
    const at = () => now - 86_000 + tick++ * 2100;
    const text = textBytes;
    const json = (value: unknown) => textBytes(JSON.stringify(value));
    const local = MOCK_LOCAL;
    const line = MOCK_LINE;
    const lineConn = this.connections.find((c) => c.id === line);
    const chain = lineConn?.processingChain ?? [];
    const encoded = async (value: unknown): Promise<Uint8Array> =>
      encodeForChain(chain, textBytes(typeof value === "string" ? value : JSON.stringify(value)));

    // —— 本地开发 Broker（未配置处理链 → 原始来源）——
    await this.ingest(
      local,
      "system/startup",
      text("MQTT Watch 演示环境已就绪\n服务：3 个 · 分类：5 个 · 每连接上限 20,000 条"),
      { receivedAt: at() },
    );
    await this.ingest(
      local,
      "factory",
      json({ site: "苏州一厂", shift: "白班", lines: ["line-1", "line-2", "line-3"], updatedAt: isoLocal(new Date(now - 70_000)) }),
      { qos: 1, retain: true, receivedAt: at() },
    );
    await this.ingest(
      local,
      "factory/line-1",
      json({ line: "line-1", oee: 0.82, plan: 1200, actual: 986, note: "运行平稳" }),
      { qos: 1, receivedAt: at() },
    );
    await this.ingest(
      local,
      "factory/line-1/state",
      json({ device: "line-1", state: "running", rpm: 1420, tempC: 42.6, ts: isoLocal(new Date(now - 60_000)) }),
      { qos: 1, receivedAt: at() },
    );
    await this.ingest(
      local,
      "factory/line-2/state",
      json({ device: "line-2", state: "idle", rpm: 0, tempC: 31.2, ts: isoLocal(new Date(now - 55_000)) }),
      { qos: 1, receivedAt: at() },
    );
    await this.ingest(
      local,
      "devices/gw-01/heartbeat",
      json({ gw: "gw-01", uptime: 183420, rssi: -67, fw: "1.4.2" }),
      { receivedAt: at() },
    );
    await this.ingest(
      local,
      "logs/app/info",
      text("[INFO] broker connected · clientId=mqtt-watch-3f9a2c1d\nSUBACK factory/+/state → QoS 1\nSUBACK factory/+/alarm → QoS 1"),
      { receivedAt: at() },
    );
    await this.ingest(
      local,
      "factory/line-1/alarm",
      json({
        code: "E-204",
        level: "critical",
        message: "主轴温度超限",
        device: "line-1",
        value: 86.4,
        threshold: 80,
      }),
      { qos: 1, receivedAt: at() },
    );
    await this.ingest(
      local,
      "factory/line-3/state",
      json({ device: "line-3", state: "running", rpm: 1510, tempC: 44.1, ts: isoLocal(new Date(now - 40_000)) }),
      { qos: 1, receivedAt: at() },
    );
    await this.ingest(
      local,
      "devices/gw-02/heartbeat",
      json({ gw: "gw-02", uptime: 97420, rssi: -74, fw: "1.4.2" }),
      { receivedAt: at() },
    );
    await this.ingest(local, "telemetry/raw/binary", this.binarySample(3), { receivedAt: at() });
    await this.ingest(
      local,
      "factory/line-2/alarm",
      json({
        code: "W-118",
        level: "warning",
        message: '进料压力波动（含引号 "quote" 与换行）',
        detail: "压力 0.62 MPa\n持续 12s",
        device: "line-2",
      }),
      { qos: 1, receivedAt: at() },
    );
    await this.ingest(
      local,
      "logs/app/event",
      text("[EVENT] 批次 B-20261223-07 完成 · 良品 986 / 1200 · 耗时 42m"),
      { receivedAt: at() },
    );
    await this.ingest(
      local,
      "factory/line-3/alarm",
      json({ code: "W-090", level: "warning", message: "传送带速度偏低", device: "line-3", value: 0.41 }),
      { qos: 1, receivedAt: at() },
    );
    await this.ingest(
      local,
      "factory/line-3/state",
      json({ device: "line-3", state: "running", rpm: 1488, tempC: 43.7, ts: isoLocal(new Date(now - 30_000)) }),
      { qos: 1, receivedAt: at() },
    );
    await this.ingest(
      local,
      "devices/gw-01/heartbeat",
      json({ gw: "gw-01", uptime: 183426, rssi: -66, fw: "1.4.2" }),
      { receivedAt: at() },
    );
    await this.ingest(local, "system/notice", text("配置热加载完成：订阅与处理链保持当前连接。"), {
      receivedAt: at(),
    });
    await this.ingest(
      local,
      "factory/line-2/state",
      json({ device: "line-2", state: "running", rpm: 1305, tempC: 39.8, ts: isoLocal(new Date(now - 22_000)) }),
      { qos: 1, receivedAt: at() },
    );
    await this.ingest(
      local,
      "logs/app/info",
      text(`[INFO] ${isoLocal(new Date(now - 20_000))} SUBSCRIBE devices/+/heartbeat → QoS 0`),
      { receivedAt: at() },
    );
    await this.ingest(local, "telemetry/raw/binary", this.binarySample(7), { receivedAt: at() });
    await this.ingest(
      local,
      "factory/line-1/state",
      json({ device: "line-1", state: "running", rpm: 1448, tempC: 43.2, ts: isoLocal(new Date(now - 15_000)) }),
      { qos: 1, retain: true, receivedAt: at() },
    );
    await this.ingest(
      local,
      "devices/gw-02/heartbeat",
      json({ gw: "gw-02", uptime: 97436, rssi: -73, fw: "1.4.2" }),
      { receivedAt: at() },
    );
    await this.ingest(
      local,
      "factory/line-2/alarm",
      json({ code: "E-318", level: "critical", message: "伺服驱动器过流", device: "line-2", value: 18.7 }),
      { qos: 1, receivedAt: at() },
    );
    await this.ingest(local, "logs/app/warn", text("[WARN] queue depth 87% · backpressure may occur"), {
      receivedAt: at(),
    });
    await this.ingest(
      local,
      "factory/line-3/state",
      json({ device: "line-3", state: "idle", rpm: 0, tempC: 33.5, ts: isoLocal(new Date(now - 9_000)) }),
      { qos: 1, receivedAt: at() },
    );
    await this.ingest(
      local,
      "factory/line-1/alarm",
      json({ code: "E-209", level: "critical", message: "冷却液流量不足", device: "line-1", value: 2.1 }),
      { qos: 1, receivedAt: at() },
    );
    await this.ingest(local, "system/notice", text("演示数据由 ?mock=1 内存后端生成，不会写入本地状态。"), {
      receivedAt: at(),
    });
    await this.ingest(
      local,
      "factory/line-2/state",
      json({ device: "line-2", state: "running", rpm: 1322, tempC: 40.4, ts: isoLocal(new Date(now - 4_000)) }),
      { qos: 1, receivedAt: at() },
    );
    await this.ingest(
      local,
      "devices/gw-01/heartbeat",
      json({ gw: "gw-01", uptime: 183432, rssi: -68, fw: "1.4.2" }),
      { receivedAt: at() },
    );
    await this.ingest(local, "telemetry/raw/binary", this.binarySample(11), { receivedAt: at() });

    // —— 产线测试 Broker（base64 → gzip 处理链 → 处理后来源）——
    await this.ingest(line, "test/payload/state", await encoded({ gate: "A", pressure: 0.62, ok: true, note: "产线测试数据" }), {
      qos: 1,
      receivedAt: at(),
    });
    await this.ingest(
      line,
      "factory/line-2/alarm",
      await encoded({ code: "E-311", level: "critical", message: "气密测试未通过", device: "line-2" }),
      { qos: 1, receivedAt: at() },
    );
    await this.ingest(line, "test/echo", await encoded("echo: ping"), { receivedAt: at() });
    await this.ingest(
      line,
      "test/payload/state",
      await encoded({ gate: "B", pressure: 0.48, ok: true, note: "产线测试数据 · 第二轮" }),
      { qos: 1, receivedAt: at() },
    );
    // 处理失败示例：Base64 解出内容不是 gzip → error，回退原始 payload
    await this.ingest(line, "test/payload/broken", textBytes(bytesToBase64(textBytes("not-a-gzip-stream"))), {
      receivedAt: at(),
    });
    await this.ingest(
      line,
      "test/payload/state",
      await encoded({ gate: "A", pressure: 0.67, ok: true, note: "产线测试数据" }),
      { qos: 1, receivedAt: at() },
    );
    await this.ingest(
      line,
      "factory/line-1/state",
      await encoded({ device: "line-1", state: "running", rpm: 1420, tempC: 42.6, ts: isoLocal(new Date(now - 6_000)) }),
      { qos: 1, receivedAt: at() },
    );
  }

  /* ------------------------------ 命令实现 ------------------------------ */

  private async getBootstrap(): Promise<Bootstrap> {
    return {
      version: 1,
      connections: this.connections.map((c) => ({ ...c, subscriptions: c.subscriptions.map((s) => ({ ...s })), processingChain: c.processingChain.map((s) => ({ ...s })) })),
      categories: this.categories.map((c) => ({ ...c, filters: [...c.filters] })),
      preferences: { ...this.preferences },
      statuses: Array.from(this.statuses.values()).map((s) => ({ ...s })),
    };
  }

  private assertEditable(conn: ConnectionRecord, input: ConnectionInput): void {
    const locked = this.statuses.get(conn.id)?.status !== "disconnected";
    if (!locked) return;
    const changed =
      input.host !== conn.host ||
      input.port !== conn.port ||
      input.tls !== conn.tls ||
      input.mqttVersion !== conn.mqttVersion ||
      input.clientId !== conn.clientId ||
      input.username !== conn.username ||
      input.keepAliveSecs !== conn.keepAliveSecs ||
      input.cleanSession !== conn.cleanSession ||
      input.autoReconnect !== conn.autoReconnect;
    if (changed) {
      throw new Error(t("服务已连接或正在连接，连接参数已锁定；请先断开连接再修改。"));
    }
  }

  private async recomputeProcessing(connectionId: string): Promise<void> {
    const conn = this.connections.find((c) => c.id === connectionId);
    if (!conn) return;
    const next: MessageDto[] = [];
    for (const msg of this.messages) {
      if (msg.connectionId !== connectionId) {
        next.push(msg);
        continue;
      }
      const raw = base64ToBytes(msg.payloadBase64) ?? new Uint8Array(0);
      const result = await runChain(conn.processingChain, raw);
      next.push({
        ...msg,
        processingStatus: result.status,
        processedPayloadBase64: result.status === "ok" ? bytesToBase64(result.processed) : null,
        processedPayloadBytes: result.status === "ok" ? result.processed.length : null,
        processingError: result.status === "error" ? result.error : null,
      });
    }
    this.messages = next;
  }

  private recomputeCategories(): void {
    this.messages = this.messages.map((m) => ({ ...m, categoryIds: this.categorize(m.topic) }));
  }

  private async saveConnection(input: ConnectionInput): Promise<ConnectionRecord> {
    if (input.id) {
      const existing = this.connections.find((c) => c.id === input.id);
      if (!existing) throw new Error(t("服务不存在或已被删除。"));
      this.assertEditable(existing, input);
      const locked = this.statuses.get(existing.id)?.status !== "disconnected";
      const updated: ConnectionRecord = {
        ...existing,
        name: input.name.trim(),
        subscriptions: input.subscriptions.map((s) => ({ filter: s.filter, qos: s.qos })),
        processingChain: input.processingChain.map((s) => ({ id: s.id, kind: s.kind })),
        ...(locked
          ? {}
          : {
              host: input.host.trim(),
              port: input.port,
              tls: input.tls,
              mqttVersion: input.mqttVersion,
              clientId: input.clientId.trim(),
              username: input.username,
              keepAliveSecs: input.keepAliveSecs,
              cleanSession: input.cleanSession,
              autoReconnect: input.autoReconnect,
            }),
      };
      if (input.password === "") this.passwords.delete(existing.id);
      else if (input.password !== null) this.passwords.set(existing.id, input.password);
      const chainChanged =
        JSON.stringify(existing.processingChain) !== JSON.stringify(updated.processingChain);
      this.connections = this.connections.map((c) => (c.id === existing.id ? updated : c));
      if (chainChanged) await this.recomputeProcessing(existing.id);
      return this.recordOf(updated);
    }

    const id = crypto.randomUUID();
    const record: ConnectionRecord = {
      id,
      name: input.name.trim(),
      host: input.host.trim(),
      port: input.port,
      tls: input.tls,
      mqttVersion: input.mqttVersion,
      clientId: input.clientId.trim(),
      username: input.username,
      keepAliveSecs: input.keepAliveSecs,
      cleanSession: input.cleanSession,
      autoReconnect: input.autoReconnect,
      subscriptions: input.subscriptions.map((s) => ({ filter: s.filter, qos: s.qos })),
      processingChain: input.processingChain.map((s) => ({ id: s.id, kind: s.kind })),
      hasPassword: false,
    };
    if (input.password) this.passwords.set(id, input.password);
    this.connections = [...this.connections, record];
    this.statuses.set(id, { connectionId: id, status: "disconnected", error: null, retryInMs: null });
    return this.recordOf(record);
  }

  private async deleteConnection(id: string): Promise<null> {
    this.connectSeq.set(id, (this.connectSeq.get(id) ?? 0) + 1);
    this.clearTimers(id);
    this.stopGenerator(id);
    this.connections = this.connections.filter((c) => c.id !== id);
    this.statuses.delete(id);
    this.passwords.delete(id);
    this.messages = this.messages.filter((m) => m.connectionId !== id);
    return null;
  }

  /** 演示发布：不做真实网络；有匹配订阅时把原字节回放进报文缓冲。 */
  private async publishMessage(input: PublishInput): Promise<null> {
    const conn = this.connections.find((candidate) => candidate.id === input.connectionId);
    if (!conn) throw new Error(t("连接不存在：{id}", { id: input.connectionId }));
    if (this.statuses.get(conn.id)?.status !== "connected") {
      throw new Error(
        t("服务「{name}」当前未连接，报文未发送。请先连接后再试。", {
          name: conn.name,
        }),
      );
    }
    const topicError = validatePublishTopic(input.topic);
    if (topicError) throw new Error(topicError);
    if (!Number.isInteger(input.qos) || input.qos < 0 || input.qos > 2) {
      throw new Error(t("QoS 必须为 0、1 或 2（当前：{qos}）", { qos: input.qos }));
    }
    const raw = base64ToBytes(input.payloadBase64);
    if (raw === null) throw new Error(t("payload 的 Base64 数据无法解码"));
    if (textBytes(input.topic).length + raw.length + 64 > MAX_PUBLISH_PACKET_BYTES) {
      throw new Error(t("payload 过大：Topic 与 payload 合计超过 32 MiB 报文上限"));
    }

    if (conn.subscriptions.some((sub) => mockFilterMatches(sub.filter, input.topic))) {
      const dto = await this.ingest(conn.id, input.topic, raw, {
        qos: input.qos,
        receivedAt: Date.now(),
      });
      if (dto) this.emit("message-batch", { messages: [dto] });
    }
    return null;
  }

  private setStatus(id: string, status: ConnectionStatus, error: string | null = null, retryInMs: number | null = null): void {
    const dto: ConnectionStatusDto = { connectionId: id, status, error, retryInMs };
    this.statuses.set(id, dto);
    this.emit("connection-status", { ...dto });
  }

  private async connectConnection(id: string): Promise<null> {
    const conn = this.connections.find((c) => c.id === id);
    if (!conn) throw new Error(t("服务不存在或已被删除。"));
    this.clearTimers(id);
    this.stopGenerator(id);
    const seq = (this.connectSeq.get(id) ?? 0) + 1;
    this.connectSeq.set(id, seq);
    this.setStatus(id, "connecting");
    await delay(650);
    if (this.connectSeq.get(id) !== seq || this.statuses.get(id)?.status !== "connecting") return null;
    this.setStatus(id, "connected");
    this.startGenerator(id);
    for (const sub of conn.subscriptions) {
      if (sub.filter.startsWith("denied/")) {
        this.schedule(
          id,
          () => {
            this.emit("subscription-error", {
              connectionId: id,
              filter: sub.filter,
              error: t("SUBACK 返回 0x80：未授权访问该 topic"),
            });
          },
          380,
        );
      }
    }
    return null;
  }

  private async disconnectConnection(id: string): Promise<null> {
    this.connectSeq.set(id, (this.connectSeq.get(id) ?? 0) + 1);
    this.clearTimers(id);
    this.stopGenerator(id);
    if (this.connections.some((c) => c.id === id)) this.setStatus(id, "disconnected");
    return null;
  }

  private async saveCategory(input: CategoryInput): Promise<Category> {
    const name = input.name.trim();
    if (!name) throw new Error(t("分类名称不能为空。"));
    if (!/^#[0-9a-fA-F]{6}$/.test(input.color)) {
      throw new Error(t("分类颜色需为 #RRGGBB 格式。"));
    }
    let saved: Category;
    if (input.id) {
      const existing = this.categories.find((c) => c.id === input.id);
      if (!existing) throw new Error(t("分类不存在或已被删除。"));
      saved = { id: existing.id, name, color: input.color, filters: input.filters.map((f) => f.trim()).filter(Boolean) };
      this.categories = this.categories.map((c) => (c.id === saved.id ? saved : c));
    } else {
      saved = {
        id: crypto.randomUUID(),
        name,
        color: input.color,
        filters: input.filters.map((f) => f.trim()).filter(Boolean),
      };
      this.categories = [...this.categories, saved];
    }
    this.recomputeCategories();
    return { ...saved, filters: [...saved.filters] };
  }

  private async deleteCategory(id: string): Promise<null> {
    this.categories = this.categories.filter((c) => c.id !== id);
    this.recomputeCategories();
    return null;
  }

  private async updatePreferences(preferences: Preferences): Promise<Preferences> {
    if (
      !Number.isInteger(preferences.messageLimitPerConnection) ||
      preferences.messageLimitPerConnection < 1000 ||
      preferences.messageLimitPerConnection > 100000
    ) {
      throw new Error(t("每连接报文上限需为 1,000–100,000 之间的整数。"));
    }
    if (!isUiFontSize(preferences.uiFontSize)) {
      throw new Error(t("界面字号不在可选范围内。"));
    }
    if (!isMonoFontSize(preferences.monoFontSize)) {
      throw new Error(t("报文/代码字号不在可选范围内。"));
    }
    const languageChanged = this.preferences.language !== preferences.language;
    this.preferences = { ...preferences };
    if (languageChanged) {
      // Match the real backend: locale is applied before derived messages are
      // rebuilt, so cached processing errors switch language immediately.
      setLanguagePreference(preferences.language);
      for (const conn of this.connections) await this.recomputeProcessing(conn.id);
      const line = this.statuses.get(MOCK_LINE);
      if (line?.status === "reconnecting" && line.error) {
        this.setStatus(
          MOCK_LINE,
          "reconnecting",
          t("连接被 broker 重置：Connection reset by peer（演示数据）。正在按 1s → 2s → 4s 退避重连。"),
          line.retryInMs ?? 2000,
        );
      }
    }
    for (const conn of this.connections) this.enforceLimit(conn.id);
    return { ...this.preferences };
  }

  private getMessages(connectionId: string | null): MessageDto[] {
    const list = connectionId ? this.messages.filter((m) => m.connectionId === connectionId) : this.messages;
    return list
      .slice()
      .sort((a, b) => a.id - b.id)
      .map((m) => ({ ...m, categoryIds: [...m.categoryIds] }));
  }

  private clearMessages(connectionId: string | null): null {
    this.messages = connectionId ? this.messages.filter((m) => m.connectionId !== connectionId) : [];
    return null;
  }

  private exportMessages(request: ExportRequest): null {
    type DebugWindow = Window & { __mockLastExport?: ExportRequest };
    (window as DebugWindow).__mockLastExport = request;
    const chosen = new Set(request.messageIds);
    const picked = this.messages.filter((m) => chosen.has(m.id));
    const connName = (id: string) => this.connections.find((c) => c.id === id)?.name ?? id;
    const base = (m: MessageDto) => ({
      sequence: m.id,
      receivedAt: isoLocal(new Date(m.receivedAt)),
      connectionId: m.connectionId,
      connectionName: connName(m.connectionId),
      topic: m.topic,
      qos: m.qos,
      retain: m.retain,
      payloadBytes: m.payloadBytes,
      payloadBase64: m.payloadBase64,
      ...(m.processingStatus === "error" || m.processingStatus === "original"
        ? {}
        : {}),
      processingStatus: m.processingStatus,
      ...(m.processingError ? { processingError: m.processingError } : {}),
      ...(m.processedPayloadBytes != null ? { processedPayloadBytes: m.processedPayloadBytes } : {}),
      ...(m.processedPayloadBase64 ? { processedPayloadBase64: m.processedPayloadBase64 } : {}),
    });
    const filename = request.path.split("/").pop() || `mqtt-watch.${request.format}`;
    let content: string;
    if (request.format === "json") {
      content = JSON.stringify(
        {
          app: "MQTT Watch",
          exportedAt: isoLocal(new Date()),
          filters: request.filters,
          messages: picked.map(base),
        },
        null,
        2,
      );
    } else {
      const header =
        "receivedAt,connection,topic,qos,retain,payloadText,payloadBase64,processingStatus,processingError,processedPayloadBytes,processedPayloadText,processedPayloadBase64";
      const esc = (value: string) => `"${value.replace(/"/g, '""')}"`;
      const rows = picked.map((m) => {
        const rawText = (() => {
          try {
            return new TextDecoder("utf-8", { fatal: true }).decode(base64ToBytes(m.payloadBase64) ?? new Uint8Array(0));
          } catch {
            return "";
          }
        })();
        const processedText = (() => {
          if (!m.processedPayloadBase64) return "";
          try {
            return new TextDecoder("utf-8", { fatal: true }).decode(base64ToBytes(m.processedPayloadBase64) ?? new Uint8Array(0));
          } catch {
            return "";
          }
        })();
        return [
          isoLocal(new Date(m.receivedAt)),
          connName(m.connectionId),
          m.topic,
          String(m.qos),
          String(m.retain),
          rawText,
          m.payloadBase64,
          m.processingStatus,
          m.processingError ?? "",
          m.processedPayloadBytes != null ? String(m.processedPayloadBytes) : "",
          processedText,
          m.processedPayloadBase64 ?? "",
        ]
          .map(esc)
          .join(",");
      });
      content = `\uFEFF${header}\r\n${rows.join("\r\n")}\r\n`;
    }
    try {
      const blob = new Blob([content], { type: request.format === "json" ? "application/json" : "text/csv" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      window.setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch {
      /* 浏览器下载失败不影响演示 */
    }
    return null;
  }

  /** 命令分发：与 §4.3 的 Tauri 命令名 / 参数对象一致。 */
  async invoke(command: string, args: Record<string, unknown>): Promise<unknown> {
    await this.seeded;
    switch (command) {
      case "get_bootstrap":
        return this.getBootstrap();
      case "save_connection":
        return this.saveConnection(args.input as ConnectionInput);
      case "delete_connection":
        return this.deleteConnection(args.id as string);
      case "connect_connection":
        return this.connectConnection(args.id as string);
      case "disconnect_connection":
        return this.disconnectConnection(args.id as string);
      case "save_category":
        return this.saveCategory(args.input as CategoryInput);
      case "delete_category":
        return this.deleteCategory(args.id as string);
      case "update_preferences":
        return this.updatePreferences(args.preferences as Preferences);
      case "publish_message":
        return this.publishMessage(args.input as PublishInput);
      case "get_messages":
        return this.getMessages((args.connectionId as string | null | undefined) ?? null);
      case "clear_messages":
        return this.clearMessages((args.connectionId as string | null | undefined) ?? null);
      case "export_messages":
        return this.exportMessages(args.request as ExportRequest);
      default:
        throw new Error(t("演示后端未实现命令：{command}", { command }));
    }
  }
}
