# Chat Import 安装到 GPT Codex

需要 Node.js 22.13 或更新版本，以及支持 `codex plugin` 的 Codex CLI。下载同目录的 `install.sh` 后，在下载目录运行以下命令。npm 源安装须等 0.27.0 上架。

```sh
bash ./install.sh
```

脚本从安装包复制 Codex 插件，注册本地插件市场，再安装「导入会话」。若以前另行配置过同名 MCP 服务，它可能遮蔽插件注册。备份配置后移除旧的 `[mcp_servers.dsh-chat-import]` 注册，保留插件。

1. 在 Codex 右侧打开「导入会话」。
2. 来源选 Antigravity，目标选「Codex 原生会话」。预览、勾选测试会话，点「导入所选」。
3. 打开导入的会话，追问一个只有历史消息能回答的问题。若选择了项目，再核对左栏归属。

## 界面预览

<table>
  <tr>
    <td align="center" width="50%"><img src="../../screenshots/codex-plugin-entry.png" alt="Codex 插件入口 —— 在右侧新增标签页菜单打开导入会话" /><br /><sub>入口：右侧新增标签页菜单 → <b>导入会话</b></sub></td>
    <td align="center" width="50%"><img src="../../screenshots/codex-import-panel.png" alt="Codex 导入面板 —— 从 Antigravity 导入到 Codex 原生会话" /><br /><sub>面板：选择来源（如 Antigravity）并导入为 <b>Codex 原生会话</b></sub></td>
  </tr>
</table>

本地 0.27.0 发布包已在隔离环境验证插件注册及两条样例会话的导入、列出、读取和恢复。npm 安装复测和桌面自动归组仍待验证。可以用同一个脚本安装本地包，运行 `bash ./install.sh /绝对路径/ai-workspace-lab-dsh-chat-import-0.27.0.tgz`。
