#!/usr/bin/env bash
# 前端 store「每连接上限裁剪」回归测试（Node 逻辑脚本，不依赖浏览器 / Tauri）。
# 用法：bash src/lib/__tests__/run-store-limit.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
cd "$ROOT"

ESB="$(ls "$ROOT"/node_modules/.pnpm/esbuild@*/node_modules/esbuild/bin/esbuild 2>/dev/null | head -n 1 || true)"
if [ -z "${ESB:-}" ] || [ ! -x "$ESB" ]; then
  echo "未找到 esbuild（node_modules/.pnpm/esbuild@*/node_modules/esbuild/bin/esbuild），请先 pnpm install" >&2
  exit 1
fi

OUT="$(mktemp -t mqtt-watch-store-limit-XXXXXX.cjs)"
trap 'rm -f "$OUT"' EXIT

"$ESB" "$ROOT/src/lib/__tests__/store-limit.test.ts" \
  --bundle --platform=node --format=cjs \
  --alias:@="$ROOT/src" \
  --outfile="$OUT" --log-level=error

node "$OUT"
