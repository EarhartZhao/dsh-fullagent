// P1: the HTTP entry must be able to carry the task-line identity. `engine-start` is on
// channel.js, which pulls in DSH packages, so this lives in the harness suite.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { startEnv } from './harness-env.js'

// A gate-only pipeline: starting it opens the gate and dispatches nothing, so the test
// exercises the HTTP identity path without a model call.
const gatePipeline = (id = 'gate') => ({
  pipeline: id, version: 1, policyVersion: 1,
  quota: { tasksPerAgent: 20, workersPerTask: 4, depth: 3, globalRunning: 8 },
  dodRegistry: {},
  dialog: { pairLimit: 20, rootLimit: 100, hopLimit: 8, taskLimit: 60 },
  nodes: [{
    id: 'G1', kind: 'gate', approver: 'human', needs: [], binds: [],
    ask: [{ q: '继续吗？', ifRejected: '不继续' }], rejectTargets: [],
  }],
})

// Adds a group with a real folder, so an engine run may live inside it.
function addRoom(env, id) {
  const workDir = join(env.workDir, id)
  mkdirSync(workDir, { recursive: true })
  env.rt.state.rooms[id] = {
    id, name: `Group ${id}`, named: true, members: ['a'], admin: 'a', mode: 'admin',
    notice: '', createdAt: 1, workDir,
  }
  return workDir
}

const startedOf = env => env.rt.engines.get('room-a').journal.events().find(entry => entry.kind === 'run.started')

test('P1: engine-start 不传身份：line 缺省为 runId，ownerBot 为空', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  addRoom(env, 'room-a')

  const reply = await env.rt.channelCall('engine-start', { roomId: 'room-a', pipeline: gatePipeline() })
  assert.equal(reply.ok, true, JSON.stringify(reply))

  const state = env.rt.engines.get('room-a').journal.state()
  assert.equal(state.line, state.runId, '不传 line 时按 runId 解释')
  assert.equal(state.ownerBot, null, '不传 ownerBot 时为空')
  const started = startedOf(env)
  assert.equal(started.line, undefined, '事件里不该凭空补一个 line')
  assert.equal(started.ownerBot, undefined)
})

test('P1: engine-start 传了身份：透传到 run.started、state 与总览', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  addRoom(env, 'room-a')

  const reply = await env.rt.channelCall('engine-start', {
    roomId: 'room-a', pipeline: gatePipeline('gate-2'),
    line: 'line-alpha', ownerBot: 'bot-a',
  })
  assert.equal(reply.ok, true, JSON.stringify(reply))

  const adapter = env.rt.engines.get('room-a')
  const state = adapter.journal.state()
  assert.equal(state.line, 'line-alpha')
  assert.equal(state.ownerBot, 'bot-a')
  const started = startedOf(env)
  assert.equal(started.line, 'line-alpha')
  assert.equal(started.ownerBot, 'bot-a')

  const row = env.rt.engineRuns().rows.find(item => item.roomId === 'room-a')
  assert.equal(row.taskLine, 'line-alpha', '总览的 taskLine 有值')
  assert.equal(row.ownerBot, 'bot-a', '总览的 ownerBot 有值')
})

test('P1: engine-start 非法身份：结构化拒绝，不建半个 run', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  addRoom(env, 'room-a')

  for (const bad of [{ line: 123 }, { ownerBot: 42 }, { line: 'x'.repeat(300) }, { ownerBot: 'y'.repeat(300) }]) {
    const reply = await env.rt.channelCall('engine-start', { roomId: 'room-a', pipeline: gatePipeline(), ...bad })
    assert.equal(reply.ok, false, `${JSON.stringify(bad)} 必须被拒`)
    assert.ok(typeof reply.error?.message === 'string' && reply.error.message.trim() !== '', '拒绝要给原因')
    assert.equal(env.rt.engines.has('room-a'), false, '被拒时不建 adapter')
  }
})

test('P1: 空白身份当没传：缺省成立且不报错', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  addRoom(env, 'room-a')

  const reply = await env.rt.channelCall('engine-start', {
    roomId: 'room-a', pipeline: gatePipeline('gate-blank'),
    line: '   ', ownerBot: '  ',
  })
  assert.equal(reply.ok, true, `空白串不该报错：${JSON.stringify(reply)}`)

  const adapter = env.rt.engines.get('room-a')
  const state = adapter.journal.state()
  assert.equal(state.line, state.runId, '空白 line 等于没传：按 runId 解释')
  assert.equal(state.ownerBot, null, '空白 ownerBot 等于没传：为空')
  const started = adapter.journal.events().find(entry => entry.kind === 'run.started')
  assert.equal(started.line, undefined, '空白串不许被当成值写进事件')
  assert.equal(started.ownerBot, undefined)
})

test('P1: 身份两端空白被 trim 后再落事件', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  addRoom(env, 'room-a')

  const reply = await env.rt.channelCall('engine-start', {
    roomId: 'room-a', pipeline: gatePipeline('gate-trim'),
    line: '  line-x  ', ownerBot: '  bot-x  ',
  })
  assert.equal(reply.ok, true, JSON.stringify(reply))

  const started = env.rt.engines.get('room-a').journal.events().find(entry => entry.kind === 'run.started')
  assert.equal(started.line, 'line-x', '落盘的是 trim 后的值')
  assert.equal(started.ownerBot, 'bot-x', 'ownerBot 同样 trim')
})

test('P1: 同房间第二条 run 带自己的身份，不沿用上一条', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  addRoom(env, 'room-a')

  assert.equal((await env.rt.channelCall('engine-start', {
    roomId: 'room-a', pipeline: gatePipeline('gate-a'), line: 'line-a', ownerBot: 'bot-a',
  })).ok, true)
  const first = env.rt.engines.get('room-a')
  // 门禁线走完一轮：签掉门禁、节点通过，run 收尾。
  await first.onGoalControl({ action: 'approve', gateId: 'G1', bound: [] })
  await first.pump()
  assert.equal(first.journal.state().status, 'completed', '第一条线要能正常结束')

  const second = await env.rt.channelCall('engine-start', {
    roomId: 'room-a', pipeline: gatePipeline('gate-b'), line: 'line-b', ownerBot: 'bot-b',
  })
  assert.equal(second.ok, true, JSON.stringify(second))

  const adapter = env.rt.engines.get('room-a')
  const starts = adapter.journal.events().filter(entry => entry.kind === 'run.started')
  assert.equal(starts.length, 2, '同一个房间跑过两条 run')
  assert.equal(adapter.journal.state().line, 'line-b', '第二条用自己的身份')
  assert.equal(adapter.journal.state().ownerBot, 'bot-b')
  assert.equal(starts.at(-1).line, 'line-b', '最新一条 run.started 是 line-b，不是沿用 line-a')
})
