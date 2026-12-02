#!/bin/sh
set -eu

skill_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
codex_resources='/Applications/ChatGPT.app/Contents/Resources'
bundled_codex="$codex_resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
bundled_node="$codex_resources/cua_node/bin/node"

if [ -z "${VIBE_LEARNING_CODEX:-}" ]; then
  VIBE_LEARNING_CODEX=$(command -v codex || :)
  if [ -z "$VIBE_LEARNING_CODEX" ] && [ -x "$bundled_codex" ]; then
    VIBE_LEARNING_CODEX="$bundled_codex"
  fi
  if [ -z "$VIBE_LEARNING_CODEX" ] && [ -x '/Applications/Codex.app/Contents/Resources/codex' ]; then
    VIBE_LEARNING_CODEX='/Applications/Codex.app/Contents/Resources/codex'
  fi
fi
export VIBE_LEARNING_CODEX

node_bin=$(command -v node || :)
if [ -z "$node_bin" ] && [ -x "$bundled_node" ]; then
  node_bin="$bundled_node"
fi
if [ -z "$node_bin" ]; then
  printf '%s\n' 'Vibe Learning 需要 Node.js 18 或更新版本。' >&2
  exit 1
fi

exec "$node_bin" "$skill_dir/serve.mjs" "$@"
