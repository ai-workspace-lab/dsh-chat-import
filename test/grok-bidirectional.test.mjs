// test/grok-bidirectional.test.mjs — Grok Build / Grok Bot / Codex / Antigravity (AGY) 本地双向互导集成测试
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createAgyHandoff } from '../lib/runtime/agy-handoff.mjs'
import { startAgySidecar, panelHtml } from '../lib/runtime/agy-sidecar.mjs'
import { importSessionToCodex } from '../lib/runtime/commit-codex.mjs'
import { importSessionToGrokbuild, listGrokbuildImports } from '../lib/runtime/commit-grokbuild.mjs'
import { importSessionToGrokbot, listGrokbotImports } from '../lib/runtime/commit-grokbot.mjs'
import { installGrokbuildPlugin } from '../lib/runtime/install-grokbuild.mjs'
import { readSessionAsIR } from '../lib/runtime/session-reader.mjs'
import { createMcpDispatcher } from '../lib/mcp-server/server.mjs'

const execFileAsync = promisify(execFile)
const CLI_PATH = fileURLToPath(new URL('../bin/dsh-chat-import.mjs', import.meta.url))
const T = 1786000000000

function writeGrokbotFixture(dir) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'task.json'), JSON.stringify({
    format: 'grokbot-task-v1',
    id: 'gb-task-e2e',
    title: 'Grok Bot 自动化发布任务',
    cwd: '/workspace/demo-repo',
    createdAt: new Date(T).toISOString(),
    model: 'grok-bot-v1',
  }))
  writeFileSync(join(dir, 'transcript.jsonl'), [
    JSON.stringify({ type: 'task_meta', id: 'gb-task-e2e', title: 'Grok Bot 自动化发布任务', cwd: '/workspace/demo-repo' }),
    JSON.stringify({ role: 'user', position: 0, content: [{ type: 'text', text: '检查发布脚本并输出验证结果' }] }),
    JSON.stringify({
      role: 'assistant',
      position: 1,
      content: [
        { type: 'thinking', thinking: '先运行构建自检' },
        { type: 'text', text: '正在执行构建自检。' },
        { type: 'tool_use', id: 'gb_c1', name: 'Shell', input: { command: 'npm run build' } },
      ],
    }),
    JSON.stringify({
      role: 'user',
      position: 2,
      content: [{ type: 'tool_result', tool_use_id: 'gb_c1', name: 'Shell', result: 'build-check: OK' }],
    }),
    JSON.stringify({ role: 'assistant', position: 3, content: [{ type: 'text', text: '构建自检已全部通过。' }] }),
  ].join('\n') + '\n')
  return dir
}

function writeAgyFixture(root) {
  // Antigravity transcript 契约见 lib/convert/antigravity.mjs / test/agy-runtime.test.mjs：
  // step_index + name/type/status/content，不是通用 role/content JSONL。
  const id = '22222222-2222-4222-8222-222222222222'
  const logDir = join(root, 'brain', id, '.system_generated', 'logs')
  mkdirSync(logDir, { recursive: true })
  mkdirSync(join(root, 'annotations'), { recursive: true })
  writeFileSync(join(root, 'annotations', id + '.pbtxt'), 'title: "AGY 多端互导"\n')
  const transcriptPath = join(logDir, 'transcript.jsonl')
  writeFileSync(transcriptPath, [
    JSON.stringify({
      step_index: 0,
      name: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date(T).toISOString(),
      content: '<USER_REQUEST>在 AGY 里梳理多端互导方案</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 1,
      name: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(T + 1000).toISOString(),
      content: '已整理完成：统一走 Interchange v1 IR。',
    }),
  ].join('\n') + '\n')
  return join(root, 'brain', id)
}

test('核心链路：Grok Bot → Grok Build → Codex → Grok Bot 全链路往返无损', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'grok-matrix-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const grokbotSrc = writeGrokbotFixture(join(root, 'src-grokbot'))
  const grokHomeDir = join(root, 'grok-home')
  const codexHomeDir = join(root, 'codex-home')
  const grokbotHomeDir = join(root, 'grokbot-home')

  // 1. Grok Bot -> Grok Build (dryRun first, then real commit)
  const dry = await importSessionToGrokbuild({ path: grokbotSrc, format: 'grok-bot', grokHome: grokHomeDir, dryRun: true })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.targetAgent, 'grokbuild')
  assert.equal(dry.summary.turns, 1)

  const toGrokbuild = await importSessionToGrokbuild({ path: grokbotSrc, grokHome: grokHomeDir })
  assert.equal(toGrokbuild.sourceFormat, 'grokbot')
  assert.equal(toGrokbuild.stats.toolCalls, 1)
  assert.equal(toGrokbuild.stats.toolResults, 1)

  // Verify Grok Build session can be read back as IR
  const readBackGrokbuild = await readSessionAsIR({ path: toGrokbuild.sessionDir })
  assert.equal(readBackGrokbuild.format, 'grokbuild')
  assert.equal(readBackGrokbuild.ir.title, 'Grok Bot 自动化发布任务')
  assert.equal(readBackGrokbuild.ir.turns.length, 1)
  assert.equal(readBackGrokbuild.ir.turns[0].steps[0].toolCalls[0].name, 'Shell')

  // 2. Grok Build -> Codex
  const toCodex = await importSessionToCodex({
    path: toGrokbuild.sessionDir,
    format: 'grok-build',
    codexHome: codexHomeDir,
    registerIndex: false,
  })
  assert.equal(toCodex.targetAgent, 'codex')
  assert.equal(toCodex.summary.turns, 1)

  // 3. Codex -> Grok Build (reverse direction!)
  const codexToGrokbuild = await importSessionToGrokbuild({
    path: toCodex.rolloutPath,
    format: 'codex',
    grokHome: grokHomeDir,
  })
  assert.equal(codexToGrokbuild.sourceFormat, 'codex')
  assert.ok(codexToGrokbuild.summary.turns >= 1)

  // 4. Codex -> Grok Bot
  const codexToGrokbot = await importSessionToGrokbot({
    path: toCodex.rolloutPath,
    format: 'codex',
    grokbotHome: grokbotHomeDir,
  })
  assert.equal(codexToGrokbot.targetAgent, 'grokbot')
  assert.equal(codexToGrokbot.sourceFormat, 'codex')
  const readBackBot = await readSessionAsIR({ path: codexToGrokbot.taskDir })
  assert.equal(readBackBot.format, 'grokbot')
  assert.ok(readBackBot.ir.turns.length >= 1)

  // 5. History listing for Grok Build and Grok Bot
  const gbHist = await listGrokbuildImports({ grokHome: grokHomeDir })
  assert.equal(gbHist.length, 2)
  const botHist = await listGrokbotImports({ grokbotHome: grokbotHomeDir })
  assert.equal(botHist.length, 1)
})

test('双向链路：Grok Build / Grok Bot ↔ Antigravity (AGY)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'grok-agy-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const grokbotSrc = writeGrokbotFixture(join(root, 'src-grokbot'))
  const agySrc = writeAgyFixture(join(root, 'src-agy'))
  const grokHomeDir = join(root, 'grok-home')
  const grokbotHomeDir = join(root, 'grokbot-home')
  const handoffOut = join(root, 'handoffs')

  // AGY -> Grok Build
  const agyToGrokbuild = await importSessionToGrokbuild({
    path: agySrc,
    format: 'agy',
    grokHome: grokHomeDir,
    cwd: '/workspace/agy-proj',
  })
  assert.equal(agyToGrokbuild.sourceFormat, 'antigravity')
  assert.equal(agyToGrokbuild.summary.turns, 1)

  // AGY -> Grok Bot
  const agyToGrokbot = await importSessionToGrokbot({
    path: agySrc,
    format: 'antigravity',
    grokbotHome: grokbotHomeDir,
    cwd: '/workspace/agy-proj',
  })
  assert.equal(agyToGrokbot.sourceFormat, 'antigravity')
  assert.equal(agyToGrokbot.summary.turns, 1)

  // Grok Build -> AGY handoff
  const grokbuildToAgy = await createAgyHandoff({
    path: agyToGrokbuild.sessionDir,
    format: 'grokbuild',
    outDir: handoffOut,
  })
  assert.equal(grokbuildToAgy.sourceFormat, 'grokbuild')
  assert.ok(readFileSync(grokbuildToAgy.markdownPath, 'utf8').includes('多端互导'))

  // Grok Bot -> AGY handoff
  const grokbotToAgy = await createAgyHandoff({
    path: grokbotSrc,
    format: 'grokbot',
    outDir: handoffOut,
  })
  assert.equal(grokbotToAgy.sourceFormat, 'grokbot')
  assert.ok(readFileSync(grokbotToAgy.markdownPath, 'utf8').includes('检查发布脚本'))
})

test('installGrokbuildPlugin: 合并既有 mcp.json、安装 Skill，并支持 dryRun 与 force', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'grok-install-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const home = join(root, '.grok')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'mcp.json'), JSON.stringify({
    mcpServers: { existing: { command: 'node', args: ['other.js'] } },
  }, null, 2))

  const dry = await installGrokbuildPlugin({ grokHome: home, dryRun: true })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.target, 'grokbuild')

  const installed = await installGrokbuildPlugin({ grokHome: home })
  assert.equal(installed.dryRun, false)
  const merged = JSON.parse(readFileSync(join(home, 'mcp.json'), 'utf8'))
  assert.ok(merged.mcpServers.existing)
  assert.ok(merged.mcpServers['dsh-chat-import'])
  assert.ok(readFileSync(join(home, 'skills', 'dsh-chat-import', 'SKILL.md'), 'utf8').includes('dsh-chat-import'))
})

test('MCP Server & CLI & Sidecar UI: chat_import_grokbuild / chat_import_grokbot 端到端可用', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'grok-surfaces-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const grokbotSrc = writeGrokbotFixture(join(root, 'src-grokbot'))
  const grokHomeDir = join(root, 'grok-home')
  const grokbotHomeDir = join(root, 'grokbot-home')

  // MCP dispatcher
  const dispatch = createMcpDispatcher()
  const mcpRes = await dispatch({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'chat_import_grokbuild',
      arguments: { path: grokbotSrc, grokHome: grokHomeDir, dryRun: true },
    },
  })
  assert.equal(mcpRes.result.isError, false)
  assert.equal(JSON.parse(mcpRes.result.content[0].text).targetAgent, 'grokbuild')

  // CLI migrate --to grokbuild & --to grokbot & install --target grokbuild --dry-run
  const cliGb = await execFileAsync(process.execPath, [
    CLI_PATH, 'migrate', '--to', 'grokbuild', grokbotSrc, '--grok-home', grokHomeDir, '--no-register-index',
  ])
  const gbJson = JSON.parse(cliGb.stdout)
  assert.equal(gbJson.targetAgent, 'grokbuild')

  const cliBot = await execFileAsync(process.execPath, [
    CLI_PATH, 'migrate', '--to', 'grokbot', gbJson.sessionDir, '--grokbot-home', grokbotHomeDir, '--no-register-index',
  ])
  assert.equal(JSON.parse(cliBot.stdout).targetAgent, 'grokbot')

  const cliInst = await execFileAsync(process.execPath, [
    CLI_PATH, 'install', '--target', 'grokbuild', '--grok-home', grokHomeDir, '--dry-run',
  ])
  assert.equal(JSON.parse(cliInst.stdout).target, 'grokbuild')

  // Sidecar UI HTML + HTTP /api/grokbuild & /api/grokbot
  assert.ok(panelHtml('grokbuild').includes('<option value="grokbuild" selected>'))
  assert.ok(panelHtml('grokbuild').includes('<option value="grokbot">Grok Bot</option>'))

  const server = await startAgySidecar({
    target: 'grokbuild',
    port: 0,
    grokHome: grokHomeDir,
    grokbotHome: grokbotHomeDir,
    home: root,
  })
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const baseUrl = 'http://127.0.0.1:' + server.address().port

  const apiRes = await globalThis.fetch(baseUrl + '/api/grokbuild', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: grokbotSrc }),
  })
  assert.equal(apiRes.status, 200)
  const apiBody = await apiRes.json()
  assert.equal(apiBody.targetAgent, 'grokbuild')

  const histRes = await globalThis.fetch(baseUrl + '/api/history')
  assert.equal(histRes.status, 200)
  const histBody = await histRes.json()
  assert.ok(histBody.items.some((i) => i.projectName === 'Grok Build'))
})
