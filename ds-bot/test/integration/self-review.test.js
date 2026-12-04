// P3 集成链：自审真的能经过 adapter 跑通——评审 YAML 带 sampled → 引擎判过 →
// 门禁卡片/签字事件记住「这份是自审的」。抽样不够时，节点落成 failed 可供人处理，
// 而不是静默通过。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createEngineAdapter } from '../../src/host/engine-adapter.js'
import { createFakeHost, gate, pipeline, sha256, work, writeNodeMeta } from './fake-host.js'

const CHECK = ['不可测条目', '验收覆盖', '边界与异常']
const review = (id, owner, reviewOf) => ({
  id, owner, needs: [reviewOf], kind: 'review', reviewOf, checklist: CHECK, checklistFrom: 'pipeline',
  outputs: [`reviews/${id}.yaml`], dod: { machine: [], forbidden: [] },
})

// 3 条清单、3 条抽查；`count` 决定写几条（用来造「不够」的评审）。
function reviewYaml(count = CHECK.length) {
  const items = CHECK.map(id => `  - id: ${id}\n    status: pass\n    evidence: "W.md:10"`).join('\n')
  const samples = CHECK.slice(0, count)
    .map((id, index) => `  - id: ${id}\n    artifact: W.md\n    evidence: "W.md:${10 + index} seen"`)
    .join('\n')
  return `checklist:\n${items}\n${count === 0 ? '' : `sampled:\n${samples}\n`}`
}

function start(t, extra = {}) {
  const base = mkdtempSync(join(tmpdir(), 'p3-self-review-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  const host = createFakeHost({ dir: base, rooms: [{ id: 'room-1', name: 'SDLC', workDir: base }] })
  const def = pipeline([
    work('W', 'pm'),
    review('R', 'pm', 'W'),
    gate('G', ['R'], { binds: ['reviews/R.yaml'], rejectTargets: ['W'] }),
  ], { review: { selfReview: true, ...extra } })
  const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir: join(base, 'run'), gateTimeoutMs: 0 })
  return { host, adapter, def, base }
}

const taskOf = (host, node) => host.tasks.filter(task => String(task.title ?? '').startsWith(`[${node}#`)).at(-1)

async function finish(host, adapter, nodeId, files) {
  writeNodeMeta(adapter.dir, nodeId, files)
  const state = adapter.journal.state()
  await host.emitTask({
    type: 'task.completed', taskId: state.nodes[nodeId].taskId,
    sessionId: `s-${nodeId}`, botId: 'bot-pm', status: 'done', summary: `${nodeId} done`,
  })
  await adapter.pump()
}

const writeReview = (adapter, yaml) => {
  mkdirSync(join(adapter.dir, 'R', 'reviews'), { recursive: true })
  writeFileSync(join(adapter.dir, 'R', 'reviews', 'R.yaml'), yaml)
}

// W 过掉，R 已派单（adapter 在 W 通过后 pump 激活 R）。
async function toReview(t) {
  const { host, adapter, def } = start(t)
  await adapter.start(def)
  await finish(host, adapter, 'W', [{ path: 'W.md', content: 'prd', sha256: sha256('W') }])
  assert.equal(adapter.journal.state().nodes.W.status, 'passed')
  return { host, adapter, def }
}

test('[SR-I1] 自审 + sampled 3 条：评审通过，门禁卡片与签字事件都记住是自审', async (t) => {
  const { host, adapter } = await toReview(t)
  const reviewTask = taskOf(host, 'R')
  assert.ok(reviewTask !== undefined, 'R 必须被派单')

  writeReview(adapter, reviewYaml(3))
  await finish(host, adapter, 'R', [{ path: 'reviews/R.yaml', content: reviewYaml(3), sha256: sha256(reviewYaml(3)) }])

  const state = adapter.journal.state()
  assert.equal(state.nodes.R.status, 'passed', `自审应通过: ${state.nodes.R.blockedReason ?? ''}`)
  assert.deepEqual(state.nodes.R.selfReview, { sampled: 3 }, '节点上要留自审事实')
  assert.equal(state.gates.G.state, 'open')

  const card = adapter.view().gates.find(item => item.gateId === 'G')
  assert.deepEqual(card.selfReview, [{ nodeId: 'R', sampled: 3 }], '卡片要标自审')

  await adapter.onGoalControl({ action: 'approve', gateId: 'G', note: '可以', bound: card.bound })
  const signed = adapter.journal.events().filter(entry => entry.kind === 'gate.signed').at(-1)
  assert.deepEqual(signed.selfReview, [{ nodeId: 'R', sampled: 3 }], '签字事件要留自审标记')
  assert.deepEqual(state.gates.G.decision.selfReview, [{ nodeId: 'R', sampled: 3 }], 'decision 也要留')
  const after = adapter.view().gates.find(item => item.gateId === 'G')
  assert.equal(after.decision.selfReview.length, 1, '视图里 audit 时能直接看到')
  adapter.dispose()
})

test('[SR-I2] 自审 + 2 条抽样：节点落 failed、给人可见的 ReviewSampleMissing，不是静默通过', async (t) => {
  const { host, adapter } = await toReview(t)
  host.notifications.length = 0
  writeReview(adapter, reviewYaml(2))
  await finish(host, adapter, 'R', [{ path: 'reviews/R.yaml', content: reviewYaml(2), sha256: sha256(reviewYaml(2)) }])

  const state = adapter.journal.state()
  assert.equal(state.nodes.R.status, 'blocked', '抽样不够必须挡住')
  assert.equal(state.nodes.R.blockedReason, 'failed')
  assert.equal(state.nodes.R.status === 'passed', false, '绝不能通过')
  assert.ok(host.notifications.some(item => /ReviewSampleMissing/.test(item.text)), '要通知人失败原因')
  adapter.dispose()
})

test('[SR-I3] 被抽样规则挡下的评审可以 recheck：返回结构化拒绝，不抛异常把人卡死', async (t) => {
  const { host, adapter } = await toReview(t)
  writeReview(adapter, reviewYaml(2))
  await finish(host, adapter, 'R', [{ path: 'reviews/R.yaml', content: reviewYaml(2), sha256: sha256(reviewYaml(2)) }])
  assert.equal(adapter.journal.state().nodes.R.status, 'blocked')

  const result = await adapter.onGoalControl({ action: 'recheck', nodeId: 'R' })
  assert.equal(result?.accepted, false, `recheck 应给结构化拒绝: ${JSON.stringify(result)}`)
  assert.equal(result.code, 'ReviewSampleMissing', '原因还是抽样不够')
  adapter.dispose()
})

test('[SR-I4] 派单 brief 要告诉评审 agent 抽样规则：sampled、至少 N 条、三个键', async (t) => {
  const { host, adapter } = await toReview(t)
  const brief = String(taskOf(host, 'R')?.brief ?? '')
  assert.match(brief, /sampled/, '不说清楚 agent 只能靠试错')
  assert.match(brief, /3/, '要给出这次至少几条')
  assert.match(brief, /artifact/, '要给出条目的键')
  adapter.dispose()
})

test('[SR-I5] 同一条链换人审（review.selfReview 开着）：不要求 sampled，照常通过', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'p3-review-independent-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  const host = createFakeHost({
    dir: base,
    rooms: [{ id: 'room-1', name: 'SDLC', workDir: base }],
    bots: [{ id: 'bot-pm', name: 'pm' }, { id: 'bot-qa', name: 'qa' }],
  })
  const def = pipeline([
    work('W', 'pm'),
    review('R', 'qa', 'W'),
  ], { review: { selfReview: true } })
  const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir: join(base, 'run'), gateTimeoutMs: 0 })
  await adapter.start(def)
  await finish(host, adapter, 'W', [{ path: 'W.md', content: 'prd', sha256: sha256('W') }])

  // 没有 sampled 也要过——独立审本来就有对抗性
  const yaml = 'checklist:\n  - id: 不可测条目\n    status: pass\n    evidence: "W.md:10"\n  - id: 验收覆盖\n    status: pass\n    evidence: "W.md:11"\n  - id: 边界与异常\n    status: pass\n    evidence: "W.md:12"\n'
  writeReview(adapter, yaml)
  await finish(host, adapter, 'R', [{ path: 'reviews/R.yaml', content: yaml, sha256: sha256(yaml) }])
  assert.equal(adapter.journal.state().nodes.R.status, 'passed')
  assert.equal(adapter.journal.state().nodes.R.selfReview, undefined, '独立审不记自审标记')
  adapter.dispose()
})
