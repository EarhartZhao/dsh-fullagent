// P8 v1：工作流页面的数据通道。
//
// 页面不自己开拉取：客户端每 1.5 秒拉一次 `state`，`room.engine` 原样在里面，节点级
// 明细已经够用。缺的只有宿主级那份 `engineRuns().rows`（任务线、排队位次、ownerBot），
// 所以 v1 的宿主侧改动就是把它加进 `state` 的 live 字段——不新增端点、不新增轮询。
//
// 这里钉三件事：字段在、值就是 engineRuns 的 rows、没有引擎时是空数组而不是 undefined。
// 要 `channel.js`，所以走 harness 套件；三条线用门禁开头，零模型调用。
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { startEnv } from './harness-env.js'

const gatePipeline = id => ({
  pipeline: id, version: 1, policyVersion: 1,
  quota: { tasksPerAgent: 20, workersPerTask: 4, depth: 2, globalRunning: 8 },
  dodRegistry: {},
  dialog: { pairLimit: 20, rootLimit: 100, hopLimit: 8, taskLimit: 60 },
  nodes: [{
    id: 'G1', kind: 'gate', approver: 'human', needs: [], binds: [],
    ask: [{ question: '继续吗？', ifRejected: '不继续' }], rejectTargets: [],
  }],
})

function addRoom(env, id) {
  const workDir = join(env.workDir, id)
  mkdirSync(workDir, { recursive: true })
  env.rt.state.rooms[id] = {
    id, name: `Group ${id}`, named: true, members: ['a'], admin: 'a', mode: 'admin',
    notice: '', createdAt: 1, workDir,
  }
}

async function stateOf(env) {
  const reply = await env.rt.channelCall('state', {})
  assert.equal(reply.ok, true, JSON.stringify(reply))
  return reply.value
}

test('[P8-D1] 空宿主：state 里有 engineRuns 且是空数组（不是 undefined、不抛错），其余字段照旧', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const value = await stateOf(env)
  assert.equal(Array.isArray(value.engineRuns), true, 'engineRuns 必须是数组')
  assert.equal(value.engineRuns.length, 0, '没有引擎时是空数组')
  // 其余既有字段行为不变（抽查几个页面依赖的）
  assert.equal(typeof value.revision, 'number')
  assert.equal(Array.isArray(value.bots), true)
  assert.equal(Array.isArray(value.rooms), true)
})

test('[P8-D2] 有任务线：engineRuns 等值于 rt.engineRuns().rows，且每行字段够页面画', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  addRoom(env, 'room-a')
  const reply = await env.rt.channelCall('engine-start', { roomId: 'room-a', pipeline: gatePipeline('p8-one') })
  assert.equal(reply.ok, true, JSON.stringify(reply))

  const value = await stateOf(env)
  assert.deepEqual(value.engineRuns, env.rt.engineRuns().rows, '必须是同一份 rows，不是另造的结构')
  assert.equal(value.engineRuns.length, 1)
  const row = value.engineRuns[0]
  for (const key of ['taskLine', 'status', 'queued', 'queuePosition', 'ownerBot']) {
    assert.equal(key in row, true, `v1 画线列表需要 ${key}`)
  }
  assert.equal(row.status, 'running')
  assert.equal(row.queued, false)
  assert.equal(row.queuePosition, null)
})

test('[P8-D3] 4 条线 3 条上限：排队行的位次是 1 基，且与 engineGate 的排队一致', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  for (const id of ['room-a', 'room-b', 'room-c', 'room-d']) {
    addRoom(env, id)
    const reply = await env.rt.channelCall('engine-start', { roomId: id, pipeline: gatePipeline(`p8-${id}`) })
    assert.equal(reply.ok, true, JSON.stringify(reply))
  }

  const value = await stateOf(env)
  assert.deepEqual(value.engineRuns, env.rt.engineRuns().rows)
  assert.equal(value.engineRuns.length, 4)
  const queuedRows = value.engineRuns.filter(row => row.queued === true)
  assert.equal(queuedRows.length, 1, '上限 3，第 4 条排队')
  const queued = queuedRows[0]
  assert.equal(queued.queuePosition, 1, '位次 1 基，第一条排队就是 1')
  const running = value.engineRuns.filter(row => row.queued === false)
  assert.equal(running.length, 3)
  for (const row of running) assert.equal(row.queuePosition, null, '没排队的位次是 null，不许拿 0 冒充')

  // 与引擎自己的排队口径一致（不另造一份）
  const line = env.rt.engineGate.lineOf(queued.taskLine)
  assert.equal(line.queued, true)
  assert.equal(line.position, queued.queuePosition, '页面的位次必须就是引擎的位次')
})
