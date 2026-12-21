// lib/export/grokbot.mjs — Interchange v1 IR / DSH 会话事件 → Grok Bot 任务/会话归档（纯函数）
//
// 写出约定的 Grok Bot 任务目录契约（grokbot-task-v1；非官方导出规范，见 convert/grokbot.mjs）：
//   - task.json（id / title / status / cwd / createdAt / updatedAt / originator / sourceAgent / model）
//   - transcript.jsonl（task_meta 头 + 逐条 user / assistant / compaction 消息，保留 thinking / tool_use / tool_result）
// 同时提供 serializeGrokbotJson 单文件 JSON 导出，供便携传输或直接被 convertGrokbotJson 再导入。

import { randomUUID } from 'node:crypto'
import { dshEventsToIR } from '../convert/dsh-to-ir.mjs'
import { imageBlockFromSource } from '../convert/image.mjs'

function parseArgsObject(args) {
  if (args && typeof args === 'object') return args
  if (typeof args !== 'string' || !args.trim()) return {}
  try {
    const parsed = JSON.parse(args)
    return parsed && typeof parsed === 'object' ? parsed : { raw: args }
  } catch {
    return { raw: args }
  }
}

function normalizeBlocks(blocks) {
  if (typeof blocks === 'string') return { items: blocks ? [{ type: 'text', text: blocks }] : [], skipped: 0 }
  if (!Array.isArray(blocks)) return { items: [], skipped: 0 }
  const items = []
  let skipped = 0
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'text' && typeof b.text === 'string') {
      items.push({ type: 'text', text: b.text })
    } else if (b.type === 'image') {
      const img = imageBlockFromSource(b)
      if (img && typeof img.data === 'string' && img.data) {
        items.push({ type: 'image', mediaType: img.mediaType || 'image/png', data: img.data })
      } else {
        skipped++
      }
    } else if (b.type !== 'reasoning' && b.type !== 'tool-call') {
      skipped++
    }
  }
  return { items, skipped }
}

/**
 * 将 Interchange v1 IR（或 DSH { meta, events }）序列化为 Grok Bot 任务（task.json + transcript.jsonl）。
 */
export function serializeGrokbotFromIR(input, opts = {}) {
  const ir = input && Array.isArray(input.turns) ? input : dshEventsToIR(input)
  if (!ir.turns || ir.turns.length === 0) throw new Error('无可导出内容')

  const id = opts.sessionId || opts.taskId || randomUUID()
  const cwd = opts.cwd || (ir.meta && ir.meta.cwd) || '.'
  const createdMs = opts.timestamp ?? (ir.meta && ir.meta.createdAt) ?? Date.now()
  const createdIso = new Date(createdMs).toISOString()
  const updatedIso = new Date(opts.updatedAt ?? createdMs).toISOString()
  const sourceAgent = opts.sourceAgent || ir.provider || 'dsh'
  const title = opts.title || ir.title || (ir.turns[0] && ir.turns[0].prompt) || 'Imported task'
  const model = opts.model || ir.model || (ir.turns[0] && ir.turns[0].steps && ir.turns[0].steps[0] && ir.turns[0].steps[0].model) || undefined

  const task = {
    format: 'grokbot-task-v1',
    id,
    title,
    status: opts.status || 'imported',
    cwd,
    createdAt: createdIso,
    updatedAt: updatedIso,
    originator: 'dsh-chat-import',
    sourceAgent,
    ...(model ? { model } : {}),
  }

  const messages = []
  const stats = {
    turns: ir.turns.length,
    toolCalls: 0,
    toolResults: 0,
    reasoningBlocks: 0,
    missingOutputs: 0,
    skippedBlocks: 0,
    droppedToolResults: 0,
  }

  let position = 0
  if (ir.systemPrompt) {
    messages.push({ role: 'system', position: position++, content: ir.systemPrompt, timestamp: createdIso })
  }

  const usedCallIds = new Set()

  for (const turn of ir.turns) {
    if (turn.compaction && turn.compaction.summary) {
      messages.push({ type: 'compaction', position: position++, summary: turn.compaction.summary, timestamp: createdIso })
    }

    const promptNorm = normalizeBlocks(
      turn.promptBlocks && turn.promptBlocks.length ? turn.promptBlocks : turn.prompt,
    )
    stats.skippedBlocks += promptNorm.skipped
    if (promptNorm.items.length > 0) {
      messages.push({
        role: 'user',
        position: position++,
        content: promptNorm.items,
        timestamp: createdIso,
      })
    }

    for (const step of turn.steps || []) {
      const content = Array.isArray(step.content) ? step.content : []
      const assistantBlocks = []

      for (const b of content) {
        if (!b || typeof b !== 'object') continue
        if (b.type === 'reasoning' && typeof b.text === 'string' && b.text.trim()) {
          assistantBlocks.push({ type: 'thinking', thinking: b.text })
          stats.reasoningBlocks++
        } else if (b.type === 'text' && typeof b.text === 'string' && b.text) {
          assistantBlocks.push({ type: 'text', text: b.text })
        } else if (b.type === 'image') {
          const img = imageBlockFromSource(b)
          if (img && img.data) assistantBlocks.push({ type: 'image', mediaType: img.mediaType || 'image/png', data: img.data })
          else stats.skippedBlocks++
        } else if (b.type !== 'tool-call') {
          stats.skippedBlocks++
        }
      }

      const calls = step.toolCalls && step.toolCalls.length
        ? step.toolCalls
        : content.filter((b) => b && b.type === 'tool-call')
      const resultsMap = new Map((step.toolResults || []).map((r) => [r.toolCallId, r]))
      const emittedCalls = []

      for (const call of calls) {
        const callId = call.id && !usedCallIds.has(call.id) ? call.id : randomUUID()
        usedCallIds.add(callId)
        emittedCalls.push({ sourceId: call.id, id: callId, name: call.name || 'unknown' })
        assistantBlocks.push({
          type: 'tool_use',
          id: callId,
          name: call.name || 'unknown',
          input: parseArgsObject(call.arguments),
        })
        stats.toolCalls++
      }

      if (assistantBlocks.length > 0) {
        messages.push({
          role: 'assistant',
          position: position++,
          ...(step.model ? { model: step.model } : {}),
          content: assistantBlocks,
          timestamp: createdIso,
        })
      }

      if (emittedCalls.length > 0) {
        const toolBlocks = []
        for (const call of emittedCalls) {
          const res = resultsMap.get(call.sourceId)
          resultsMap.delete(call.sourceId)
          if (!res) stats.missingOutputs++
          const resNorm = normalizeBlocks(res ? res.content : '')
          stats.skippedBlocks += resNorm.skipped
          const hasImage = resNorm.items.some((i) => i.type === 'image')
          const resultVal = hasImage ? resNorm.items : resNorm.items.map((i) => i.text).join('\n')
          toolBlocks.push({
            type: 'tool_result',
            tool_use_id: call.id,
            name: call.name,
            result: resultVal,
            ...(res && res.isError ? { is_error: true } : {}),
          })
          stats.toolResults++
        }
        messages.push({
          role: 'user',
          position: position++,
          content: toolBlocks,
          timestamp: createdIso,
        })
      }

      stats.droppedToolResults += resultsMap.size
    }
  }

  const records = [{ type: 'task_meta', ...task }, ...messages]
  const taskJson = JSON.stringify(task, null, 2) + '\n'
  const transcriptJsonl = records.map((r) => JSON.stringify(r)).join('\n') + '\n'
  const degradations = ['missingOutputs', 'skippedBlocks', 'droppedToolResults']
    .filter((code) => stats[code] > 0)
    .map((code) => ({ code, count: stats[code] }))

  return {
    task,
    taskJson,
    transcriptJsonl,
    messages,
    records,
    summary: {
      id,
      sourceAgent,
      title,
      cwd,
      turns: stats.turns,
      toolCalls: stats.toolCalls,
      reasoningBlocks: stats.reasoningBlocks,
    },
    stats,
    degradations,
  }
}

/**
 * 单文件 JSON 形态导出（便于便携归档与直接再导入）。
 */
export function serializeGrokbotJson(input, opts = {}) {
  const out = serializeGrokbotFromIR(input, opts)
  const document = { ...out.task, messages: out.messages }
  return {
    json: JSON.stringify(document, null, 2) + '\n',
    document,
    summary: out.summary,
    stats: out.stats,
    degradations: out.degradations,
  }
}

/**
 * 校验导出的 Grok Bot task.json + transcript.jsonl（或单文件 JSON）是否合法。
 */
export function verifyGrokbotExport(taskJson, transcriptJsonl) {
  const errors = []
  const warnings = []
  let task = null
  try {
    task = typeof taskJson === 'string' ? JSON.parse(taskJson) : taskJson
  } catch (err) {
    errors.push('task.json 非法 JSON: ' + err.message)
  }
  if (task && typeof task === 'object') {
    if (typeof task.id !== 'string' || !task.id) errors.push('task.json 缺少 id')
    if (task.format !== 'grokbot-task-v1') warnings.push('task.json format !== grokbot-task-v1')
  } else if (errors.length === 0) {
    errors.push('task.json 不是对象')
  }

  let messages = []
  if (transcriptJsonl !== undefined) {
    const lines = typeof transcriptJsonl === 'string'
      ? transcriptJsonl.split(/\r?\n/).filter((l) => l.trim().length > 0)
      : []
    if (lines.length === 0) errors.push('transcript.jsonl 为空')
    for (let i = 0; i < lines.length; i++) {
      try {
        const rec = JSON.parse(lines[i])
        if (rec && typeof rec === 'object') messages.push(rec)
        else errors.push('transcript.jsonl 第 ' + (i + 1) + ' 行不是对象')
      } catch {
        errors.push('transcript.jsonl 第 ' + (i + 1) + ' 行非法 JSON')
      }
    }
  } else if (task && Array.isArray(task.messages)) {
    messages = task.messages
  }

  let userTurns = 0
  const called = new Set()
  const resolved = new Set()
  for (const m of messages) {
    if (m.role === 'user') {
      const blocks = Array.isArray(m.content) ? m.content : []
      const hasText = typeof m.content === 'string'
        ? m.content.trim().length > 0
        : blocks.some((b) => b && (b.type === 'text' || b.type === 'image'))
      if (hasText) userTurns++
      for (const b of blocks) {
        if (b && b.type === 'tool_result' && b.tool_use_id) resolved.add(b.tool_use_id)
      }
    } else if (m.role === 'assistant' && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b && b.type === 'tool_use' && b.id) called.add(b.id)
      }
    }
  }

  if (userTurns === 0) errors.push('缺少人类 user 消息')
  for (const cid of called) {
    if (!resolved.has(cid)) errors.push('工具调用缺少配对 tool_result: ' + cid)
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats: { records: messages.length, userTurns, toolCalls: called.size, toolResults: resolved.size },
  }
}
