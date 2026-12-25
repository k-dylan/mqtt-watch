<p align="center">
  <img src="assets/app-icon.svg" alt="MQTT Watch 图标" width="88" />
</p>

<h1 align="center">MQTT Watch</h1>

<p align="center">同时监听多个 MQTT 服务，从杂乱的 topic 中快速挑出关心的报文。</p>

<p align="center">
  <a href="README.md">English</a> · <strong>中文说明</strong>
</p>

<p align="center">
  <a href="assets/screenshots/light.png"><img src="assets/screenshots/light.png" alt="MQTT Watch 亮色主题" width="49%" /></a>
  <a href="assets/screenshots/dark.png"><img src="assets/screenshots/dark.png" alt="MQTT Watch 暗色主题" width="49%" /></a>
</p>

<p align="center"><sub>亮色主题（左）与暗色主题（右）。截图使用内置的开发演示数据。</sub></p>

MQTT Watch（界面中文名「MQTT 观察器」）是面向开发与联调场景的 macOS 桌面 MQTT 客户端，基于 Tauri 2、React 与 Rust 构建。它把「多服务同时连接 → 订阅 → 实时查看 → 分类 / 搜索 / 处理 → 发送 / 导出」放在同一个紧凑的工作界面里。

## 功能

### 连接与订阅

- 保存多套 MQTT 服务配置并同时连接；支持 TCP / TLS、MQTT 3.1.1 / 5、用户名密码、Client ID、Keep Alive、Clean Session。
- 自动重连采用指数退避（1 秒起、30 秒封顶），手动断开后停止重连；单个服务异常不影响其他服务。
- 每个服务维护自己的订阅列表（topic filter + QoS 0/1/2），支持 `+`、`#` 通配符与保存前校验；连接中增删订阅即时生效，重连后自动恢复订阅。
- 密码单独保存在 macOS 钥匙串，不写入状态文件，也不会回传给前端。

### 报文查看

- 每个连接独立维护有界报文缓冲：默认 20,000 条，可在 1,000–100,000 条之间调整，超出后只淘汰该连接最旧的报文。
- 虚拟滚动列表，支持时间、服务、topic、分类、QoS、Retain、Payload 列显示；列显隐与「精简显示」设置会保存在本机。
- 拖动表头列边界可以调整相邻两列宽度（列宽按比例随窗口伸缩并保存在本机），双击边界恢复默认列宽；聚焦后支持 ←/→、Shift 加速与 Home/End。
- 自动跟随最新报文；向上滚动后暂停跟随并提示新报文数；暂停只冻结界面，后台继续接收。
- 支持按连接、topic 树（组 / 单条）、分类、「未分类」、关键字组合筛选，关键字匹配 topic 与当前可读文本。
- 自定义分类支持名称、颜色、topic 规则；一条报文可属于多个分类，规则变更后当前缓冲区的报文立即重新归类。
- 每个服务可配置有序处理链：`gzip` 解压、`Base64` 解码、`HEX` 转字节。处理成功结果用于搜索、详情与导出；任一步失败会展示原因并回退显示原始 payload，原始字节始终不变。
- 详情抽屉支持文本 / JSON / HEX 视图、处理后 / 原始来源切换、复制 topic / 文本 / 原始 Base64，以及 ↑↓ 切换相邻报文。

### 报文发送

- 从状态栏打开底部发送区，可拖动其边缘调整高度（200–560 px）。
- 选择目标服务、Topic、QoS 与 Retain（默认不保留），Payload 支持文本、HEX、Base64 三种格式；文本格式支持格式化 JSON。
- 在报文详情里点「以此发送」可以把收到的报文带入发送区作为模板。发送为手动单条，不排队、断线不补发。

### 导出

- 将当前筛选结果按列表顺序导出为 JSON 或 CSV，包含完整原始 payload（Base64）及处理结果字段。
- JSON 保留筛选条件快照；CSV 使用 UTF-8 BOM，并按 RFC 4180 处理引号、逗号与换行。
- 使用系统保存对话框，取消不会产生文件；导出范围不包含密码。

### 外观与布局

- 主题支持亮色、暗色、跟随系统；跟随系统时会监听 macOS 的亮暗切换。
- **设置 → 文字样式**：界面文字与报文 / 代码文字可分别选择字体和字号。界面字号 11–14 px，报文 / 代码字号 10–16 px；字体提供系统预设（苹方、宋体、楷体；SF Mono、Menlo、Monaco），支持实时预览与恢复默认。
- 三栏分隔条可拖动调宽、键盘微调、双击恢复默认并记住宽度。

## 技术栈

| 层 | 技术 |
| --- | --- |
| 桌面壳 | Tauri 2（Rust 后端 + macOS WKWebView） |
| 前端 | React 18、TypeScript strict、Vite 6、Tailwind CSS 4、Radix UI、Zustand、TanStack Virtual |
| MQTT 与后端 | `rumqttc`、`tokio`、`rustls`、`serde`、`keyring`、`flate2`、`base64` |
| 测试 | Rust 单元测试、Node 逻辑断言、浏览器 / 真实窗口交互验证 |

## 开发

环境要求：macOS、Node.js（开发时使用 24）、pnpm（10+）、Rust stable。

```bash
pnpm install
pnpm tauri dev      # 启动完整桌面应用（会同时启动 Vite 开发服务）
```

只想调前端时：

```bash
pnpm dev
# 浏览器打开 http://localhost:1420/?mock=1
```

`?mock=1` 会启用仅开发环境可用的内存演示后端，不写入本地状态；`?mock=1&seed=empty` 进入首次使用的空状态。本文中的截图使用这套演示后端，不包含本机配置或报文。

## 构建与测试

```bash
pnpm build                      # TS 类型检查 + 前端构建
pnpm tauri build --bundles app   # 构建 macOS .app
```

产物位于 `src-tauri/target/release/bundle/macos/MQTT Watch.app`；本地分发时可复制到 `dist/MQTT Watch.app`（`dist/` 已忽略）。

```bash
pnpm exec tsc --noEmit
bash src/lib/__tests__/run-store-limit.sh
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo fmt --manifest-path src-tauri/Cargo.toml --check
```

当前基线：Node 断言 258 条，Rust 测试 90 passed / 1 ignored（真实钥匙串 smoke 默认忽略，需要完整权限手工运行）。部分 Rust 端到端测试使用本机 `mosquitto`。

> 本地 `pnpm tauri build` 生成的是 ad-hoc 签名构建；重新打包后 macOS 可能再次询问钥匙串访问权限。正式分发包需要使用稳定的 Apple 签名 / 公证配置。

## 本地数据与安全

- 状态文件：`~/Library/Application Support/com.kdylan.mqttwatch/state.json`，包含服务配置、分类与偏好，采用临时文件 + 原子替换写入。
- 密码：存放在 macOS 钥匙串，service 为 `com.kdylan.mqttwatch`，account 为连接 id；删除连接时一并删除。
- 报文只保存在当前进程内存中，退出应用即清空；需要留存时请主动导出。

## 目录结构

```text
mqtt-watch/
├── assets/
│   ├── app-icon.svg
│   └── screenshots/              light.png / dark.png
├── src/                        React 前端
│   ├── components/             UI 基础组件、布局、应用栏、弹窗
│   ├── features/               服务 / 订阅 / topic / 报文 / 分类 / 设置
│   ├── hooks/                  消息、主题、文字样式、栏宽等状态 hooks
│   └── lib/                    IPC 类型、store、筛选、导出、mock 与测试
├── src-tauri/                  Tauri 2 Rust 后端
│   ├── src/                    连接监督、报文缓冲、处理链、存储、命令
│   └── tauri.conf.json
├── README.md                   英文默认版
├── README.zh-CN.md             中文说明（本文件）
├── package.json
├── pnpm-lock.yaml
└── vite.config.ts
```
