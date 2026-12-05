// P5: a seat with no inherited memory must still be able to work. "Clean" must not mean
// "cannot do the job": the engine dispatches the seat with the brief and its own node
// folder only, and the node still closes on its own artifacts.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createEngineAdapter } from '../../src/host/engine-adapter.js'
import { createFakeHost, pipeline, sha256, work } from './fake-host.js'

test('[P5-I1] 派单带 memoryless，席位只靠 brief + 节点目录也能写产物过关', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'p5-seat-work-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  const host = createFakeHost({ dir: base, rooms: [{ id: 'room-1', name: 'SDLC', workDir: base }] })
  const def = pipeline([work('W', 'pm')])
  const adapter = createEngineAdapter({ rt: host.rt, room: host.room, pipeline: def, dir: join(base, 'run'), gateTimeoutMs: 0 })
  await adapter.start(def)

  assert.equal(host.tasks.length, 1, '工作节点要派单')
  assert.equal(host.tasks[0].memoryless, true, '引擎派单的席位必须标 memoryless')
  assert.equal(host.tasks[0].workdir.includes('W'), true, '席位的目录是它自己的节点目录')

  // 席位按 brief 写产物；引擎按自己的 DoD/闭合判定，不依赖任何记忆。
  const nodeDir = join(adapter.dir, 'W')
  mkdirSync(nodeDir, { recursive: true })
  writeFileSync(join(nodeDir, 'W.md'), 'the work')
  writeFileSync(join(nodeDir, 'meta.json'), JSON.stringify({
    owner: 'task', status: 'done', artifacts: [{ path: 'W.md', sha256: sha256('W.md') }],
  }))
  await host.emitTask({
    type: 'task.completed', taskId: adapter.journal.state().nodes.W.taskId,
    sessionId: 's-W', botId: 'bot-pm', status: 'done',
  })
  await adapter.pump()

  assert.equal(adapter.journal.state().nodes.W.status, 'passed', '没有记忆也必须能把活干完')
  adapter.dispose()
})
