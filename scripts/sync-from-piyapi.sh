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
  # Local build and test output is not in the archive; keep it rather than deleting it.
  rsync -a --delete --exclude node_modules --exclude dist --exclude .venv --exclude __pycache__ \
    --exclude .pytest_cache "$tmp/$path/" "$mirror/$path/"
done

short=$(git -C "$src" rev-parse --short "$commit")
echo "Synced ${#paths[@]} folders from PiyAPI $short."
git -C "$mirror" status --short -- packages integrations
