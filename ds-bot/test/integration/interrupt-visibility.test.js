// P4: stopping one seat and seeing what a seat just said.
//
// Contract: `goal-control { action:'interrupt', taskId }` blocks that task's node with
// `human_decision` (panel group "waiting for you"), leaves the run `running`, gives the
// host seat back in the same pump pass, and says in three places that a person did it
// (report reason + evidence.interruptedBy + node/task `interrupted{by,at}`) so it never
// reads like an agent giving up. `view().tasks[]` carries one-line visibility
// (`sessionId`, `lastEventAt`, `lastText`), never a transcript.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { EVENT } from '../../src/host/engine/events.js'
import { install as installEngineHost } from '../../src/host/engine-host.js'
import { createFakeHost, pipeline, sha256, work } from './fake-host.js'

const BOTS = ['pm', 'dev', 'qa'].map(owner => ({ id: `bot-${owner}`, name: owner }))

function hostWithRooms(t, roomIds, options = {}) {
  const base = mkdtempSync(join(tmpdir(), 'p4-visibility-'))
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

async function startLine(host, roomId, def) {
  const adapter = host.rt.openEngine(roomId, { pipeline: def })
  await adapter.start(def)
  return adapter
}

// The same completion path DS Bot uses: node artifacts on disk + task.completed.
async function completeTask(host, adapter, nodeId) {
  const task = adapter.journal.state().nodes[nodeId].taskId
  const dir = join(adapter.dir, nodeId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${nodeId}.md`), nodeId)
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({
    owner: 'task', status: 'done',
    artifacts: [{ path: `${nodeId}.md`, sha256: sha256(nodeId) }],
  }))
  await host.emitTask({
    type: 'task.completed', taskId: task, sessionId: `s-${nodeId}`, botId: 'bot-pm', status: 'done',
  })
  await adapter.pump()
}

const nodeOf = (adapter, id) => adapter.view().nodes.find(node => node.id === id)
const taskOf = (adapter, taskId) => adapter.view().tasks.find(task => task.taskId === taskId)

test('[P4-1] 打断 active 节点：blocked/human_decision、run 继续、名额归还、两条事件且可辨识', async (t) => {
  const { host } = hostWithRooms(t, ['room-a'])
  const adapter = await startLine(host, 'room-a', defFor('A', 1))
  const taskId = adapter.journal.state().nodes.A0.taskId
  const before = adapter.journal.events().length
  const runningBefore = host.rt.engineGate.running()
  assert.equal(runningBefore, 1)

  const result = await adapter.onGoalControl({ action: 'interrupt', taskId })
  assert.equal(result?.accepted, true, `打断应被接受: ${JSON.stringify(result)}`)

  const state = adapter.journal.state()
  assert.equal(state.status, 'running', 'run 不能被打断，只有这个席位停')
  assert.equal(state.nodes.A0.status, 'blocked')
  assert.equal(state.nodes.A0.blockedReason, 'human_decision', '人打断落在「等你处理」')
  assert.deepEqual(state.nodes.A0.interrupted?.by, 'human', '节点自己记着是谁停的')
  assert.equal(host.rt.engineGate.running(), runningBefore - 1, '名额在同一轮归还')

  const fresh = adapter.journal.events().slice(before)
  // 报告本身是两条（复用现有事件，不新增 kind）；随后同一轮 pump 归还席位会再加一条
  // quota.released 审计——那是名额归还的证据，不是第三种事实。
  assert.deepEqual(fresh.slice(0, 2).map(entry => entry.kind), ['task.reported', 'node.rejected'], '复用现有事件，不新增 kind')
  assert.ok(fresh.slice(2).every(entry => entry.kind === 'quota.released'), `只允许名额归还审计，实际 ${JSON.stringify(fresh.slice(2).map(entry => entry.kind))}`)
  const reported = fresh[0]
  assert.equal(reported.reportKind, 'blocked')
  assert.match(reported.reason, /interrupted by the user/, '审计里要写清是人打断')
  assert.ok(reported.reason.includes(taskId), '要带上是哪条 task')
  assert.match(reported.reason, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/, '要带上时间')
  assert.equal(reported.evidence?.interruptedBy, 'human')
  assert.equal(reported.evidence?.taskId, taskId)
  assert.equal(fresh[1].release, true, '节点 blocked 后要释放席位')
  for (const entry of fresh) assert.ok(Object.values(EVENT).includes(entry.kind), 'kind 必须是已有集合')

  const view = result.view ?? adapter.view()
  assert.equal(view.panel.head.human, 1, '面板落到等你处理')
  assert.equal(view.panel.head.interrupted, 1, '面板另外标出人打断')
  assert.match(view.panel.line, /人打断 1/, '面板文字要能看出来')
  assert.equal(nodeOf(adapter, 'A0').group, 'human')
  assert.deepEqual(nodeOf(adapter, 'A0').interrupted?.by, 'human')
  assert.equal(taskOf(adapter, taskId)?.interrupted?.by, 'human', '任务上也留一份')
  adapter.dispose()
})

test('[P4-2] 打断后 retry 能接上：节点 active、attempt+1、重新拿到名额', async (t) => {
  const { host } = hostWithRooms(t, ['room-a'])
  const adapter = await startLine(host, 'room-a', defFor('A', 1))
  const taskId = adapter.journal.state().nodes.A0.taskId
  const attempt = adapter.journal.state().nodes.A0.attempt
  await adapter.onGoalControl({ action: 'interrupt', taskId })
  assert.equal(adapter.journal.state().nodes.A0.status, 'blocked')

  const retried = await adapter.onGoalControl({ action: 'retry', nodeId: 'A0' })
  assert.equal(retried?.accepted, true, JSON.stringify(retried))
  const state = adapter.journal.state()
  assert.equal(state.nodes.A0.status, 'active', 'retry 重新派单')
  assert.equal(state.nodes.A0.attempt, attempt + 1)
  assert.equal(state.status, 'running')
  assert.equal(host.rt.engineGate.running(), 1, '重新拿到宿主名额')
  adapter.dispose()
})

test('[P4-3] 拒绝：未知 / 已结束 / 已 blocked 的 task，结构化且零事件、名额不变', async (t) => {
  const { host } = hostWithRooms(t, ['room-a'])
  const adapter = await startLine(host, 'room-a', defFor('A', 1))
  const nodeTask = adapter.journal.state().nodes.A0.taskId
  const before = adapter.journal.events().length
  const running = host.rt.engineGate.running()

  const unknown = await adapter.onGoalControl({ action: 'interrupt', taskId: 'nope#1' })
  assert.equal(unknown?.accepted, false)
  assert.equal(unknown.code, 'bot/not-found')
  assert.equal(adapter.journal.events().length, before, '拒绝不写事件')
  assert.equal(host.rt.engineGate.running(), running, '拒绝不动名额')

  await adapter.onGoalControl({ action: 'interrupt', taskId: nodeTask })
  const interruptedAt = adapter.journal.events().length
  const again = await adapter.onGoalControl({ action: 'interrupt', taskId: nodeTask })
  assert.equal(again?.accepted, false)
  assert.equal(again.code, 'IllegalTransition', '同一 task 第二次打断要被拒')
  assert.equal(again.status, 'blocked')
  assert.equal(adapter.journal.events().length, interruptedAt, '第二次也不用写事件')

  // 已 passed 的 task：先让节点正常交付，再打断
  const { host: host2 } = hostWithRooms(t, ['room-b'])
  const adapter2 = await startLine(host2, 'room-b', defFor('B', 1))
  const passedTask = adapter2.journal.state().nodes.B0.taskId
  await completeTask(host2, adapter2, 'B0')
  assert.equal(adapter2.journal.state().nodes.B0.status, 'passed')
  const passedEvents = adapter2.journal.events().length
  const passedRun = host2.rt.engineGate.running()
  const ended = await adapter2.onGoalControl({ action: 'interrupt', taskId: passedTask })
  assert.equal(ended?.accepted, false)
  assert.equal(ended.code, 'IllegalTransition')
  assert.equal(adapter2.journal.events().length, passedEvents)
  assert.equal(host2.rt.engineGate.running(), passedRun)
  adapter.dispose()
  adapter2.dispose()
})

test('[P4-4] 打断 worker：worker blocked、节点仍 active、worker 名额归还、父任务恰好收到一次 relay', async (t) => {
  const { host } = hostWithRooms(t, ['room-a'])
  const adapter = await startLine(host, 'room-a', defFor('A', 1))
  const parent = adapter.journal.state().nodes.A0.taskId
  const spawned = await adapter.requestWorker(parent, { title: '做一块', brief: '做这一块' })
  assert.equal(spawned.ok, true, JSON.stringify(spawned))
  assert.equal(host.rt.engineGate.running(), 2)

  const workerId = spawned.taskId
  const deliveredBefore = host.delivered.length
  const result = await adapter.onGoalControl({ action: 'interrupt', taskId: workerId })
  assert.equal(result?.accepted, true, JSON.stringify(result))

  const state = adapter.journal.state()
  assert.equal(state.nodes.A0.status, 'active', 'worker 停了，节点还在跑')
  assert.equal(state.tasks[workerId].status, 'blocked')
  assert.deepEqual(state.tasks[workerId].interrupted?.by, 'human')
  assert.equal(host.rt.engineGate.running(), 1, 'worker 名额要归还')
  assert.equal(host.delivered.length, deliveredBefore + 1, '父任务恰好收到一次 relay')
  assert.equal(taskOf(adapter, workerId)?.interrupted?.by, 'human')
  adapter.dispose()
})

test('[P4-5] 可辨识：人打断是 human 组，agent 自己报 blocked 是 failed 组，两者不混', async (t) => {
  const { host } = hostWithRooms(t, ['room-a'])
  const adapter = await startLine(host, 'room-a', defFor('A', 2))
  const state0 = adapter.journal.state()
  const interruptedTask = state0.nodes.A0.taskId
  const selfBlockedTask = state0.nodes.A1.taskId

  await adapter.onGoalControl({ action: 'interrupt', taskId: interruptedTask })
  await host.emitTask({
    type: 'task.stopped', taskId: selfBlockedTask, sessionId: 's-A1', botId: 'bot-dev', status: 'stopped',
  })
  await adapter.pump()

  const state = adapter.journal.state()
  assert.equal(state.nodes.A0.blockedReason, 'human_decision')
  assert.equal(state.nodes.A1.blockedReason, 'blocked_external', 'agent/host 侧自己停了还是原来的原因')
  const panel = adapter.view().panel
  assert.equal(panel.head.human, 1, '只有人打断进 human 组')
  assert.equal(panel.head.blocked, 1, 'self-blocked 进失败组')
  assert.equal(panel.head.interrupted, 1, '被标成人打断的只有一个')
  assert.equal(nodeOf(adapter, 'A0').group, 'human')
  assert.equal(nodeOf(adapter, 'A1').group, 'failed')
  assert.deepEqual(nodeOf(adapter, 'A0').interrupted?.by, 'human')
  assert.equal(nodeOf(adapter, 'A1').interrupted, null, '不是人打断就不许带这个标记')
  adapter.dispose()
})

test('[P4-6] 席位可见性：sessionId、lastEventAt、lastText；没说话时 lastText 是 null', async (t) => {
  const { host } = hostWithRooms(t, ['room-a'])
  const adapter = await startLine(host, 'room-a', defFor('A', 1))
  const taskId = adapter.journal.state().nodes.A0.taskId
  const seat = host.tasks[0].sessionId

  const blank = taskOf(adapter, taskId)
  assert.equal(blank.sessionId, seat, '要能看出这个席位跑在哪个会话')
  assert.equal(blank.lastEventAt, null)
  assert.equal(blank.lastText, null, '没说过话就是 null，不许拿空串冒充')

  await host.emitSession(seat, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '正在读 prd.md' }] } } })
  await adapter.pump()
  const heard = taskOf(adapter, taskId)
  assert.equal(heard.lastText, '正在读 prd.md')
  assert.equal(typeof heard.lastEventAt, 'number')
  assert.ok(heard.lastEventAt > 0)
  adapter.dispose()
})

test('[P4-7] lastText：单行折叠、240 字符截断带省略号、永远取最新一条', async (t) => {
  const { host } = hostWithRooms(t, ['room-a'])
  const adapter = await startLine(host, 'room-a', defFor('A', 1))
  const taskId = adapter.journal.state().nodes.A0.taskId
  const seat = host.tasks[0].sessionId
  const say = async text => {
    await host.emitSession(seat, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
    await adapter.pump()
    return taskOf(adapter, taskId).lastText
  }

  assert.equal(await say('第一行\n\n  第二段   结尾'), '第一行 第二段 结尾', '折成单行')
  const long = await say('x'.repeat(300))
  assert.equal(long.length, 241, '240 个字符 + 省略号')
  assert.ok(long.endsWith('…'))
  assert.equal(await say('最新一句'), '最新一句', '取最近一条，不是第一条')
  adapter.dispose()
})

test('[P4-8] room.engine.tasks 与 view 一致，且只有摘要、没有 messages/events 全文', async (t) => {
  const { host } = hostWithRooms(t, ['room-a'])
  const adapter = await startLine(host, 'room-a', defFor('A', 1))
  const seat = host.tasks[0].sessionId
  await host.emitSession(seat, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '刚说了什么' }] } } })
  await adapter.pump()

  assert.deepEqual(host.room.engine.tasks, adapter.view().tasks, '房间面板渲染的就是这份 view')
  for (const task of host.room.engine.tasks) {
    for (const forbidden of ['messages', 'events', 'transcript', 'history', 'records']) {
      assert.equal(forbidden in task, false, `席位摘要里不许带 ${forbidden} 全文`)
    }
  }
  assert.equal(taskOf(adapter, adapter.journal.state().nodes.A0.taskId).lastText, '刚说了什么')
  adapter.dispose()
})

test('[P4-9] 事件 kind 集合不变：P4 只加动作与字段', async () => {
  assert.equal(Object.keys(EVENT).length, 30, '打断没有新增事件 kind')
  const kinds = new Set(Object.values(EVENT))
  for (const kind of ['task.interrupt', 'node.interrupted', 'seat.interrupted']) {
    assert.equal(kinds.has(kind), false, `不许新增 kind ${kind}`)
  }
})
