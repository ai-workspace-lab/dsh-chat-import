import { appendFile, mkdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { writeAtomic } from '../atomic-write.mjs'
import { serializeCodexFromIR } from '../export/codex.mjs'
import { readSessionAsIR } from './session-reader.mjs'

export function codexHome(options) {
  return resolve(options.codexHome || (options.env || process.env).CODEX_HOME || join(options.home || homedir(), '.codex'))
}

async function registerThread(home, row) {
  const path = join(home, 'state_5.sqlite')
  const info = await stat(path)
  if (!(info.mode & 0o222)) throw new Error('Read-only state_5.sqlite')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE')
    const columns = db.prepare('PRAGMA table_info(threads)').all().map(c => c.name)
    if (!columns.includes('id')) throw new Error('Missing threads.id')
    const keys = Object.keys(row).filter(k => columns.includes(k))
    db.prepare('INSERT INTO threads (' + keys.join(',') + ') VALUES (' + keys.map(() => '?').join(',') + ')')
      .run(...keys.map(k => row[k]))
    db.exec('COMMIT')
  } finally {
    db.close() // rolls back any uncommitted transaction
  }
}

export async function importSessionToCodex(options = {}) {
  const home = codexHome(options)
  const { ir, format } = await readSessionAsIR(options)
  const cwd = resolve(options.cwd || ir.meta.cwd || '.')
  const ms = Date.now()
  const seconds = Math.floor(ms / 1000)
  const timestamp = new Date(ms).toISOString()
  const { jsonl, summary, stats, degradations } = serializeCodexFromIR(ir, { cwd, timestamp, sourceAgent: format })
  const { id } = summary
  const title = summary.title.trim().slice(0, 200) || 'Imported session'
  const preview = ir.turns.find(t => t.prompt?.trim())?.prompt.trim().slice(0, 500) || title
  const dir = join(home, 'sessions', ...timestamp.slice(0, 10).split('-'))
  const rolloutPath = join(dir, 'rollout-' + timestamp.slice(0, 19).replaceAll(':', '-') + '-' + id + '.jsonl')
  const warnings = []
  const dryRun = options.dryRun === true
  if (!dryRun) {
    await mkdir(dir, { recursive: true })
    await writeAtomic(rolloutPath, jsonl, { createOnly: true, mode: 0o600 })
    if (options.registerIndex !== false) {
      const row = {
        id, rollout_path: rolloutPath, cwd, title, preview, first_user_message: preview,
        source: 'cli', originator: 'dsh-chat-import', archived: 0, attached_thread_parent_id: null,
        model_provider: 'openai', history_mode: 'legacy', has_user_event: 1,
        sandbox_policy: '{"type":"disabled"}', approval_mode: 'on-request',
        created_at: seconds, updated_at: seconds, recency_at: seconds,
        created_at_ms: ms, updated_at_ms: ms, recency_at_ms: ms,
      }
      const index = { id, thread_name: title, updated_at: timestamp }
      // Independent indexes: a missing SQLite database must not prevent name lookup.
      for (const [target, write] of [
        ['state_5.sqlite', () => registerThread(home, row)],
        ['session_index.jsonl', () => appendFile(join(home, 'session_index.jsonl'), JSON.stringify(index) + '\n', { mode: 0o600 })],
      ]) {
        try {
          await write()
        } catch (err) {
          warnings.push({ code: 'codex-index-skipped', target, reason: err.message })
        }
      }
    }
  }
  return { targetAgent: 'codex', dryRun, sessionId: id, rolloutPath, summary: { ...summary, title }, stats,
    warnings, degradations: [...degradations, ...warnings], resumeCommand: 'codex resume ' + id }
}

// Reuse the native index across panel restarts without copying any transcript.
export async function listCodexImports(options = {}) {
  const path = join(codexHome(options), 'state_5.sqlite')
  try {
    await stat(path)
  } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db.prepare(`SELECT id, title, rollout_path FROM threads
      WHERE originator = 'dsh-chat-import' AND archived = 0 ORDER BY updated_at DESC LIMIT 500`)
      .all().map(row => ({ title: row.title, projectName: 'Codex', rolloutPath: row.rollout_path, resumeCommand: 'codex resume ' + row.id }))
  } finally {
    db.close()
  }
}
