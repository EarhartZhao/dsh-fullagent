// The engine's backstop for a task that finished but never reported: a dispatched seat
// that sends no event and touches no file, with no turn running, is judged from the disk.
// This is what makes "a finished task can never stay unsettled for ever" true even when a
// host settle gate is waiting on something that never happens (M4 settle audit).
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createEngineAdapter } from '../../src/host/engine-adapter.js'
import { createFakeHost, pipeline, sha256, work, writeNodeMeta } from './fake-host.js'

const MIN = 60_000
const STALL = 10 * MIN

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
  return { now: () => t, setTimer, clearTimer, advance }
}

// One dispatched node, then silence: nothing reports for the whole test unless the code
// under test closes it. The clock starts at wall time so the node directory's mtime is
// comparable with it (the scan measures "no file changed" in the same unit).
async function silent(t, { files = false } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'settle-backstop-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  mkdirSync(base, { recursive: true })
  const host = createFakeHost({ dir: base })
  host.rt.live = new Map()
  const def = pipeline([work('A0', 'pm')])
  const clock = fakeTimers(Date.now())
  const adapter = createEngineAdapter({
    rt: host.rt, room: host.room, pipeline: def, dir: join(base, 'run'),
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    stallTimeoutMs: STALL, stallScanMs: MIN, gateTimeoutMs: 0,
  })
  await adapter.start(def)
  if (files) writeNodeMeta(adapter.dir, 'A0', [{ path: 'A0.md', content: 'done', sha256: sha256('done') }])
  const scan = async () => {
    clock.advance(MIN)
    await adapter.pump()
    await adapter.pump()
  }
  return { host, adapter, clock, nodes: adapter.journal.state().nodes, scan }
}

test('[S1] 干完不报：磁盘产物已通过 DoD → 第二次扫描按磁盘收成，节点完成', async (t) => {
  const { adapter, clock, scan } = await silent(t, { files: true })
  // First sighting marks the node (and tells a person); nothing is closed yet.
  clock.advance(STALL + MIN)
  await adapter.pump()
  await adapter.pump()
  assert.equal(adapter.journal.state().nodes.A0.status, 'active', '第一次扫描只标记，不动手')

  await scan()
  const state = adapter.journal.state()
  console.log('settle-backstop harvest:', JSON.stringify({ nodes: state.nodes.A0.status, run: state.status, tasks: Object.values(state.tasks).map(task => `${task.id}:${task.status}`) }))
  assert.equal(state.nodes.A0.status, 'passed', '产物在盘上且 DoD 通过 → 收成')
  assert.equal(state.artifacts['A0.md']?.sha256, sha256('done'))
  assert.equal(state.status, 'completed', '全节点通过后 run 自己收尾')
  adapter.dispose()
})

test('[S2] 干完不报且磁盘不过判：重派一轮，节点不会永远停在 active', async (t) => {
  const { host, adapter, clock, scan } = await silent(t, { files: false })
  clock.advance(STALL + MIN)
  await adapter.pump()
  await adapter.pump()
  await scan()
  const state = adapter.journal.state()
  console.log('settle-backstop redispatch:', JSON.stringify({
    nodes: state.nodes.A0.status, attempt: state.nodes.A0.attempt, task: state.nodes.A0.taskId,
    dispatches: host.tasks.map(task => task.id), events: adapter.journal.events().map(entry => entry.kind).slice(-5),
  }))
  assert.equal(state.nodes.A0.status, 'active')
  assert.equal(state.nodes.A0.attempt, 2, '没有产物就重新派一次')
  assert.ok(state.nodes.A0.taskId.endsWith('#2'))
  assert.equal(host.tasks.length, 2)
  adapter.dispose()
})

test('[S3] 后台任务还在跑：只收成、绝不重派，等它自己唤醒', async (t) => {
  const { host, adapter, clock, scan } = await silent(t, { files: false })
  // The seat is waiting on a long background job: the host will wake it when the job
  // settles, so the scan must not kill it.
  host.rt.runningJobs = () => [{ id: 'job-1', status: 'running' }]
  clock.advance(STALL + MIN)
  await adapter.pump()
  await adapter.pump()
  await scan()
  assert.equal(adapter.journal.state().nodes.A0.attempt, 1, '在跑 job 的席位不许被重派')
  assert.equal(host.tasks.length, 1)
  assert.equal(adapter.view().panel.groups.find(group => group.id === 'stalled').count, 1, '面板仍标为超时无进展')

  // The job ends and the files are there: the next scan closes the node normally.
  host.rt.runningJobs = () => []
  writeNodeMeta(adapter.dir, 'A0', [{ path: 'A0.md', content: 'done', sha256: sha256('done') }])
  await scan()
  assert.equal(adapter.journal.state().nodes.A0.status, 'passed')
  adapter.dispose()
})
