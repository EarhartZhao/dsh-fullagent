// M0 contract suite — 25 behavioural cases (①–㉕) + X1 static boundary check.
// Titles start with [id]; `node coverage.mjs` builds §14.1's table from this file.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { assertReplay, engine, escalationsOf, gateState, nodeStatus, refusal, taskOf, world } from './harness.js'

const sha = text => createHash('sha256').update(text).digest('hex')

// ---------------------------------------------------------------------------
// Fixtures (TECHNICAL-DESIGN.md §7.1, a2e80d1)
// ---------------------------------------------------------------------------
const DOD = {
  'artifact-exists': { cmd: 'node tools/artifact-exists.mjs {artifact}', expectExit: 0, timeoutMs: 60000, onFail: 'artifact missing' },
  'check-acceptance': { cmd: 'node tools/check-acceptance.mjs {artifact}', expectExit: 0, timeoutMs: 60000, onFail: 'acceptance missing' },
}
// 默认值变更时，既有用例要先分清自己在钉什么：
// - 钉「缺省行为」的用例不许加开关（peer_send 默认拒绝由 integration 的 [P6-P1] 钉）；
// - 钉「显式开启后的能力」的用例必须显式写上开关，否则测到的已经不是那个能力。
// 这里 ③⑫⑬㉕ 是对话预算/边链用例，钉的是 peerToPeer: true 之后的能力。
const pipeline = (nodes, extra = {}) => ({
  pipeline: 'test', version: 1, policyVersion: 7,
  quota: { tasksPerAgent: 20, workersPerTask: 4, depth: 3, globalRunning: 20 },
  dodRegistry: DOD,
  dialog: { pairLimit: 20, rootLimit: 100, hopLimit: 8, taskLimit: 60 },
  nodes,
  ...extra,
})

const work = (id, owner, needs = [], extra = {}) => ({
  id, owner, needs, kind: 'work', outputs: [`${id}.md`],
  dod: { machine: ['artifact-exists'] },
  ...extra,
})
const review = (id, owner, needs, reviewOf, extra = {}) => ({
  id, owner, needs, kind: 'review', reviewOf,
  outputs: [`reviews/${id}.yaml`],
  checklist: ['不可测条目', '验收覆盖', '边界与异常'],
  checklistFrom: 'pipeline',
  ...extra,
})
const gate = (id, needs, extra = {}) => ({
  id, kind: 'gate', approver: 'human', needs,
  binds: needs.map(need => `${need}.md`),
  ask: [{ question: '范围对不对', ifRejected: '退回去重做' }], rejectTargets: [],
  ...extra,
})

async function started(t, nodes, extra = {}) {
  const w = await world(t, pipeline(nodes, extra))
  const run = w.start()
  assert.equal(run.error, undefined, `start failed: ${run.error?.code ?? run.error?.message}`)
  return w
}

const activate = (w, nodeId) => w.attempt(() => w.core.activate(w.snapshot(), nodeId))

function report(w, nodeId, extra = {}) {
  const node = w.def.nodes.find(item => item.id === nodeId)
  const artifacts = (node.outputs ?? []).map(path => ({ path, sha256: sha(path) }))
  const checks = (node.dod?.machine ?? []).map(id => ({ id, exitCode: 0 }))
  const gateNode = node.kind === 'gate'
  return w.core.report(w.snapshot(), {
    nodeId, ...(gateNode ? {} : { taskId: w.taskIdOf(nodeId) }), kind: 'ready',
    evidence: `${nodeId} done`, artifacts, checks,
    ...extra,
  })
}
const ready = (w, nodeId, extra = {}) => w.attempt(() => report(w, nodeId, extra))
const prepare = (w, nodeId, extra = {}) => {
  const result = ready(w, nodeId, extra)
  assert.equal(result.error, undefined, `${nodeId} should complete: ${result.error?.code ?? result.error?.message}`)
  return result
}
const checklist = (status = 'pass', evidence = 'A.md:12') =>
  ['不可测条目', '验收覆盖', '边界与异常'].map(id => ({ id, status, evidence }))

// ---------------------------------------------------------------------------
// 状态与并发（①②③⑫）
// ---------------------------------------------------------------------------
test('[①] 单写者：snapshot(events) 与 replay(events) 全等，seq 连续', async (t) => {
  const w = await started(t, [work('A', 'frontend'), work('B', 'backend', ['A']), work('C', 'ops')])
  assertReplay(w, assert)
  const seqs = w.known().map(entry => entry.seq)
  assert.deepEqual(seqs, Array.from({ length: seqs.length }, (_, index) => index + 1))
  assert.equal(nodeStatus(w.snapshot(), 'C'), 'active')
  assert.equal(nodeStatus(w.snapshot(), 'B'), 'pending', 'B 必须等 A')
})

test('[②] 20 个 Task 同时提交不丢更新，重投同 id 只生效一次', async (t) => {
  const nodes = Array.from({ length: 20 }, (_, index) => work(`N${index}`, `role${index}`))
  const w = await started(t, nodes)
  const snapshot = w.snapshot()
  // Each task computes its report from the same snapshot, then the single writer commits
  // them one by one: nothing may be lost between the reads and the writes.
  const batches = nodes.map((node, index) => w.core.report(snapshot, {
    nodeId: node.id, taskId: snapshot.nodes[node.id].taskId, kind: 'ready',
    evidence: 'done', artifacts: [{ path: `${node.id}.md`, sha256: sha(node.id) }],
    checks: [{ id: 'artifact-exists', exitCode: 0 }], id: `evt-${index}`,
  }))
  for (const batch of batches) w.journal.commit(() => batch)

  assert.equal(w.known().filter(entry => entry.kind === 'task.reported').length, 20, '20 个报告必须全部落盘')
  assert.equal(Object.values(w.snapshot().nodes).filter(node => node.status === 'passed').length, 20)
  const seqs = w.known().map(entry => entry.seq)
  assert.deepEqual(seqs, Array.from({ length: seqs.length }, (_, index) => index + 1), 'seq 不得跳号或重号')
  assertReplay(w, assert)

  // 送达重试：同一个事件 id 再 append 一次，必须是 no-op。
  const before = w.known().length
  const first = w.journal.append({ id: 'dup-1', kind: 'node.updated', nodeId: 'N0' })
  const duplicate = w.journal.append({ id: 'dup-1', kind: 'node.updated', nodeId: 'N0' })
  assert.equal(first.duplicate, false)
  assert.equal(duplicate?.duplicate, true, 'append 必须在临界区内按 id 去重')
  assert.equal(w.known().length, before + 1, '重投不得追加事件')
  // 重放/重试也可能一次交来同一批事件：commit 本身也必须去重，而不是靠调用方。
  w.journal.commit(() => [
    { id: 'dup-2', kind: 'node.updated', nodeId: 'N0' },
    { id: 'dup-2', kind: 'node.updated', nodeId: 'N0' },
  ])
  assert.equal(w.known().filter(entry => entry.id === 'dup-2').length, 1, 'commit 批量里的同 id 事件只能落一条')
})

test('[③] 预算在提交路径上不被击穿：20 条对话只收 6 条', async (t) => {
  const w = await started(t, [work('A', 'frontend'), work('B', 'backend')], { dialog: { pairLimit: 6, rootLimit: 100, hopLimit: 8, taskLimit: 60, peerToPeer: true } })
  const from = w.taskIdOf('A')
  const to = w.taskIdOf('B')
  let accepted = 0
  for (let index = 0; index < 20; index++) {
    const result = w.attempt(() => w.core.peer(w.snapshot(), { from, to, path: [from], text: `第 ${index} 条` }))
    if (result.error === undefined) accepted += 1
  }
  assert.equal(accepted, 6, '上限 6，多一条都不行')
  assert.equal(w.known().filter(entry => entry.kind === 'peer.message').length, 6)
  assert.equal(w.snapshot().pairs[`${[from, to].sort().join('|')}`], 6)
})

test('[⑫] 对话计数按 Task 对累计，回复计入同一对', async (t) => {
  const w = await started(t, [work('A', 'frontend'), work('B', 'backend')], {
    dialog: { pairLimit: 20, rootLimit: 100, hopLimit: 8, taskLimit: 60, peerToPeer: true },
  })
  const from = w.taskIdOf('A')
  const to = w.taskIdOf('B')
  assert.equal(w.attempt(() => w.core.peer(w.snapshot(), { from, to, path: [from], kind: 'request' })).error, undefined)
  assert.equal(w.attempt(() => w.core.peer(w.snapshot(), { from: to, to: from, path: [from, to], kind: 'reply' })).error, undefined)
  const pairs = w.snapshot().pairs
  assert.equal(Object.values(pairs).reduce((sum, count) => sum + count, 0), 2)
  assert.equal(pairs[[from, to].sort().join('|')], 2, '同一对只占一个计数')
})

// ---------------------------------------------------------------------------
// 重建（④⑤⑥⑦㉒㉓）
// ---------------------------------------------------------------------------
const lose = w => w.journal.append({ kind: w.events.EVENT.TASK_LOST, taskId: w.taskIdOf('A'), reason: 'gone' })
const say = (w, id, text) => w.attempt(() => w.core.userMessage(w.snapshot(), { taskId: w.taskIdOf('A'), messageId: id, text }))

test('[④] 重建只补投未送达的消息', async (t) => {
  const w = await started(t, [work('A', 'frontend')])
  lose(w)
  say(w, 'm1', '改成 X')
  say(w, 'm2', '已读')
  w.journal.commit(() => w.core.deliver(w.snapshot(), { taskId: w.taskIdOf('A'), messageIds: ['m2'] }))
  const result = w.journal.commit(() => w.core.rebuild(w.snapshot(), { taskId: w.taskIdOf('A') }))
  assert.deepEqual(result.redeliver.flatMap(item => item.messages.map(message => message.id)), ['m1'], '已送达的 m2 不得再投')
})

test('[⑤] 重建不动 workers 配额，代际加一', async (t) => {
  const w = await started(t, [work('A', 'frontend')])
  const before = structuredClone(taskOf(w.snapshot(), w.taskIdOf('A')).workers)
  lose(w)
  w.journal.commit(() => w.core.rebuild(w.snapshot(), { taskId: w.taskIdOf('A') }))
  const after = taskOf(w.snapshot(), w.taskIdOf('A'))
  assert.deepEqual(after.workers, before, 'rebuild 不得重置 worker 计数')
  assert.equal(after.generation, 1, 'generation 必须加一')
})

test('[⑥] task.lost：任务不再假装在跑，blockedReason 由引擎给', async (t) => {
  const w = await started(t, [work('A', 'frontend')])
  lose(w)
  const task = taskOf(w.snapshot(), w.taskIdOf('A'))
  assert.equal(task.status, 'lost')
  assert.equal(w.snapshot().nodes.A.blockedReason, 'failed', 'lost 归 failed 组，不是 running')
})

test('[⑦] 重建恢复同一身份与授权，事件指向丢失点', async (t) => {
  const w = await started(t, [work('A', 'frontend')])
  const taskId = w.taskIdOf('A')
  lose(w)
  const fromSeq = w.snapshot().seq
  w.journal.commit(() => w.core.rebuild(w.snapshot(), { taskId }))
  const rebuilt = w.known().find(entry => entry.kind === 'task.rebuilt')
  assert.equal(rebuilt.fromSeq, fromSeq, '重建事件必须记录从哪条事件接着来')
  assert.equal(taskOf(w.snapshot(), taskId).nodeId, 'A')
  assert.equal(taskOf(w.snapshot(), taskId).status, 'queued')
})

test('[㉒] 重建窗口内到达的消息：不丢、不重投', async (t) => {
  const w = await started(t, [work('A', 'frontend')])
  const taskId = w.taskIdOf('A')
  lose(w)
  say(w, 'm1', '重建前到达')
  w.journal.commit(() => w.core.rebuild(w.snapshot(), { taskId }))
  // 重建完成后、会话接上之前到达的消息：任务已 queued，必须直接记送达一次。
  say(w, 'm2', '重建期间到达')
  const delivered = id => w.known().filter(entry => entry.kind === 'user.delivered' && entry.messageId === id)
  assert.equal(delivered('m1').length, 1)
  assert.equal(delivered('m2').length, 1, '窗口内到达的消息也只能记一次送达')
  assert.equal(w.snapshot().inbox[taskId].find(message => message.id === 'm2').delivered, true)
})

test('[㉓] 重复重建不重投已送达消息', async (t) => {
  const w = await started(t, [work('A', 'frontend')])
  const taskId = w.taskIdOf('A')
  lose(w)
  say(w, 'm1', '只投一次')
  w.journal.commit(() => w.core.rebuild(w.snapshot(), { taskId }))
  const again = w.journal.commit(() => w.core.rebuild(w.snapshot(), { taskId }))
  assert.equal(again.rebuilt, false, '已重建过的任务不得再次补投')
  assert.equal(taskOf(w.snapshot(), taskId).generation, 1)
  assert.equal(w.known().filter(entry => entry.kind === 'user.delivered' && entry.messageId === 'm1').length, 1)
})

// ---------------------------------------------------------------------------
// 图与流转（⑧⑨⑩⑪⑱㉔）
// ---------------------------------------------------------------------------
test('[⑧] 非法跳步：needs 未完成不得启动', async (t) => {
  const w = await started(t, [work('A', 'frontend'), work('B', 'backend', ['A'])])
  const { error } = activate(w, 'B')
  assert.equal(error?.code, 'IllegalTransition')
  assert.equal(nodeStatus(w.snapshot(), 'B'), 'pending')
})

test('[⑨] DoD 不过不能流转：失败项点名，脚本缺失也判失败', async (t) => {
  const w = await started(t, [work('A', 'frontend')])
  const failed = ready(w, 'A', { checks: [{ id: 'artifact-exists', exitCode: 1 }] })
  assert.equal(failed.error?.code, 'DoDNotMet')
  assert.match(JSON.stringify(failed.error?.details ?? {}), /artifact-exists/)
  assert.equal(nodeStatus(w.snapshot(), 'A'), 'active', 'DoD 不过节点必须留在 active')

  const missing = ready(w, 'A', { checks: [{ id: 'artifact-exists', exitCode: 'ENOENT' }] })
  assert.equal(missing.error?.code, 'DoDScriptMissing', '脚本 ENOENT 不得当通过')
})

test('[⑩] gate 拒绝 agent pass，只能人签', async (t) => {
  const w = await started(t, [work('A', 'frontend'), gate('G1', ['A'])])
  prepare(w, 'A')
  const { error } = activate(w, 'G1')
  assert.equal(error, undefined, 'gate 未到时不能打开')
  assert.equal(gateState(w.snapshot(), 'G1'), 'open')
  const reportGate = ready(w, 'G1')
  assert.equal(reportGate.error?.code, 'GateNotSignable')
  assert.equal(gateState(w.snapshot(), 'G1'), 'open')
})

test('[⑭] gate 机器上报被拒并留 node.rejected 审计', async (t) => {
  const w = await started(t, [work('A', 'frontend'), gate('G1', ['A'])])
  prepare(w, 'A')
  activate(w, 'G1')
  const first = w.attempt(() => report(w, 'G1', { id: 'g-retry' }))
  const rejected = w.known().filter(entry => entry.kind === 'node.rejected')
  assert.equal(rejected.length, 1, '每次越权尝试都要留痕')
  assert.match(JSON.stringify(rejected[0]), /gate-requires-human|GateNotSignable/)
  assert.match(String(first.events[0]?.id ?? ''), /^g-retry:/, '带 id 的 report 必须给每个事件打上 id')

  // 端到端重投：同一个 report id 再交一次，整批判重，一条不写、seq 不动。
  const seq = w.snapshot().seq
  const count = w.known().length
  const retry = w.attempt(() => report(w, 'G1', { id: 'g-retry' }))
  assert.equal(retry.events.length, 0, '整批判重时不应有任何事件返回')
  assert.equal(w.snapshot().seq, seq, '重投同一 id 的 report 不得再分配 seq')
  assert.equal(w.known().length, count, '重投同一 id 的 report 不得再落事件')
  assert.equal(w.known().filter(entry => entry.kind === 'node.rejected').length, 1)
  assert.equal(w.known().filter(entry => entry.kind === 'task.reported' && entry.nodeId === 'G1').length, 0)
})

test('[⑪] stale 沿边传播到整条下游，旁支不受影响', async (t) => {
  const w = await started(t, [
    work('A', 'frontend'), gate('G1', ['A']), work('B', 'backend', ['G1']), work('C', 'ops', ['B']),
    work('P', 'tester'), work('Q', 'tester', ['P']),
  ])
  prepare(w, 'A')
  activate(w, 'G1')
  w.journal.commit(() => w.core.sign(w.snapshot(), { gateId: 'G1', decision: 'approve', note: 'ok', bound: [{ path: 'A.md', sha256: sha('A.md') }] }))
  activate(w, 'B')
  prepare(w, 'B')
  activate(w, 'C')
  prepare(w, 'C')
  prepare(w, 'P')
  activate(w, 'Q')
  prepare(w, 'Q')
  // 已签字绑定的工件被改：gate 重开，它下面的 B/C 全部 stale；旁支 P/Q 不动。
  w.journal.commit(() => w.core.changeArtifact(w.snapshot(), { nodeId: 'A', path: 'A.md', sha256: sha('A-v2') }))
  const state = w.snapshot()
  assert.equal(gateState(state, 'G1'), 'open', '旧签字必须失效')
  assert.deepEqual([nodeStatus(state, 'B'), nodeStatus(state, 'C')], ['stale', 'stale'])
  assert.deepEqual([nodeStatus(state, 'P'), nodeStatus(state, 'Q')], ['passed', 'passed'])
})

test('[⑱] 非法图在 parse 阶段就拒绝：环、悬空、同 owner 无祖先、未注册 DoD', async () => {
  const { core } = await engine()
  const cases = {
    cycle: pipeline([work('A', 'fe', ['B']), work('B', 'be', ['A'])]),
    dangling: pipeline([work('A', 'fe', ['ghost'])]),
    sameOwner: pipeline([work('A', 'fe'), work('B', 'fe'), work('C', 'fe', ['A', 'B'])]),
    unregistered: pipeline([work('A', 'fe', [], { dod: { machine: ['ghost-check'] } })]),
  }
  for (const [name, def] of Object.entries(cases)) {
    const error = refusal(() => core.parse(def))
    assert.ok(error !== undefined, `parse must reject ${name}`)
  }
})

test('[㉔] 非法流转：越级启动、白名单外驳回都不许', async (t) => {
  const w = await started(t, [work('A', 'frontend'), gate('G1', ['A']), work('B', 'backend', ['G1'])])
  prepare(w, 'A')
  activate(w, 'G1')
  const skipped = activate(w, 'B')
  assert.equal(skipped.error?.code, 'IllegalTransition', 'gate 未签，B 不能起')
  const outside = w.attempt(() => w.core.sign(w.snapshot(), {
    gateId: 'G1', decision: 'reject', target: 'B', reasonCode: 'scope', note: '范围不对，B 不在白名单',
  }))
  assert.ok(outside.error !== undefined, '白名单外的驳回目标必须被拒')
})

// ---------------------------------------------------------------------------
// 工件与门禁（⑮⑯⑰）
// ---------------------------------------------------------------------------
test('[⑮] 签字绑定 hash，过门时重算一致才放行', async (t) => {
  const w = await started(t, [work('A', 'frontend'), gate('G1', ['A']), work('B', 'backend', ['G1'])])
  prepare(w, 'A')
  activate(w, 'G1')
  const signed = w.core.sign(w.snapshot(), {
    gateId: 'G1', decision: 'approve', note: 'ok',
    bound: [{ path: 'A.md', sha256: sha('A.md') }],
  })
  w.journal.commit(() => signed)
  assert.equal(gateState(w.snapshot(), 'G1'), 'signed')
  assert.equal(nodeStatus(w.snapshot(), 'G1'), 'passed', 'sign 本身就是过门动作')
  assert.equal(nodeStatus(w.snapshot(), 'B'), 'pending', '下游要等 pump 激活，不能自己跳')
  assert.equal(activate(w, 'B').error, undefined)

  // 旧签字想蒙混：hash 不一致必须被拒。
  const stale = refusal(() => w.core.sign(w.snapshot(), {
    gateId: 'G1', decision: 'approve', note: 'ok', bound: [{ path: 'A.md', sha256: sha('A-v2') }],
  }))
  assert.ok(stale !== undefined, 'hash 不一致的签字必须被拒')
})

test('[⑯] 签字后工件被改：gate 回 open、下游 stale、不静默沿用旧签字', async (t) => {
  const w = await started(t, [work('A', 'frontend'), gate('G1', ['A']), work('B', 'backend', ['G1'])])
  prepare(w, 'A')
  activate(w, 'G1')
  w.journal.commit(() => w.core.sign(w.snapshot(), { gateId: 'G1', decision: 'approve', note: 'ok', bound: [{ path: 'A.md', sha256: sha('A.md') }] }))
  activate(w, 'B')
  w.journal.commit(() => w.core.changeArtifact(w.snapshot(), { nodeId: 'A', path: 'A.md', sha256: sha('A-v2') }))
  const state = w.snapshot()
  assert.equal(gateState(state, 'G1'), 'open', '旧签字必须失效')
  assert.notEqual(nodeStatus(state, 'B'), 'active', '下游不得停在 active')
  // 拿改动前的旧 hash 重新签，必须被 hash 比对挡住，不能只看门是否 open。
  const oldHash = refusal(() => w.core.sign(w.snapshot(), {
    gateId: 'G1', decision: 'approve', note: 'ok', bound: [{ path: 'A.md', sha256: sha('A.md') }],
  }))
  assert.equal(oldHash?.code, 'StaleArtifact', '旧 hash 的签字必须被拒')
})

// M2 真机抓到的：被撤销/被篡改波及的下游 gate 不能回 open——它等的是上游，不是人。
// 只给签名失效的那个 gate 自己回 open，下游一律 closed 并清掉 openedAt（否则重启后
// 旧的 deadline 还在，超时提醒要么立刻炸要么永远不响）。
test('M2：只有签名失效的 gate 自己回 open，下游 gate 回 closed', async (t) => {
  const w = await started(t, [work('A', 'frontend'), gate('G1', ['A']), gate('G2', ['G1']), work('B', 'backend', ['G2'])])
  prepare(w, 'A')
  activate(w, 'G1')
  assert.equal(gateState(w.snapshot(), 'G1'), 'open')
  w.journal.commit(() => w.core.sign(w.snapshot(), {
    gateId: 'G1', decision: 'approve', note: 'ok', bound: [{ path: 'A.md', sha256: sha('A.md') }],
  }))
  activate(w, 'G2')
  assert.equal(gateState(w.snapshot(), 'G2'), 'open', '签完 G1，G2 打开等签')
  assert.ok(Number.isFinite(w.snapshot().gates.G2.openedAt), 'open 的 gate 有等待起点')

  w.journal.commit(() => w.core.changeArtifact(w.snapshot(), { nodeId: 'A', path: 'A.md', sha256: sha('A-v2') }))
  const state = w.snapshot()
  assert.equal(gateState(state, 'G1'), 'open', '签名失效的 gate 自己回 open，可重签')
  assert.equal(gateState(state, 'G2'), 'closed', '被波及的下游 gate 回 closed，不许装成待签')
  assert.equal(state.gates.G2.openedAt, null, 'closed 的 gate 不留旧 deadline')
  assert.equal(nodeStatus(state, 'G2'), 'stale', '下游 gate 节点必须 stale')
  assert.equal(nodeStatus(state, 'B'), 'stale')
  assertReplay(w, assert)
})

test('[⑰] 工件闭合：outputs 与申报 artifacts 不一致必须拒绝', async (t) => {
  const w = await started(t, [work('A', 'frontend')])
  const { error } = ready(w, 'A', {
    artifacts: [{ path: 'A.md', sha256: sha('A') }, { path: 'hidden.md', sha256: sha('hidden') }],
  })
  assert.equal(error?.code, 'ArtifactClosureBroken')
  assert.equal(nodeStatus(w.snapshot(), 'A'), 'active')
})

// ---------------------------------------------------------------------------
// DoD（⑲⑳㉑）
// ---------------------------------------------------------------------------
test('[⑲] DoD 注册表缺失：定义错误，启动就失败', async () => {
  const { core } = await engine()
  const dod = refusal(() => core.parse(pipeline([work('A', 'frontend', [], { dod: { machine: ['ghost-check'] } })])))
  assert.equal(dod?.code, 'DoDUnregistered')
  const forbidden = refusal(() => core.parse(pipeline([work('A', 'frontend', [], { dod: { forbidden: ['ghost-rule'] } })])))
  assert.equal(forbidden?.code, 'ForbiddenUnregistered')
})

test('[⑳] forbidden 命中：负面清单挡住正向命令挡不住的东西', async (t) => {
  const w = await started(t, [work('A', 'frontend')])
  const { error } = ready(w, 'A', { forbidden: [{ rule: 'no-secret', detail: 'api_key at A.md:12' }] })
  assert.equal(error?.code, 'ForbiddenHit')
  assert.match(JSON.stringify(error?.details ?? {}), /no-secret/)
})

test('[㉑] review 三校验 + 两轮 fail 升级', async (t) => {
  const w = await started(t, [work('A', 'frontend'), review('R', 'tester', ['A'], 'A')])
  prepare(w, 'A')

  // 自审：评审者与被审 owner 相同，定义阶段就拒。
  const { core } = await engine()
  const selfReview = refusal(() => core.parse(pipeline([work('A', 'frontend'), review('R', 'frontend', ['A'], 'A')])))
  assert.ok(selfReview !== undefined, '自审必须在 parse 被拒')

  activate(w, 'R')
  const missing = ready(w, 'R', { review: { checklist: checklist().slice(0, 2) } })
  assert.ok(missing.error !== undefined, '清单必须闭合')
  const noEvidence = ready(w, 'R', { review: { checklist: checklist('pass', '') } })
  assert.ok(noEvidence.error !== undefined, 'pass 必须带证据')

  const fail = () => ready(w, 'R', { review: { checklist: checklist('fail', 'A.md:12 缺少边界用例') } })
  const first = fail()
  assert.equal(first.error, undefined, 'fail 本身是合法上报')
  assert.equal(nodeStatus(w.snapshot(), 'R'), 'changes_requested', '第一轮失败自动返工')
  assert.equal(escalationsOf(w.snapshot()).length, 0, '第一轮不打扰人')

  activate(w, 'R')
  const second = fail()
  assert.equal(second.error, undefined)
  const attention = Object.values(w.snapshot().attention)
  assert.equal(attention.length, 1, '连续两轮失败必须升级给人')
  const attentionId = attention[0].id

  w.journal.commit(() => w.core.answerAttention(w.snapshot(), { attentionId, answer: '重做边界' }))
  activate(w, 'R')
  prepare(w, 'R', { review: { checklist: checklist('pass', 'A.md:20 已补边界用例') } })
  assert.equal(nodeStatus(w.snapshot(), 'R'), 'passed')
})

// ---------------------------------------------------------------------------
// 对话（⑬㉕）与 core 边界（X1）
// ---------------------------------------------------------------------------
test('[⑬] 伪造边链与真实环：前者 path-invalid，后者 cycle', async (t) => {
  const w = await started(t, [work('A', 'frontend'), work('B', 'backend'), work('C', 'ops')], {
    dialog: { pairLimit: 20, rootLimit: 100, hopLimit: 8, taskLimit: 60, peerToPeer: true },
  })
  const A = w.taskIdOf('A')
  const B = w.taskIdOf('B')
  const C = w.taskIdOf('C')
  assert.equal(w.attempt(() => w.core.peer(w.snapshot(), { from: A, to: B, path: [A], kind: 'request' })).error, undefined)
  // C 声称 A 与它之间有过边：日志里只有 A→B，这条边从未发生。
  const forged = w.attempt(() => w.core.peer(w.snapshot(), { from: C, to: A, path: [A, C], kind: 'request' }))
  assert.equal(forged.error?.reason, 'path-invalid', '伪造边链必须判 path-invalid')
  // 真实链条 A→B→C→A 才判环。
  assert.equal(w.attempt(() => w.core.peer(w.snapshot(), { from: B, to: C, path: [A, B], kind: 'request' })).error, undefined)
  const loop = w.attempt(() => w.core.peer(w.snapshot(), { from: C, to: A, path: [A, B, C], kind: 'request' }))
  assert.equal(loop.error?.reason, 'cycle')
})

test('[㉕] 对话预算：链 6 轮封顶，第 7 轮升级到角色 agent', async (t) => {
  const w = await started(t, [work('A', 'frontend'), work('B', 'backend')], {
    dialog: { pairLimit: 100, rootLimit: 100, hopLimit: 6, taskLimit: 100, peerToPeer: true },
  })
  let path = [w.taskIdOf('A')]
  const results = []
  for (let round = 0; round < 7; round++) {
    const from = path.at(-1)
    const to = from === w.taskIdOf('A') ? w.taskIdOf('B') : w.taskIdOf('A')
    results.push(w.attempt(() => w.core.peer(w.snapshot(), { from, to, path: [...path], kind: round === 0 ? 'request' : 'reply' })))
    path = [...path, to]
  }
  assert.equal(results.filter(result => result.error === undefined).length, 6, '第 7 轮必须被预算拦住')
  assert.match(results.at(-1).error?.reason ?? '', /limit/)
  assert.equal(escalationsOf(w.snapshot()).length, 1, '超限必须升级，不是静默丢弃')
})

test('[X1] 静态扫描：core 不依赖 DSH、不读文件、不自取时间与随机数', async () => {
  const file = fileURLToPath(new URL('../../src/host/engine/core.js', import.meta.url))
  const source = readFileSync(file, 'utf8')
  assert.doesNotMatch(source, /@deepseek-ai\//, 'core 不得 import DSH')
  assert.doesNotMatch(source, /\bDate\.now\s*\(/, 'now 必须注入')
  assert.doesNotMatch(source, /\brandomUUID\s*\(/, 'ids 必须注入')
  assert.doesNotMatch(source, /node:fs|['"]fs['"]|node:crypto|['"]crypto['"]/, 'core 不得读文件或取随机数')
})
