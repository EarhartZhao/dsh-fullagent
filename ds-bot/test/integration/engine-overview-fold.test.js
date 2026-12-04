// M4: the host-wide overview answers "what needs looking at now". The rows keep every
// run, with `driven` saying whether this process is the one running it; the text lists
// what needs a person and folds the rest. A run recovered from its journal alone must not
// read as if it were working.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as installEngineHost } from '../../src/host/engine-host.js'
import { createFakeHost, pipeline, sha256, work, writeNodeMeta } from './fake-host.js'

const BOTS = [{ id: 'bot-pm', name: 'pm' }]

function hostWithRooms(t, roomIds) {
  const base = mkdtempSync(join(tmpdir(), 'm4-fold-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  const rooms = roomIds.map(id => ({ id, name: `Group ${id}`, workDir: join(base, id) }))
  for (const room of rooms) mkdirSync(room.workDir, { recursive: true })
  const host = createFakeHost({ dir: base, bots: BOTS, rooms })
  host.rt.state = { rooms: Object.fromEntries(rooms.map(room => [room.id, room])) }
  installEngineHost(host.rt, { globalRunning: 8 })
  return { host, base }
}

const def = prefix => pipeline([work(`${prefix}0`, 'pm')])
const linesOf = view => view.text.split('\n')

async function complete(host, adapter, nodeId) {
  const state = adapter.journal.state()
  writeNodeMeta(adapter.dir, nodeId, [{ path: `${nodeId}.md`, content: nodeId, sha256: sha256(nodeId) }])
  await host.emitTask({
    type: 'task.completed', taskId: state.nodes[nodeId].taskId,
    sessionId: `s-${nodeId}`, botId: BOTS[0].id, status: 'done',
  })
  await adapter.pump()
}

const usage = (host, used, step = 1) => host.emitSession(host.tasks[0].sessionId, {
  type: 'assistant/message',
  data: { turn: 1, step, usage: { inputTokens: used, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } },
})

test('[G1] 本进程在驱动的 run：driven 为真，逐项列出', async (t) => {
  const { host } = hostWithRooms(t, ['room-a'])
  const a = host.rt.openEngine('room-a', { pipeline: def('A') })
  await a.start(def('A'))
  const view = host.rt.engineRuns()
  assert.equal(view.rows.length, 1)
  assert.equal(view.rows[0].driven, true, '派单过的 run 是本进程在驱动')
  assert.deepEqual(linesOf(view), ['room-a：进行中 · 在跑 1'])
  a.dispose()
})

test('[G2] 只从 journal 恢复的 run：driven 为假，行里标明未驱动', async (t) => {
  const { host } = hostWithRooms(t, ['room-legacy'])
  const first = host.rt.openEngine('room-legacy', { pipeline: def('L') })
  await first.start(def('L'))
  // The room from an earlier life: this process never dispatched anything into it.
  host.rt.closeEngine('room-legacy')
  const restored = host.rt.openEngine('room-legacy')
  const view = host.rt.engineRuns()
  assert.equal(view.rows[0].status, 'running', 'journal 里它仍在跑')
  assert.equal(view.rows[0].driven, false, '但本进程没有在驱动它')
  assert.deepEqual(linesOf(view), ['room-legacy：进行中（本进程未驱动） · 在跑 1'])
  restored.dispose()
})

test('[G3] 有未答复问题的暂停 run 照样列出；已结束的折成一行，rows 不丢', async (t) => {
  const { host } = hostWithRooms(t, ['room-paused', 'room-done'])
  const paused = host.rt.openEngine('room-paused', { pipeline: pipeline([work('P0', 'pm')], { budget: { tokens: 1000 } }) })
  await paused.start(pipeline([work('P0', 'pm')], { budget: { tokens: 1000 } }))
  // 100% of the limit: the run pauses and asks a person, which the overview must list.
  await usage(host, 1000)
  await paused.pump()
  assert.equal(paused.journal.state().status, 'paused')

  const finished = host.rt.openEngine('room-done', { pipeline: def('D') })
  await finished.start(def('D'))
  await complete(host, finished, 'D0')

  const view = host.rt.engineRuns()
  assert.equal(view.rows.length, 2, 'rows 仍保留两个 run')
  const pausedRow = view.rows.find(row => row.roomId === 'room-paused')
  assert.equal(pausedRow.status, 'paused')
  assert.equal(pausedRow.open, 1, '未答复问题计入 open')
  const lines = linesOf(view)
  // The pause happens with its node still in flight, so the run's own line carries that
  // too; what matters here is that it is listed with its open question and its truth.
  assert.match(lines[0], /^room-paused：已暂停 · 等你处理 1/)
  assert.equal(lines[1], '另有 1 个已结束或未驱动的 run')
  assert.match(view.headline, /^2 个 run/)
  paused.dispose()
  finished.dispose()
})
