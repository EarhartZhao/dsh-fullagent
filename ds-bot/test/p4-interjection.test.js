// P4: a user message sent to a task seat must not reach that seat. The seat's thread is
// answered by its own manager (or by the room), so the message is redirected to the room's
// session; otherwise a person could talk into a sub-agent mid-run and break the model that
// says "the user only talks to the main agent".
//
// This needs `channel.js`, so it lives in the harness suite. The seat's runtime shape is
// the one bot-tasks writes for an engine task: `{ botId, roomId, taskId }` in taskOwners.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startEnv } from './harness-env.js'

test('[P4-INJECT] 发给席位会话的消息被重定向到房间：席位收不到，房间收到', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  env.rt.state.rooms['room-a'] = {
    id: 'room-a', name: 'Group A', named: true, members: ['a'], admin: 'a', mode: 'admin',
    notice: '', createdAt: 1,
  }
  // 席位：引擎派单时 bot-tasks 记的形状（botId + roomId + taskId）。
  env.rt.taskOwners.set('seat-1', { botId: 'a', roomId: 'room-a', taskId: 't1' })
  const seat = (await env.ctx.sessionController.resolveAgent('seat-1')).agent
  const seatEventsBefore = seat.session.events.length
  const roomSession = env.rt.sessionOfRoom(env.rt.state.rooms['room-a'])
  assert.equal(roomSession, 'room-a', '房间会话就是重定向目标')

  const reply = await env.rt.channelCall('send', { sessionId: 'seat-1', text: '插一句' })
  assert.equal(reply.ok, true, JSON.stringify(reply))

  // 席位一条 user/message 都没收到，prompt 也没打到它身上。
  assert.equal(seat.session.events.length, seatEventsBefore, '席位会话不许被追加任何消息')
  assert.equal(seat.session.events.some(event => event.type === 'user/message'), false, '席位不许收到 user/message')
  assert.equal(env.prompted.some(item => item.sessionId === 'seat-1'), false, 'prompt 也不许打到席位')

  // 房间会话收到这一句：ownThreadTarget(席位) 指向房间。
  const toRoom = env.prompted.filter(item => item.sessionId === roomSession)
  assert.equal(toRoom.length, 1, `只有房间收到: ${JSON.stringify(env.prompted.map(item => item.sessionId))}`)
  assert.match(JSON.stringify(toRoom[0].content), /插一句/)
})
