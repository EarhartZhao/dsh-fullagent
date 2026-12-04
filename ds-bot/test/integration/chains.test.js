// I1–I5 integration chains for M1: card → sign → hash invalidation → task event → restart.
// Uses a fake host (no DSH, no real sessions). RED until engine-adapter.js lands.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { parse as parseYaml } from '../../../tools/lib/yaml.mjs'
import { nodeStatus, world } from '../engine/harness.js'
import { createEngineAdapter } from '../../src/host/engine-adapter.js'
import { install as installEngineHost, validateEngineStart } from '../../src/host/engine-host.js'
import { createFakeHost, gate, pipeline, sha256, work, writeNodeMeta } from './fake-host.js'

const report = (w, nodeId) => w.attempt(() => w.core.report(w.snapshot(), {
  nodeId, taskId: w.taskIdOf(nodeId), kind: 'ready', evidence: `${nodeId} done`,
  artifacts: [{ path: `${nodeId}.md`, sha256: sha256(nodeId) }],
  checks: [{ id: 'artifact-exists', exitCode: 0 }],
}))

// M1 的这几条用 harness 的 tick 时钟建 journal，adapter 读真实时钟；门禁超时会让
// gate 看起来「已过期」。超时行为由 gates-m2.test.js 用统一时钟专门覆盖，这里关掉。
async function runToGate(t) {
  const def = pipeline([work('S0', 'pm'), gate('G1', ['S0']), work('S1', 'dev', ['G1'])])
  const w = await world(t, def)
  w.start()
  report(w, 'S0')
  w.attempt(() => w.core.activate(w.snapshot(), 'G1'))
  assert.equal(w.snapshot().gates.G1.state, 'open')
  const host = createFakeHost({ dir: w.dir })
  const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir: w.dir, gateTimeoutMs: 0 })
  return { def, w, host, adapter }
}

const cardOf = (view, gateId) => (view?.gates ?? view?.cards ?? []).find(card => card.gateId === gateId)

test('[I1] 引擎 → 门禁卡：ask、ifRejected、binds、hash 前 12 位都在卡片上', async (t) => {
  const { adapter } = await runToGate(t)
  const card = cardOf(adapter.view(), 'G1')
  assert.ok(card !== undefined, 'view() 必须给出门禁卡')
  assert.equal(card.gateId, 'G1')
  assert.equal(card.ask[0].q ?? card.ask[0].question, '范围对不对')
  assert.equal(card.ask[0].ifRejected, '退回去重做')
  assert.deepEqual(card.binds, ['S0.md'])
  assert.equal(card.hashPreview, sha256('S0').slice(0, 12))
  assert.deepEqual(card.bound.map(item => item.path), ['S0.md'])
  // M2 §4：签名前工件有没有变过，卡片自己要说得出来。
  assert.equal(card.changed, false, '刚打开的卡片 changed 为 false')
  assert.deepEqual(card.bound.map(item => item.changed), [false], 'bound 每项也要带 changed')
  adapter.dispose()
})

test('[I2] 用户签字 → 事件 → 门禁 passed，pump 派发下一节点', async (t) => {
  const { w, host, adapter } = await runToGate(t)
  const card = cardOf(adapter.view(), 'G1')
  await adapter.onGoalControl({ action: 'approve', gateId: 'G1', note: '范围可以', bound: card.bound })
  assert.equal(w.snapshot().gates.G1.state, 'signed')
  assert.equal(nodeStatus(w.snapshot(), 'G1'), 'passed')
  await adapter.pump()
  assert.equal(nodeStatus(w.snapshot(), 'S1'), 'active', 'pump 必须把 S1 派起来')
  assert.equal(host.tasks.length, 1, 'adapter 必须通过 rt.startTask 派单')
  assert.match(JSON.stringify(host.tasks[0]), /S1|dev/, '派单要带节点或角色信息')
  adapter.dispose()
})

test('[I3] 签字后工件被改：gate 回 open、下游 stale、只通知签字人', async (t) => {
  const { w, host, adapter } = await runToGate(t)
  const card = cardOf(adapter.view(), 'G1')
  await adapter.onGoalControl({ action: 'approve', gateId: 'G1', note: '范围可以', bound: card.bound })
  await adapter.pump()
  host.notifications.length = 0

  // 上游节点重新交了一版工件：adapter 在 task.completed 时算新 hash。
  writeNodeMeta(w.dir, 'S0', [{ path: 'S0.md', content: 'v2', sha256: sha256('v2') }])
  host.emitTask({ type: 'task.completed', botId: 'pm', taskId: w.snapshot().nodes.S0.taskId, sessionId: 's-0', status: 'done' })
  await adapter.pump()

  const events = w.known().map(entry => entry.kind)
  assert.ok(events.includes('gate.reopened'), '旧签字必须失效')
  assert.equal(w.snapshot().gates.G1.state, 'open')
  assert.equal(nodeStatus(w.snapshot(), 'S1'), 'stale', '下游必须 stale')
  assert.equal(host.notifications.length, 1, '只通知一次，不重复打扰')
  assert.match(JSON.stringify(host.notifications[0]), /G1|签字|变更|hash/i)
  // M2 §4：再 pump 一次也不能补发第二条（合批状态已经记下）。
  await adapter.pump()
  assert.equal(host.notifications.length, 1, '同一变更只通知一次')
  adapter.dispose()
})

test('[I4] task.completed → onTaskEvent → task.reported，引擎判过并开下一门', async (t) => {
  const def = pipeline([work('S0', 'pm'), gate('G1', ['S0'])])
  const w = await world(t, def)
  w.start()
  const host = createFakeHost({ dir: w.dir })
  const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir: w.dir, gateTimeoutMs: 0 })

  writeNodeMeta(w.dir, 'S0', [{ path: 'S0.md', content: 'v1', sha256: sha256('S0') }])
  host.emitTask({ type: 'task.completed', botId: 'pm', taskId: w.snapshot().nodes.S0.taskId, sessionId: 's-0', status: 'done' })
  await adapter.pump()

  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'passed')
  assert.ok(w.known().some(entry => entry.kind === 'task.reported'), '收报必须落成事件')
  assert.equal(w.snapshot().gates.G1.state, 'open', 'S0 通过后 G1 打开')
  adapter.dispose()
})

test('[I5] 重启恢复：dispose 后同一目录重建 adapter，状态与视图一致且不重复派单', async (t) => {
  const { def, w, adapter } = await runToGate(t)
  const card = cardOf(adapter.view(), 'G1')
  await adapter.onGoalControl({ action: 'approve', gateId: 'G1', note: '范围可以', bound: card.bound })
  await adapter.pump()
  const before = adapter.view()
  assert.equal(before.driven, true, '正在跑的 adapter 是本进程驱动的')
  const eventsBefore = w.known().length
  adapter.dispose()

  const host = createFakeHost({ dir: w.dir })
  const again = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir: w.dir, gateTimeoutMs: 0 })
  // `driven` is process-local: the restarted adapter has not dispatched anything yet.
  const { driven: drivenAfter, ...rest } = again.view()
  const { driven: drivenBefore, ...beforeRest } = before
  assert.equal(drivenBefore, true)
  assert.equal(drivenAfter, false, '新进程还没驱动过这个 run')
  assert.deepEqual(rest, beforeRest, '重启后视图（除 driven 外）必须与重启前一致')
  await again.pump()
  const { driven: drivenPumped, ...pumpedRest } = again.view()
  assert.deepEqual(pumpedRest, beforeRest, '重启再 pump 不得重复派单或改动状态')
  assert.equal(drivenPumped, false, 'pump 不派单就不该把 driven 点亮')
  assert.equal(w.known().length, eventsBefore, '没有新事实就不该写新事件')
  again.dispose()
})

// The three bugs that only a real DS Bot exposed. Each case builds the fake host in
// the shape that hides nothing: a Bot whose id is not its name, a groupSessionFor that
// answers {id, brief}, and a group that was just created (no sessions, no seen).
async function startRun(w, def, host) {
  const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir: w.dir, gateTimeoutMs: 0 })
  await adapter.start(def)
  return adapter
}

test('[R1] 派单按角色名找 Bot（findBot）：只按 id 查会落空', async (t) => {
  const def = pipeline([work('S0', '产品')])
  const w = await world(t, def)
  const host = createFakeHost({ dir: w.dir, bots: [{ id: 'bot-9', name: '产品' }] })
  const adapter = await startRun(w, def, host)

  assert.equal(host.rt.botOf('产品'), undefined, 'botOf 只认 id，这正是真 host 的行为')
  assert.equal(host.tasks.length, 1, '角色名必须由 findBot 解析成 Bot 才能派单')
  adapter.dispose()
})

test('[R2] groupSessionFor 返回 {id, brief}：派单必须传 id，不能把对象当会话 id', async (t) => {
  const def = pipeline([work('S0', 'pm')])
  const w = await world(t, def)
  const host = createFakeHost({ dir: w.dir })
  const adapter = await startRun(w, def, host)

  assert.equal(host.tasks.length, 1)
  assert.equal(typeof host.tasks[0].from, 'string', 'fromSessionId 必须是字符串')
  assert.equal(host.tasks[0].from, 'session-room-1-bot-pm', '要的是 groupSessionFor 的 id 字段')
  adapter.dispose()
})

test('[R3] 新建的群没有 sessions / seen：第一次派单不能崩', async (t) => {
  const def = pipeline([work('S0', 'pm')])
  const w = await world(t, def)
  const host = createFakeHost({ dir: w.dir })
  assert.equal(host.room.sessions, undefined, '夹具必须是新建群的形状')
  assert.equal(host.room.seen, undefined, '夹具必须是新建群的形状')

  const adapter = await startRun(w, def, host)
  assert.equal(host.tasks.length, 1, '空 seen 不能让第一次派单抛 TypeError')
  assert.deepEqual(host.room.seen, {}, 'groups.js 自己补 seen，adapter 不该假设它存在')
  adapter.dispose()
})

test('[R4] engine-start 的 dir 必须落在房间文件夹内', async (t) => {
  const room = { id: 'room-1', name: 'SDLC', workDir: mkdtempSync(join(tmpdir(), 'engine-room-')) }
  t.after(() => rmSync(room.workDir, { recursive: true, force: true, maxRetries: 5 }))
  const rt = {
    home: mkdtempSync(join(tmpdir(), 'engine-home-')), state: { rooms: { 'room-1': room } },
    roomOf: id => (id === room.id ? room : undefined), warn() {},
  }
  t.after(() => rmSync(rt.home, { recursive: true, force: true, maxRetries: 5 }))
  installEngineHost(rt)

  assert.throws(() => rt.openEngine('room-1', { dir: '/etc' }), /folder|inside|dir|文件夹/i, '房间外的 dir 必须拒绝')
  assert.throws(() => rt.openEngine('room-1', { dir: join(room.workDir, '..', 'outside') }), /folder|inside|dir|文件夹/i, '用 .. 逃出房间也必须拒绝')
  assert.equal(rt.engines.size, 0, '被拒时不得建出一半的 adapter')

  // 房间内的目录照常可用，否则正常启动也会被挡住。
  const engine = rt.openEngine('room-1', { dir: join(room.workDir, '.dsh', 'engine', 'run-1') })
  assert.ok(engine !== undefined)
  engine.dispose()

  // 同一个入口还带着定义：入口校验必须一起挡住过大的图和非法的 DoD 命令。
  assert.match(String(validateEngineStart(room, { pipeline: { nodes: Array.from({ length: 201 }, (_, i) => ({ id: `N${i}` })) } })), /limit|200/)
  const shell = { pipeline: { nodes: [{ id: 'S0' }], dodRegistry: { bad: { cmd: 'node tools/x.mjs; rm -rf /' } } } }
  assert.match(String(validateEngineStart(room, shell)), /tools\//)
  assert.equal(validateEngineStart(room, { pipeline: { nodes: [{ id: 'S0' }], dodRegistry: { ok: { cmd: 'node tools/x.mjs {artifact}' } } } }), undefined)
})

// §10.2 backoff. A dispatch failure is not a dead node: 30s / 2min / 10min, then it
// blocks. The clock is injected so the waits cost nothing and the delays themselves
// are asserted, not just the eventual outcome.
function fakeTimers(start = 0) {
  let t = start
  let seq = 0
  const queue = []
  const delays = []
  const setTimer = (fn, ms) => {
    const timer = { id: ++seq, fn, at: t + ms, cancelled: false }
    delays.push(ms)
    queue.push(timer)
    return timer
  }
  const clearTimer = timer => { if (timer !== null && timer !== undefined) timer.cancelled = true }
  // Moves the clock and fires every timer that comes due, earliest first, the way a
  // real event loop would. A fired timer wakes the pump; the caller awaits `pump()`.
  const advance = (ms) => {
    const target = t + ms
    for (;;) {
      const due = queue.filter(timer => !timer.cancelled && timer.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)
      if (due.length === 0) break
      for (const timer of due) {
        timer.cancelled = true
        t = timer.at
        timer.fn()
      }
    }
    t = target
  }
  return { delays, now: () => t, setTimer, clearTimer, advance, at: () => t }
}

const retryHost = (host, clock, attempts) => {
  host.rt.startTask = async (_from, options = {}) => {
    attempts.calls.push({ at: clock.at(), title: options.title })
    if (attempts.remaining === 0) return { id: 'rt-task-1', sessionId: 'session-room-1-bot-pm' }
    attempts.remaining -= 1
    throw new Error(attempts.reason ?? 'gateway 503: no available channel')
  }
}

test('[R5] 派单 503 按 30s / 2min 退避，成功即停', async (t) => {
  const def = pipeline([work('S0', 'pm')])
  const w = await world(t, def)
  const host = createFakeHost({ dir: w.dir })
  const clock = fakeTimers()
  const attempts = { calls: [], remaining: 2 }
  retryHost(host, clock, attempts)

  const adapter = createEngineAdapter({
    rt: host.rt, room: host.room, pipeline: def, dir: w.dir,
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  })
  await adapter.start(def)

  assert.equal(attempts.calls.length, 1)
  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'active', '一次失败不能立刻 blocked')
  assert.deepEqual(clock.delays, [30_000], '第一次失败排 30s')

  clock.advance(30_000)
  await adapter.pump()
  assert.equal(attempts.calls.length, 2)
  assert.deepEqual(clock.delays, [30_000, 120_000], '第二次失败排 2min')

  clock.advance(120_000)
  await adapter.pump()
  assert.equal(attempts.calls.length, 3, '第三次成功')
  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'active', '派出去之后节点保持 active 等工作')
  assert.deepEqual(clock.delays, [30_000, 120_000], '成功之后不再排定时器')
  adapter.dispose()
})

test('[R6] 一直失败：4 次派单后 blocked，之后不再排定时器', async (t) => {
  const def = pipeline([work('S0', 'pm')])
  const w = await world(t, def)
  const host = createFakeHost({ dir: w.dir })
  const clock = fakeTimers()
  const attempts = { calls: [], remaining: Number.MAX_SAFE_INTEGER }
  retryHost(host, clock, attempts)

  const adapter = createEngineAdapter({
    rt: host.rt, room: host.room, pipeline: def, dir: w.dir,
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  })
  await adapter.start(def)
  for (const wait of [30_000, 120_000, 600_000]) {
    clock.advance(wait)
    await adapter.pump()
  }

  assert.equal(attempts.calls.length, 4, '首次 + 三次重试')
  assert.deepEqual(attempts.calls.map(call => call.at), [0, 30_000, 150_000, 750_000], '重试从失败点重新计时')
  assert.deepEqual(clock.delays, [30_000, 120_000, 600_000])
  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'blocked', '三次重试都失败才 blocked')

  clock.advance(3_600_000)
  await adapter.pump()
  assert.equal(attempts.calls.length, 4, 'blocked 之后不能再派')
  assert.deepEqual(clock.delays, [30_000, 120_000, 600_000], 'blocked 之后不再排定时器')
  adapter.dispose()
})

test('[R7] 永久错误（unknown agent）只派一次就 blocked，不空等退避', async (t) => {
  const def = pipeline([work('S0', 'pm')])
  const w = await world(t, def)
  const host = createFakeHost({ dir: w.dir })
  const clock = fakeTimers()
  const attempts = { calls: [], remaining: 99, reason: 'unknown agent "pm": no Bot on the team answers to it' }
  retryHost(host, clock, attempts)

  const adapter = createEngineAdapter({
    rt: host.rt, room: host.room, pipeline: def, dir: w.dir,
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  })
  await adapter.start(def)

  assert.equal(attempts.calls.length, 1, '永久错误重试也不会成功')
  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'blocked')
  assert.deepEqual(clock.delays, [], '永久错误不排退避定时器')
  adapter.dispose()
})

test('[R8] 重启后按 retries.json 的原 deadline 继续，过期立即重试', async (t) => {
  const def = pipeline([work('S0', 'pm')])
  const w = await world(t, def)
  const first = createFakeHost({ dir: w.dir })
  const clock = fakeTimers()
  const attempts = { calls: [], remaining: 1 }
  retryHost(first, clock, attempts)
  const firstAdapter = createEngineAdapter({
    rt: first.rt, room: first.room, pipeline: def, dir: w.dir,
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  })
  await firstAdapter.start(def)
  assert.equal(attempts.calls.length, 1)
  firstAdapter.dispose()

  const saved = JSON.parse(readFileSync(join(w.dir, 'retries.json'), 'utf8'))
  const [taskId] = Object.keys(saved)
  assert.equal(saved[taskId].nextAt, 30_000, '未到期的 deadline 要落盘')
  assert.equal(saved[taskId].count, 1)

  // 重启时已经过了原 deadline：不等新的 30s，直接重试。
  clock.advance(45_000)
  const again = createFakeHost({ dir: w.dir })
  retryHost(again, clock, attempts)
  const secondAdapter = createEngineAdapter({
    rt: again.rt, room: again.room, pipeline: def, dir: w.dir,
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  })
  await secondAdapter.pump()
  assert.equal(attempts.calls.length, 2, '过期后第一次 pump 就要重试')
  assert.equal(attempts.calls[1].at, 45_000)
  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'active')
  secondAdapter.dispose()
})

// The one integration case that must NOT use the fake runner: it proves the adapter's
// DoD path still matches the real tools/*.mjs signature. Fixture copied from
// tools/selftest.mjs so the two cannot drift apart silently.
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const GOOD_BRIEF = `# Brief\n\n## 目标\n让用户能查看订单。\n\n## 成功指标\n订单页可用率 99.9%。\n\n## 非目标\n不做订单导出。\n`

test('[I4] 不注入 runCheck：真实 check-brief.mjs 判 S0，合规过、缺非目标不过', async (t) => {
  const def = parseYaml(readFileSync(join(REPO_ROOT, '.dsh/pipeline/product-full.yaml'), 'utf8'))
  const s0 = def.nodes.find(node => node.id === 'S0-intake')
  assert.ok(s0.dod.machine.includes('check-brief'), 'product-full.yaml 的 S0 必须仍然挂真实 check-brief')

  const runCase = async (content) => {
    const w = await world(t, def)
    w.start()
    const host = createFakeHost({ dir: w.dir, runCheck: false })
    const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir: w.dir, root: REPO_ROOT, gateTimeoutMs: 0 })
    writeNodeMeta(w.dir, 'S0-intake', [{ path: 'brief.md', content, sha256: sha256(content) }])
    await host.emitTask({
      type: 'task.completed', botId: 'pm', sessionId: 's0', status: 'done',
      taskId: w.snapshot().nodes['S0-intake'].taskId,
    })
    await adapter.pump()
    return { w, host, adapter }
  }

  const good = await runCase(GOOD_BRIEF)
  assert.equal(nodeStatus(good.w.snapshot(), 'S0-intake'), 'passed', '合规 brief 必须由真实脚本判过')
  good.adapter.dispose()

  // 行内写法是 agent 最可能用的格式，S0 第一天就会被它误拒，必须一起守住。
  const inline = await runCase('目标：让用户能查看订单。\n成功指标：订单页可用率 99.9%。\n非目标：不做订单导出。\n')
  assert.equal(nodeStatus(inline.w.snapshot(), 'S0-intake'), 'passed', '行内 brief 也必须能过')
  inline.adapter.dispose()

  const bad = await runCase(GOOD_BRIEF.replace('\n## 非目标\n不做订单导出。\n', '\n'))
  assert.notEqual(nodeStatus(bad.w.snapshot(), 'S0-intake'), 'passed', '缺非目标的 brief 必须不过')
  assert.equal(nodeStatus(bad.w.snapshot(), 'S0-intake'), 'blocked', '失败要停在 blocked，不能假装完成')
  assert.ok(bad.w.known().some(entry => entry.kind === 'task.reported' && entry.reportKind === 'failed'), '失败必须留痕')
  assert.match(JSON.stringify(bad.host.notifications), /S0-intake|DoDNotMet|brief/, '人要看到为什么没过')
  bad.adapter.dispose()
})

// [I6] 一个节点一次交 PRD、验收、scope 三件套时，{artifact} 检查只该判它自己那份工件。
// 引擎原先把每条 {artifact} 检查对每个输出各跑一遍：prd.md 被 check-acceptance 判成
// 「无法判定」、acceptance.yaml 被 check-scope 判成缺「非目标」段，S1 的 DoD 恒失败、
// G1 永远开不出来。注册表条目的 artifact: 字段把它钉到唯一那份工件。
const S1_PRD = '# PRD\n\n| 项 | 内容 |\n| --- | --- |\n| 版本 | v0.1 |\n\n## 目标\n让多人协作编辑文档。\n'
const S1_ACCEPTANCE = '# 验收\n\nacceptance:\n  - id: AC-01\n    given: 一个匿名浏览器\n    when: 打开链接\n    then: 2 秒内可编辑\n'
const S1_SCOPE = '# 范围\n\n## 非目标\n- 不做白板画布。\n- 不做账号体系。\n'

const multiOutputDef = (pinned) => ({
  pipeline: 'multi-output', version: 1, policyVersion: 1,
  quota: { tasksPerAgent: 20, workersPerTask: 4, depth: 3, globalRunning: 8 },
  dodRegistry: {
    'check-acceptance': {
      cmd: 'node tools/check-acceptance.mjs {artifact}', expectExit: 0, timeoutMs: 60000, onFail: '验收不合格',
      ...(pinned ? { artifact: 'acceptance.yaml' } : {}),
    },
    'check-scope': {
      cmd: 'node tools/check-scope.mjs {artifact}', expectExit: 0, timeoutMs: 60000, onFail: 'scope 不合格',
      ...(pinned ? { artifact: 'scope.md' } : {}),
    },
  },
  nodes: [{
    id: 'S1-product', owner: 'pm', kind: 'work', needs: [],
    outputs: ['prd.md', 'acceptance.yaml', 'scope.md'],
    dod: { machine: ['check-acceptance', 'check-scope'], forbidden: [] },
  }],
})

test('[I6] 多输出节点：artifact 把 {artifact} 检查钉到自己的工件，S1 才判得过', async (t) => {
  const runCase = async (pinned) => {
    const def = multiOutputDef(pinned)
    const w = await world(t, def)
    w.start()
    const host = createFakeHost({ dir: w.dir, runCheck: false })
    const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir: w.dir, root: REPO_ROOT, gateTimeoutMs: 0 })
    writeNodeMeta(w.dir, 'S1-product', [
      { path: 'prd.md', content: S1_PRD, sha256: sha256(S1_PRD) },
      { path: 'acceptance.yaml', content: S1_ACCEPTANCE, sha256: sha256(S1_ACCEPTANCE) },
      { path: 'scope.md', content: S1_SCOPE, sha256: sha256(S1_SCOPE) },
    ])
    await host.emitTask({
      type: 'task.completed', botId: 'pm', sessionId: 's1', status: 'done',
      taskId: w.snapshot().nodes['S1-product'].taskId,
    })
    await adapter.pump()
    return { w, host, adapter }
  }

  const pinned = await runCase(true)
  assert.equal(nodeStatus(pinned.w.snapshot(), 'S1-product'), 'passed', '钉住工件后三件套必须判过')
  pinned.adapter.dispose()

  const loose = await runCase(false)
  assert.equal(nodeStatus(loose.w.snapshot(), 'S1-product'), 'blocked', '不钉工件时 prd.md 会被验收检查误判，节点必须停在 blocked')
  assert.match(JSON.stringify(loose.host.notifications), /DoDNotMet|check-acceptance/, '人要看到是哪条检查没过')
  loose.adapter.dispose()
})
