// P2: two levels only, and every work node may split.
//
// Contract (the implementation follows these assertions):
//   quota.depth defaults to 2; an explicit `depth: 3` in a pipeline is still honoured,
//   so old definitions do not become illegal.
//   spawnWorker is allowed when the parent task's node kind is 'work' — the old
//   `mode === 'manager'` restriction is gone. review/gate nodes are refused.
//   A refused spawn writes no event at all (no task.spawned, no session).
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { nodeStatus, world } from './harness.js'

const sha = text => createHash('sha256').update(text).digest('hex')

// `depth` is only included when the test asks for it: the default is what P2 changes.
const pipeline = ({ depth, nodes }) => ({
  pipeline: 'p2', version: 1, policyVersion: 1,
  quota: { tasksPerAgent: 20, workersPerTask: 4, globalRunning: 8, ...(depth === undefined ? {} : { depth }) },
  dodRegistry: {},
  dialog: { pairLimit: 20, rootLimit: 100, hopLimit: 8, taskLimit: 60 },
  nodes,
})
const work = (id, owner = 'pm', extra = {}) => ({
  id, owner, needs: [], kind: 'work', outputs: [`${id}.md`], dod: { machine: [] }, ...extra,
})
const review = (id, owner, needs, reviewOf) => ({
  id, owner, needs, kind: 'review', reviewOf,
  outputs: [`reviews/${id}.yaml`], checklist: ['不可测条目', '验收覆盖', '边界与异常'], checklistFrom: 'pipeline',
})
async function started(t, def) {
  const w = await world(t, def)
  const run = w.start()
  assert.equal(run.error, undefined, `start failed: ${run.error?.code ?? run.error?.message}`)
  return w
}
const spawn = (w, taskId) => w.attempt(() => w.core.spawnWorker(w.snapshot(), { taskId, title: '子任务', brief: '做这一块' }))
const spawnEvents = w => w.known().filter(entry => entry.kind === 'task.spawned')

test('[D1] quota.depth 缺省是 2：节点席位 1、子 agent 2，再拆必须被拒', async (t) => {
  const w = await started(t, pipeline({ nodes: [work('A')] }))
  assert.equal(w.snapshot().pipeline.quota.depth ?? 2, 2, '缺省深度是 2')
  const parent = w.taskIdOf('A')
  const topSpawns = spawnEvents(w).length // 节点自己的 task.spawned
  const first = spawn(w, parent)
  assert.equal(first.error, undefined, `depth 2 的子 agent 应该允许：${first.error?.code}`)
  const childId = first.events[0].taskId
  assert.equal(w.snapshot().tasks[childId].depth, 2)

  const before = w.known().length
  const tooDeep = spawn(w, childId)
  assert.equal(tooDeep.error?.code, 'DepthExceeded', '再拆就是第 3 层，必须被拒')
  assert.equal(tooDeep.error?.details?.depth, 3)
  assert.equal(tooDeep.error?.details?.limit, 2)
  assert.equal(w.known().length, before, '被拒的申请一条事件都不写')
  assert.equal(spawnEvents(w).length, topSpawns + 1, '也不许悄悄落一个 task.spawned')
})

test('[D2] pipeline 显式写 depth: 3 仍然被尊重（旧定义不会突然非法）', async (t) => {
  const w = await started(t, pipeline({ depth: 3, nodes: [work('A')] }))
  assert.equal(w.snapshot().pipeline.quota.depth, 3, '显式 3 保留')
  let id = w.taskIdOf('A')
  for (const level of [2, 3]) {
    const next = spawn(w, id)
    assert.equal(next.error, undefined, `显式 depth 3 下第 ${level} 层应该允许：${next.error?.code}`)
    id = next.events[0].taskId
  }
  assert.equal(spawn(w, id).error?.code, 'DepthExceeded', '第 4 层仍然被拒')
})

test('[D3] 普通 work 节点（不是 manager）也能拆子 agent', async (t) => {
  const w = await started(t, pipeline({ nodes: [work('A', 'pm', { mode: 'worker' })] }))
  const parent = w.taskIdOf('A')
  assert.equal(w.snapshot().tasks[parent].mode, 'worker')
  const result = spawn(w, parent)
  assert.equal(result.error, undefined, `work 节点应能拆：${result.error?.code ?? ''}`)
  assert.equal(w.snapshot().tasks[result.events[0].taskId].parentTaskId, parent)
})

test('[D4] review 节点不能拆子 agent：拒绝且不写事件', async (t) => {
  const w = await started(t, pipeline({ nodes: [work('A'), review('R', 'qa', ['A'], 'A')] }))
  w.attempt(() => w.core.report(w.snapshot(), {
    nodeId: 'A', taskId: w.taskIdOf('A'), kind: 'ready', evidence: 'A done',
    artifacts: [{ path: 'A.md', sha256: sha('A') }], checks: [],
  }))
  w.attempt(() => w.core.activate(w.snapshot(), 'R'))
  assert.equal(nodeStatus(w.snapshot(), 'R'), 'active')

  const before = w.known().length
  const refused = spawn(w, w.taskIdOf('R'))
  assert.equal(refused.error?.code, 'IllegalTransition', '评审节点不该有下属')
  assert.ok(String(refused.error?.message).trim() !== '', '拒绝要说清原因')
  assert.equal(w.known().length, before, '被拒的申请一条事件都不写')
})

test('[D5] gate 节点不能拆子 agent', async (t) => {
  const def = pipeline({ nodes: [{ id: 'G1', kind: 'gate', approver: 'human', needs: [], binds: [], ask: [{ q: '?', ifRejected: 'no' }], rejectTargets: [] }] })
  const w = await started(t, def)
  // 门禁不产 task，这里直接按事件形状造一个挂在 gate 上的任务，校验 spawnWorker 的 kind 判据。
  w.journal.commit(() => [{
    kind: 'task.spawned', taskId: 'G1#1', nodeId: 'G1', owner: 'pm', depth: 1, mode: 'worker', parentTaskId: null,
  }])
  const refused = spawn(w, 'G1#1')
  assert.equal(refused.error?.code, 'IllegalTransition', '门禁节点不该有下属')
})
