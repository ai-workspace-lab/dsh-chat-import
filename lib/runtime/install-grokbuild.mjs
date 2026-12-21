// lib/runtime/install-grokbuild.mjs — 安装 Grok Build MCP + Skill 集成包
//
// 把 integrations/grokbuild/ 复制到 <grokHome>/plugins/dsh-chat-import/，同步 Skill 到
// <grokHome>/skills/dsh-chat-import/SKILL.md，并将 dsh-chat-import MCP Server 合并进
// <grokHome>/mcp.json（保留其它既有 MCP 配置）。

import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeAtomic } from '../atomic-write.mjs'
import { grokHome } from './commit-grokbuild.mjs'

const SOURCE_DIR = fileURLToPath(new URL('../../integrations/grokbuild', import.meta.url))
const DEFAULT_CLI_PATH = fileURLToPath(new URL('../../bin/dsh-chat-import.mjs', import.meta.url))
const SKILL_REL = join('skills', 'dsh-chat-import', 'SKILL.md')

async function readExisting(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
}

export function renderGrokbuildMcpConfig({ useNpx = false, nodePath = process.execPath, cliPath = DEFAULT_CLI_PATH } = {}) {
  const entry = useNpx
    ? { command: 'npx', args: ['-y', '@ai-workspace-lab/dsh-chat-import', 'mcp'] }
    : { command: nodePath, args: [cliPath, 'mcp'] }
  return { mcpServers: { 'dsh-chat-import': entry } }
}

function mergeMcpJson(existingText, serverEntry) {
  let doc = {}
  if (existingText && existingText.trim()) {
    try {
      const parsed = JSON.parse(existingText)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) doc = parsed
    } catch {
      throw new Error('现有的 mcp.json 不是合法 JSON，请先手动修复后再安装')
    }
  }
  const servers = doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers)
    ? { ...doc.mcpServers }
    : {}
  servers['dsh-chat-import'] = serverEntry
  return JSON.stringify({ ...doc, mcpServers: servers }, null, 2) + '\n'
}

export async function installGrokbuildPlugin(options = {}) {
  const home = grokHome(options)
  const pluginDir = resolve(options.pluginDir || join(home, 'plugins', 'dsh-chat-import'))
  const mcpConfigPath = join(home, 'mcp.json')
  const dryRun = options.dryRun === true
  const mcpConfig = renderGrokbuildMcpConfig({
    useNpx: options.useNpx === true,
    nodePath: options.nodePath || process.execPath,
    cliPath: options.cliPath || DEFAULT_CLI_PATH,
  })
  const skillText = await readFile(join(SOURCE_DIR, SKILL_REL), 'utf8')
  const pluginMcpText = JSON.stringify(mcpConfig, null, 2) + '\n'
  const oldMcp = await readExisting(mcpConfigPath)
  const mergedMcp = mergeMcpJson(oldMcp, mcpConfig.mcpServers['dsh-chat-import'])

  const contents = new Map([
    [join(pluginDir, 'mcp.json'), pluginMcpText],
    [join(pluginDir, SKILL_REL), skillText],
    [join(home, SKILL_REL), skillText],
  ])
  const changes = []
  for (const [p, data] of contents) {
    const cur = await readExisting(p)
    if (cur === data) continue
    if (cur !== null && !options.force && !dryRun) {
      throw new Error('目标文件已存在，请传入 --force 覆盖更新: ' + p)
    }
    changes.push([p, data])
  }
  if (mergedMcp !== oldMcp) changes.push([mcpConfigPath, mergedMcp])

  if (!dryRun) {
    for (const [p, data] of changes) {
      await mkdir(dirname(p), { recursive: true })
      await writeAtomic(p, data, { mode: 0o600 })
    }
  }

  return {
    target: 'grokbuild',
    pluginDir,
    mcpConfigPath,
    dryRun,
    files: [...contents.keys(), mcpConfigPath],
    mcpConfig,
    nextStep: 'dsh-chat-import ui --target grokbuild',
  }
}
