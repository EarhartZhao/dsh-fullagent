// P1: the HTTP entry must be able to carry the task-line identity. `engine-start` is on
// channel.js, which pulls in DSH packages, so this lives in the harness suite.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const makeTeam = (over = {}) => ({
  version: 1,
  mainBotIds: ['a'],
  workspaceId: 'w1',
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1 },
    b: { id: 'b', name: 'Helper', role: 'Dev', sessionId: 'dm-b', createdAt: 2 },
    ...over.bots,
  },
  rooms: over.rooms ?? {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  works: over.works ?? {},
  questions: {},
  views: {},
  prefs: {},
  revision: 0,
})

async function startEnv({ team = makeTeam(), forkImpl, jobsList = () => [], approvalOutcome = 'allowed-once', services = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tasks-'))
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const approvalRequests = []
  const presetApplies = []
  const ctx = fakeContext({
    services: {
      jobs: {
        list: jobsList,
        kill: (jobId, owner, reason) => killedJobs.push({ jobId, owner, reason }),
      },
      sandboxPolicy: {
        resolve: () => ({ mode: 'workspace-write' }),
      },
      approval: {
        request: async (req) => {
          approvalRequests.push(req)
          return typeof approvalOutcome === 'function' ? approvalOutcome(req) : approvalOutcome
        },
      },
      permissionPresets: {
        catalog: () => ({ defaultPreset: 'workspace-write', options: [{ value: 'read-only' }, { value: 'workspace-write' }, { value: 'full-access' }] }),
        resolve: (name) => ({ value: name }),
        set: (session, preset) => { presetApplies.push({ sessionId: session.id, preset }) },
      },
      ...services,
    },
  })
  const killedJobs = []
  const agentMap = new Map()
  const deliveries = []
  const createdSessions = []
  const forkedCalls = []
  const archivedSessions = []
  let seqId = 0

  const makeAgent = (id, cwd = workDir) => {
    const events = []
    const followups = []
    const steers = []
    const cancelled = []
    const session = {
      id,
      header: { cwd },
      events,
      requestHeader: () => undefined,
      snapshotEvents: () => [...events],
    }
    const agent = {
      id,
      session,
      status: 'idle',
      ctx: {
        tools: { register: () => () => {}, restrict: () => () => {} },
        on: () => () => {},
        effect: fn => fn?.(),
      },
      inbox: { nextStep: [], nextTurn: [], prepend() {}, append() {}, remove() { return false } },
      followup: (msg) => {
        followups.push(msg)
        events.push({ type: 'user/message', seq: events.length + 1, data: { source: msg.source, message: msg, content: msg.content } })
      },
      steer: (msg) => {
        steers.push(msg)
        events.push({ type: 'user/message', seq: events.length + 1, data: { source: msg.source, message: msg, content: msg.content } })
      },
      inject: (msg) => { followups.push(msg) },
      cancel: (cause) => cancelled.push(cause),
      followups,
      steers,
      cancelled,
    }
    agentMap.set(id, agent)
    return agent
  }

  for (const bot of Object.values(team.bots)) makeAgent(bot.sessionId ?? bot.id)

  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => ({ id: 'w1', path: workDir }),
      list: () => [{ id: 'w1', path: workDir }],
      resolveByPath: async () => undefined,
      create: async p => ({ id: 'w1', path: p }),
      archiveSession: async (sid, opts) => { archivedSessions.push({ sid, opts }) },
    },
    sessionController: {
      create: async ({ title, cwd }) => {
        const sessionId = `ses-${++seqId}`
        createdSessions.push({ sessionId, title, cwd })
        makeAgent(sessionId, cwd)
        return { sessionId }
      },
      fork: async (opts) => {
        forkedCalls.push(opts)
        if (forkImpl !== undefined) return forkImpl(opts, () => {
          const sessionId = `fork-${++seqId}`
          makeAgent(sessionId)
          return sessionId
        })
        const sessionId = `fork-${++seqId}`
        makeAgent(sessionId)
        return { sessionId }
      },
      resolveAgent: async (sessionId) => ({ agent: agentMap.get(sessionId) ?? makeAgent(sessionId) }),
      selectModel: async () => {},
      inspect: async (sessionId) => ({ events: agentMap.get(sessionId)?.session.snapshotEvents() ?? [] }),
      page: async (sessionId) => ({ records: agentMap.get(sessionId)?.session.snapshotEvents() ?? [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const origGet = ctx.get
  let apiRoute
  ctx.connection.fetch.register = (route) => { apiRoute = route; return () => {} }
  Object.assign(ctx, { get: name => (name === 'agents' ? agentMap : origGet(name)) })

  const rt = createRuntime(ctx, { home })
  await rt.load()
  const origDeliver = rt.deliver
  rt.deliver = async (opts) => {
    deliveries.push(opts)
    return origDeliver(opts)
  }

  const tool = (name) => rt.teamTools.find(t => t.name === name)
  const callApi = async (endpoint, payload) => {
    const res = await apiRoute.fetch({ json: async () => ({ endpoint, payload }) })
    return res.json()
  }
  const emit = async (sessionId, type, data = {}) => {
    const agent = agentMap.get(sessionId) ?? makeAgent(sessionId)
    const event = { type, seq: agent.session.events.length + 1, data }
    agent.session.events.push(event)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) await listener(agent.session, event)
    }
    await new Promise(r => setTimeout(r, 0))
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { home, workDir, ctx, rt, agentMap, deliveries, createdSessions, forkedCalls, archivedSessions, killedJobs, approvalRequests, presetApplies, tool, callApi, emit, stop }
}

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
