// lib/discovery/grokbot.mjs — Grok Bot 任务/会话发现扫描器
//
// 默认根 ~/.grok-bot/{tasks,sessions,transcripts} 与 GROK_BOT_HOME 是约定路径（本仓库/
// 本机均无官方导出规范可对标），与 convert/grokbot.mjs 的 grokbot-task-v1 契约配套。
//
// 支持三种布局：
//   1. 任务目录：含 task.json + transcript.jsonl / messages.jsonl（如 ~/.grok-bot/tasks/<id>/）
//   2. 单文件 JSON / JSONL：~/.grok-bot/(tasks|sessions|transcripts)/*.json(l) 或显式传入文件路径
//   3. 混合根目录：递归收集任务目录（不再下钻）与顶层/子目录中的单文件任务

import { join } from 'node:path'
import { isGrokbotPayload } from '../convert/grokbot.mjs'
import { stripUserQueryWrapper } from '../convert/inject.mjs'
import { normalizeTitle } from '../convert/util.mjs'
import {
  compositeFingerprint, HEAD_MAX_BYTES, basenameOf, parseJsonlHead,
  contentText, firstUserTitle, parseTimeValue, projectFromRecord, makeEntry, emitEach,
} from './common.mjs'
import { WALK_SKIP_DIRS, WALK_MAX_DEPTH } from './walk.mjs'
import { probeSource } from './scan-cache.mjs'

export async function grokbotIsTaskDir(statOf, dir) {
  const st = await statOf(join(String(dir), 'task.json'))
  return !!(st && st.type === 'file')
}

async function findTranscriptFile(host, dir) {
  for (const name of ['transcript.jsonl', 'messages.jsonl', 'transcript.json']) {
    const p = join(dir, name)
    const st = await host.stat(p)
    if (st && st.type === 'file') return { path: p, stat: st }
  }
  return null
}

async function walkGrokbotTargets(host, dir, outDirs, outFiles, depth = 0) {
  if (depth > WALK_MAX_DEPTH) return
  if (await grokbotIsTaskDir((p) => host.stat(p), dir)) {
    outDirs.push(dir)
    return
  }
  const entries = await host.readDir(dir)
  if (!entries) return
  for (const e of entries) {
    if (e.type === 'directory') {
      if (WALK_SKIP_DIRS.has(e.name)) continue
      await walkGrokbotTargets(host, e.path, outDirs, outFiles, depth + 1)
    } else if (e.type === 'file' && /.(jsonl|json)$/i.test(e.name)) {
      if (e.name === 'index.jsonl' || e.name === 'task.json') continue
      outFiles.push(e.path)
    }
  }
}

function titleFromMessages(recs) {
  return firstUserTitle(recs, (r) => {
    if (!r || (r.role ?? r.type) !== 'user') return ''
    return stripUserQueryWrapper(contentText(r.content ?? r.text))
  })
}

async function scanGrokbotTaskDir(host, dir, bm) {
  const tst = await host.stat(join(dir, 'task.json'))
  if (!tst || tst.type !== 'file') return []
  const transcript = await findTranscriptFile(host, dir)
  const fp = compositeFingerprint(tst, transcript ? transcript.stat : null)
  return probeSource(bm, 'grokbot', dir, fp, async () => {
    const taskRaw = await host.readText(join(dir, 'task.json'))
    if (taskRaw === null) return []
    let task
    try { task = JSON.parse(taskRaw) } catch { return [] }
    if (!task || typeof task !== 'object') return []
    const sessionId = (typeof task.id === 'string' && task.id)
      || (typeof task.taskId === 'string' && task.taskId)
      || (typeof task.key === 'string' && task.key)
      || basenameOf(dir)
    const explicit = (typeof task.title === 'string' && task.title.trim())
      || (typeof task.name === 'string' && task.name.trim())
      || ''
    let recs = []
    if (transcript) {
      const head = await host.readHead(transcript.path, HEAD_MAX_BYTES)
      if (head) recs = parseJsonlHead(head)
    } else if (Array.isArray(task.messages)) {
      recs = task.messages
    }
    const title = normalizeTitle(explicit) || titleFromMessages(recs)
    const createdAt = parseTimeValue(task.createdAt) ?? parseTimeValue(task.created_at) ?? parseTimeValue(task.updatedAt)
    const mtimes = [tst.mtimeMs, transcript && transcript.stat && transcript.stat.mtimeMs].filter((v) => typeof v === 'number')
    const cwd = (typeof task.cwd === 'string' && task.cwd) || (typeof task.workspace === 'string' && task.workspace) || null
    return [makeEntry({
      format: 'grokbot',
      sessionId,
      title,
      project: projectFromRecord(cwd, () => null),
      createdAt,
      lastActiveAt: mtimes.length ? Math.max(...mtimes) : createdAt,
      sourcePath: dir,
      cwd,
    })]
  })
}

async function scanGrokbotFile(host, filePath, bm) {
  const fst = await host.stat(filePath)
  if (!fst || fst.type !== 'file') return []
  const fp = compositeFingerprint(fst, null)
  return probeSource(bm, 'grokbot', filePath, fp, async () => {
    const head = await host.readHead(filePath, HEAD_MAX_BYTES)
    if (!head || !isGrokbotPayload(head)) return []
    let meta = {}
    let recs = []
    const trimmed = head.trim()
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object') {
          const nested = parsed.task && typeof parsed.task === 'object' ? parsed.task : parsed
          meta = nested
          recs = Array.isArray(parsed.messages) ? parsed.messages
            : Array.isArray(parsed.transcript) ? parsed.transcript
            : []
        }
      } catch {
        recs = parseJsonlHead(head)
      }
    } else {
      recs = parseJsonlHead(head)
    }
    const headerRec = recs.find((r) => r && (r.type === 'task_meta' || r.type === 'session_meta' || r.type === 'meta'))
    if (headerRec) meta = { ...headerRec, ...meta }
    const stem = basenameOf(filePath).replace(/.(jsonl|json)$/i, '')
    const sessionId = (typeof meta.id === 'string' && meta.id)
      || (typeof meta.taskId === 'string' && meta.taskId)
      || (typeof meta.key === 'string' && meta.key)
      || stem
    const explicit = (typeof meta.title === 'string' && meta.title.trim())
      || (typeof meta.name === 'string' && meta.name.trim())
      || (typeof meta.label === 'string' && meta.label.trim())
      || ''
    const title = normalizeTitle(explicit) || titleFromMessages(recs)
    const createdAt = parseTimeValue(meta.createdAt) ?? parseTimeValue(meta.created_at) ?? parseTimeValue(meta.updatedAt) ?? fst.mtimeMs
    const cwd = (typeof meta.cwd === 'string' && meta.cwd) || (typeof meta.workspace === 'string' && meta.workspace) || null
    return [makeEntry({
      format: 'grokbot',
      sessionId,
      title,
      project: projectFromRecord(cwd, () => null),
      createdAt,
      lastActiveAt: typeof fst.mtimeMs === 'number' ? fst.mtimeMs : createdAt,
      sourcePath: filePath,
      cwd,
    })]
  })
}

async function scanGrokbot(host, target, { bm, emit }) {
  const st = await host.stat(target)
  if (!st) return []
  const out = []
  if (st.type === 'file') {
    const entries = await scanGrokbotFile(host, target, bm)
    out.push(...entries)
    await emitEach(emit, entries)
    return out
  }
  const dirs = []
  const files = []
  await walkGrokbotTargets(host, target, dirs, files)
  for (const dir of dirs) {
    const entries = await scanGrokbotTaskDir(host, dir, bm)
    out.push(...entries)
    await emitEach(emit, entries)
  }
  for (const file of files) {
    const entries = await scanGrokbotFile(host, file, bm)
    out.push(...entries)
    await emitEach(emit, entries)
  }
  return out
}

export const grokbotSource = {
  format: 'grokbot',
  roots: (home, env) => {
    const root = env.GROK_BOT_HOME || join(home, '.grok-bot')
    return [join(root, 'tasks'), join(root, 'sessions'), join(root, 'transcripts')]
  },
  scan: scanGrokbot,
  matchFile: (lower) => /.(jsonl|json)$/.test(lower) && /(.grok-bot|grok[-_]?bot)[\/]/.test(lower),
}
