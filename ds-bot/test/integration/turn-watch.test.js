// 回合保底：先警告、后兜底。
//
// 依据（真机取证，写进代码注释的那次事故）：一个回合 44 步、61 次工具调用、49 分钟、
// 零文件产出——不是工具死循环，而是单步极慢 + 回合一直“在跑”。正常评审 37 步、重节点
// 70 分钟，所以低步数阈值会误伤。判据改成“节点目录多久没有新文件”，先 30 分钟警告、
// 90 分钟中止；步数 200 只作极端兜底。
//
// 这里用假时钟 + fake host 钉行为：警告不改变状态、只警告一次、写文件会推进基准；
// 中止落 blocked/turn-time-limit 且 retry 能接手；目录还不存在时不得在第一分钟就中止
// （真机踩过的 1970 基线 bug）。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createEngineAdapter } from '../../src/host/engine-adapter.js'
import { createFakeHost, pipeline, work } from './fake-host.js'

const MIN = 60_000

function fakeTimers(start) {
  let t = start
  let seq = 0
  const queue = []
  const setTimer = (fn, ms) => {
    const timer = { id: ++seq, fn, at: t + ms, cancelled: false }
    queue.push(timer)
    return timer
  }
  const clearTimer = timer => { if (timer !== null && timer !== undefined) timer.cancelled = true }
  const advance = (ms) => {
    const target = t + ms
    for (;;) {
      const due = queue.filter(timer => !timer.cancelled && timer.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)
      if (due.length === 0) break
      for (const timer of due) {
        timer.cancelled = true
        t = timer.at
        timer.fn()
      }
    }
    t = target
  }
  // 还没被触发、也没被取消的定时器数量：用来证明“回合还在跑时就已经装过表”。
  const pending = () => queue.filter(timer => !timer.cancelled).length
  return { now: () => t, setTimer, clearTimer, advance, pending }
}

// 一条 work 节点的线：派单出一个席位，席位“在回合里”（rt.live 有 turn），
// 但除了 step/start 事件之外什么都不发生。
async function seatEnv(t, options = {}) {
  const base = mkdtempSync(join(tmpdir(), 'turn-watch-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  const host = createFakeHost({ dir: base })
  const live = new Map()
  host.rt.live = { get: id => live.get(id) }
  const def = pipeline([work('A0', 'pm')])
  const clock = fakeTimers(Date.now())
  const adapter = createEngineAdapter({
    rt: host.rt, room: host.room, pipeline: def, dir: join(base, 'run'),
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    gateTimeoutMs: 0, stallTimeoutMs: 10 * MIN, stallScanMs: MIN,
    turnWatchWarnMs: 30 * MIN, turnWatchLimitMs: 90 * MIN,
    ...options,
  })
  await adapter.start(def)
  const seatSession = host.tasks[0].sessionId
  live.set(seatSession, { turn: 1 })
  const step = async (count = 1, turn = 1) => {
    for (let i = 0; i < count; i += 1) {
      await host.emitSession(seatSession, { type: 'step/start', data: { turn } })
    }
  }
  const drive = async (ms) => {
    clock.advance(ms)
    await adapter.pump()
    await adapter.pump()
  }
  const warnings = () => host.notifications.filter(item => /没有新文件|no new file/i.test(String(item.text)))
  return { base, host, adapter, clock, seatSession, live, step, drive, warnings }
}

test('[W1] 30 分钟无新文件：恰好一条非阻塞警告，状态不变，同一段静默只警告一次', async (t) => {
  const { adapter, host, step, drive, warnings } = await seatEnv(t)
  await step(5)
  await drive(29 * MIN)
  assert.equal(warnings().length, 0, '29 分钟还不该警告')
  assert.equal(adapter.journal.state().nodes.A0.status, 'active')

  await drive(MIN)
  assert.equal(warnings().length, 1, '30 分钟整警告一次')
  const state = adapter.journal.state()
  assert.equal(state.status, 'running', '警告不改状态')
  assert.equal(state.nodes.A0.status, 'active', '警告不改节点')
  assert.notEqual(state.nodes.A0.blockedReason, 'turn-time-limit', '警告不改状态')
  const text = JSON.stringify(host.notifications.at(-1)?.text ?? '')
  assert.match(text, /A0/, '警告要说清哪个节点')
  assert.match(text, /30/, '要写出到多少分钟会中止')
  assert.match(host.warnings.join('\n'), /turn watch: seat .*A0/, '日志要含席位与节点')
  assert.match(host.warnings.join('\n'), /steps/, '日志要含步数')

  // 同一段静默：再过 30 分钟也不许第二条
  await drive(30 * MIN)
  assert.equal(warnings().length, 1, '同一段静默只警告一次')
})

test('[W2] 目录中途写文件：基准前进、不警告；之后再静默会重新警告', async (t) => {
  const { adapter, clock, step, drive, warnings } = await seatEnv(t)
  await step(3)
  await drive(30 * MIN)
  assert.equal(warnings().length, 1)

  const dir = join(adapter.dir, 'A0')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'A0.md')
  writeFileSync(file, 'progress')
  utimesSync(file, clock.now() / 1000, clock.now() / 1000)
  await drive(MIN)
  assert.equal(warnings().length, 1, '有文件变化就不该再警告')

  await drive(30 * MIN)
  assert.equal(warnings().length, 2, '新的静默要重新警告')
})

test('[W3] 90 分钟无新文件：节点 blocked/turn-time-limit、面板“超时无进展”、retry 可接手', async (t) => {
  const { adapter, host, step, drive } = await seatEnv(t)
  await step(8)
  await drive(90 * MIN)

  const state = adapter.journal.state()
  assert.equal(state.nodes.A0.status, 'blocked')
  assert.equal(state.nodes.A0.blockedReason, 'turn-time-limit')
  assert.match(host.warnings.join('\n'), /A0/, '日志要含节点')
  assert.match(host.warnings.join('\n'), /turn .*no new file|no new file/, '日志要说清是回合无新文件')
  const blocked = Object.values(state.tasks).find(task => task.nodeId === 'A0')
  assert.equal(blocked.status, 'blocked', '任务要被停在那一次 blocked 上报')

  const panel = adapter.view().panel
  const stalled = panel.groups.find(group => group.id === 'stalled')
  assert.equal(stalled?.count, 1, '面板「超时无进展」组里要看得见')
  assert.equal(stalled.items[0].nodeId, 'A0')

  const retried = await adapter.onGoalControl({ action: 'retry', nodeId: 'A0' })
  assert.equal(retried?.accepted, true, JSON.stringify(retried))
  assert.equal(adapter.journal.state().nodes.A0.status, 'active', 'retry 要能接手')
})

test('[W4] 下一回合重新计数：retry 后新回合不继承上一回合的警告', async (t) => {
  const { adapter, host, live, step, drive, warnings } = await seatEnv(t)
  await step(2, 1)
  await drive(30 * MIN)
  assert.equal(warnings().length, 1)
  await drive(60 * MIN) // 到 90 分钟，中止
  assert.equal(adapter.journal.state().nodes.A0.status, 'blocked')

  await adapter.onGoalControl({ action: 'retry', nodeId: 'A0' })
  const nextSeat = adapter.journal.state().nodes.A0.taskId
  const nextSession = adapter.view().tasks.find(task => task.taskId === nextSeat)?.sessionId
  assert.equal(typeof nextSession, 'string', 'retry 要派一个新席位')
  live.set(nextSession, { turn: 2 })
  for (let i = 0; i < 2; i += 1) await host.emitSession(nextSession, { type: 'step/start', data: { turn: 2 } })
  await drive(30 * MIN)
  assert.equal(warnings().length, 2, '新回合到 30 分钟要重新警告')
  assert.notEqual(adapter.journal.state().nodes.A0.blockedReason, 'turn-time-limit')
})

test('[W5] 步数兜底（可配，此处 5）：到上限中止为 turn-step-limit，且与时间兜底互不干扰', async (t) => {
  const { adapter, step, drive } = await seatEnv(t, { turnStepLimit: 5, turnWatchWarnMs: 30 * MIN, turnWatchLimitMs: 90 * MIN })
  await step(5)
  await drive(MIN)
  const state = adapter.journal.state()
  assert.equal(state.nodes.A0.status, 'blocked')
  assert.equal(state.nodes.A0.blockedReason, 'turn-step-limit')
  // 只触发一个理由：时间兜底还没到。
  assert.notEqual(state.nodes.A0.blockedReason, 'turn-time-limit')
})

test('[W6] 目录基准回归：节点目录还不存在时，第一分钟不得警告/中止（1970 基线 bug）', async (t) => {
  const { adapter, step, drive, warnings } = await seatEnv(t)
  // 目录已由派单创建但为空：没有文件戳，基准必须取回合开始时刻。
  await step(4)
  await drive(MIN)
  assert.equal(warnings().length, 0, '第一分钟不许警告')
  const state = adapter.journal.state()
  assert.equal(state.nodes.A0.status, 'active', '第一分钟不许中止')
  assert.notEqual(state.nodes.A0.blockedReason, 'turn-time-limit')
  await drive(29 * MIN)
  assert.equal(warnings().length, 1, '到 30 分钟才警告')
})

test('[W7] 卡死扫描自己醒：回合静默结束后不注入任何事件，推时钟也能收成', async (t) => {
  const { adapter, host, clock, live, seatSession } = await seatEnv(t)
  // 回合在跑时就应该已经装过表（不是发现候选后才装）。
  assert.ok(clock.pending() > 0, '回合还在跑时 pump.arm 就要装过定时器')

  // 席位写完了产物，然后回合静默结束（不回报、不发任何事件）。
  mkdirSync(join(adapter.dir, 'A0'), { recursive: true })
  writeFileSync(join(adapter.dir, 'A0', 'A0.md'), 'done')
  live.delete(seatSession)

  // 只推时钟：没有任何 task 事件、没有任何注入。
  clock.advance(11 * MIN)
  await adapter.pump()
  await adapter.pump()
  clock.advance(2 * MIN)
  await adapter.pump()
  await adapter.pump()

  const state = adapter.journal.state()
  assert.equal(state.nodes.A0.status, 'passed', '扫描必须自己醒过来，从磁盘收成')
  assert.equal(host.tasks.length, 1, '没有新事件、没有新派单')
})
