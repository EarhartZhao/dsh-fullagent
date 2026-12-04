// M4: the "global gate" used to be per run — two rooms each allowed 8, so sixteen ran
// at once. The host now owns one counter, a FIFO queue across runs, and rebuilds that
// count from the journals after a restart.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { nodeStatus } from '../engine/harness.js'
import { install as installEngineHost } from '../../src/host/engine-host.js'
import { createFakeHost, pipeline, sha256, work, writeNodeMeta } from './fake-host.js'

const OWNERS = ['pm', 'dev', 'qa', 'ops']
const BOTS = OWNERS.map(owner => ({ id: `bot-${owner}`, name: owner }))

// `count` independent root nodes, one owner each (parse forbids one agent holding two
// active nodes at once).
const runDef = (prefix, count, quota = {}) => pipeline(
  Array.from({ length: count }, (_, index) => work(`${prefix}${index}`, OWNERS[index % OWNERS.length])),
  { quota: { tasksPerAgent: 20, workersPerTask: 4, depth: 3, globalRunning: 8, ...quota } },
)

function hostWithRooms(t, rooms, { tokenUsage } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'm4-gate-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  const roomDefs = rooms.map(id => ({ id, name: `Group ${id}`, workDir: join(base, id) }))
  for (const room of roomDefs) mkdirSync(room.workDir, { recursive: true })
  const host = createFakeHost({ dir: base, bots: BOTS, rooms: roomDefs, ...(tokenUsage === undefined ? {} : { tokenUsage }) })
  host.rt.state = { rooms: Object.fromEntries(roomDefs.map(room => [room.id, room])) }
  return { host, base }
}

const engineOf = (rt, roomId, def) => rt.openEngine(roomId, { pipeline: def })

// Reports a node's task as ready, writing its declared artifact first so closure holds.
async function complete(host, adapter, runDir, nodeId, content = nodeId) {
  const state = adapter.journal.state()
  writeNodeMeta(runDir, nodeId, [{ path: `${nodeId}.md`, content, sha256: sha256(content) }])
  await host.emitTask({
    type: 'task.completed', taskId: state.nodes[nodeId].taskId,
    sessionId: `s-${nodeId}`, botId: `bot-${state.nodes[nodeId].owner}`, status: 'done',
  })
  await adapter.pump()
}

const kinds = adapter => adapter.journal.events().map(entry => entry.kind)

test('[G1] 两个 run 共享一个 host 上限：总在跑 ≤ 6，超出的节点仍 pending 且落 QUOTA_BLOCKED', async (t) => {
  const { host, base } = hostWithRooms(t, ['room-1', 'room-2'])
  installEngineHost(host.rt, { globalRunning: 6 })
  const def1 = runDef('A', 4, { globalRunning: 4 })
  const def2 = runDef('B', 4, { globalRunning: 4 })
  const first = engineOf(host.rt, 'room-1', def1)
  await first.start(def1)
  assert.equal(host.tasks.length, 4, '第一个 run 先拿满自己的 4 个')

  const second = engineOf(host.rt, 'room-2', def2)
  await second.start(def2)

  assert.equal(host.rt.engineGate.running(), 6, 'host 计数只到上限')
  assert.equal(host.rt.engineGate.limit, 6)
  assert.equal(host.tasks.length, 6, '第二个 run 只多跑了 2 个')
  assert.equal(second.view().nodes.filter(node => node.status === 'active').length, 2)
  assert.equal(second.view().nodes.filter(node => node.status === 'pending').length, 2, '被挡的节点仍 pending')
  assert.ok(kinds(second).includes('quota.blocked'), '拿不到名额要落 quota.blocked')

  // 释放一个，第二个 run 的排队节点才能进来。
  await complete(host, first, first.dir, 'A0')
  await first.pump()
  await second.pump()
  assert.ok(host.rt.engineGate.running() <= 6)
  assert.equal(second.view().nodes.filter(node => node.status === 'active').length, 3)
  first.dispose()
  second.dispose()
  assert.ok(base !== undefined)
})

test('[G2] FIFO：名额释放时先申请的节点先拿到，跨 run 统一排序', async (t) => {
  const { host } = hostWithRooms(t, ['room-1', 'room-2'])
  installEngineHost(host.rt, { globalRunning: 1 })
  const defA = runDef('A', 2, { globalRunning: 2 })
  const defB = runDef('B', 2, { globalRunning: 2 })
  const a = engineOf(host.rt, 'room-1', defA)
  await a.start(defA) // A0 拿走唯一名额；A1 先排队
  const b = engineOf(host.rt, 'room-2', defB)
  await b.start(defB) // B0、B1 后来排队

  assert.equal(host.rt.engineGate.running(), 1)
  assert.equal(nodeStatus(a.journal.state(), 'A0'), 'active')

  await complete(host, a, a.dir, 'A0')
  await a.pump()
  await b.pump()
  assert.equal(nodeStatus(a.journal.state(), 'A1'), 'active', 'A1 比 B0 先申请，先拿到名额')
  assert.equal(nodeStatus(b.journal.state(), 'B0'), 'pending')

  await complete(host, a, a.dir, 'A1')
  await a.pump()
  await b.pump()
  assert.equal(nodeStatus(b.journal.state(), 'B0'), 'active', 'B0 比 B1 早')
  a.dispose()
  b.dispose()
})

test('[G3] 任务结束归还名额，并补一条 QUOTA_RELEASED', async (t) => {
  const { host } = hostWithRooms(t, ['room-1'])
  installEngineHost(host.rt, { globalRunning: 2 })
  const def = runDef('A', 2, { globalRunning: 2 })
  const adapter = engineOf(host.rt, 'room-1', def)
  await adapter.start(def)
  assert.equal(host.rt.engineGate.running(), 2)

  await complete(host, adapter, adapter.dir, 'A0')
  assert.equal(host.rt.engineGate.running(), 1, 'report 之后归还一个')
  assert.ok(kinds(adapter).includes('quota.released'), 'QUOTA_RELEASED 要真的落事件')

  await complete(host, adapter, adapter.dir, 'A1')
  assert.equal(host.rt.engineGate.running(), 0)
  adapter.dispose()
})

test('[G4] task.lost 也归还名额', async (t) => {
  const { host } = hostWithRooms(t, ['room-1'])
  installEngineHost(host.rt, { globalRunning: 2 })
  const def = runDef('A', 2, { globalRunning: 2 })
  const adapter = engineOf(host.rt, 'room-1', def)
  await adapter.start(def)
  const rtTaskId = host.tasks[0].id
  assert.equal(await adapter.taskLost(rtTaskId, 'session lost'), true)
  assert.equal(host.rt.engineGate.running(), 1, '丢了的任务不再占名额')
  adapter.dispose()
})

test('[G5] 重启后从各 run 的在跑任务重建计数，不会瞬间超限', async (t) => {
  const { host } = hostWithRooms(t, ['room-1'])
  installEngineHost(host.rt, { globalRunning: 4 })
  const def = runDef('A', 3, { globalRunning: 4 })
  const adapter = engineOf(host.rt, 'room-1', def)
  await adapter.start(def)
  assert.equal(host.rt.engineGate.running(), 3)
  adapter.dispose()

  // 模拟重启：内存里的 gate 没了，journal 还在。
  host.rt.engines.clear()
  delete host.rt.engineGate
  installEngineHost(host.rt, { globalRunning: 4 })
  await host.rt.recoverEngines()
  assert.equal(host.rt.engineGate.running(), 3, '重建的初始值就是三个在跑的任务')

  const def2 = runDef('B', 2, { globalRunning: 4 })
  const second = engineOf(host.rt, 'room-1', def2)
  await second.start(def2)
  assert.ok(host.rt.engineGate.running() <= 4, '共享同一上限')
  second.dispose()
})
