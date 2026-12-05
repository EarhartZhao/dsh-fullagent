// P5: a seat the engine dispatched inherits no memory from the Bot that built it.
//
// "No inherited context" was only true of the conversation. A seat was created through
// the normal task path, so it was a Bot session like any other: it carried the Bot's
// MEMORY.md in its system prompt, got the group memory snapshot / memory updates /
// auto-recall before its steps, and could call the memory tools. It is now marked
// `memoryless` at creation, which empties the memory section, skips the pre-step memory
// messages and keeps the memory tools (and `read_group_chat`) out of its scope.
//
// A real call, not a self-report: a model asked "do you have tool X" answers by imitating
// the question. These tests look at the Agent's real tool scope and call the tool.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { startEnv } from './harness-env.js'

const HIDDEN = ['bot_remember', 'bot_forget', 'bot_recall', 'read_group_chat']

const workPipeline = () => ({
  pipeline: 'seat-memory', version: 1, policyVersion: 1,
  quota: { tasksPerAgent: 20, workersPerTask: 4, depth: 2, globalRunning: 8 },
  dodRegistry: {},
  dialog: { pairLimit: 20, rootLimit: 100, hopLimit: 8, taskLimit: 60 },
  nodes: [{ id: 'W', owner: 'a', needs: [], kind: 'work', outputs: ['w.md'], dod: { machine: [] } }],
})

function addRoom(env, id) {
  const workDir = join(env.workDir, id)
  mkdirSync(workDir, { recursive: true })
  env.rt.state.rooms[id] = {
    id, name: `Group ${id}`, named: true, members: ['a'], admin: 'a', mode: 'admin',
    notice: '', createdAt: 1, workDir,
  }
  return workDir
}

// Start one work node through the real HTTP entry and find the seat it dispatched.
async function seatEnv(t) {
  const env = await startEnv()
  t.after(env.stop)
  addRoom(env, 'room-a')
  const reply = await env.rt.channelCall('engine-start', { roomId: 'room-a', pipeline: workPipeline() })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  const engine = env.rt.engines.get('room-a')
  await engine.pump()
  const task = Object.values(engine.journal.state().tasks).find(item => item.parentTaskId == null)
  assert.ok(task, '工作节点必须派单')
  const seatId = engine.view().tasks.find(item => item.taskId === task.id)?.sessionId
  assert.equal(typeof seatId, 'string', '席位要能查到会话')
  const owner = env.rt.taskOwners.get(seatId)
  assert.ok(owner !== undefined, '派单必须登记 taskOwners')
  const agent = env.agentMap.get(seatId)
  assert.ok(agent !== undefined, '席位会话必须有 Agent')
  return { env, engine, task, seatId, owner, agent }
}

const toolDef = (env, name) => env.rt.teamTools.find(def => def.name === name)
const sectionOf = (env, sessionId) => env.ctx.sections.get('bot-memory').text({ agent: { id: sessionId } })

test('[P5-S1] 引擎派单的席位在创建时就标记 memoryless（不靠 dispatch 映射兜底）', async (t) => {
  const { owner } = await seatEnv(t)
  assert.equal(owner.memoryless, true, '席位创建时就要打标记，第一轮可能早于 dispatch 记录')
})

test('[P5-S2] 记忆段：席位为空，Bot 自己的聊天不空（不是把所有会话都禁了）', async (t) => {
  const { env, seatId } = await seatEnv(t)
  assert.equal(sectionOf(env, seatId), '', '席位系统提示里不许有记忆段')

  const botChat = env.rt.chatOf('a')
  const text = sectionOf(env, botChat)
  assert.notEqual(text, '', 'Bot 自己的聊天仍有记忆段')
  assert.match(text, /# Your memory|memory/i)
})

test('[P5-S3] pre-step：席位不产生记忆消息（群记忆快照 / 变更播报 / 召回），Bot 自己的聊天仍走记忆路径', async (t) => {
  const { env, agent } = await seatEnv(t)
  const listeners = env.ctx.listeners.get('agent/pre-step')
  assert.ok(Array.isArray(listeners) && listeners.length > 0)
  // 所有 pre-step 中间件按顺序跑一遍，看最终塞进上下文的消息。
  const runAll = async (who, decision) => {
    let current = decision
    for (const listener of listeners) current = (await listener({ agent: who, signal: new AbortController().signal }, async () => current)) ?? current
    return current
  }
  const MEMORY_SOURCES = new Set(['group-memory', 'memory-update', 'memory-recall', 'ds-bot-group-memory', 'ds-bot-memory-update', 'ds-bot-memory-recall'])
  const base = { kind: 'step', messages: [{ role: 'user', content: 'do the work', source: { kind: 'user' } }] }

  const seatDecision = await runAll(agent, base)
  // 其他中间件可以加时间/身份之类；这里只钉记忆那三类，一条都不许混进来。
  for (const message of seatDecision.messages.slice(base.messages.length)) {
    assert.equal(MEMORY_SOURCES.has(message?.source?.kind), false, `席位收到了记忆消息 ${message?.source?.kind}`)
    const text = typeof message?.content === 'string' ? message.content : JSON.stringify(message?.content ?? '')
    assert.equal(/Your memory|MEMORY\.md|记忆快照|记忆变更|autoRecall/i.test(text), false, `席位上下文里出现了记忆内容: ${text.slice(0, 80)}`)
  }

  // 同一条路径对 Bot 自己的聊天仍然生效：它至少会走一遍 load（记忆读盘/播报的前提）。
  const botAgent = env.agentMap.get(env.rt.chatOf('a'))
  let loads = 0
  const origLoad = env.rt.load
  env.rt.load = async (...args) => { loads += 1; return origLoad(...args) }
  try {
    await runAll(botAgent, base)
  } finally {
    env.rt.load = origLoad
  }
  assert.ok(loads > 0, 'Bot 自己的聊天必须仍走记忆路径')
})
test('[P5-S4] 席位的工具作用域里没有记忆工具，也没有 read_group_chat；read_own_chat 保留', async (t) => {
  const { env, agent } = await seatEnv(t)
  env.rt.hideBotUnusedTools(agent)
  const scoped = new Set(agent.tools)
  for (const name of HIDDEN) assert.equal(scoped.has(name), false, `席位不许挂 ${name}`)
  assert.equal(scoped.has('read_own_chat'), true, 'read_own_chat 要保留')
  // 只是不挂到席位，不是把工具定义删了：Bot 自己的聊天照旧有。
  for (const name of ['bot_recall', 'read_group_chat']) assert.ok(toolDef(env, name) !== undefined, `${name} 定义仍在`)

  const botAgent = env.agentMap.get(env.rt.chatOf('a'))
  env.rt.hideBotUnusedTools(botAgent)
  const botScoped = new Set(botAgent.tools)
  assert.equal(botScoped.has('bot_recall'), true, 'Bot 自己的聊天仍有记忆工具')
  assert.equal(botScoped.has('read_group_chat'), true, 'Bot 自己的聊天仍能读群聊')
})

test('[P5-S5] 真调用 read_group_chat：席位被结构化拒绝，不返回房间内容', async (t) => {
  const { env, agent } = await seatEnv(t)
  const readGroup = toolDef(env, 'read_group_chat')
  assert.ok(readGroup !== undefined)
  const answer = await readGroup.execute({ group: 'room-a' }, { agent: { id: agent.session.id } })
  assert.equal(answer, 'Only Bots on the team can read group chats.', '席位调用要被拒，不能读到对话')
})

test('[P5-S6] 真调用 read_own_chat：席位不许读到构建它的 Bot 自己的聊天', async (t) => {
  const { env, agent } = await seatEnv(t)
  const builderChat = env.rt.chatOf('a')
  const builderAgent = env.agentMap.get(builderChat)
  const marker = 'SECRET-PREFERENCE-ONLY-IN-BUILDER-CHAT'
  builderAgent.session.events.push({
    type: 'user/message', seq: builderAgent.session.events.length + 1,
    data: { source: { kind: 'user' }, message: { role: 'user', content: marker }, content: marker },
  })

  const readOwn = toolDef(env, 'read_own_chat')
  assert.ok(readOwn !== undefined)
  const answer = await readOwn.execute({}, { agent: { id: agent.session.id } })
  assert.equal(String(answer).includes(marker), false, '席位读到构建方的对话就是拉力式继承，与「只拿 brief」矛盾')
})
