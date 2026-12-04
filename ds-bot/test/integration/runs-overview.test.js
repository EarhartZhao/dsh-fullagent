// M4 §5 integration: the host can list every live run in one call. It reads each
// adapter's own panel, so the overview never becomes a second source of truth.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as installEngineHost } from '../../src/host/engine-host.js'
import { createFakeHost, pipeline, sha256, work, writeNodeMeta } from './fake-host.js'

const BOTS = [{ id: 'bot-pm', name: 'pm' }]

function hostWithRooms(t, roomIds) {
  const base = mkdtempSync(join(tmpdir(), 'm4-runs-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  const rooms = roomIds.map(id => ({ id, name: `Group ${id}`, workDir: join(base, id) }))
  for (const room of rooms) mkdirSync(room.workDir, { recursive: true })
  const host = createFakeHost({ dir: base, bots: BOTS, rooms })
  host.rt.state = { rooms: Object.fromEntries(rooms.map(room => [room.id, room])) }
  installEngineHost(host.rt, { globalRunning: 8 })
  return { host, base }
}

const def = prefix => pipeline([work(`${prefix}0`, 'pm')])

async function complete(host, adapter, nodeId) {
  const state = adapter.journal.state()
  writeNodeMeta(adapter.dir, nodeId, [{ path: `${nodeId}.md`, content: nodeId, sha256: sha256(nodeId) }])
  await host.emitTask({
    type: 'task.completed', taskId: state.nodes[nodeId].taskId,
    sessionId: `s-${nodeId}`, botId: 'bot-pm', status: 'done',
  })
  await adapter.pump()
}

test('[R1] 两个房间各有 run：总览两行；关掉一个剩一行', async (t) => {
  const { host } = hostWithRooms(t, ['room-a', 'room-b'])
  const a = host.rt.openEngine('room-a', { pipeline: def('A') })
  const b = host.rt.openEngine('room-b', { pipeline: def('B') })
  await a.start(def('A'))
  await b.start(def('B'))

  assert.equal(typeof host.rt.engineRuns, 'function', '宿主要有 engineRuns 入口')
  const view = host.rt.engineRuns()
  assert.equal(view.rows.length, 2, '两个房间两个 run')
  assert.deepEqual(view.rows.map(row => row.roomId).sort(), ['room-a', 'room-b'])
  assert.ok(view.rows.every(row => row.status === 'running'))
  assert.ok(view.rows.every(row => row.nodes === 1), '每行的节点数来自该 run 自己的 panel')
  assert.equal(view.text.split('\n').filter(line => line.trim() !== '').length, 2)

  host.rt.closeEngine('room-b')
  assert.equal(host.rt.engineRuns().rows.length, 1, '关掉的 engine 不再出现')
  assert.equal(host.rt.engineRuns().rows[0].roomId, 'room-a')
  a.dispose()
  b.dispose()
})

test('[R2] completed 的 run 仍在总览里，状态如实；空宿主不抛错', async (t) => {
  const empty = hostWithRooms(t, ['room-empty'])
  const emptyView = empty.host.rt.engineRuns()
  assert.deepEqual(emptyView.rows, [])
  assert.equal(emptyView.text, '没有进行中的 run')

  const { host } = hostWithRooms(t, ['room-a', 'room-c'])
  const a = host.rt.openEngine('room-a', { pipeline: def('A') })
  const c = host.rt.openEngine('room-c', { pipeline: def('C') })
  await a.start(def('A'))
  await c.start(def('C'))
  await complete(host, c, 'C0')

  const view = host.rt.engineRuns()
  assert.equal(view.rows.length, 2, 'completed 的 run 不许从总览消失')
  const done = view.rows.find(row => row.roomId === 'room-c')
  assert.equal(done.status, 'completed')
  assert.equal(view.rows.find(row => row.roomId === 'room-a').status, 'running')
  a.dispose()
  c.dispose()
})
