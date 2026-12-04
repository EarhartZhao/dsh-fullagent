// M3a integration: the engine dispatches a worker the way it dispatches any task.
// A worker is an ordinary DS Bot task — parentage only exists in events — so dispatch,
// report, relay and rebuild all reuse the M1/M2 paths.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { nodeStatus, world } from '../engine/harness.js'
import { createEngineAdapter } from '../../src/host/engine-adapter.js'
import { createFakeHost, pipeline, sha256, writeNodeMeta } from './fake-host.js'

// A Task Agent: it plans and splits. `mode` is a node field (TECHNICAL-DESIGN §4.1).
const manager = (id, owner = 'pm') => ({
  id, owner, needs: [], kind: 'work', outputs: [`${id}.md`],
  dod: { machine: ['artifact-exists'] }, mode: 'manager',
})

// The one engine entry the worker_spawn tool calls. One canonical name: aliases were
// removed so the tool and the tests cannot drift apart.
async function requestWorker(adapter, taskId, input) {
  assert.equal(typeof adapter.requestWorker, 'function', 'adapter 必须提供 requestWorker')
  return adapter.requestWorker(taskId, input)
}

function writeWorkerMeta(dir, files) {
  mkdirSync(dir, { recursive: true })
  for (const file of files) writeFileSync(join(dir, file.path), file.content)
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({
    owner: 'worker', status: 'done',
    artifacts: files.map(file => ({ path: file.path, sha256: file.sha256 })),
  }))
}

async function start(t, def, { dispatched = 1 } = {}) {
  const w = await world(t, def)
  const host = createFakeHost({ dir: w.dir })
  const adapter = createEngineAdapter({
    rt: host.rt, room: host.room, pipeline: def, dir: w.dir, gateTimeoutMs: 0,
  })
  await adapter.start(def)
  const node = adapter.view().nodes.find(item => item.id === 'S0')
  assert.ok(node !== undefined)
  assert.equal(host.tasks.length, dispatched, '根节点要先被派出去')
  return { w, host, adapter, parentTaskId: node.taskId }
}

test('[I-N1] 三层被真的派发：worker 落在 <runDir>/<node>/workers/<taskId>/', async (t) => {
  const def = pipeline([manager('S0')])
  const { w, host, adapter, parentTaskId } = await start(t, def)

  const spawned = await requestWorker(adapter, parentTaskId, { title: '做接口', brief: '把接口做出来' })
  assert.equal(spawned.ok, true)
  assert.equal(spawned.taskId, 'S0#1#w1')
  assert.equal(spawned.depth, 2)
  assert.equal(host.tasks.length, 2, 'worker 必须通过 rt.startTask 派出去')
  const worker = host.tasks[1]
  const workerDir = join(w.dir, 'S0', 'workers', 'S0#1#w1')
  assert.equal(worker.workdir, workerDir, 'worker 的 workdir 要在自己的子目录里')
  assert.ok(existsSync(workerDir), 'worker 目录必须先建好')
  assert.match(String(worker.title), /S0#1#w1/, '派单标题要带 worker 的 taskId，重建时才认得回来')
  adapter.dispose()
})

test('[I-N2] worker 完成 → 父任务会话恰好收到一条摘要', async (t) => {
  const def = pipeline([manager('S0')])
  const { w, host, adapter, parentTaskId } = await start(t, def)
  await requestWorker(adapter, parentTaskId, { title: '做接口', brief: '把接口做出来' })
  const worker = host.tasks[1]
  writeWorkerMeta(join(w.dir, 'S0', 'workers', 'S0#1#w1'), [
    { path: 'w1.md', content: '接口说明', sha256: sha256('w1.md') },
  ])

  await host.emitTask({ type: 'task.completed', taskId: worker.id, sessionId: worker.sessionId, botId: 'bot-pm', status: 'done' })
  await adapter.pump()

  assert.equal(host.delivered.length, 1, 'worker 完成只回投一条，不给父任务刷屏')
  const relay = host.delivered[0]
  assert.equal(relay.toId, 'bot-pm', '回投给父任务的 Bot')
  assert.equal(relay.sessionId, host.tasks[0].sessionId, '回投进父任务那个会话')
  assert.equal(relay.role, 'task-report')
  assert.match(String(relay.text), /S0#1#w1/, '摘要要说明是哪个 worker')
  assert.match(String(relay.text), /w1\.md/, '摘要要带工件路径')
  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'active', 'worker 完成不改节点状态')
  adapter.dispose()
})

test('[I-N3] 父任务会话没了：回投只记日志，不崩', async (t) => {
  const def = pipeline([manager('S0')])
  const { w, host, adapter, parentTaskId } = await start(t, def)
  await requestWorker(adapter, parentTaskId, { title: '做接口', brief: '把接口做出来' })
  host.rt.deliver = async () => { throw new Error('the parent Session is gone') }
  const worker = host.tasks[1]
  writeWorkerMeta(join(w.dir, 'S0', 'workers', 'S0#1#w1'), [
    { path: 'w1.md', content: '接口说明', sha256: sha256('w1.md') },
  ])

  await host.emitTask({ type: 'task.completed', taskId: worker.id, sessionId: worker.sessionId, botId: 'bot-pm', status: 'done' })
  await adapter.pump()
  assert.ok(w.known().some(entry => entry.kind === 'task.reported'), 'worker 的结果仍然要落事件')
  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'active')
  adapter.dispose()
})

test('[I-N4] worker 会话丢失：task.rebuilt generation+1，同一 taskId 不重复派单', async (t) => {
  const def = pipeline([manager('S0')])
  const { w, host, adapter, parentTaskId } = await start(t, def)
  await requestWorker(adapter, parentTaskId, { title: '做接口', brief: '把接口做出来' })
  const worker = host.tasks[1]

  await adapter.taskLost(worker.id, 'session lost')
  await adapter.pump()

  const rebuilt = w.known().filter(entry => entry.kind === 'task.rebuilt')
  assert.equal(rebuilt.length, 1, '丢失一次只重建一次')
  assert.equal(rebuilt[0].taskId, 'S0#1#w1')
  assert.equal(rebuilt[0].generation, 1, '重建后代际加一')
  assert.equal(w.snapshot().tasks['S0#1#w1'].status, 'queued', '重建后排队等重派')

  assert.equal(host.tasks.length, 3, '原派发一次 + 重建重派一次')
  const [first, again] = [host.tasks[1], host.tasks[2]]
  assert.match(String(first.title), /S0#1#w1/)
  assert.match(String(again.title), /S0#1#w1/, '重派必须还是同一个 taskId')
  assert.notEqual(first.id, again.id, '重派是新宿主任务，但引擎侧 taskId 不变')
  adapter.dispose()
})

test('[I-N5] 名额满时 requestWorker 返回结构化拒绝，且没有建出任何会话', async (t) => {
  const def = pipeline([manager('S0')], { quota: { tasksPerAgent: 20, workersPerTask: 1, depth: 3, globalRunning: 20 } })
  const { host, adapter, parentTaskId } = await start(t, def)
  const first = await requestWorker(adapter, parentTaskId, { title: '第一个', brief: '做' })
  assert.equal(first.ok, true)
  assert.equal(host.tasks.length, 2)

  const refused = await requestWorker(adapter, parentTaskId, { title: '第二个', brief: '做' })
  assert.deepEqual(
    { ok: refused.ok, code: refused.code, limit: refused.limit, active: refused.active },
    { ok: false, code: 'WorkerLimitExceeded', limit: 1, active: 1 },
    '被拒要给结构化结果，不是抛错或静默',
  )
  assert.equal(host.tasks.length, 2, '被拒的申请不得建会话')
  adapter.dispose()
})

// A manager must be told to split, not to write the files itself. The same pipeline's
// worker keeps the old instruction: the mode is a node field, not a different task.
test('[I-N6] manager 的派单 brief 教它拆 worker，worker 的 brief 保持原样', async (t) => {
  const def = pipeline([
    manager('S0'),
    // 不同 owner：parse 不允许同一个 agent 同时持有两个活跃节点。
    { id: 'S1', owner: 'dev', needs: [], kind: 'work', outputs: ['S1.md'], dod: { machine: ['artifact-exists'] }, mode: 'worker' },
  ])
  const { host, adapter } = await start(t, def, { dispatched: 2 })

  const byNode = id => host.tasks.find(task => String(task.title).includes(`] ${id}`))
  const managerTask = byNode('S0')
  const workerTask = byNode('S1')

  assert.match(String(managerTask.brief), /worker_spawn/, 'manager 的指令要提到 worker_spawn')
  assert.match(String(managerTask.brief), /worker_list/, 'manager 的指令要提到 worker_list')
  assert.doesNotMatch(String(managerTask.brief), /Write exactly these outputs/, 'manager 不该被要求亲自写全部产物')

  assert.match(String(workerTask.brief), /Write exactly these outputs/, 'worker 的指令保持原样')
  assert.doesNotMatch(String(workerTask.brief), /worker_spawn/, 'worker 不该看到拆任务的入口')
  adapter.dispose()
})

// Attaching the tools to a worker Session is misleading even though core would refuse
// the request: the tool must simply not be there. Whether a depth-2 worker may spawn
// depends on the pipeline's depth: default 2 means it is the last level, explicit 3 means
// it is a legal middle layer.
const depthQuota = depth => ({ quota: { tasksPerAgent: 20, workersPerTask: 4, depth, globalRunning: 20 } })

test('[I-N7] 默认 depth 2：worker 与重建出来的 worker 都拿不到 worker_spawn', async (t) => {
  const def = pipeline([manager('S0')], depthQuota(2))
  const { host, adapter, parentTaskId } = await start(t, def)
  assert.equal(host.attached.length, 1, 'manager 的派单要挂工具')
  assert.equal(host.attached[0], host.tasks[0].sessionId)

  const spawned = await requestWorker(adapter, parentTaskId, { title: '做接口', brief: '把接口做出来' })
  assert.equal(spawned.ok, true)
  const worker = host.tasks[1]
  assert.ok(!host.attached.includes(worker.sessionId), 'depth-2 的 worker 会话上没有 worker_spawn')

  // 就算绕过挂载直接叫，也必须被深度的判据挡住。
  const workerTaskId = Object.keys(adapter.journal.state().tasks).find(id => id.includes('#w'))
  const refused = await adapter.requestWorker(workerTaskId, { title: '再拆', brief: '不该发生' })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'DepthExceeded', '默认深度 2 下再拆就是第 3 层')

  await adapter.taskLost(worker.id, 'session lost')
  await adapter.pump()
  const rebuilt = host.tasks[2]
  assert.match(String(rebuilt.title), /S0#1#w1/, '重建重派的是同一个 taskId')
  assert.ok(!host.attached.includes(rebuilt.sessionId), '重建出来的 worker 仍然拿不到 worker_spawn')
  assert.equal(host.attached.length, 1, '整个过程中只有 manager 那一次挂载')
  adapter.dispose()
})

test('[I-N7b] 显式 depth 3：depth-2 的 worker 是合法中间层，拿得到 worker_spawn', async (t) => {
  const def = pipeline([manager('S0')], depthQuota(3))
  const { host, adapter, parentTaskId } = await start(t, def)
  const spawned = await requestWorker(adapter, parentTaskId, { title: '做接口', brief: '把接口做出来' })
  assert.equal(spawned.ok, true)
  const worker = host.tasks[1]
  assert.ok(host.attached.includes(worker.sessionId), '显式 depth 3 下 depth-2 的 worker 能继续拆')

  const workerTaskId = Object.keys(adapter.journal.state().tasks).find(id => id.includes('#w'))
  const deeper = await adapter.requestWorker(workerTaskId, { title: '再拆一层', brief: '做更细的' })
  assert.equal(deeper.ok, true, `第 3 层应允许：${JSON.stringify(deeper)}`)
  assert.equal(deeper.depth, 3)

  const tasks = adapter.journal.state().tasks
  const deepestId = Object.keys(tasks).find(id => tasks[id].depth === 3)
  const refused = await adapter.requestWorker(deepestId, { title: '第 4 层', brief: '不该发生' })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'DepthExceeded', '第 4 层必须被拒')
  adapter.dispose()
})

// 真机 M3a 抓到的：manager 在 worker 回报前就结束回合，引擎把「回合结束」当成交付，
// 产物还没落盘 → ArtifactClosureBroken → 节点 blocked。有活跃子任务时只能等。
const settledKinds = entry => ['task.reported', 'node.completed', 'node.rejected'].includes(entry.kind)

test('[I-N8] manager 还有 worker 在跑就不许交付；worker 都回报后下一次收报才生效', async (t) => {
  const def = pipeline([manager('S0')])
  const { w, host, adapter, parentTaskId } = await start(t, def)
  await requestWorker(adapter, parentTaskId, { title: '做接口', brief: '把接口做出来' })
  await requestWorker(adapter, parentTaskId, { title: '做页面', brief: '把页面做出来' })
  const managerRt = host.tasks[0]
  const [worker1, worker2] = [host.tasks[1], host.tasks[2]]

  // manager 回合结束：两个 worker 都还在排队/干活，这份“完成”只是等待。
  await host.emitTask({ type: 'task.completed', taskId: managerRt.id, sessionId: managerRt.sessionId, botId: 'bot-pm', status: 'done' })
  await adapter.pump()
  assert.equal(w.known().filter(settledKinds).length, 0, '有未完成的 worker 时一条交付事件都不许写')
  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'active', '节点保持 active')

  // 两个 worker 各自交付。
  const workerDir = id => join(w.dir, 'S0', 'workers', id)
  writeWorkerMeta(workerDir('S0#1#w1'), [{ path: 'w1.md', content: '接口', sha256: sha256('w1.md') }])
  writeWorkerMeta(workerDir('S0#1#w2'), [{ path: 'w2.md', content: '页面', sha256: sha256('w2.md') }])
  await host.emitTask({ type: 'task.completed', taskId: worker1.id, sessionId: worker1.sessionId, botId: 'bot-pm', status: 'done' })
  await host.emitTask({ type: 'task.completed', taskId: worker2.id, sessionId: worker2.sessionId, botId: 'bot-pm', status: 'done' })
  await adapter.pump()
  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'active', 'worker 回报本身不改节点')

  // 续期发生：最后一个 worker 回来后，引擎重派了一轮 manager（新宿主 task/session）。
  assert.equal(host.tasks.length, 4, '最后一个 worker 回报后续期一轮 manager')
  const continued = host.tasks.at(-1)
  assert.notEqual(continued.id, managerRt.id)

  // 旧席位迟到的完成事件说了不算：它不能当续期轮的交付证据。
  await host.emitTask({
    type: 'task.completed', taskId: managerRt.id, sessionId: managerRt.sessionId,
    title: managerRt.title, botId: 'bot-pm', status: 'done',
  })
  await adapter.pump()
  assert.equal(managerReports(w, parentTaskId).length, 0, '旧席位的完成不许落成报告')
  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'active', '旧席位的完成不许改节点状态')

  // 续期那一轮结束：这才正常报告，产物闭合后节点 passed。
  writeNodeMeta(w.dir, 'S0', [{ path: 'S0.md', content: '两块汇总', sha256: sha256('S0.md') }])
  await completeInHost(host, continued)
  await adapter.pump()
  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'passed', '续期轮的交付要被接受')
  const reported = w.known().filter(entry => entry.kind === 'task.reported')
  assert.ok(reported.some(entry => entry.reportKind === 'ready'), '交付要落成一条 ready 的 task.reported')
  adapter.dispose()
})

test('[I-N9] manager 一个 worker 都没拆：照常交付，不能被等待逻辑卡住', async (t) => {
  const def = pipeline([manager('S0')])
  const { w, host, adapter } = await start(t, def)
  const managerRt = host.tasks[0]
  writeNodeMeta(w.dir, 'S0', [{ path: 'S0.md', content: '自己干完', sha256: sha256('S0.md') }])
  await host.emitTask({ type: 'task.completed', taskId: managerRt.id, sessionId: managerRt.sessionId, botId: 'bot-pm', status: 'done' })
  await adapter.pump()
  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'passed')
  adapter.dispose()
})

// 真机 M3a 第二轮抓到的：manager 的回合一结束，DS Bot 就把那个 task 结算了，worker 的
// relay 只能落到群会话。于是引擎必须在最后一个 worker 回报后「续期」一轮 manager，
// 用同一个引擎 taskId 重派，摘要进 brief，由这一轮汇总交付。
const engineIdOf = task => String(task.title).match(/\[([^\]]+)\]/)?.[1]

function finishWorker(w, task, name) {
  const dir = join(w.dir, 'S0', 'workers', engineIdOf(task))
  writeWorkerMeta(dir, [{ path: `${name}.md`, content: name, sha256: sha256(name) }])
}

const managerReports = (w, taskId) => w.known()
  .filter(entry => entry.kind === 'task.reported' && entry.taskId === taskId)

async function completeInHost(host, task) {
  await host.emitTask({
    type: 'task.completed', taskId: task.id, sessionId: task.sessionId, botId: 'bot-pm', status: 'done',
  })
}

test('[I-N10] 续期恰好一次：最后一个 worker 回报后才重派 manager，brief 带摘要与汇总指令', async (t) => {
  const def = pipeline([manager('S0')])
  const { w, host, adapter, parentTaskId } = await start(t, def)
  await requestWorker(adapter, parentTaskId, { title: '做接口', brief: '把接口做出来' })
  await requestWorker(adapter, parentTaskId, { title: '做页面', brief: '把页面做出来' })
  const managerRt = host.tasks[0]
  const [worker1, worker2] = [host.tasks[1], host.tasks[2]]

  await completeInHost(host, managerRt)
  await adapter.pump()
  assert.equal(host.tasks.length, 3, 'manager 提前结束回合不派新一轮')
  assert.equal(managerReports(w, parentTaskId).length, 0)

  // 第一个 worker 回报：仍有活跃子任务，什么都不该发生。
  finishWorker(w, worker1, 'w1')
  await completeInHost(host, worker1)
  await adapter.pump()
  assert.equal(host.tasks.length, 3, '还有活跃子任务时不许续期')
  assert.equal(host.delivered.length, 0, '席位已结束，也不该往旧会话投递')
  assert.equal(managerReports(w, parentTaskId).length, 0)

  // 最后一个 worker 回报：恰好续期一次。
  finishWorker(w, worker2, 'w2')
  await completeInHost(host, worker2)
  await adapter.pump()
  assert.equal(host.tasks.length, 4, '最后一个 worker 回报后恰好新派一次')
  const continued = host.tasks[3]
  assert.match(String(continued.title), /S0#1/, '续期还是同一个引擎 taskId')
  assert.match(String(continued.brief), /S0#1#w1/, '续期 brief 要带第一个 worker 的摘要')
  assert.match(String(continued.brief), /S0#1#w2/, '续期 brief 要带第二个 worker 的摘要')
  assert.match(String(continued.brief), /S0\.md/, '续期 brief 要说清汇总成哪个产物')

  await adapter.pump()
  assert.equal(host.tasks.length, 4, '已续期标记生效：不许重复派')
  adapter.dispose()
})

test('[I-N11] 续期那一轮正常交付：一条 ready 的 task.reported，产物闭合后节点 passed', async (t) => {
  const def = pipeline([manager('S0')])
  const { w, host, adapter, parentTaskId } = await start(t, def)
  await requestWorker(adapter, parentTaskId, { title: '做接口', brief: '把接口做出来' })
  await requestWorker(adapter, parentTaskId, { title: '做页面', brief: '把页面做出来' })
  const managerRt = host.tasks[0]
  const [worker1, worker2] = [host.tasks[1], host.tasks[2]]
  await completeInHost(host, managerRt)
  await adapter.pump()
  finishWorker(w, worker1, 'w1')
  await completeInHost(host, worker1)
  await adapter.pump()
  finishWorker(w, worker2, 'w2')
  await completeInHost(host, worker2)
  await adapter.pump()

  const continued = host.tasks[3]
  assert.equal(managerReports(w, parentTaskId).length, 0, '续期轮还没结束，先不许报告')
  writeNodeMeta(w.dir, 'S0', [{ path: 'S0.md', content: '两块汇总', sha256: sha256('S0.md') }])
  await completeInHost(host, continued)
  await adapter.pump()

  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'passed', '续期轮结束就该交付')
  const reported = managerReports(w, parentTaskId)
  assert.equal(reported.length, 1, 'manager 全程只有一条交付报告')
  assert.equal(reported[0].reportKind, 'ready')
  adapter.dispose()
})

test('[I-N12] 座位还活着：worker 回报走 deliver，不续期也不新派', async (t) => {
  const def = pipeline([manager('S0')])
  const { w, host, adapter, parentTaskId } = await start(t, def)
  await requestWorker(adapter, parentTaskId, { title: '做接口', brief: '把接口做出来' })
  const worker = host.tasks[1]
  finishWorker(w, worker, 'w1')
  await completeInHost(host, worker)
  await adapter.pump()

  assert.equal(host.tasks.length, 2, 'manager 没结束回合时不续期')
  assert.equal(host.delivered.length, 1, '摘要投进还活着的父会话')
  assert.equal(host.delivered[0].sessionId, host.tasks[0].sessionId)
  assert.equal(managerReports(w, parentTaskId).length, 0)
  adapter.dispose()
})

test('[I-N13] 两个 worker 几乎同时回报：只续期一次', async (t) => {
  const def = pipeline([manager('S0')])
  const { w, host, adapter, parentTaskId } = await start(t, def)
  await requestWorker(adapter, parentTaskId, { title: '做接口', brief: '把接口做出来' })
  await requestWorker(adapter, parentTaskId, { title: '做页面', brief: '把页面做出来' })
  const managerRt = host.tasks[0]
  const [worker1, worker2] = [host.tasks[1], host.tasks[2]]
  await completeInHost(host, managerRt)
  await adapter.pump()

  finishWorker(w, worker1, 'w1')
  finishWorker(w, worker2, 'w2')
  // 不 pump，两个完成事件一起进来：续期判据必须挡住第二次。
  await Promise.all([completeInHost(host, worker1), completeInHost(host, worker2)])
  await adapter.pump()
  assert.equal(host.tasks.length, 4, '并发回报也只续期一次')
  adapter.dispose()
})
