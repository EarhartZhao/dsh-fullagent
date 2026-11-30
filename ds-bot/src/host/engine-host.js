// Engine lifetime on the host: one adapter per room, rebuilt from disk after a
// restart, disposed when the room goes away. The adapter owns the Run; this module
// only keeps the registry and the default run directory.
import { join } from 'node:path'
import { createEngineAdapter } from './engine-adapter.js'

const safe = value => String(value).replace(/[^A-Za-z0-9._-]/g, '_')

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
      gateTimeoutMs: options.gateTimeoutMs ?? 0,
    })
  }

  function engineOf(roomId) {
    return rt.engines.get(roomId)
  }

  // After a restart: a room whose materialized view exists gets its adapter back and
  // a pump, so a task that finished while the host was down is not lost.
  async function recoverEngines() {
    for (const room of Object.values(rt.state?.rooms ?? {})) {
      if (room?.engine === undefined) continue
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

  Object.assign(rt, { engines: rt.engines, openEngine, engineOf, recoverEngines, closeEngine })
}
