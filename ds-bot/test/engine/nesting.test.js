// M3a core: three layers. A manager task (depth 1) asks the engine for workers, the
// engine numbers them, and each worker's report comes back as one relay to the manager.
// Event kinds do not change — only task.spawned gains parentTaskId/depth/mode.
//
// Contract: docs/pipeline/M3-PLAN.md §2–§5 and the M3a brief.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { assertReplay, nodeStatus, world } from './harness.js'

const sha = text => createHash('sha256').update(text).digest('hex')

const pipeline = (nodes, quota = {}) => ({
  pipeline: 'nest', version: 1, policyVersion: 1,
  quota: { tasksPerAgent: 20, workersPerTask: 4, depth: 3, globalRunning: 20, ...quota },
  dodRegistry: {},
  dialog: { pairLimit: 20, rootLimit: 100, hopLimit: 8, taskLimit: 60 },
  nodes,
})
// A Task Agent: it plans and splits, the workers write. `mode` is a node field, not a
// separate code path (TECHNICAL-DESIGN §4.1).
const manager = (id, owner = 'pm', extra = {}) => ({
  id, owner, needs: [], kind: 'work', outputs: [`${id}.md`],
  dod: { machine: [] }, mode: 'manager', ...extra,
})

async function started(t, nodes, quota) {
  const w = await world(t, pipeline(nodes, quota))
  const run = w.start()
  assert.equal(run.error, undefined, `start failed: ${run.error?.code ?? run.error?.message}`)
  return w
}

const spawn = (w, taskId, input = {}) => w.attempt(() => w.core.spawnWorker(w.snapshot(), {
  taskId, title: input.title ?? `worker of ${taskId}`, brief: input.brief ?? '把这一块做掉',
}))

const workerReport = (w, taskId, kind = 'ready', extra = {}) => w.attempt(() => w.core.report(w.snapshot(), {
  nodeId: 'S0', taskId, kind, evidence: extra.evidence ?? `${taskId} done`,
  artifacts: kind === 'ready' ? [{ path: `${taskId}.md`, sha256: sha(taskId) }] : [],
  ...extra,
}))

test('[N1] 三层跑通：manager 拆两个 worker → 各自上报 → 父任务汇总 → 节点 passed', async (t) => {
  const w = await started(t, [manager('S0')])
  const parent = w.taskIdOf('S0')

  const first = spawn(w, parent, { title: '做接口' })
  const second = spawn(w, parent, { title: '做页面' })
  assert.equal(first.error, undefined, `第一次派 worker 失败：${first.error?.code}`)
  assert.equal(second.error, undefined, `第二次派 worker 失败：${second.error?.code}`)
  assert.deepEqual(first.events.map(entry => entry.kind), ['task.spawned'], '一次申请只追加一条事件')
  assert.deepEqual(second.events.map(entry => entry.kind), ['task.spawned'])

  const worker1 = first.events[0]
  const worker2 = second.events[0]
  assert.equal(worker1.taskId, 'S0#1#w1', 'worker id = <parent>#w<n>')
  assert.equal(worker2.taskId, 'S0#1#w2')
  assert.equal(worker1.parentTaskId, 'S0#1')
  assert.equal(worker1.depth, 2, '顶层任务 depth 1，worker depth 2')
  assert.equal(worker1.mode, 'worker')
  assert.equal(worker1.nodeId, 'S0', 'worker 挂在父任务的节点上')

  const r1 = workerReport(w, 'S0#1#w1')
  const r2 = workerReport(w, 'S0#1#w2')
  assert.equal(r1.error, undefined, `worker 上报被拒：${r1.error?.code ?? r1.error?.message}`)
  assert.equal(r2.error, undefined)
  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'active', 'worker 完成不能直接改节点状态')

  // 回投：每个 worker 的 report 恰好一条 relay，落到父任务。
  const effects = w.core.effects([...r1.events, ...r2.events])
  assert.equal(effects.relay.length, 2, '两个 worker 各一条回投，不多不少')
  assert.deepEqual(effects.relay.map(item => item.parentTaskId), ['S0#1', 'S0#1'])
  assert.deepEqual(effects.relay.map(item => item.taskId), ['S0#1#w1', 'S0#1#w2'])
  assert.ok(effects.relay.every(item => item.kind === 'ready'))
  assert.match(effects.relay[0].text, /S0#1#w1/, '摘要要能认出是哪个 worker')
  assert.match(effects.relay[0].text, /S0#1#w1\.md/, '摘要要带工件路径')
  assert.ok(effects.relay[0].text.split(/\s+/).length <= 100, '摘要 ≤100 词')

  const final = w.attempt(() => w.core.report(w.snapshot(), {
    nodeId: 'S0', taskId: parent, kind: 'ready', evidence: '两块都合完了',
    artifacts: [{ path: 'S0.md', sha256: sha('S0') }],
  }))
  assert.equal(final.error, undefined)
  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'passed', '只有父任务的 report 能让节点过')
  assert.equal(w.core.effects(final.events).relay.length, 0, '顶层任务的 report 不回投给自己')
  assertReplay(w, assert)
})

test('[N2] 配额：第 5 个 spawnWorker 抛 WorkerLimitExceeded，且一条事件都不写', async (t) => {
  const w = await started(t, [manager('S0')], { workersPerTask: 4 })
  const parent = w.taskIdOf('S0')
  for (let index = 1; index <= 4; index += 1) {
    assert.equal(spawn(w, parent).error, undefined, `第 ${index} 个应该能派`)
  }
  const before = w.known().length
  const fifth = spawn(w, parent)
  assert.equal(fifth.error?.code, 'WorkerLimitExceeded', '第 5 个必须被拒')
  assert.equal(fifth.error?.details?.limit, 4)
  assert.equal(w.known().length, before, '被拒的申请不得留下半条事件')
})

test('[N3] depth 超限：depth 3 的 manager 再拆 worker 抛 DepthExceeded', async (t) => {
  const w = await started(t, [manager('S0')], { depth: 3 })
  const parent = w.taskIdOf('S0')

  // 第三层已经是一个 manager（M3 允许 worker 自己再当 manager，这里直接按事件形状造）。
  w.journal.commit(() => [{
    kind: 'task.spawned', taskId: 'S0#1#w1#w1', nodeId: 'S0', owner: 'pm',
    parentTaskId: 'S0#1#w1', depth: 3, mode: 'manager', workersLimit: 4,
  }])
  assert.equal(w.snapshot().tasks['S0#1#w1#w1'].depth, 3)

  const before = w.known().length
  const over = spawn(w, 'S0#1#w1#w1')
  assert.equal(over.error?.code, 'DepthExceeded', 'depth 3 再拆就是第 4 层')
  assert.equal(over.error?.details?.depth, 4, 'details.depth 是“想去的深度”')
  assert.equal(over.error?.details?.limit, 3)
  assert.equal(w.known().length, before, '被拒的申请一条事件都不写')

  // 第一层照常可以拆：不是所有申请都被卡死。
  assert.equal(spawn(w, parent).error, undefined)
})

test('[N4] worker 失败立即释放名额，taskId 继续递增', async (t) => {
  const w = await started(t, [manager('S0')], { workersPerTask: 2 })
  const parent = w.taskIdOf('S0')
  assert.equal(spawn(w, parent).error, undefined)
  assert.equal(spawn(w, parent).error, undefined)
  assert.equal(spawn(w, parent).error?.code, 'WorkerLimitExceeded', '满员时先拒')

  const failed = workerReport(w, 'S0#1#w1', 'failed', { evidence: '接口挂了' })
  assert.equal(failed.error, undefined)
  assert.equal(w.snapshot().tasks['S0#1#w1'].status, 'failed')
  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'active', 'worker 失败不能把节点标 blocked')

  const effects = w.core.effects(failed.events)
  assert.equal(effects.relay.length, 1, '失败也要回投给父任务')
  assert.equal(effects.relay[0].kind, 'failed')
  assert.match(effects.relay[0].text, /接口挂了/, '摘要要带失败原因')

  const again = spawn(w, parent)
  assert.equal(again.error, undefined, '失败释放名额后应能再派')
  assert.equal(again.events[0].taskId, 'S0#1#w3', '编号按已派过的 worker 递增，不回收')
})

test('[N5] worker 编号可重放：同一序列得到同一批 taskId', async (t) => {
  const w = await started(t, [manager('S0')])
  const parent = w.taskIdOf('S0')
  spawn(w, parent)
  spawn(w, parent)
  workerReport(w, 'S0#1#w1')
  const state = w.snapshot()
  assert.deepEqual(Object.keys(state.tasks).sort(), ['S0#1', 'S0#1#w1', 'S0#1#w2'])
  assertReplay(w, assert)
})

// 名额口径（2026-12-01 定稿）：占额 = queued | working | lost；任何 report 即释放；
// task.lost 不减名额（否则重建前能多派一个，重建 +1 就超上限）。
test('[N6] lost 不减名额、rebuilt 不加名额：4 个在跑时丢一个仍拒绝，直到它 report', async (t) => {
  const w = await started(t, [manager('S0')], { workersPerTask: 4 })
  const parent = w.taskIdOf('S0')
  for (let index = 1; index <= 4; index += 1) assert.equal(spawn(w, parent).error, undefined)
  assert.equal(w.snapshot().tasks[parent].workers.active, 4)

  w.journal.commit(() => [{ kind: 'task.lost', taskId: 'S0#1#w1', reason: 'session lost' }])
  assert.equal(w.snapshot().tasks['S0#1#w1'].status, 'lost')
  assert.equal(w.snapshot().tasks[parent].workers.active, 4, 'lost 的 worker 还等着重建，不能腾名额')
  assert.equal(spawn(w, parent).error?.code, 'WorkerLimitExceeded', '丢了一个也不许多派')

  w.journal.commit(() => w.core.rebuild(w.snapshot(), { taskId: 'S0#1#w1' }))
  assert.equal(w.snapshot().tasks['S0#1#w1'].generation, 1)
  assert.equal(w.snapshot().tasks[parent].workers.active, 4, 'rebuild 是抵消动作，不额外 +1')
  assert.equal(spawn(w, parent).error?.code, 'WorkerLimitExceeded', '重建完仍然满员')

  // report 才是 worker 的终点：这一份交了才腾出名额。
  const done = workerReport(w, 'S0#1#w1')
  assert.equal(done.error, undefined)
  assert.equal(w.snapshot().tasks[parent].workers.active, 3)
  const again = spawn(w, parent)
  assert.equal(again.error, undefined, 'report 之后才允许再派')
  assert.equal(again.events[0].taskId, 'S0#1#w5')
})
