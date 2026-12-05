// M4: lateral task-to-task messages. The engine is the only route: it checks the
// causal chain against the journal, delivers once, and escalates a refusal to both
// roles. Tasks never talk to each other directly.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createEngineAdapter } from '../../src/host/engine-adapter.js'
import { createFakeHost, pipeline, work } from './fake-host.js'

// P6:角色之间默认不直接对话（`dialog.peerToPeer` 缺省 false）。这一组用例钉的是
// 「显式开启后」的能力，所以每份定义都显式写上 peerToPeer: true；默认关闭的行为
// 在 peer-default.test.js 里单独钉。
const dialog = pairLimit => ({ pairLimit, rootLimit: 99, hopLimit: 8, taskLimit: 60, peerToPeer: true })

async function started(t, { pairLimit = 20 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'm4-peer-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const host = createFakeHost({ dir })
  const def = pipeline([work('A', 'pm'), work('B', 'dev')], { dialog: dialog(pairLimit) })
  const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir, gateTimeoutMs: 0 })
  await adapter.start(def)
  const taskOf = nodeId => adapter.view().nodes.find(node => node.id === nodeId).taskId
  const sessionOf = nodeId => {
    const task = host.tasks.find(item => String(item.title).includes(`] ${nodeId}`))
    return task?.sessionId
  }
  return { host, adapter, taskOf, sessionOf }
}

const peerEvents = adapter => adapter.journal.events().filter(entry => entry.kind === 'peer.message')
const rejectEvents = adapter => adapter.journal.events().filter(entry => entry.kind === 'peer.rejected')
const escalations = adapter => adapter.journal.state().escalations ?? []

const send = (adapter, fromId, input) => {
  assert.equal(typeof adapter.peerSend, 'function', 'adapter 必须提供 peerSend 入口')
  return adapter.peerSend(fromId, input)
}

test('[P1] 正常一条：落 peer.message、目标会话恰好收到一次、返回成功', async (t) => {
  const { host, adapter, taskOf, sessionOf } = await started(t)
  const a = taskOf('A')
  const b = taskOf('B')

  const result = await send(adapter, a, { to: b, text: '接口契约帮我确认一下', path: [a] })
  assert.notEqual(result?.ok, false, `发送应被接受：${JSON.stringify(result)}`)

  const messages = peerEvents(adapter)
  assert.equal(messages.length, 1, 'peer.message 必须落 journal（审计）')
  assert.equal(messages[0].from, a)
  assert.equal(messages[0].to, b)
  assert.equal(messages[0].text, '接口契约帮我确认一下')
  assert.deepEqual(messages[0].path, [a])

  assert.equal(host.delivered.length, 1, '只投递一次，不许多投')
  assert.equal(host.delivered[0].sessionId, sessionOf('B'), '投给目标的 task 会话')
  assert.match(String(host.delivered[0].text), /接口契约/)
  adapter.dispose()
})

// A task seat answers and reports in one turn, so a message queued for its "next turn"
// is dropped when that turn ends (measured on a real run: the inbox splice removed it and
// the turn never saw it). The relay must cut into the running turn.
test('[P6] 投递方式：目标回合在跑时 steer，空闲时才 follow-up', async (t) => {
  const { host, adapter, taskOf, sessionOf } = await started(t)
  const a = taskOf('A')
  const b = taskOf('B')

  host.rt.live = { get: id => (id === sessionOf('B') ? { turn: 1 } : undefined) }
  await send(adapter, a, { to: b, text: '在跑时', path: [a] })
  assert.equal(host.delivered.at(-1).steer, true, '目标正在回合里，必须 steer 进这个回合')

  host.rt.live = { get: () => undefined }
  await send(adapter, a, { to: b, text: '空闲时', path: [a] })
  assert.equal(host.delivered.at(-1).steer, false, '空闲席位按下一回合的消息投递')
  adapter.dispose()
})

test('[P2] 超 pair 预算：PEER_REJECTED(pair-limit)、不投递、升级点名双方角色', async (t) => {
  const { host, adapter, taskOf } = await started(t, { pairLimit: 2 })
  const a = taskOf('A')
  const b = taskOf('B')

  assert.notEqual((await send(adapter, a, { to: b, text: '第一问', path: [a] }))?.ok, false)
  assert.notEqual((await send(adapter, a, { to: b, text: '第二问', path: [a] }))?.ok, false)
  assert.equal(host.delivered.length, 2)

  const refused = await send(adapter, a, { to: b, text: '第三问', path: [a] })
  assert.equal(refused?.ok, false, '超预算必须被拒，不能静默丢弃')
  assert.equal(refused?.code ?? refused?.reason, 'pair-limit')

  assert.equal(host.delivered.length, 2, '被拒的消息不许投递')
  assert.equal(peerEvents(adapter).length, 2, '被拒也不落 peer.message')
  const rejected = rejectEvents(adapter)
  assert.equal(rejected.length, 1, '拒绝要留审计')
  assert.equal(rejected[0].reason, 'pair-limit')

  const escalated = escalations(adapter)
  assert.ok(escalated.length >= 1, '拒绝要升级，不许静默')
  const text = JSON.stringify(escalated)
  assert.match(text, /pm/, '升级要提到发起方的角色')
  assert.match(text, /dev/, '升级要提到目标方的角色')
  adapter.dispose()
})

test('[P3] 防环：A→B→A 的链上再发请求被拒、不投递', async (t) => {
  const { host, adapter, taskOf } = await started(t)
  const a = taskOf('A')
  const b = taskOf('B')

  assert.notEqual((await send(adapter, a, { to: b, text: '问 B', path: [a] }))?.ok, false)
  assert.notEqual((await send(adapter, b, { to: a, text: 'B 回复', path: [a, b] }))?.ok, false)
  const deliveredBefore = host.delivered.length

  // A 又在自己的链上把请求发回 B：B 已经在链上，这是环。
  const loop = await send(adapter, a, { to: b, text: '再问一次', path: [a, b, a] })
  assert.equal(loop?.ok, false, '环必须被拒')
  assert.ok(['cycle', 'path-invalid', 'root-limit'].includes(loop?.code ?? loop?.reason), `实际原因：${loop?.code ?? loop?.reason}`)
  assert.equal(host.delivered.length, deliveredBefore, '被拒的环不许投递')
  adapter.dispose()
})

test('[P4] 目标不存在：拒绝 + 升级，不静默丢', async (t) => {
  const { host, adapter, taskOf } = await started(t)
  const a = taskOf('A')
  const before = host.delivered.length
  const refused = await send(adapter, a, { to: 'ghost#1', text: '有人在吗', path: [a] })

  assert.equal(refused?.ok, false)
  assert.equal(refused?.code ?? refused?.reason, 'unknown-task')
  assert.equal(host.delivered.length, before, '没有目标就不许投递')
  assert.ok(escalations(adapter).length >= 1, '拒绝要升级给人')
  adapter.dispose()
})
