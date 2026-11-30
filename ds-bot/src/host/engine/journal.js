// The one writer. `commit` runs the whole check → seq → append → fold step synchronously,
// so a Promise.all of twenty reports cannot interleave between the seq read and the
// write. This is the only file in the engine that touches the disk or the clock.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { apply, emptyState, snapshot } from './core.js'
import { EVENT, fail } from './events.js'

const clone = value => JSON.parse(JSON.stringify(value))

function readLog(logPath) {
  if (!existsSync(logPath)) return { records: [], truncated: 0 }
  const text = readFileSync(logPath, 'utf8')
  if (text === '') return { records: [], truncated: 0 }
  const rows = text.split('\n')
  if (rows.at(-1) === '') rows.pop()
  const records = []
  let truncated = 0
  for (const [index, line] of rows.entries()) {
    try {
      records.push(JSON.parse(line))
    } catch {
      // A crash can tear at most the last line. A broken line anywhere else is
      // corruption and must fail loudly instead of being skipped.
      if (index !== rows.length - 1) fail('IllegalJournal', `events.jsonl is corrupt at line ${index + 1}.`, { line: index + 1 })
      truncated = Buffer.byteLength(line)
      rows.length = index
      writeFileSync(logPath, rows.length === 0 ? '' : `${rows.join('\n')}\n`)
    }
  }
  return { records, truncated }
}

export function createJournal({ dir, now = () => Date.now() } = {}) {
  if (typeof dir !== 'string' || dir === '') fail('IllegalJournal', 'createJournal needs a run directory.', {})
  mkdirSync(dir, { recursive: true })
  const logPath = join(dir, 'events.jsonl')
  const cachePath = join(dir, 'run.json')
  let records = []
  let state = emptyState()
  let loaded = false

  function writeCache() {
    const temp = `${cachePath}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(state))
    renameSync(temp, cachePath)
  }

  function load() {
    if (loaded) return state
    const read = readLog(logPath)
    records = read.records
    state = snapshot(records)
    loaded = true
    if (read.truncated > 0) {
      const record = { kind: EVENT.RECOVERY_TRUNCATED, bytes: read.truncated, seq: state.seq + 1, at: now() }
      appendFileSync(logPath, `${JSON.stringify(record)}\n`, 'utf8')
      apply(state, record)
      records.push(record)
    }
    writeCache()
    return state
  }

  function commit(build) {
    if (!loaded) load()
    const produced = build(state) ?? []
    const events = Array.isArray(produced) ? produced : (produced?.events ?? [])
    const written = []
    for (const entry of events) {
      if (entry === null || typeof entry !== 'object') continue
      if (entry.id !== undefined && state.seen[entry.id] === true) continue
      const record = {
        ...entry,
        seq: state.seq + 1,
        at: entry.at ?? now(),
      }
      appendFileSync(logPath, `${JSON.stringify(record)}\n`, 'utf8')
      apply(state, record)
      records.push(record)
      written.push(record)
    }
    if (written.length > 0) writeCache()
    for (const [key, value] of Object.entries(produced)) {
      if (/^\d+$/.test(key) || key === 'events') continue
      written[key] = value
    }
    return written
  }

  // One event through the same writer; the id makes a retried delivery a no-op.
  function append(entry) {
    if (!loaded) load()
    if (entry.id !== undefined && state.seen[entry.id] === true) return { seq: null, duplicate: true }
    const written = commit(() => [entry])
    return { seq: written[0]?.seq ?? null, duplicate: written.length === 0 }
  }

  return {
    dir,
    logPath,
    load,
    commit,
    append,
    snapshot: () => clone(state),
    replay: () => snapshot(records),
    events: () => records.slice(),
    state: () => state,
    flush: () => undefined,
  }
}
