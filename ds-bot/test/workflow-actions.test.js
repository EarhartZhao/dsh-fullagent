// P8 第 2 步：工作流页面上的四个动作。
//
// 服务端是唯一权威：页面只发请求，拒绝原样显示（`code — message`），绝不翻译成成功；
// 危险动作（签、停线、清理 apply、打断）都要先展开内联确认块，**只有点确认块里的
// `[data-action="confirm"]` 才发请求**。签名送的 bound 必须是卡片上渲染出来的那些 hash
// （`boundOf` 是同一份数据），页面不许自己算或缓存。
//
// 与 v1 的页面测试同一套办法：esbuild 打包 + React 桩；这里桩带**有状态的 useState**，
// 因为确认态、错误态、dry-run 清单都要经过重新渲染才看得见。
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

// A tiny hook runner: state persists across renders, and the test re-renders by calling
// the component again (no React reconciliation needed for a tree of plain elements).
function mount(props) {
  const state = []
  let cursor = 0
  const react = {
    createElement: (type, p, ...children) => ({ type, props: { ...p, children: children.flat(Infinity) } }),
    useState(initial) {
      const at = cursor++
      if (!(at in state)) state[at] = typeof initial === 'function' ? initial() : initial
      return [state[at], (value) => { state[at] = typeof value === 'function' ? value(state[at]) : value }]
    },
    useEffect() {}, useLayoutEffect() {}, useMemo: make => make(), useCallback: fn => fn,
    useRef: current => ({ current }), Fragment: Symbol('Fragment'),
  }
  const module = { exports: {} }
  runInNewContext(outputFiles[0].text, { module, exports: module.exports, require: name => (name === 'react' ? react : {}) })
  const { WorkflowPage, boundOf, refusalOf } = module.exports
  const render = () => { cursor = 0; return expand(WorkflowPage(props)) }
  return { render, boundOf, refusalOf }
}

// Function components (`h(Section, ...)`) are rendered by calling them, so a section's
// `action` prop (the clean-up button) is part of the tree the test sees.
const expand = node => {
  if (Array.isArray(node)) return node.map(expand)
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (typeof node.type === 'function') return expand(node.type(node.props))
  return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
}

// The settings shell's section renders a header `action`; PlainSection (the standalone
// fallback) does not, so the clean-up tests pass this instead.
const SectionWithAction = ({ action, title, children }) => ({
  type: 'section', props: { className: 'bt-set-section', children: [action, title, children].flat(Infinity) },
})

const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise(resolve => setTimeout(resolve, 0)) }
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
const byAction = (tree, name) => walk(tree).filter(node => node.props?.['data-action'] === name)
const confirmOf = (tree, kind) => walk(tree).find(node => node.props?.['data-confirm'] === kind)
const click = async node => { await node?.props?.onClick?.(); await flush() }

const rosterOf = ({ lines = [], rooms = [], bots = [] }) => ({
  engineRuns: lines,
  rooms,
  roomsById: Object.fromEntries(rooms.map(room => [room.id, room])),
  byId: Object.fromEntries(bots.map(bot => [bot.id, bot])),
})
const line = over => ({
  roomId: 'room-a', runId: 'run-a', taskLine: 'line-a', status: 'running', queued: false,
  queuePosition: null, ownerBot: null, pipeline: 'p', nodes: 1, budget: null, human: 0, blocked: 0,
  panelLine: '在跑 1', ...over,
})
const gateOf = over => ({
  gateId: 'G1', state: 'open',
  ask: [{ q: '这份 brief 可以签吗？', ifRejected: '退回重写' }],
  bound: [{ path: 'brief.md', sha256: 'a'.repeat(64), changed: false }],
  selfReview: [{ nodeId: 'R2', sampled: 3 }],
  ...over,
})
const engineOf = over => ({
  progress: { total: 1, passed: 0 }, nodes: [], gates: [], tasks: [], ...over,
})
const roomOf = (id, engine) => ({ id, name: `Group ${id}`, engine })
const spy = impl => {
  const calls = []
  const fn = async (...args) => { calls.push(args); return impl?.(...args) }
  fn.calls = calls
  return fn
}

test('[P8-A1] 签门禁：确认前不发请求，确认后才发，且 bound 就是界面上的 hash', async () => {
  const gate = gateOf({})
  const actions = { gateSign: spy(async () => ({ status: 'passed' })), refreshTeam: spy(async () => {}) }
  const { render, boundOf } = mount({
    roster: rosterOf({ lines: [line({})], rooms: [roomOf('room-a', engineOf({ gates: [gate] }))] }),
    actions,
  })

  let tree = render()
  const sign = byAction(tree, 'sign')[0]
  assert.ok(sign !== undefined, 'open 门禁要有签名按钮')
  tree = render()
  await click(sign)
  tree = render()
  assert.equal(actions.gateSign.calls.length, 0, '展开确认块之前不许发请求')
  assert.ok(actions.refreshTeam.calls.length >= 1, '签前要先刷新一次卡片')
  const confirm = confirmOf(tree, 'sign')
  assert.ok(confirm !== undefined, '要展开签名确认块')
  const shown = textOf(confirm).join(' ')
  assert.match(shown, /a{12}/, '确认块要复述界面上的 hash 前 12 位')

  await click(byAction(confirm, 'confirm')[0])
  tree = render()
  assert.equal(actions.gateSign.calls.length, 1, '恰好一次')
  const [roomId, gateId, bound] = actions.gateSign.calls[0]
  assert.equal(roomId, 'room-a')
  assert.equal(gateId, 'G1')
  assert.deepEqual(JSON.parse(JSON.stringify(bound)), JSON.parse(JSON.stringify(boundOf(gate))), '送上去的就是界面渲染出来的 bound')
  assert.equal(byClass(tree, 'bt-wf-notice').length, 1, '成功要有提示')
  assert.equal(byClass(tree, 'bt-wf-error').length, 0)
})

test('[P8-A2] 取消：展开后取消不发请求、不留错误/成功态', async () => {
  const actions = { gateSign: spy(async () => ({})), refreshTeam: spy(async () => {}) }
  const { render } = mount({ roster: rosterOf({ lines: [line({})], rooms: [roomOf('room-a', engineOf({ gates: [gateOf({})] }))] }), actions })
  await click(byAction(render(), 'sign')[0])
  let tree = render()
  const confirm = confirmOf(tree, 'sign')
  assert.ok(confirm !== undefined)
  // 确认块里第一个按钮是取消（提交按钮带 data-action="confirm"）
  const buttons = walk(confirm).filter(node => node.type === 'button')
  await click(buttons.find(node => node.props?.['data-action'] !== 'confirm'))
  tree = render()
  assert.equal(actions.gateSign.calls.length, 0, '取消不许发请求')
  assert.equal(confirmOf(tree, 'sign'), undefined, '确认块要收起')
  assert.equal(byClass(tree, 'bt-wf-error').length, 0)
  assert.equal(byClass(tree, 'bt-wf-notice').length, 0)
})

test('[P8-A3] 失败只进局部错误态：code 原样、列表与节点网格仍在、不出成功态', async () => {
  const failure = Object.assign(new Error('Gate "G1": Artifact "brief.md" changed after the signature was prepared.'), { code: 'StaleArtifact' })
  const actions = { gateSign: spy(async () => { throw failure }), refreshTeam: spy(async () => {}) }
  const { render } = mount({
    roster: rosterOf({ lines: [line({})], rooms: [roomOf('room-a', engineOf({ gates: [gateOf({})], nodes: [{ id: 'W', kind: 'work', status: 'active' }] }))] }),
    actions,
  })
  await click(byAction(render(), 'sign')[0])
  await click(byAction(render(), 'confirm')[0])
  const tree = render()
  const error = byClass(tree, 'bt-wf-error')[0]
  assert.ok(error !== undefined, '要有局部错误条')
  assert.equal(textOf(byClass(error, 'bt-wf-code')[0]).join(''), 'StaleArtifact', 'code 必须原样')
  assert.match(textOf(error).join(' '), /changed after the signature was prepared/)
  assert.equal(byClass(tree, 'bt-wf-notice').length, 0, '失败不许出现成功态')
  assert.equal(byClass(tree, 'bt-wf-line').length, 1, '线列表仍在')
  assert.equal(byClass(tree, 'bt-wf-node').length, 1, '节点网格仍在')
})

test('[P8-A4] 清理两步：check 只 dry-run，apply 才传 apply:true，且 after 重查一次', async () => {
  const dry = {
    apply: false,
    candidates: [{ roomId: 'room-b', runId: 'run-b', kind: 'finished', bytes: 96, dir: '/b' }],
    skipped: [{ roomId: 'room-a', runId: 'run-a', kind: 'live', bytes: 10, dir: '/a' }],
    totalBytes: 96,
    trash: { count: 0, bytes: 0 },
  }
  const applied = { apply: true, moved: [{ from: '/b', to: '/b/.trash/b-1', bytes: 96, roomId: 'room-b', kind: 'finished' }], totalBytes: 96, skipped: [], trash: { count: 1, bytes: 96 }, restore: 'mv "<to>" "<from>"' }
  const engineClean = spy(async (arg) => (arg?.apply === true ? applied : dry))
  const { render } = mount({
    roster: rosterOf({ lines: [line({})], rooms: [roomOf('room-a', engineOf({}))] }),
    actions: { engineClean, refreshTeam: spy(async () => {}) },
    Section: SectionWithAction,
  })

  await click(byAction(render(), 'clean-check')[0])
  let tree = render()
  assert.equal(engineClean.calls.length, 1)
  assert.notEqual(engineClean.calls[0][0]?.apply, true, 'check 只许 dry-run')
  const all = textOf(tree).join(' ')
  assert.match(all, /run-b/, '候选要渲染出来')
  assert.match(all, /Not deleted|不会删/, 'skipped 要标「不会删」')

  await click(byAction(tree, 'clean-apply')[0])
  tree = render()
  assert.equal(engineClean.calls.length, 1, 'apply 确认前不许再发请求')
  assert.ok(confirmOf(tree, 'clean') !== undefined, 'apply 要二次确认')
  await click(byAction(confirmOf(tree, 'clean'), 'confirm')[0])
  tree = render()
  const appliedCalls = engineClean.calls.filter(args => args[0]?.apply === true)
  assert.equal(appliedCalls.length, 1, '恰好一次 apply')
  assert.equal(engineClean.calls.length, 3, 'apply 之后自动重查一次 dry-run')
  assert.notEqual(engineClean.calls.at(-1)[0]?.apply, true, '重查必须是 dry-run')
  assert.equal(byClass(tree, 'bt-wf-notice').length, 1)
})

test('[P8-A5] 停线：确认前不发请求；确认后只发这一条线', async () => {
  const engineStopLine = spy(async () => ({ status: 'failed', released: 0 }))
  const { render } = mount({ roster: rosterOf({ lines: [line({})], rooms: [roomOf('room-a', engineOf({}))] }), actions: { engineStopLine, refreshTeam: spy(async () => {}) } })
  await click(byAction(render(), 'stop')[0])
  let tree = render()
  assert.equal(engineStopLine.calls.length, 0)
  assert.ok(confirmOf(tree, 'stop') !== undefined)
  await click(byAction(confirmOf(tree, 'stop'), 'confirm')[0])
  tree = render()
  assert.equal(engineStopLine.calls.length, 1)
  assert.equal(engineStopLine.calls[0][0]?.roomId, 'room-a')
  assert.equal(byClass(tree, 'bt-wf-notice').length, 1)
})

test('[P8-A6] 打断席位：确认块显示 lastText；确认后 interruptSeat 收到 taskId', async () => {
  const seat = { taskId: 'W#1', nodeId: 'W', status: 'queued', lastText: '正在读 brief', blockedReason: null }
  const interruptSeat = spy(async () => ({}))
  const { render } = mount({
    roster: rosterOf({ lines: [line({})], rooms: [roomOf('room-a', engineOf({ tasks: [seat] }))] }),
    actions: { interruptSeat, refreshTeam: spy(async () => {}) },
  })
  await click(byAction(render(), 'interrupt')[0])
  let tree = render()
  assert.equal(interruptSeat.calls.length, 0)
  const confirm = confirmOf(tree, 'interrupt')
  assert.ok(confirm !== undefined)
  assert.match(textOf(confirm).join(' '), /正在读 brief/, '确认块要给人席位最后一句')
  await click(byAction(confirm, 'confirm')[0])
  tree = render()
  assert.equal(interruptSeat.calls.length, 1)
  assert.deepEqual(interruptSeat.calls[0], ['room-a', 'W#1'])
  assert.equal(byClass(tree, 'bt-wf-notice').length, 1)
})

test('[P8-A7] 重试：blocked 的人打断节点直接 retry（一次），不要确认块', async () => {
  const retryNode = spy(async () => ({}))
  const { render } = mount({
    roster: rosterOf({
      lines: [line({})],
      rooms: [roomOf('room-a', engineOf({ nodes: [{ id: 'W', kind: 'work', status: 'blocked', blockedReason: 'human_decision', attempt: 1, interrupted: { by: 'human' } }] }))],
    }),
    actions: { retryNode, refreshTeam: spy(async () => {}) },
  })
  const tree = render()
  await click(byAction(tree, 'retry')[0])
  assert.equal(retryNode.calls.length, 1)
  assert.deepEqual(retryNode.calls[0], ['room-a', 'W'])
  assert.equal(confirmOf(render(), 'retry'), undefined)
})

test('[P8-A8] 按钮可见性只是提示：状态不对就不画（权限在服务端，端点用例覆盖）', async () => {
  const { render } = mount({
    roster: rosterOf({
      lines: [line({ status: 'completed' })],
      rooms: [roomOf('room-a', engineOf({
        gates: [gateOf({ state: 'signed' })],
        nodes: [{ id: 'W', kind: 'work', status: 'blocked', blockedReason: 'failed' }],
        tasks: [{ taskId: 'W#1', nodeId: 'W', status: 'reported', lastText: '做完了' }],
      }))],
    }),
    actions: { refreshTeam: spy(async () => {}) },
  })
  const tree = render()
  assert.equal(byAction(tree, 'sign').length, 0, '已签的门禁不画签名按钮')
  assert.equal(byAction(tree, 'interrupt').length, 0, '已完成的席位不画打断')
  assert.equal(byAction(tree, 'retry').length, 0, '非人打断的 blocked 不画重试')
  assert.equal(byAction(tree, 'stop').length, 0, '已结束的线不画停线')
})

test('[P8-A9] 纯函数与只读边界：boundOf 过滤空值、refusalOf 原样映射；页面不算 hash', async () => {
  const { boundOf, refusalOf } = mount({ roster: rosterOf({}), actions: {} })
  // 这些对象来自 vm 里的另一个 realm，deepStrictEqual 会比 prototype；走 JSON 归一化。
  const plain = value => JSON.parse(JSON.stringify(value))
  assert.deepEqual(plain(boundOf({ bound: [{ path: 'a.md', sha256: 'f'.repeat(64) }, { path: '', sha256: 'x' }, { path: 'b.md' }] })),
    [{ path: 'a.md', sha256: 'f'.repeat(64) }], '只送有 path 与 hash 的绑定')
  assert.deepEqual(plain(refusalOf({ code: 'StaleArtifact', message: '变了' })), { code: 'StaleArtifact', message: '变了' })
  assert.equal(refusalOf(undefined).code, 'bot/error', '没有 code 也要有错误态')
  assert.doesNotMatch(source, /sha256\s*\(|createHash|digest\s*\(/, '页面不许自己算 hash')
})
