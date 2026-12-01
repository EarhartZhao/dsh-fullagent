// M2 integration: I6 revoke a signature, I7 gate timeout reminder, I8 pre-signature
// artifact change. Same fake host as M1 (faithful to the real host's shapes), plus an
// injected clock so the 6h timeout costs nothing.
//
// Contract: docs/pipeline/M2-PLAN.md §2–§4. Undo is an appended `gate.reopened` with
// reason 'revoked'; nothing is deleted, and the run is rebuilt from the same log.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { nodeStatus, world } from '../engine/harness.js'
import { createEngineAdapter } from '../../src/host/engine-adapter.js'
import { install as installEngineHost, validateEnginePaths } from '../../src/host/engine-host.js'
import { createJournal } from '../../src/host/engine/journal.js'
import { createFakeHost, gate, pipeline, sha256, work, writeNodeMeta } from './fake-host.js'

const HOUR = 3_600_000

// Same fake clock as chains.test.js: firing a due timer wakes the pump, and the caller
// awaits pump() to let the step settle.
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

const DEF = () => pipeline([
  work('S0', 'pm'),
  gate('G1', ['S0']),
  work('S1', 'dev', ['G1']),
  work('S2', 'dev', ['S1']),
])

// Builds a run whose gate G1 is open and whose adapter is the one driving it.
// S0 reports through a task event, so the DoD path and the artifact hash are real.
//
// The adapter creates the journal before world() does, so the journal, the events and
// the adapter's `now` share one clock. A harness-built journal ticks 0,1,2… while the
// adapter reads the wall clock, and the gate would look six hours overdue at once.
async function openGate(t, { adapterOptions = {}, def = DEF() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'm2-gate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const host = createFakeHost({ dir })
  const adapter = createEngineAdapter({
    rt: host.rt, room: host.room, pipeline: def, dir, ...adapterOptions,
  })
  const w = await world(t, def, { dir })
  await adapter.start(def)
  writeNodeMeta(w.dir, 'S0', [{ path: 'S0.md', content: 'v1', sha256: sha256('v1') }])
  await host.emitTask({
    type: 'task.completed', botId: 'bot-pm', sessionId: 'session-room-1-bot-pm', status: 'done',
    taskId: w.snapshot().nodes.S0.taskId,
  })
  await adapter.pump()
  assert.equal(w.snapshot().gates.G1.state, 'open', 'S0 通过后 G1 必须打开')
  return { def, w, host, adapter }
}

const cardOf = (view, gateId) => (view?.cards ?? view?.gates ?? []).find(card => card.gateId === gateId)
const sign = async (adapter, gateId, note = '范围可以') => {
  const card = cardOf(adapter.view(), gateId)
  await adapter.onGoalControl({ action: 'approve', gateId, note, bound: card.bound })
  await adapter.pump()
  return card
}

test('[I6] 撤销签字：gate.reopened{reason:revoked}、gate 回 open、下游 stale、只通知一次', async (t) => {
  const { w, host, adapter } = await openGate(t)
  await sign(adapter, 'G1')
  assert.equal(nodeStatus(w.snapshot(), 'G1'), 'passed')
  assert.equal(nodeStatus(w.snapshot(), 'S1'), 'active', '签完 S1 要起来')
  const signedBefore = w.known().filter(entry => entry.kind === 'gate.signed')
  assert.equal(signedBefore.length, 1)
  host.notifications.length = 0

  await adapter.onGoalControl({ action: 'revoke', gateId: 'G1', note: '设计看错了' })

  // 撤销当下：gate 节点被 stale，事件只追加。
  const reopened = w.known().filter(entry => entry.kind === 'gate.reopened')
  assert.ok(reopened.length >= 1, '撤销必须追加 gate.reopened')
  assert.equal(reopened.at(-1).reason, 'revoked')
  assert.equal(reopened.at(-1).note, '设计看错了')
  assert.equal(w.snapshot().gates.G1.state, 'open', 'gate 回 open')
  assert.equal(w.snapshot().gates.G1.decision, null, 'decision 置空')
  assert.equal(nodeStatus(w.snapshot(), 'G1'), 'stale', 'gate 节点自身 stale')
  assert.equal(nodeStatus(w.snapshot(), 'S1'), 'stale')
  assert.equal(nodeStatus(w.snapshot(), 'S2'), 'stale')

  assert.equal(host.notifications.length, 1, '撤销只通知一次，不逐节点刷屏')
  assert.match(JSON.stringify(host.notifications[0]), /G1/)
  assert.match(JSON.stringify(host.notifications[0]), /3/, '通知要带被 stale 的节点数')

  // pump 之后 gate 重新打开等待新决定；被 stale 的下游不会自己起。
  await adapter.pump()
  assert.equal(w.snapshot().gates.G1.state, 'open', '撤销后重新等签字')
  assert.equal(nodeStatus(w.snapshot(), 'G1'), 'active')
  assert.equal(nodeStatus(w.snapshot(), 'S1'), 'stale', '未重签前下游不许继续')

  // 事件只追加：历史签字还在，replay 也一致。
  assert.equal(w.known().filter(entry => entry.kind === 'gate.signed').length, 1, '历史签字事件不删除')
  assert.deepEqual(w.replay(), w.snapshot(), '撤销后 replay 必须与快照一致')
  adapter.dispose()
})

test('[I6] 反面：撤一个没签的 gate 抛 IllegalTransition，状态与事件都不动', async (t) => {
  const { w, adapter } = await openGate(t)
  const before = w.known().length
  const gateBefore = JSON.stringify(w.snapshot().gates.G1)

  await assert.rejects(
    () => adapter.onGoalControl({ action: 'revoke', gateId: 'G1', note: '设计看错了' }),
    (error) => error?.code === 'IllegalTransition',
  )
  assert.equal(w.known().length, before, '被拒的撤销不得写事件')
  assert.equal(JSON.stringify(w.snapshot().gates.G1), gateBefore)
  adapter.dispose()
})

test('[I6] 反面：撤销必须给具体原因，空 note 和「再改改」都拒收', async (t) => {
  const { w, adapter } = await openGate(t)
  await sign(adapter, 'G1')

  for (const note of ['', '   ', '再改改', '不行']) {
    await assert.rejects(
      () => adapter.onGoalControl({ action: 'revoke', gateId: 'G1', note }),
      (error) => error?.code === 'IllegalTransition',
      `note "${note}" 必须被拒`,
    )
  }
  assert.equal(w.snapshot().gates.G1.state, 'signed', '被拒的撤销不能动状态')
  adapter.dispose()
})

test('[I7] 门禁超时：到点恰好一条提醒，含 gateId / 等待时长 / ask 条数 / 被挡节点数', async (t) => {
  const clock = fakeTimers()
  const { w, host, adapter } = await openGate(t, {
    adapterOptions: { gateTimeoutMs: HOUR, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer },
  })
  assert.deepEqual(clock.delays, [HOUR], 'gate.opened 后要排 6h（这里注入 1h）')
  host.notifications.length = 0

  clock.advance(HOUR)
  await adapter.pump()
  assert.equal(host.notifications.length, 1, '到点恰好一条提醒')
  const text = JSON.stringify(host.notifications[0])
  assert.match(text, /G1/, '要带 gateId')
  assert.match(text, /1\.0 小时|1 小时|60/, '要带已等多久')
  assert.match(text, /1/, '要带 ask 条数（夹具 1 条）')
  assert.match(text, /2/, '要带被挡节点数（S1、S2 两个）')

  clock.advance(2 * HOUR)
  await adapter.pump()
  assert.equal(host.notifications.length, 1, '同一 gate 不重复提醒')
  assert.equal(w.snapshot().gates.G1.state, 'open')
  adapter.dispose()
})

test('[I7] 签掉之后不再提醒；gateTimeoutMs 为 0 时根本不排 timer', async (t) => {
  const clock = fakeTimers()
  const signed = await openGate(t, {
    adapterOptions: { gateTimeoutMs: HOUR, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer },
  })
  await sign(signed.adapter, 'G1')
  signed.host.notifications.length = 0
  clock.advance(3 * HOUR)
  await signed.adapter.pump()
  assert.equal(signed.host.notifications.length, 0, '签完之后到点不许再提醒')
  signed.adapter.dispose()

  const off = fakeTimers()
  const disabled = await openGate(t, {
    adapterOptions: { gateTimeoutMs: 0, now: off.now, setTimer: off.setTimer, clearTimer: off.clearTimer },
  })
  assert.deepEqual(off.delays, [], 'gateTimeoutMs: 0 表示关闭，不排 timer')
  disabled.host.notifications.length = 0
  off.advance(24 * HOUR)
  await disabled.adapter.pump()
  assert.equal(disabled.host.notifications.length, 0)
  disabled.adapter.dispose()
})

test('[I7] 默认超时是 6h（不传 gateTimeoutMs 也要排）', async (t) => {
  const clock = fakeTimers()
  const { host, adapter } = await openGate(t, {
    adapterOptions: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer },
  })
  assert.deepEqual(clock.delays, [6 * HOUR], '默认 6h')
  host.notifications.length = 0
  clock.advance(6 * HOUR)
  await adapter.pump()
  assert.equal(host.notifications.length, 1)
  adapter.dispose()
})

test('[I8] 签之前工件被改：卡片 changed、文案提示、连续三次只通知一条', async (t) => {
  const { w, host, adapter } = await openGate(t)
  assert.equal(cardOf(adapter.view(), 'G1').changed, false, '没变过时 changed 为 false')
  host.notifications.length = 0

  // S0 重交一版：task.completed 是 hash 的唯一计算点。
  const change = async (content) => {
    writeNodeMeta(w.dir, 'S0', [{ path: 'S0.md', content, sha256: sha256(content) }])
    await host.emitTask({
      type: 'task.completed', botId: 'bot-pm', sessionId: 'session-room-1-bot-pm', status: 'done',
      taskId: w.snapshot().nodes.S0.taskId,
    })
    await adapter.pump()
  }
  await change('v2')

  const card = cardOf(adapter.view(), 'G1')
  assert.equal(card.changed, true, '基线是 gate.opened 的 baseline')
  assert.equal(card.bound[0].path, 'S0.md')
  assert.equal(card.bound[0].changed, true)
  assert.equal(card.bound[0].sha256, sha256('v2'), 'bound 给的是当前 hash，不是基线')
  assert.equal(host.notifications.length, 1, '第一次变更通知一条')
  assert.match(JSON.stringify(host.notifications[0]), /工件已变更，请重新确认/)

  // 连续再改两次：合批，不再弹。
  await change('v3')
  await change('v4')
  assert.equal(host.notifications.length, 1, '同一 gate 多次变更只通知一条')
  assert.equal(cardOf(adapter.view(), 'G1').bound[0].sha256, sha256('v4'))

  // 用户仍然可以签，签的是当前 hash。
  await adapter.onGoalControl({ action: 'approve', gateId: 'G1', bound: cardOf(adapter.view(), 'G1').bound })
  await adapter.pump()
  assert.equal(nodeStatus(w.snapshot(), 'G1'), 'passed', '变更后仍可签，签当前 hash')
  assert.equal(w.snapshot().artifacts['S0.md'].sha256, sha256('v4'))
  adapter.dispose()
})

test('[I8] 已签 gate 的工件变更：reopen + 下游 stale + 恰好一条通知', async (t) => {
  const { w, host, adapter } = await openGate(t)
  await sign(adapter, 'G1')
  host.notifications.length = 0

  writeNodeMeta(w.dir, 'S0', [{ path: 'S0.md', content: 'v2', sha256: sha256('v2') }])
  await host.emitTask({
    type: 'task.completed', botId: 'bot-pm', sessionId: 'session-room-1-bot-pm', status: 'done',
    taskId: w.snapshot().nodes.S0.taskId,
  })
  await adapter.pump()

  assert.equal(w.snapshot().gates.G1.state, 'open')
  assert.equal(nodeStatus(w.snapshot(), 'S1'), 'stale')
  assert.equal(host.notifications.length, 1, '已签变更也恰好一条，M1 只断言了 reopen')
  adapter.dispose()
})

// R9：被上游波及的 gate 不是「等你签」。G1 签过 → G2 打开 → 撤销 G1：G2 先等上游，
// 面板上 human 只能剩 G1 一个。真机上这里显示过「2 个待签」。
test('[R9] 撤销 G1 后，下游 G2 不能被面板算成「等你签」', async (t) => {
  const def = pipeline([
    work('S0', 'pm'),
    gate('G1', ['S0']),
    gate('G2', ['G1']),
    work('S1', 'dev', ['G2']),
  ])
  const { w, adapter } = await openGate(t, { def })
  await sign(adapter, 'G1')
  assert.equal(w.snapshot().gates.G2.state, 'open', '签完 G1，G2 打开等签')

  await adapter.onGoalControl({ action: 'revoke', gateId: 'G1', note: '设计看错了' })
  await adapter.pump()

  const view = adapter.view()
  assert.equal(view.gates.find(card => card.gateId === 'G2').state, 'closed', '下游 gate 回 closed，不是 open')
  assert.equal(view.panel.head.human, 1, '只有 G1 在等人')
  const human = view.panel.groups.find(group => group.id === 'human')
  assert.deepEqual(human.items.map(item => item.nodeId), ['G1'], 'G2 不在 human 组')
  const upstream = view.panel.groups.find(group => group.id === 'upstream')
  assert.ok(upstream.items.some(item => item.nodeId === 'G2'), 'G2 落在 upstream 组')
  adapter.dispose()
})

// R10：DS Bot 的 local-agents 也往 rt 上挂 engineOf（语义是「模型用哪个 CLI 引擎」），
// 且它后 install。两个 Bots 共用一个名字时，面板按钮拿到的是字符串。
test('[R10] engineOf 命名冲突：pipelineEngineOf 才是 adapter，engineOf 留给模型引擎', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'm2-engineof-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const room = { id: 'room-1', name: 'SDLC', workDir: dir }
  const rt = {
    home: dir,
    // local-agents 的形状：同一个名字，返回的是模型引擎名，不是 adapter。
    engineOf: () => 'deepseek',
    state: { rooms: { 'room-1': room } },
    roomOf: id => (id === 'room-1' ? room : undefined),
    save: async () => {},
    warn() {},
  }
  installEngineHost(rt)
  assert.equal(rt.engineOf('room-1'), 'deepseek', 'engineOf 必须仍归模型引擎')

  const engine = rt.openEngine('room-1', { dir: join(dir, '.dsh', 'engine', 'room-1') })
  assert.equal(rt.pipelineEngineOf('room-1'), engine, '面板入口要拿到同一个 adapter')
  assert.equal(typeof rt.pipelineEngineOf('room-1')?.onGoalControl, 'function', '不能是字符串')
  assert.equal(typeof rt.engineOf('room-1'), 'string', '模型引擎的语义没被顶掉')
  engine.dispose()
})

// R11：引擎在真 host 里由 openEngine 建出来，不传 gateTimeoutMs 时必须用 adapter 的
// 6h 默认。真机上这里曾传 `?? 0`，超时提醒从来没响过，而测试都直接构造 adapter 所以全绿。
test('[R11] 走 openEngine 的默认超时真的是 6h（真机曾被 ?? 0 关死）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'm2-default-timeout-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const def = DEF()
  const host = createFakeHost({ dir })
  installEngineHost(host.rt)
  const runDir = join(dir, '.dsh', 'engine', 'run-1')

  // 先跑起来把 G1 打开（走 openEngine，不传 gateTimeoutMs，默认值必须生效）。
  const first = host.rt.openEngine('room-1', { dir: runDir, pipeline: def })
  await first.start(def)
  const s0 = first.view().nodes.find(node => node.id === 'S0')
  writeNodeMeta(runDir, 'S0', [{ path: 'S0.md', content: 'v1', sha256: sha256('v1') }])
  await host.emitTask({ type: 'task.completed', botId: 'bot-pm', sessionId: 'session-room-1-bot-pm', status: 'done', taskId: s0.taskId })
  await first.pump()
  assert.equal(first.view().gates.find(card => card.gateId === 'G1').state, 'open', 'S0 过闸后 G1 打开')
  host.rt.closeEngine('room-1')
  host.notifications.length = 0

  // 重启是绕过“本次打开时排的 deadline”的唯一干净办法：新 adapter 只能从 openedAt
  // 重推，这也正是真 host 里重启后的路径。
  const journal = createJournal({ dir: runDir })
  const reopenAt = at => journal.commit(() => [{
    kind: 'gate.opened', gateId: 'G1', ask: [], binds: ['S0.md'], baseline: [], at,
  }])

  // 5h59m：还没到 6h，不许提醒。默认值若被 ?? 0 关死，这里会漏；若默认更短，这里会提前。
  reopenAt(Date.now() - (6 * HOUR - 60_000))
  const early = host.rt.openEngine('room-1', { dir: runDir })
  await early.pump()
  assert.equal(host.notifications.length, 0, '不到 6h 不许提醒')
  host.rt.closeEngine('room-1')

  // 过了 6h：恰好一条。
  reopenAt(Date.now() - (6 * HOUR + 60_000))
  const late = host.rt.openEngine('room-1', { dir: runDir })
  await late.pump()
  assert.equal(host.notifications.length, 1, '默认 6h 到点必须提醒')
  assert.match(JSON.stringify(host.notifications[0]), /G1/)
  await late.pump()
  assert.equal(host.notifications.length, 1, '只提醒一次')
  host.rt.closeEngine('room-1')
})

// 真机 M3a 抓到的：没有文件夹的群，run 会落到 DSH 数据目录里，startTask 直接拒绝，
// 派单退避三次白等 12 分钟。入口就该拒绝，恢复时也该跳过这种群。
test('[R12] 没有文件夹的群起不了引擎：openEngine 拒绝，recover 跳过', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'm2-nofolder-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const room = { id: 'room-x', name: 'NoFolder', engine: { runId: 'r1' } }
  const rt = {
    home,
    state: { rooms: { 'room-x': room } },
    roomOf: id => (id === 'room-x' ? room : undefined),
    save: async () => {},
    warn() {},
  }
  installEngineHost(rt)

  assert.match(String(validateEnginePaths(room)), /folder/i, '判据在 validateEnginePaths 里，channel 不另写一份')
  assert.throws(
    () => rt.openEngine('room-x'),
    error => error?.code === 'bot/refused' && /folder/i.test(error.message),
    '没有文件夹的群必须被 bot/refused 拒绝',
  )
  assert.equal(rt.engines.size, 0, '被拒时不得建出半截 adapter')

  await rt.recoverEngines()
  assert.equal(rt.engines.size, 0, 'recover 跳过没有文件夹的群，不抛错')
})
