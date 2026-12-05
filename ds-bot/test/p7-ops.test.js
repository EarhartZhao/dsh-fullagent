// P7:跑批运维三件事——能查、能停、能清。
//
// 清理这块一次误伤就是整批产物全没，所以契约是：默认 dry-run（只报会删什么、多少字节）、
// apply 也只“移到 .trash”而不是 rm -rf、running/paused/本进程在驱动/读不出来的目录永不
// 动、每条移动都有日志与可照做的恢复说明。这是宿主运维动作，不写 run 的事件。
//
// 需要真实 runtime（engineRuns/engineGate/teamTools）与盘上目录，所以走 harness 套件。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { EVENT } from '../src/host/engine/events.js'
import { cleanEngineRuns, engineInventory, stopEngineLine } from '../src/host/engine-host.js'
import { startEnv } from './harness-env.js'

const gatePipeline = id => ({
  pipeline: id, version: 1, policyVersion: 1,
  quota: { tasksPerAgent: 20, workersPerTask: 4, depth: 2, globalRunning: 8 },
  dodRegistry: {},
  dialog: { pairLimit: 20, rootLimit: 100, hopLimit: 8, taskLimit: 60 },
  nodes: [{
    id: 'G1', kind: 'gate', approver: 'human', needs: [], binds: [],
    ask: [{ question: '继续吗？', ifRejected: '不继续' }], rejectTargets: [],
  }],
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

const rootOf = (env, roomId) => join(env.workDir, roomId, '.dsh', 'engine')
const ownDirOf = (env, roomId) => join(rootOf(env, roomId), roomId)

// One engine directory shaped the way the adapter writes it: run.json is the state
// snapshot, events.jsonl the journal.
function writeRunDir(dir, { status = 'completed', updatedAt = Date.now(), extra = {} } = {}) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'run.json'), JSON.stringify({
    runId: `run-${dir.split('/').at(-1)}`, line: `run-${dir.split('/').at(-1)}`, status, updatedAt, ...extra,
  }))
  writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ kind: 'run.started', at: updatedAt }) + '\n')
  return dir
}

async function ready(t, rooms) {
  const env = await startEnv()
  t.after(env.stop)
  for (const id of rooms) addRoom(env, id)
  return env
}

const toolOf = (env, name) => env.rt.teamTools.find(item => item.name === name)
const execOf = (env, bot = 'a') => ({ agent: { id: env.rt.chatOf(bot) } })
const callTool = async (env, name, args, bot = 'a') => String(await toolOf(env, name).execute(args, execOf(env, bot)))
const parse = answer => { try { return JSON.parse(answer) } catch { return undefined } }

// 起一条门禁开头的线（零模型调用），它在本进程里是 driven 的 live run。
async function startGateLine(env, roomId, pipelineId = `p7-${roomId}`) {
  const reply = await env.rt.channelCall('engine-start', { roomId, pipeline: gatePipeline(pipelineId) })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  return env.rt.engines.get(roomId)
}

// ---------------------------------------------------------------------------
// 查
// ---------------------------------------------------------------------------
test('[P7-O1] engine_overview 不带参数：形状与现在完全一致（不得多出 inventory）', async (t) => {
  const env = await ready(t, ['room-a'])
  await startGateLine(env, 'room-a')
  const answer = await callTool(env, 'engine_overview', {})
  const parsed = parse(answer)
  assert.ok(parsed !== undefined, answer)
  assert.deepEqual(Object.keys(parsed).sort(), ['rows', 'text'], '旧行为一字不变')
})

test('[P7-O2] inventory：runs/dirs/cleanable 与盘上目录一致，emptyRooms 正确', async (t) => {
  const env = await ready(t, ['room-a', 'room-b', 'room-c', 'room-d', 'room-empty'])
  await startGateLine(env, 'room-a')                       // live / driven
  writeRunDir(ownDirOf(env, 'room-b'))                     // finished（房间自己的已完成 run）
  mkdirSync(ownDirOf(env, 'room-c'), { recursive: true })   // empty（没有 run.json / events）
  writeRunDir(ownDirOf(env, 'room-d'))                     // 先写正常的，随后弄坏 run.json → unreadable
  writeFileSync(join(ownDirOf(env, 'room-d'), 'run.json'), '{ not json')

  const answer = await callTool(env, 'engine_overview', { inventory: true })
  const parsed = parse(answer)
  assert.ok(parsed?.inventory !== undefined, answer)
  const inv = parsed.inventory
  assert.equal(typeof inv.runs.total, 'number')
  assert.equal(typeof inv.dirs.total, 'number')
  // 四个目录：room-a（live）、room-b（finished）、room-c（empty）、room-d（unreadable）；room-empty 没有目录
  assert.equal(inv.dirs.total, 4)
  assert.equal(inv.dirs.cleanable, inv.cleanable.length)
  assert.equal(inv.emptyRooms, 1, '只有 room-empty 没有引擎目录')
  const kinds = new Set(inv.cleanable.map(item => item.kind))
  assert.ok(kinds.has('finished'), '已完成 run 要进候选')
  assert.ok(kinds.has('empty'), '空目录要进候选')
  assert.equal(inv.skipped.some(item => item.kind === 'unreadable'), true, '读不出来的只报不删')
  assert.equal(inv.skipped.some(item => item.kind === 'live'), true, '在跑的目录标 live')
  const finished = inv.cleanable.find(item => item.kind === 'finished')
  assert.equal(finished.roomId, 'room-b')
  assert.ok(finished.bytes > 0, '要报字节数')
  assert.ok(typeof finished.lastTouchedAt === 'number')
  assert.equal(typeof inv.trash.count, 'number')
  assert.equal(typeof inv.trash.bytes, 'number')

  // 与盘上一致：room-a 的目录确实在，room-b 的也还在（只读，不许移）
  assert.equal(existsSync(ownDirOf(env, 'room-a')), true)
  assert.equal(existsSync(ownDirOf(env, 'room-b')), true)
})

// ---------------------------------------------------------------------------
// 停
// ---------------------------------------------------------------------------
test('[P7-S1] engine_stop：只停目标线，其它线不被动、run.failed 一条、名额归还', async (t) => {
  const env = await ready(t, ['room-a', 'room-b'])
  const engineA = await startGateLine(env, 'room-a')
  const engineB = await startGateLine(env, 'room-b')
  const runningBefore = env.rt.engineGate.running()

  const result = await stopEngineLine(env.rt, { roomId: 'room-a', reason: '测试停止' })
  assert.equal(result?.ok, true, JSON.stringify(result))
  assert.equal(engineA.journal.state().status, 'failed')
  assert.equal(engineB.journal.state().status, 'running', '另一条线不许受影响')
  const failedEvents = engineA.journal.events().filter(entry => entry.kind === 'run.failed')
  assert.equal(failedEvents.length, 1, '落一条 run.failed，不新增 kind')
  assert.equal(engineB.journal.events().filter(entry => entry.kind === 'run.failed').length, 0)
  assert.ok(env.rt.engineGate.running() <= runningBefore, '停完整条线的名额要归还')
  assert.equal(typeof result.released, 'number')
})

test('[P7-S2] engine_stop 拒绝：未知/已结束都结构化、零事件，已结束要指路 engine_clean', async (t) => {
  const env = await ready(t, ['room-a'])
  const engine = await startGateLine(env, 'room-a')

  const unknown = await stopEngineLine(env.rt, { runId: 'run-nope' })
  assert.equal(unknown?.ok, false)
  assert.equal(unknown.code, 'bot/not-found')
  assert.equal(engine.journal.events().filter(entry => entry.kind === 'run.failed').length, 0, '拒绝不写事件')

  assert.equal((await stopEngineLine(env.rt, { roomId: 'room-a' }))?.ok, true)
  const eventsAfterStop = engine.journal.events().length
  const again = await stopEngineLine(env.rt, { roomId: 'room-a' })
  assert.equal(again?.ok, false)
  assert.equal(again.code, 'IllegalTransition')
  assert.match(String(again.message), /engine_clean/, '已结束的线要指路清理工具，别让它反复试 stop')
  assert.equal(engine.journal.events().length, eventsAfterStop, '第二次停不许写事件')
})

// ---------------------------------------------------------------------------
// 清
// ---------------------------------------------------------------------------
test('[P7-C1] engine_clean 默认 dry-run：报候选与字节，磁盘一条都不动', async (t) => {
  const env = await ready(t, ['room-a', 'room-b'])
  writeRunDir(ownDirOf(env, 'room-b'))
  const dir = ownDirOf(env, 'room-b')

  const result = await cleanEngineRuns(env.rt, {})
  assert.equal(result?.ok, true)
  assert.equal(result.apply, false, '默认必须 dry-run')
  assert.equal(result.candidates.some(item => item.roomId === 'room-b'), true)
  assert.ok(result.totalBytes > 0)
  assert.equal(existsSync(dir), true, 'dry-run 不许碰磁盘')
  assert.equal(readdirSync(join(rootOf(env, 'room-b'))).includes('.trash'), false)
})

test('[P7-C2] apply：只移 finished/empty/orphan；running/paused/unreadable 不动，进 .trash 可恢复', async (t) => {
  const env = await ready(t, ['room-a', 'room-b', 'room-c', 'room-d', 'room-e'])
  await startGateLine(env, 'room-a')                 // live（本进程驱动）
  writeRunDir(ownDirOf(env, 'room-b'))               // finished
  mkdirSync(ownDirOf(env, 'room-c'), { recursive: true }) // empty
  writeRunDir(ownDirOf(env, 'room-e'), { status: 'paused' }) // paused，即使 apply 也不动
  writeRunDir(ownDirOf(env, 'room-d'))               // unreadable
  writeFileSync(join(ownDirOf(env, 'room-d'), 'run.json'), '{ nope')
  // orphan：引擎根下的目录名不是该房间自己的 id
  writeRunDir(join(rootOf(env, 'room-e'), 'ghost-run'))

  const result = await cleanEngineRuns(env.rt, { apply: true })
  assert.equal(result?.ok, true)
  assert.equal(result.apply, true)
  const movedRooms = new Set(result.moved.map(item => item.roomId))
  assert.equal(movedRooms.has('room-b'), true, 'finished 要移走')
  assert.equal(movedRooms.has('room-c'), true, 'empty 要移走')
  assert.equal(existsSync(ownDirOf(env, 'room-b')), false, '原位置必须不存在')
  assert.equal(existsSync(ownDirOf(env, 'room-c')), false)
  assert.equal(existsSync(ownDirOf(env, 'room-a')), true, 'running 的目录不许动')
  assert.equal(existsSync(ownDirOf(env, 'room-d')), true, 'unreadable 不许动')
  assert.equal(existsSync(ownDirOf(env, 'room-e')), true, 'paused 不许动')

  for (const item of result.moved) {
    assert.equal(existsSync(item.to), true, '移到了 .trash 里')
    assert.ok(item.to.includes('.trash'), `必须在 .trash 下：${item.to}`)
  }
  assert.match(String(result.restore), /mv/, '要给可照做的恢复说明')
  assert.ok(result.trash.count >= result.moved.length)

  // 照说明复原一条：移回原位后就能找到
  const one = result.moved[0]
  renameSync(one.to, one.from)
  assert.equal(existsSync(one.from), true, '恢复说明必须真的能照做')
})

test('[P7-C3] 过滤：olderThanMs 与 roomId 都生效；.trash 不再当候选', async (t) => {
  const env = await ready(t, ['room-old', 'room-new', 'room-other'])
  const old = Date.now() - 10 * 24 * 3600 * 1000
  writeRunDir(ownDirOf(env, 'room-old'), { updatedAt: old })
  writeRunDir(ownDirOf(env, 'room-new'), { updatedAt: Date.now() })
  writeRunDir(ownDirOf(env, 'room-other'), { updatedAt: old })

  const byAge = await cleanEngineRuns(env.rt, { olderThanMs: 7 * 24 * 3600 * 1000 })
  const ageRooms = new Set(byAge.candidates.map(item => item.roomId))
  assert.equal(ageRooms.has('room-old'), true)
  assert.equal(ageRooms.has('room-other'), true)
  assert.equal(ageRooms.has('room-new'), false, '太新的不许进候选')

  const byRoom = await cleanEngineRuns(env.rt, { roomId: 'room-old' })
  assert.deepEqual(byRoom.candidates.map(item => item.roomId), ['room-old'])
  const skipReason = byRoom.skipped.find(item => item.roomId === 'room-new')
  assert.ok(skipReason !== undefined, '被过滤掉的要说明原因')

  // 清掉 room-old 后，.trash 里的那条不许再出现在候选里
  const applied = await cleanEngineRuns(env.rt, { roomId: 'room-old', apply: true })
  assert.equal(applied.moved.length, 1)
  const after = await cleanEngineRuns(env.rt, {})
  assert.equal(after.candidates.some(item => item.roomId === 'room-old'), false, '.trash 不参与扫描')
  const inventory = engineInventory(env.rt)
  assert.ok(inventory.trash.count >= 1, '回收站占用要报出来')
  assert.ok(inventory.trash.bytes > 0)
})

// ---------------------------------------------------------------------------
// 挂载完整性
//
// 真机上两次 bug 的共同处：直接 import `engineInventory` 调用是通的，但总览走的是
// `rt.engineInventory()`——第一次函数没挂到 rt（静默省略 inventory），第二次挂上了却
// 没绑 rt（读 undefined 的属性直接报错）。fake host 里 rt 是同一对象，直接 import 调用
// 永远测不出来，所以这里必须**当方法调用**，并且用列表钉住“哪些宿主方法必须在 rt 上”。
// ---------------------------------------------------------------------------
test('[P7-M1] rt.engineInventory() 作为 rt 上的方法调用能拿到计数（不是直接 import 那个函数）', async (t) => {
  const env = await ready(t, ['room-a', 'room-b'])
  await startGateLine(env, 'room-a')
  writeRunDir(ownDirOf(env, 'room-b'))

  assert.equal(typeof env.rt.engineInventory, 'function', '必须挂在 rt 上：直接 import 调用测不出「忘了挂」')
  // 总览就是这么调的：不带参数，rt 由挂在 rt 上的那个方法自己带进去。
  const inv = env.rt.engineInventory()
  for (const key of ['runs', 'dirs', 'trash', 'emptyRooms', 'cleanable']) assert.ok(key in inv, `缺少 ${key}`)
  assert.equal(typeof inv.dirs.total, 'number')
  assert.ok(inv.dirs.total >= 2, '盘上至少两个目录')
  assert.ok(inv.cleanable.some(item => item.kind === 'finished'), '要能读到已结束 run')
  // 连调两次：未绑 rt 的写法第二次会读 undefined 的属性，直接炸。
  assert.equal(typeof env.rt.engineInventory().dirs.cleanable, 'number')
})

test('[P7-M2] 宿主方法挂载完整性：列表驱动，漏挂一个都会红', async (t) => {
  const env = await ready(t, [])
  // 新增会挂在 rt 上的宿主方法时，把名字加进这张表——漏挂就会在这里红。
  const METHODS = [
    'openEngine', 'pipelineEngineOf', 'pipelineTaskOf', 'engineRuns', 'recoverEngines', 'closeEngine',
    'engineInventory', 'engineStop', 'engineClean',
  ]
  for (const name of METHODS) assert.equal(typeof env.rt[name], 'function', `${name} 必须作为方法挂在 rt 上`)

  // 三个 ops 方法必须自带 rt 绑定：不传 rt 也能工作（真机第二次 bug 就是这里）。
  assert.doesNotThrow(() => env.rt.engineInventory())
  assert.equal((await env.rt.engineStop({ runId: 'no-such-run' }))?.ok, false)
  assert.equal((await env.rt.engineClean({}))?.ok, true)
})

test('[P7-P1] 权限：三个工具都 Main Bot only；席位调用被拒；事件 kind 集合不变', async (t) => {
  const env = await ready(t, ['room-a'])
  for (const name of ['engine_overview', 'engine_stop', 'engine_clean']) {
    const tool = toolOf(env, name)
    assert.ok(tool !== undefined, `${name} 必须挂进 teamTools`)
    const refused = await callTool(env, name, {}, 'b')
    assert.match(refused, /Main Bot/i, `${name} 非 Main Bot 要拒绝`)
  }
  // 席位：先起一条工作节点的线拿席位，再逐个调用
  const work = gatePipeline('p7-seat')
  work.nodes = [{ id: 'W', owner: 'a', needs: [], kind: 'work', outputs: ['w.md'], dod: { machine: [] } }]
  const reply = await env.rt.channelCall('engine-start', { roomId: 'room-a', pipeline: work })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  const engine = env.rt.engines.get('room-a')
  await engine.pump()
  const seatId = engine.view().tasks[0]?.sessionId
  assert.equal(typeof seatId, 'string')
  // 席位拒绝走的是 tools.js 的 guard（模型真正调用工具时经过的那一层），不是 execute
  // 内部——直接调 execute 会绕过它，那样断不到真正拦模型的地方。
  const guardOf = (name, id) => {
    for (const guard of env.ctx.guards) {
      const refusal = guard({ name, agent: { id } })
      if (refusal !== undefined) return String(refusal)
    }
    return undefined
  }
  for (const name of ['engine_overview', 'engine_stop', 'engine_clean']) {
    assert.match(String(guardOf(name, seatId) ?? ''), /engine task|Main Bot|cannot|不许|不能/i, `${name} 席位不许用`)
  }
  assert.equal(Object.keys(EVENT).length, 30, '运维动作不新增事件 kind')
})
