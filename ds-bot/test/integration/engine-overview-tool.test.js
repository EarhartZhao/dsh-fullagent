// M4: the host-wide run overview behind a tool. `engineRuns()` existed with no caller,
// so the user could not see it; these assertions pin the door: Main Bots only, read-only,
// and exactly the same text and rows the host builds (`runsPanel`), never a second count.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as installEngineHost } from '../../src/host/engine-host.js'
import { answerOverview, MAIN_ONLY, overviewOf } from '../../src/host/engine-overview.js'
import { createFakeHost, pipeline, sha256, work, writeNodeMeta } from './fake-host.js'

const MAIN = 'bot-main'
const ROLE = 'bot-pm'
const BOTS = [{ id: MAIN, name: 'Chief' }, { id: ROLE, name: 'pm' }]

function hostWithRooms(t, roomIds) {
  const base = mkdtempSync(join(tmpdir(), 'm4-overview-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  const rooms = roomIds.map(id => ({ id, name: `Group ${id}`, workDir: join(base, id) }))
  for (const room of rooms) mkdirSync(room.workDir, { recursive: true })
  const host = createFakeHost({ dir: base, bots: BOTS, rooms })
  host.rt.state = { rooms: Object.fromEntries(rooms.map(room => [room.id, room])) }
  installEngineHost(host.rt, { globalRunning: 8 })
  // What the host already answers for "who is calling": the roster records both Main and
  // ordinary Bots, so a tool call resolves the same way a real one does.
  host.rt.selfOf = id => id
  host.rt.isMain = id => id === MAIN
  host.rt.load = async () => undefined
  const call = sessionId => answerOverview(host.rt, { agent: { id: sessionId } })
  return { host, base, call }
}

const def = prefix => pipeline([work(`${prefix}0`, 'pm')])

async function complete(host, adapter, nodeId) {
  const state = adapter.journal.state()
  writeNodeMeta(adapter.dir, nodeId, [{ path: `${nodeId}.md`, content: nodeId, sha256: sha256(nodeId) }])
  await host.emitTask({
    type: 'task.completed', taskId: state.nodes[nodeId].taskId,
    sessionId: `s-${nodeId}`, botId: ROLE, status: 'done',
  })
  await adapter.pump()
}

test('[O1] 两个 run：工具给出两行，状态如实，与 engineRuns() 同一份数据', async (t) => {
  const { host, call } = hostWithRooms(t, ['room-a', 'room-b'])
  const a = host.rt.openEngine('room-a', { pipeline: def('A') })
  const b = host.rt.openEngine('room-b', { pipeline: def('B') })
  await a.start(def('A'))
  await b.start(def('B'))
  await complete(host, b, 'B0')

  const answer = JSON.parse(await call(MAIN))
  const view = host.rt.engineRuns()
  assert.equal(answer.text, view.text, '文本就是 runsPanel 渲染的那段')
  assert.deepEqual(answer.rows, view.rows, '行数据也是既有的那一份')
  assert.equal(answer.rows.length, 2)
  assert.equal(answer.text.split('\n').length, 2, '一行一个 run')
  assert.equal(answer.rows.find(row => row.roomId === 'room-b').status, 'completed')
  assert.equal(answer.rows.find(row => row.roomId === 'room-a').status, 'running')
  assert.match(answer.text, /room-a：进行中/)
  assert.match(answer.text, /room-b：已完成/)
  a.dispose()
  b.dispose()
})

test('[O2] 空宿主：一句「没有进行中的 run」，不是报错', async (t) => {
  const { call } = hostWithRooms(t, ['room-empty'])
  const answer = JSON.parse(await call(MAIN))
  assert.deepEqual(answer.rows, [])
  assert.equal(answer.text, '没有进行中的 run')
})

test('[O3] 只读：调用前后 run 没有变化；关掉的 run 那一行消失', async (t) => {
  const { host, call } = hostWithRooms(t, ['room-a', 'room-b'])
  const a = host.rt.openEngine('room-a', { pipeline: def('A') })
  const b = host.rt.openEngine('room-b', { pipeline: def('B') })
  await a.start(def('A'))
  await b.start(def('B'))
  const before = {
    seq: a.journal.state().seq,
    events: a.journal.events().length,
    status: a.journal.state().status,
    tasks: Object.keys(a.journal.state().tasks).length,
    rooms: [...host.rt.engines.keys()].sort(),
  }
  await call(MAIN)
  await call(MAIN)
  const after = {
    seq: a.journal.state().seq,
    events: a.journal.events().length,
    status: a.journal.state().status,
    tasks: Object.keys(a.journal.state().tasks).length,
    rooms: [...host.rt.engines.keys()].sort(),
  }
  assert.deepEqual(after, before, '工具不改状态、不 pump、不派单')

  host.rt.closeEngine('room-b')
  const answer = JSON.parse(await call(MAIN))
  assert.equal(answer.rows.length, 1)
  assert.equal(answer.rows[0].roomId, 'room-a')
  assert.doesNotMatch(answer.text, /room-b/)
  a.dispose()
  b.dispose()
})

test('[O4] 非 Main Bot：拒绝，且不泄露任何一行', async (t) => {
  const { host, call } = hostWithRooms(t, ['room-a'])
  const a = host.rt.openEngine('room-a', { pipeline: def('A') })
  await a.start(def('A'))
  const answer = await call(ROLE)
  assert.equal(answer, MAIN_ONLY)
  assert.match(answer, /Only a Main Bot/)
  assert.doesNotMatch(answer, /room-a/)
  assert.doesNotMatch(answer, /进行中/)
  a.dispose()
})

test('[O5] 宿主没有 engineRuns（无引擎的宿主）：返回空总览', async () => {
  const quiet = { selfOf: () => MAIN, isMain: id => id === MAIN }
  assert.deepEqual(overviewOf(quiet), { text: '没有进行中的 run', rows: [] })
  assert.equal(JSON.parse(answerOverview(quiet, { agent: { id: MAIN } })).text, '没有进行中的 run')
})
