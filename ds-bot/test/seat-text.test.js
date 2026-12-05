// 席位的状态文案：journal 的 `queued` 是“已派出、还没回报”，不是“在排队”；
// 唯一算等待的是 `blockedReason === 'quota'`（要宿主名额没拿到）。
//
// 两个视图（完整页与房间进度条）共用 `workflow-lines.js` 的同一个函数；这里钉
// 词表本身，也钉“页面渲染出来的就是这份文案”。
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
const { seatStateText, seatTone } = load(await bundle('workflow-lines.js'))
const { WorkflowPage } = load(await bundle('workflow-page.js'))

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

test('[S-T1] queued + 没有 quota：是「进行中」，绿色（不再是排队）', () => {
  const seat = { status: 'queued', blockedReason: null, lastText: '正在读 brief' }
  assert.match(seatStateText(seat), /Active|进行中/)
  assert.equal(seatTone(seat), 'ok')
})

test('[S-T2] blockedReason=quota：才是「排队」，警告色', () => {
  const seat = { status: 'queued', blockedReason: 'quota', lastText: '' }
  assert.match(seatStateText(seat), /Queued|排队/)
  assert.equal(seatTone(seat), 'warn')
})

test('[S-T3] done 与 reported 都显示完成；working 显示进行中', () => {
  assert.match(seatStateText({ status: 'done' }), /Completed|完成/)
  assert.match(seatStateText({ status: 'reported' }), /Completed|完成/)
  assert.match(seatStateText({ status: 'working' }), /Active|进行中/)
  assert.equal(seatTone({ status: 'working' }), 'ok')
})

test('[S-T4] 页面渲染的席位文案就是 seatStateText 给的那份（同一函数，不是两套词表）', () => {
  const seat = { taskId: 'W#1', nodeId: 'W', status: 'queued', blockedReason: null, lastText: '在跑' }
  const roster = {
    engineRuns: [{ roomId: 'room-a', runId: 'run-a', taskLine: 'line-a', status: 'running', queued: false, nodes: 1 }],
    rooms: [{ id: 'room-a', name: 'G', engine: { progress: { total: 1, passed: 0 }, nodes: [], gates: [], tasks: [seat] } }],
    roomsById: { 'room-a': { id: 'room-a', name: 'G', engine: { progress: { total: 1, passed: 0 }, nodes: [], gates: [], tasks: [seat] } } },
    byId: {},
  }
  const tree = WorkflowPage({ roster })
  const row = byClass(tree, 'bt-wf-seat')[0]
  assert.ok(row !== undefined, '席位要渲染')
  assert.match(texts(row), new RegExp(seatStateText(seat)))
  // 页面里的 chip 颜色来自 seatTone
  const chip = byClass(row, 'bt-wf-chip')[0]
  assert.equal(chip?.props?.['data-tone'], seatTone(seat))
})

test('[S-T5] 页面 import 的是共享函数，不再自带一份词表', () => {
  const source = readFileSync(entry('workflow-page.js'), 'utf8')
  assert.match(source, /import \{[^}]*seatStateText[^}]*\} from '\.\/workflow-lines\.js'/s, '页面要用共享的 seatStateText')
  assert.doesNotMatch(source, /SEAT_STATUS\s*=\s*\{/, '页面不许再定义一套席位词表')
})
