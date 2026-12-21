// test/grokbot.test.mjs — Grok Bot 转换器、发现层与 Grok Build / Grok Bot 纯函数导出往返单测
//
// 格式说明：Grok Bot 任务形态（grokbot-task-v1）是本仓库约定的互通契约，并非官方导出规范；
// 夹具全部为合成数据。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  convertGrokbotJson,
  convertGrokbuildJson,
  dshEventsToIR,
  isGrokbotPayload,
  validateSessionEvents,
} from '../lib/convert/index.mjs'
import {
  serializeGrokbotFromIR,
  serializeGrokbotJson,
  verifyGrokbotExport,
  serializeGrokbuildFromIR,
  verifyGrokbuildExport,
} from '../lib/export/index.mjs'
import { discoverLocalSessions } from '../lib/runtime/node-host.mjs'
import { makeCtx } from './_support/fake-host.mjs'
import { registerTools } from '../lib/tools.mjs'

const T = 1786000000000

function sampleGrokbotTaskJson() {
  return JSON.stringify({
    format: 'grokbot-task-v1',
    id: 'gb-task-001',
    title: '排查多云成本归因脚本',
    status: 'completed',
    cwd: '/workspace/finops-demo',
    createdAt: new Date(T).toISOString(),
    model: 'grok-bot-v1',
  })
}

function sampleGrokbotTranscriptJsonl() {
  return [
    JSON.stringify({ type: 'task_meta', id: 'gb-task-001', title: '排查多云成本归因脚本', cwd: '/workspace/finops-demo', createdAt: new Date(T).toISOString() }),
    JSON.stringify({ role: 'system', content: 'You are a helpful assistant.' }),
    JSON.stringify({ role: 'user', position: 0, content: [{ type: 'text', text: '检查账单对账脚本是否有漏算项' }] }),
    JSON.stringify({
      role: 'assistant',
      position: 1,
      model: 'grok-bot-v1',
      content: [
        { type: 'thinking', thinking: '先读取对账脚本并检查税费字段' },
        { type: 'text', text: '我来查看脚本。' },
        { type: 'tool_use', id: 'call_1', name: 'Read', input: { path: 'reconcile.py' } },
      ],
    }),
    JSON.stringify({
      role: 'user',
      position: 2,
      content: [{ type: 'tool_result', tool_use_id: 'call_1', name: 'Read', result: 'total = subtotal + tax' }],
    }),
    JSON.stringify({
      role: 'assistant',
      position: 3,
      content: [{ type: 'text', text: '脚本已包含税费字段，未发现漏算。' }],
    }),
  ].join('\n') + '\n'
}

test('convertGrokbotJson: 双文件模式（task.json + transcript.jsonl）完整还原轮次、推理、工具调用与结果', () => {
  const out = convertGrokbotJson(sampleGrokbotTaskJson(), sampleGrokbotTranscriptJsonl())
  assert.equal(out.skipReason, undefined)
  assert.equal(out.turns.length, 1)
  assert.equal(out.title, '排查多云成本归因脚本')
  assert.equal(out.meta.cwd, '/workspace/finops-demo')
  assert.equal(out.meta.sourceId, 'gb-task-001')
  assert.equal(out.filtered, 1) // system filtered by default
  assert.equal(validateSessionEvents(out.events).ok, true)
  // provider 不在 finishSession 顶层返回；与 grokbuild 同口径，钉在 assistant.message.source
  const asst = out.events.find((e) => e.type === 'assistant/message').data.message
  assert.equal(asst.source.provider, 'grokbot')

  const ir = dshEventsToIR({ meta: out.meta, events: out.events, title: out.title, provider: 'grokbot', model: 'grok-bot-v1' })
  assert.equal(ir.turns.length, 1)
  assert.equal(ir.turns[0].prompt, '检查账单对账脚本是否有漏算项')
  assert.equal(ir.turns[0].steps.length, 2)
  assert.ok(ir.turns[0].steps[0].content.some((b) => b.type === 'reasoning' && b.text.includes('税费')))
  assert.equal(ir.turns[0].steps[0].toolCalls.length, 1)
  assert.equal(ir.turns[0].steps[0].toolCalls[0].name, 'Read')
  assert.equal(ir.turns[0].steps[0].toolResults[0].content[0].text, 'total = subtotal + tax')
})

test('convertGrokbotJson: 单文件 JSON（readTranscript 风格内联 tool_use + tool_result）与 systemPrompt 开关', () => {
  const doc = {
    label: '任务线程 · 发布巡检',
    task: { id: 'T-99', cwd: '/workspace/release', systemPrompt: 'Keep output concise.' },
    messages: [
      { role: 'user', position: 0, content: [{ type: 'text', text: '跑一下构建检查' }] },
      {
        role: 'assistant',
        position: 1,
        content: [
          { type: 'thinking', thinking: '执行 npm run build' },
          { type: 'tool_use', id: 'tu_inline', name: 'Shell', input: { command: 'npm run build' } },
          { type: 'tool_result', tool_use_id: 'tu_inline', result: { ok: true, files: 26 } },
          { type: 'text', text: '构建检查通过。' },
        ],
      },
    ],
  }
  const raw = JSON.stringify(doc)
  assert.equal(isGrokbotPayload(raw), true)
  const out = convertGrokbotJson(raw, { importSystemPrompt: true })
  assert.equal(out.turns.length, 1)
  assert.equal(out.title, '任务线程 · 发布巡检')
  assert.equal(out.meta.cwd, '/workspace/release')
  // systemPrompt 经 synthesizeSession 注入为 plugin 环境声明，不在顶层字段返回
  const inject = out.events.find((e) => e.type === 'user/message' && e.data?.source?.kind === 'plugin')
  assert.ok(inject)
  const injectText = Array.isArray(inject.data.content)
    ? inject.data.content.map((b) => b.text || '').join('\n')
    : String(inject.data.content || '')
  assert.match(injectText, /Keep output concise/)
  assert.equal(validateSessionEvents(out.events).ok, true)
  const resultEv = out.events.find((e) => e.type === 'tool/result')
  assert.ok(resultEv)
  assert.match(resultEv.data.message.content[0].content[0].text, /"ok":true/)
})

test('convertGrokbotJson: 压缩边界、孤儿 tool_result、畸形行与非 grokbot 载荷跳过', () => {
  const jsonl = [
    JSON.stringify({ type: 'task_meta', id: 'gb-comp', title: '压缩测试' }),
    JSON.stringify({ role: 'user', content: '第一问' }),
    JSON.stringify({ role: 'assistant', content: '第一答' }),
    '{broken-json',
    JSON.stringify({ type: 'compaction', summary: '前情提要：已完成第一步' }),
    JSON.stringify({ role: 'user', content: '继续第二步' }),
    JSON.stringify({ role: 'tool', tool_use_id: 'orphan_id', content: 'ignored' }),
    JSON.stringify({ role: 'assistant', content: '第二步完成' }),
  ].join('\n')

  const compacted = convertGrokbotJson(jsonl)
  assert.equal(compacted.skipped, 1)
  assert.equal(compacted.droppedToolResults, 1)
  assert.equal(compacted.turns.length, 2)
  assert.equal(compacted.turns[0].shadowed, true)
  assert.equal(compacted.turns[1].compaction.summary, '前情提要：已完成第一步')

  const full = convertGrokbotJson(jsonl, { fullHistory: true })
  assert.equal(full.turns.length, 3)
  assert.equal(full.turns[0].shadowed, undefined)

  const empty = convertGrokbotJson('not json at all')
  assert.ok(empty.skipReason)
})

test('Grok Bot → Grok Build 纯函数导出与 convertGrokbuildJson 无损往返', () => {
  const gb = convertGrokbotJson(sampleGrokbotTaskJson(), sampleGrokbotTranscriptJsonl())
  const ir = dshEventsToIR({ meta: gb.meta, events: gb.events, title: gb.title, provider: 'grokbot', model: 'grok-bot-v1' })

  const exported = serializeGrokbuildFromIR(ir, { sessionId: 'grok-rt-1', cwd: '/workspace/finops-demo', sourceAgent: 'grokbot' })
  const check = verifyGrokbuildExport(exported.summaryJson, exported.chatHistoryJsonl)
  assert.equal(check.ok, true, check.errors.join('; '))
  assert.equal(check.stats.userTurns, 1)
  assert.equal(check.stats.toolCalls, 1)
  assert.equal(check.stats.toolResults, 1)

  const back = convertGrokbuildJson(exported.summaryJson, exported.chatHistoryJsonl)
  assert.equal(back.turns.length, 1)
  assert.equal(back.title, '排查多云成本归因脚本')
  assert.equal(back.meta.cwd, '/workspace/finops-demo')
  assert.equal(validateSessionEvents(back.events).ok, true)
})

test('Grok Build → Grok Bot 纯函数导出（目录 + 单文件 JSON）与 convertGrokbotJson 无损往返', () => {
  const summary = JSON.stringify({
    chat_format_version: 1,
    info: { id: 'grok-src-1', cwd: '/workspace/app' },
    generated_title: '优化路由性能',
    created_at: new Date(T).toISOString(),
    current_model_id: 'grok-code-1',
  })
  const chat = [
    JSON.stringify({ type: 'user', content: [{ type: 'text', text: '分析慢查询' }] }),
    JSON.stringify({ type: 'reasoning', id: 'rs_1', status: 'completed', summary: [{ type: 'summary_text', text: '先看索引' }] }),
    JSON.stringify({ type: 'assistant', content: '查索引定义', tool_calls: [{ id: 'tc_1', name: 'Grep', arguments: '{"pattern":"INDEX"}' }] }),
    JSON.stringify({ type: 'tool_result', tool_call_id: 'tc_1', content: 'schema.sql:12: CREATE INDEX' }),
    JSON.stringify({ type: 'assistant', content: '索引已命中。' }),
  ].join('\n')

  const gbIn = convertGrokbuildJson(summary, chat)
  const ir = dshEventsToIR({ meta: gbIn.meta, events: gbIn.events, title: gbIn.title, provider: 'grokbuild', model: gbIn.model })

  const outDir = serializeGrokbotFromIR(ir, { sessionId: 'bot-rt-1', sourceAgent: 'grokbuild' })
  assert.equal(verifyGrokbotExport(outDir.taskJson, outDir.transcriptJsonl).ok, true)
  const backDir = convertGrokbotJson(outDir.taskJson, outDir.transcriptJsonl)
  assert.equal(backDir.turns.length, 1)
  assert.equal(backDir.title, '优化路由性能')
  assert.equal(validateSessionEvents(backDir.events).ok, true)

  const outSingle = serializeGrokbotJson(ir, { sessionId: 'bot-rt-2', sourceAgent: 'grokbuild' })
  assert.equal(verifyGrokbotExport(outSingle.json).ok, true)
  const backSingle = convertGrokbotJson(outSingle.json)
  assert.equal(backSingle.turns.length, 1)
  assert.equal(backSingle.title, '优化路由性能')
})

test('grokbot 发现层：扫描任务目录与单文件任务，支持 GROK_BOT_HOME', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'grokbot-disc-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const botHome = join(root, '.grok-bot')
  const taskDir = join(botHome, 'tasks', 'gb-task-001')
  mkdirSync(taskDir, { recursive: true })
  writeFileSync(join(taskDir, 'task.json'), sampleGrokbotTaskJson())
  writeFileSync(join(taskDir, 'transcript.jsonl'), sampleGrokbotTranscriptJsonl())

  const singleFile = join(botHome, 'transcripts', 'standalone.json')
  mkdirSync(join(botHome, 'transcripts'), { recursive: true })
  writeFileSync(singleFile, JSON.stringify({
    format: 'grokbot-task-v1',
    id: 'gb-single-002',
    title: '单文件任务导出',
    cwd: '/workspace/single',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '总结变更' }] },
      { role: 'assistant', content: [{ type: 'text', text: '已完成总结。' }] },
    ],
  }))

  const scanned = await discoverLocalSessions({ format: 'grokbot', home: root, env: { GROK_BOT_HOME: botHome }, limit: 20 })
  assert.equal(scanned.total, 2)
  const ids = scanned.sessions.map((s) => s.sessionId).sort()
  assert.deepEqual(ids, ['gb-single-002', 'gb-task-001'])
})

test('DSH 插件 import_chat(format: grokbot)：单目录与单文件均可预览并导入落盘', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'grokbot-dsh-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const taskDir = join(root, 'task-01')
  mkdirSync(taskDir, { recursive: true })
  writeFileSync(join(taskDir, 'task.json'), sampleGrokbotTaskJson())
  writeFileSync(join(taskDir, 'transcript.jsonl'), sampleGrokbotTranscriptJsonl())

  // real:'stat' 让 fake fs 回退真实磁盘读临时夹具；registry 也落在可写临时目录
  const { ctx, registered, persistence } = makeCtx({}, { real: true })
  registerTools(ctx, join(root, '.reg'))
  const importChat = registered.find((d) => d.name === 'import_chat')
  assert.ok(importChat)
  assert.ok(importChat.parameters.properties.format.enum.includes('grokbot'))

  // import_chat 返回结构化对象：preview 带 title；正式导入带 sessionId/status（title 已钉进会话）
  const preview = await importChat.execute({ format: 'grokbot', path: taskDir, preview: true })
  assert.equal(preview.preview, true)
  assert.equal(preview.mode, 'single')
  assert.equal(preview.title, '排查多云成本归因脚本')
  assert.equal(preview.turns, 1)

  const before = persistence.sessions.size
  const res = await importChat.execute({ format: 'grokbot', path: taskDir })
  assert.equal(res.status, 'imported')
  assert.equal(res.sessionId, 'import-gb-task-001')
  assert.equal(res.turns, 1)
  assert.ok(persistence.sessions.size > before)
  const saved = persistence.sessions.get(res.sessionId)
  assert.ok(saved)
  assert.match(saved.events.find((e) => e.type === 'session/title').data.title, /排查多云成本归因脚本/)
})
