// P8 第 2 步：页面上的四个动作，全走宿主已验证的执行路径。
//
// - 签门禁 / 打断 / 重试：复用既有 `goal-control`（core 本来就会拒绝过期的 bound，前提是
//   客户端把它看到的 hash 送上来）。
// - 停线 / 清理：新增两个薄端点 `engine-stop` / `engine-clean`，只是转调 `rt.engineStop` /
//   `rt.engineClean`，不写第二套逻辑、不新增事件 kind。
//
// 这里钉服务端权威：成功/拒绝都由服务端判，拒绝原样带 code 与 message，且不建半个 run、
// 不误停其它线、清理仍然只移不删。要 `channel.js`，所以走 harness 套件；全部门禁开头，
// 零模型调用。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { startEnv } from './harness-env.js'

const gatePipeline = (id, binds = []) => ({
  pipeline: id, version: 1, policyVersion: 1,
  quota: { tasksPerAgent: 20, workersPerTask: 4, depth: 2, globalRunning: 8 },
  dodRegistry: {},
  dialog: { pairLimit: 20, rootLimit: 100, hopLimit: 8, taskLimit: 60 },
  nodes: [{
    id: 'G1', kind: 'gate', approver: 'human', needs: [], binds,
    ask: [{ question: '继续吗？', ifRejected: '不继续' }], rejectTargets: [],
  }],
})

const workPipeline = id => ({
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

async function ready(t, rooms) {
  const env = await startEnv()
  t.after(env.stop)
  for (const id of rooms) addRoom(env, id)
  return env
}

async function startLine(env, roomId, pipeline) {
  const reply = await env.rt.channelCall('engine-start', { roomId, pipeline })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  return env.rt.engines.get(roomId)
}

const rootOf = (env, roomId) => join(env.workDir, roomId, '.dsh', 'engine')
const ownDirOf = (env, roomId) => join(rootOf(env, roomId), roomId)
const writeRunDir = (dir, status = 'completed') => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ runId: `run-${dir.split('/').at(-1)}`, line: 'x', status, updatedAt: Date.now() }))
  writeFileSync(join(dir, 'events.jsonl'), '{}\n')
}
const failCode = reply => reply?.error?.code

// ---------------------------------------------------------------------------
// 停任务线
// ---------------------------------------------------------------------------
test('[P8-X1] engine-stop：只停目标线，其它线零新增事件，返回停后状态', async (t) => {
  const env = await ready(t, ['room-a', 'room-b'])
  const a = await startLine(env, 'room-a', gatePipeline('p8-a'))
  const b = await startLine(env, 'room-b', gatePipeline('p8-b'))
  const bEvents = b.journal.events().length

  const reply = await env.rt.channelCall('engine-stop', { roomId: 'room-a', reason: '测试停止' })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value?.status, 'failed', '端点要返回停后的状态')
  assert.equal(typeof reply.value?.released, 'number')
  assert.equal(a.journal.state().status, 'failed')
  assert.equal(a.journal.events().filter(entry => entry.kind === 'run.failed').length, 1)
  assert.equal(b.journal.state().status, 'running', '另一条线不许受影响')
  assert.equal(b.journal.events().length, bEvents, '另一条线的 journal 不许新增事件')
})

test('[P8-X2] engine-stop 拒绝：缺选择符点名、未知房间、已结束指路 engine_clean', async (t) => {
  const env = await ready(t, ['room-a'])
  const engine = await startLine(env, 'room-a', gatePipeline('p8-a'))

  const empty = await env.rt.channelCall('engine-stop', {})
  assert.equal(empty.ok, false)
  assert.equal(failCode(empty), 'bot/invalid')
  assert.match(String(empty.error?.message), /runId|line|roomId/, '要点名是哪个参数')

  const unknown = await env.rt.channelCall('engine-stop', { roomId: 'nope' })
  assert.equal(unknown.ok, false)
  assert.equal(failCode(unknown), 'bot/not-found')

  // 先签掉门禁让这条线结束，再停它
  const card = engine.view().gates[0]
  const signed = await env.rt.channelCall('goal-control', { roomId: 'room-a', action: 'sign', gateId: 'G1', bound: card.bound })
  assert.equal(signed.ok, true, JSON.stringify(signed))
  await engine.pump()
  assert.equal(engine.journal.state().status, 'completed')

  const events = engine.journal.events().length
  const ended = await env.rt.channelCall('engine-stop', { roomId: 'room-a' })
  assert.equal(ended.ok, false)
  assert.equal(failCode(ended), 'IllegalTransition')
  assert.match(String(ended.error?.message), /engine_clean/, '已结束的线要指路清理')
  assert.equal(engine.journal.events().length, events, '拒绝不写事件')
})

// ---------------------------------------------------------------------------
// 清理
// ---------------------------------------------------------------------------
test('[P8-X3] engine-clean：默认 dry-run 不动盘；apply 只移已结束的，在跑的标 live 不动', async (t) => {
  const env = await ready(t, ['room-a', 'room-b', 'room-c'])
  await startLine(env, 'room-a', gatePipeline('p8-a'))   // running，本进程驱动
  writeRunDir(ownDirOf(env, 'room-b'))                   // finished
  mkdirSync(ownDirOf(env, 'room-c'), { recursive: true }) // empty

  const dry = await env.rt.channelCall('engine-clean', {})
  assert.equal(dry.ok, true, JSON.stringify(dry))
  assert.equal(dry.value?.apply, false, '缺省必须 dry-run')
  assert.equal(dry.value.candidates.some(item => item.roomId === 'room-b'), true)
  assert.equal(existsSync(ownDirOf(env, 'room-b')), true, 'dry-run 不许碰磁盘')

  const applied = await env.rt.channelCall('engine-clean', { apply: true })
  assert.equal(applied.ok, true, JSON.stringify(applied))
  assert.equal(applied.value?.apply, true)
  assert.equal(applied.value.moved.some(item => item.roomId === 'room-b'), true)
  assert.equal(existsSync(ownDirOf(env, 'room-b')), false, '已结束的目录移走')
  assert.equal(existsSync(ownDirOf(env, 'room-a')), true, '在跑的目录不许动')
  assert.equal(applied.value.skipped.some(item => item.roomId === 'room-a' && item.kind === 'live'), true, '在跑的要在清单里标“不会删”')
  for (const item of applied.value.moved) assert.ok(item.to.includes('.trash'), `必须进 .trash：${item.to}`)
  assert.match(String(applied.value.restore), /mv/)
})

test('[P8-X4] engine-clean 参数非法：逐字段点名（apply / olderThanMs / roomId）', async (t) => {
  const env = await ready(t, ['room-a'])
  const cases = [
    [{ apply: 'yes' }, 'apply'],
    [{ olderThanMs: -1 }, 'olderThanMs'],
    [{ olderThanMs: 'x' }, 'olderThanMs'],
    [{ roomId: 5 }, 'roomId'],
  ]
  for (const [body, field] of cases) {
    const reply = await env.rt.channelCall('engine-clean', body)
    assert.equal(reply.ok, false, JSON.stringify(reply))
    assert.equal(failCode(reply), 'bot/invalid')
    assert.match(String(reply.error?.message), new RegExp(field), `要点名 ${field}`)
  }
})

// ---------------------------------------------------------------------------
// 签门禁：bound 必须是服务端当前的 hash
// ---------------------------------------------------------------------------
async function gateWithRegistered(t, env, roomId, sha) {
  const engine = await startLine(env, roomId, gatePipeline(`p8-${roomId}`, ['w.md']))
  // 注册态 hash 由宿主写进 journal；测试直接追加同一条事实，避免真跑一个工作节点。
  engine.journal.append({ kind: 'artifact.registered', nodeId: 'G1', path: 'w.md', sha256: sha })
  return engine
}

test('[P8-X5] 签名：送当前卡片的 bound 成功落 gate.signed；旧 hash 被拒且不落事件', async (t) => {
  const env = await ready(t, ['room-a'])
  const good = 'a'.repeat(64)
  const engine = await gateWithRegistered(t, env, 'room-a', good)
  const card = engine.view().gates[0]
  const bound = card.bound.map(item => ({ path: item.path, sha256: item.sha256 }))
  assert.equal(bound[0].sha256, good, '卡片上的 hash 就是注册态 hash')

  const reply = await env.rt.channelCall('goal-control', { roomId: 'room-a', action: 'sign', gateId: 'G1', bound })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(engine.journal.events().filter(entry => entry.kind === 'gate.signed').length, 1)

  // 第二条：注册态 hash 变了，客户端还送旧的 → 服务端拒
  const env2 = await ready(t, ['room-b'])
  const engine2 = await gateWithRegistered(t, env2, 'room-b', good)
  const stale = engine2.view().gates[0].bound.map(item => ({ path: item.path, sha256: 'b'.repeat(64) }))
  const eventsBefore = engine2.journal.events().length
  const refused = await env2.rt.channelCall('goal-control', { roomId: 'room-b', action: 'sign', gateId: 'G1', bound: stale })
  assert.equal(refused.ok, false, JSON.stringify(refused))
  assert.match(String(refused.error?.message), /changed after the signature was prepared/)
  assert.equal(engine2.journal.events().filter(entry => entry.kind === 'gate.signed').length, 0, '不许落签名')
  assert.equal(engine2.journal.events().length, eventsBefore, '拒绝不写事件')
})

test('[P8-X6] 签名：绑定集合不齐被拒（message 点出 binds）', async (t) => {
  const env = await ready(t, ['room-a'])
  const engine = await startLine(env, 'room-a', gatePipeline('p8-x6', ['w.md', 'x.md']))
  engine.journal.append({ kind: 'artifact.registered', nodeId: 'G1', path: 'w.md', sha256: 'a'.repeat(64) })
  engine.journal.append({ kind: 'artifact.registered', nodeId: 'G1', path: 'x.md', sha256: 'c'.repeat(64) })
  // 只送一份绑定：门禁声明两份，集合对不上要拒，并说清 binds 是什么。
  const refused = await env.rt.channelCall('goal-control', {
    roomId: 'room-a', action: 'sign', gateId: 'G1',
    bound: [{ path: 'w.md', sha256: 'a'.repeat(64) }],
  })
  assert.equal(refused.ok, false, JSON.stringify(refused))
  assert.match(String(refused.error?.message), /binds/)
  assert.equal(engine.journal.events().filter(entry => entry.kind === 'gate.signed').length, 0)
})

// ---------------------------------------------------------------------------
// 打断与重试
// ---------------------------------------------------------------------------
test('[P8-X7] 打断席位：节点 blocked/human_decision、run 继续；未知/重复都结构化拒绝', async (t) => {
  const env = await ready(t, ['room-a'])
  const engine = await startLine(env, 'room-a', workPipeline('p8-work'))
  await engine.pump()
  const taskId = engine.journal.state().nodes.W.taskId

  const reply = await env.rt.channelCall('goal-control', { roomId: 'room-a', action: 'interrupt', taskId })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  const state = engine.journal.state()
  assert.equal(state.status, 'running', 'run 不许被打断')
  assert.equal(state.nodes.W.status, 'blocked')
  assert.equal(state.nodes.W.blockedReason, 'human_decision')
  const reported = engine.journal.events().filter(entry => entry.kind === 'task.reported' && entry.taskId === taskId).at(-1)
  assert.equal(reported.evidence?.interruptedBy, 'human')

  const unknown = await env.rt.channelCall('goal-control', { roomId: 'room-a', action: 'interrupt', taskId: 'nope#1' })
  assert.equal(unknown.ok, false)
  assert.equal(failCode(unknown), 'bot/not-found')
  const again = await env.rt.channelCall('goal-control', { roomId: 'room-a', action: 'interrupt', taskId })
  assert.equal(again.ok, false)
  assert.equal(failCode(again), 'IllegalTransition')
})

test('[P8-X8] 重试：打断后的节点能 retry（attempt+1）；门禁节点 retry 被拒', async (t) => {
  const env = await ready(t, ['room-a', 'room-b'])
  const engine = await startLine(env, 'room-a', workPipeline('p8-work'))
  await engine.pump()
  const taskId = engine.journal.state().nodes.W.taskId
  const attempt = engine.journal.state().nodes.W.attempt
  assert.equal((await env.rt.channelCall('goal-control', { roomId: 'room-a', action: 'interrupt', taskId })).ok, true)

  const retried = await env.rt.channelCall('goal-control', { roomId: 'room-a', action: 'retry', nodeId: 'W' })
  assert.equal(retried.ok, true, JSON.stringify(retried))
  assert.equal(engine.journal.state().nodes.W.status, 'active')
  assert.equal(engine.journal.state().nodes.W.attempt, attempt + 1)

  const gateLine = await startLine(env, 'room-b', gatePipeline('p8-gate'))
  const refused = await env.rt.channelCall('goal-control', { roomId: 'room-b', action: 'retry', nodeId: 'G1' })
  assert.equal(refused.ok, false)
  assert.match(String(refused.error?.message), /sign, reject or revoke/)
  assert.equal(gateLine.journal.state().nodes.G1.status, 'active', '门禁不许被 retry 改动')
})

// ---------------------------------------------------------------------------
// 远程不得调用（这是“任意会话不能调”的落点）
// ---------------------------------------------------------------------------
test('[P8-X9] remote：engine-stop / engine-clean 只允许在电脑窗口里做', () => {
  const source = readFileSync(new URL('../src/host/remote.js', import.meta.url), 'utf8')
  for (const name of ['engine-stop', 'engine-clean']) {
    assert.ok(source.includes(`'${name}'`), `remote 的本机专用名单要包含 ${name}`)
  }
  assert.match(source, /只能|computer|window/i, '拒绝文案要说明只能在电脑上做')
})
