// Engine lifetime on the host: one adapter per room, rebuilt from disk after a
// restart, disposed when the room goes away. The adapter owns the Run; this module
// only keeps the registry and the default run directory.
import { existsSync } from 'node:fs'
import { cpus } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createEngineAdapter, validatePipelineDefinition } from './engine-adapter.js'
import { parse as parsePipelineDefinition } from './engine/graph.js'
import { runsPanel } from './engine/panel.js'

const safe = value => String(value).replace(/[^A-Za-z0-9._-]/g, '_')

// The host's own ceiling on how many engine nodes run at once. DSH schedules no session
// per run, so without one host-wide number two rooms run eight each (sixteen at once)
// while each believes it is inside its own limit. Follows the machine, clamped to a
// range a laptop and a server can both live with.
export const defaultHostRunning = (count = cpus().length) => Math.min(16, Math.max(4, count))

// One run is one task line, and a person supervises only so many lines at once. Three is
// the default concurrent line count, not three tasks in total: a line may hold many nodes
// and run for hours. A host may raise it (tests, a bigger machine) through `maxLines`.
export const defaultMaxLines = 3

// The pseudo node id that keys a line's slot in the same FIFO gate nodes use. No real
// node id can contain NUL, so a line slot and a node slot can never collide.
const LINE_SLOT = '\u0000line'

// The one counter every run shares. A held slot is keyed by run and node; a refused
// request stays in `waiting` with the moment it first asked, so a freed slot serves the
// earliest request across all runs instead of the pump that happened to run first.
export function createEngineGate({ limit = defaultHostRunning(), wake } = {}) {
  if (!(limit > 0)) throw new Error('createEngineGate needs a positive limit')
  const held = new Map()
  const waiting = new Map()
  const keyOf = (runId, nodeId) => `${runId}\u0000${nodeId}`
  let seq = 0
  const wakeAll = () => {
    if (typeof wake !== 'function') return
    try {
      wake()
    } catch {
      // a wake is best effort; the next event or timer pumps again
    }
  }
  const headOf = () => {
    let head
    for (const [key, record] of waiting) {
      if (head === undefined || record.since < head.record.since || (record.since === head.record.since && record.seq < head.record.seq)) {
        head = { key, record }
      }
    }
    return head
  }
  const aheadOf = record => {
    let ahead = 0
    for (const other of waiting.values()) {
      if (other.seq === record.seq) continue
      if (other.since < record.since || (other.since === record.since && other.seq < record.seq)) ahead += 1
    }
    return ahead
  }
  return {
    limit,
    running: () => held.size,
    holds: (runId, nodeId) => held.has(keyOf(runId, nodeId)),
    queued: (runId, nodeId) => waiting.has(keyOf(runId, nodeId)),
    held: () => [...held.values()].map(record => ({ runId: record.runId, nodeId: record.nodeId })),
    waiting: () => [...waiting.values()]
      .map(record => ({ runId: record.runId, nodeId: record.nodeId, since: record.since, seq: record.seq }))
      .sort((a, b) => a.since - b.since || a.seq - b.seq),
    // A slot for this node, in FIFO order across runs. `since` is when the node first
    // asked (the adapter passes its quota-blocked moment); it never moves.
    acquire(runId, nodeId, since) {
      const key = keyOf(runId, nodeId)
      if (held.has(key)) return { ok: true, running: held.size, limit }
      let record = waiting.get(key)
      if (record === undefined) {
        record = { runId, nodeId, since: Number.isFinite(since) ? since : Date.now(), seq: ++seq }
        waiting.set(key, record)
      }
      if (held.size >= limit) {
        const head = headOf()
        return { ok: false, running: held.size, limit, ahead: aheadOf(record), head: head?.record.nodeId ?? null }
      }
      const head = headOf()
      if (head !== undefined && head.key !== key) {
        return { ok: false, running: held.size, limit, ahead: aheadOf(record), head: head.record.nodeId }
      }
      waiting.delete(key)
      held.set(key, record)
      return { ok: true, running: held.size, limit }
    },
    release(runId, nodeId) {
      const key = keyOf(runId, nodeId)
      waiting.delete(key)
      if (!held.delete(key)) return false
      wakeAll()
      return true
    },
    // Drops a request whose node can no longer start; it must not keep the FIFO head.
    forget(runId, nodeId) {
      const key = keyOf(runId, nodeId)
      const dropped = waiting.delete(key)
      held.delete(key)
      return dropped
    },
    // A node already running when the count is rebuilt takes its slot back without
    // waiting its turn: the journal, not this process, says it is running.
    adopt(runId, nodeId) {
      const key = keyOf(runId, nodeId)
      waiting.delete(key)
      held.set(key, { runId, nodeId })
      return true
    },
    releaseRun(runId) {
      let released = 0
      const granted = []
      for (const [key, record] of held) if (record?.runId === runId) granted.push(key)
      for (const key of granted) {
        held.delete(key)
        released += 1
      }
      const queued = []
      for (const [key, record] of waiting) if (record?.runId === runId) queued.push(key)
      for (const key of queued) {
        waiting.delete(key)
        released += 1
      }
      if (released > 0) wakeAll()
      return released
    },
  }
}

// The checkout this plugin lives in. A DoD command runs from here, so a run
// definition coming from outside may only point inside it.
const PLUGIN_ROOT = fileURLToPath(new URL('../../..', import.meta.url))

const inside = (parent, child) => {
  const base = resolve(parent)
  const target = resolve(child)
  return target === base || target.startsWith(`${base}${sep}`)
}

// Where a run may live and which code it may execute. `openEngine` is not the only
// entry (a caller can start a run from its own code), so the check belongs here and
// every path creates an adapter through it.
export function validateEnginePaths(room, options = {}) {
  if (room === undefined) return 'Unknown group chat'
  // Without a folder the run would fall back to the DSH data directory, which the
  // host refuses when it starts the task; refuse here instead of waiting out three
  // dispatch retries.
  if (room.workDir === undefined || String(room.workDir).trim() === '') {
    return 'This group has no folder. An engine run must live inside the group folder; set a folder for the group first.'
  }
  if (options.dir !== undefined && !inside(room.workDir, String(options.dir))) {
    return 'The run directory must stay inside the group folder.'
  }
  if (options.root !== undefined && !inside(PLUGIN_ROOT, String(options.root))) return 'root must stay inside the DS Bot checkout.'
  if (options.toolsDir !== undefined && !inside(PLUGIN_ROOT, String(options.toolsDir))) return 'toolsDir must stay inside the DS Bot checkout.'
  return undefined
}

// `line` and `ownerBot` may come from the HTTP entry, which is how the main agent names
// the line it builds. Both are optional and are only carried down: this layer never fills
// one in on its own, and it never decides whether another line may start — that is the
// engine's counter, not a request check.
export const MAX_TASK_LINE_FIELD = 200

function taskLineRefusal(body) {
  for (const field of ['line', 'ownerBot']) {
    const value = body?.[field]
    if (value === undefined || value === null) continue
    if (typeof value !== 'string') return `"${field}" must be a string.`
    if (value.trim().length > MAX_TASK_LINE_FIELD) return `"${field}" is longer than ${MAX_TASK_LINE_FIELD} characters.`
  }
  return undefined
}

// What the caller said about the line, trimmed, with nothing invented here: an absent or
// blank field stays absent, so the engine's own default (`line = runId`, no owner) applies.
export function taskLineInput(body = {}) {
  const pick = field => {
    const value = body?.[field]
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
  }
  return { line: pick('line'), ownerBot: pick('ownerBot') }
}

// The HTTP entry also carries the definition, so it gets the graph check as well.
export function validateEngineStart(room, body = {}) {
  const identity = taskLineRefusal(body)
  if (identity !== undefined) return identity
  const paths = validateEnginePaths(room, body)
  if (paths !== undefined) return paths
  return validatePipelineDefinition(body.pipeline)
}

// An operator may cap the host below what the machine could do: a small box, or a
// machine shared with other work. Anything that is not a positive number (unset, empty,
// NaN, 0, negative) is not a cap at all and falls back to the machine's own ceiling, so a
// typo can never turn the host into one that runs nothing.
export const HOST_RUNNING_ENV = 'DSH_BOT_ENGINE_RUNNING'

function positiveInteger(value) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined
}

// One way to start a run, shared by the HTTP entry and the Main Bot's tool: the same
// validation, the same directory rules, the same identity pass-through. `brief` is the
// context the building agent prepared; it is applied when given, and the tool requires it
// (a run without one makes its first node search the whole repo for the request).
export async function startEngineRun(rt, roomId, input = {}) {
  const room = rt.roomOf?.(String(roomId ?? ''))
  if (room === undefined) {
    return { ok: false, code: 'bot/not-found', message: `No group chat with id "${String(roomId ?? '')}" on this host.` }
  }
  const pipelineInput = input.pipeline
  if (pipelineInput === null || typeof pipelineInput !== 'object' || Array.isArray(pipelineInput)) {
    return {
      ok: false,
      code: 'bot/invalid',
      message: '"pipeline" must be the parsed pipeline definition object. This plugin does not read YAML files, so pass the definition itself.',
    }
  }
  const shape = taskLineRefusal(input)
  if (shape !== undefined) return { ok: false, code: 'bot/invalid', message: shape }
  const refusal = validateEnginePaths(room, {}) ?? validatePipelineDefinition(pipelineInput)
  if (refusal !== undefined) return { ok: false, code: 'bot/refused', message: refusal }
  // The full graph check before anything is created: a definition that only fails while
  // parsing must not leave an adapter behind, or the room shows a run nobody can use.
  try {
    parsePipelineDefinition(pipelineInput)
  } catch (error) {
    if (error?.code === undefined) throw error
    return { ok: false, code: error.code, message: String(error.message ?? error) }
  }
  const identity = taskLineInput(input)
  const brief = typeof input.brief === 'string' ? input.brief.trim() : ''
  const pipeline = brief === '' ? pipelineInput : { ...pipelineInput, brief }
  const engine = rt.openEngine?.(room.id, { pipeline: pipelineInput, ...identity })
  if (engine === undefined) return { ok: false, code: 'bot/refused', message: 'The engine is not available on this host.' }
  let started
  try {
    started = await engine.start(pipeline, identity)
  } catch (error) {
    // A definition the graph check only catches while parsing is still a refusal of this
    // request, not a crash of the caller: name it and create nothing.
    if (error?.code === undefined) throw error
    return { ok: false, code: error.code, message: String(error.message ?? error) }
  }
  if (started?.started === false) {
    return {
      ok: false,
      code: 'bot/refused',
      message: `This group chat already has a run in progress (${started.runId}); sign its gates or stop it before starting another line.`,
    }
  }
  const state = engine.journal.state()
  const row = (rt.engineRuns?.().rows ?? []).find(item => item.roomId === room.id)
  return {
    ok: true,
    runId: state.runId,
    line: state.line ?? state.runId,
    ownerBot: state.ownerBot ?? null,
    roomId: room.id,
    room: room.name ?? room.id,
    queued: row?.queued === true,
    queuePosition: row?.queued === true ? row.queuePosition : null,
  }
}

export function install(rt, options = {}) {
  rt.engines = new Map()
  // The host ceiling: an explicit option (tests, a host that knows its machine) wins,
  // then the operator's environment setting, then the core count. `limit` is read by the
  // panel and kept on the gate.
  const limit = positiveInteger(options.globalRunning)
    ?? positiveInteger(Number(process.env[HOST_RUNNING_ENV]))
    ?? defaultHostRunning()
  const lineLimit = Number.isFinite(options.maxLines) && options.maxLines > 0
    ? Math.floor(options.maxLines)
    : defaultMaxLines
  // A release wakes every adapter: the slot freed in one run may belong to a node queued
  // in another, and nothing else would tell that run to ask again.
  const wake = () => {
    for (const adapter of rt.engines.values()) {
      try {
        void adapter.pump?.()?.catch?.(() => {})
      } catch {
        // a disposed adapter's pump resolves; nothing to do here
      }
    }
  }
  rt.engineGate = createEngineGate({ limit, wake })
  // The line counter is the same FIFO gate with its own limit, keyed by task line instead
  // of room+node: a run asks for one line slot before any of its nodes asks for a seat, so
  // the fourth line waits its turn instead of queueing nodes one by one against the
  // eighth seat. Both counters sit behind the object the adapter already reaches.
  const lineGate = createEngineGate({ limit: lineLimit, wake })
  Object.assign(rt.engineGate, {
    lineLimit,
    lines: () => lineGate.running(),
    // Where a line stands: holding a slot, waiting for one, and its place in the queue
    // (1-based, in first-asked order). A line that never asked is neither.
    lineOf(lineId) {
      const id = String(lineId)
      if (lineGate.holds(id, LINE_SLOT)) return { held: true, queued: false, position: null }
      const position = lineGate.waiting().findIndex(record => record.runId === id)
      return { held: false, queued: position >= 0, position: position >= 0 ? position + 1 : null }
    },
    acquireLine: (lineId, since) => lineGate.acquire(String(lineId), LINE_SLOT, since),
    holdsLine: lineId => lineGate.holds(String(lineId), LINE_SLOT),
    releaseLine: lineId => lineGate.releaseRun(String(lineId)),
  })

  // The run lives inside the room's own folder so every task it dispatches passes
  // startTask's "stay inside the group folder" check, and the DoD scripts that walk
  // up from a node directory find run.json.
  const runDirOf = room => (room?.workDir === undefined
    ? join(rt.home, 'engine', safe(room?.id ?? 'room'))
    : join(room.workDir, '.dsh', 'engine', safe(room.id)))

  // Creates or returns the room's adapter. `pipeline` is the parsed definition the
  // caller already has; it is only needed to start a run, not to recover one.
  function openEngine(roomId, options = {}) {
    const room = rt.roomOf?.(roomId)
    if (room === undefined) throw Object.assign(new Error('Unknown group chat'), { code: 'bot/not-found' })
    const refusal = validateEnginePaths(room, options)
    if (refusal !== undefined) throw Object.assign(new Error(refusal), { code: 'bot/refused' })
    const known = rt.engines.get(roomId)
    if (known !== undefined) return known
    const adapter = createEngineAdapter({
      rt,
      room,
      pipeline: options.pipeline,
      dir: options.dir ?? runDirOf(room),
      ...(options.line === undefined ? {} : { line: options.line }),
      ...(options.ownerBot === undefined ? {} : { ownerBot: options.ownerBot }),
      ...(options.root === undefined ? {} : { root: options.root }),
      ...(options.toolsDir === undefined ? {} : { toolsDir: options.toolsDir }),
      save: () => rt.save(),
      // No default here: the adapter's own default (6h) is the documented one, and
      // passing 0 would silently turn the gate reminder off in every real host.
      ...(options.gateTimeoutMs === undefined ? {} : { gateTimeoutMs: options.gateTimeoutMs }),
      // Same rule for the stall scan: its default (10 min) is the documented one, and a
      // 0 would turn the automatic recovery off in every real host.
      ...(options.stallTimeoutMs === undefined ? {} : { stallTimeoutMs: options.stallTimeoutMs }),
      ...(options.stallScanMs === undefined ? {} : { stallScanMs: options.stallScanMs }),
    })
    // The counter is memory, the journals are not: a node recorded as running in a run
    // that this process opens takes its slot back before anything new is admitted.
    for (const node of Object.values(adapter.journal.state()?.nodes ?? {})) {
      if (node.kind === 'gate' || node.status !== 'active') continue
      rt.engineGate.adopt(roomId, node.id)
    }
    return adapter
  }

  // Named apart from `rt.engineOf`, which DS Bot's local-agents module owns for
  // "which CLI engine backs this model". Sharing the name let that module's
  // assignment win, so the panel's gate buttons reached a string instead of an
  // adapter — invisible until a real host installed both.
  function pipelineEngineOf(roomId) {
    return rt.engines.get(roomId)
  }

  // Which engine run and task a session belongs to. The worker tools use it to prove
  // they are inside an engine task, and to find the adapter that owns the parent.
  function pipelineTaskOf(sessionId) {
    for (const adapter of rt.engines.values()) {
      const found = adapter.taskOfSession?.(sessionId)
      if (found !== undefined) return { ...found, adapter }
    }
    return undefined
  }

  // After a restart: a room with a run gets its adapter back and a pump, so a task that
  // finished while the host was down is not lost. The saved view says "there is a run
  // here"; the run directory is the durable record, so a room whose view was not saved
  // still recovers instead of losing the run.
  async function recoverEngines() {
    for (const room of Object.values(rt.state?.rooms ?? {})) {
      // A run without a group folder cannot dispatch anything; skip it instead of
      // re-arming an adapter that can only fail.
      if (room?.workDir === undefined) continue
      if (room?.engine === undefined) {
        const dir = runDirOf(room)
        if (!existsSync(join(dir, 'run.json')) && !existsSync(join(dir, 'events.jsonl'))) continue
      }
      try {
        await openEngine(room.id).recover()
      } catch (error) {
        rt.warn?.('ds-bot: recovering the engine of %s failed: %s', room.id, error)
      }
    }
  }

  // The host-level overview: one row per room this process drives, running or already
  // finished. It reads each adapter's materialized view and never changes a run; the
  // ordering lives in `runsPanel`.
  function engineRuns() {
    const runs = []
    for (const [roomId, adapter] of rt.engines) {
      let model
      try {
        model = adapter.view?.()
      } catch (error) {
        rt.warn?.('ds-bot: reading the engine overview of %s failed: %s', roomId, error)
        continue
      }
      if (model === undefined || model === null) continue
      // A run is one task line; a journal from before P1 reads as its own line.
      const taskLine = model.taskLine ?? model.runId ?? null
      const place = taskLine === null ? { held: false, queued: false, position: null } : rt.engineGate.lineOf(taskLine)
      runs.push({
        roomId,
        runId: model.runId ?? null,
        pipeline: model.pipeline ?? null,
        status: model.status ?? 'created',
        nodes: model.progress?.total ?? null,
        // The same split the panel already makes: a run this process drives, and the
        // questions that still wait for a person in any state.
        driven: model.driven === true,
        open: Array.isArray(model.attention) ? model.attention.length : 0,
        // P1: a line waiting for a host line slot is not running its nodes, and it must
        // never be presented as if it were. `queued` comes from the line queue itself, not
        // from `driven` being false: a line this process has not dispatched anything for
        // looks identical to that flag, so the two facts are kept apart.
        taskLine,
        ownerBot: model.ownerBot ?? null,
        queued: place.queued === true,
        queuePosition: place.queued === true ? place.position : null,
        panel: model.panel,
      })
    }
    return runsPanel(runs)
  }

  function closeEngine(roomId) {
    const adapter = rt.engines.get(roomId)
    if (adapter !== undefined) adapter.dispose()
    rt.engines.delete(roomId)
    const room = rt.roomOf?.(roomId)
    if (room?.engine !== undefined) delete room.engine
  }

  Object.assign(rt, { engines: rt.engines, openEngine, pipelineEngineOf, pipelineTaskOf, engineRuns, recoverEngines, closeEngine })
}
