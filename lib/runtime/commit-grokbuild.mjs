// lib/runtime/commit-grokbuild.mjs — 任意来源会话 → Grok Build 原生会话目录落盘
//
// 写入位置：<grokHome>/sessions/<encodeURIComponent(cwd)>/<sessionId>/
//   - summary.json
//   - chat_history.jsonl
// 同时记录轻量索引 <grokHome>/dsh-chat-import-index.jsonl（除非 registerIndex: false）。

import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { writeAtomic } from '../atomic-write.mjs'
import { serializeGrokbuildFromIR, verifyGrokbuildExport } from '../export/grokbuild.mjs'
import { readSessionAsIR } from './session-reader.mjs'

export function grokHome(options = {}) {
  return resolve(options.grokHome || process.env.GROK_HOME || join(homedir(), '.grok'))
}

export function encodeGrokCwd(cwd) {
  return encodeURIComponent(cwd || '.')
}

export async function importSessionToGrokbuild(options = {}) {
  if (!options.path) throw new Error('Expected path')
  const home = grokHome(options)
  const dryRun = options.dryRun === true
  const read = await readSessionAsIR({
    path: options.path,
    format: options.format,
    sessionId: options.sessionId,
    fullHistory: options.fullHistory,
  })
  const id = options.targetSessionId || randomUUID()
  const cwd = options.cwd || (read.ir.meta && read.ir.meta.cwd) || process.cwd()
  const title = options.title || read.ir.title || (read.ir.turns[0] && read.ir.turns[0].prompt) || 'Imported session'

  const exported = serializeGrokbuildFromIR(read.ir, {
    sessionId: id,
    cwd,
    title,
    sourceAgent: read.format,
    timestamp: options.timestamp,
    model: options.model,
  })
  const verified = verifyGrokbuildExport(exported.summaryJson, exported.chatHistoryJsonl)
  if (!verified.ok) {
    throw new Error('Grok Build 导出自检失败: ' + verified.errors.join('; '))
  }

  const sessionDir = join(home, 'sessions', encodeGrokCwd(cwd), id)
  const summaryPath = join(sessionDir, 'summary.json')
  const chatHistoryPath = join(sessionDir, 'chat_history.jsonl')
  const warnings = []

  if (!dryRun) {
    await mkdir(sessionDir, { recursive: true, mode: 0o700 })
    await writeAtomic(summaryPath, exported.summaryJson, { mode: 0o600 })
    await writeAtomic(chatHistoryPath, exported.chatHistoryJsonl, { mode: 0o600 })
    if (options.registerIndex !== false) {
      const indexEntry = {
        id,
        title,
        cwd,
        sourceFormat: read.format,
        sourcePath: read.sourcePath,
        sessionDir,
        importedAt: new Date().toISOString(),
      }
      try {
        await appendFile(join(home, 'dsh-chat-import-index.jsonl'), JSON.stringify(indexEntry) + '\n', { mode: 0o600 })
      } catch (err) {
        warnings.push({ code: 'grokbuild-index-skipped', reason: err.message })
      }
    }
  }

  return {
    targetAgent: 'grokbuild',
    dryRun,
    sessionId: id,
    sessionDir,
    summaryPath,
    chatHistoryPath,
    sourceFormat: read.format,
    sourcePath: read.sourcePath,
    summary: exported.summary,
    stats: exported.stats,
    warnings,
    degradations: exported.degradations,
    resumeCommand: 'grok --resume ' + id,
  }
}

export async function listGrokbuildImports(options = {}) {
  const home = grokHome(options)
  const indexPath = join(home, 'dsh-chat-import-index.jsonl')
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
            projectName: 'Grok Build',
            sessionDir: rec.sessionDir,
            resumeCommand: 'grok --resume ' + rec.id,
          })
        }
      } catch { /* skip malformed line */ }
    }
    return items.reverse().slice(0, 200)
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }

  // Fallback: scan sessions/*/*/summary.json with originator === 'dsh-chat-import'
  const sessionsRoot = join(home, 'sessions')
  const items = []
  try {
    const projects = await readdir(sessionsRoot, { withFileTypes: true })
    for (const proj of projects) {
      if (!proj.isDirectory()) continue
      const projDir = join(sessionsRoot, proj.name)
      const dirs = await readdir(projDir, { withFileTypes: true })
      for (const d of dirs) {
        if (!d.isDirectory()) continue
        const sPath = join(projDir, d.name, 'summary.json')
        try {
          const st = await stat(sPath)
          if (!st.isFile()) continue
          const doc = JSON.parse(await readFile(sPath, 'utf8'))
          if (doc && doc.originator === 'dsh-chat-import') {
            const id = (doc.info && doc.info.id) || d.name
            items.push({
              title: doc.generated_title || doc.session_summary || id,
              projectName: 'Grok Build',
              sessionDir: join(projDir, d.name),
              resumeCommand: 'grok --resume ' + id,
            })
          }
        } catch { /* skip */ }
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }
  return items.slice(0, 200)
}
