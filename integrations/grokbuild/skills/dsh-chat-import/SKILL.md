---
name: dsh-chat-import
description: Import Grok Bot tasks, Codex threads, Antigravity sessions, and other local AI coding agent histories into Grok Build, or export Grok Build sessions back to Grok Bot, Codex, and Antigravity.
---

# Chat Import for Grok Build

Use the `dsh-chat-import` MCP server or CLI to migrate conversation history bidirectionally between **Grok Build**, **Grok Bot**, **Codex**, and **Antigravity (AGY)**.

## Workflow

1. **Scan** local sessions with `chat_import_scan` (filter with `format: "grokbot"`, `"codex"`, `"antigravity"`, or `"grokbuild"`).
2. **Inspect** a session before importing using `chat_import_read` (`mode: "summary"` or `"turns"`).
3. **Import into Grok Build** using `chat_import_grokbuild` (pass `dryRun: true` first to preview, then `dryRun: false` to write into `~/.grok/sessions/<cwd>/<id>/`).
4. **Export to other agents**:
   - To **Grok Bot**: call `chat_import_grokbot` or run `dsh-chat-import migrate --to grokbot <path>`.
   - To **Codex**: call `chat_import_codex` or run `dsh-chat-import migrate --to codex <path>`.
   - To **Antigravity (AGY)**: call `chat_import_handoff` or run `dsh-chat-import migrate --to agy <path>`.
