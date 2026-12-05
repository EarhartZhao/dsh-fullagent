// P6b:主 agent（Main Bot）要能从自己的会话里起一条任务线。
//
// HTTP `engine-start` 已经能带 line/ownerBot，但主 agent 在会话里调不到它——「主 agent
// 记录并分发任务给主-子agent」这一步就只能靠人从外面发起。`engine_start` 是这条通路
// 的工具形态：复用同一套校验与启动路径，不另写一套。
//
// brief 必填：它是构建方准备好的上下文。缺了 S0 会满仓库乱找需求（真机上踩过两次）。
// 工具不许替用户编 brief，也不许自动用当前会话填 ownerBot。
//
// 这一套要 `channel.js`/`index.js` 的真实 runtime，所以放在 harness 套件里；pipeline 用
// 门禁开头的零模型调用定义。
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { startEnv } from './harness-env.js'

const gatePipeline = (id = 'p6-gate') => ({
  pipeline: id, version: 1, policyVersion: 1,
  quota: { tasksPerAgent: 20, workersPerTask: 4, depth: 2, globalRunning: 8 },
  dodRegistry: {},
  dialog: { pairLimit: 20, rootLimit: 100, hopLimit: 8, taskLimit: 60 },
  nodes: [{
    id: 'G1', kind: 'gate', approver: 'human', needs: [], binds: [],
    ask: [{ question: '继续吗？', ifRejected: '不继续' }], rejectTargets: [],
  }],
})

const workPipeline = (id = 'p6-work') => ({
  pipeline: id, version: 1, policyVersion: 1,
  quota: { tasksPerAgent: 20, workersPerTask: 4, depth: 2, globalRunning: 8 },
  dodRegistry: {},
  dialog: { pairLimit: 20, rootLimit: 100, hopLimit: 8, taskLimit: 60 },
  nodes: [{ id: 'W', owner: 'a', needs: [], kind: 'work', outputs: ['w.md'], dod: { machine: [] } }],
})

function addRoom(env, id) {
  const workDir = join(env.workDir, id)
  mkdirSync(workDir, { recursive: true })
  env.rt.state.rooms[id] = {
    id, name: `Group ${id}`, named: true, members: ['a'], admin: 'a', mode: 'admin',
    notice: '', createdAt: 1, workDir,
  }
  return workDir
}

async function ready(t, rooms = ['room-a']) {
  const env = await startEnv()
  t.after(env.stop)
  for (const id of rooms) addRoom(env, id)
  return env
}

const toolOf = env => env.rt.teamTools.find(item => item.name === 'engine_start')
const execOf = (env, botId = 'a') => ({ agent: { id: env.rt.chatOf(botId) } })
const call = async (env, args, botId = 'a') => String(await toolOf(env).execute(args, execOf(env, botId)))
const parse = answer => { try { return JSON.parse(answer) } catch { return undefined } }
const startedOf = engine => engine.journal.events().find(entry => entry.kind === 'run.started')

test('[P6-T1] 工具存在：Main Bot 与普通 Bot 都能看见它，权限在 execute 里判（与 engine_overview 同约定）', async (t) => {
  const env = await ready(t)
  assert.ok(toolOf(env) !== undefined, 'engine_start 必须挂在团队工具里')
})

test('[P6-T2] Main Bot 起线：run.started 带 brief/line/ownerBot，返回 runId/line 与是否排队', async (t) => {
  const env = await ready(t)
  const before = env.rt.engines.size
  const answer = await call(env, {
    roomId: 'room-a', pipeline: gatePipeline(), brief: '把 demo 做完', line: 'line-x', ownerBot: 'bot-a',
  })
  assert.equal(env.rt.engines.size, before + 1, '要真的起一条线')
  const engine = env.rt.engines.get('room-a')
  assert.ok(engine !== undefined)

  const started = startedOf(engine)
  assert.equal(started.brief, '把 demo 做完', 'brief 要进 run.started')
  assert.equal(started.line, 'line-x')
  assert.equal(started.ownerBot, 'bot-a')
  assert.equal(engine.journal.state().brief, '把 demo 做完')
  assert.equal(engine.journal.state().line, 'line-x')

  const parsed = parse(answer)
  assert.ok(parsed !== undefined, `返回要是结构化的：${answer}`)
  assert.equal(parsed.runId, engine.journal.state().runId, '要返回 runId')
  assert.equal(parsed.line, 'line-x')
  assert.equal(parsed.queued, false, '第一条线是开跑，不是排队')
})

test('[P6-T3] 不传 line/ownerBot：按缺省 line=runId、ownerBot 为空，不许自动填当前会话', async (t) => {
  const env = await ready(t)
  await call(env, { roomId: 'room-a', pipeline: gatePipeline(), brief: '只有 brief' })
  const engine = env.rt.engines.get('room-a')
  const state = engine.journal.state()
  assert.equal(state.line, state.runId, '缺省按 runId 解释')
  assert.equal(state.ownerBot, null, '不许拿当前会话的 bot 去填')
  const started = startedOf(engine)
  assert.equal(started.line, undefined, '事件里不凭空补字段')
  assert.equal(started.ownerBot, undefined)
})

test('[P6-T4] 缺 brief：结构化拒绝，不建半个 run（这条最重要）', async (t) => {
  const env = await ready(t)
  const before = env.rt.engines.size
  const answer = await call(env, { roomId: 'room-a', pipeline: gatePipeline() })
  assert.match(answer, /brief/i, `拒绝理由要点明 brief：${answer}`)
  assert.equal(env.rt.engines.size, before, '缺 brief 不许建 adapter')
})

test('[P6-T5] 非 Main Bot：可见但拒绝，不建 run', async (t) => {
  const env = await ready(t)
  const before = env.rt.engines.size
  const answer = await call(env, { roomId: 'room-a', pipeline: gatePipeline(), brief: 'x' }, 'b')
  assert.match(answer, /Main Bot/i)
  assert.equal(env.rt.engines.size, before)
})

test('[P6-T6] 房间不存在：拒绝，不建 run', async (t) => {
  const env = await ready(t)
  const before = env.rt.engines.size
  const answer = await call(env, { roomId: 'nope', pipeline: gatePipeline(), brief: 'x' })
  assert.match(answer, /room|group|房间|不存在|unknown/i)
  assert.equal(env.rt.engines.size, before)
})

test('[P6-T7] pipeline 不合法：拒绝，不建 run', async (t) => {
  const env = await ready(t)
  const before = env.rt.engines.size
  const broken = gatePipeline()
  broken.nodes = [{ id: 'A', owner: 'pm', needs: ['ghost'], kind: 'work', outputs: ['a.md'], dod: { machine: [] } }]
  const answer = await call(env, { roomId: 'room-a', pipeline: broken, brief: 'x' })
  assert.match(answer, /pipeline|ghost|need/i)
  assert.equal(env.rt.engines.size, before)
})

test('[P6-T8] 房间已有在跑的 run：拒绝，不写第二条 run.started', async (t) => {
  const env = await ready(t)
  await call(env, { roomId: 'room-a', pipeline: gatePipeline(), brief: '第一条' })
  const engine = env.rt.engines.get('room-a')
  const before = engine.journal.events().filter(entry => entry.kind === 'run.started').length
  const answer = await call(env, { roomId: 'room-a', pipeline: gatePipeline('p6-second'), brief: '第二条' })
  assert.match(answer, /already|已有|running|进行中/i)
  const after = engine.journal.events().filter(entry => entry.kind === 'run.started').length
  assert.equal(after, before, '不许在同一房间叠第二条 run')
})

test('[P6-T9] 引擎任务席位里不可用：拒绝且不建新 run', async (t) => {
  const env = await ready(t)
  // 先起一条工作节点的线（没有模型回合，只是派单）拿到席位。
  await call(env, { roomId: 'room-a', pipeline: workPipeline(), brief: '干一件小事' })
  const engine = env.rt.engines.get('room-a')
  await engine.pump()
  const seatId = engine.view().tasks[0]?.sessionId
  assert.equal(typeof seatId, 'string', '工作节点必须派单')

  const before = env.rt.engines.size
  const answer = String(await toolOf(env).execute(
    { roomId: 'room-b', pipeline: gatePipeline(), brief: 'x' },
    { agent: { id: seatId } },
  ))
  assert.equal(parse(answer)?.runId, undefined, '席位不许起任务线')
  assert.match(answer, /Main Bot|engine task|cannot|不许|不能/i)
  assert.equal(env.rt.engines.size, before, '席位调用不许建新 run')
})
