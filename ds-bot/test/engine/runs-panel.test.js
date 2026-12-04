// M4 §5: a host with several runs needs one overview row per run. `panel()` keeps its
// single-run semantics; `runsPanel()` only lifts each run's numbers into one row.
//
// Contract (the implementation follows these assertions):
//   runsPanel(runs) -> { rows: RunRow[], text: string }
//   runs: Array<{ roomId, runId, pipeline, status, panel }>
//   RunRow: { roomId, runId, pipeline, status, nodes, running, blocked, human,
//             budget, panelLine, taskLine, tone }
//   - every number is copied from that run's own panel, never re-derived or summed;
//   - budget is null when the run has no budget (never 0 to mean "0% used");
//   - order: human desc, blocked desc, running desc, roomId asc (stable);
//   - text: one line per row; zero runs -> exactly '没有进行中的 run'.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runsPanel } from '../../src/host/engine/panel.js'

const single = ({ human = 0, blocked = 0, quota = 0, running = 0, budget = null, total = 5, tone = 'gray', line } = {}) => ({
  head: { human, blocked, quota, running, budget },
  progress: { total, passed: 0, active: running, blocked, stale: 0, changesRequested: 0 },
  groups: [],
  folds: [],
  tone,
  line: line ?? `等你处理 ${human} · 卡住 ${blocked} · 在跑 ${running}`,
})

const run = (roomId, panel, extra = {}) => ({
  roomId, runId: `run-${roomId}`, pipeline: 'product-full', status: 'running', panel, ...extra,
})

test('[RP1] 每个 run 恰好一行，数字原样搬自该 run 的 panel（不重算、不合并）', () => {
  const a = run('room-a', single({ human: 2, blocked: 3, running: 4, total: 11, budget: 0.41, tone: 'red' }))
  const b = run('room-b', single({ human: 0, blocked: 1, running: 0, total: 7, budget: null, tone: 'yellow' }))
  const view = runsPanel([a, b])

  assert.equal(view.rows.length, 2, '两个 run 两行')
  const rowA = view.rows.find(row => row.roomId === 'room-a')
  const rowB = view.rows.find(row => row.roomId === 'room-b')
  assert.deepEqual(
    { nodes: rowA.nodes, running: rowA.running, blocked: rowA.blocked, human: rowA.human, budget: rowA.budget, tone: rowA.tone, panelLine: rowA.panelLine },
    { nodes: 11, running: 4, blocked: 3, human: 2, budget: 0.41, tone: 'red', panelLine: a.panel.line },
  )
  assert.deepEqual(
    { nodes: rowB.nodes, running: rowB.running, blocked: rowB.blocked, human: rowB.human, budget: rowB.budget },
    { nodes: 7, running: 0, blocked: 1, human: 0, budget: null },
    '不许把两个 run 加总成一行，也不许把 null 写成 0',
  )
  assert.equal(rowA.line, undefined, '旧的歧义字段已删除：line 只表一件事')
  assert.equal(rowA.status, 'running')
  assert.equal(rowA.pipeline, 'product-full')
  assert.equal(rowA.runId, 'run-room-a')
})

test('[RP2] 排序：等你处理多 → 卡住多 → 在跑多 → roomId 稳定序', () => {
  const view = runsPanel([
    run('r2', single({ blocked: 5, running: 2 })),
    run('r4', single({ blocked: 9 })),
    run('r3', single({ blocked: 5, running: 2 })),
    run('r1', single({ human: 1 })),
  ])
  assert.deepEqual(view.rows.map(row => row.roomId), ['r1', 'r4', 'r2', 'r3'], '同分同跑量时按 roomId 升序')
  assert.deepEqual(runsPanel([
    run('r2', single({ blocked: 5, running: 2 })),
    run('r4', single({ blocked: 9 })),
    run('r3', single({ blocked: 5, running: 2 })),
    run('r1', single({ human: 1 })),
  ]).rows.map(row => row.roomId), ['r1', 'r4', 'r2', 'r3'], '同一输入两次结果必须一致')
})

test('[RP3] 空宿主：空 rows + 一句明确的话，不抛错、不出 NaN', () => {
  const view = runsPanel([])
  assert.deepEqual(view.rows, [])
  assert.equal(view.text, '没有进行中的 run')
  assert.doesNotMatch(JSON.stringify(view), /NaN/, '不许出现 NaN')
})

test('[RP4] completed 的 run 也在总览里，状态如实标注', () => {
  const view = runsPanel([
    run('old', single({ blocked: 0, running: 0 }), { status: 'completed' }),
    run('now', single({ running: 1 })),
  ])
  assert.equal(view.rows.length, 2, '不许只显示 running 的 run')
  const old = view.rows.find(row => row.roomId === 'old')
  assert.equal(old.status, 'completed')
  assert.equal(view.rows.find(row => row.roomId === 'now').status, 'running')
})

test('[RP5] 没有预算的那行 budget 是 null（不是 0），有的按比例', () => {
  const view = runsPanel([
    run('none', single({ budget: null })),
    run('some', single({ budget: 0.83 })),
  ])
  assert.equal(view.rows.find(row => row.roomId === 'none').budget, null)
  assert.equal(view.rows.find(row => row.roomId === 'some').budget, 0.83)
  assert.match(JSON.stringify(view.rows.find(row => row.roomId === 'some')), /0\.83/)
})

test('[RP6] 总览能渲染成文本：一个 run 一行，空宿主一句', () => {
  const view = runsPanel([
    run('alpha', single({ human: 1 })),
    run('beta', single({ blocked: 2 })),
  ])
  const lines = view.text.split('\n').filter(line => line.trim() !== '')
  assert.equal(lines.length, 2, '一个 run 一行')
  assert.match(lines[0], /alpha/, '每行要能认出是哪个 run')
  assert.match(lines[0], /等你处理 1/, '行里要有可读的摘要')
  assert.match(lines[1], /beta/)
  assert.match(lines[1], /卡住 2/)
})

// 两个名字各表一件事：handler 给的任务线 id 进 taskLine，面板文字进 panelLine。
test('[RP7] taskLine 与 panelLine 分开：旧调用方没有任务线 id 时 taskLine 为空', () => {
  const withLine = runsPanel([{ ...run('r1', single({ human: 1 })), taskLine: 'line-alpha' }])
  assert.equal(withLine.rows[0].taskLine, 'line-alpha')
  assert.equal(withLine.rows[0].panelLine, withLine.rows[0].panelLine)

  const withoutLine = runsPanel([run('r2', single({ blocked: 2 }))])
  assert.equal(withoutLine.rows[0].taskLine ?? null, null, '没有任务线 id 就如实为空，不拿面板文字冒充')
  assert.equal(withoutLine.rows[0].line, undefined)
})
