// Engine lifetime on the host: one adapter per room, rebuilt from disk after a
// restart, disposed when the room goes away. The adapter owns the Run; this module
// only keeps the registry and the default run directory.
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createEngineAdapter, validatePipelineDefinition } from './engine-adapter.js'

const safe = value => String(value).replace(/[^A-Za-z0-9._-]/g, '_')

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

// The HTTP entry also carries the definition, so it gets the graph check as well.
export function validateEngineStart(room, body = {}) {
  const paths = validateEnginePaths(room, body)
  if (paths !== undefined) return paths
  return validatePipelineDefinition(body.pipeline)
}

export function install(rt) {
  rt.engines = new Map()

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
    return createEngineAdapter({
      rt,
      room,
      pipeline: options.pipeline,
      dir: options.dir ?? runDirOf(room),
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

  // After a restart: a room whose materialized view exists gets its adapter back and
  // a pump, so a task that finished while the host was down is not lost.
  async function recoverEngines() {
    for (const room of Object.values(rt.state?.rooms ?? {})) {
      // A run without a group folder cannot dispatch anything; skip it instead of
      // re-arming an adapter that can only fail.
      if (room?.engine === undefined || room?.workDir === undefined) continue
      try {
        await openEngine(room.id).recover()
      } catch (error) {
        rt.warn?.('ds-bot: recovering the engine of %s failed: %s', room.id, error)
      }
    }
  }

  function closeEngine(roomId) {
    const adapter = rt.engines.get(roomId)
    if (adapter !== undefined) adapter.dispose()
    rt.engines.delete(roomId)
    const room = rt.roomOf?.(roomId)
    if (room?.engine !== undefined) delete room.engine
  }

  Object.assign(rt, { engines: rt.engines, openEngine, pipelineEngineOf, pipelineTaskOf, recoverEngines, closeEngine })
}
