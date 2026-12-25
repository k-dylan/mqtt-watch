<p align="center">
  <img src="assets/app-icon.svg" alt="MQTT Watch icon" width="88" />
</p>

<h1 align="center">MQTT Watch</h1>

<p align="center">Watch multiple MQTT brokers at once and pick the messages you care about out of the topic noise.</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">中文说明</a>
</p>

<p align="center">
  <a href="assets/screenshots/light.png"><img src="assets/screenshots/light.png" alt="MQTT Watch in the light theme" width="49%" /></a>
  <a href="assets/screenshots/dark.png"><img src="assets/screenshots/dark.png" alt="MQTT Watch in the dark theme" width="49%" /></a>
</p>

<p align="center"><sub>Light theme (left) and dark theme (right). Both screenshots use the built-in development mock data.</sub></p>

MQTT Watch (shown as “MQTT 观察器” in the Chinese UI) is a macOS desktop MQTT client for development and debugging, built with Tauri 2, React, and Rust. It combines multiple concurrent brokers, subscriptions, live message viewing, classification, search, payload processing, publishing, and export in one compact workspace.

## Features

### Connections and subscriptions

- Save multiple MQTT broker profiles and connect to them concurrently. Supports TCP/TLS, MQTT 3.1.1 and 5, username/password, client ID, keep-alive, and clean session.
- Automatic reconnects use exponential backoff (starting at 1 s, capped at 30 s); a manual disconnect stops reconnecting. A problem with one broker does not affect the others.
- Every connection keeps its own subscription list (topic filter + QoS 0/1/2). `+` and `#` wildcards are validated before saving; changes while connected take effect immediately, and subscriptions are restored after reconnecting.
- Passwords are stored in the macOS Keychain — never in the state file, and never sent back to the frontend.

### Messages

- Every connection has an independent, in-memory buffer: 20,000 messages by default, adjustable between 1,000 and 100,000. When it is full, only the oldest messages from that connection are evicted.
- A virtualized message list with optional time, service, topic, category, QoS, retain, and payload columns. Column visibility and the compact view are saved locally.
- Drag column boundaries to resize adjacent columns (widths scale with the window and are saved locally); double-click a boundary to restore the default widths. A focused boundary also supports ←/→, Shift for larger steps, and Home/End.
- Automatically follows the newest messages. Scrolling up pauses following and shows how many new messages have arrived; pausing the view freezes only the list, while messages keep arriving in the background.
- Filter by connection, topic tree (group or leaf), category, “Uncategorized”, or keyword. Keywords match the topic and the currently readable text.
- Custom categories with a name, color, and topic rules. A message can belong to multiple categories, and rule changes immediately reclassify messages in the current buffer.
- Configure an ordered processing chain per connection: gzip inflate, Base64 decode, and HEX-to-bytes. The processed result is used for search, details, and export. If a step fails, its reason is shown and the raw payload is used as a fallback; the original bytes are never modified.
- The detail drawer provides text / JSON / HEX views, a processed-vs-original switch, copy for topic / text / raw Base64, and ↑/↓ navigation between adjacent messages.

### Publishing

- Open the composer from the status bar and drag its top edge to resize it (200–560 px).
- Choose the target service, topic, QoS, and retain (retain is off by default), and edit the payload as text, HEX, or Base64. Text payloads can be pretty-printed as JSON.
- Use “以此发送” in the detail drawer to prefill the composer from a received message. Publishing is manual and single-message: nothing is queued offline, and messages are not replayed after a reconnect.

### Export

- Export the current filtered result in list order as JSON or CSV, including the full raw payload (Base64) and processed result fields.
- JSON includes a snapshot of the active filters; CSV uses a UTF-8 BOM and RFC 4180 quoting for quotes, commas, and newlines.
- Uses the system save dialog; cancelling creates no file. Export never includes passwords.

### Appearance and layout

- Light, dark, and system themes. The system option follows macOS appearance changes.
- **Settings → Typography** offers a separate font and size for interface text and for message/code text. Interface sizes are 11–14 px; message/code sizes are 10–16 px. Fonts come from a small list of system presets (PingFang, Songti, Kaiti; SF Mono, Menlo, Monaco), with live preview and reset to defaults.
- Three-pane layout with draggable splitters. Use the keyboard for fine adjustments, or double-click a splitter to restore the default width. Widths are remembered locally.

## Tech stack

| Layer | Technology |
| --- | --- |
| Desktop shell | Tauri 2 (Rust backend + macOS WKWebView) |
| Frontend | React 18, TypeScript strict, Vite 6, Tailwind CSS 4, Radix UI, Zustand, TanStack Virtual |
| MQTT and backend | `rumqttc`, `tokio`, `rustls`, `serde`, `keyring`, `flate2`, `base64` |
| Tests | Rust unit tests, Node logic assertions, browser and real-window interaction checks |

## Development

Requirements: macOS, Node.js (24 used during development), pnpm (10+), Rust stable.

```bash
pnpm install
pnpm tauri dev      # start the full desktop app (also starts the Vite dev server)
```

To work on the frontend only:

```bash
pnpm dev
# open http://localhost:1420/?mock=1 in a browser
```

`?mock=1` enables the in-memory demo backend, which is available in development only and never writes local state. `?mock=1&seed=empty` starts from the first-run empty state. The screenshots in this README were taken with this mock backend.

## Build and tests

```bash
pnpm build                        # TypeScript check + frontend build
pnpm tauri build --bundles app    # build the macOS .app
```

The app bundle is written to `src-tauri/target/release/bundle/macos/MQTT Watch.app`. For local distribution you can copy it to `dist/MQTT Watch.app` (`dist/` is ignored by git).

```bash
pnpm exec tsc --noEmit
bash src/lib/__tests__/run-store-limit.sh
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo fmt --manifest-path src-tauri/Cargo.toml --check
```

Current baseline: 258 Node assertions; Rust tests: 90 passed, 1 ignored (the real-Keychain smoke test is ignored by default and requires a manual run with full access). Some Rust end-to-end tests use a local `mosquitto` installation.

> A local `pnpm tauri build` produces an ad-hoc signed build; macOS may ask for Keychain access again after rebuilding. A stable Apple signing / notarization setup is required for proper distribution.

## Local data and security

- State file: `~/Library/Application Support/com.kdylan.mqttwatch/state.json`. It holds connection settings, categories, and preferences and is written atomically through a temporary file.
- Passwords: stored in the macOS Keychain (service `com.kdylan.mqttwatch`, account = connection id) and removed when the connection is deleted.
- Messages live only in memory for the current process and are cleared when the app exits. Export them if you want to keep them.

## Project structure

```text
mqtt-watch/
├── assets/
│   ├── app-icon.svg
│   └── screenshots/              light.png / dark.png
├── src/                        React frontend
│   ├── components/             UI primitives, layout, app bar, dialogs
│   ├── features/               connections / subscriptions / topics / messages / categories / settings
│   ├── hooks/                  message, theme, typography, and layout hooks
│   └── lib/                    IPC types, store, filtering, export, mock, and tests
├── src-tauri/                  Tauri 2 Rust backend
│   ├── src/                    connection supervisor, message buffer, processing chain, storage, commands
│   └── tauri.conf.json
├── README.md                   English (this file)
├── README.zh-CN.md             中文说明
├── package.json
├── pnpm-lock.yaml
└── vite.config.ts
```
