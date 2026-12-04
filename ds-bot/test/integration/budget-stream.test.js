// M4 token budget, final design: the figure is folded from the host's session event
// stream, the same samples the `tokenUsage` projection folds. These tests pin the two
// halves that made the first two designs fail on a real host: the fold follows
// token-meter's slot rule, and the figure grows as the stream grows even though the live
// Session object of a task session only holds the events of its current part.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createEngineAdapter } from '../../src/host/engine-adapter.js'
import { createFakeHost, pipeline, work } from './fake-host.js'

const sample = (turn, step, usage) => ({ type: 'assistant/message', data: { turn, step, usage } })

function start(t, { tokens = 100_000, dir } = {}) {
  const base = dir ?? mkdtempSync(join(tmpdir(), 'budget-stream-'))
  if (dir === undefined) t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  mkdirSync(base, { recursive: true })
  const host = createFakeHost({ dir: base })
  const def = pipeline([work('A0', 'pm')], { budget: { tokens } })
  const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir: join(base, 'run'), gateTimeoutMs: 0 })
  return { host, adapter, def, base }
}

const seatOf = host => host.tasks[host.tasks.length - 1].sessionId
const usedOf = adapter => adapter.journal.state().budget?.used

test('[S1] 折叠与 token-meter 同口径：重试清槽、同槽替换、不同槽累加', async (t) => {
  const { host, adapter, def } = start(t)
  await adapter.start(def)
  const seat = seatOf(host)
  const stream = [
    // Two settled steps of turn 1: each contributes its own sample.
    sample(1, 1, { inputTokens: 1540, outputTokens: 122, cacheReadTokens: 16512, cacheWriteTokens: 0 }),
    sample(1, 2, { inputTokens: 533, outputTokens: 123, cacheReadTokens: 18048, cacheWriteTokens: 0 }),
    // A retry restarts step 3: the attempt before the retry must not be counted.
    { type: 'llm/retry-started', data: { turn: 1, step: 3 } },
    sample(1, 3, { inputTokens: 242, outputTokens: 123, cacheReadTokens: 18560, cacheWriteTokens: 0 }),
    // The same slot settling again replaces its sample; it does not add a second time.
    sample(1, 3, { inputTokens: 242, outputTokens: 123, cacheReadTokens: 18560, cacheWriteTokens: 0 }),
  ]
  for (const event of stream) await host.emitSession(seat, event)
  await adapter.pump()
  // 18174 + 18704 + 18925: the three slots' latest samples, each counted once.
  assert.equal(usedOf(adapter), 55803)
  assert.equal(adapter.journal.state().budget.limit, 100_000)
  adapter.dispose()
})

test('[S2] 增量：只按新到的事件增长，同一槽的替换不重复加', async (t) => {
  const { host, adapter, def } = start(t)
  await adapter.start(def)
  const seat = seatOf(host)
  await host.emitSession(seat, sample(1, 1, { inputTokens: 1000, outputTokens: 100 }))
  await adapter.pump()
  assert.equal(usedOf(adapter), 1100)

  await host.emitSession(seat, sample(1, 2, { inputTokens: 2000, outputTokens: 200 }))
  await adapter.pump()
  assert.equal(usedOf(adapter), 3300, '新槽追加，旧槽不重算')

  // The same slot reports a corrected sample: the slot is replaced, not doubled.
  await host.emitSession(seat, sample(1, 2, { inputTokens: 2500, outputTokens: 250 }))
  await adapter.pump()
  assert.equal(usedOf(adapter), 3850)
  adapter.dispose()
})

test('[S3] 别的会话的同转轮次不计入本 run：只有席位被求和', async (t) => {
  const { host, adapter, def } = start(t)
  await adapter.start(def)
  const seat = seatOf(host)
  await host.emitSession(seat, sample(1, 1, { inputTokens: 1000, outputTokens: 0 }))
  // 同一台宿主的另一个会话（别的房间、别的 Bot 的聊天）花的是别人的预算。
  await host.emitSession('session-someone-else', sample(1, 1, { inputTokens: 900_000, outputTokens: 0 }))
  await adapter.pump()
  assert.equal(usedOf(adapter), 1000)
  adapter.dispose()
})

test('[S4] 重启保留已测到的数字；之后再计本进程看见的样本', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'budget-stream-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  const first = start(t, { dir: base })
  await first.adapter.start(first.def)
  const seat = seatOf(first.host)
  await first.host.emitSession(seat, sample(1, 1, { inputTokens: 4000, outputTokens: 0 }))
  await first.adapter.pump()
  assert.equal(usedOf(first.adapter), 4000)
  first.adapter.dispose()

  // The same run, reopened in a new process: the seat is still known (tasks.json) and the
  // run keeps the last figure it measured. The stream it folded is gone, so a sample read
  // now is not "zero spending", it is "nothing seen yet": the kept figure stands until this
  // process has a sample of its own, and then only that sample is counted.
  const second = start(t, { dir: base })
  await second.adapter.pump()
  assert.equal(usedOf(second.adapter), 4000, '重启不会把已测到的花费抹成 0')
  await second.host.emitSession(seat, sample(2, 1, { inputTokens: 700, outputTokens: 0 }))
  await second.adapter.pump()
  assert.equal(usedOf(second.adapter), 700, '重启后只计本进程看见的样本（已知的窟窿）')
  second.adapter.dispose()
})
