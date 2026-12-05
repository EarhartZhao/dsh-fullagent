// P8 第 3 步：房间内嵌的「本线进度条」。
//
// 关键在于**同一份投影**：条和完整页都调 `workflow-lines.js` 的 `lineProgress`，条自己不
// 另算数字、不另起词表。条只画该画的（没有 run 就返回 null），点击打开完整页并带上房间。
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { build } from 'esbuild'

const entry = name => fileURLToPath(new URL(`../src/client/${name}`, import.meta.url))
const bundle = async name => {
  const { outputFiles } = await build({
    entryPoints: [entry(name)], bundle: true, format: 'cjs', platform: 'browser', write: false,
    logLevel: 'silent', external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  return outputFiles[0].text
}
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect() {}, useLayoutEffect() {}, useMemo: make => make(), useCallback: fn => fn,
  useRef: current => ({ current }), useId: () => 'id', Fragment: Symbol('Fragment'),
}
const load = (code) => {
  const module = { exports: {} }
  runInNewContext(code, { module, exports: module.exports, require: name => (name === 'react' ? react : {}) })
  return module.exports
}

const lines = load(await bundle('workflow-lines.js'))
const strip = load(await bundle('line-strip.js'))
const page = load(await bundle('workflow-page.js'))
const { lineProgress, lineStateText, lineTone, visibleSeats } = lines
const { LineStrip } = strip
const { WorkflowPage } = page
const plain = value => JSON.parse(JSON.stringify(value))

const walk = (node, found = []) => {
  if (Array.isArray(node)) { for (const child of node) walk(child, found); return found }
  if (node === null || node === undefined || typeof node !== 'object') return found
  found.push(node)
  walk(node.props?.children, found)
  return found
}
const textOf = (node, out = []) => {
  if (Array.isArray(node)) { for (const child of node) textOf(child, out); return out }
  if (typeof node === 'string') { out.push(node); return out }
  if (node && typeof node === 'object') textOf(node.props?.children, out)
  return out
}
const byClass = (tree, name) => walk(tree).filter(node => String(node.props?.className ?? '').split(/\s+/).includes(name))
const texts = tree => textOf(tree).join(' ')

const rowOf = over => ({
  roomId: 'room-a', runId: 'run-a', taskLine: 'line-a', status: 'running',
  queued: false, queuePosition: null, nodes: 3, running: 1, blocked: 0, human: 0,
  budget: 0.5, interrupted: 0, ...over,
})
const roomOf = engine => ({ id: 'room-a', name: 'Group A', engine })
const engineOf = over => ({
  status: 'running', runId: 'run-a',
  progress: { total: 3, passed: 2 },
  panel: { head: { running: 1, blocked: 0, human: 0, budget: 0.5, interrupted: 0 } },
  tasks: [], ...over,
})

// ---------------------------------------------------------------------------
// 投影：只有该画才画
// ---------------------------------------------------------------------------
test('[P8-L1] lineProgress：没有 run 的情况一律 null（不画空条）', () => {
  assert.equal(lineProgress({}), null)
  assert.equal(lineProgress({ row: rowOf({ status: 'created' }), room: roomOf(engineOf({})) }), null, 'created 不是一条线')
  assert.equal(lineProgress({ row: rowOf({ runId: '' }), room: roomOf(engineOf({ runId: '' })) }), null, '没有 runId 不画')
  assert.equal(lineProgress({ row: rowOf({}), room: { id: 'room-a' } }), null, '没有 engine 不画')
})

test('[P8-L2] lineProgress：数字与来源一致，parts 按人读的顺序排', () => {
  const info = lineProgress({
    row: rowOf({ running: 1, blocked: 2, human: 1, budget: 0.5, interrupted: 1 }),
    room: roomOf(engineOf({ progress: { total: 3, passed: 2 } })),
  })
  assert.equal(info.status, 'running')
  assert.equal(info.tone, 'ok')
  assert.equal(info.passed, 2)
  assert.equal(info.total, 3)
  assert.equal(info.queued, false)
  assert.equal(info.position, null)
  const parts = plain(info.parts)
  assert.equal(parts[0], '2/3')
  assert.match(parts[1], /3?1$|Running 1/, '在跑数要来自数据')
  assert.match(parts[2], /Blocked 2/)
  assert.match(parts[3], /Waiting for your answer 1/)
  assert.match(parts[4], /Budget 50%/)
  assert.match(parts[5], /Interrupted 1/)
})

test('[P8-L3] lineProgress：row 缺字段时回落到 panel.head；budget 夹在 0–100%', () => {
  const info = lineProgress({
    row: rowOf({ running: undefined, blocked: undefined, human: undefined, interrupted: undefined, budget: undefined, nodes: undefined }),
    room: roomOf(engineOf({ progress: null, panel: { head: { running: 2, blocked: 1, human: 0, budget: 1.4, interrupted: 0 } } })),
  })
  assert.equal(info.running, 2)
  assert.equal(info.blocked, 1)
  assert.equal(info.interrupted, 0)
  assert.match(texts(info.parts), /Budget 100%/, '超范围的预算夹到 100%')
  assert.equal(info.total, null, '没有 progress.total 也没有 row.nodes 就不编数字')
})

test('[P8-L4] 排队行：状态文案带位次、tone=warn，position 是 1 基', () => {
  const info = lineProgress({ row: rowOf({ status: 'running', queued: true, queuePosition: 1 }), room: roomOf(engineOf({})) })
  assert.equal(info.queued, true)
  assert.equal(info.position, 1)
  assert.equal(info.tone, 'warn')
  assert.match(info.state, /#1|第 1 位/, '排队要带位次')
})

test('[P8-L5] lineTone：running/completed=ok、queued/paused=warn、failed=bad、未知=null', () => {
  assert.equal(lineTone({ status: 'running' }), 'ok')
  assert.equal(lineTone({ status: 'completed' }), 'ok')
  assert.equal(lineTone({ status: 'paused' }), 'warn')
  assert.equal(lineTone({ status: 'queued' }), 'warn')
  assert.equal(lineTone({ status: 'running', queued: true }), 'warn', '排队优先于 running')
  assert.equal(lineTone({ status: 'failed' }), 'bad')
  assert.equal(lineTone({ status: 'weird' }), null)
  assert.equal(lineStateText({ status: 'failed' }) !== '', true)
})

test('[P8-L6] visibleSeats：只留说过话或还在跑的席位', () => {
  const seats = visibleSeats(engineOf({ tasks: [
    { taskId: 'a', status: 'reported', lastText: '做完了' },
    { taskId: 'b', status: 'working', lastText: '' },
    { taskId: 'c', status: 'queued', lastText: null },
    { taskId: 'd', status: 'reported', lastText: '' },
    null,
    'junk',
  ] }))
  assert.deepEqual(plain(seats).map(seat => seat.taskId), ['a', 'b', 'c'])
})

// ---------------------------------------------------------------------------
// 进度条组件
// ---------------------------------------------------------------------------
const renderStrip = ({ roster, sessionId = 'room-a', actions = { openSettings() {} } } = {}) => LineStrip({
  sessionId,
  useRoster: () => roster,
  actions,
})
const rosterOf = ({ rooms = [], lines = [] } = {}) => ({
  rooms,
  roomsById: Object.fromEntries(rooms.map(room => [room.id, room])),
  engineRuns: lines,
})

test('[P8-L7] 有 run 才画：button.bt-wf-strip 带 state/tone，数字与 lineProgress 完全一致', () => {
  const room = roomOf(engineOf({}))
  const row = rowOf({})
  const tree = renderStrip({ roster: rosterOf({ rooms: [room], lines: [row] }) })
  assert.equal(tree?.type, 'button')
  assert.equal(String(tree.props.className).includes('bt-wf-strip'), true)
  assert.equal(tree.props['data-state'], 'running')
  assert.equal(tree.props['data-tone'], 'ok')
  assert.equal(tree.props.title, 'See the full workflow')

  const info = lineProgress({ row, room })
  assert.equal(texts(byClass(tree, 'bt-wf-strip-state')[0]), info.state, '状态文案同源')
  const parts = byClass(tree, 'bt-wf-strip-parts')[0]
  assert.deepEqual(textOf(parts), plain(info.parts), '各段数字同源，条不另算')
})

test('[P8-L8] 排队条：文案带位次、tone=warn', () => {
  const tree = renderStrip({
    roster: rosterOf({ rooms: [roomOf(engineOf({}))], lines: [rowOf({ queued: true, queuePosition: 1 })] }),
  })
  assert.equal(tree.props['data-tone'], 'warn')
  assert.match(texts(tree), /#1|第 1 位/)
})

test('[P8-L9] 不该画就返回 null：无 engine / created / 无 runId / 房间不存在', () => {
  assert.equal(renderStrip({ roster: rosterOf({ rooms: [{ id: 'room-a', name: 'G' }], lines: [rowOf({})] }) }), null, '没有 engine')
  assert.equal(renderStrip({ roster: rosterOf({ rooms: [roomOf(engineOf({}))], lines: [rowOf({ status: 'created' })] }) }), null, 'created')
  assert.equal(renderStrip({ roster: rosterOf({ rooms: [roomOf(engineOf({ runId: '' }))], lines: [rowOf({ runId: '' })] }) }), null, '没有 runId')
  assert.equal(renderStrip({ roster: rosterOf({ rooms: [], lines: [rowOf({})] }) }), null, '房间不在 roster 里')
})

test('[P8-L10] 点击：调 actions.openSettings("workflows", room.id) 恰好一次', () => {
  const calls = []
  const tree = renderStrip({
    roster: rosterOf({ rooms: [roomOf(engineOf({}))], lines: [rowOf({})] }),
    actions: { openSettings: (...args) => calls.push(args) },
  })
  tree.props.onClick()
  assert.deepEqual(calls, [['workflows', 'room-a']], '参数要带房间 id（页面用它选中这一条）')
})

test('[P8-L11] 降级：engine 缺 progress / tasks / panel 任一都不抛，只画有的部分', () => {
  const cases = [
    engineOf({ progress: null }),
    engineOf({ tasks: null }),
    engineOf({ panel: null }),
    engineOf({ progress: undefined, panel: undefined, tasks: undefined }),
    { status: 'running', runId: 'run-a' },
  ]
  for (const engine of cases) {
    const tree = renderStrip({ roster: rosterOf({ rooms: [roomOf(engine)], lines: [rowOf({ nodes: undefined })] }) })
    assert.equal(tree?.type, 'button', `不该抛：${JSON.stringify(engine).slice(0, 60)}`)
  }
})

// ---------------------------------------------------------------------------
// 页面与条同一投影
// ---------------------------------------------------------------------------
test('[P8-L12] 页面与条对同一条线给出同一个 state 与 parts（同一份投影，不许两个说法）', () => {
  const room = roomOf(engineOf({}))
  const row = rowOf({ queued: true, queuePosition: 2 })
  const roster = rosterOf({ rooms: [room], lines: [row] })
  const info = lineProgress({ row, room })

  const stripTree = renderStrip({ roster })
  const pageTree = WorkflowPage({ roster })
  const lineChip = byClass(pageTree, 'bt-wf-line')[0]
  const chipText = texts(byClass(lineChip, 'bt-wf-chip')[0])
  assert.equal(chipText, info.state, '完整页的状态与投影一致')
  assert.equal(texts(byClass(stripTree, 'bt-wf-strip-state')[0]), info.state, '条与投影一致')
  assert.deepEqual(plain(info.parts).length > 0, true)
})

test('[P8-L13] 条不另算数字：源码只 import lineProgress，不碰 progress/head/tasks 里的计数', () => {
  const source = readFileSync(entry('line-strip.js'), 'utf8')
  assert.match(source, /from '\.\/workflow-lines\.js'/m, '要复用共享投影')
  assert.doesNotMatch(source, /progress\.(total|passed)|head\.(running|human)|tasks\?\?/, '条里不许有独立计数逻辑')
  assert.doesNotMatch(source, /lineStateText|LINE_STATUS/, '状态词表也只从共享模块来')
})
