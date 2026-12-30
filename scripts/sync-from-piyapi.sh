#!/usr/bin/env bash
# Copies the packages and integrations of one PiyAPI commit into this mirror, exactly: files added, changed and
# removed there are added, changed and removed here. It reads the commit with `git archive`, so uncommitted edits in
# the PiyAPI checkout never reach the mirror.
#
#   scripts/sync-from-piyapi.sh ~/Developer/piyapi            # HEAD of that checkout
#   scripts/sync-from-piyapi.sh ~/Developer/piyapi 12105096c  # a given commit
#
# Review `git status` and `git diff` afterwards, then commit with the PiyAPI commit in the message.
set -euo pipefail

src=${1:?usage: sync-from-piyapi.sh <piyapi-checkout> [commit]}
ref=${2:-HEAD}
mirror=$(cd "$(dirname "$0")/.." && pwd)

# The folders this mirror publishes. piyapi-guard and the rest of packages/ stay private.
paths=(
  packages/sdk
  packages/ai-sdk
  packages/mcp-server
  packages/memory-widget
  packages/python-sdk
  packages/langchain-adapter
  packages/langgraph-store
  packages/llamaindex-memory
  integrations
)

commit=$(git -C "$src" rev-parse --verify "$ref^{commit}")
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

git -C "$src" archive "$commit" "${paths[@]}" | tar -x -C "$tmp"

for path in "${paths[@]}"; do
  mkdir -p "$mirror/$path"
  # --checksum: by size and time alone, a version bump of the same length ("2.6.0" to "2.7.0") written in the same
  # second is skipped, and the mirror kept the old package.json (28 Dec 2026).
  # Local build and test output is not in the archive; keep it rather than deleting it. Engineering notes
  # (MEMORY_*.md) stay in PiyAPI.
  rsync -a --checksum --delete --exclude node_modules --exclude dist --exclude .venv --exclude __pycache__ \
    --exclude .pytest_cache --exclude 'MEMORY_*.md' --exclude output "$tmp/$path/" "$mirror/$path/"
done

# The Agent Memory Leaderboard adapter is kept in PiyAPI only: it is not an integration for users.
rm -rf "$mirror/integrations/aml-leaderboard"

short=$(git -C "$src" rev-parse --short "$commit")
echo "Synced ${#paths[@]} folders from PiyAPI $short."
git -C "$mirror" status --short -- packages integrations

# Root manifests (16 Dec 2026). Some directories only look at a repository's root:
#   - Gemini CLI's gallery (geminicli.com/extensions) indexes repos with the `gemini-cli-extension` topic and a
#     gemini-extension.json at the ROOT; `gemini extensions install https://github.com/Negentro-ai/piyapi-sdks` too.
#   - `/plugin marketplace add Negentro-ai/piyapi-sdks` in Claude Code reads .claude-plugin/marketplace.json at the root.
# They are copies of the generated files under integrations/, rewritten for the root, so they never drift.
cp "$mirror/integrations/gemini-cli/piyapi-memory/gemini-extension.json" "$mirror/gemini-extension.json"
cp "$mirror/integrations/gemini-cli/piyapi-memory/GEMINI.md" "$mirror/GEMINI.md"
mkdir -p "$mirror/.claude-plugin"
sed 's#"source": "\./claude-code"#"source": "./integrations/claude-code"#' \
  "$mirror/integrations/.claude-plugin/marketplace.json" > "$mirror/.claude-plugin/marketplace.json"
grep -q '"source": "./integrations/claude-code"' "$mirror/.claude-plugin/marketplace.json" \
  || { echo "root marketplace.json: plugin source not rewritten"; exit 1; }
# Cursor (Grok Build) and Codex read their marketplaces at the root too: .cursor-plugin/marketplace.json and
# .agents/plugins/marketplace.json, rewritten so the plugin source points into integrations/.
mkdir -p "$mirror/.cursor-plugin" "$mirror/.agents/plugins"
sed 's#"source": "plugin/piyapi-memory"#"source": "integrations/plugin/piyapi-memory"#' \
  "$mirror/integrations/.cursor-plugin/marketplace.json" > "$mirror/.cursor-plugin/marketplace.json"
sed 's#"path": "\./plugin/piyapi-memory"#"path": "./integrations/plugin/piyapi-memory"#' \
  "$mirror/integrations/.agents/plugins/marketplace.json" > "$mirror/.agents/plugins/marketplace.json"
grep -q '"integrations/plugin/piyapi-memory"' "$mirror/.cursor-plugin/marketplace.json" \
  || { echo "root .cursor-plugin/marketplace.json: plugin source not rewritten"; exit 1; }
grep -q '"./integrations/plugin/piyapi-memory"' "$mirror/.agents/plugins/marketplace.json" \
  || { echo "root .agents/plugins/marketplace.json: plugin path not rewritten"; exit 1; }
git -C "$mirror" status --short -- gemini-extension.json GEMINI.md .claude-plugin .cursor-plugin .agents
