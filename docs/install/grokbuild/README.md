# Chat Import 安装到 Grok Build

需要 Node.js 22.13 或更新版本。下载同目录的 `install.sh` 后运行：

```sh
bash ./install.sh
```

或直接使用 CLI 安装：

```sh
npx -y @ai-workspace-lab/dsh-chat-import install --target grokbuild --force
```

安装后会把 `dsh-chat-import` MCP 服务注册到 `~/.grok/mcp.json` 并安装 `~/.grok/skills/dsh-chat-import/SKILL.md`。

## 常用双向互导命令

- 导入 Grok Bot 任务到 Grok Build：
  ```sh
  dsh-chat-import migrate --to grokbuild /path/to/grokbot-task --from grokbot
  ```
- Grok Build ↔ Codex：
  ```sh
  dsh-chat-import migrate --to codex ~/.grok/sessions/<cwd>/<session_id> --from grokbuild
  dsh-chat-import migrate --to grokbuild ~/.codex/sessions/.../rollout-*.jsonl --from codex
  ```
- Grok Build ↔ Antigravity（AGY）：
  ```sh
  dsh-chat-import migrate --to agy ~/.grok/sessions/<cwd>/<session_id> --from grokbuild
  dsh-chat-import migrate --to grokbuild ~/.gemini/antigravity/brain/<id> --from antigravity
  ```
- 启动本机批量互导面板：
  ```sh
  dsh-chat-import ui --target grokbuild
  ```
