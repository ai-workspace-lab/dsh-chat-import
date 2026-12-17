// lib/runtime/agy-sidecar.mjs — AGY 边栏便捷面板（零三方依赖 HTTP Sidecar）
//
// 为 Antigravity 辅助边栏（SIDECAR_UI_ENTRYPOINT_AUX_PANE）提供轻量 Web UI：
//   - 扫描本地 30+ 编程智能体会话（GET /api/scan）
//   - 预览会话摘要（GET /api/read?path=...&format=...）
//   - 一键生成 AGY 交接包（POST /api/handoff）

import { createServer } from 'node:http'
import { serializeHandoffBundle } from '../export/handoff-bundle.mjs'
import { createAgyHandoff } from './agy-handoff.mjs'
import { discoverLocalSessions } from './node-host.mjs'
import { readSessionAsIR } from './session-reader.mjs'

const HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>DSH Chat Import</title>
<style>
  :root { color-scheme: dark light; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; }
  body { margin: 0; padding: 14px; font-size: 13px; background: #141416; color: #ececf1; }
  h2 { margin: 0 0 10px; font-size: 15px; display: flex; justify-content: space-between; align-items: center; }
  .bar { display: flex; gap: 6px; margin-bottom: 10px; }
  input, select, button { font: inherit; padding: 6px 8px; border-radius: 6px; border: 1px solid #32323a; background: #1e1e24; color: inherit; }
  input { flex: 1; min-width: 0; }
  button { cursor: pointer; background: #2c5be8; border-color: #2c5be8; color: #fff; font-weight: 600; }
  button.sec { background: #26262e; border-color: #383844; }
  .list { display: flex; flex-direction: column; gap: 8px; }
  .card { border: 1px solid #2b2b34; border-radius: 8px; padding: 10px; background: #1a1a20; }
  .title { font-weight: 600; margin-bottom: 4px; word-break: break-word; }
  .meta { font-size: 11px; color: #9c9ca8; margin-bottom: 8px; word-break: break-all; }
  .actions { display: flex; gap: 6px; }
  pre { white-space: pre-wrap; word-break: break-word; background: #101014; border: 1px solid #2b2b34; padding: 10px; border-radius: 8px; font-size: 12px; max-height: 360px; overflow: auto; }
  .status { font-size: 12px; color: #9ee493; margin: 6px 0; }
</style>
</head>
<body>
  <h2><span>跨智能体会话导入</span><button class="sec" onclick="scan()">刷新</button></h2>
  <div class="bar">
    <input id="q" placeholder="搜索标题 / 项目 / 路径..." onkeydown="if(event.key==='Enter')scan()">
    <select id="fmt" onchange="scan()">
      <option value="">全部来源</option>
      <option value="codex">Codex</option>
      <option value="antigravity">Antigravity</option>
      <option value="grokbuild">Grok Build</option>
      <option value="opencode">opencode</option>
      <option value="claude">Claude Code</option>
      <option value="dsh4">DSH</option>
    </select>
    <button onclick="scan()">搜索</button>
  </div>
  <div id="status" class="status"></div>
  <div id="preview"></div>
  <div id="list" class="list"></div>
<script>
async function scan() {
  const q = document.getElementById('q').value.trim();
  const fmt = document.getElementById('fmt').value;
  document.getElementById('status').textContent = '正在扫描本地会话...';
  const params = new URLSearchParams({ limit: '25' });
  if (q) params.set('query', q);
  if (fmt) params.set('format', fmt);
  const res = await fetch('/api/scan?' + params.toString());
  const data = await res.json();
  document.getElementById('status').textContent = '共发现 ' + data.total + ' 条，显示 ' + data.returned + ' 条';
  const list = document.getElementById('list');
  list.innerHTML = '';
  for (const s of data.sessions || []) {
    const el = document.createElement('div');
    el.className = 'card';
    el.innerHTML = '<div class="title"></div><div class="meta"></div><div class="actions"></div>';
    el.querySelector('.title').textContent = s.title || s.sessionId || '(无标题)';
    el.querySelector('.meta').textContent = '[' + s.format + '] ' + (s.cwd || s.project || '') + ' · ' + s.sourcePath;
    const bRead = document.createElement('button');
    bRead.className = 'sec';
    bRead.textContent = '预览摘要';
    bRead.onclick = () => preview(s);
    const bHandoff = document.createElement('button');
    bHandoff.textContent = '生成 AGY 交接包';
    bHandoff.onclick = () => handoff(s);
    el.querySelector('.actions').append(bRead, bHandoff);
    list.appendChild(el);
  }
}
async function preview(s) {
  document.getElementById('status').textContent = '正在读取摘要...';
  const params = new URLSearchParams({ path: s.sourcePath, format: s.format, sessionId: s.sessionId || '' });
  const res = await fetch('/api/read?' + params.toString());
  const data = await res.json();
  document.getElementById('status').textContent = data.error ? ('失败: ' + data.error) : '摘要已加载';
  document.getElementById('preview').innerHTML = data.markdown ? '<pre></pre>' : '';
  if (data.markdown) document.getElementById('preview').querySelector('pre').textContent = data.markdown;
}
async function handoff(s) {
  document.getElementById('status').textContent = '正在生成交接包...';
  const res = await fetch('/api/handoff', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: s.sourcePath, format: s.format, sessionId: s.sessionId || undefined }),
  });
  const data = await res.json();
  document.getElementById('status').textContent = data.error
    ? ('失败: ' + data.error)
    : ('已生成交接包: ' + data.markdownPath);
}
scan();
</script>
</body>
</html>`

function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(obj))
}

async function readBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  const raw = Buffer.concat(chunks).toString('utf8')
  return raw ? JSON.parse(raw) : {}
}

export function startAgySidecar({ port = Number(process.env.PORT) || 0, host = '127.0.0.1' } = {}) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${host}`)
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(HTML)
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/scan') {
        const limit = Number(url.searchParams.get('limit')) || 25
        const out = await discoverLocalSessions({
          format: url.searchParams.get('format') || undefined,
          query: url.searchParams.get('query') || undefined,
          limit,
        })
        sendJson(res, 200, out)
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/read') {
        const p = url.searchParams.get('path')
        const format = url.searchParams.get('format') || undefined
        const sessionId = url.searchParams.get('sessionId') || undefined
        const read = await readSessionAsIR({ path: p, format, sessionId })
        const bundle = serializeHandoffBundle(read.ir, { targetAgent: 'antigravity', maxTurns: 3 })
        sendJson(res, 200, { summary: bundle.summary, markdown: bundle.markdown })
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/handoff') {
        const body = await readBody(req)
        const out = await createAgyHandoff({
          path: body.path,
          format: body.format,
          sessionId: body.sessionId,
          dryRun: false,
        })
        sendJson(res, 200, out)
        return
      }
      sendJson(res, 404, { error: 'Not found' })
    } catch (err) {
      sendJson(res, 500, { error: String((err && err.message) || err) })
    }
  })

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      resolve(server)
    })
  })
}
