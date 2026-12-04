// M4: the host-wide overview has to answer "what needs looking at now", not carry a
// lifetime archive. A run that is running, has an open question, or has a blocked node is
// listed on its own line; everything else is one count. The rows still carry every run,
// with `driven` saying whether this process is the one running it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runsPanel } from '../../src/host/engine/panel.js'

const run = over => ({
  roomId: 'room-a',
  runId: 'run-1',
  pipeline: 'p',
  status: 'running',
  nodes: 2,
  driven: true,
  open: 0,
  panel: { head: { running: 1, blocked: 0, human: 0, budget: null }, line: '在跑 1', tone: 'blue' },
  ...over,
})
const done = over => run({ status: 'completed', driven: false, panel: { head: { running: 0, blocked: 0, human: 0, budget: null }, line: '没有进行中的节点', tone: 'gray' }, ...over })
const linesOf = view => view.text.split('\n')

test('[F1] 两个在跑的 run：各一行，没有折叠行，数据层两行都在', () => {
  const view = runsPanel([run({ roomId: 'room-a' }), run({ roomId: 'room-b', panel: { head: { running: 2, blocked: 0, human: 0, budget: null }, line: '在跑 2', tone: 'blue' } })])
  // compareRuns puts the busier run first.
  assert.deepEqual(linesOf(view), ['room-b：进行中 · 在跑 2', 'room-a：进行中 · 在跑 1'])
  assert.equal(view.rows.length, 2)
  assert.ok(view.rows.every(row => row.driven === true))
  assert.equal(view.headline, '2 个 run · 在跑 3')
})

test('[F2] 一个在跑 + 一个已完成：逐项一行 + 折叠一行，rows 不丢', () => {
  const view = runsPanel([run({ roomId: 'room-a' }), done({ roomId: 'room-b' })])
  assert.deepEqual(linesOf(view), ['room-a：进行中 · 在跑 1', '另有 1 个已结束或未驱动的 run'])
  assert.equal(view.rows.length, 2, '数据层仍然是全部 run')
  assert.equal(view.rows.find(row => row.roomId === 'room-b').status, 'completed')
  assert.equal(view.rows.find(row => row.roomId === 'room-b').driven, false)
})

test('[F3] 本进程没在驱动的 running：标成「进行中（本进程未驱动）」', () => {
  const view = runsPanel([run({ roomId: 'room-legacy', driven: false, panel: { head: { running: 0, blocked: 1, human: 0, budget: null }, line: '卡住 1', tone: 'red' } })])
  assert.deepEqual(linesOf(view), ['room-legacy：进行中（本进程未驱动） · 卡住 1'])
})

test('[F4] 有未答复问题的暂停 run 照样逐项列出；历史 20 个压成一行', () => {
  const paused = run({
    roomId: 'room-paused',
    status: 'paused',
    driven: true,
    open: 1,
    panel: { head: { running: 0, blocked: 0, human: 1, budget: null }, line: '等你处理 1', tone: 'red' },
  })
  const history = Array.from({ length: 20 }, (_, index) => done({ roomId: `room-old-${index}` }))
  const view = runsPanel([...history, paused, run({ roomId: 'room-live' })])
  const lines = linesOf(view)
  assert.equal(lines.length, 3, '两条逐项 + 一条折叠')
  assert.equal(lines[0], 'room-paused：已暂停 · 等你处理 1', '问题在前，按 compareRuns')
  assert.equal(lines[1], 'room-live：进行中 · 在跑 1')
  assert.equal(lines[2], '另有 20 个已结束或未驱动的 run')
  assert.equal(view.rows.length, 22, 'rows 一个不少')
  assert.match(view.headline, /^22 个 run/)
  assert.match(view.headline, /等你处理 1/)
})

test('[F5] blocked > 0 的非 running run 也逐项列出', () => {
  const blocked = run({
    roomId: 'room-blocked',
    status: 'paused',
    driven: false,
    panel: { head: { running: 0, blocked: 2, human: 0, budget: null }, line: '卡住 2', tone: 'red' },
  })
  const view = runsPanel([blocked, done({ roomId: 'room-done' })])
  assert.deepEqual(linesOf(view), ['room-blocked：已暂停 · 卡住 2', '另有 1 个已结束或未驱动的 run'])
})

test('[F6] 全部已结束：只有一行折叠，头部仍按全部计数', () => {
  const view = runsPanel([done({ roomId: 'room-a' }), done({ roomId: 'room-b' })])
  assert.deepEqual(linesOf(view), ['另有 2 个已结束或未驱动的 run'])
  assert.equal(view.rows.length, 2)
  assert.equal(view.headline, '2 个 run')
})

test('[F7] 空宿主：一句「没有进行中的 run」', () => {
  const view = runsPanel([])
  assert.equal(view.text, '没有进行中的 run')
  assert.deepEqual(view.rows, [])
})

test('[F8] 行里看不出待答复时补「待答复 N」', () => {
  const paused = run({
    roomId: 'room-paused',
    status: 'paused',
    open: 1,
    panel: { head: { running: 0, blocked: 0, human: 0, budget: 1 }, line: '预算 100%', tone: 'red' },
  })
  const view = runsPanel([paused])
  assert.deepEqual(linesOf(view), ['room-paused：已暂停 · 预算 100% · 待答复 1'])
})

test('[F9] 行里已经有「等你处理 N」时不再重复', () => {
  const paused = run({
    roomId: 'room-paused',
    status: 'paused',
    open: 1,
    panel: { head: { running: 0, blocked: 0, human: 1, budget: null }, line: '等你处理 1', tone: 'red' },
  })
  const view = runsPanel([paused])
  assert.deepEqual(linesOf(view), ['room-paused：已暂停 · 等你处理 1'])
  assert.doesNotMatch(view.text, /待答复/)
})

test('[F10] open 为 0 时不出现「待答复」', () => {
  const view = runsPanel([run({ roomId: 'room-live', open: 0, panel: { head: { running: 1, blocked: 0, human: 0, budget: null }, line: '在跑 1', tone: 'blue' } })])
  assert.deepEqual(linesOf(view), ['room-live：进行中 · 在跑 1'])
  assert.doesNotMatch(view.text, /待答复/)
})
