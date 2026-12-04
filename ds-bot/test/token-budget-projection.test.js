// M4 token budget: the engine's own fold must give the same figure as DSH's `tokenUsage`
// projection for the same event sequence, and it must still read on the shape that broke
// the first two designs on a real host — a task session whose live Session object holds
// only its creation events while the stream it appends to also carries provider usage.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import SessionProjection from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { createEngineAdapter } from '../src/host/engine-adapter.js'
import { createFakeHost, pipeline, work } from './integration/fake-host.js'

const totalOf = buckets => buckets.uncachedInputTokens + buckets.outputTokens
  + buckets.cacheReadTokens + buckets.cacheWriteTokens

// The twelve events a turn leaves in a task session before its first settlement, in the
// order the host appends them: the creation prefix the live object holds, then the
// provider samples of two settled steps plus a retried third one.
const CREATION = [
  { type: 'session/created', data: {} },
  { type: 'agent/inbox/spliced', data: { removedCount: 0, inserted: [{ id: 'm1' }] } },
  { type: 'turn/start', data: { turn: 1 } },
  { type: 'request/context', data: { contextWindow: 128000 } },
  { type: 'step/start', data: { turn: 1, step: 1 } },
  { type: 'tool/started', data: { callId: 'c1', name: 'read' } },
  { type: 'tool/completed', data: { callId: 'c1', name: 'read' } },
  { type: 'step/end', data: { turn: 1, step: 1 } },
]
const USAGE = [
  { type: 'assistant/message', data: { turn: 1, step: 1, usage: { inputTokens: 1540, outputTokens: 122, cacheReadTokens: 16512, cacheWriteTokens: 0 } } },
  { type: 'assistant/message', data: { turn: 1, step: 2, usage: { inputTokens: 533, outputTokens: 123, cacheReadTokens: 18048, cacheWriteTokens: 0 } } },
  { type: 'llm/retry-started', data: { turn: 1, step: 3 } },
  { type: 'assistant/message', data: { turn: 1, step: 3, usage: { inputTokens: 242, outputTokens: 123, cacheReadTokens: 18560, cacheWriteTokens: 0 } } },
  { type: 'turn/end', data: { reason: { kind: 'yield' } } },
]
// 18174 + 18704 + 18925: the three slots' latest samples, each counted once.
const HAND_FOLD = 55803

const withSeq = events => events.map((event, index) => ({ ...event, seq: index + 1 }))

// A Session object with the two faces the projection reads: its header and the slice of
// its log that this object can see. `visible` is what the live object of a real task
// session gave us — only its creation prefix.
function fakeSession(id, events, visible = events.length) {
  const seen = events.slice(0, visible)
  return {
    id,
    header: { id },
    inheritedEventCount: 0,
    get seq() { return seen.length === 0 ? 0 : seen[seen.length - 1].seq },
    snapshotEvents: (start = 0, end = Number.MAX_SAFE_INTEGER) => seen.filter(event => event.seq >= start && event.seq <= end),
  }
}

async function projectionsHost(t) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SessionProjection)
  await ctx.plugin(TokenMeter)
  return ctx
}

test('[P1] 引擎的读数等于 DSH tokenUsage projection 对同一串事件的累计', async (t) => {
  const ctx = await projectionsHost(t)
  const events = withSeq([...CREATION, ...USAGE])

  // The projection, driven by the host's own event bus over the whole stream.
  const whole = fakeSession('session-whole', events)
  for (const event of events) ctx.emit('session/event', whole, event)
  const projected = ctx.sessionProjections.snapshot(whole, ['tokenUsage']).values.tokenUsage
  assert.equal(totalOf(projected), HAND_FOLD, '真 projection 的累计与手算一致')

  // The engine, fed the same events through the same kind of stream.
  const base = mkdtempSync(join(tmpdir(), 'budget-projection-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  mkdirSync(base, { recursive: true })
  const host = createFakeHost({ dir: base })
  const def = pipeline([work('A0', 'pm')], { budget: { tokens: 100_000 } })
  const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir: join(base, 'run'), gateTimeoutMs: 0 })
  await adapter.start(def)
  const seat = host.tasks[0].sessionId
  for (const event of events) await host.emitSession(seat, event)
  await adapter.pump()
  assert.equal(adapter.journal.state().budget?.used, totalOf(projected), '读数必须等于 projection 的累计')

  // And the shape that failed on a real host: the projection over the live object alone
  // sees only the creation prefix, while the engine still reads the whole stream.
  const livePrefix = withSeq(CREATION)
  const live = fakeSession('session-live', livePrefix)
  for (const event of livePrefix) ctx.emit('session/event', live, event)
  const liveView = ctx.sessionProjections.snapshot(live, ['tokenUsage']).values.tokenUsage
  assert.equal(totalOf(liveView), 0, 'live 对象只有建会话前缀：projection 读到 0（真机形状）')
  assert.equal(adapter.journal.state().budget?.used, HAND_FOLD, '同一条流在引擎侧仍然读到真实用量')
  adapter.dispose()
})

test('[P2] 一行里没有 usage 的事件不改读数', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'budget-projection-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  mkdirSync(base, { recursive: true })
  const host = createFakeHost({ dir: base })
  const def = pipeline([work('A0', 'pm')], { budget: { tokens: 100_000 } })
  const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir: join(base, 'run'), gateTimeoutMs: 0 })
  await adapter.start(def)
  const seat = host.tasks[0].sessionId
  for (const event of withSeq(CREATION)) await host.emitSession(seat, event)
  await adapter.pump()
  assert.equal(adapter.journal.state().budget?.used ?? null, null, '只有建会话事件时预算仍是未知')
  await host.emitSession(seat, { type: 'assistant/message', seq: 9, data: { turn: 1, step: 1 } })
  await adapter.pump()
  assert.equal(adapter.journal.state().budget?.used ?? null, null, '没有 usage 的结算不算花费')
  adapter.dispose()
})
