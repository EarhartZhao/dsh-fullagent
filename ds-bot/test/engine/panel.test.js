// M2 §5: the panel is a pure projection of run state. These cases pin the five rules
// the plan calls machine-assertable: grouping, line order and separators, ordering
// inside a group, upstream folding by root cause, and tone.
//
// The waiting-time source is not named in the plan, so every fixture sets the same
// value on every candidate field (gate.openedAt, node.activatedAt / blockedAt,
// task.updatedAt). A panel that reads the per-node moment gets the same number from
// any of them; a panel that reads a single global timestamp cannot.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { panel } from '../../src/host/engine/panel.js'

const NOW = 10_000_000
const MIN = 60_000

// One node of the fixture. `wait` is how long it has been waiting, in ms.
function node(id, { kind = 'work', status = 'blocked', reason = 'failed', needs = [], wait = 0, owner = 'pm' } = {}) {
  const at = NOW - wait
  return {
    id, kind, owner, needs, outputs: [`${id}.md`], dod: {}, checklist: [],
    status, blockedReason: reason, attempt: 1, taskId: `${id}#1`, artifacts: [],
    activatedAt: at, blockedAt: at, updatedAt: at,
  }
}

// The gate object a `gate` node carries. Same waiting moment as its node.
function gateOf(n, { bind = [] } = {}) {
  return {
    id: n.id, state: 'open', approver: 'human', ask: n.ask ?? [], binds: bind,
    rejectTargets: n.needs, decision: null, baseline: [],
    openedAt: n.activatedAt,
  }
}

function stateOf(nodes, { running = 0, budget = null, tasks = [], status = 'running' } = {}) {
  const nodesById = {}
  const gates = {}
  const taskById = {}
  for (const n of nodes) {
    nodesById[n.id] = n
    if (n.kind === 'gate') gates[n.id] = gateOf(n, { bind: n.needs.map(need => `${need}.md`) })
    taskById[`${n.id}#1`] = { id: `${n.id}#1`, nodeId: n.id, status: 'working', owner: n.owner, updatedAt: n.activatedAt }
  }
  for (const task of tasks) taskById[task.id] = task
  return {
    runId: 'run-panel', status, seq: 10, updatedAt: NOW,
    // 预算在 state 上：它来自 run 的 token 统计，不是 pipeline 定义的一部分。
    ...(budget === null ? {} : { budget }),
    pipeline: {
      pipeline: 'panel', version: 1, policyVersion: 1,
      quota: { tasksPerAgent: 20, workersPerTask: 4, depth: 3, globalRunning: 50 },
      nodes: nodes.map(n => ({
        id: n.id, kind: n.kind, owner: n.owner, needs: n.needs, outputs: n.outputs,
        ask: n.ask ?? [], binds: n.kind === 'gate' ? n.needs.map(need => `${need}.md`) : [],
        rejectTargets: n.needs, dod: {}, checklist: [],
      })),
      checks: [],
    },
    nodes: nodesById,
    nodeOrder: nodes.map(n => n.id),
    gates, tasks: taskById, artifacts: {}, attention: {},
    quota: { running },
  }
}

const groupOf = (view, id) => (view.groups ?? []).find(group => group.id === id)

test('[P1] 分组与 line：human = human_gate + human_decision，failed = failed + blocked_external', () => {
  // G1 挡着 3 个下游（upstream），D1 在等一个人决定，F1 失败，E1 外部阻塞，
  // Q1 在配额里排队，T1 停滞，3 个在跑。
  const nodes = [
    node('S0', { status: 'passed', reason: null, wait: 5 * MIN }),
    node('G1', { kind: 'gate', status: 'active', reason: 'human_gate', needs: ['S0'], wait: 2 * MIN }),
    node('S1', { status: 'stale', reason: 'upstream', needs: ['G1'], wait: 2 * MIN }),
    node('S2', { status: 'stale', reason: 'upstream', needs: ['S1'], wait: 2 * MIN }),
    node('S3', { status: 'stale', reason: 'upstream', needs: ['S1'], wait: 2 * MIN }),
    node('D1', { status: 'blocked', reason: 'human_decision', needs: ['S0'], wait: 3 * MIN }),
    node('F1', { status: 'blocked', reason: 'failed', needs: ['S0'], wait: 4 * MIN }),
    node('E1', { status: 'blocked', reason: 'blocked_external', needs: ['S0'], wait: 4 * MIN }),
    node('Q1', { status: 'blocked', reason: 'quota', needs: ['S0'], wait: 5 * MIN }),
    node('T1', { status: 'blocked', reason: 'stalled', needs: ['S0'], wait: 6 * MIN }),
    node('R1', { status: 'active', reason: null, needs: ['S0'], wait: MIN }),
    node('R2', { status: 'active', reason: null, needs: ['S0'], wait: MIN }),
    node('R3', { status: 'active', reason: null, needs: ['S0'], wait: MIN }),
  ]
  const view = panel(stateOf(nodes, { running: 3, budget: 0.41 }), { now: NOW })

  assert.equal(view.head.human, 2, 'human = human_gate + human_decision')
  assert.equal(view.head.quota, 1)
  assert.equal(view.head.running, 3)
  assert.equal(view.head.blocked, 6, 'blocked = failed 组(failed+blocked_external) + upstream + stalled，不重复算 human/quota')
  assert.equal(view.head.budget, 0.41)
  assert.equal(groupOf(view, 'failed').count, 2, 'failed 组含 failed + blocked_external')
  assert.equal(groupOf(view, 'upstream').count, 3)
  assert.equal(groupOf(view, 'quota').count, 1)
  assert.equal(groupOf(view, 'stalled').count, 1)

  assert.equal(view.line, '等你处理 2 · 卡住 6 · 配额排队 1 · 在跑 3 · 预算 41%')
})

test('[P2] human 为 0 时不出这一段；budget 为 null 时不出预算段（不编造数字）', () => {
  const nodes = [
    node('F1', { status: 'blocked', reason: 'failed', wait: MIN }),
    node('R1', { status: 'active', reason: null, wait: MIN }),
  ]
  const view = panel(stateOf(nodes, { running: 1 }), { now: NOW })

  assert.equal(view.head.human, 0)
  assert.equal(view.head.budget, null)
  assert.equal(groupOf(view, 'human').count, 0, 'human 组可为空壳，但计数必须是 0')
  assert.ok(!view.line.includes('等你处理'), 'human 为 0 时不出这一段')
  assert.ok(!view.line.includes('预算'), 'budget 为 null 时不出预算段')
  assert.equal(view.line, '卡住 1 · 在跑 1')
})

test('[P3] 组内按 waitingMs × (1 + downstream) 降序，同分按 nodeId', () => {
  // 下游按 needs 关系算：G1 的下游是 S1 → S2 两个。
  const nodes = [
    node('S0', { status: 'passed', reason: null, wait: 9 * MIN }),
    node('G1', { kind: 'gate', status: 'active', reason: 'human_gate', needs: ['S0'], wait: 10 * MIN }),
    node('S1', { status: 'stale', reason: 'upstream', needs: ['G1'], wait: 10 * MIN }),
    node('S2', { status: 'stale', reason: 'upstream', needs: ['S1'], wait: 10 * MIN }),
    // 没有下游、但等得更久：20min × 1 = 1,200,000 < G1 的 10min × 3 = 1,800,000
    node('G2', { kind: 'gate', status: 'active', reason: 'human_gate', needs: ['S0'], wait: 20 * MIN }),
    // 同分同下游：按 nodeId 字典序
    node('D-b', { status: 'blocked', reason: 'human_decision', needs: ['S0'], wait: MIN }),
    node('D-a', { status: 'blocked', reason: 'human_decision', needs: ['S0'], wait: MIN }),
  ]
  const view = panel(stateOf(nodes, { running: 0 }), { now: NOW })
  const human = groupOf(view, 'human')
  assert.deepEqual(human.items.map(item => item.nodeId), ['G1', 'G2', 'D-a', 'D-b'])
  assert.equal(human.items[0].waitingMs, 10 * MIN)
  assert.equal(human.items[0].downstream, 2)
  assert.equal(human.items[1].waitingMs, 20 * MIN)
  assert.equal(human.items[1].downstream, 0)
})

test('[P4] upstream 按根因折叠：同一根因一行，folds 给出 blockedCount', () => {
  // U1 是被外部阻塞的根因，两个节点直接挂在它下面；U2 是另一条根因链。
  const nodes = [
    node('U1', { status: 'blocked', reason: 'blocked_external', needs: [], wait: 5 * MIN }),
    node('A1', { status: 'blocked', reason: 'upstream', needs: ['U1'], wait: 4 * MIN }),
    node('A2', { status: 'blocked', reason: 'upstream', needs: ['U1'], wait: 4 * MIN }),
    node('A3', { status: 'blocked', reason: 'upstream', needs: ['A1'], wait: 3 * MIN }),
    node('U2', { status: 'blocked', reason: 'failed', needs: [], wait: 5 * MIN }),
    node('B1', { status: 'blocked', reason: 'upstream', needs: ['U2'], wait: 2 * MIN }),
  ]
  const view = panel(stateOf(nodes, { running: 0 }), { now: NOW })
  const folds = (view.folds ?? []).map(fold => ({ root: fold.root, blockedCount: fold.blockedCount, items: [...fold.items].sort() }))
    .sort((a, b) => a.root.localeCompare(b.root))

  assert.deepEqual(folds, [
    { root: 'U1', blockedCount: 3, items: ['A1', 'A2', 'A3'] },
    { root: 'U2', blockedCount: 1, items: ['B1'] },
  ])
  assert.equal(groupOf(view, 'upstream').count, 4, 'upstream 组仍是 4 个节点')
})

test('[P5] tone：有 human / failed → 红；只有 external / quota / stalled → 黄', () => {
  const red = panel(stateOf([
    node('G1', { kind: 'gate', status: 'active', reason: 'human_gate', wait: MIN }),
    node('F1', { status: 'blocked', reason: 'failed', wait: MIN }),
  ], { running: 0 }), { now: NOW })
  assert.equal(red.tone, 'red', '有 human_gate 就是红')
  assert.equal(groupOf(red, 'human').tone, 'red')
  assert.equal(groupOf(red, 'failed').tone, 'red')

  const yellow = panel(stateOf([
    node('E1', { status: 'blocked', reason: 'blocked_external', wait: MIN }),
    node('Q1', { status: 'blocked', reason: 'quota', wait: MIN }),
    node('T1', { status: 'blocked', reason: 'stalled', wait: MIN }),
  ], { running: 0 }), { now: NOW })
  assert.equal(yellow.tone, 'yellow', '只有 external/quota/stalled 就是黄')
  assert.equal(groupOf(yellow, 'quota').tone, 'yellow')
  assert.equal(groupOf(yellow, 'stalled').tone, 'yellow')

  // 仅 running：灰（tone 落在 panel 根上，这是 §5 唯一能放 gray 的位置）。
  const gray = panel(stateOf([node('R1', { status: 'active', reason: null, wait: MIN })], { running: 1 }), { now: NOW })
  assert.equal(gray.head.running, 1)
  assert.equal(gray.tone, 'gray')
  assert.equal(gray.line, '在跑 1')
})

// §14.5 闭眼测试的机器版：20 个 task、只有 G3 卡着，签了它下面 4 个节点会起来。
test('[P6] 20-Task fixture：从 folds / groups 能读出「只有 G3 卡着，签了 4 个会起来」', () => {
  const nodes = [
    node('S0', { status: 'passed', reason: null, wait: 30 * MIN }),
    node('G3', { kind: 'gate', status: 'active', reason: 'human_gate', needs: ['S0'], wait: 25 * MIN }),
    node('S1', { status: 'stale', reason: 'upstream', needs: ['G3'], wait: 25 * MIN }),
    node('S2', { status: 'stale', reason: 'upstream', needs: ['S1'], wait: 25 * MIN }),
    node('S3', { status: 'stale', reason: 'upstream', needs: ['S2'], wait: 25 * MIN }),
    node('S4', { status: 'stale', reason: 'upstream', needs: ['G3'], wait: 25 * MIN }),
    // 另外 19 个 task 在跑（S0 已 passed，任务停在 reported）
    ...Array.from({ length: 14 }, (_, i) => node(`R${i + 1}`, { status: 'active', reason: null, needs: ['S0'], wait: MIN })),
  ]
  const runningTasks = Array.from({ length: 14 }, (_, i) => ({
    id: `R${i + 1}#1`, nodeId: `R${i + 1}`, status: 'working', owner: 'pm', updatedAt: NOW - MIN,
  }))
  const view = panel(stateOf(nodes, { running: 14, tasks: runningTasks }), { now: NOW })

  assert.equal(Object.keys(stateOf(nodes, { running: 14, tasks: runningTasks }).tasks).length, 20, '夹具正好 20 个 task')
  assert.equal(view.head.human, 1, '只有 G3 在等人')
  assert.equal(view.head.blocked, 4, '被 G3 挡住的是 4 个')
  assert.equal(view.line, '等你处理 1 · 卡住 4 · 在跑 14')

  const fold = (view.folds ?? []).find(item => item.root === 'G3')
  assert.ok(fold !== undefined, 'folds 必须按根因给出 G3')
  assert.equal(fold.blockedCount, 4, '签了 G3，这 4 个节点会起来')
  assert.deepEqual([...fold.items].sort(), ['S1', 'S2', 'S3', 'S4'])
  const humanItem = groupOf(view, 'human').items[0]
  assert.equal(humanItem.nodeId, 'G3')
  assert.equal(humanItem.downstream, 4)
})

// §5 规则 6：面板是投影，不是第二个真相源。同一份 state 必须得到同一份面板；
// state 一变（新事件），面板必须跟着变——不能缓存一串数字。
test('[P7] panel 是纯投影：同输入同输出，state 一变就跟着变', () => {
  const build = status => stateOf([
    node('F1', { status, reason: status === 'blocked' ? 'failed' : null, wait: MIN }),
  ], { running: 0 })

  const a = panel(build('blocked'), { now: NOW })
  const b = panel(build('blocked'), { now: NOW })
  assert.deepEqual(a, b, '同一份 state 必须得到同一份面板')
  assert.equal(a.head.blocked, 1)

  const passed = panel(build('passed'), { now: NOW })
  assert.equal(passed.head.blocked, 0, 'F1 过了之后不该再被算作卡住')
  assert.equal(passed.line, '没有进行中的节点')
})

// 规则 2 的防线：gate.state === 'open' 只说明上次打开过，不说明此刻能签。
// 上游还没通过时它等的是上游，人签了也只会被 core 拒。
test('[P8] gate 标着 open 但上游没过：算 upstream，不算等你签', () => {
  const nodes = [
    node('S0', { status: 'stale', reason: 'upstream', wait: MIN }),
    node('G2', { kind: 'gate', status: 'stale', reason: 'upstream', needs: ['S0'], wait: MIN }),
  ]
  const state = stateOf(nodes, { running: 0 })
  state.gates.G2.state = 'open' // 旧事件或异常序列留下的形状

  const view = panel(state, { now: NOW })
  assert.equal(view.head.human, 0, '签不了的 gate 不能算「等你处理」')
  assert.equal(groupOf(view, 'human').count, 0)
  assert.ok(groupOf(view, 'upstream').items.some(item => item.nodeId === 'G2'))
})

// 真项目 G1 打回后：目标节点 S1 变成 active（正在重跑），它的 23 个下游 stale 各自成了
// 根（blockedCount:1），面板上没有任何一行能说清「S1 挡了多少」。根因必须沿 needs
// 找最近一个「还没通过」的祖先，而不是只认带 blockedReason 的祖先。
test('[P9] 目标节点 active 时，下游仍折叠到它：一行 root + blockedCount', () => {
  const nodes = [
    node('S0', { status: 'passed', reason: null, wait: 30 * MIN }),
    node('S1', { status: 'active', reason: null, needs: ['S0'], wait: 10 * MIN }),
    node('S2', { status: 'stale', reason: 'upstream', needs: ['S1'], wait: 10 * MIN }),
    node('S3', { status: 'stale', reason: 'upstream', needs: ['S2'], wait: 10 * MIN }),
    node('S4', { status: 'stale', reason: 'upstream', needs: ['S1'], wait: 10 * MIN }),
  ]
  const view = panel(stateOf(nodes, { running: 1 }), { now: NOW })

  assert.equal(groupOf(view, 'upstream').count, 3, 'upstream 组仍是 3 个节点')
  assert.deepEqual(view.folds, [{ root: 'S1', blockedCount: 3, items: ['S2', 'S3', 'S4'] }], '只有一行，根因是 S1')
  assert.deepEqual(view.folds[0].items.slice().sort(), ['S2', 'S3', 'S4'])

  // 反面：没有「还没通过」的祖先时，不该凭空折出一个根。
  const passed = panel(stateOf([
    node('S0', { status: 'passed', reason: null, wait: 30 * MIN }),
    node('S1', { status: 'passed', reason: null, needs: ['S0'], wait: 20 * MIN }),
    node('S2', { status: 'pending', reason: null, needs: ['S1'], wait: 20 * MIN }),
  ], { running: 0 }), { now: NOW })
  assert.equal(groupOf(passed, 'upstream').count, 0)
  assert.deepEqual(passed.folds, [])
})

// A run that has ended must not claim work: the journal's running counter and its quota
// group keep their last values, so the panel is where the contradiction would show.
test('[P10] 已结束的 run 不报在跑/排队；暂停的 run 按事实报', () => {
  const nodes = [
    node('S0', { status: 'passed', reason: null, wait: 5 * MIN }),
    node('Q1', { status: 'blocked', reason: 'quota', needs: ['S0'], wait: 5 * MIN }),
  ]
  const failed = panel(stateOf(nodes, { running: 2, status: 'failed' }), { now: NOW })
  assert.equal(failed.head.running, 0, 'failed 的 run 不可能在跑')
  assert.equal(failed.head.quota, 0, 'failed 的 run 也不会排队')
  assert.doesNotMatch(failed.line, /在跑|配额排队/)

  const completed = panel(stateOf(nodes, { running: 2, status: 'completed' }), { now: NOW })
  assert.equal(completed.head.running, 0, 'completed 的 run 不可能在跑')
  assert.equal(completed.head.quota, 0, 'completed 的 run 不可能排队')

  // Paused is not ended: the tasks are still alive, so the numbers are the truth.
  const paused = panel(stateOf(nodes, { running: 2, status: 'paused' }), { now: NOW })
  assert.equal(paused.head.running, 2, '暂停的任务还活着，照实报')
  assert.equal(paused.head.quota, 1, '排队的节点仍然在队列里')
  assert.match(paused.line, /在跑 2/)
})
