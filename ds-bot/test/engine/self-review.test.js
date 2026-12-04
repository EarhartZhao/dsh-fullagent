// P3 角色自审：自审是显式开启的能力，且不能靠「我看过了」通过——
// 自审必须带机器可判的抽样（sampled），条数不够、抽了不存在的条目、
// evidence 不合格都拒，且拒的时候一条事件都不写。
// 缺省（没有 review 块）仍是换人审，旧定义一字不变。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { engine, gateState, nodeStatus, refusal, world } from './harness.js'

const sha = text => createHash('sha256').update(text).digest('hex')

const DOD = {
  'artifact-exists': { cmd: 'node tools/artifact-exists.mjs {artifact}', expectExit: 0, timeoutMs: 60000, onFail: 'artifact missing' },
}
const pipeline = (nodes, extra = {}) => ({
  pipeline: 'self-review', version: 1, policyVersion: 1,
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
const CHECK = ['不可测条目', '验收覆盖', '边界与异常']
const review = (id, owner, reviewOf, checklist = CHECK, extra = {}) => ({
  id, owner, needs: [reviewOf], kind: 'review', reviewOf, checklist, checklistFrom: 'pipeline',
  outputs: [`reviews/${id}.yaml`], dod: { machine: [], forbidden: [] },
  ...extra,
})
const gate = (id, needs, extra = {}) => ({
  id, kind: 'gate', approver: 'human', needs,
  binds: needs.map(need => `${need}.md`),
  ask: [{ question: '范围对不对', ifRejected: '退回去重做' }], rejectTargets: [],
  ...extra,
})

// 契约三节的 sampled 形状：id 逐字命中 checklist、artifact 非空、evidence 合用现有 evidenceOk。
const sampled = (ids, artifact = 'W.md') => ids.map((id, index) => ({ id, artifact, evidence: `${artifact}:${10 + index}` }))
const checklist = (ids = CHECK, status = 'pass') => ids.map(id => ({ id, status, evidence: 'W.md:12' }))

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
  return w.core.report(w.snapshot(), {
    nodeId, taskId: w.taskIdOf(nodeId), kind: 'ready',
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

// 把「自审评审节点 R」跑到可上报的状态：W 先过，R 激活。
async function reviewable(t, extra = {}) {
  const w = await started(t, [work('W', 'pm'), review('R', 'pm', 'W')], { review: { selfReview: true }, ...extra })
  prepare(w, 'W')
  activate(w, 'R')
  assert.equal(nodeStatus(w.snapshot(), 'R'), 'active')
  return w
}

// ---------------------------------------------------------------------------
// 定义层（契约一节）
// ---------------------------------------------------------------------------
test('[SR-D1] 缺省不放开：同 owner 评审仍在 parse 被拒，旧定义一字不变', async () => {
  const { core } = await engine()
  const plain = refusal(() => core.parse(pipeline([work('W', 'pm'), review('R', 'pm', 'W')])))
  assert.equal(plain?.code, 'IllegalGraph', '缺省必须还是换人审')
  assert.match(plain.message, /must not be written by its own author/)

  const explicitOff = refusal(() => core.parse(pipeline([work('W', 'pm'), review('R', 'pm', 'W')], { review: { selfReview: false } })))
  assert.equal(explicitOff?.code, 'IllegalGraph', '显式 false 与缺省同义')
})

test('[SR-D2] review.selfReview: true 放开同 owner 评审，并归一化进冻结定义', async (t) => {
  const w = await started(t, [work('W', 'pm'), review('R', 'pm', 'W')], { review: { selfReview: true } })
  const state = w.snapshot()
  assert.equal(state.pipeline.review.selfReview, true, '冻结定义里要能读出开关')
  assert.equal(state.pipeline.review.sampleSize, 3, 'sampleSize 缺省 3')
  // 归一化要进 run.started，重放才一致
  const startedEvent = w.known().find(entry => entry.kind === 'run.started')
  assert.equal(startedEvent.pipeline.review.selfReview, true)
  assert.equal(startedEvent.pipeline.review.sampleSize, 3)
})

test('[SR-D3] 非法定义一律 IllegalGraph 并指到字段，不静默纠正', async () => {
  const { core } = await engine()
  const cases = [
    [{ review: 5 }, 'review'],
    [{ review: { selfReview: 'yes' } }, 'selfReview'],
    [{ review: { sampleSize: 0 } }, 'sampleSize'],
    [{ review: { sampleSize: -1 } }, 'sampleSize'],
    [{ review: { sampleSize: 2.5 } }, 'sampleSize'],
    [{ review: { sampleSize: '3' } }, 'sampleSize'],
  ]
  for (const [extra, field] of cases) {
    const error = refusal(() => core.parse(pipeline([work('W', 'pm')], extra)))
    assert.equal(error?.code, 'IllegalGraph', `${JSON.stringify(extra)} 必须被拒`)
    assert.equal(error.details?.field, field, `${JSON.stringify(extra)} 的 details.field`)
  }
  // 边界：≥1 的整数是合法下限
  const ok = core.parse(pipeline([work('W', 'pm')], { review: { sampleSize: 1 } }))
  assert.equal(ok.review.sampleSize, 1)
})

// ---------------------------------------------------------------------------
// 抽样校验（契约三、四节）
// ---------------------------------------------------------------------------
test('[SR-R1] 自审 + 3 条合格抽样 → 通过，且报告与状态都记下自审事实', async (t) => {
  const w = await reviewable(t)
  const taskId = w.taskIdOf('R')
  const result = ready(w, 'R', { review: { checklist: checklist(), sampled: sampled(CHECK) } })
  assert.equal(result.error, undefined, `自审应通过: ${result.error?.code ?? result.error?.message}`)
  assert.equal(nodeStatus(w.snapshot(), 'R'), 'passed')

  const reported = w.known().filter(entry => entry.kind === 'task.reported' && entry.taskId === taskId).at(-1)
  assert.deepEqual(reported.selfReview, { sampled: 3 }, 'task.reported 要带自审标记与抽样条数')
  assert.deepEqual(w.snapshot().nodes.R.selfReview, { sampled: 3 }, 'fold 后节点上也留得住')
})

test('[SR-R2] 自审 + 2 条抽样 → ReviewSampleMissing（required/got/missing 都指清楚），零事件', async (t) => {
  const w = await reviewable(t)
  const before = w.known().length
  const result = ready(w, 'R', { review: { checklist: checklist(), sampled: sampled(CHECK.slice(0, 2)) } })
  assert.equal(result.error?.code, 'ReviewSampleMissing')
  assert.equal(result.error.details?.nodeId, 'R')
  assert.equal(result.error.details?.required, 3)
  assert.equal(result.error.details?.got, 2)
  assert.deepEqual(result.error.details?.missing, ['边界与异常'], '缺哪条要说得出来')
  assert.equal(w.known().length, before, '被拒的评审不许写事件')
  assert.equal(nodeStatus(w.snapshot(), 'R'), 'active')
})

test('[SR-R3] 自审但完全没有 sampled → ReviewSampleMissing（got 0）', async (t) => {
  const w = await reviewable(t)
  const before = w.known().length
  const result = ready(w, 'R', { review: { checklist: checklist() } })
  assert.equal(result.error?.code, 'ReviewSampleMissing')
  assert.equal(result.error.details?.got, 0)
  assert.equal(w.known().length, before)
})

test('[SR-R4] sampled 里有不在清单里的 id → 拒，别只数条数', async (t) => {
  const w = await reviewable(t)
  const result = ready(w, 'R', { review: { checklist: checklist(), sampled: sampled(['不可测条目', '验收覆盖', 'AC-99']) } })
  assert.equal(result.error?.code, 'ReviewSampleMissing')
  assert.equal(result.error.details?.nodeId, 'R')
  assert.equal(result.error.details?.id, 'AC-99')
  assert.deepEqual(result.error.details?.allowed, CHECK)
})

test('[SR-R5] 抽样条目缺键 / evidence 不合格 → 拒并指到第几条的哪个字段', async (t) => {
  const w = await reviewable(t)
  const noArtifact = sampled(CHECK)
  delete noArtifact[0].artifact
  const missingField = ready(w, 'R', { review: { checklist: checklist(), sampled: noArtifact } })
  assert.equal(missingField.error?.code, 'ReviewSampleMissing')
  assert.equal(missingField.error.details?.index, 0)
  assert.equal(missingField.error.details?.field, 'artifact')

  const badEvidence = sampled(CHECK)
  badEvidence[1].evidence = '我确认过了'
  const bad = ready(w, 'R', { review: { checklist: checklist(), sampled: badEvidence } })
  assert.equal(bad.error?.code, 'ReviewSampleMissing')
  assert.equal(bad.error.details?.index, 1)
  assert.equal(bad.error.details?.field, 'evidence')
})

test('[SR-R6] 同 id 去重后不够下限 → 拒（不能靠重复凑数）', async (t) => {
  const w = await reviewable(t)
  const result = ready(w, 'R', {
    review: { checklist: checklist(), sampled: sampled(['不可测条目', '不可测条目', '验收覆盖']) },
  })
  assert.equal(result.error?.code, 'ReviewSampleMissing')
  assert.equal(result.error.details?.got, 2)
})

test('[SR-R7] 下限 = min(清单条数, max(3, sampleSize, ceil(清单 20%)))', async (t) => {
  // 20 条清单 → ceil(4) = 4；只有 3 条抽样必须被拒
  const many = Array.from({ length: 20 }, (_, index) => `c${index + 1}`)
  const w = await started(t, [work('W', 'pm'), review('R', 'pm', 'W', many)], { review: { selfReview: true } })
  prepare(w, 'W')
  activate(w, 'R')
  const twenty = ready(w, 'R', { review: { checklist: checklist(many), sampled: sampled(many.slice(0, 3)) } })
  assert.equal(twenty.error?.code, 'ReviewSampleMissing')
  assert.equal(twenty.error.details?.required, 4, '20% 规则压不下去')

  // 显式 sampleSize: 6 + 10 条清单 → required 6：抽 6 条通过，抽 5 条拒且 missing 正确。
  // 这里必须用 ≥6 条的清单：拿 3 条清单要求 6 条会被 min(n, …) 夹回 3，抽满就该过。
  const ten = Array.from({ length: 10 }, (_, index) => `t${index + 1}`)
  const w6 = await started(t, [work('W', 'pm'), review('R', 'pm', 'W', ten)], { review: { selfReview: true, sampleSize: 6 } })
  prepare(w6, 'W')
  activate(w6, 'R')
  const sixOk = ready(w6, 'R', { review: { checklist: checklist(ten), sampled: sampled(ten.slice(0, 6)) } })
  assert.equal(sixOk.error, undefined, `抽满 6 条应通过: ${sixOk.error?.code ?? ''}`)

  const w6b = await started(t, [work('W', 'pm'), review('R', 'pm', 'W', ten)], { review: { selfReview: true, sampleSize: 6 } })
  prepare(w6b, 'W')
  activate(w6b, 'R')
  const sixShort = ready(w6b, 'R', { review: { checklist: checklist(ten), sampled: sampled(ten.slice(0, 5)) } })
  assert.equal(sixShort.error?.code, 'ReviewSampleMissing')
  assert.equal(sixShort.error.details?.required, 6, 'sampleSize 是下限且可以抬高')
  assert.equal(sixShort.error.details?.got, 5)
  assert.deepEqual(sixShort.error.details?.missing, ten.slice(5), 'missing 列全部没抽到的清单 id，不止凑够下限的那一条')

  // 显式 sampleSize: 1 + 10 条清单 → 仍 3（全局下限 3 不可压）
  const w1 = await started(t, [work('W', 'pm'), review('R', 'pm', 'W', ten)], { review: { selfReview: true, sampleSize: 1 } })
  prepare(w1, 'W')
  activate(w1, 'R')
  const floor = ready(w1, 'R', { review: { checklist: checklist(ten), sampled: sampled(ten.slice(0, 2)) } })
  assert.equal(floor.error?.code, 'ReviewSampleMissing')
  assert.equal(floor.error.details?.required, 3, '至少 3 条')
})

test('[SR-R10] 清单只有 1~2 条时上限夹到清单条数：抽满就能过，不会永远要不到第 3 条', async (t) => {
  const two = ['a', 'b']
  const w2 = await started(t, [work('W', 'pm'), review('R', 'pm', 'W', two)], { review: { selfReview: true } })
  prepare(w2, 'W')
  activate(w2, 'R')
  const result2 = ready(w2, 'R', { review: { checklist: checklist(two), sampled: sampled(two) } })
  assert.equal(result2.error, undefined, `2 条清单抽满 2 条必须能过: ${result2.error?.code ?? ''}`)

  const one = ['唯一']
  const w1 = await started(t, [work('W', 'pm'), review('R', 'pm', 'W', one)], { review: { selfReview: true } })
  prepare(w1, 'W')
  activate(w1, 'R')
  const result1 = ready(w1, 'R', { review: { checklist: checklist(one), sampled: sampled(one) } })
  assert.equal(result1.error, undefined, `1 条清单抽满 1 条必须能过: ${result1.error?.code ?? ''}`)

  // 反过来：1 条清单只抽 0 条仍要拒
  const w0 = await started(t, [work('W', 'pm'), review('R', 'pm', 'W', one)], { review: { selfReview: true } })
  prepare(w0, 'W')
  activate(w0, 'R')
  const empty = ready(w0, 'R', { review: { checklist: checklist(one) } })
  assert.equal(empty.error?.code, 'ReviewSampleMissing')
  assert.equal(empty.error.details?.required, 1)
})

test('[SR-R8] 开了开关但换了人审：不要求抽样、不打自审标记', async (t) => {
  const w = await started(t, [work('W', 'pm'), review('R', 'qa', 'W')], { review: { selfReview: true } })
  prepare(w, 'W')
  activate(w, 'R')
  const taskId = w.taskIdOf('R')
  const result = prepare(w, 'R', { review: { checklist: checklist() } })
  assert.equal(result.error, undefined, '独立审不该被抽样规则拖慢')
  const reported = w.known().filter(entry => entry.kind === 'task.reported' && entry.taskId === taskId).at(-1)
  assert.equal(reported.selfReview, undefined, '独立审不记自审标记')
  assert.equal(w.snapshot().nodes.R.selfReview, undefined)
})

test('[SR-R9] 机器校验不放松：自审也先过 checklist 闭合，报的是 ReviewChecklistIncomplete', async (t) => {
  const w = await reviewable(t)
  const result = ready(w, 'R', { review: { checklist: checklist().slice(0, 2), sampled: sampled(CHECK) } })
  assert.equal(result.error?.code, 'ReviewChecklistIncomplete', '清单不全仍是原来的错，不能拿抽样抵')
  assert.deepEqual(result.error.details?.missing, ['边界与异常'])
})

// ---------------------------------------------------------------------------
// 门禁记录自审事实（契约五节）
// ---------------------------------------------------------------------------
async function toGate(t, nodes, extra = {}) {
  const w = await started(t, nodes, extra)
  prepare(w, 'W')
  activate(w, 'R')
  prepare(w, 'R', { review: { checklist: checklist(), sampled: sampled(CHECK) } })
  activate(w, 'G')
  assert.equal(gateState(w.snapshot(), 'G'), 'open')
  return w
}

const signGate = (w, bound) => w.attempt(() => w.core.sign(w.snapshot(), {
  decision: 'approve', gateId: 'G', bound,
}))

test('[SR-G1] 自审评审通过后签门禁：gate.signed 与 decision 都带 selfReview', async (t) => {
  const w = await toGate(t, [
    work('W', 'pm'), review('R', 'pm', 'W'), gate('G', ['R'], { binds: ['reviews/R.yaml'] }),
  ], { review: { selfReview: true } })

  const result = signGate(w, [{ path: 'reviews/R.yaml', sha256: sha('reviews/R.yaml') }])
  assert.equal(result.error, undefined, `签字失败: ${result.error?.code ?? result.error?.message}`)
  const signed = w.known().filter(entry => entry.kind === 'gate.signed').at(-1)
  assert.deepEqual(signed.selfReview, [{ nodeId: 'R', sampled: 3 }], '签字事件要能看出这份评审是自审的')
  assert.deepEqual(w.snapshot().gates.G.decision.selfReview, [{ nodeId: 'R', sampled: 3 }], 'fold 到 decision 才能审计')
})

test('[SR-G2] 自审标记只算这个门禁的祖先评审，不把无关分支混进来', async (t) => {
  const def = [
    work('W', 'pm'), review('R', 'pm', 'W'), gate('G', ['R'], { binds: ['reviews/R.yaml'] }),
    work('X', 'dev'), review('S', 'dev', 'X'),
  ]
  const w = await started(t, def, { review: { selfReview: true } })
  prepare(w, 'W')
  activate(w, 'R')
  prepare(w, 'R', { review: { checklist: checklist(), sampled: sampled(CHECK) } })
  prepare(w, 'X')
  activate(w, 'S')
  prepare(w, 'S', { review: { checklist: checklist(), sampled: sampled(CHECK) } })
  activate(w, 'G')

  const result = signGate(w, [{ path: 'reviews/R.yaml', sha256: sha('reviews/R.yaml') }])
  assert.equal(result.error, undefined)
  const signed = w.known().filter(entry => entry.kind === 'gate.signed').at(-1)
  assert.deepEqual(signed.selfReview, [{ nodeId: 'R', sampled: 3 }], 'S 不是 G 的祖先，不能混进来')
})

test('[SR-G3] 独立审的门禁：selfReview 是空数组，不是缺字段也不是 true', async (t) => {
  const def = [
    work('W', 'pm'), review('R', 'qa', 'W'), gate('G', ['R'], { binds: ['reviews/R.yaml'] }),
  ]
  const w = await started(t, def)
  prepare(w, 'W')
  activate(w, 'R')
  prepare(w, 'R', { review: { checklist: checklist() } })
  activate(w, 'G')
  const result = signGate(w, [{ path: 'reviews/R.yaml', sha256: sha('reviews/R.yaml') }])
  assert.equal(result.error, undefined)
  const signed = w.known().filter(entry => entry.kind === 'gate.signed').at(-1)
  assert.deepEqual(signed.selfReview, [], '独立审要明确是空列表')
  assert.deepEqual(w.snapshot().gates.G.decision.selfReview, [])
})

test('[SR-E1] 事件 kind 集合不变：P3 只加字段，不新增 kind', async () => {
  const { events } = await engine()
  assert.equal(Object.keys(events.EVENT).length, 30, 'kind 数量必须与 P3 前一致')
  const kinds = new Set(Object.values(events.EVENT))
  for (const kind of ['review.sampled', 'review.sample_missing', 'selfReview']) {
    assert.equal(kinds.has(kind), false, `不许新增 kind ${kind}`)
  }
})
