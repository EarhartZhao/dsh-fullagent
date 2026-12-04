// P1: one run = one task line = one main-sub-agent. The host runs at most 3 lines at a
// time by default; a 4th run is created and stays `running`, but its nodes never get a
// model-session slot until an earlier line ends. It must be visible as queued, never
// presented as normal work.
//
// Contract (the implementation follows these assertions):
//   createEngineAdapter({ ..., line?, ownerBot? })   // both optional
//   core.start(def, { id, now, policyVersion, line?, ownerBot? })
//   run.started carries line/ownerBot when given; apply defaults line = runId.
//   install(rt, { maxLines = 3, globalRunning })     // host-level line cap
//   a queued line: nodes stay pending, events quota.blocked{ reason: 'line-limit' },
//   no new run status, no new event kind; panel quota group shows it; overview text
//   marks the row as queued with its position.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as installEngineHost } from '../../src/host/engine-host.js'
import { createFakeHost, pipeline, sha256, work, writeNodeMeta } from './fake-host.js'

const BOTS = ['pm', 'dev', 'qa'].map(owner => ({ id: `bot-${owner}`, name: owner }))

function hostWithRooms(t, roomIds, options = {}) {
  const base = mkdtempSync(join(tmpdir(), 'p1-lines-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  const rooms = roomIds.map(id => ({ id, name: `Line ${id}`, workDir: join(base, id) }))
  for (const room of rooms) mkdirSync(room.workDir, { recursive: true })
  const host = createFakeHost({ dir: base, bots: BOTS, rooms })
  host.rt.state = { rooms: Object.fromEntries(rooms.map(room => [room.id, room])) }
  installEngineHost(host.rt, { globalRunning: 20, maxLines: 3, ...options })
  return { host, base }
}

// `count` independent roots, one owner each.
const defFor = (prefix, count = 1, extra = {}) => pipeline(
  Array.from({ length: count }, (_, index) => work(`${prefix}${index}`, BOTS[index % BOTS.length].name)),
  extra,
)

async function complete(host, adapter, nodeId) {
  const state = adapter.journal.state()
  writeNodeMeta(adapter.dir, nodeId, [{ path: `${nodeId}.md`, content: nodeId, sha256: sha256(nodeId) }])
  await host.emitTask({
    type: 'task.completed', taskId: state.nodes[nodeId].taskId,
    sessionId: `s-${nodeId}`, botId: `bot-${state.nodes[nodeId].owner}`, status: 'done',
  })
  await adapter.pump()
}

const activeCount = adapter => adapter.journal.state().nodeOrder
  .filter(id => adapter.journal.state().nodes[id]?.status === 'active').length
const pendingNodes = adapter => adapter.journal.state().nodeOrder
  .filter(id => adapter.journal.state().nodes[id]?.status === 'pending')
const blockedEvents = adapter => adapter.journal.events().filter(entry => entry.kind === 'quota.blocked')

function startLine(host, roomId, def, options = {}) {
  const adapter = host.rt.openEngine(roomId, { pipeline: def, ...options })
  return adapter.start(def).then(() => adapter)
}

test('[L1] 三条线并行：各自节点都拿到名额，宿主线计数 = 3', async (t) => {
  const { host } = hostWithRooms(t, ['room-a', 'room-b', 'room-c'])
  const lines = []
  for (const [index, room] of ['room-a', 'room-b', 'room-c'].entries()) {
    const def = defFor(String.fromCharCode(65 + index), 2)
    lines.push(await startLine(host, room, def))
  }
  for (const [index, adapter] of lines.entries()) {
    assert.equal(activeCount(adapter), 2, `第 ${index + 1} 条线的节点都要在跑`)
    assert.equal(blockedEvents(adapter).length, 0, '三条线以内不该有人排队')
  }
  assert.equal(host.rt.engineGate.lines(), 3, '宿主在跑三条任务线')
  lines.forEach(adapter => adapter.dispose())
})

test('[L2] 第四条线：run 照常建立、节点 pending、quota.blocked(line-limit)、面板与总览都显示排队', async (t) => {
  const { host } = hostWithRooms(t, ['room-a', 'room-b', 'room-c', 'room-d'])
  const running = []
  for (const [index, room] of ['room-a', 'room-b', 'room-c'].entries()) {
    running.push(await startLine(host, room, defFor(String.fromCharCode(65 + index), 1)))
  }

  const fourth = await startLine(host, 'room-d', defFor('D', 1))
  const state = fourth.journal.state()
  assert.equal(state.status, 'running', 'run 仍然是 running，不新增状态')
  assert.equal(activeCount(fourth), 0, '拿不到名额就不许有节点在跑')
  assert.deepEqual(pendingNodes(fourth), ['D0'], '节点停在 pending')
  assert.equal(state.nodes.D0.blockedReason, 'quota', '节点要知道自己在排队')

  const blocked = blockedEvents(fourth)
  assert.equal(blocked.length, 1, '排队要落 quota.blocked')
  assert.equal(blocked[0].reason, 'line-limit', '原因码是 line-limit')

  const panel = fourth.view().panel
  assert.ok(panel.head.quota >= 1, '面板配额组要能看到排队')
  assert.match(panel.line, /配额排队/, '面板行里也要有配额排队这一段')

  const view = host.rt.engineRuns()
  const row = view.rows.find(item => item.roomId === 'room-d')
  assert.ok(row !== undefined, '排队的线也要出现在总览里')
  assert.equal(row.status, 'running')
  const line = view.text.split('\n').find(text => text.includes('room-d'))
  assert.ok(line !== undefined)
  assert.match(line, /排队/, '总览那行要明确标出排队，不能显示成正常在跑')
  assert.match(line, /第 1 位|排队/, '最好能给出位次')
  running.forEach(adapter => adapter.dispose())
  fourth.dispose()
})

test('[L3] FIFO：释放一条线后，进的是最早排队的那条', async (t) => {
  const { host } = hostWithRooms(t, ['room-a', 'room-b', 'room-c', 'room-d', 'room-e'], { maxLines: 2 })
  const a = await startLine(host, 'room-a', defFor('A'))
  const b = await startLine(host, 'room-b', defFor('B'))
  const c = await startLine(host, 'room-c', defFor('C'))
  const d = await startLine(host, 'room-d', defFor('D'))
  const e = await startLine(host, 'room-e', defFor('E'))
  assert.equal(host.rt.engineGate.lines(), 2)
  assert.deepEqual(pendingNodes(c), ['C0'])
  assert.deepEqual(pendingNodes(d), ['D0'])
  assert.deepEqual(pendingNodes(e), ['E0'])

  await complete(host, a, 'A0')
  await a.pump()
  await b.pump()
  await c.pump()
  await d.pump()
  await e.pump()
  assert.equal(host.rt.engineGate.lines(), 2, '释放一条就进一条，总数不变')
  assert.deepEqual(pendingNodes(c), [], '最早排队的 C 先进')
  assert.equal(activeCount(c), 1)
  assert.deepEqual(pendingNodes(d), ['D0'], 'D 还没轮到')
  assert.deepEqual(pendingNodes(e), ['E0'], 'E 还没轮到')

  await complete(host, b, 'B0')
  for (const adapter of [c, d, e]) await adapter.pump()
  assert.deepEqual(pendingNodes(d), [], 'B 释放后轮到 D')
  assert.equal(activeCount(d), 1)
  assert.deepEqual(pendingNodes(e), ['E0'], 'E 仍在排队')
  for (const adapter of [a, b, c, d, e]) adapter.dispose()
})

test('[L4] 一条线暂停也算释放：排队的线自动进', async (t) => {
  const { host } = hostWithRooms(t, ['room-a', 'room-b', 'room-c'], { maxLines: 2 })
  const a = await startLine(host, 'room-a', defFor('A'))
  const b = await startLine(host, 'room-b', defFor('B'))
  const c = await startLine(host, 'room-c', defFor('C'))
  assert.deepEqual(pendingNodes(c), ['C0'])

  await a.onGoalControl({ action: 'pause' })
  await b.pump()
  await c.pump()
  assert.equal(a.journal.state().status, 'paused')
  assert.equal(host.rt.engineGate.lines(), 2, '暂停的线归还名额')
  assert.equal(activeCount(c), 1, '排队的 C 自动进')
  for (const adapter of [a, b, c]) adapter.dispose()
})

test('[L5] 任务线身份：run.started 带 line/ownerBot，总览每行都有这两列', async (t) => {
  const { host } = hostWithRooms(t, ['room-a', 'room-b'])
  const a = await startLine(host, 'room-a', defFor('A'), { line: 'line-alpha', ownerBot: 'bot-main' })
  const b = await startLine(host, 'room-b', defFor('B'))

  const startedA = a.journal.events().find(entry => entry.kind === 'run.started')
  assert.equal(startedA.line, 'line-alpha', '创建时可以指定任务线 id')
  assert.equal(startedA.ownerBot, 'bot-main', '要记下构建它的主 agent')

  const view = host.rt.engineRuns()
  const rowA = view.rows.find(row => row.roomId === 'room-a')
  const rowB = view.rows.find(row => row.roomId === 'room-b')
  assert.equal(rowA.line, 'line-alpha')
  assert.equal(rowA.ownerBot, 'bot-main')
  assert.equal(rowB.line, rowB.runId, '没指定时 line 默认等于 runId')
  assert.equal(rowB.ownerBot ?? null, null, '没有构建者时如实为空')
  a.dispose()
  b.dispose()
})

// Found on a real host: a line whose first node is a gate dispatches nothing, so the
// old `driven` flag stayed false and the overview said "进行中（本进程未驱动）" about a
// run this very process had just started. Starting a run is driving it.
test('[L6] 本进程启动的门禁线算在驱动，总览不许说它未驱动', async (t) => {
  const { host } = hostWithRooms(t, ['room-g'])
  const def = pipeline([
    { id: 'G1', kind: 'gate', approver: 'human', needs: [], binds: [], ask: [{ q: '这条任务线可以继续吗？', ifRejected: '不继续' }], rejectTargets: [] },
  ])
  const adapter = await startLine(host, 'room-g', def)
  assert.equal(adapter.journal.state().nodes.G1.status, 'active', '门禁线开局就把门禁打开')

  const view = host.rt.engineRuns()
  const row = view.rows.find(item => item.roomId === 'room-g')
  assert.equal(row.driven, true, '本进程启动的 run 就是它在驱动，与派没派过单无关')
  assert.match(view.text, /进行中/)
  assert.doesNotMatch(view.text, /未驱动/)
  adapter.dispose()
})
