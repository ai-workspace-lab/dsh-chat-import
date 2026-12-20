import { test } from 'node:test'
import assert from 'node:assert/strict'
import { serializeCodexFromIR, verifyCodexJsonl } from '../lib/export/codex.mjs'
import { convertCodexJsonl } from '../lib/convert/codex.mjs'
import { INTERCHANGE_MARKER } from '../lib/convert/generic.mjs'

test('IR preserves image, reasoning, paired and pending calls across Codex export', () => {
  const ir = { interchange: INTERCHANGE_MARKER, version: 1, meta: { cwd: '/demo' }, provider: 'claude',
    turns: [{ prompt: 'inspect', promptBlocks: [{ type: 'text', text: 'inspect' },
      { type: 'image', mediaType: 'image/png', data: 'YWJj' }], steps: [{
      model: 'example', content: [{ type: 'reasoning', text: 'plan' }, { type: 'text', text: 'answer' }],
      toolCalls: [{ id: 'a', name: 'ls', arguments: {} }, { id: 'b', name: 'read', arguments: '{}' }],
      toolResults: [{ toolCallId: 'a', content: 'done' }],
    }] }, { prompt: 'continue', compaction: { summary: 'checkpoint' }, steps: [] }] }
  const { records, stats, jsonl } = serializeCodexFromIR(ir)
  assert.equal(verifyCodexJsonl(jsonl).ok, true)
  assert.deepEqual(records.map(r => r.ordinal), records.map((_, i) => i))
  assert.equal(records[0].payload.source, 'cli')
  assert.ok(records[0].payload.cli_version)
  assert.deepEqual(records.filter(r => r.type === 'event_msg').map(r => r.payload.type),
    ['task_started', 'user_message', 'agent_message', 'task_complete', 'task_started', 'user_message', 'task_complete'])
  assert.match(jsonl, /claude -> codex/)
  assert.equal(records.find(r => r.type === 'turn_context').payload.model, 'example')
  assert.match(jsonl, /data:image\/png;base64,YWJj/)
  assert.match(jsonl, /summary_text/)
  assert.ok(records.some(r => r.type === 'compacted'))
  const tools = records.map(r => r.payload).filter(p => p.call_id)
  assert.deepEqual(tools.map(t => t.call_id), ['a', 'a', 'b', 'b'])
  assert.equal(tools[1].output, 'done')
  assert.equal(tools[3].output, '')
  assert.equal(stats.missingOutputs, 1)
  const converted = convertCodexJsonl(jsonl)
  assert.equal(converted.toolCalls, 2)
  assert.match(JSON.stringify(converted.events), /answer/)
})

test('DSH events export directly', () => {
  const events = [{ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } }]
  const { jsonl } = serializeCodexFromIR({ meta: {}, events })
  assert.match(jsonl, /dsh -> codex/)
  assert.match(jsonl, /hello/)
})

test('oversized imports keep the complete transcript and resume with a bounded text checkpoint', () => {
  const large = '历史内容'.repeat(50000)
  const ir = { turns: [
    { prompt: large, steps: [] },
    { prompt: 'Latest user request', steps: [] },
  ] }
  const { records, degradations } = serializeCodexFromIR(ir, { boundResumeContext: true })
  assert.ok(records.some(record => record.type === 'response_item' && record.payload.content?.[0]?.text === large))
  const checkpoint = records.at(-1)
  assert.equal(checkpoint.type, 'compacted')
  assert.ok(JSON.stringify(checkpoint.payload.replacement_history).length < 10000)
  assert.equal(checkpoint.payload.replacement_history.at(-1).content[0].text, 'Latest user request')
  assert.ok(degradations.some(item => item.code === 'boundedResumeContext'))
  const short = serializeCodexFromIR({ turns: [{ prompt: 'short', steps: [] }] }, { boundResumeContext: true })
  assert.ok(!short.records.some(record => record.type === 'compacted'))
})
