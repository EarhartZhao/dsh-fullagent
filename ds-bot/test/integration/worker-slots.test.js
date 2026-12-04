// P2: a worker is an agent session too. The host gate counts it, a full gate queues it
// instead of parking it somewhere invisible, and every end (report, lost, stale, run end)
// gives the slot back.
//
// Contract: adapter.requestWorker returns `{ ok:true, taskId, depth }` when the worker was
// spawned and dispatched. With no host slot it commits `task.spawned` right away (task
// queued, blockedReason 'quota'), records `quota.blocked{reason:'host-limit', taskId}`,
// and only defers creating the session — the same shape a queued node has, and the reason
// is real: a request kept only in adapter memory would vanish on restart. A freed slot
// lets the queued worker in.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { test } from 'node:test'
import { parse as parseYaml } from '../../../tools/lib/yaml.mjs'
import { defaultHostRunning, install as installEngineHost } from '../../src/host/engine-host.js'
import { validatePipelineDefinition } from '../../src/host/engine-adapter.js'
import { createFakeHost, pipeline, sha256, work } from './fake-host.js'

const BOTS = ['pm', 'dev', 'qa'].map(owner => ({ id: `bot-${owner}`, name: owner }))
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

function hostWithRooms(t, roomIds, options = {}) {
  const base = mkdtempSync(join(tmpdir(), 'p2-slots-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  const rooms = roomIds.map(id => ({ id, name: `Line ${id}`, workDir: join(base, id) }))
  for (const room of rooms) mkdirSync(room.workDir, { recursive: true })
  const host = createFakeHost({ dir: base, bots: BOTS, rooms })
  host.rt.state = { rooms: Object.fromEntries(rooms.map(room => [room.id, room])) }
  installEngineHost(host.rt, { globalRunning: 8, maxLines: 3, ...options })
  return { host, base }
}

const defFor = (prefix, count = 1) => pipeline(
  Array.from({ length: count }, (_, index) => work(`${prefix}${index}`, BOTS[index % BOTS.length].name)),
)

function writeTaskMeta(dir, files) {
  mkdirSync(dir, { recursive: true })
  for (const file of files) writeFileSync(join(dir, file.path), file.content)
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({
    owner: 'task', status: 'done',
    artifacts: files.map(file => ({ path: file.path, sha256: file.sha256 })),
  }))
}

// Completes a task by writing its artifacts and reporting it, the way DS Bot would.
async function completeTask(host, adapter, engineTaskId) {
  const task = adapter.journal.state().tasks[engineTaskId]
  const dir = task.parentTaskId
    ? join(adapter.dir, task.nodeId, 'workers', engineTaskId)
    : join(adapter.dir, task.nodeId)
  // 节点任务的产物名是 <nodeId>.md（闭合校验按 outputs 比）；worker 的产物只记在 report 上。
  const artifact = task.parentTaskId ? `${engineTaskId}.md` : `${task.nodeId}.md`
  writeTaskMeta(dir, [{ path: artifact, content: engineTaskId, sha256: sha256(engineTaskId) }])
  await host.emitTask({
    type: 'task.completed', taskId: engineTaskId, sessionId: `s-${engineTaskId}`,
    botId: `bot-${task.owner}`, status: 'done',
  })
  await adapter.pump()
}

const workerIds = adapter => Object.values(adapter.journal.state().tasks)
  .filter(task => task.parentTaskId !== null && task.parentTaskId !== undefined).map(task => task.id)
const spawnEvents = adapter => adapter.journal.events().filter(entry => entry.kind === 'task.spawned')

async function startLine(host, roomId, def) {
  const adapter = host.rt.openEngine(roomId, { pipeline: def })
  await adapter.start(def)
  return adapter
}

test('[S1] worker 占宿主名额：1 个节点 + 1 个 worker → 计数 2，worker 报告后回 1', async (t) => {
  const { host } = hostWithRooms(t, ['room-a'])
  const adapter = await startLine(host, 'room-a', defFor('A', 1))
  const parent = adapter.journal.state().nodes.A0.taskId
  assert.equal(host.rt.engineGate.running(), 1, '节点自己占一个名额')

  const spawned = await adapter.requestWorker(parent, { title: '做一块', brief: '做这一块' })
  assert.equal(spawned.ok, true, JSON.stringify(spawned))
  assert.equal(host.rt.engineGate.running(), 2, 'worker 也是 agent 会话，要占名额')
  assert.equal(host.tasks.length, 2, 'worker 真的派出去了')

  const workerId = workerIds(adapter)[0]
  await completeTask(host, adapter, workerId)
  assert.equal(workerIds(adapter).length, 1, 'worker 任务还在 journal 里')
  assert.equal(host.rt.engineGate.running(), 1, 'worker 报告后归还名额')
  adapter.dispose()
})

test('[S2] 名额不够时 worker 排队：立刻写 task.spawned、只迟建会话；释放后自动进来', async (t) => {
  const { host } = hostWithRooms(t, ['room-a'], { globalRunning: 2 })
  const adapter = await startLine(host, 'room-a', defFor('A', 2))
  assert.equal(host.rt.engineGate.running(), 2, '两个节点占满两个名额')
  const parent = adapter.journal.state().nodes.A0.taskId
  const spawnedBefore = spawnEvents(adapter).length

  const queued = await adapter.requestWorker(parent, { title: '做一块', brief: '做这一块' })
  assert.ok(queued.queued === true || queued.ok === false, `没有名额时要如实排队：${JSON.stringify(queued)}`)
  assert.equal(queued.reason ?? queued.code, 'host-limit', '排队原因用 host-limit，不新增 kind')

  // 排队时 worker 立刻落盘，但只迟建会话：任务在、状态 queued、知道自己在排队。
  const queuedWorker = workerIds(adapter)[0]
  assert.ok(queuedWorker !== undefined, '排队也要写 task.spawned，任务不能只活在内存里')
  assert.equal(spawnEvents(adapter).length, spawnedBefore + 1, '有且仅有一条新的 task.spawned')
  const taskState = () => adapter.journal.state().tasks[queuedWorker]
  assert.equal(taskState().status, 'queued')
  assert.equal(taskState().blockedReason, 'quota', '排队原因记在 task 上')
  const blocked = adapter.journal.events().filter(entry => entry.kind === 'quota.blocked' && entry.taskId === queuedWorker)
  assert.equal(blocked.length, 1, 'quota.blocked 要带 taskId')
  assert.equal(blocked[0].reason, 'host-limit')

  // 但会话没建、名额没占。
  assert.equal(host.tasks.length, 2, '排队时不许偷偷派会话')
  assert.equal(host.rt.engineGate.running(), 2, '排队不占名额')

  // 释放一个名额（另一个节点交付），排队的 worker 应该进来。
  await completeTask(host, adapter, adapter.journal.state().nodes.A1.taskId)
  assert.equal(host.rt.engineGate.running(), 2, '一个节点结束、worker 进来，总数仍是 2')
  assert.equal(host.tasks.length, 3, '名额释放后 worker 被派出去')
  assert.equal(workerIds(adapter).length, 1)
  // 引擎里没有事件把 task 从 queued 改成 working（只有读没有写），所以能断的是：
  // 排队标记被清掉、会话真的建起来了。
  assert.equal(taskState().blockedReason, null, '派出之后排队标记要清掉')
  adapter.dispose()
})

test('[S3] 归还路径：报告归还、lost 不增长；连做三轮不许逐轮爬升', async (t) => {
  const { host } = hostWithRooms(t, ['room-a'])
  const adapter = await startLine(host, 'room-a', defFor('A', 1))
  const parent = adapter.journal.state().nodes.A0.taskId
  const baseline = () => host.rt.engineGate.running()

  // 第 1、3 轮：worker 正常报告 → 名额归还，回到只有节点的基线。
  for (const round of [1, 3]) {
    const spawned = await adapter.requestWorker(parent, { title: `报告轮 ${round}`, brief: '做' })
    assert.equal(spawned.ok, true, JSON.stringify(spawned))
    assert.equal(baseline(), 2, '节点 + worker')
    const workerId = workerIds(adapter).at(-1)
    await completeTask(host, adapter, workerId)
    assert.equal(baseline(), 1, 'worker 报告后归还名额')
  }

  // 第 2 轮：worker 会话丢失。M3a 的设计是丢失即重建、同一 taskId 立刻重派，名额是
  // 交接而不是先还再抢，所以计数不许增长；重建出来的会话完成后同样归还。
  const spawned = await adapter.requestWorker(parent, { title: '丢失轮', brief: '做' })
  assert.equal(spawned.ok, true)
  const rtTaskId = host.tasks.at(-1).id
  const beforeLost = baseline()
  assert.equal(await adapter.taskLost(rtTaskId, 'session lost'), true)
  assert.ok(baseline() <= beforeLost, '丢失即重建：名额交接，不许增长')
  const rebuilt = workerIds(adapter).at(-1)
  await completeTask(host, adapter, rebuilt)
  assert.equal(baseline(), 1, '重建的 worker 报告后回到基线')

  await completeTask(host, adapter, parent)
  assert.equal(baseline(), 0, '节点交付、run 收尾后计数回到 0')
  adapter.dispose()
})

test('[S6] 节点变 stale：它下面的 worker 归还名额（落 QUOTA_RELEASED 审计）', async (t) => {
  const { host } = hostWithRooms(t, ['room-a'])
  // 两节点链：B0 在上游，A0 依赖它。让 A0 变 stale 时上游没跑完，这样 pump 不会立刻
  // 把 A0 重新激活，名额变化才看得清。
  const def = pipeline([
    work('B0', 'pm'),
    work('A0', 'dev', ['B0']),
  ])
  const adapter = await startLine(host, 'room-a', def)
  await completeTask(host, adapter, adapter.journal.state().nodes.B0.taskId)
  assert.equal(adapter.journal.state().nodes.A0.status, 'active')

  const parent = adapter.journal.state().nodes.A0.taskId
  assert.equal((await adapter.requestWorker(parent, { title: '做一块', brief: '做' })).ok, true)
  const workerId = workerIds(adapter)[0]
  assert.equal(host.rt.engineGate.running(), 2, 'A0 + worker')

  adapter.journal.commit(() => [
    { kind: 'node.stale', nodeId: 'B0', reason: 'test', target: 'B0' },
    { kind: 'node.stale', nodeId: 'A0', reason: 'test', target: 'B0' },
  ])
  await adapter.pump()
  assert.equal(adapter.journal.state().nodes.A0.status, 'stale', '上游未完成，A0 保持 stale')
  assert.equal(host.rt.engineGate.running(), 1, '只回收了上游 B0 的新会话，A0 与 worker 的名额都还了')
  const released = adapter.journal.events().filter(entry => entry.kind === 'quota.released')
  assert.ok(released.some(entry => entry.taskId === workerId), 'worker 的归还要有 QUOTA_RELEASED 审计')
  adapter.dispose()
})

test('[S7] adapter dispose：本 run 的名额全部归还', async (t) => {
  const { host } = hostWithRooms(t, ['room-a'])
  const adapter = await startLine(host, 'room-a', defFor('A', 1))
  const parent = adapter.journal.state().nodes.A0.taskId
  await adapter.requestWorker(parent, { title: 'w1', brief: '做' })
  await adapter.requestWorker(parent, { title: 'w2', brief: '做' })
  assert.equal(host.rt.engineGate.running(), 3, '节点 + 两个 worker')

  adapter.dispose()
  assert.equal(host.rt.engineGate.running(), 0, 'dispose 后本 run 名额一把清空，不许泄漏')
})

test('[S4] demo 的 pipeline 定义仍可加载：显式 depth 3 与 worker 模式都照旧', () => {
  const def = parseYaml(readFileSync(join(REPO_ROOT, '.dsh/pipeline/product-full.yaml'), 'utf8'))
  assert.equal(def.quota.depth, 3, 'demo 显式写了 depth 3，必须继续尊重')
  assert.equal(def.nodes.length, 25)
  assert.equal(validatePipelineDefinition(def), undefined, '定义仍然合法')
  // 这份定义里 work 节点不写 kind（缺省就是 work），mode 也都只是 worker。
  const workNodes = def.nodes.filter(node => (node.kind ?? 'work') === 'work')
  assert.ok(workNodes.length > 0, 'demo 定义里要能找到 work 节点')
  const modes = [...new Set(workNodes.map(node => node.mode ?? 'worker'))]
  assert.deepEqual(modes, ['worker'], 'demo 的 work 节点都是 worker 模式，没有 manager-only 依赖')
})

// 排队写 task.spawned 的真实原因：只在内存里排队的请求，重启就静默消失，manager
// 以为有 worker 在干活。重启后这条 queued 的 worker 必须还在、还在排队。
test('[S5] 排队期间重启：queued 的 worker 不丢，仍然排队', async (t) => {
  const { host } = hostWithRooms(t, ['room-a'], { globalRunning: 2 })
  const adapter = await startLine(host, 'room-a', defFor('A', 2))
  const parent = adapter.journal.state().nodes.A0.taskId
  const queued = await adapter.requestWorker(parent, { title: '排队中的', brief: '做这一块' })
  assert.ok(queued.queued === true || queued.ok === false, JSON.stringify(queued))
  const workerId = workerIds(adapter)[0]
  const beforeTasks = host.tasks.length

  // 模拟宿主重启：adapter、内存计数全部消失，只剩盘上的 journal。
  for (const each of host.rt.engines.values()) each.dispose()
  host.rt.engines.clear()
  delete host.rt.engineGate
  // 重启时上限仍是 2，两个节点继续占满。
  installEngineHost(host.rt, { globalRunning: 2, maxLines: 3 })
  host.rt.state = { rooms: Object.fromEntries(host.rooms.map(room => [room.id, room])) }
  await host.rt.recoverEngines()

  const restored = host.rt.engines.get('room-a')
  assert.ok(restored !== undefined, 'run 要能恢复')
  const task = restored.journal.state().tasks[workerId]
  assert.ok(task !== undefined, 'queued 的 worker 没有丢')
  assert.equal(task.status, 'queued', '重启后仍排队')
  assert.equal(task.blockedReason, 'quota')
  assert.equal(host.rt.engineGate.running(), 2, '重启后节点占满名额')
  assert.equal(host.tasks.length, beforeTasks, '重启没有把排队的 worker 偷偷派出去')
  restored.dispose()
})

// 宿主上限必须能调，否则小机器 / 想省额度的部署没有任何办法。环境变量 DSH_BOT_ENGINE_RUNNING
// 是运维入口：合法值生效，显式 options 优先，非法值（空/NaN/0/负数）回落默认。
function limitWith(t, { env, options } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'p2-limit-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  const host = createFakeHost({ dir: base, rooms: [{ id: 'room-a', name: 'A', workDir: base }] })
  const saved = process.env.DSH_BOT_ENGINE_RUNNING
  if (env === undefined) delete process.env.DSH_BOT_ENGINE_RUNNING
  else process.env.DSH_BOT_ENGINE_RUNNING = env
  t.after(() => {
    if (saved === undefined) delete process.env.DSH_BOT_ENGINE_RUNNING
    else process.env.DSH_BOT_ENGINE_RUNNING = saved
  })
  installEngineHost(host.rt, options)
  return host.rt.engineGate.limit
}

test('[E1] 宿主上限可由 DSH_BOT_ENGINE_RUNNING 设置，非法值回落默认', (t) => {
  assert.equal(limitWith(t, { env: '2' }), 2, '合法环境变量生效')
  assert.equal(limitWith(t, { env: '2', options: { globalRunning: 5 } }), 5, '显式 options 优先于环境变量')
  assert.equal(limitWith(t, { env: undefined }), defaultHostRunning(), '没有环境变量按核数')
  for (const bad of ['', '   ', 'abc', '0', '-3', 'NaN']) {
    assert.equal(limitWith(t, { env: bad }), defaultHostRunning(), `非法值 ${JSON.stringify(bad)} 必须回落默认，不许把上限判成 0/NaN`)
  }
})
