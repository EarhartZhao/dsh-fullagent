// The real project needs the user's own words in the S0 brief: the adapter renders the
// brief itself, so without a pipeline-level `brief` the first agent can only guess.
// Contract: `brief` rides parse → run.started → state.brief → the work/review brief.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { world } from '../engine/harness.js'
import { createEngineAdapter } from '../../src/host/engine-adapter.js'
import { createFakeHost, pipeline, work } from './fake-host.js'

const REQUEST = '做一个类似轻量版 Excalidraw 的共享文档网页：多端同时打开编辑，实时看到对方的光标位置和修改内容，断网重连后自动合并、不覆盖彼此。'

const manager = (id, owner = 'pm') => ({
  id, owner, needs: [], kind: 'work', outputs: [`${id}.md`],
  dod: { machine: ['artifact-exists'] }, mode: 'manager',
})

async function startedRun(t, def) {
  const dir = mkdtempSync(join(tmpdir(), 'brief-run-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const host = createFakeHost({ dir })
  const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir, gateTimeoutMs: 0 })
  const run = await adapter.start(def)
  const w = await world(t, def, { dir })
  return { dir, host, adapter, w, run }
}

const dispatchedBrief = (w, host, nodeId) => {
  const task = host.tasks.find(item => String(item.title).includes(`] ${nodeId}`))
  assert.ok(task !== undefined, `node ${nodeId} must be dispatched`)
  return String(task.brief)
}

test('[B1] 需求原文进 run.started 与 state，并带在 S0 派单 brief 的开头', async (t) => {
  const def = pipeline([work('S0', 'pm')], { brief: REQUEST })
  const { host, adapter, w } = await startedRun(t, def)

  const started = w.known().find(entry => entry.kind === 'run.started')
  assert.equal(started?.brief, REQUEST, 'run.started 要带上需求原文')
  assert.equal(w.snapshot().brief, REQUEST, 'state 要从事件里重算出同一份需求')

  const brief = dispatchedBrief(w, host, 'S0')
  assert.match(brief, /The user's request, verbatim:/, '派单 brief 要有需求段标题')
  assert.ok(brief.includes(REQUEST), '需求原文必须逐字出现')
  assert.ok(brief.indexOf(REQUEST) < brief.indexOf('Engine run'), '需求段要在原有指令之前')
  assert.match(brief, /Everything below serves that request\./)
  assert.match(brief, /Write exactly these outputs/, '原有的节点指令不能被替换掉')
  adapter.dispose()
})

test('[B2] 不传 brief 时派单 brief 与改动前一致', async (t) => {
  const def = pipeline([work('S0', 'pm')])
  const { host, adapter, w } = await startedRun(t, def)

  const started = w.known().find(entry => entry.kind === 'run.started')
  assert.ok(started !== undefined)
  assert.equal(started.brief, undefined, '没有需求就不带这个字段')

  const brief = dispatchedBrief(w, host, 'S0')
  assert.doesNotMatch(brief, /The user's request/, '没有需求时不许凭空加一段')
  assert.match(brief, /Write exactly these outputs/)
  adapter.dispose()
})

test('[B3] 9000 字的需求截断到 8000 字原文前缀，不报错', async (t) => {
  const long = `需求：${'x'.repeat(9000)}`
  const def = pipeline([work('S0', 'pm')], { brief: long })
  const { adapter, w } = await startedRun(t, def)

  const kept = w.snapshot().brief
  assert.equal(kept.length, 8000, '超长需求保留前 8000 字')
  assert.equal(kept, long.trim().slice(0, 8000), '保留的必须是原文前缀，不能是别的片段')
  adapter.dispose()
})

test('[B4] worker 的 brief 不带需求原文（它只做 manager 拆出来的那一块）', async (t) => {
  const def = pipeline([manager('S0')], { brief: REQUEST })
  const { host, adapter } = await startedRun(t, def)
  const parentTaskId = adapter.view().nodes.find(node => node.id === 'S0').taskId
  const spawned = await adapter.requestWorker(parentTaskId, { title: '做接口', brief: '把接口做出来' })
  assert.equal(spawned.ok, true)

  const worker = host.tasks.find(task => String(task.title).includes('worker of'))
  assert.ok(worker !== undefined)
  assert.doesNotMatch(String(worker.brief), /The user's request/, 'worker 的 brief 由 manager 给，不重复整段需求')
  adapter.dispose()
})
