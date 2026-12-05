// One line of an engine-driven room, as a projection of the roster.
//
// The full workflow page and the room's inline strip both read these: one set of words,
// one set of numbers, one place that decides what a line is called. It reads only what
// the host already sent (`engineRuns` rows and `rooms[].engine`), never fetches, and
// never throws on a partial view.
import { t } from './i18n.js'

const text = value => (typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value))
const list = value => (Array.isArray(value) ? value : [])
const count = value => (typeof value === 'number' && Number.isFinite(value) ? value : null)

// The words the rest of the interface already uses for these states.
export const LINE_STATUS = { created: 'Created', running: 'Running', paused: 'Paused', completed: 'Completed', failed: 'Failed' }
export const NODE_STATUS = { created: 'Created', pending: 'Pending', active: 'Active', passed: 'Passed', blocked: 'Blocked', stale: 'Stale', changes_requested: 'Changes requested' }
export const SEAT_STATUS = { queued: 'Queued', working: 'Active', blocked: 'Blocked', reported: 'Completed', done: 'Completed', failed: 'Failed', handback: 'Finished', lost: 'Failed' }
export const DIR_KIND = { finished: 'Finished', empty: 'Empty', orphan: 'Orphan', live: 'Live', unreadable: 'Unreadable' }
export const TONE = { running: 'ok', completed: 'ok', passed: 'ok', active: 'ok', failed: 'bad', blocked: 'bad', paused: 'warn', queued: 'warn', changes_requested: 'warn', stale: 'warn', live: 'warn', unreadable: 'bad' }
export const wordOf = (table, key) => (Object.hasOwn(table, key) ? t(table[key]) : text(key) || '—')

// A line waiting for a host line slot says so with its place; any other line says its
// status. Both the list and the strip call this, so the two never disagree.
export function lineStateText(row) {
  return row?.queued === true
    ? t('Queued · #{n}', { n: count(row?.queuePosition) ?? '?' })
    : wordOf(LINE_STATUS, row?.status)
}

export const lineTone = row => (row?.queued === true ? 'warn' : (TONE[row?.status] ?? null))

// What one line has done and is waiting on, in the order a person reads it: progress,
// then what is moving, what is stuck, what waits for them, the money, and the seats a
// person stopped. A run that never started a task is not a line yet and answers null.
export function lineProgress({ row, room } = {}) {
  const engine = room?.engine
  // A row without its room's engine view cannot be drawn: it has no nodes, gates or
  // seats, so anything shown would be numbers the view does not have. Both arrive in the
  // same answer; a row on its own is an inconsistency, not a line.
  if (engine === undefined) return null
  const status = text(row?.status) || text(engine?.status)
  const runId = text(row?.runId) || text(engine?.runId)
  if (status === '' || status === 'created' || runId === '') return null

  const head = engine?.panel?.head ?? {}
  const progress = engine?.progress ?? {}
  const total = count(progress.total) ?? count(row?.nodes)
  const passed = count(progress.passed)
  const running = count(row?.running) ?? count(head.running) ?? 0
  const blocked = count(row?.blocked) ?? count(head.blocked) ?? 0
  const waiting = count(row?.human) ?? count(head.human) ?? 0
  const budget = count(row?.budget) ?? count(head.budget)
  const interrupted = count(row?.interrupted) ?? count(head.interrupted) ?? 0
  const queued = row?.queued === true
  const position = count(row?.queuePosition)

  const parts = []
  if (total !== null) parts.push(passed === null ? `${t('Nodes')} ${total}` : `${passed}/${total}`)
  if (running > 0) parts.push(`${t('Running')} ${running}`)
  if (blocked > 0) parts.push(`${t('Blocked')} ${blocked}`)
  if (waiting > 0) parts.push(`${t('Waiting for your answer')} ${waiting}`)
  if (budget !== null) parts.push(`${t('Budget')} ${Math.round(Math.max(0, Math.min(1, budget)) * 100)}%`)
  if (interrupted > 0) parts.push(`${t('Interrupted')} ${interrupted}`)

  return {
    status,
    tone: lineTone(row),
    state: lineStateText(row),
    queued,
    position,
    passed,
    total,
    running,
    blocked,
    waiting,
    budget,
    interrupted,
    parts,
  }
}

// A seat's state as a person reads it. The journal's `queued` means "spawned and not
// reported yet" — a seat that works — while the only waiting signal is a seat that asked
// for a host slot and did not get one (`blockedReason === 'quota'`). Reading `status`
// alone painted a working seat as "queued"; the two views share this one rule now.
export function seatStateText(seat) {
  const reason = text(seat?.blockedReason)
  const status = text(seat?.status)
  if (reason === 'quota') return t('Queued')
  if (status === 'queued' || status === 'working') return t('Active')
  return wordOf(SEAT_STATUS, status)
}

export const seatTone = (seat) => {
  const reason = text(seat?.blockedReason)
  const status = text(seat?.status)
  if (reason === 'quota') return 'warn'
  if (status === 'queued' || status === 'working') return 'ok'
  return TONE[status] ?? null
}

// The seats of a line, newest first? No: the host orders them; the views keep that order
// and only drop entries no one needs to see (no words yet and nothing running).
export const visibleSeats = engine => list(engine?.tasks)
  .filter(seat => seat !== null && typeof seat === 'object')
  .filter(seat => text(seat.lastText) !== '' || ['queued', 'working', 'blocked'].includes(text(seat.status)))
