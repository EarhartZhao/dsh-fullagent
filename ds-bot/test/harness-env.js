// The shared harness environment for channel-level suites (engine-start, send redirects):
// a real runtime, a fake DSH context, a team with a Main Bot and a room, and the hooks to
// observe what reached which session. Extracted from the P1 identity suite unchanged.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

export const makeTeam = (over = {}) => ({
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

export async function startEnv({ team = makeTeam(), forkImpl, jobsList = () => [], approvalOutcome = 'allowed-once', services = {} } = {}) {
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
  const prompted = []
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
    const tools = []
    const agent = {
      id,
      session,
      tools,
      status: 'idle',
      ctx: {
        // Record what the team scoped onto this Agent: a seat must not even see the
        // memory tools, and asserting on this list is asserting on the real scope.
        tools: {
          // The returned lift removes the registration, as `shareBotTools` expects: a
          // seat scoped before it was known to be one has its tools taken back out.
          register: (tool) => {
            tools.push(tool?.name)
            return () => {
              const at = tools.lastIndexOf(tool?.name)
              if (at >= 0) tools.splice(at, 1)
            }
          },
          restrict: () => () => {},
        },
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
      // `send` reaches a Session through here; record it so a test can see which session
      // the message was really delivered to.
      prompt: async ({ sessionId, content }) => {
        prompted.push({ sessionId, content })
        const agent = agentMap.get(sessionId) ?? makeAgent(sessionId)
        agent.followup({ source: 'channel', content })
        return { ok: true }
      },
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
  return { home, workDir, ctx, rt, agentMap, deliveries, prompted, createdSessions, forkedCalls, archivedSessions, killedJobs, approvalRequests, presetApplies, tool, callApi, emit, stop }
}

