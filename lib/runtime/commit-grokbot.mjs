// lib/runtime/commit-grokbot.mjs — 任意来源会话 → Grok Bot 任务/会话归档落盘
//
// 写入位置（约定，可用 GROK_BOT_HOME 覆盖）：<grokbotHome>/tasks/<taskId>/
//   - task.json
//   - transcript.jsonl
// 同时记录索引 <grokbotHome>/tasks/index.jsonl（除非 registerIndex: false）。

import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { writeAtomic } from '../atomic-write.mjs'
import { serializeGrokbotFromIR, verifyGrokbotExport } from '../export/grokbot.mjs'
import { readSessionAsIR } from './session-reader.mjs'

export function grokbotHome(options = {}) {
  return resolve(options.grokbotHome || process.env.GROK_BOT_HOME || join(homedir(), '.grok-bot'))
}

export async function importSessionToGrokbot(options = {}) {
  if (!options.path) throw new Error('Expected path')
  const home = grokbotHome(options)
  const dryRun = options.dryRun === true
  const read = await readSessionAsIR({
    path: options.path,
    format: options.format,
    sessionId: options.sessionId,
    fullHistory: options.fullHistory,
  })
  const id = options.targetSessionId || randomUUID()
  const cwd = options.cwd || (read.ir.meta && read.ir.meta.cwd) || process.cwd()
  const title = options.title || read.ir.title || (read.ir.turns[0] && read.ir.turns[0].prompt) || 'Imported task'

  const exported = serializeGrokbotFromIR(read.ir, {
    sessionId: id,
    cwd,
    title,
    sourceAgent: read.format,
    timestamp: options.timestamp,
    model: options.model,
  })
  const verified = verifyGrokbotExport(exported.taskJson, exported.transcriptJsonl)
  if (!verified.ok) {
    throw new Error('Grok Bot 导出自检失败: ' + verified.errors.join('; '))
  }

  const tasksRoot = join(home, 'tasks')
  const taskDir = join(tasksRoot, id)
  const taskPath = join(taskDir, 'task.json')
  const transcriptPath = join(taskDir, 'transcript.jsonl')
  const warnings = []

  if (!dryRun) {
    await mkdir(taskDir, { recursive: true, mode: 0o700 })
    await writeAtomic(taskPath, exported.taskJson, { mode: 0o600 })
    await writeAtomic(transcriptPath, exported.transcriptJsonl, { mode: 0o600 })
    if (options.registerIndex !== false) {
      const indexEntry = {
        id,
        title,
        cwd,
        sourceFormat: read.format,
        sourcePath: read.sourcePath,
        taskDir,
        importedAt: new Date().toISOString(),
      }
      try {
        await appendFile(join(tasksRoot, 'index.jsonl'), JSON.stringify(indexEntry) + '\n', { mode: 0o600 })
      } catch (err) {
        warnings.push({ code: 'grokbot-index-skipped', reason: err.message })
      }
    }
  }

  return {
    targetAgent: 'grokbot',
    dryRun,
    sessionId: id,
    taskDir,
    taskPath,
    transcriptPath,
    sourceFormat: read.format,
    sourcePath: read.sourcePath,
    summary: exported.summary,
    stats: exported.stats,
    warnings,
    degradations: exported.degradations,
  }
}

export async function listGrokbotImports(options = {}) {
  const home = grokbotHome(options)
  const tasksRoot = join(home, 'tasks')
  const indexPath = join(tasksRoot, 'index.jsonl')
  try {
    const raw = await readFile(indexPath, 'utf8')
    const items = []
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const rec = JSON.parse(line)
        if (rec && rec.id) {
          items.push({
            title: rec.title || rec.id,
            projectName: 'Grok Bot',
            taskDir: rec.taskDir,
            resumeCommand: rec.taskDir,
          })
        }
      } catch { /* skip */ }
    }
    return items.reverse().slice(0, 200)
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }

  const items = []
  try {
    const entries = await readdir(tasksRoot, { withFileTypes: true })
    for (const d of entries) {
      if (!d.isDirectory()) continue
      const tPath = join(tasksRoot, d.name, 'task.json')
      try {
        const st = await stat(tPath)
        if (!st.isFile()) continue
        const doc = JSON.parse(await readFile(tPath, 'utf8'))
        if (doc && doc.originator === 'dsh-chat-import') {
          items.push({
            title: doc.title || doc.id || d.name,
            projectName: 'Grok Bot',
            taskDir: join(tasksRoot, d.name),
            resumeCommand: join(tasksRoot, d.name),
          })
        }
      } catch { /* skip */ }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }
  return items.slice(0, 200)
}
