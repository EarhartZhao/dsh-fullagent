// A review that fails twice asks a person what to do about the upstream work. The answer
// must decide that work: recording it alone put the same review back on the same
// artifacts (measured on a real run: attempt 3 failed exactly like 1 and 2).
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createEngineAdapter } from '../../src/host/engine-adapter.js'
import { createFakeHost, pipeline, sha256, work, writeNodeMeta } from './fake-host.js'

const review = (id, owner, reviewOf, checklist) => ({
  id, owner, needs: [reviewOf], kind: 'review', reviewOf, checklist, checklistFrom: 'pipeline',
  outputs: [`reviews/${id}.yaml`], dod: { machine: [], forbidden: [] },
})
const FAILING = 'checklist:\n  - id: c1\n    status: fail\n    evidence: "prd.md:1 缺少回收态验收"\n'

function start(t) {
  const base = mkdtempSync(join(tmpdir(), 'm4-review-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  mkdirSync(base, { recursive: true })
  const host = createFakeHost({ dir: base, rooms: [{ id: 'room-1', name: 'G', workDir: base }] })
  const def = pipeline([work('P', 'pm'), review('R', 'dev', 'P', ['c1'])])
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

// Drives P to passed, then R to two failed reviews, which raises the escalation.
async function escalated(t) {
  const { host, adapter, def, base } = start(t)
  await adapter.start(def)
  await finish(host, adapter, 'P', [{ path: 'P.md', content: 'prd', sha256: sha256('prd') }])
  assert.equal(adapter.journal.state().nodes.P.status, 'passed')
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    mkdirSync(join(adapter.dir, 'R', 'reviews'), { recursive: true })
    writeFileSync(join(adapter.dir, 'R', 'reviews', 'R.yaml'), FAILING)
    const state = adapter.journal.state()
    await host.emitTask({
      type: 'task.completed', taskId: state.nodes.R.taskId,
      sessionId: `s-R${attempt}`, botId: 'bot-pm', status: 'done', summary: 'reviewed',
    })
    await adapter.pump()
  }
  const state = adapter.journal.state()
  assert.equal(state.nodes.R.status, 'changes_requested')
  const attention = Object.values(state.attention).find(item => item.reason === 'review-escalation')
  assert.ok(attention !== undefined, '两次失败后要抛 review-escalation')
  return { host, adapter, base, def, attention }
}

test('[E1] 答复 rework upstream：上游节点重开、预审作废、重新派单，返工 brief 带理由', async (t) => {
  const { host, adapter, attention } = await escalated(t)
  const before = taskOf(host, 'P')
  const result = await adapter.onGoalControl({ action: 'answer', attentionId: attention.id, answer: 'rework upstream' })
  assert.equal(result?.accepted, true, `rework upstream 应被执行：${JSON.stringify(result)}`)
  assert.equal(result.reworked, 'P')
  assert.equal(result.attempt, 2)

  const state = adapter.journal.state()
  assert.equal(state.nodes.P.status, 'active', '上游节点重新派单')
  assert.equal(state.nodes.P.attempt, 2)
  assert.equal(state.nodes.R.status, 'stale', '失败的预审随上游作废')
  assert.equal(state.attention[attention.id].answered, 'rework upstream', '人要的决定留在 journal 里')

  const next = taskOf(host, 'P')
  assert.notEqual(next, before, '派了一个新的上游任务')
  assert.match(String(next.brief), /rework attempt 2 requested by the user/i, '返工 brief 要说明是返工')
  assert.match(String(next.brief), /Review "R" failed twice/, '理由要带进 brief')
  const reworked = adapter.journal.state().nodes.P.lastRework
  assert.ok(reworked !== undefined && /failed twice/.test(String(reworked.note)))
  adapter.dispose()
})

test('[E2] 答复 stop the run：run 直接失败，不改上游', async (t) => {
  const { host, adapter, attention } = await escalated(t)
  const result = await adapter.onGoalControl({ action: 'answer', attentionId: attention.id, answer: 'stop the run' })
  assert.equal(result?.accepted, true)
  const state = adapter.journal.state()
  assert.equal(state.status, 'failed')
  assert.equal(state.nodes.P.status, 'passed', 'stop 不动上游')
  assert.equal(state.nodes.P.attempt, 1)
  assert.equal(host.tasks.filter(task => String(task.title ?? '').startsWith('[P#')).length, 1, '没有再派单')
  adapter.dispose()
})

test('[E3] 尚未实现的选项与被答复过的问题都结构化拒绝，且不写任何事件', async (t) => {
  const { adapter, attention } = await escalated(t)
  const before = adapter.journal.state().seq
  const refused = await adapter.onGoalControl({ action: 'answer', attentionId: attention.id, answer: 'accept with the open findings' })
  assert.equal(refused?.accepted, false)
  assert.match(String(refused.message), /not implemented yet/)
  assert.equal(adapter.journal.state().seq, before, '拒绝不写事件')
  assert.equal(adapter.journal.state().attention[attention.id].answered, null, '问题仍保持未答')

  const bogus = await adapter.onGoalControl({ action: 'answer', attentionId: attention.id, answer: '随便写点什么' })
  assert.equal(bogus?.accepted, false)
  assert.match(String(bogus.message), /rework upstream|stop the run/)

  await adapter.onGoalControl({ action: 'answer', attentionId: attention.id, answer: 'rework upstream' })
  const again = await adapter.onGoalControl({ action: 'answer', attentionId: attention.id, answer: 'rework upstream' })
  assert.equal(again?.accepted, false, '同一个问题不能答复两次')
  assert.equal(adapter.journal.state().nodes.P.attempt, 2, '不会二次返工')
  adapter.dispose()
})
