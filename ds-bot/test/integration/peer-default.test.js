// P6a:角色 agent 之间默认不直接对话。
//
// 目标分层是：主 agent ↔ 主-子agent（任务线）↔ 角色 agent；角色之间不对话，只与
// 自己所属的任务线通信。peer_send 是有用的能力（demo 那轮前后端靠它对出了跨端
// bug），但按这个模型它不该是默认——默认放开就等于「角色之间随便聊」成了事实规则。
// 所以缺省 `dialog.peerToPeer === false`，要用的 pipeline 显式打开。
//
// 拒绝也要有审计（peer.rejected）并照旧升级给双方角色，不能让发送方以为消息被听到。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createEngineAdapter } from '../../src/host/engine-adapter.js'
import { createFakeHost, pipeline, work } from './fake-host.js'

const dialogOf = options => ({ pairLimit: 20, rootLimit: 99, hopLimit: 8, taskLimit: 60, ...options })

async function started(t, options = undefined) {
  const dir = mkdtempSync(join(tmpdir(), 'p6-peer-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const host = createFakeHost({ dir })
  const def = pipeline([work('A', 'pm'), work('B', 'dev')], { dialog: dialogOf(options) })
  const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir, gateTimeoutMs: 0 })
  await adapter.start(def)
  const taskOf = nodeId => adapter.view().nodes.find(node => node.id === nodeId).taskId
  const briefOf = nodeId => String(host.tasks.find(item => String(item.title).includes(`] ${nodeId}`))?.brief ?? '')
  return { host, adapter, taskOf, briefOf }
}

const peerEvents = adapter => adapter.journal.events().filter(entry => entry.kind === 'peer.message')
const rejectEvents = adapter => adapter.journal.events().filter(entry => entry.kind === 'peer.rejected')
const escalations = adapter => adapter.journal.state().escalations ?? []

test('[P6-P1] 默认（无 peerToPeer）：peer_send 一律被拒、留审计、升级照旧、不投递', async (t) => {
  const { host, adapter, taskOf } = await started(t)
  const a = taskOf('A')
  const b = taskOf('B')
  const deliveredBefore = host.delivered.length

  const refused = await adapter.peerSend(a, { to: b, text: '接口契约帮我确认一下', path: [a] })
  assert.equal(refused?.ok, false, '默认必须拒绝，不能把「角色互聊」当事实规则')
  assert.equal(refused?.error, 'PEER_REJECTED')
  assert.equal(refused?.code ?? refused?.reason, 'peer-to-peer-disabled', '拒绝原因要能分支')
  assert.match(String(refused?.message ?? ''), /任务线|主-子agent|报告|任务/, '要告诉它去报告给所属任务线，而不是重试')

  assert.equal(host.delivered.length, deliveredBefore, '被拒的消息不许投递')
  assert.equal(peerEvents(adapter).length, 0, '被拒不许落 peer.message（不能看起来像送达）')
  const rejected = rejectEvents(adapter)
  assert.equal(rejected.length, 1, '拒绝必须留审计')
  assert.equal(rejected[0].reason, 'peer-to-peer-disabled')

  const escalated = escalations(adapter)
  assert.ok(escalated.length >= 1, '拒绝照旧升级，不许静默')
  const text = JSON.stringify(escalated)
  assert.match(text, /pm/, '升级要提到发起方角色')
  assert.match(text, /dev/, '升级要提到目标方角色')
  adapter.dispose()
})

test('[P6-P2] 显式 dialog.peerToPeer: true：恢复现有能力（落 peer.message、恰好投递一次）', async (t) => {
  const { host, adapter, taskOf } = await started(t, { peerToPeer: true })
  const a = taskOf('A')
  const b = taskOf('B')

  const sent = await adapter.peerSend(a, { to: b, text: '协议对一下', path: [a] })
  assert.notEqual(sent?.ok, false, `显式开启后应恢复：${JSON.stringify(sent)}`)
  assert.equal(peerEvents(adapter).length, 1)
  assert.equal(host.delivered.length, 1, '只投递一次')
  adapter.dispose()
})

test('[P6-P3] 派单 brief 写明当前是否允许 peer_send，别让 agent 撞墙才知道', async (t) => {
  const off = await started(t)
  const offBrief = off.briefOf('A')
  if (/peer_send/.test(offBrief)) {
    assert.match(offBrief, /disabled|not allowed|cannot|can't|报告|任务线/i, `默认关闭时 brief 不能只教它用：${offBrief.slice(0, 300)}`)
  }
  off.adapter.dispose()

  const on = await started(t, { peerToPeer: true })
  assert.match(on.briefOf('A'), /peer_send/, '显式开启时要告诉它可以用')
  on.adapter.dispose()
})

test('[P6-P4] 非法值 peerToPeer: "yes" 是定义错误，带字段与值（不静默当 false/true）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p6-peer-bad-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const host = createFakeHost({ dir })
  const def = pipeline([work('A', 'pm')], { dialog: dialogOf({ peerToPeer: 'yes' }) })
  const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir, gateTimeoutMs: 0 })
  let error
  try {
    await adapter.start(def)
  } catch (caught) {
    error = caught
  }
  assert.equal(error?.code, 'IllegalGraph', '非法值要在定义层被拒')
  assert.equal(error.details?.field, 'peerToPeer', '要指到字段')
  assert.equal(error.details?.value, 'yes', '要带原值')
  assert.equal(host.tasks.length, 0, '定义错了不许派单')
  adapter.dispose()
})
