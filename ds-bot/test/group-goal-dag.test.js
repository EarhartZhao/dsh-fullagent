// MVP acceptance suite for the DAG + human-gate host work (SDLC pipeline).
//
// EXPECTED RED until src/host/goals.js implements stages[].needs / kind / gate /
// artifacts. Keep it red-until-done: a green run is the only evidence that the six
// acceptance points hold, so do not weaken an assertion to match an implementation.
//
// Run alone:   node --import ./test/harness-resolve.mjs --test test/group-goal-dag.test.js
// Run with all: npm test
//
// All new-API assumptions live in API + the fixtures below, so a rename costs one edit.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

// ---------------------------------------------------------------------------
// Contract adapter: the only place that knows the post-DAG API.
// Assumed surface (see MVP-验收测试方案-DAG与门禁.md §2):
//   stages[]: { id, title, acceptance, needs[], kind?: 'task'|'review'|'gate',
//               tasks[], outputs?, binds?, rejectTargets?, approver? }
//   goal.active: string[]                 — the active node ids (replaces current)
//   stage.status: pending|active|passed|stale
//   stage.gate: { state: open|approved|rejected, by, at, artifactHash }
//   group_goal: pass/rework/task accept stageId (string)
//   goal-control: action approve|reject, with stageId, note, target
// ---------------------------------------------------------------------------
const API = {
  start: (host, stages) => host.tool('group_goal', {
    action: 'start', title: 'Run', objective: 'ship the thing', acceptance: 'all gates signed', stages,
  }, 'ga'),
  pass: (host, stageId, evidence = `${stageId} evidence`) => host.tool('group_goal', { action: 'pass', stageId, evidence }, 'ga'),
  complete: (host) => host.tool('group_goal', { action: 'complete', evidence: 'all green', summary: 'shipped' }, 'ga'),
  approve: (host, stageId, note = 'approved') => host.call('goal-control', {
    roomId: 'r1', goalId: host.goal().id, action: 'approve', stageId, note,
  }),
  reject: (host, stageId, target, note = 'scope is wrong') => host.call('goal-control', {
    roomId: 'r1', goalId: host.goal().id, action: 'reject', stageId, target, note,
  }),
  clear: (host) => host.call('goal-control', { roomId: 'r1', goalId: host.goal().id, action: 'clear' }),
}

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')

// A task node: one owner, one task, no dependencies unless given.
const node = (id, owner, needs = [], extra = {}) => ({
  id, title: id, acceptance: `${id} is done`, needs,
  tasks: owner === undefined ? [] : [{ bot: owner, task: `do ${id}` }],
  ...extra,
})
const gate = (id, needs, extra = {}) => ({ id, title: id, acceptance: `${id} is signed`, needs, kind: 'gate', approver: 'human', ...extra })

// --- host harness, lifted from test/group-goal.test.js ----------------------
const seed = (workDir, room = {}) => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
    c: { id: 'c', name: 'Tester', role: 'Test', sessionId: 'c', createdAt: 3 },
    d: { id: 'd', name: 'Ops', role: 'Run', sessionId: 'd', createdAt: 4 },
  },
  rooms: {
    r1: {
      id: 'r1', name: 'SDLC', members: ['a', 'b', 'c', 'd'], mode: 'admin', admin: 'a', named: true,
      sessions: { a: 'ga', b: 'gb', c: 'gc', d: 'gd' }, log: [], seq: 0, seen: {}, workDir, ...room,
    },
  },
  agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0,
})

async function open(t, home = mkdtempSync(join(tmpdir(), 'ds-bot-dag-'))) {
  const workDir = join(home, 'run')
  const fresh = !existsSync(join(home, 'state.json'))
  if (fresh) {
    mkdirSync(workDir, { recursive: true })
    writeFileSync(join(home, 'state.json'), JSON.stringify(seed(workDir)))
  }
  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      agents.set(sessionId, {
        session: { id: sessionId }, calls,
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        followup: message => { calls.push(message) },
        steer: message => { calls.push(message) },
        cancel() {},
      })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }), selectModel: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return register(options) }
  const rt = createRuntime(ctx, { home })
  await rt.load()
  t.after(async () => {
    try { await ctx.dispose() } catch {}
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  const call = async (endpoint, payload) =>
    (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()
  const tool = (name, args, sessionId) =>
    (rt.teamTools.find(d => d.name === name) ?? ctx.registeredTools.get(name)).execute(args, { agent: { id: sessionId } })
  const goal = () => rt.roomOf('r1').goal
  return { home, workDir, ctx, rt, tool, call, goal, close: () => ctx.dispose() }
}

const stageOf = (host, id) => host.goal().stages.find(stage => stage.id === id)
const activeIds = (host) => [...new Set(host.goal().active ?? [])].sort()
const gateState = (host, id) => stageOf(host, id).gate?.state
const statusOf = (host, id) => stageOf(host, id).status

async function startOk(host, stages) {
  const out = await API.start(host, stages)
  const goal = host.goal()
  assert.ok(goal !== undefined, `start was refused: ${out}`)
  assert.equal(goal.stages.length, stages.length, `start was refused: ${out}`)
  return out
}

// Rule: one bot holds at most one active node at any moment (see §6).
function assertOneActivePerBot(host) {
  const held = new Map()
  for (const stage of host.goal().stages) {
    if (stage.status !== 'active' || stage.kind === 'gate') continue
    for (const task of stage.tasks ?? []) {
      assert.ok(!held.has(task.botId), `bot ${task.botId} holds two active nodes: ${held.get(task.botId)} and ${stage.id}`)
      held.set(task.botId, stage.id)
    }
  }
}

// ---------------------------------------------------------------------------
// ① Parallel branches never wait for each other.
// ---------------------------------------------------------------------------
test('① 并行分支不被串行阻塞：ready 由 needs 计算，两条链互不等待', async (t) => {
  const host = await open(t)
  await startOk(host, [
    node('S1-a', 'Writer'),
    node('S2-b', 'Tester', ['S1-a']),
    node('S3-c', 'Ops'),
    node('S4-d', 'Chief', ['S3-c']),
  ])
  // Only the two roots are active; no "stage 1 is current" single pointer.
  assert.deepEqual(activeIds(host), ['S1-a', 'S3-c'])
  assert.deepEqual(host.goal().stages.map(stage => stage.status), ['active', 'pending', 'active', 'pending'])

  // An unmet node cannot be passed, and the refusal names what it waits for.
  const early = await API.pass(host, 'S4-d')
  assert.match(early, /S3-c/, 'refusing a not-ready node must name the unmet need')

  // Branch 1 advances; branch 2 is untouched.
  await API.pass(host, 'S1-a')
  assert.deepEqual(activeIds(host), ['S2-b', 'S3-c'])
  assert.equal(statusOf(host, 'S2-b'), 'active')
  assert.equal(statusOf(host, 'S4-d'), 'pending')

  // Branch 1 finishes while branch 2 is still active: no serialisation.
  await API.pass(host, 'S2-b')
  assert.deepEqual(activeIds(host), ['S3-c'])
  assert.equal(statusOf(host, 'S4-d'), 'pending', 'S4-d must still wait for S3-c')
  assert.equal(statusOf(host, 'S1-a'), 'passed')
  assert.equal(statusOf(host, 'S2-b'), 'passed')

  await API.pass(host, 'S3-c')
  assert.deepEqual(activeIds(host), ['S4-d'])
  await API.pass(host, 'S4-d')
  assert.deepEqual(activeIds(host), [])
  assert.equal(host.goal().stages.every(stage => stage.status === 'passed'), true)
  assert.match(await API.complete(host), /Complete/)
})

// ---------------------------------------------------------------------------
// ② An unsigned gate really blocks: only a human decision passes it.
// ---------------------------------------------------------------------------
test('② gate 没签字真拦得住：agent 永不可 pass，只有人签才算过', async (t) => {
  const host = await open(t)
  writeFileSync(join(host.workDir, 'prd.md'), 'v1')
  await startOk(host, [
    node('S1-product', 'Writer'),
    node('S1-review', 'Tester', ['S1-product'], { kind: 'review', outputs: ['reviews/S1-testable.md'] }),
    gate('S1-gate', ['S1-product', 'S1-review'], { binds: ['prd.md'], rejectTargets: ['S1-product'] }),
    node('S2-build', 'Ops', ['S1-gate']),
  ])
  // needs unmet → not even open.
  const tooEarly = await API.pass(host, 'S1-gate')
  assert.match(tooEarly, /S1-product|S1-review/, 'gate refusal must name the unmet needs')
  assert.equal(statusOf(host, 'S1-gate'), 'pending')

  await API.pass(host, 'S1-product')
  await API.pass(host, 'S1-review')
  assert.equal(statusOf(host, 'S1-gate'), 'active')
  assert.equal(gateState(host, 'S1-gate'), 'open')

  // The agent cannot sign its own gate.
  const agentPass = await API.pass(host, 'S1-gate')
  assert.match(agentPass, /human|user|sign|approv/i, 'gate pass by an agent must be refused and say who can sign')
  assert.equal(statusOf(host, 'S1-gate'), 'active')
  assert.equal(gateState(host, 'S1-gate'), 'open')
  assert.deepEqual(activeIds(host), ['S1-gate'])
  assert.equal(statusOf(host, 'S2-build'), 'pending')

  // A reject target outside rejectTargets is refused and changes nothing.
  const badTarget = await API.reject(host, 'S1-gate', 'S2-build')
  assert.ok(badTarget.error !== undefined, 'reject must refuse a target outside rejectTargets')
  assert.equal(gateState(host, 'S1-gate'), 'open', 'a refused reject changes nothing')

  // A whitelisted reject is a real routing decision: it reopens the blamed node
  // and marks everything downstream of it stale.
  const reopened = await API.reject(host, 'S1-gate', 'S1-product')
  assert.equal(reopened.ok, true, JSON.stringify(reopened))
  assert.deepEqual(activeIds(host), ['S1-product'])
  assert.equal(gateState(host, 'S1-gate'), 'open')
  assert.equal(statusOf(host, 'S1-review'), 'stale')
  assert.equal(statusOf(host, 'S2-build'), 'pending')

  // Re-run, re-sign, and only then does the gate pass.
  await API.pass(host, 'S1-product')
  await API.pass(host, 'S1-review')
  assert.equal((await API.approve(host, 'S1-gate')).ok, true)
  assert.equal(gateState(host, 'S1-gate'), 'approved')
  assert.equal(stageOf(host, 'S1-gate').gate.by, 'user')
  assert.equal(typeof stageOf(host, 'S1-gate').gate.at, 'number')
  await API.pass(host, 'S1-gate')
  assert.equal(statusOf(host, 'S1-gate'), 'passed')
  assert.deepEqual(activeIds(host), ['S2-build'])
  assertOneActivePerBot(host)
})

// ---------------------------------------------------------------------------
// ③ A changed artifact invalidates the old signature (hash on the gate).
// ---------------------------------------------------------------------------
test('③a 工件没改：签字有效，gate 放行', async (t) => {
  const host = await open(t)
  const file = join(host.workDir, 'prd.md')
  writeFileSync(file, 'v1')
  await startOk(host, [
    node('S1-product', 'Writer'),
    gate('S1-gate', ['S1-product'], { binds: ['prd.md'] }),
    node('S2-build', 'Ops', ['S1-gate']),
  ])
  await API.pass(host, 'S1-product')
  assert.equal((await API.approve(host, 'S1-gate')).ok, true)
  assert.equal(stageOf(host, 'S1-gate').gate.artifactHash, sha256(file), 'a single bound artifact stores its sha256 on the gate')
  await API.pass(host, 'S1-gate')
  assert.equal(statusOf(host, 'S1-gate'), 'passed')
})

test('③b 工件改了：旧签字立刻失效，下游不许启动', async (t) => {
  const host = await open(t)
  const file = join(host.workDir, 'prd.md')
  writeFileSync(file, 'v1')
  await startOk(host, [
    node('S1-product', 'Writer'),
    gate('S1-gate', ['S1-product'], { binds: ['prd.md'] }),
    node('S2-build', 'Ops', ['S1-gate']),
  ])
  await API.pass(host, 'S1-product')
  await API.approve(host, 'S1-gate')

  // Someone edits the artifact after the signature.
  writeFileSync(file, 'v2 — scope crept')
  const blocked = await API.pass(host, 'S1-gate')
  assert.match(blocked, /artifact|hash|changed|stale|signature/i, 'the refusal must say the bound artifact no longer matches the signature')
  assert.equal(statusOf(host, 'S1-gate'), 'active', 'the gate stays unpassed')
  assert.equal(gateState(host, 'S1-gate'), 'open', 'a changed artifact re-opens the gate')
  assert.equal(statusOf(host, 'S2-build'), 'pending', 'downstream must not start on a stale signature')
  assert.deepEqual(activeIds(host), ['S1-gate'])

  // Re-signing the new content unblocks it.
  assert.equal((await API.approve(host, 'S1-gate')).ok, true)
  await API.pass(host, 'S1-gate')
  assert.equal(statusOf(host, 'S2-build'), 'active')
})

// ---------------------------------------------------------------------------
// ④ A gate survives a restart (state.json, not memory).
// ---------------------------------------------------------------------------
test('④ 重启后闸门还在：approved 的签字不丢，未签的仍然拦', async (t) => {
  const first = await open(t)
  writeFileSync(join(first.workDir, 'prd.md'), 'v1')
  await startOk(first, [
    node('S1-product', 'Writer'),
    gate('S1-gate', ['S1-product'], { binds: ['prd.md'] }),
  ])
  await API.pass(first, 'S1-product')
  assert.equal((await API.approve(first, 'S1-gate')).ok, true)
  const decided = stageOf(first, 'S1-gate').gate
  await first.close()

  const second = await open(t, first.home)
  const kept = stageOf(second, 'S1-gate').gate
  assert.deepEqual(
    { state: kept.state, by: kept.by, at: kept.at },
    { state: 'approved', by: 'user', at: decided.at },
    'the signed gate must survive a fresh runtime on the same home',
  )
  assert.match(JSON.stringify(kept), new RegExp(sha256(join(second.workDir, 'prd.md'))), 'the signed hash must survive too')
  await API.pass(second, 'S1-gate')
  assert.equal(statusOf(second, 'S1-gate'), 'passed')
  await API.complete(second)

  // An unsigned gate must still block after a restart.
  await API.clear(second)
  await startOk(second, [
    node('S1-product', 'Writer'),
    gate('S1-gate', ['S1-product'], { binds: ['prd.md'] }),
  ])
  await API.pass(second, 'S1-product')
  assert.equal(gateState(second, 'S1-gate'), 'open')
  await second.close()

  const third = await open(t, first.home)
  assert.equal(gateState(third, 'S1-gate'), 'open')
  assert.match(await API.pass(third, 'S1-gate'), /human|user|sign|approv/i)
  assert.equal(statusOf(third, 'S1-gate'), 'active')
  assert.equal((await API.approve(third, 'S1-gate')).ok, true)
  await API.pass(third, 'S1-gate')
  assert.equal(statusOf(third, 'S1-gate'), 'passed')
})

// ---------------------------------------------------------------------------
// ⑤ Stale propagates down the edges and stops at the unaffected branch.
// ---------------------------------------------------------------------------
test('⑤ stale 沿边传播到整条下游，旁支不受影响，重跑后能再通过', async (t) => {
  const host = await open(t)
  writeFileSync(join(host.workDir, 'prd.md'), 'v1')
  await startOk(host, [
    node('S1-a', 'Writer'),
    node('S2-b', 'Tester', ['S1-a']),
    gate('G1', ['S2-b'], { binds: ['prd.md'] }),
    node('S3-c', 'Ops', ['G1']),
    gate('G2', ['S3-c']),
    node('P-d', 'Chief'),
    node('P-e', 'Tester', ['P-d']),
  ])
  await API.pass(host, 'S1-a')
  await API.pass(host, 'S2-b')
  await API.approve(host, 'G1')
  await API.pass(host, 'G1')
  await API.pass(host, 'S3-c')
  await API.pass(host, 'P-d')
  await API.pass(host, 'P-e')
  assert.equal(gateState(host, 'G2'), 'open')
  assert.deepEqual(activeIds(host), ['G2'])

  // The user rejects the late gate and blames the very first node.
  const rejected = await API.reject(host, 'G2', 'S1-a')
  assert.equal(rejected.ok, true, JSON.stringify(rejected))
  const after = Object.fromEntries(host.goal().stages.map(stage => [stage.id, stage.status]))
  assert.deepEqual(
    { 'S1-a': after['S1-a'], 'S2-b': after['S2-b'], G1: after.G1, 'S3-c': after['S3-c'], G2: after.G2 },
    { 'S1-a': 'active', 'S2-b': 'stale', G1: 'stale', 'S3-c': 'stale', G2: 'stale' },
    'every node downstream of S1-a must be stale',
  )
  assert.deepEqual([after['P-d'], after['P-e']], ['passed', 'passed'], 'the unrelated branch must keep its passes')
  assert.deepEqual(activeIds(host), ['S1-a'])

  // Re-running the upstream chain brings the late gate back, and it needs a NEW signature.
  await API.pass(host, 'S1-a')
  await API.pass(host, 'S2-b')
  assert.equal(gateState(host, 'G1'), 'open', 'a stale gate reopens and needs a new signature')
  await API.approve(host, 'G1')
  await API.pass(host, 'G1')
  await API.pass(host, 'S3-c')
  assert.equal(gateState(host, 'G2'), 'open')
  await API.approve(host, 'G2')
  await API.pass(host, 'G2')
  assert.equal(host.goal().stages.filter(stage => stage.status !== 'passed').length, 0)
  await API.complete(host)
})

// ---------------------------------------------------------------------------
// ⑥ One bot, one active node — refused at start, never violated at runtime.
// ---------------------------------------------------------------------------
test('⑥ 一 Bot 一 active：同 owner 并行编排被拒，链式同 owner 仍可用', async (t) => {
  const host = await open(t)

  // Two roots for the same bot can be ready at once → the pipeline is refused.
  const bad = await API.start(host, [node('S1-x', 'Writer'), node('S1-y', 'Writer')])
  assert.match(bad, /Writer/)
  assert.match(bad, /S1-x/)
  assert.match(bad, /S1-y/)
  assert.match(bad, /active|one|single/i)
  assert.equal(host.goal(), undefined, 'a refused start must leave no goal behind')

  // A chain by the same bot is sequential, so it is legal.
  await startOk(host, [node('S1-x', 'Writer'), node('S2-y', 'Writer', ['S1-x'])])
  assert.deepEqual(activeIds(host), ['S1-x'])
  await API.pass(host, 'S1-x')
  assert.deepEqual(activeIds(host), ['S2-y'])

  await API.pass(host, 'S2-y')
  assert.equal(host.goal().stages.every(stage => stage.status === 'passed'), true)
  await API.complete(host)
  await API.clear(host)

  // Runtime invariant on a diamond with distinct owners: after A passes, B and C
  // become active together, but no bot ever holds two active nodes.
  await startOk(host, [
    node('D1', 'Writer'),
    node('D2', 'Tester', ['D1']),
    node('D3', 'Ops', ['D1']),
    node('D4', 'Chief', ['D2', 'D3']),
  ])
  assertOneActivePerBot(host)
  assert.deepEqual(activeIds(host), ['D1'])
  await API.pass(host, 'D1')
  assert.deepEqual(activeIds(host), ['D2', 'D3'], 'two different owners may work in parallel')
  assertOneActivePerBot(host)
  assert.equal(statusOf(host, 'D4'), 'pending', 'the join waits for both parents')
  await API.pass(host, 'D2')
  assert.deepEqual(activeIds(host), ['D3'])
  assert.equal(statusOf(host, 'D4'), 'pending')
  assertOneActivePerBot(host)
  await API.pass(host, 'D3')
  assert.deepEqual(activeIds(host), ['D4'])
  assertOneActivePerBot(host)
  await API.pass(host, 'D4')
  assert.deepEqual(activeIds(host), [])
  await API.complete(host)
})
