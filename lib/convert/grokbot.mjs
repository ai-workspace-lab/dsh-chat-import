// lib/convert/grokbot.mjs — Grok Bot 任务/会话（task.json + transcript.jsonl 或单文件 JSON/JSONL）→ DSH 会话（纯函数）
//
// 格式依据：本仓库与本机均未发现官方 Grok Bot 任务导出规范；以下是基于常见 Agent
// 导出形态（messages 数组 / JSONL 角色记录 / task 元信息头）约定的互通契约
// （format: 'grokbot-task-v1'）。默认发现根 ~/.grok-bot/{tasks,sessions,transcripts}
// 与 GROK_BOT_HOME 同属约定，可用真实 Grok Bot 导出再校准。
//
// 支持三种等价形态（统一走 convertGrokbotJson）：
//   1. 会话目录：task.json（任务元信息）+ transcript.jsonl / messages.jsonl
//   2. 单文件 JSON：{ id/taskId/key, title, cwd, status, createdAt, messages/transcript/events: [...] }
//      或 { task: { ... }, messages: [...] }（含 readTranscript 导出的 { label, messages } 形状）
//   3. 单文件 JSONL：可选首行 { type: 'task_meta' | 'session_meta' | 'meta', ... } + 逐条消息记录
//
// 角色与内容块：
//   user / human        文本 + 图片块；若仅含 tool_result 块则归位到对应调用步骤，不新开轮
//   assistant / model   text / thinking / reasoning / tool_use / tool-call / tool_calls（及内联 tool_result）
//   tool / tool_result  独立工具结果记录，按 tool_use_id / toolCallId / call_id 挂回对应步骤
//   system              默认 filtered++；importSystemPrompt:true 时收集为 systemPrompt
//   compaction          原生压缩检查点（fullHistory:true 时按普通 user 导入）

import {
  SESSION_FORMAT_VERSION,
  finishSession,
  mapContentBlock,
  mintSessionId,
  parseJsonlLines,
  parseTime,
} from './core.mjs'
import { IMAGE_PLACEHOLDER, imageBlockFromSource } from './image.mjs'
import { isInjectedTopic, stripUserQueryWrapper } from './inject.mjs'
import { createTurns, shadowTurns } from './ir.mjs'
import { normalizeTitle, skipResult } from './util.mjs'

function firstValidTime(...values) {
  for (const v of values) {
    if (v === undefined || v === null || v === '') continue
    return parseTime(v)
  }
  return null
}

function asString(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : ''
}

function extractTaskMeta(obj) {
  if (!obj || typeof obj !== 'object') return {}
  const nested = obj.task && typeof obj.task === 'object' ? obj.task : null
  const info = obj.info && typeof obj.info === 'object' ? obj.info : null
  const pick = (...keys) => {
    for (const src of [nested, info, obj]) {
      if (!src) continue
      for (const k of keys) {
        if (src[k] !== undefined && src[k] !== null && src[k] !== '') return src[k]
      }
    }
    return undefined
  }
  return {
    id: asString(pick('id', 'taskId', 'task_id', 'key', 'sessionId', 'session_id')),
    title: asString(pick('title', 'name', 'subject', 'label', 'generated_title', 'session_summary')),
    cwd: asString(pick('cwd', 'workspace', 'workingDirectory', 'working_directory')),
    createdAt: firstValidTime(pick('createdAt', 'created_at', 'startedAt', 'started_at'), pick('updatedAt', 'updated_at', 'lastActiveAt', 'last_active_at')),
    model: asString(pick('model', 'modelId', 'model_id', 'current_model_id')),
    status: asString(pick('status', 'state')),
    systemPrompt: asString(pick('systemPrompt', 'system_prompt')),
    format: asString(pick('format', 'kind', 'schema')),
  }
}

function mergeMeta(a, b) {
  return {
    id: a.id || b.id || '',
    title: a.title || b.title || '',
    cwd: a.cwd || b.cwd || '',
    createdAt: a.createdAt ?? b.createdAt ?? null,
    model: a.model || b.model || '',
    status: a.status || b.status || '',
    systemPrompt: a.systemPrompt || b.systemPrompt || '',
    format: a.format || b.format || '',
  }
}

function stringifyToolResult(val) {
  if (typeof val === 'string') return val
  if (val === undefined || val === null) return ''
  try {
    return JSON.stringify(val)
  } catch {
    return String(val)
  }
}

function mapToolResultBlocks(raw) {
  if (Array.isArray(raw)) {
    const out = []
    for (const item of raw) {
      if (!item || typeof item !== 'object') {
        if (typeof item === 'string' && item) out.push({ type: 'text', text: item })
        continue
      }
      if (item.type === 'image') {
        const img = imageBlockFromSource(item)
        if (img) out.push(img)
        else out.push({ type: 'text', text: IMAGE_PLACEHOLDER })
        continue
      }
      const mapped = mapContentBlock(item)
      if (mapped) out.push(mapped)
      else if (typeof item.text === 'string' && item.text) out.push({ type: 'text', text: item.text })
    }
    return out
  }
  const text = stringifyToolResult(raw)
  return text ? [{ type: 'text', text }] : []
}

function normalizeToolCall(raw, fallbackIdx) {
  if (!raw || typeof raw !== 'object') return null
  const fn = raw.function && typeof raw.function === 'object' ? raw.function : null
  const name = asString(raw.name || (fn && fn.name))
  if (!name) return null
  const id = asString(raw.id || raw.call_id || raw.callId || raw.tool_use_id) || ('gb_call_' + fallbackIdx)
  const rawArgs = raw.arguments ?? (fn && fn.arguments) ?? raw.input
  const args = typeof rawArgs === 'string'
    ? rawArgs
    : rawArgs === undefined || rawArgs === null
      ? '{}'
      : JSON.stringify(rawArgs)
  return { type: 'tool-call', id, name, arguments: args }
}

function parseInputPayload(primaryText, secondaryText) {
  let meta = {}
  const records = []
  let skipped = 0
  const skippedLines = []
  const secrets = []

  const consumeJsonObject = (obj) => {
    if (!obj || typeof obj !== 'object') return false
    meta = mergeMeta(meta, extractTaskMeta(obj))
    const list = Array.isArray(obj.messages) ? obj.messages
      : Array.isArray(obj.transcript) ? obj.transcript
      : Array.isArray(obj.events) ? obj.events
      : Array.isArray(obj.history) ? obj.history
      : null
    if (list) {
      for (const item of list) {
        if (item && typeof item === 'object') records.push(item)
      }
      return true
    }
    return false
  }

  const consumeText = (raw, preferMetaOnly = false) => {
    if (typeof raw !== 'string' || !raw.trim()) return
    const trimmed = raw.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (item && typeof item === 'object') records.push(item)
          }
          return
        }
        if (parsed && typeof parsed === 'object') {
          const hadList = consumeJsonObject(parsed)
          if (hadList || preferMetaOnly) return
          // Single JSONL-style object line
          if (parsed.role || parsed.type) {
            records.push(parsed)
            return
          }
        }
      } catch {
        // Fall through to JSONL parsing
      }
    }
    const parsed = parseJsonlLines(raw, { requireObject: true })
    skipped += parsed.skipped
    skippedLines.push(...parsed.skippedLines)
    secrets.push(...parsed.secrets)
    for (const rec of parsed.recs) {
      if (!rec || typeof rec !== 'object') continue
      if (rec.type === 'task_meta' || rec.type === 'session_meta' || rec.type === 'meta') {
        meta = mergeMeta(meta, extractTaskMeta(rec))
      } else {
        records.push(rec)
      }
    }
  }

  if (typeof secondaryText === 'string') {
    consumeText(primaryText, true)
    consumeText(secondaryText, false)
  } else {
    consumeText(primaryText, false)
  }

  return { meta, records, skipped, skippedLines, secrets }
}

/**
 * 轻量探测文本是否像 Grok Bot 任务/会话载荷（发现层与自动检测共用）。
 */
export function isGrokbotPayload(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return false
  const { meta, records } = parseInputPayload(rawText)
  if (/grok[-_]?bot/i.test(meta.format || '')) return true
  if (records.length === 0) return false
  const hasConversation = records.some((r) => {
    const role = r.role || r.type
    return role === 'user' || role === 'assistant' || role === 'human' || role === 'model'
  })
  if (!hasConversation) return false
  // 含 Grok Bot 特征字段：format、taskId/key/task、position/speaker、或 tool_use/tool_result 块
  if (meta.id && (meta.title || meta.status || /grokbot/i.test(meta.id))) return true
  return records.some((r) => (
    typeof r.position === 'number'
    || typeof r.speaker === 'string'
    || (Array.isArray(r.content) && r.content.some((b) => b && (b.type === 'thinking' || b.type === 'tool_use' || b.type === 'tool_result')))
  ))
}

/**
 * 将 Grok Bot 任务/会话转为 DSH 会话。
 * 支持单参数 convertGrokbotJson(rawText, args) 与双参数 convertGrokbotJson(taskJsonText, transcriptText, args)。
 */
export function convertGrokbotJson(primaryText, secondaryOrArgs = {}, maybeArgs = {}) {
  const isTwoFile = typeof secondaryOrArgs === 'string'
  const secondaryText = isTwoFile ? secondaryOrArgs : undefined
  const args = (isTwoFile ? maybeArgs : secondaryOrArgs) || {}

  const { meta: parsedMeta, records, skipped, skippedLines, secrets } = parseInputPayload(primaryText, secondaryText)
  if (records.length === 0 && !parsedMeta.id && !parsedMeta.title) {
    return skipResult('not a grokbot task or session (no readable messages)', { skipped, skippedLines })
  }

  const fullHistory = args.fullHistory === true
  const importSystemPrompt = args.importSystemPrompt === true
  const turnQueue = createTurns()
  const turns = turnQueue.turns
  const callSteps = new Map()
  const seenCalls = new Set()

  let cur = null
  let lastStep = null
  let pendingReasoning = []
  let titleTopic = ''
  let systemPrompt = importSystemPrompt && parsedMeta.systemPrompt ? parsedMeta.systemPrompt : undefined
  let filtered = 0
  let droppedToolResults = 0
  let imagesDegraded = 0
  let callSeq = 0
  // skipped, skippedLines, secrets come from parseInputPayload
  let firstMsgTime = null
  let inferredModel = parsedMeta.model || ''

  const openTurn = (prompt, promptBlocks, time) => {
    const t = turnQueue.open(prompt, time)
    if (promptBlocks && promptBlocks.length) t.promptBlocks = promptBlocks
    cur = t
    lastStep = null
    return t
  }

  const openStep = (model, time) => {
    if (!cur) openTurn('', null, time)
    const step = { content: [], toolCalls: [], toolResults: [], ...(model ? { model } : {}), ...(time ? { time } : {}) }
    if (pendingReasoning.length) {
      step.content.push(...pendingReasoning)
      pendingReasoning = []
    }
    cur.steps.push(step)
    lastStep = step
    return step
  }

  const attachToolResult = (callId, rawContent, isError, time) => {
    if (!callId) { droppedToolResults++; return }
    const targetStep = callSteps.get(callId)
    if (!targetStep) { droppedToolResults++; return }
    const blocks = mapToolResultBlocks(rawContent)
    targetStep.toolResults.push({
      toolCallId: callId,
      content: blocks,
      ...(isError ? { isError: true } : {}),
      ...(time ? { time } : {}),
    })
  }

  for (const rec of records) {
    if (!rec || typeof rec !== 'object') { filtered++; continue }
    const recTime = firstValidTime(rec.timestamp, rec.time, rec.createdAt, rec.created_at)
    if (recTime && !firstMsgTime) firstMsgTime = recTime

    const kind = rec.type || rec.role
    if (kind === 'compaction' || kind === 'compaction_checkpoint') {
      const summary = asString(rec.summary || rec.text || (typeof rec.content === 'string' ? rec.content : ''))
      if (!summary) { filtered++; continue }
      if (fullHistory) {
        openTurn(summary, [{ type: 'text', text: summary }], recTime)
      } else {
        shadowTurns(turns)
        turnQueue.setCompaction({ summary })
        cur = null
        lastStep = null
      }
      continue
    }

    if (kind === 'system') {
      const text = typeof rec.content === 'string' ? rec.content.trim() : asString(rec.text)
      if (importSystemPrompt && text) {
        systemPrompt = systemPrompt ? systemPrompt + '\n\n' + text : text
      } else {
        filtered++
      }
      continue
    }

    if (kind === 'reasoning' || kind === 'thinking') {
      const text = asString(rec.thinking || rec.text || (typeof rec.content === 'string' ? rec.content : ''))
      if (text) pendingReasoning.push({ type: 'reasoning', text })
      else filtered++
      continue
    }

    if (kind === 'tool' || kind === 'tool_result' || kind === 'tool-result') {
      const callId = asString(rec.tool_use_id || rec.toolCallId || rec.tool_call_id || rec.call_id || rec.callId)
      const rawContent = rec.result !== undefined ? rec.result : rec.content
      attachToolResult(callId, rawContent, rec.is_error === true || rec.isError === true, recTime)
      continue
    }

    if (kind === 'user' || kind === 'human') {
      const rawBlocks = typeof rec.content === 'string'
        ? [{ type: 'text', text: rec.content }]
        : Array.isArray(rec.content)
          ? rec.content
          : typeof rec.text === 'string'
            ? [{ type: 'text', text: rec.text }]
            : []
      const texts = []
      const promptBlocks = []
      let hadToolResult = false

      for (const b of rawBlocks) {
        if (!b || typeof b !== 'object') continue
        if (b.type === 'tool_result' || b.type === 'tool-result') {
          hadToolResult = true
          const callId = asString(b.tool_use_id || b.toolCallId || b.tool_call_id || b.call_id || b.callId)
          const rawVal = b.result !== undefined ? b.result : b.content
          attachToolResult(callId, rawVal, b.is_error === true || b.isError === true, recTime)
          continue
        }
        if ((b.type === 'text' || b.type === 'input_text') && typeof b.text === 'string') {
          const clean = stripUserQueryWrapper(b.text)
          if (clean) {
            texts.push(clean)
            promptBlocks.push({ type: 'text', text: clean })
          }
          continue
        }
        if (b.type === 'image') {
          const img = imageBlockFromSource(b)
          if (img) {
            promptBlocks.push(img)
          } else {
            imagesDegraded++
            texts.push(IMAGE_PLACEHOLDER)
            promptBlocks.push({ type: 'text', text: IMAGE_PLACEHOLDER })
          }
        }
      }

      const prompt = texts.join('\n').trim()
      if (!prompt && promptBlocks.length === 0) {
        if (!hadToolResult) filtered++
        continue
      }
      if (!titleTopic && prompt && !isInjectedTopic(prompt)) titleTopic = prompt
      openTurn(prompt, promptBlocks, recTime)
      continue
    }

    if (kind === 'assistant' || kind === 'model' || kind === 'agent') {
      const model = asString(rec.model || rec.model_id || rec.modelId)
      if (model && !inferredModel) inferredModel = model
      const rawBlocks = typeof rec.content === 'string'
        ? (rec.content ? [{ type: 'text', text: rec.content }] : [])
        : Array.isArray(rec.content)
          ? rec.content
          : typeof rec.text === 'string' && rec.text
            ? [{ type: 'text', text: rec.text }]
            : []

      const stepContent = []
      const stepCalls = []
      const inlineResults = []

      for (const b of rawBlocks) {
        if (!b || typeof b !== 'object') continue
        if (b.type === 'thinking' || b.type === 'reasoning') {
          const text = asString(b.thinking || b.text)
          if (text) stepContent.push({ type: 'reasoning', text })
          continue
        }
        if ((b.type === 'text' || b.type === 'output_text') && typeof b.text === 'string') {
          if (b.text) stepContent.push({ type: 'text', text: b.text })
          continue
        }
        if (b.type === 'tool_use' || b.type === 'tool-call' || b.type === 'tool_call') {
          const call = normalizeToolCall(b, ++callSeq)
          if (call && !seenCalls.has(call.id)) {
            seenCalls.add(call.id)
            stepContent.push(call)
            stepCalls.push(call)
          }
          continue
        }
        if (b.type === 'tool_result' || b.type === 'tool-result') {
          inlineResults.push(b)
          continue
        }
        if (b.type === 'image') {
          const img = imageBlockFromSource(b)
          if (img) stepContent.push(img)
          else imagesDegraded++
        }
      }

      if (Array.isArray(rec.tool_calls)) {
        for (const tc of rec.tool_calls) {
          const call = normalizeToolCall(tc, ++callSeq)
          if (call && !seenCalls.has(call.id)) {
            seenCalls.add(call.id)
            stepContent.push(call)
            stepCalls.push(call)
          }
        }
      }

      if (stepContent.length > 0 || stepCalls.length > 0) {
        const step = openStep(model || undefined, recTime)
        step.content.push(...stepContent)
        for (const call of stepCalls) {
          step.toolCalls.push(call)
          callSteps.set(call.id, step)
        }
      } else if (inlineResults.length === 0) {
        filtered++
      }

      for (const res of inlineResults) {
        const callId = asString(res.tool_use_id || res.toolCallId || res.tool_call_id || res.call_id || res.callId)
        const rawVal = res.result !== undefined ? res.result : res.content
        attachToolResult(callId, rawVal, res.is_error === true || res.isError === true, recTime)
      }
      continue
    }

    filtered++
  }

  if (pendingReasoning.length && cur) {
    const step = lastStep || openStep()
    step.content.push(...pendingReasoning)
    pendingReasoning = []
  }

  if (turnQueue.hasCompaction()) openTurn('')

  const sourceId = parsedMeta.id || asString(args.fileStem)
  const sessionId = args.sessionId || mintSessionId(sourceId)
  const createdAt = parsedMeta.createdAt ?? firstMsgTime ?? Date.now()
  const meta = { version: SESSION_FORMAT_VERSION, id: sessionId, createdAt }
  if (sourceId) meta.sourceId = sourceId
  if (parsedMeta.cwd) meta.cwd = parsedMeta.cwd

  const explicitTitle = parsedMeta.title
  const finalTitle = normalizeTitle(explicitTitle || titleTopic || (turns.length > 0 ? turns[0].prompt : ''))

  return finishSession(turns, args.budget, {
    meta,
    title: turns.length > 0 && explicitTitle ? finalTitle : undefined,
    provider: 'grokbot',
    model: inferredModel || undefined,
    skipped,
    records: records.length,
    skippedLines,
    secrets,
    systemPrompt,
  }, {
    title: finalTitle,
    filtered,
    droppedToolResults,
    ...(imagesDegraded > 0 ? { imagesDegraded } : {}),
  })
}
