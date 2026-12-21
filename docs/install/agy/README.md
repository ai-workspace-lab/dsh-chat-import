# Chat Import 安装到 Antigravity（AGY）

需要 Node.js 22.13 或更新版本，以及 Antigravity 和 agy CLI。下载同目录的 `install.sh` 后，在下载目录运行以下命令。npm 源安装须等 0.27.0 上架。

```sh
bash ./install.sh
```

1. 在 Antigravity 右侧打开 Plugins → Chat Import。
2. 来源选 Codex。先用「仅交接包」验证 Markdown、JSON 和导入历史。
3. 再选「AGY 左侧会话 + 交接包」，核对新会话是否出现在左栏，并打开验证历史内容。

## 界面预览

<table>
  <tr>
    <td align="center" width="50%"><img src="../../screenshots/agy-plugin-entry.png" alt="Antigravity 插件入口 —— Plugins → Chat Import" /><br /><sub>入口：右侧 <b>Plugins → Chat Import</b></sub></td>
    <td align="center" width="50%"><img src="../../screenshots/agy-import-panel.png" alt="Antigravity 导入面板 —— 从 Codex 导入到 AGY 左侧会话 + 交接包" /><br /><sub>面板：选择来源（如 Codex）并导入到 <b>AGY 左侧会话 + 交接包</b></sub></td>
  </tr>
</table>

本地 0.27.0 发布包已在隔离环境通过严格校验，插件服务从 Codex 样例生成了 Markdown 和 JSON，导入历史可查。npm 安装复测及 AGY 左栏原生会话仍待验证。可以用同一个脚本安装本地包，运行 `bash ./install.sh /绝对路径/ai-workspace-lab-dsh-chat-import-0.27.0.tgz`。
