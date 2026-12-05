// M3b: the tool whitelist for engine task sessions. `tools.js` pulls in DSH packages,
// so this file runs in the harness suite (`npm test`), not in test:integration.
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
// 引擎任务会话的判定：rt.pipelineTaskOf(sessionId) 是 host 与引擎之间的唯一接口。
const asEngineTask = (rt, sessions) => {
  rt.pipelineTaskOf = sessionId => sessions[sessionId]
}

const guardOf = ctx => (name, sessionId) => ctx.guards
  .map(check => {
    try { return check({ name, agent: sessionId === undefined ? undefined : { id: sessionId }, arguments: {} }) }
    catch { return undefined }
  })
  .find(reason => reason !== undefined)

const DENIED = [
  'task_start', 'task_send', 'task_stop', 'task_list',
  'group_goal', 'ask_user', 'show_view', 'browser_handoff',
  'schedule_create', 'schedule_edit', 'schedule_list', 'request_secret',
]

test('M3b: 引擎任务会话里 task_* / 房间与人的工具一律被拒，并说明原因', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  asEngineTask(env.rt, {
    'task-mgr': { engineTaskId: 'S0#1', nodeId: 'S0', mode: 'manager', roomId: 'r1' },
    'task-wrk': { engineTaskId: 'S0#1#w1', nodeId: 'S0', mode: 'worker', roomId: 'r1' },
  })
  const guard = guardOf(env.ctx)

  for (const name of DENIED) {
    const reason = guard(name, 'task-mgr')
    assert.equal(typeof reason, 'string', `${name} 必须被拒`)
    assert.ok(reason.trim() !== '', `${name} 的拒绝要给原因，不是空字符串`)
  }
  for (const name of DENIED) {
    assert.ok((guard(name, 'task-wrk') ?? '') !== '', `${name} 在 worker 会话里也必须被拒`)
  }
})

test('M3b: worker 拿不到 worker_spawn/worker_list，manager 仍然有', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  asEngineTask(env.rt, {
    'task-mgr': { engineTaskId: 'S0#1', nodeId: 'S0', mode: 'manager', roomId: 'r1' },
    'task-wrk': { engineTaskId: 'S0#1#w1', nodeId: 'S0', mode: 'worker', roomId: 'r1' },
  })
  const guard = guardOf(env.ctx)

  for (const name of ['worker_spawn', 'worker_list']) {
    assert.ok((guard(name, 'task-wrk') ?? '') !== '', `${name} 在 worker 会话里必须被拒`)
    assert.equal(guard(name, 'task-mgr'), undefined, `${name} 在 manager 会话里必须可用`)
  }
})

test('M3b: Bot 自己的会话不受引擎任务白名单影响', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  asEngineTask(env.rt, {})
  const guard = guardOf(env.ctx)

  for (const name of ['task_start', 'task_list', 'ask_user', 'schedule_create']) {
    assert.equal(guard(name, 'dm-a'), undefined, `${name} 在 Bot 自己的会话里照常可用`)
  }
  // 不在引擎里的会话也不能拿到 worker 工具。
  assert.ok((guard('worker_spawn', 'dm-a') ?? '') !== '', 'worker_spawn 只属于引擎任务')
})

// M4：横向对话只能经引擎中转，所以 peer_send 和 worker_spawn 一样，只属于引擎任务会话。
test('M4: peer_send 只在引擎任务会话可见，Bot 自己的会话拿不到', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  asEngineTask(env.rt, {
    'task-mgr': { engineTaskId: 'S0#1', nodeId: 'S0', mode: 'manager', roomId: 'r1' },
  })
  const guard = guardOf(env.ctx)

  assert.equal(guard('peer_send', 'task-mgr'), undefined, '引擎任务会话要能发横向消息')
  const refusal = guard('peer_send', 'dm-a')
  assert.ok(typeof refusal === 'string' && refusal.trim() !== '', 'Bot 自己的会话必须被拒，并给原因')
})

// M4：宿主级总览是主 Bot 的只读窗口。工具要真的注册上（这就是上一轮缺的调用方），
// 主 Bot 自己的会话放行，引擎任务会话里没有「宿主」可看，一律拒。
test('M4: engine_overview 已注册，主 Bot 会话可用，引擎任务会话被拒', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  asEngineTask(env.rt, {
    'task-mgr': { engineTaskId: 'S0#1', nodeId: 'S0', mode: 'manager', roomId: 'r1' },
  })
  const tool = env.rt.teamTools.find(def => def.name === 'engine_overview')
  assert.ok(tool !== undefined, 'engine_overview 必须注册成团队工具')
  // P7 起总览多一个可选的 inventory（只读，报可清理项）；除它之外不许再长参数。
  assert.deepEqual(Object.keys(tool.parameters.properties ?? {}), ['inventory'], '只允许多出 inventory 这一个可选参数')
  assert.equal(tool.parameters.properties.inventory.type, 'boolean')

  const guard = guardOf(env.ctx)
  assert.equal(guard('engine_overview', 'dm-a'), undefined, '主 Bot 自己的会话可以看总览')
  const refusal = guard('engine_overview', 'task-mgr')
  assert.ok(typeof refusal === 'string' && refusal.trim() !== '', '引擎任务会话里必须被拒')
})
