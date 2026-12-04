// P1: a run is a task line. Old runs (and old journals) have no line/ownerBot fields;
// they must read as `line = runId` instead of failing, so demos and历史 run stay readable.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { world } from './harness.js'

const pipeline = nodes => ({
  pipeline: 'lines', version: 1, policyVersion: 1,
  quota: { tasksPerAgent: 20, workersPerTask: 4, depth: 3, globalRunning: 8 },
  dodRegistry: {},
  dialog: { pairLimit: 20, rootLimit: 100, hopLimit: 8, taskLimit: 60 },
  nodes,
})
const work = (id, owner = 'pm') => ({ id, owner, needs: [], kind: 'work', outputs: [`${id}.md`], dod: { machine: [] }, checklist: [] })

test('[L0] 旧 run.started 没有 line/ownerBot：按 runId 解释，不报错', async (t) => {
  const def = pipeline([work('A')])
  const w = await world(t, def)
  // A journal written before P1: the event carries neither field.
  w.journal.commit(() => [{
    kind: 'run.started', runId: 'run-old', pipeline: def, policyVersion: 1,
  }])

  const state = w.snapshot()
  assert.equal(state.runId, 'run-old')
  assert.equal(state.line, 'run-old', '缺 line 时按 runId 解释')
  assert.equal(state.ownerBot ?? null, null, '缺 ownerBot 时如实为空')
  assert.equal(state.status, 'running')
})

test('[L0b] 新 run.started 的 line/ownerBot 会被折叠进 state', async (t) => {
  const def = pipeline([work('A')])
  const w = await world(t, def)
  w.journal.commit(() => [{
    kind: 'run.started', runId: 'run-new', pipeline: def, policyVersion: 1,
    line: 'line-alpha', ownerBot: 'bot-main',
  }])

  const state = w.snapshot()
  assert.equal(state.line, 'line-alpha')
  assert.equal(state.ownerBot, 'bot-main')
  assert.deepEqual(w.replay().line, 'line-alpha', 'replay 也要得到同一个值')
})
