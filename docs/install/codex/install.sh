#!/bin/bash
set -euo pipefail
root="${CHAT_IMPORT_ROOT:-$HOME/.local/share/chat-import-0.27.0}"
package="${1:-@ai-workspace-lab/dsh-chat-import@0.27.0}"
mkdir -p "$root"
npm install --prefix "$root" --legacy-peer-deps --no-audit --no-fund "$package"
root="${CHAT_IMPORT_ROOT:-$HOME/.local/share/chat-import-0.27.0}"
pkg="$root/node_modules/@ai-workspace-lab/dsh-chat-import"
test -f "$pkg/integrations/codex/.mcp.json"
mkdir -p "$root/.agents/plugins" "$root/integrations"
cp -R "$pkg/integrations/codex" "$root/integrations/"
node - "$root" "$pkg" <<'JS'
const fs=require('fs'),[root,pkg]=process.argv.slice(2)
if(require(pkg+'/package.json').version!=='0.27.0')throw Error('version mismatch')
fs.writeFileSync(root+'/integrations/codex/.mcp.json',JSON.stringify({mcpServers:{'dsh-chat-import':{command:process.execPath,args:[pkg+'/bin/dsh-chat-import.mjs','mcp']}}},null,2))
JS
cat >"$root/.agents/plugins/marketplace.json" <<'JSON'
{
  "name": "dsh-chat-import-local",
  "plugins": [
    {
      "name": "dsh-chat-import",
      "source": { "source": "local", "path": "./integrations/codex" },
      "interface": { "displayName": "导入会话" }
    }
  ]
}
JSON
codex plugin marketplace add "$root"
codex plugin add dsh-chat-import@dsh-chat-import-local
