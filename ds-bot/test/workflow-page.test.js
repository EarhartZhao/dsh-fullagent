// P8 v1：设置页里的「工作流」页面（只读）。
//
// 页面只吃 roster（`engineRuns` + `rooms[].engine`），不自己拉数据、不写任何东西。
// 这里钉它的渲染模型：空宿主给“没有进行中的任务线”、排队位次、节点/门禁/席位如实映射，
// 以及数据不全时降级而不是整页崩。用的是现有页面测试的同一套办法：esbuild 打包 + React 桩。
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { build } from 'esbuild'

const source = readFileSync(new URL('../src/client/workflow-page.js', import.meta.url), 'utf8')
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/workflow-page.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect() {}, useLayoutEffect() {}, useMemo: make => make(), useCallback: fn => fn,
  useRef: current => ({ current }), useId: () => 'id', Fragment: Symbol('Fragment'),
}
const module = { exports: {} }
runInNewContext(outputFiles[0].text, { module, exports: module.exports, require: name => (name === 'react' ? react : {}) })
const { WorkflowPage } = module.exports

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
const rosterOf = ({ lines = [], rooms = [], bots = [] }) => ({
  engineRuns: lines,
  rooms,
  roomsById: Object.fromEntries(rooms.map(room => [room.id, room])),
  byId: Object.fromEntries(bots.map(bot => [bot.id, bot])),
})
const line = over => ({
  roomId: 'room-a', runId: 'run-a', taskLine: 'line-a', status: 'running', queued: false,
  queuePosition: null, ownerBot: null, pipeline: 'p', nodes: 2, budget: null, human: 0, blocked: 0,
  panelLine: '在跑 1', ...over,
})
const roomOf = (id, engine) => ({ id, name: `Group ${id}`, engine })
const engineOf = over => ({
  taskLine: 'line-a', ownerBot: null, status: 'running',
  progress: { total: 2, passed: 1, active: 1, blocked: 0, stale: 0 },
  nodes: [
    { id: 'W1', status: 'passed', blockedReason: null, attempt: 1, interrupted: null },
    { id: 'W2', status: 'blocked', blockedReason: 'human_decision', attempt: 1, interrupted: { by: 'human', at: 1 } },
  ],
  gates: [], tasks: [], panel: { head: { budget: null }, line: '在跑 1' },
  ...over,
})

test('[P8-U1] 空宿主：显示“没有进行中的任务线”，不白屏、不抛错', () => {
  const tree = WorkflowPage({ roster: rosterOf({}) })
  assert.equal(byClass(tree, 'bt-wf-empty').length, 1, '空状态卡片要在')
  assert.equal(byClass(tree, 'bt-wf-line').length, 0, '没有线就一条都不画')
  assert.equal(textOf(tree).join(' ').includes('0'), true, '摘要要报 0 条线')
})

test('[P8-U2] 3 条线含 1 条排队：条数、状态色与排队位次（#1）都如实', () => {
  const lines = [
    line({ roomId: 'room-a', taskLine: 'line-a' }),
    line({ roomId: 'room-b', taskLine: 'line-b', status: 'completed' }),
    line({ roomId: 'room-c', taskLine: 'line-c', status: 'running', queued: true, queuePosition: 1 }),
  ]
  const tree = WorkflowPage({ roster: rosterOf({ lines, rooms: [roomOf('room-a', engineOf({})), roomOf('room-b', engineOf({})), roomOf('room-c', engineOf({}))] }) })
  assert.equal(byClass(tree, 'bt-wf-line').length, 3)
  const all = textOf(tree).join(' ')
  assert.match(all, /#1/, '排队位次要画成 #1；拿不到位次会显示 #?')
  const dots = byClass(tree, 'bt-wf-dot')
  assert.deepEqual(dots.map(dot => dot.props['data-tone']), ['ok', 'ok', 'warn'], '排队那条是警告色')
})

test('[P8-U3] 点进一条线：节点网格、门禁卡（自审）与席位摘要如实映射', () => {
  const roster = rosterOf({
    lines: [line({ roomId: 'room-a', taskLine: 'line-a' })],
    rooms: [roomOf('room-a', engineOf({
      gates: [{
        gateId: 'G1', state: 'open',
        ask: [{ q: '范围对不对?', ifRejected: '退回重做' }],
        bound: [{ path: 'prd.md', sha256: 'abc123', changed: false }],
        selfReview: [{ nodeId: 'R2', sampled: 3 }],
      }],
      tasks: [
        { taskId: 'W1#1', nodeId: 'W1', status: 'working', blockedReason: null, lastText: '正在读 prd.md' },
      ],
    }))],
    bots: [{ id: 'bot-pm', name: '产品' }],
  })
  roster.engineRuns[0].ownerBot = 'bot-pm'
  const tree = WorkflowPage({ roster, focusId: 'room-a' })
  const nodes = byClass(tree, 'bt-wf-node')
  assert.equal(nodes.length, 2, '两个节点都要画')
  assert.equal(nodes[0].props['data-status'], 'passed')
  assert.equal(nodes[1].props['data-status'], 'blocked')
  const all = textOf(tree).join(' ')
  assert.match(all, /human_decision/, 'blockedReason 要如实露出来')
  assert.match(all, /Interrupted|打断/, '人打断要看得出来')
  assert.match(all, /产品/, 'ownerBot 要解析成名字')

  const gate = byClass(tree, 'bt-wf-gate')
  assert.equal(gate.length, 1)
  assert.equal(gate[0].props['data-state'], 'open')
  const gateText = textOf(gate[0]).join(' ')
  assert.match(gateText, /范围对不对\?/, '门禁问题要原样')
  assert.match(gateText, /prd\.md/, '绑定工件要露出来')
  assert.match(gateText, /R2/, '自审要指名哪个评审')
  assert.match(gateText, /3/, '自审抽样条数要露出来')

  const seats = byClass(tree, 'bt-wf-seat')
  assert.equal(seats.length, 1)
  assert.match(textOf(seats[0]).join(' '), /正在读 prd\.md/)
})

test('[P8-U4] 数据不全（缺 room / 缺 nodes / 坏字段）降级渲染，不许抛', () => {
  const sparse = rosterOf({
    lines: [line({ roomId: 'room-x', taskLine: 'line-x' })],
    rooms: [],
  })
  const tree = WorkflowPage({ roster: sparse })
  assert.equal(byClass(tree, 'bt-wf-line').length, 1, '线列表仍要有一条')
  assert.equal(byClass(tree, 'bt-wf-node').length, 0, '没有 room.engine 就没有节点，但不能崩')

  const broken = WorkflowPage({
    roster: rosterOf({ lines: [line({})], rooms: [roomOf('room-a', { nodes: 'not-an-array', gates: null, tasks: 5, progress: null })] }),
  })
  assert.equal(byClass(broken, 'bt-wf-line').length, 1, '坏字段也要渲染出来')

  assert.doesNotThrow(() => WorkflowPage({ roster: undefined }))
  assert.doesNotThrow(() => WorkflowPage({ roster: { engineRuns: null, rooms: null } }))
})

test('[P8-U5] 席位摘要单行截断：文本撑不破布局，全文留在 title', () => {
  const long = 'x'.repeat(400)
  const tree = WorkflowPage({
    roster: rosterOf({
      lines: [line({})],
      rooms: [roomOf('room-a', engineOf({ tasks: [{ taskId: 'W1#1', nodeId: 'W1', status: 'working', lastText: long }] }))],
    }),
  })
  const seatText = byClass(tree, 'bt-wf-seat-text')[0]
  const shown = textOf(seatText).join('')
  assert.equal(shown.length, 220, '220 字符（含省略号）')
  assert.equal(shown.endsWith('…'), true)
  assert.equal(seatText.props.title, long, '全文留在 title 里')
})

test('[P8-U6] 只读：页面源码不 import api、不调 fetch', () => {
  assert.doesNotMatch(source, /from '\.\/api\.js'/, '页面不许自己开一条拉取')
  assert.doesNotMatch(source, /\bfetch\s*\(/, '页面不许发请求')
  assert.doesNotMatch(source, /\bPOST\b|endpoint\s*:/, '页面不许调端点')
})
