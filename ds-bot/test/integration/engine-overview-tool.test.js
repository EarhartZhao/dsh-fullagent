// M4: the host-wide run overview behind a tool. `runsPanel` keeps every run in `rows`
// (no information loss), but the text lists only what needs attention now — running
// runs, runs with an unanswered question, runs with blocked nodes — and folds the rest
// into one line. A run this process never drove must say so, not look alive.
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

const listedLines = text => text.split('\n').filter(line => line.trim() !== '')
const runLines = text => text.split('\n').filter(line => /：/.test(line) && !/另有/.test(line))

test('[O1] 两个都在 running：逐项两行，没有折叠行；与 engineRuns() 同一份数据', async (t) => {
  const { host, call } = hostWithRooms(t, ['room-a', 'room-b'])
  const a = host.rt.openEngine('room-a', { pipeline: def('A') })
  const b = host.rt.openEngine('room-b', { pipeline: def('B') })
  await a.start(def('A'))
  await b.start(def('B'))

  const answer = JSON.parse(await call(MAIN))
  const view = host.rt.engineRuns()
  assert.equal(answer.text, view.text, '文本就是 runsPanel 渲染的那段')
  assert.deepEqual(answer.rows, view.rows, '行数据也是既有的那一份')
  assert.equal(answer.rows.length, 2)
  assert.deepEqual(runLines(answer.text), [
    listedLines(answer.text).find(line => /room-a/.test(line)),
    listedLines(answer.text).find(line => /room-b/.test(line)),
  ], '两个 run 各一行，顺序稳定')
  assert.doesNotMatch(answer.text, /另有/, '没有需要折叠的 run')
  assert.match(answer.text, /room-a：进行中/)
  assert.match(answer.text, /room-b：进行中/)
  a.dispose()
  b.dispose()
})

test('[O2] 一个 running + 一个 completed：逐项一行 + 折叠一行，rows 仍是两条', async (t) => {
  const { host, call } = hostWithRooms(t, ['room-a', 'room-b'])
  const a = host.rt.openEngine('room-a', { pipeline: def('A') })
  const b = host.rt.openEngine('room-b', { pipeline: def('B') })
  await a.start(def('A'))
  await b.start(def('B'))
  await complete(host, b, 'B0')

  const answer = JSON.parse(await call(MAIN))
  assert.equal(answer.rows.length, 2, '数据层一条不丢：完成的 run 仍在 rows 里')
  assert.equal(answer.rows.find(row => row.roomId === 'room-b').status, 'completed')
  assert.equal(runLines(answer.text).length, 1, '逐项只列当前该看的那个 run')
  assert.match(answer.text, /room-a：进行中/)
  assert.doesNotMatch(answer.text, /room-b：已完成/, '已结束的 run 不逐个占一行')
  assert.match(answer.text, /另有 1 个已结束或未驱动的 run/)
  a.dispose()
  b.dispose()
})

test('[O3] 全部已结束：逐项 0 行 + 折叠一行（rows 仍然齐全）', async (t) => {
  const { host, call } = hostWithRooms(t, ['room-a', 'room-b'])
  const a = host.rt.openEngine('room-a', { pipeline: def('A') })
  const b = host.rt.openEngine('room-b', { pipeline: def('B') })
  await a.start(def('A'))
  await b.start(def('B'))
  await complete(host, a, 'A0')
  await complete(host, b, 'B0')

  const answer = JSON.parse(await call(MAIN))
  assert.equal(answer.rows.length, 2)
  assert.equal(runLines(answer.text).length, 0, '没有该逐个看的 run')
  assert.match(answer.text, /另有 2 个已结束或未驱动的 run/)
  a.dispose()
  b.dispose()
})

test('[O4] 本进程没驱动的 running run：列出来，并明确标注未驱动', async (t) => {
  const { host, call } = hostWithRooms(t, ['room-a'])
  const first = host.rt.openEngine('room-a', { pipeline: def('A') })
  await first.start(def('A'))
  first.dispose()

  // 模拟重启：新进程把 run 从磁盘恢复回来，但没派过单、也没收到过它的事件。
  host.rt.engines.clear()
  delete host.rt.engineGate
  installEngineHost(host.rt, { globalRunning: 8 })
  host.rt.selfOf = id => id
  host.rt.isMain = id => id === MAIN
  await host.rt.recoverEngines()

  const answer = JSON.parse(await call(MAIN))
  const row = answer.rows.find(item => item.roomId === 'room-a')
  assert.ok(row !== undefined, '恢复出来的 run 在 rows 里')
  assert.equal(row.status, 'running')
  assert.equal(row.driven, false, '本进程没驱动过就是 false')
  assert.match(answer.text, /room-a/)
  assert.match(answer.text, /本进程未驱动/, '不许让它看起来像正在跑')
  host.rt.closeEngine('room-a')
})

test('[O5] 已结束但有未答复问题的 run：仍逐个列出（问题还要人处理）', async (t) => {
  const { host, call } = hostWithRooms(t, ['room-a'])
  const a = host.rt.openEngine('room-a', { pipeline: def('A') })
  await a.start(def('A'))
  await complete(host, a, 'A0')
  assert.equal(a.journal.state().status, 'completed')

  // 已结束的 run 上挂一个没人答的问题：状态不变，但它仍要看得到。
  a.journal.commit(() => [{
    kind: 'attention.raised', attentionId: 'late-question', nodeId: 'A0',
    question: '发布窗口定了吗？', options: ['定了', '没定'], reason: 'question',
  }])
  const answer = JSON.parse(await call(MAIN))
  assert.equal(answer.rows.length, 1)
  assert.equal(runLines(answer.text).length, 1, '有未答复问题就要逐个列出，即使 run 已结束')
  assert.match(answer.text, /room-a：已完成/)
  assert.doesNotMatch(answer.text, /另有/, '唯一一个 run 被列出来了，没有可折叠的')
  a.dispose()
})

test('[O6] 空宿主：一句「没有进行中的 run」，不是报错', async (t) => {
  const { call } = hostWithRooms(t, ['room-empty'])
  const answer = JSON.parse(await call(MAIN))
  assert.deepEqual(answer.rows, [])
  assert.equal(answer.text, '没有进行中的 run')
})

test('[O7] 只读：调用前后 run 没有变化；关掉的 run 那一行消失', async (t) => {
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

test('[O8] 非 Main Bot：拒绝，且不泄露任何一行', async (t) => {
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

test('[O9] 宿主没有 engineRuns（无引擎的宿主）：返回空总览', async () => {
  const quiet = { selfOf: () => MAIN, isMain: id => id === MAIN }
  assert.deepEqual(overviewOf(quiet), { text: '没有进行中的 run', rows: [] })
  assert.equal(JSON.parse(answerOverview(quiet, { agent: { id: MAIN } })).text, '没有进行中的 run')
})
