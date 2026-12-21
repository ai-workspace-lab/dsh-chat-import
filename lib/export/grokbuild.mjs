// lib/export/grokbuild.mjs — Interchange v1 IR / DSH 会话事件 → Grok Build 原生会话目录（纯函数）
//
// 写出 Grok Build chat_format_version: 1 契约：
//   - summary.json（info.id / info.cwd / generated_title / session_summary / 时间戳 / current_model_id）
//   - chat_history.jsonl（system / user / reasoning / assistant / tool_result）
//
// 产出可直接被 convertGrokbuildJson(summaryJson, chatHistoryJsonl) 无损读回，
// 实现 Grok Bot / Codex / Antigravity / Claude / DSH → Grok Build 的跨智能体迁移。

import { randomUUID } from 'node:crypto'
import { dshEventsToIR } from '../convert/dsh-to-ir.mjs'
import { imageBlockFromSource } from '../convert/image.mjs'

function extractTextAndImages(blocks) {
  if (typeof blocks === 'string') return { text: blocks, images: [], skipped: 0 }
  if (!Array.isArray(blocks)) return { text: '', images: [], skipped: 0 }
  const texts = []
  const images = []
  let skipped = 0
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'text' && typeof b.text === 'string') {
      texts.push(b.text)
      continue
    }
    if (b.type === 'image') {
      const img = imageBlockFromSource(b)
      if (img && typeof img.data === 'string' && img.data) {
        const mediaType = typeof img.mediaType === 'string' && img.mediaType ? img.mediaType : 'image/png'
        images.push({ type: 'image', url: 'data:' + mediaType + ';base64,' + img.data })
      } else {
        skipped++
      }
      continue
    }
    if (b.type !== 'reasoning' && b.type !== 'tool-call') skipped++
  }
  return { text: texts.join('\n'), images, skipped }
}

/**
 * 将 Interchange v1 IR（或 DSH { meta, events }）序列化为 Grok Build 会话（summary.json + chat_history.jsonl）。
 */
export function serializeGrokbuildFromIR(input, opts = {}) {
  const ir = input && Array.isArray(input.turns) ? input : dshEventsToIR(input)
  if (!ir.turns || ir.turns.length === 0) throw new Error('无可导出内容')

  const id = opts.sessionId || randomUUID()
  const cwd = opts.cwd || (ir.meta && ir.meta.cwd) || '.'
  const createdMs = opts.timestamp ?? (ir.meta && ir.meta.createdAt) ?? Date.now()
  const createdIso = new Date(createdMs).toISOString()
  const updatedIso = new Date(opts.updatedAt ?? createdMs).toISOString()
  const sourceAgent = opts.sourceAgent || ir.provider || 'dsh'
  const title = opts.title || ir.title || (ir.turns[0] && ir.turns[0].prompt) || 'Imported session'
  const model = opts.model || ir.model || (ir.turns[0] && ir.turns[0].steps && ir.turns[0].steps[0] && ir.turns[0].steps[0].model) || undefined

  const records = []
  const stats = {
    turns: ir.turns.length,
    toolCalls: 0,
    toolResults: 0,
    reasoningBlocks: 0,
    missingOutputs: 0,
    skippedBlocks: 0,
    droppedToolResults: 0,
  }

  if (ir.systemPrompt) {
    records.push({ type: 'system', content: ir.systemPrompt })
  }

  if (opts.includeMigrationNotice !== false) {
    records.push({
      type: 'user',
      synthetic_reason: 'system_reminder',
      content: [{
        type: 'text',
        text: '[Environment migration: ' + sourceAgent + ' -> grokbuild] Imported history. Verify paths and tools before continuing.',
      }],
    })
  }

  const usedCallIds = new Set()
  let reasoningSeq = 0

  for (let turnIdx = 0; turnIdx < ir.turns.length; turnIdx++) {
    const turn = ir.turns[turnIdx]
    if (turn.compaction && turn.compaction.summary) {
      records.push({
        type: 'user',
        synthetic_reason: 'compaction_meta',
        content: [{ type: 'text', text: turn.compaction.summary }],
      })
    }

    const promptExtracted = extractTextAndImages(
      turn.promptBlocks && turn.promptBlocks.length ? turn.promptBlocks : turn.prompt,
    )
    stats.skippedBlocks += promptExtracted.skipped
    const userContent = []
    if (promptExtracted.text) userContent.push({ type: 'text', text: promptExtracted.text })
    for (const img of promptExtracted.images) userContent.push(img)
    if (userContent.length > 0) {
      records.push({ type: 'user', prompt_index: turnIdx, content: userContent })
    }

    for (const step of turn.steps || []) {
      const content = Array.isArray(step.content) ? step.content : []
      const reasoningTexts = []
      const assistantTexts = []

      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        if (block.type === 'reasoning' && typeof block.text === 'string' && block.text.trim()) {
          reasoningTexts.push(block.text)
        } else if (block.type === 'text' && typeof block.text === 'string') {
          assistantTexts.push(block.text)
        } else if (block.type !== 'tool-call') {
          stats.skippedBlocks++
        }
      }

      if (reasoningTexts.length > 0) {
        stats.reasoningBlocks += reasoningTexts.length
        records.push({
          type: 'reasoning',
          id: 'rs_' + (++reasoningSeq),
          status: 'completed',
          summary: reasoningTexts.map((text) => ({ type: 'summary_text', text })),
        })
      }

      const calls = step.toolCalls && step.toolCalls.length
        ? step.toolCalls
        : content.filter((b) => b && b.type === 'tool-call')
      const resultsMap = new Map((step.toolResults || []).map((r) => [r.toolCallId, r]))
      const emittedCalls = []

      for (const call of calls) {
        const callId = call.id && !usedCallIds.has(call.id) ? call.id : randomUUID()
        usedCallIds.add(callId)
        emittedCalls.push({
          sourceId: call.id,
          id: callId,
          name: call.name || 'unknown',
          arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
        })
      }

      if (assistantTexts.length > 0 || emittedCalls.length > 0) {
        const rec = {
          type: 'assistant',
          content: assistantTexts.join('\n'),
        }
        if (emittedCalls.length > 0) {
          rec.tool_calls = emittedCalls.map(({ id: cid, name, arguments: args }) => ({ id: cid, name, arguments: args }))
        }
        if (step.model) rec.model_id = step.model
        records.push(rec)
      }

      for (const call of emittedCalls) {
        stats.toolCalls++
        const result = resultsMap.get(call.sourceId)
        resultsMap.delete(call.sourceId)
        if (!result) stats.missingOutputs++
        const extracted = extractTextAndImages(result ? result.content : '')
        stats.skippedBlocks += extracted.skipped
        const tr = {
          type: 'tool_result',
          tool_call_id: call.id,
          content: extracted.text,
        }
        if (extracted.images.length > 0) tr.images = extracted.images
        records.push(tr)
        stats.toolResults++
      }

      stats.droppedToolResults += resultsMap.size
    }
  }

  const summary = {
    chat_format_version: 1,
    info: { id, cwd },
    generated_title: title,
    session_summary: title,
    created_at: createdIso,
    updated_at: updatedIso,
    last_active_at: updatedIso,
    ...(model ? { current_model_id: model } : {}),
    originator: 'dsh-chat-import',
    source_agent: sourceAgent,
  }

  const summaryJson = JSON.stringify(summary, null, 2) + '\n'
  const chatHistoryJsonl = records.map((r) => JSON.stringify(r)).join('\n') + '\n'
  const degradations = ['missingOutputs', 'skippedBlocks', 'droppedToolResults']
    .filter((code) => stats[code] > 0)
    .map((code) => ({ code, count: stats[code] }))

  return {
    summary: {
      id,
      sourceAgent,
      title,
      cwd,
      turns: stats.turns,
      toolCalls: stats.toolCalls,
      reasoningBlocks: stats.reasoningBlocks,
    },
    summaryDoc: summary,
    summaryJson,
    chatHistoryJsonl,
    records,
    stats,
    degradations,
  }
}

/**
 * 校验导出的 Grok Build summary.json + chat_history.jsonl 是否满足最小可恢复契约。
 */
export function verifyGrokbuildExport(summaryJson, chatHistoryJsonl) {
  const errors = []
  const warnings = []
  let summary = null
  try {
    summary = typeof summaryJson === 'string' ? JSON.parse(summaryJson) : summaryJson
  } catch (err) {
    errors.push('summary.json 非法 JSON: ' + err.message)
  }
  if (summary && typeof summary === 'object') {
    if (!summary.info || typeof summary.info.id !== 'string' || !summary.info.id) {
      errors.push('summary.json 缺少 info.id')
    }
    if (summary.chat_format_version !== 1) {
      warnings.push('summary.json chat_format_version !== 1')
    }
  } else if (errors.length === 0) {
    errors.push('summary.json 不是对象')
  }

  const lines = typeof chatHistoryJsonl === 'string'
    ? chatHistoryJsonl.split(/\r?\n/).filter((l) => l.trim().length > 0)
    : []
  if (lines.length === 0) errors.push('chat_history.jsonl 为空')

  let userTurns = 0
  const called = new Set()
  const resolved = new Set()
  for (let i = 0; i < lines.length; i++) {
    let rec
    try {
      rec = JSON.parse(lines[i])
    } catch {
      errors.push('chat_history.jsonl 第 ' + (i + 1) + ' 行非法 JSON')
      continue
    }
    if (!rec || typeof rec !== 'object') {
      errors.push('chat_history.jsonl 第 ' + (i + 1) + ' 行不是对象')
      continue
    }
    const kind = rec.type || rec.role
    if (kind === 'user' && (!rec.synthetic_reason || rec.synthetic_reason === 'human')) userTurns++
    if (kind === 'assistant' && Array.isArray(rec.tool_calls)) {
      for (const tc of rec.tool_calls) {
        if (tc && typeof tc.id === 'string' && tc.id) called.add(tc.id)
      }
    }
    if (kind === 'tool_result' && typeof rec.tool_call_id === 'string' && rec.tool_call_id) {
      resolved.add(rec.tool_call_id)
    }
  }

  if (userTurns === 0) errors.push('chat_history.jsonl 缺少人类 user 轮次')
  for (const cid of called) {
    if (!resolved.has(cid)) errors.push('工具调用缺少配对 tool_result: ' + cid)
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats: { lines: lines.length, userTurns, toolCalls: called.size, toolResults: resolved.size },
  }
}
