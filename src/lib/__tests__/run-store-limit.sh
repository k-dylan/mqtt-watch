#!/usr/bin/env bash
# 前端逻辑回归测试（Node 逻辑脚本，不依赖浏览器 / Tauri）。
# 运行 src/lib/__tests__/*.test.ts：store 上限裁剪、快照竞态 / 事件合并、分类校验等。
# 用法：bash src/lib/__tests__/run-store-limit.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
cd "$ROOT"

ESB="$(ls "$ROOT"/node_modules/.pnpm/esbuild@*/node_modules/esbuild/bin/esbuild 2>/dev/null | head -n 1 || true)"
if [ -z "${ESB:-}" ] || [ ! -x "$ESB" ]; then
  echo "未找到 esbuild（node_modules/.pnpm/esbuild@*/node_modules/esbuild/bin/esbuild），请先 pnpm install" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/mqtt-watch-tests-XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

status=0
for TEST in "$ROOT"/src/lib/__tests__/*.test.ts; do
  NAME="$(basename "$TEST" .test.ts)"
  echo ""
  echo "════════ $NAME ════════"
  "$ESB" "$TEST" \
    --bundle --platform=node --format=cjs \
    --alias:@="$ROOT/src" \
    --outfile="$TMP_DIR/$NAME.cjs" --log-level=error
  if ! node "$TMP_DIR/$NAME.cjs"; then
    status=1
  fi
done

exit "$status"
