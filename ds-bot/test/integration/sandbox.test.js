// M3b integration: preset pinning and sandbox denials as the engine sees them.
// The fence itself lives in DSH and is proven on the real host; here we prove the
// engine asks for it, honours a node-level override, and treats a denial as failure.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { nodeStatus, world } from '../engine/harness.js'
import { createEngineAdapter } from '../../src/host/engine-adapter.js'
import { createFakeHost, pipeline } from './fake-host.js'

const manager = (id, owner = 'pm', extra = {}) => ({
  id, owner, needs: [], kind: 'work', outputs: [`${id}.md`],
  dod: { machine: ['artifact-exists'] }, mode: 'manager', ...extra,
})

const presetsOf = (host, sessionId) => host.presets.filter(item => item.sessionId === sessionId)

// 找引擎任务的宿主会话：manager 在 tasks[0]，worker 随后。
async function startRun(t, def) {
  const w = await world(t, def)
  const host = createFakeHost({ dir: w.dir })
  const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir: w.dir, gateTimeoutMs: 0 })
  await adapter.start(def)
  return { w, host, adapter, parentTaskId: adapter.view().nodes.find(node => node.id === 'S0').taskId }
}

test('[S1] 引擎任务一律 pinned 到 workspace-write，无视 Bot/群原本的配置', async (t) => {
  const def = pipeline([manager('S0')])
  const { host, adapter, parentTaskId } = await startRun(t, def)
  // Bot 和群都配了最宽的一档：引擎任务仍然只拿 workspace-write。
  host.rt.permissionForBot = () => 'danger-full-access'
  host.room.permission = 'danger-full-access'

  const managerTask = host.tasks[0]
  assert.deepEqual(presetsOf(host, managerTask.sessionId).map(item => item.preset), ['workspace-write'], 'manager 会话被钉在 workspace-write')

  await adapter.requestWorker(parentTaskId, { title: '做接口', brief: '把接口做出来' })
  const workerTask = host.tasks[1]
  assert.deepEqual(presetsOf(host, workerTask.sessionId).map(item => item.preset), ['workspace-write'], 'worker 会话也被钉在 workspace-write')
  adapter.dispose()
})

test('[S2] 节点写了 sandbox: danger-full-access 才放宽，且留一次放行日志', async (t) => {
  const def = pipeline([manager('S0', 'pm', { sandbox: 'danger-full-access' })])
  const { host, adapter } = await startRun(t, def)
  const sessionId = host.tasks[0].sessionId
  assert.deepEqual(presetsOf(host, sessionId).map(item => item.preset), ['danger-full-access'], '节点显式要求才放宽')
  assert.match(JSON.stringify(host.warnings), /danger-full-access/i, '放行要留痕，不能默默继承')
  adapter.dispose()
})

test('[S3] FS_SANDBOX_DENIED 是失败：worker 落 failed、由 manager 处置、不自动重试', async (t) => {
  const def = pipeline([manager('S0')])
  const { w, host, adapter, parentTaskId } = await startRun(t, def)
  await adapter.requestWorker(parentTaskId, { title: '做接口', brief: '把接口做出来' })
  const worker = host.tasks[1]
  const tasksBefore = host.tasks.length
  const kindsBefore = w.known().length

  await host.emitTask({
    type: 'task.failed', taskId: worker.id, sessionId: worker.sessionId, botId: 'bot-pm',
    status: 'failed', error: 'FS_SANDBOX_DENIED: write outside the workspace',
  })
  await adapter.pump()

  const reported = w.known().slice(kindsBefore).filter(entry => entry.kind === 'task.reported')
  assert.equal(reported.length, 1, '拒绝要落成一条 task.reported')
  assert.equal(reported[0].reportKind, 'failed', '不许当环境问题忽略')
  assert.match(JSON.stringify(reported[0].evidence), /FS_SANDBOX_DENIED/, '失败原因要留痕')
  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'active', 'worker 失败不改节点状态')
  assert.equal(host.tasks.length, tasksBefore, '不许自动重试同一个越权动作')
  assert.equal(w.snapshot().tasks['S0#1#w1'].status, 'failed')

  const relay = host.delivered.at(-1)
  assert.ok(relay !== undefined, '失败要回投给 manager 处置')
  assert.match(String(relay.text), /FS_SANDBOX_DENIED/, '摘要要带拒绝原因，manager 才知道为什么失败')
  adapter.dispose()
})

test('[S4] 越权写被拒之后，engine 不会把同一个 worker 再派一遍', async (t) => {
  const def = pipeline([manager('S0')])
  const { host, adapter, parentTaskId } = await startRun(t, def)
  await adapter.requestWorker(parentTaskId, { title: '做接口', brief: '把接口做出来' })
  const worker = host.tasks[1]
  await host.emitTask({
    type: 'task.failed', taskId: worker.id, sessionId: worker.sessionId, botId: 'bot-pm',
    status: 'failed', error: 'FS_SANDBOX_DENIED: write outside the workspace',
  })
  await adapter.pump()
  await adapter.pump()
  assert.equal(host.tasks.length, 2, '失败不触发重建或重派')
  adapter.dispose()
})
