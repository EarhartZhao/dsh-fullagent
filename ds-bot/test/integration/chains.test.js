// I1–I5 integration chains for M1: card → sign → hash invalidation → task event → restart.
// Uses a fake host (no DSH, no real sessions). RED until engine-adapter.js lands.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { parse as parseYaml } from '../../../tools/lib/yaml.mjs'
import { nodeStatus, world } from '../engine/harness.js'
import { createEngineAdapter } from '../../src/host/engine-adapter.js'
import { createFakeHost, gate, pipeline, sha256, work, writeNodeMeta } from './fake-host.js'

const report = (w, nodeId) => w.attempt(() => w.core.report(w.snapshot(), {
  nodeId, taskId: w.taskIdOf(nodeId), kind: 'ready', evidence: `${nodeId} done`,
  artifacts: [{ path: `${nodeId}.md`, sha256: sha256(nodeId) }],
  checks: [{ id: 'artifact-exists', exitCode: 0 }],
}))

async function runToGate(t) {
  const def = pipeline([work('S0', 'pm'), gate('G1', ['S0']), work('S1', 'dev', ['G1'])])
  const w = await world(t, def)
  w.start()
  report(w, 'S0')
  w.attempt(() => w.core.activate(w.snapshot(), 'G1'))
  assert.equal(w.snapshot().gates.G1.state, 'open')
  const host = createFakeHost({ dir: w.dir })
  const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir: w.dir })
  return { def, w, host, adapter }
}

const cardOf = (view, gateId) => (view?.gates ?? view?.cards ?? []).find(card => card.gateId === gateId)

test('[I1] 引擎 → 门禁卡：ask、ifRejected、binds、hash 前 12 位都在卡片上', async (t) => {
  const { adapter } = await runToGate(t)
  const card = cardOf(adapter.view(), 'G1')
  assert.ok(card !== undefined, 'view() 必须给出门禁卡')
  assert.equal(card.gateId, 'G1')
  assert.equal(card.ask[0].q ?? card.ask[0].question, '范围对不对')
  assert.equal(card.ask[0].ifRejected, '退回去重做')
  assert.deepEqual(card.binds, ['S0.md'])
  assert.equal(card.hashPreview, sha256('S0').slice(0, 12))
  assert.deepEqual(card.bound.map(item => item.path), ['S0.md'])
  adapter.dispose()
})

test('[I2] 用户签字 → 事件 → 门禁 passed，pump 派发下一节点', async (t) => {
  const { w, host, adapter } = await runToGate(t)
  const card = cardOf(adapter.view(), 'G1')
  await adapter.onGoalControl({ action: 'approve', gateId: 'G1', note: '范围可以', bound: card.bound })
  assert.equal(w.snapshot().gates.G1.state, 'signed')
  assert.equal(nodeStatus(w.snapshot(), 'G1'), 'passed')
  await adapter.pump()
  assert.equal(nodeStatus(w.snapshot(), 'S1'), 'active', 'pump 必须把 S1 派起来')
  assert.equal(host.tasks.length, 1, 'adapter 必须通过 rt.startTask 派单')
  assert.match(JSON.stringify(host.tasks[0]), /S1|dev/, '派单要带节点或角色信息')
  adapter.dispose()
})

test('[I3] 签字后工件被改：gate 回 open、下游 stale、只通知签字人', async (t) => {
  const { w, host, adapter } = await runToGate(t)
  const card = cardOf(adapter.view(), 'G1')
  await adapter.onGoalControl({ action: 'approve', gateId: 'G1', note: '范围可以', bound: card.bound })
  await adapter.pump()
  host.notifications.length = 0

  // 上游节点重新交了一版工件：adapter 在 task.completed 时算新 hash。
  writeNodeMeta(w.dir, 'S0', [{ path: 'S0.md', content: 'v2', sha256: sha256('v2') }])
  host.emitTask({ type: 'task.completed', botId: 'pm', taskId: w.snapshot().nodes.S0.taskId, sessionId: 's-0', status: 'done' })
  await adapter.pump()

  const events = w.known().map(entry => entry.kind)
  assert.ok(events.includes('gate.reopened'), '旧签字必须失效')
  assert.equal(w.snapshot().gates.G1.state, 'open')
  assert.equal(nodeStatus(w.snapshot(), 'S1'), 'stale', '下游必须 stale')
  assert.equal(host.notifications.length, 1, '只通知一次，不重复打扰')
  assert.match(JSON.stringify(host.notifications[0]), /G1|签字|变更|hash/i)
  adapter.dispose()
})

test('[I4] task.completed → onTaskEvent → task.reported，引擎判过并开下一门', async (t) => {
  const def = pipeline([work('S0', 'pm'), gate('G1', ['S0'])])
  const w = await world(t, def)
  w.start()
  const host = createFakeHost({ dir: w.dir })
  const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir: w.dir })

  writeNodeMeta(w.dir, 'S0', [{ path: 'S0.md', content: 'v1', sha256: sha256('S0') }])
  host.emitTask({ type: 'task.completed', botId: 'pm', taskId: w.snapshot().nodes.S0.taskId, sessionId: 's-0', status: 'done' })
  await adapter.pump()

  assert.equal(nodeStatus(w.snapshot(), 'S0'), 'passed')
  assert.ok(w.known().some(entry => entry.kind === 'task.reported'), '收报必须落成事件')
  assert.equal(w.snapshot().gates.G1.state, 'open', 'S0 通过后 G1 打开')
  adapter.dispose()
})

test('[I5] 重启恢复：dispose 后同一目录重建 adapter，状态与视图一致且不重复派单', async (t) => {
  const { def, w, adapter } = await runToGate(t)
  const card = cardOf(adapter.view(), 'G1')
  await adapter.onGoalControl({ action: 'approve', gateId: 'G1', note: '范围可以', bound: card.bound })
  await adapter.pump()
  const before = adapter.view()
  const eventsBefore = w.known().length
  adapter.dispose()

  const host = createFakeHost({ dir: w.dir })
  const again = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir: w.dir })
  assert.deepEqual(again.view(), before, '重启后视图必须与重启前一致')
  await again.pump()
  assert.deepEqual(again.view(), before, '重启再 pump 不得重复派单或改动状态')
  assert.equal(w.known().length, eventsBefore, '没有新事实就不该写新事件')
  again.dispose()
})

// The one integration case that must NOT use the fake runner: it proves the adapter's
// DoD path still matches the real tools/*.mjs signature. Fixture copied from
// tools/selftest.mjs so the two cannot drift apart silently.
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const GOOD_BRIEF = `# Brief\n\n## 目标\n让用户能查看订单。\n\n## 成功指标\n订单页可用率 99.9%。\n\n## 非目标\n不做订单导出。\n`

test('[I4] 不注入 runCheck：真实 check-brief.mjs 判 S0，合规过、缺非目标不过', async (t) => {
  const def = parseYaml(readFileSync(join(REPO_ROOT, '.dsh/pipeline/product-full.yaml'), 'utf8'))
  const s0 = def.nodes.find(node => node.id === 'S0-intake')
  assert.ok(s0.dod.machine.includes('check-brief'), 'product-full.yaml 的 S0 必须仍然挂真实 check-brief')

  const runCase = async (content) => {
    const w = await world(t, def)
    w.start()
    const host = createFakeHost({ dir: w.dir, runCheck: false })
    const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir: w.dir, root: REPO_ROOT })
    writeNodeMeta(w.dir, 'S0-intake', [{ path: 'brief.md', content, sha256: sha256(content) }])
    await host.emitTask({
      type: 'task.completed', botId: 'pm', sessionId: 's0', status: 'done',
      taskId: w.snapshot().nodes['S0-intake'].taskId,
    })
    await adapter.pump()
    return { w, host, adapter }
  }

  const good = await runCase(GOOD_BRIEF)
  assert.equal(nodeStatus(good.w.snapshot(), 'S0-intake'), 'passed', '合规 brief 必须由真实脚本判过')
  good.adapter.dispose()

  // 行内写法是 agent 最可能用的格式，S0 第一天就会被它误拒，必须一起守住。
  const inline = await runCase('目标：让用户能查看订单。\n成功指标：订单页可用率 99.9%。\n非目标：不做订单导出。\n')
  assert.equal(nodeStatus(inline.w.snapshot(), 'S0-intake'), 'passed', '行内 brief 也必须能过')
  inline.adapter.dispose()

  const bad = await runCase(GOOD_BRIEF.replace('\n## 非目标\n不做订单导出。\n', '\n'))
  assert.notEqual(nodeStatus(bad.w.snapshot(), 'S0-intake'), 'passed', '缺非目标的 brief 必须不过')
  assert.equal(nodeStatus(bad.w.snapshot(), 'S0-intake'), 'blocked', '失败要停在 blocked，不能假装完成')
  assert.ok(bad.w.known().some(entry => entry.kind === 'task.reported' && entry.reportKind === 'failed'), '失败必须留痕')
  assert.match(JSON.stringify(bad.host.notifications), /S0-intake|DoDNotMet|brief/, '人要看到为什么没过')
  bad.adapter.dispose()
})
