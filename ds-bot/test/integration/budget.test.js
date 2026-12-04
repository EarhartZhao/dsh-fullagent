// M4: token budget. The only source is the host's session projection; a missing
// reading is "unknown", never a guess. 80% warns once, 100% pauses the run once.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createEngineAdapter } from '../../src/host/engine-adapter.js'
import { createFakeHost, pipeline, work } from './fake-host.js'

function start(t, { tokens, usage }) {
  const base = mkdtempSync(join(tmpdir(), 'm4-budget-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  mkdirSync(base, { recursive: true })
  const read = sessionId => {
    const value = usage.get(sessionId)
    if (value === undefined) return undefined
    // Every name a projection may use for "this session's tokens".
    return { input: value, output: 0, total: value, totalTokens: value, used: value }
  }
  const host = createFakeHost({ dir: base, rooms: [{ id: 'room-1', name: 'G', workDir: base }], tokenUsage: read })
  const def = pipeline([work('A0', 'pm')], { ...(tokens === undefined ? {} : { budget: { tokens } }) })
  const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir: join(base, 'run'), gateTimeoutMs: 0 })
  return { host, adapter, def, usage }
}

const sessionOf = host => host.tasks[0].sessionId
const budgetOf = adapter => adapter.journal.state().budget
const budgetNotes = host => host.notifications.filter(item => /预算|budget|token/i.test(JSON.stringify(item)))

test('[T1] 80% 只汇报一次；100% 暂停并抛一条 budget attention，不重复', async (t) => {
  const { host, adapter, def, usage } = start(t, { tokens: 1000, usage: new Map() })
  await adapter.start(def)
  const session = sessionOf(host)

  usage.set(session, 500)
  await adapter.pump()
  assert.equal(budgetOf(adapter)?.limit, 1000)
  assert.equal(budgetOf(adapter)?.used, 500)
  assert.equal(adapter.view().panel.head.budget, 0.5, '面板显示真实比例')
  assert.match(adapter.view().panel.line, /预算 50%/, '预算段按比例出现')
  assert.equal(budgetNotes(host).length, 0, '50% 不该提醒')

  usage.set(session, 800)
  await adapter.pump()
  assert.equal(budgetNotes(host).length, 1, '80% 恰好一条汇报')
  assert.equal(adapter.journal.state().status, 'running')

  usage.set(session, 820)
  await adapter.pump()
  assert.equal(budgetNotes(host).length, 1, '80% 区间只提醒一次')

  usage.set(session, 1000)
  await adapter.pump()
  const state = adapter.journal.state()
  assert.equal(state.status, 'paused', '100% 熔断：run 暂停')
  const attention = Object.values(state.attention).filter(item => item.reason === 'budget')
  assert.equal(attention.length, 1, '恰好一条 budget attention')
  assert.ok(Array.isArray(attention[0].options) && attention[0].options.length > 0, '要给人选项')

  await adapter.pump()
  const again = Object.values(adapter.journal.state().attention).filter(item => item.reason === 'budget')
  assert.equal(again.length, 1, '已暂停后不重复抛')
  adapter.dispose()
})

test('[T2] 没有 budget.tokens 时不限：用量再大也不暂停、不提醒', async (t) => {
  const { host, adapter, def, usage } = start(t, { tokens: undefined, usage: new Map() })
  await adapter.start(def)
  usage.set(sessionOf(host), 10_000_000)
  await adapter.pump()
  assert.equal(budgetOf(adapter)?.limit ?? null, null)
  assert.equal(adapter.journal.state().status, 'running')
  assert.equal(adapter.view().panel.head.budget, null, '没有上限就没有比例')
  assert.doesNotMatch(adapter.view().panel.line, /预算/)
  assert.equal(budgetNotes(host).length, 0)
  adapter.dispose()
})

test('[T3] 取不到 tokenUsage 时跳过：budget 保持未知，不编数字', async (t) => {
  const { host, adapter, def } = start(t, { tokens: 1000, usage: new Map() })
  await adapter.start(def)
  // usage 里没有这个 session → projection 返回空
  await adapter.pump()
  assert.equal(budgetOf(adapter), undefined, '没有读数就不要造一个 budget')
  assert.equal(adapter.view().panel.head.budget, null)
  assert.doesNotMatch(adapter.view().panel.line, /预算/)
  assert.equal(budgetNotes(host).length, 0)
  assert.equal(adapter.journal.state().status, 'running')
  adapter.dispose()
})
