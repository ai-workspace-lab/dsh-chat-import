#!/usr/bin/env bash
set -euo pipefail

PKG="@ai-workspace-lab/dsh-chat-import"
if [ "${1:-}" != "" ]; then
  npx --yes --package "$1" dsh-chat-import install --target grokbuild --force
else
  npx --yes "$PKG" install --target grokbuild --force
fi
