// Seam: goal-control payload → adapter → journal events. No DSH, no real sessions.
// RED until ds-bot/src/host/engine-adapter.js exists (M1).
//
// Assumptions taken from docs/pipeline/M1-PLAN.md §2/§4 (confirm with dev):
//   createEngineAdapter({rt, room, pipeline, dir}) -> { start, pump, onTaskEvent,
//                                                        onGoalControl, view, dispose }
//   view() exposes gate cards as view.gates[] (or view.cards[]) with
//   {gateId, ask:[{q, ifRejected}], binds, bound:[{path,sha256}], hashPreview}
//   onGoalControl(payload) accepts the UI body: {action, gateId, note, bound?, target?, reasonCode?}
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { nodeStatus, world } from './harness.js'
import { createEngineAdapter } from '../../src/host/engine-adapter.js'

const DOD = { 'artifact-exists': { cmd: 'node tools/artifact-exists.mjs {artifact}', expectExit: 0, timeoutMs: 60000, onFail: 'missing' } }
const pipeline = (nodes) => ({
  pipeline: 'seam', version: 1, policyVersion: 1,
  quota: { tasksPerAgent: 20, workersPerTask: 4, depth: 3, globalRunning: 20 },
  dodRegistry: DOD,
  dialog: { pairLimit: 20, rootLimit: 100, hopLimit: 8, taskLimit: 60 },
  nodes,
})
const work = (id, owner, needs = []) => ({ id, owner, needs, kind: 'work', outputs: [`${id}.md`], dod: { machine: ['artifact-exists'] } })
const gate = (id, needs, extra = {}) => ({ id, kind: 'gate', approver: 'human', needs, binds: needs.map(need => `${need}.md`), ask: [{ question: '范围对不对', ifRejected: '退回去重做' }], rejectTargets: needs, ...extra })
const sha = text => createHash('sha256').update(text).digest('hex')

async function fakeHost(dir) {
  const listeners = new Set()
  const rt = {
    onTaskEvent(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    notifyUser() {},
    logRoom() {},
    save: async () => {},
    botOf: id => ({ id, name: id }),
    roomOf: () => ({ id: 'room-1', name: 'SDLC', workDir: dir }),
    warn() {},
  }
  return { rt, emit: event => { for (const listener of listeners) listener(event) } }
}

// Drive core directly to "gate open", then attach the adapter to the same journal dir.
async function gateOpen(t, nodes) {
  const def = pipeline(nodes)
  const w = await world(t, def)
  w.start()
  for (const id of ['S0', 'S1']) {
    const node = def.nodes.find(item => item.id === id)
    if (node === undefined || node.kind === 'gate') continue
    w.attempt(() => w.core.report(w.snapshot(), {
      nodeId: id, taskId: w.taskIdOf(id), kind: 'ready', evidence: `${id} done`,
      artifacts: [{ path: `${id}.md`, sha256: sha(id) }], checks: [{ id: 'artifact-exists', exitCode: 0 }],
    }))
  }
  const gateId = def.nodes.find(node => node.kind === 'gate').id
  w.attempt(() => w.core.activate(w.snapshot(), gateId))
  assert.equal(w.snapshot().gates[gateId].state, 'open', 'gate must be open before the seam test')
  return { w, def, gateId }
}

const cardOf = (view, gateId) => {
  const list = view?.gates ?? view?.cards ?? []
  return list.find(card => card.gateId === gateId)
}

test('[seam] goal-control approve：卡片上的 bound 原样进 core，签完门禁 passed', async (t) => {
  const { w, def, gateId } = await gateOpen(t, [work('S0', 'pm'), gate('G1', ['S0']), work('S1', 'dev', ['G1'])])
  const host = await fakeHost(w.dir)
  const adapter = createEngineAdapter({ rt: host.rt, room: { id: 'room-1', name: 'SDLC', workDir: w.dir }, pipeline: def, dir: w.dir })

  const card = cardOf(adapter.view(), gateId)
  assert.ok(card !== undefined, 'view() must expose the open gate card')
  await adapter.onGoalControl({ action: 'approve', gateId, note: '范围可以', bound: card.bound })

  assert.equal(w.snapshot().gates[gateId].state, 'signed')
  assert.equal(nodeStatus(w.snapshot(), gateId), 'passed')
  await adapter.pump()
  assert.equal(nodeStatus(w.snapshot(), 'S1'), 'active', 'pump must activate the next node')
  adapter.dispose()
})

test('[seam] goal-control reject：白名单目标 stale，敷衍理由被拒且状态不动', async (t) => {
  const { w, def, gateId } = await gateOpen(t, [work('S0', 'pm'), gate('G1', ['S0']), work('S1', 'dev', ['G1'])])
  const host = await fakeHost(w.dir)
  const adapter = createEngineAdapter({ rt: host.rt, room: { id: 'room-1', name: 'SDLC', workDir: w.dir }, pipeline: def, dir: w.dir })

  await assert.rejects(
    () => adapter.onGoalControl({ action: 'reject', gateId, target: 'S0', reasonCode: 'scope', note: '再改改' }),
    error => error?.code === 'IllegalTransition',
    '“再改改”必须被拒，不能静默当成驳回',
  )
  assert.equal(w.snapshot().gates[gateId].state, 'open', '被拒的驳回不能改动门禁')

  await adapter.onGoalControl({ action: 'reject', gateId, target: 'S0', reasonCode: 'scope', note: 'S0 缺 non-goal，退回重写' })
  // 被驳回的是上游 S0：G1 此刻不该再等人签，它先等上游重跑。签一个上游还在 stale 的
  // gate，等于让人确认一份还不存在的新版本。
  assert.equal(w.snapshot().gates[gateId].state, 'closed', '驳回后下游 gate 先关闭，等上游重跑')
  assert.notEqual(w.snapshot().gates[gateId].state, 'open', '被驳回的下游 gate 不能仍然可签')
  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'stale', '被驳回的目标 stale')

  // 上游重跑：stale → active → 交活 → passed，G1 必须自己重新打开。
  w.attempt(() => w.core.activate(w.snapshot(), 'S0'))
  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'active', 'stale 的上游要能重新开始')
  w.attempt(() => w.core.report(w.snapshot(), {
    nodeId: 'S0', taskId: w.taskIdOf('S0'), kind: 'ready', evidence: 'S0 重写完成',
    artifacts: [{ path: 'S0.md', sha256: sha('S0') }], checks: [{ id: 'artifact-exists', exitCode: 0 }],
  }))
  await adapter.pump()
  assert.equal(w.snapshot().gates[gateId].state, 'open', 'S0 重新跑过之后 G1 再次打开')
  assert.equal(nodeStatus(w.snapshot(), gateId), 'active')
  adapter.dispose()
})
