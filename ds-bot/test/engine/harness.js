// Test-side adapter between the 25 contract cases and the real engine modules.
// All knowledge of import paths, journal calls and snapshot field names lives here;
// renaming a state field should cost one edit in this file, not 25 edits in the tests.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let modules
export async function engine() {
  if (modules === undefined) {
    const core = await import('../../src/host/engine/core.js')
    const events = await import('../../src/host/engine/events.js')
    const journal = await import('../../src/host/engine/journal.js')
    modules = { core, events, journal }
  }
  return modules
}

export function clock(start = 0) {
  let value = start
  return () => ++value
}

export async function world(t, def, options = {}) {
  const { core, events, journal: journalModule } = await engine()
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'engine-case-'))
  if (options.dir === undefined) t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const now = clock(options.start ?? 0)
  const journal = journalModule.createJournal({ dir, now })
  journal.load()

  const snapshot = () => journal.snapshot()
  const replay = () => journal.replay()
  const known = () => journal.events()

  // Refusals are events with accepted:false, not throws. Normalise both into {code}.
  function classify(produced) {
    for (const entry of produced) {
      // A refused machine report on a gate carries a code; blocked/failed/handback
      // reports are legitimate and must not look like refusals.
      if (entry?.kind === events.EVENT.NODE_REJECTED && (entry.code !== undefined || entry.reason === 'gate-requires-human')) {
        return { code: entry.code ?? entry.reason, reason: entry.reason, details: entry }
      }
      if (entry?.kind === events.EVENT.PEER_REJECTED) return { code: entry.reason, reason: entry.reason, details: entry }
      if (entry?.kind === events.EVENT.QUOTA_BLOCKED) return { code: 'QuotaBlocked', reason: entry.reason, details: entry }
    }
    return undefined
  }

  function attempt(build) {
    try {
      const produced = journal.commit(build)
      const error = classify(produced)
      return { events: produced, error }
    } catch (error) {
      return { events: [], error }
    }
  }

  const start = (input = def) => {
    const run = attempt(() => core.start(input, { now, id: 'run-1', policyVersion: input.policyVersion }))
    if (run.error === undefined) {
      // start only writes run.started; roots are activated explicitly by the adapter.
      for (const nodeId of core.ready(snapshot())) attempt(() => core.activate(snapshot(), nodeId))
    }
    return run
  }

  const taskIdOf = (nodeId) => {
    const node = snapshot().nodes[nodeId]
    if (node === undefined) throw new Error(`no node "${nodeId}"`)
    if (node.taskId === null || node.taskId === undefined) throw new Error(`node "${nodeId}" has no task yet; activate it first`)
    return node.taskId
  }

  return { dir, core, events, journal, snapshot, replay, known, attempt, start, taskIdOf, def }
}

export const nodeStatus = (state, id) => {
  const node = state.nodes?.[id]
  if (node === undefined) throw new Error(`snapshot has no node "${id}"`)
  return node.status
}
export const gateState = (state, id) => {
  const gate = state.gates?.[id]
  if (gate === undefined) throw new Error(`snapshot has no gate "${id}"`)
  return gate.state
}
export const taskOf = (state, id) => {
  const task = state.tasks?.[id]
  if (task === undefined) throw new Error(`snapshot has no task "${id}"`)
  return task
}
export const escalationsOf = (state) => state.escalations ?? []

export const refusal = fn => {
  try {
    const produced = fn()
    const rejection = Array.isArray(produced)
      ? produced.find(entry => entry?.kind === 'node.rejected' || entry?.kind === 'peer.rejected' || entry?.kind === 'quota.blocked')
      : undefined
    if (rejection !== undefined) return { code: rejection.code ?? rejection.reason, reason: rejection.reason, details: rejection }
    return produced?.error
  } catch (error) {
    return error
  }
}

export const errorCode = fn => refusal(fn)?.code

export function assertReplay(w, assert) {
  const live = structuredClone(w.snapshot())
  const replayed = structuredClone(w.replay())
  delete live.seq
  delete replayed.seq
  delete live.updatedAt
  delete replayed.updatedAt
  assert.deepEqual(replayed, live, 'snapshot(events) must equal replay(events)')
}
