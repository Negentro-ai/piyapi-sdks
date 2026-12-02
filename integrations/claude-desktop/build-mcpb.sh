#!/usr/bin/env bash
# Builds build/piyapi-memory.mcpb, the Claude Desktop extension: double-click it, enter your PiyAPI key (kept in the
# system keychain), done. The server runs with the Node.js that ships with Claude Desktop.
#
#   integrations/claude-desktop/build-mcpb.sh           stage and pack (pack downloads @anthropic-ai/mcpb via npx)
#   integrations/claude-desktop/build-mcpb.sh --stage   stage only, into build/piyapi-memory/ (no network)
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
PKG="$(cd "$HERE/../../packages/mcp-server" && pwd)"
STAGE="$HERE/build/piyapi-memory"

rm -rf "$STAGE"
mkdir -p "$STAGE/server"
(cd "$PKG" && npm run build >/dev/null)
cp -R "$PKG/dist/." "$STAGE/server/"
cp "$PKG/package.json" "$STAGE/server/package.json"
# Production dependencies only, copied from the package and pruned (no download).
cp -R "$PKG/node_modules" "$STAGE/server/node_modules"
(cd "$STAGE/server" && npm prune --omit=dev --no-audit --no-fund >/dev/null 2>&1 || true)
find "$STAGE/server" \( -name '*.map' -o -name '*.d.ts' \) -delete
cp "$HERE/manifest.json" "$STAGE/manifest.json"

node "$STAGE/server/index.js" --version >/dev/null
echo "Staged: $STAGE"
if [ "${1:-}" = "--stage" ]; then
  exit 0
fi
npx -y @anthropic-ai/mcpb validate "$STAGE/manifest.json"
npx -y @anthropic-ai/mcpb pack "$STAGE" "$HERE/build/piyapi-memory.mcpb"
echo "Built: $HERE/build/piyapi-memory.mcpb"
