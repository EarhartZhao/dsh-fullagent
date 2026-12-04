// M4 token budget, second design: the figure comes from the session's durable log, not
// from the projection. On a real host the projection and the live Session only saw one
// part of a task session (live seq 8 while the same session's log had 39 events), so the
// budget read 0 for ever. These tests pin the two halves of the fix: the fold matches
// token-meter's own rule, and a log longer than the live object still counts.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createEngineAdapter } from '../../src/host/engine-adapter.js'
import { createFakeHost, pipeline, work } from './fake-host.js'

const ZERO = { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
const bucketsOf = usage => ({
  uncachedInputTokens: Number(usage.inputTokens ?? 0),
  outputTokens: Number(usage.outputTokens ?? 0),
  cacheReadTokens: Number(usage.cacheReadTokens ?? 0),
  cacheWriteTokens: Number(usage.cacheWriteTokens ?? 0),
})
const totalOf = buckets => buckets.uncachedInputTokens + buckets.outputTokens + buckets.cacheReadTokens + buckets.cacheWriteTokens

// The same fold `dsh-token-meter` runs (dsh-token-meter/lib/index.js:408): an
// `llm/retry-started` clears its turn+step slot, and a repeated sample for the slot
// replaces the previous one instead of adding a second time.
function projectionTotal(events) {
  let totals = ZERO
  let last = null
  for (const event of events) {
    if (event.type === 'llm/retry-started') {
      if (last !== null && last.turn === event.data?.turn && last.step === event.data?.step) last = null
      continue
    }
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') continue
    const usage = event.data?.usage
    if (usage === undefined) continue
    const turn = event.data?.turn
    const step = event.data?.step
    const buckets = bucketsOf(usage)
    const previous = last !== null && last.turn === turn && last.step === step ? last.buckets : undefined
    const same = previous !== undefined
      && previous.uncachedInputTokens === buckets.uncachedInputTokens
      && previous.outputTokens === buckets.outputTokens
      && previous.cacheReadTokens === buckets.cacheReadTokens
      && previous.cacheWriteTokens === buckets.cacheWriteTokens
    if (same) continue
    totals = {
      uncachedInputTokens: totals.uncachedInputTokens - (previous?.uncachedInputTokens ?? 0) + buckets.uncachedInputTokens,
      outputTokens: totals.outputTokens - (previous?.outputTokens ?? 0) + buckets.outputTokens,
      cacheReadTokens: totals.cacheReadTokens - (previous?.cacheReadTokens ?? 0) + buckets.cacheReadTokens,
      cacheWriteTokens: totals.cacheWriteTokens - (previous?.cacheWriteTokens ?? 0) + buckets.cacheWriteTokens,
    }
    last = { turn, step, buckets }
  }
  return totalOf(totals)
}

// A durable log shaped like the real one: a header, then provider samples.
const sample = (seq, turn, step, usage) => ({ type: 'assistant/message', seq, data: { turn, step, usage } })
const logWithSamples = () => [
  { type: 'session', seq: 0, data: { id: 's' } },
  sample(1, 1, 1, { inputTokens: 1540, outputTokens: 122, cacheReadTokens: 16512, cacheWriteTokens: 0 }),
  sample(2, 1, 2, { inputTokens: 533, outputTokens: 123, cacheReadTokens: 18048, cacheWriteTokens: 0 }),
  { type: 'llm/retry-started', seq: 3, data: { turn: 1, step: 3 } },
  sample(4, 1, 3, { inputTokens: 242, outputTokens: 123, cacheReadTokens: 18560, cacheWriteTokens: 0 }),
  // The same sample settled twice: it replaces, it does not add.
  sample(5, 1, 3, { inputTokens: 242, outputTokens: 123, cacheReadTokens: 18560, cacheWriteTokens: 0 }),
]

function start(t, { sessionLog, tokenUsage } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'budget-log-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  mkdirSync(base, { recursive: true })
  const host = createFakeHost({ dir: base, ...(sessionLog === undefined ? {} : { sessionLog }), ...(tokenUsage === undefined ? {} : { tokenUsage }) })
  const def = pipeline([work('A0', 'pm')], { budget: { tokens: 20_000 } })
  const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir: join(base, 'run'), gateTimeoutMs: 0 })
  return { host, adapter, def }
}

test('[B1] 持久日志折叠与 token-meter 同口径：重试替换、重复样本只算一次', async (t) => {
  const log = logWithSamples()
  const { host, adapter, def } = start(t, { sessionLog: id => (id === host.tasks[0]?.sessionId ? log : undefined) })
  await adapter.start(def)
  await adapter.pump()
  const hand = projectionTotal(log)
  console.log('B1 fold:', JSON.stringify({ hand, budget: adapter.journal.state().budget }))
  assert.equal(hand, 18174 + 18704 + 18925, '手算：两条样本累加，重试后的样本只算一次，重复样本不加')
  assert.equal(adapter.journal.state().budget?.used, hand, '读数必须等于同一口径手算值')
  assert.equal(adapter.journal.state().budget?.limit, 20_000)
  adapter.dispose()
})

test('[B2] 持久日志比 live 对象长（真机形状）：live/投影看不到，读数仍然不为 0', async (t) => {
  const log = logWithSamples()
  const { host, adapter, def } = start(t, {
    sessionLog: id => (id === host.tasks[0]?.sessionId ? log : undefined),
    // The projection only knows one part: zero, exactly the real-host shape.
    tokenUsage: () => ({ uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }),
  })
  await adapter.start(def)
  await adapter.pump()
  const projection = host.rt.ctx.get('sessionProjections').snapshot({ id: host.tasks[0].sessionId }, ['tokenUsage'])
  const used = adapter.journal.state().budget?.used
  console.log('B2:', JSON.stringify({ projection: projection.tokenUsage, used }))
  assert.equal(totalOf({ ...ZERO, ...projection.tokenUsage }), 0, '投影确实只看到 0（真机形状）')
  assert.equal(used, projectionTotal(log), '读数来自持久日志，不是 0')
  assert.ok(used > 0)
  adapter.dispose()
})

test('[B3] 日志读失败：不设预算、不编 0，日志里写明 sessionId 和原因', async (t) => {
  const { host, adapter, def } = start(t, {
    sessionLog: () => { throw new Error('durable log is gone') },
  })
  await adapter.start(def)
  await adapter.pump()
  assert.equal(adapter.journal.state().budget, undefined, '读不到就不设预算')
  assert.equal(adapter.view().panel.head.budget, null)
  assert.ok(
    host.warnings.some(line => /token usage of session-/.test(line) && /not read: durable log is gone/.test(line)),
    '日志要写清 sessionId 和原因',
  )
  adapter.dispose()
})

test('[B4] 增量：日志增长后只追加新增部分，读数随之增长', async (t) => {
  let log = [{ type: 'session', seq: 0, data: { id: 's' } }]
  const { host, adapter, def } = start(t, { sessionLog: id => (id === host.tasks[0]?.sessionId ? log : undefined) })
  await adapter.start(def)
  await adapter.pump()
  // A readable log with no samples yet is a real 0, not a missing figure.
  assert.equal(adapter.journal.state().budget?.used ?? 0, 0)

  log = [...log, sample(1, 1, 1, { inputTokens: 1000, outputTokens: 100 })]
  await adapter.pump()
  assert.equal(adapter.journal.state().budget?.used, 1100)

  log = [...log, sample(2, 1, 2, { inputTokens: 2000, outputTokens: 200 })]
  await adapter.pump()
  assert.equal(adapter.journal.state().budget?.used, 3300, '只追加新样本，不把旧样本重算一遍')
  adapter.dispose()
})
