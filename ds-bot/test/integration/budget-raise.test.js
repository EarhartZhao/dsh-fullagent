// M4: the user picked "double and resume". Raising a budget attention doubles the
// run's limit, resumes it, keeps an audit event, and lets the next 100% ask again.
//
// Contract (the implementation follows these assertions):
//   adapter.onGoalControl({ action:'answer', attentionId, answer }) keeps the existing
//   answer shape; for a budget attention answered 'raise the budget' it:
//     - requires the run to be paused and the attention unanswered (else structured
//       refusal, nothing changes);
//     - appends attention.answered, budget.raised{ attentionId, from, to }, run.resumed;
//     - state.budget.limit === from * 2 and state.pipeline.budget.tokens === to;
//     - resets the warn/stop latches so 80% and 100% can fire again on the new limit.
//   'stop the run' still only records the answer: no resume, no limit change.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as core from '../../src/host/engine/core.js'
import { createEngineAdapter } from '../../src/host/engine-adapter.js'
import { createFakeHost, pipeline, work } from './fake-host.js'

function start(t, { tokens = 1000 } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'm4-raise-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  mkdirSync(base, { recursive: true })
  const host = createFakeHost({ dir: base, rooms: [{ id: 'room-1', name: 'G', workDir: base }] })
  const def = pipeline([work('A0', 'pm')], { budget: { tokens } })
  const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir: join(base, 'run'), gateTimeoutMs: 0 })
  return { host, adapter, def }
}

const sessionOf = host => host.tasks[0].sessionId
const sampleIn = (used, { turn = 1, step = 1 } = {}) => ({
  type: 'assistant/message',
  data: { turn, step, usage: { inputTokens: used, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } },
})
// 折叠口径和 dsh-token-meter 一致：**同一个槽位（turn+step）再发样本是替换，不是累加**；
// 换一个槽位才是新增。测试要精确落在某个百分比时，先想清这一次是替换还是累加。
const sayUsage = (host, used, slot) => host.emitSession(sessionOf(host), sampleIn(used, slot))
const budgetAttention = adapter => Object.values(adapter.journal.state().attention)
  .find(item => item.reason === 'budget')
const raisedEvents = adapter => adapter.journal.events().filter(entry => entry.kind === 'budget.raised')
const budgetNotes = host => host.notifications.filter(item => /预算|budget|token/i.test(JSON.stringify(item)))

// Drives the run over 100% so the budget attention appears.
async function overspend(host, adapter, used = 1000) {
  await sayUsage(host, used)
  await adapter.pump()
  const attention = budgetAttention(adapter)
  assert.ok(attention !== undefined, '100% 后要有 budget attention')
  assert.equal(adapter.journal.state().status, 'paused')
  return attention
}

test('[RB1] raise：limit 翻倍、run 恢复、审计事件带新旧 limit', async (t) => {
  const { host, adapter, def } = start(t)
  await adapter.start(def)
  const attention = await overspend(host, adapter)

  const result = await adapter.onGoalControl({ action: 'answer', attentionId: attention.id, answer: 'raise the budget' })
  assert.equal(result?.accepted, true, `raise 应被接受：${JSON.stringify(result)}`)

  const state = adapter.journal.state()
  assert.equal(state.status, 'running', 'raise 之后自动恢复')
  assert.equal(state.budget.limit, 2000, 'limit 翻倍')
  assert.equal(state.pipeline.budget.tokens, 2000, 'pipeline 里的上限也要更新，否则下一轮又按旧值算')
  assert.equal(state.attention[attention.id].answered, 'raise the budget')

  const raised = raisedEvents(adapter)
  assert.equal(raised.length, 1, '留一条审计事件')
  assert.equal(raised[0].from, 1000)
  assert.equal(raised[0].to, 2000)
  assert.equal(raised[0].attentionId, attention.id)
  adapter.dispose()
})

test('[RB2] 幂等：同一条 attention 再 raise 一次被拒，不会二次翻倍', async (t) => {
  const { host, adapter, def } = start(t)
  await adapter.start(def)
  const attention = await overspend(host, adapter)
  await adapter.onGoalControl({ action: 'answer', attentionId: attention.id, answer: 'raise the budget' })
  assert.equal(adapter.journal.state().budget.limit, 2000)

  const again = await adapter.onGoalControl({ action: 'answer', attentionId: attention.id, answer: 'raise the budget' })
  assert.equal(again?.accepted, false, '已答复的 attention 不许再翻倍')
  assert.equal(adapter.journal.state().budget.limit, 2000, 'limit 不能被翻到 4000')
  assert.equal(raisedEvents(adapter).length, 1)
  adapter.dispose()
})

test('[RB3] run 不是 paused 时 raise 被拒，什么都不改', async (t) => {
  const { host, adapter, def } = start(t)
  await adapter.start(def)
  const attention = await overspend(host, adapter)
  await adapter.onGoalControl({ action: 'resume' })
  assert.equal(adapter.journal.state().status, 'running', '人工先恢复，attention 仍未答复')

  const refused = await adapter.onGoalControl({ action: 'answer', attentionId: attention.id, answer: 'raise the budget' })
  assert.equal(refused?.accepted, false, '不是 paused 就不该 raise')
  assert.equal(adapter.journal.state().budget.limit, 1000, 'limit 不变')
  assert.equal(adapter.journal.state().status, 'running', '状态不变')
  assert.equal(raisedEvents(adapter).length, 0)
  adapter.dispose()
})

test('[RB4] stop the run：只记录答复，不恢复、不改 limit', async (t) => {
  const { host, adapter, def } = start(t)
  await adapter.start(def)
  const attention = await overspend(host, adapter)

  const result = await adapter.onGoalControl({ action: 'answer', attentionId: attention.id, answer: 'stop the run' })
  assert.equal(result?.accepted, true, '答复本身要被记录')
  const state = adapter.journal.state()
  assert.equal(state.status, 'paused', 'stop 不恢复')
  assert.equal(state.budget.limit, 1000, 'stop 不改上限')
  assert.equal(state.attention[attention.id].answered, 'stop the run')
  assert.equal(raisedEvents(adapter).length, 0)
  adapter.dispose()
})

test('[RB5] 新 limit 上 80% / 100% 重新成立：翻倍后还能再提醒、再暂停', async (t) => {
  const { host, adapter, def } = start(t)
  await adapter.start(def)
  const first = await overspend(host, adapter)
  await adapter.onGoalControl({ action: 'answer', attentionId: first.id, answer: 'raise the budget' })
  host.notifications.length = 0 // 清通知要清数组本身，budgetNotes() 每次返回新的过滤数组

  // 新 limit 2000：80% = 1600。同一个槽位重发会**替换**原来的 1000，所以总量正好 1600。
  await sayUsage(host, 1600)
  await adapter.pump()
  assert.equal(budgetNotes(host).length, 1, '翻倍后 80% 要重新汇报')
  assert.equal(adapter.journal.state().status, 'running')

  // 100% = 2000。换一个新槽位是**新增** 400（1600+400），正好踩到新 limit。
  await sayUsage(host, 400, { turn: 2 })
  await adapter.pump()
  const state = adapter.journal.state()
  assert.equal(state.status, 'paused', '新 limit 用尽仍要熔断')
  const budgetAttentions = Object.values(state.attention).filter(item => item.reason === 'budget')
  assert.equal(budgetAttentions.length, 2, '第二次熔断要新抛一条，不是复用旧的')
  const ids = budgetAttentions.map(item => item.id)
  assert.equal(new Set(ids).size, 2, '新旧 attention 的 id 必须不同')
  assert.notEqual(ids.find(id => id !== first.id), first.id)
  adapter.dispose()
})

test('[RB6] 非 budget 的 attention 不受影响：答复「raise the budget」只被记录', async (t) => {
  const { adapter, def } = start(t)
  await adapter.start(def)
  const nodeId = 'A0'
  const produced = adapter.journal.commit(snapshot => core.report(snapshot, {
    nodeId, taskId: snapshot.nodes[nodeId].taskId, kind: 'attention',
    attention: { question: '要不要加个缓存？', options: ['加', '不加'], reason: 'question' },
  }))
  const attentionId = produced.attentionId
  assert.ok(attentionId !== undefined, '先造一条普通 attention')

  const result = await adapter.onGoalControl({ action: 'answer', attentionId, answer: 'raise the budget' })
  assert.equal(result?.accepted, true, '普通 attention 照常记录答复')
  assert.equal(adapter.journal.state().budget, undefined, '不许给普通 attention 动预算')
  assert.equal(adapter.journal.state().status, 'running', '也不许 restore/pause 乱动状态')
  assert.equal(raisedEvents(adapter).length, 0)
  adapter.dispose()
})
