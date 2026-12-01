// The real run's G1 rejection did nothing: S1 was re-dispatched with the same brief as
// before, so the agent simply redid the work. A rejection must reach the rework brief.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { nodeStatus, world } from '../engine/harness.js'
import { createEngineAdapter } from '../../src/host/engine-adapter.js'
import { createFakeHost, gate, pipeline, sha256, work, writeNodeMeta } from './fake-host.js'

const NOTE = 'AC-18 判定口径与 PRD 6.2/8.2 冲突；补 12 个边界态（2000 次阈值、4 分钟/1600 次、连接六态、20 万字符容量）'

const DEF = () => pipeline([
  work('S0', 'pm'),
  work('S1', 'dev', ['S0']),
  gate('G1', ['S1']),
  work('S2', 'pm', ['G1']),
])

const tasksOf = (host, nodeId) => host.tasks.filter(task => String(task.title).includes(`] ${nodeId}`))

async function startRun(t) {
  const def = DEF()
  const dir = mkdtempSync(join(tmpdir(), 'rework-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const host = createFakeHost({ dir })
  const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir, gateTimeoutMs: 0 })
  const w = await world(t, def, { dir })
  await adapter.start(def)
  return { def, w, host, adapter }
}

// The node's task reports ready with one artifact in its own directory.
async function deliver(w, host, adapter, nodeId, content) {
  writeNodeMeta(w.dir, nodeId, [{ path: `${nodeId}.md`, content, sha256: sha256(content) }])
  await host.emitTask({
    type: 'task.completed', taskId: w.snapshot().nodes[nodeId].taskId,
    sessionId: `s-${nodeId}`, botId: 'bot-pm', status: 'done',
  })
  await adapter.pump()
}

test('[W1] 驳回把原因记在目标节点上，不覆盖 lastRejected', async (t) => {
  const { w, host, adapter } = await startRun(t)
  await deliver(w, host, adapter, 'S0', 'v1')
  await deliver(w, host, adapter, 'S1', 'v1')
  assert.equal(w.snapshot().gates.G1.state, 'open')

  await adapter.onGoalControl({ action: 'reject', gateId: 'G1', target: 'S1', reasonCode: 'acceptance-missing', note: NOTE })
  await adapter.pump()

  const node = w.snapshot().nodes.S1
  assert.equal(node.lastRejection?.gateId, 'G1')
  assert.equal(node.lastRejection?.target, 'S1')
  assert.equal(node.lastRejection?.reasonCode, 'acceptance-missing')
  assert.equal(node.lastRejection?.note, NOTE)
  assert.ok(Number.isFinite(node.lastRejection?.at), '要带时间，审计要用')
  assert.equal(node.lastRejected, undefined, 'lastRejected 是非法上报用的，不能被驳回覆盖')
  adapter.dispose()
})

test('[W2] 首次派单不带驳回原因；返工轮（attempt 2）的 brief 带 gate、原因码与原文', async (t) => {
  const { w, host, adapter } = await startRun(t)
  await deliver(w, host, adapter, 'S0', 'v1')
  await deliver(w, host, adapter, 'S1', 'v1')
  assert.equal(w.snapshot().gates.G1.state, 'open')

  const first = String(tasksOf(host, 'S1')[0].brief)
  assert.doesNotMatch(first, /rejected at gate/i, '第一次派单不该无故说被驳回')
  assert.ok(!first.includes(NOTE))

  await adapter.onGoalControl({ action: 'reject', gateId: 'G1', target: 'S1', reasonCode: 'acceptance-missing', note: NOTE })
  await adapter.pump()

  assert.equal(w.snapshot().nodes.S1.attempt, 2, '驳回后目标节点重新激活')
  const rework = tasksOf(host, 'S1').at(-1)
  assert.ok(rework !== undefined)
  const brief = String(rework.brief)
  assert.match(brief, /rejected at gate/i, '返工轮要说清是被驳回的')
  assert.match(brief, /G1/, '要带门禁 id')
  assert.match(brief, /acceptance-missing/, '要带原因码')
  assert.ok(brief.includes(NOTE), '驳回理由要逐字带进 brief')
  adapter.dispose()
})

test('[W3] 返工成功后 lastRejection 保留（审计），但后续的 brief 不再重复旧理由', async (t) => {
  const { w, host, adapter } = await startRun(t)
  await deliver(w, host, adapter, 'S0', 'v1')
  await deliver(w, host, adapter, 'S1', 'v1')
  await adapter.onGoalControl({ action: 'reject', gateId: 'G1', target: 'S1', reasonCode: 'acceptance-missing', note: NOTE })
  await adapter.pump()

  await deliver(w, host, adapter, 'S1', 'v2')
  assert.equal(nodeStatus(w.snapshot(), 'S1'), 'passed', '返工这一轮要能通过')
  assert.equal(w.snapshot().nodes.S1.lastRejection?.note, NOTE, '成功之后审计记录仍在')

  // 再驳一次，换一个理由：新一轮的 brief 只许带新理由，旧的不许残留。
  const NEW_NOTE = '范围太大，先砍到只做双人协作'
  await adapter.onGoalControl({ action: 'reject', gateId: 'G1', target: 'S1', reasonCode: 'scope', note: NEW_NOTE })
  await adapter.pump()
  const latest = String(tasksOf(host, 'S1').at(-1).brief)
  assert.ok(latest.includes(NEW_NOTE), '新驳回理由要出现')
  assert.ok(!latest.includes(NOTE), '上一轮的驳回理由不许残留')
  adapter.dispose()
})
