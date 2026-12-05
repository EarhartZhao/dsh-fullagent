// Settings → Workflows: the host's task lines, read-only until a person acts.
//
// The shell already pulls `state` every 1.5 s; this page reads the same roster the other
// pages read. `engineRuns` is the line list (status, queue place, builder) and
// `rooms[].engine` carries each line's nodes, gates and seats. Every action sends one
// request through an existing host path — `goal-control` for sign/interrupt/retry and the
// two ops routes for stop/clean — and shows the host's answer as it came: a refusal is
// never turned into a success here. Deciding what is allowed is the host's job; a button
// that is not drawn is a hint, not a permission.
import { createElement as h, useState } from 'react'
import { t } from './i18n.js'

const text = value => (typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value))
const list = value => (Array.isArray(value) ? value : [])
const count = value => (typeof value === 'number' && Number.isFinite(value) ? value : null)
// One line of a seat's last words: whitespace collapsed, then cut so a long report cannot
// stretch the row. The full text stays in the title.
const oneLine = (value, limit = 220) => {
  const line = text(value).replace(/\s+/g, ' ').trim()
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line
}
const bytesOf = (value) => {
  const size = count(value)
  if (size === null) return '—'
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}
const shortHash = value => (text(value).slice(0, 12) || '—')

// The words the rest of the interface already uses for these states.
const LINE_STATUS = { created: 'Created', running: 'Running', paused: 'Paused', completed: 'Completed', failed: 'Failed' }
const NODE_STATUS = { created: 'Created', pending: 'Pending', active: 'Active', passed: 'Passed', blocked: 'Blocked', stale: 'Stale', changes_requested: 'Changes requested' }
const SEAT_STATUS = { queued: 'Queued', working: 'Active', blocked: 'Blocked', reported: 'Completed', failed: 'Failed', handback: 'Finished', lost: 'Failed' }
const DIR_KIND = { finished: 'Finished', empty: 'Empty', orphan: 'Orphan', live: 'Live', unreadable: 'Unreadable' }
const TONE = { running: 'ok', completed: 'ok', passed: 'ok', active: 'ok', failed: 'bad', blocked: 'bad', paused: 'warn', queued: 'warn', changes_requested: 'warn', stale: 'warn', live: 'warn', unreadable: 'bad' }
const wordOf = (table, key) => (Object.hasOwn(table, key) ? t(table[key]) : text(key) || '—')

const chip = (tone, body) => h('span', { className: 'bt-wf-chip', 'data-tone': tone ?? undefined }, body)
const meta = (label, value) => h('span', { key: label, className: 'bt-wf-meta' },
  h('span', { className: 'bt-wf-meta-k' }, label),
  h('span', { className: 'bt-wf-meta-v' }, value))

// What a signature covers: exactly the paths and hashes the card shows. Never hashed or
// cached here — the host compares them with what it registered and refuses a stale card.
export const boundOf = gate => list(gate?.bound)
  .map(item => ({ path: text(item?.path), sha256: text(item?.sha256) }))
  .filter(item => item.path !== '' && item.sha256 !== '')

// A refusal becomes the page's error state unchanged: the code the host sent and its
// message. It is never mapped to a success.
export const refusalOf = (error) => ({
  code: text(error?.code) || 'bot/error',
  message: text(error?.message) || text(error),
})

// Only for a page drawn outside the settings shell (a standalone render).
function PlainSection({ title, children }) {
  return h('section', { className: 'bt-set-section' },
    title ? h('h3', null, title) : null,
    h('div', { className: 'bt-set-card' }, children))
}

const actionButton = (name, label, onClick, { busy = false, tone = null } = {}) => h('button', {
  key: name,
  type: 'button',
  className: `bt-soft bt-soft-sm bt-wf-act${tone === 'danger' ? ' bt-wf-danger' : ''}`,
  'data-action': name,
  disabled: busy,
  onClick,
}, label)

const confirmActions = (onCancel, onConfirm, confirmLabel, busy) => h('div', { className: 'bt-wf-confirm-actions' },
  h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onCancel, disabled: busy }, t('Cancel')),
  h('button', { type: 'button', className: 'bt-send bt-soft-sm', 'data-action': 'confirm', disabled: busy, onClick: onConfirm }, confirmLabel))

function LineButton({ row, room, bots, active, onPick }) {
  const roomId = text(row?.roomId)
  const total = count(row?.nodes)
  const passed = count(room?.engine?.progress?.passed)
  const builder = bots[text(row?.ownerBot)]?.name
  const budget = count(row?.budget)
  const tone = row?.queued === true ? 'warn' : (TONE[row?.status] ?? null)
  return h('button', {
    key: roomId || text(row?.runId),
    type: 'button',
    className: 'bt-wf-line',
    'aria-current': active ? 'true' : undefined,
    onClick: onPick,
  },
  h('span', { className: 'bt-wf-line-top' },
    h('span', { className: 'bt-wf-dot', 'data-tone': tone ?? 'gray', 'aria-hidden': true }),
    h('span', { className: 'bt-wf-name' }, text(room?.name) || text(row?.taskLine) || roomId || '—'),
    chip(tone, row?.queued === true ? t('Queued · #{n}', { n: count(row?.queuePosition) ?? '?' }) : wordOf(LINE_STATUS, row?.status))),
  h('span', { className: 'bt-wf-line-meta' },
    h('span', { className: 'bt-wf-code' }, text(row?.taskLine) || roomId || '—'),
    builder ? h('span', null, `${t('Owner')} ${builder}`) : null,
    total === null && passed === null
      ? null
      : h('span', null, passed === null ? `${t('Nodes')} ${total ?? '—'}` : `${passed}/${total ?? '—'}`),
    budget === null ? null : h('span', null, `${t('Budget')} ${Math.round(budget * 100)}%`)))
}

function NodeTile({ node, onRetry, busy }) {
  const attempt = count(node?.attempt)
  const raw = text(node?.blockedReason)
  const reason = raw === 'running' ? '' : raw
  const canRetry = text(node?.status) === 'blocked' && raw === 'human_decision' && text(node?.kind) !== 'gate'
  return h('div', { className: 'bt-wf-node', 'data-status': text(node?.status) },
    h('span', { className: 'bt-wf-node-top' },
      h('span', { className: 'bt-wf-node-id', title: text(node?.id) || undefined }, text(node?.id) || '—'),
      h('span', { className: 'bt-wf-node-state' }, wordOf(NODE_STATUS, node?.status))),
    attempt !== null && attempt > 1 ? h('span', { className: 'bt-wf-node-line' }, t('Attempt {n}', { n: attempt })) : null,
    reason ? h('span', { className: 'bt-wf-node-line bt-wf-node-reason', title: reason }, reason) : null,
    node?.interrupted ? h('span', { className: 'bt-wf-node-line' }, t('Interrupted')) : null,
    canRetry ? actionButton('retry', t('Retry'), onRetry, { busy }) : null)
}

function GateCard({ gate, pending, onAsk, onCancel, onConfirm, busy }) {
  const bound = list(gate?.bound)
  const selfReview = list(gate?.selfReview)
  const state = text(gate?.state)
  const asking = pending?.kind === 'sign' && pending?.id === text(gate?.gateId)
  const signable = state === 'open'
  return h('div', { className: 'bt-wf-gate', 'data-state': state },
    h('div', { className: 'bt-wf-gate-head' },
      h('span', { className: 'bt-wf-code bt-wf-gate-id' }, text(gate?.gateId) || '—'),
      // `closed` is a gate that has not opened yet: its questions are declared, but
      // nobody is being asked. Only the two states a person acts on get a chip.
      state === 'open'
        ? chip('warn', t('Waiting for your answer'))
        : state === 'signed' ? chip('ok', t('Signed')) : null,
      signable ? actionButton('sign', t('Sign'), () => onAsk('sign', text(gate?.gateId)), { busy }) : null),
    list(gate?.ask).map((item, at) => h('div', { key: at, className: 'bt-wf-ask' },
      h('span', { className: 'bt-wf-ask-q' }, text(item?.q)),
      text(item?.ifRejected) ? h('span', { className: 'bt-wf-ask-no' }, text(item.ifRejected)) : null)),
    bound.length > 0
      ? h('div', { className: 'bt-wf-tags' }, bound.map(item => h('span', {
          key: text(item?.path),
          className: 'bt-wf-chip',
          title: text(item?.sha256),
        }, `${text(item?.path)} · ${shortHash(item?.sha256)}${item?.changed ? ` · ${t('Changed')}` : ''}`)))
      : null,
    selfReview.length > 0
      ? h('div', { className: 'bt-wf-tags' },
          chip('warn', t('Self-review')),
          selfReview.map(item => h('span', { key: text(item?.nodeId), className: 'bt-wf-self-item' },
            `${text(item?.nodeId)} · ${t('Sampled {n}', { n: count(item?.sampled) ?? 0 })}`)))
      : null,
    asking
      ? h('div', { className: 'bt-wf-confirm', 'data-confirm': 'sign' },
          h('p', { className: 'bt-wf-confirm-q' }, t('Sign this gate')),
          list(gate?.ask).map((item, at) => h('span', { key: at, className: 'bt-wf-confirm-line' }, text(item?.q))),
          h('div', { className: 'bt-wf-tags' }, bound.map(item => h('span', {
            key: text(item?.path),
            className: 'bt-wf-chip',
            title: text(item?.sha256),
          }, `${text(item?.path)} · ${shortHash(item?.sha256)}${item?.changed ? ` · ${t('Changed')}` : ''}`))),
          h('p', { className: 'bt-wf-confirm-note' }, t('Signing covers exactly these hashes. If an artifact changes, the signature stops applying.')),
          confirmActions(onCancel, onConfirm, t('Sign'), busy))
      : null)
}

function SeatRow({ seat, pending, onAsk, onCancel, onConfirm, busy }) {
  const said = oneLine(seat?.lastText)
  const taskId = text(seat?.taskId)
  const asking = pending?.kind === 'interrupt' && pending?.id === taskId
  const running = ['queued', 'working'].includes(text(seat?.status))
  return h('div', { className: 'bt-wf-seat' },
    h('span', { className: 'bt-wf-seat-head' },
      h('span', { className: 'bt-wf-code' }, text(seat?.nodeId) || taskId || '—'),
      chip(seat?.blockedReason ? 'warn' : TONE[seat?.status] ?? null, wordOf(SEAT_STATUS, seat?.status)),
      running ? actionButton('interrupt', t('Interrupt'), () => onAsk('interrupt', taskId), { busy }) : null),
    h('span', { className: 'bt-wf-seat-text', title: text(seat?.lastText) || undefined }, said || '—'),
    asking
      ? h('div', { className: 'bt-wf-confirm', 'data-confirm': 'interrupt' },
          h('p', { className: 'bt-wf-confirm-q' }, t('Interrupt this seat')),
          h('span', { className: 'bt-wf-confirm-line' }, `${text(seat?.nodeId) || '—'} · ${taskId || '—'}`),
          said ? h('span', { className: 'bt-wf-confirm-line bt-wf-confirm-said' }, said) : null,
          h('p', { className: 'bt-wf-confirm-note' }, t('The node becomes waiting for you; the run goes on and Retry can pick it up.')),
          confirmActions(onCancel, onConfirm, t('Interrupt'), busy))
      : null)
}

// The host-wide clean-up: a dry run lists what would move and what never will, and only
// a second click moves anything. Nothing here is deleted; every directory goes to .trash.
function CleanSection({ Section, clean, busy, pending, onCheck, onAsk, onCancel, onConfirm }) {
  const candidates = list(clean?.cleanable ?? clean?.candidates)
  const skipped = list(clean?.skipped)
  const trash = clean?.trash
  const applied = list(clean?.moved)
  const asking = pending?.kind === 'clean'
  return h(Section, {
    title: t('Clean up'),
    action: actionButton('clean-check', t('Check what can be cleaned'), onCheck, { busy }),
  },
  clean === null
    ? h('p', { className: 'bt-set-hint bt-wf-hint' }, t('Nothing is deleted: each directory moves into .trash. A running line and an unreadable directory are never in this list.'))
    : [
        h('div', { key: 'counts', className: 'bt-wf-tags' },
          h('span', { className: 'bt-wf-total' }, t('Directories · {count}', { count: candidates.length })),
          count(clean?.totalBytes) === null ? null : h('span', { className: 'bt-wf-meta-v' }, bytesOf(clean.totalBytes)),
          trash === undefined || trash === null
            ? null
            : chip(null, `${t('Trash')} ${count(trash.count) ?? 0} · ${bytesOf(trash.bytes)}`)),
        applied.length === 0 ? null : h('div', { key: 'moved', className: 'bt-wf-tags' },
          chip('ok', t('Moved {count} directories into the trash.', { count: applied.length }))),
        candidates.length === 0
          ? h('p', { key: 'empty', className: 'bt-set-hint bt-wf-hint' }, t('Nothing to clean.'))
          : h('div', { key: 'list', className: 'bt-wf-clean-list' }, candidates.map(item => h('div', {
              key: `${text(item?.dir)}|${text(item?.kind)}`,
              className: 'bt-wf-clean-row',
            },
              h('span', { className: 'bt-wf-clean-name', title: text(item?.dir) || undefined },
                text(item?.line) || text(item?.runId) || text(item?.roomId) || '—'),
              h('span', { className: 'bt-wf-code' }, text(item?.roomId) || '—'),
              chip(TONE[text(item?.kind)] ?? null, wordOf(DIR_KIND, item?.kind)),
              h('span', { className: 'bt-wf-clean-size' }, bytesOf(item?.bytes))))),
        skipped.length === 0 ? null : h('div', { key: 'skipped', className: 'bt-wf-clean-list bt-wf-clean-skipped' },
          h('span', { className: 'bt-wf-clean-head' }, `${t('Not deleted')} · ${skipped.length}`),
          skipped.map(item => h('div', {
            key: `skip|${text(item?.dir)}|${text(item?.kind)}`,
            className: 'bt-wf-clean-row',
          },
            h('span', { className: 'bt-wf-clean-name', title: text(item?.dir) || undefined },
              text(item?.line) || text(item?.runId) || text(item?.roomId) || '—'),
            chip(TONE[text(item?.kind)] ?? null, wordOf(DIR_KIND, item?.kind)),
            chip(null, t('Not deleted'))))),
        candidates.length === 0 || asking ? null : h('div', { key: 'apply', className: 'bt-wf-tags' },
          actionButton('clean-apply', t('Move to the trash'), () => onAsk('clean', 'apply'), { busy, tone: 'danger' })),
        asking
          ? h('div', { key: 'confirm', className: 'bt-wf-confirm', 'data-confirm': 'clean' },
              h('p', { className: 'bt-wf-confirm-q' },
                t('Move {count} directories ({size}) to the trash?', { count: candidates.length, size: bytesOf(clean?.totalBytes) })),
              h('span', { className: 'bt-wf-confirm-line' }, t('Nothing is deleted: each directory moves into .trash. A running line and an unreadable directory are never in this list.')),
              confirmActions(onCancel, onConfirm, t('Move to the trash'), busy))
          : null,
        text(clean?.restore) === '' ? null : h('p', { key: 'restore', className: 'bt-set-hint bt-wf-hint' }, t('Restore: move a directory back out of .trash.')),
      ])
}

function LineDetail({ row, room, bots, Section, pending, busy, onAsk, onCancel, onConfirm, onRetry, onStop }) {
  const engine = room?.engine
  const nodes = list(engine?.nodes)
  const gates = list(engine?.gates)
  const seats = list(engine?.tasks)
    .filter(seat => seat !== null && typeof seat === 'object')
    .filter(seat => text(seat.lastText) !== '' || ['queued', 'working', 'blocked'].includes(text(seat.status)))
  const total = count(engine?.progress?.total) ?? count(row?.nodes)
  const passed = count(engine?.progress?.passed)
  const budget = count(row?.budget)
  const builder = bots[text(row?.ownerBot)]?.name
  const tone = row?.queued === true ? 'warn' : (TONE[row?.status] ?? null)
  const roomId = text(row?.roomId)
  const stoppable = text(row?.status) === 'running' || text(row?.status) === 'paused'
  const stopped = pending?.kind === 'stop' && pending?.id === roomId
  return h('div', { className: 'bt-wf-detail' },
    h('div', { className: 'bt-wf-detail-head' },
      h('div', { className: 'bt-wf-title-row' },
        h('span', { className: 'bt-wf-title' }, text(room?.name) || text(row?.taskLine) || roomId || '—'),
        chip(tone, row?.queued === true ? t('Queued · #{n}', { n: count(row?.queuePosition) ?? '?' }) : wordOf(LINE_STATUS, row?.status)),
        stoppable ? actionButton('stop', t('Stop this line'), () => onStop(roomId), { busy, tone: 'danger' }) : null),
      h('div', { className: 'bt-wf-metas' },
        meta(t('Task line'), h('span', { className: 'bt-wf-code' }, text(row?.taskLine) || '—')),
        builder ? meta(t('Owner'), builder) : null,
        text(row?.pipeline) ? meta(t('Pipeline'), text(row.pipeline)) : null,
        total === null ? null : meta(t('Progress'), passed === null ? `${total}` : `${passed}/${total}`),
        budget === null ? null : meta(t('Budget'), `${Math.round(budget * 100)}%`),
        row?.queued === true ? meta(t('Queued'), `#${count(row?.queuePosition) ?? '?'}`) : null),
      text(row?.panelLine) ? h('p', { className: 'bt-wf-panel' }, text(row.panelLine)) : null,
      stopped
        ? h('div', { className: 'bt-wf-confirm', 'data-confirm': 'stop' },
            h('p', { className: 'bt-wf-confirm-q' }, t('Stop this line')),
            h('span', { className: 'bt-wf-confirm-line' },
              `${text(room?.name) || roomId || '—'} · ${text(row?.taskLine) || text(row?.runId) || '—'}`),
            h('p', { className: 'bt-wf-confirm-note' }, t('The run is marked failed and its seats go back. Other lines are not touched; clean a finished line instead.')),
            confirmActions(onCancel, () => onConfirm('stop', roomId, null), t('Stop'), busy))
        : null),
    h(Section, { title: t('Nodes') },
      nodes.length === 0
        ? h('p', { className: 'bt-set-hint bt-wf-hint' }, t('This line has no node detail yet.'))
        : h('div', { className: 'bt-wf-grid' }, nodes.map(node => NodeTile({
            key: text(node?.id),
            node,
            busy,
            onRetry: () => onRetry(text(node?.id)),
          })))),
    gates.length === 0 ? null : h(Section, { title: t('Gates') }, gates.map(gate => GateCard({
      key: text(gate?.gateId),
      gate,
      pending,
      busy,
      onAsk,
      onCancel,
      onConfirm: () => onConfirm('sign', text(gate?.gateId), gate),
    }))),
    h(Section, { title: t('Seats') },
      seats.length === 0
        ? h('p', { className: 'bt-set-hint bt-wf-hint' }, t('No seat has spoken yet.'))
        : seats.map((seat, at) => SeatRow({
            key: text(seat?.taskId) || String(at),
            seat,
            pending,
            busy,
            onAsk,
            onCancel,
            onConfirm: () => onConfirm('interrupt', text(seat?.taskId), seat),
          }))))
}

export function WorkflowPage({ roster, focusId = null, actions = {}, Section = PlainSection }) {
  const [picked, setPicked] = useState(focusId)
  const [pending, setPending] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)
  const [clean, setClean] = useState(null)
  const lines = list(roster?.engineRuns)
  const rooms = roster?.roomsById ?? {}
  const bots = roster?.byId ?? {}
  const line = lines.find(row => text(row?.roomId) === text(picked))
    ?? lines.find(row => text(row?.roomId) === text(focusId))
    ?? lines[0]
  const roomOf = roomId => rooms[text(roomId)] ?? list(roster?.rooms).find(room => text(room?.id) === text(roomId))
  const running = lines.filter(row => row?.status === 'running' && row?.queued !== true).length
  const queued = lines.filter(row => row?.queued === true).length
  const waiting = lines.reduce((sum, row) => sum + (count(row?.human) ?? 0), 0)
  const blocked = lines.reduce((sum, row) => sum + (count(row?.blocked) ?? 0), 0)

  // An action this window does not have is a refusal, never a silent no-op.
  const act = (name, ...args) => {
    const call = actions?.[name]
    if (typeof call !== 'function') throw Object.assign(new Error(t('This window cannot send that action.')), { code: 'bot/refused' })
    return call(...args)
  }

  // Every action goes through here: one request, the host's answer shown as it came, and
  // the page kept usable. A refusal never reaches `done`, so it cannot read as success.
  const send = async (work, done) => {
    if (busy === true) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const value = await work()
      if (done !== undefined) await done(value)
    } catch (failure) {
      setError(refusalOf(failure))
    } finally {
      setBusy(false)
      // A refusal is usually about a card that moved under the page: read the team again
      // so the next look shows what the host actually has.
      try { await Promise.resolve(actions?.refreshTeam?.()) } catch { /* the poll catches up */ }
    }
  }

  // The confirm block opens only after a fresh read: the hashes a person is about to sign
  // are the ones on screen right now, not the ones from the last poll.
  const ask = async (kind, id) => {
    if (busy === true) return
    setError(null)
    setNotice(null)
    if (kind === 'sign') {
      try { await Promise.resolve(actions?.refreshTeam?.()) } catch { /* show the card we have */ }
    }
    setPending({ kind, id })
  }
  const cancel = () => {
    if (busy === true) return
    setPending(null)
  }
  const confirm = (kind, id, card) => {
    if (busy === true) return
    if (kind === 'sign') {
      const roomId = text(line?.roomId)
      return send(
        () => act('gateSign', roomId, id, boundOf(card)),
        () => { setPending(null); setNotice(t('Signed {gate}.', { gate: id })) },
      )
    }
    if (kind === 'interrupt') {
      const roomId = text(line?.roomId)
      return send(
        () => act('interruptSeat', roomId, id),
        () => { setPending(null); setNotice(t('Interrupted {task}.', { task: id })) },
      )
    }
    if (kind === 'stop') {
      return send(
        () => act('engineStopLine', { roomId: id, reason: 'stopped from the workflow page' }),
        (value) => {
          setPending(null)
          setNotice(t('Stopped: {line} is now {status}.', {
            line: text(line?.taskLine) || id,
            status: text(value?.status) || 'failed',
          }))
        },
      )
    }
    if (kind === 'clean') {
      return send(
        () => act('engineClean', { apply: true }),
        async (value) => {
          setPending(null)
          setNotice(t('Moved {count} directories into the trash.', { count: list(value?.moved).length }))
          try { setClean(await act('engineClean', {})) } catch { setClean(null) }
        },
      )
    }
    return undefined
  }
  const checkClean = () => send(
    () => act('engineClean', {}),
    value => setClean(value === undefined ? null : value),
  )
  const retry = (nodeId) => {
    const roomId = text(line?.roomId)
    return send(() => act('retryNode', roomId, nodeId), () => setNotice(t('Retried {node}.', { node: nodeId })))
  }

  const summary = h('div', { className: 'bt-wf-summary' },
    h('span', { className: 'bt-wf-total' }, t('Task lines · {count}', { count: lines.length })),
    running > 0 ? chip('ok', `${t('Running')} ${running}`) : null,
    queued > 0 ? chip('warn', `${t('Queued')} ${queued}`) : null,
    waiting > 0 ? chip('warn', `${t('Waiting for your answer')} ${waiting}`) : null,
    blocked > 0 ? chip('bad', `${t('Blocked')} ${blocked}`) : null)
  const feedback = [
    error === null ? null : h('div', { key: 'error', className: 'bt-wf-error', role: 'alert' },
      h('span', { className: 'bt-wf-code' }, error.code),
      h('span', null, error.message)),
    notice === null ? null : h('div', { key: 'notice', className: 'bt-wf-notice', role: 'status' }, notice),
  ]
  const cleanSection = h(CleanSection, {
    key: 'clean',
    Section,
    clean,
    busy,
    pending,
    onCheck: checkClean,
    onAsk: ask,
    onCancel: cancel,
    onConfirm: () => confirm('clean', 'apply', null),
  })

  if (lines.length === 0) {
    return h('div', { className: 'bt-wf-root' },
      summary,
      feedback,
      h('div', { className: 'bt-set-section' },
        h('div', { className: 'bt-set-card bt-wf-empty' },
          h('p', null, t('No task lines are running.')),
          h('p', { className: 'bt-set-hint' }, t('A Main Bot starts a task line with engine_start.')))),
      cleanSection)
  }
  return h('div', { className: 'bt-wf-root' },
    summary,
    feedback,
    h('div', { className: 'bt-wf' },
      h('div', { className: 'bt-set-card bt-wf-lines' },
        lines.map(row => LineButton({
          key: text(row?.roomId) || text(row?.runId),
          row,
          room: roomOf(row?.roomId),
          bots,
          active: row === line,
          onPick: () => setPicked(row?.roomId),
        }))),
      line === undefined
        ? h('p', { className: 'bt-set-hint' }, t('No task lines are running.'))
        : LineDetail({
            row: line,
            room: roomOf(line?.roomId),
            bots,
            Section,
            pending,
            busy,
            onAsk: ask,
            onCancel: cancel,
            onConfirm: confirm,
            onRetry: retry,
            onStop: roomId => ask('stop', roomId),
          })),
    cleanSection)
}

export const WORKFLOW_CSS = `
.bt-wf-root{display:flex;flex-direction:column;gap:12px;min-width:0}
.bt-wf-summary{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.bt-wf-total{font-size:13px;font-weight:560;color:var(--bt-ink);margin-right:2px}
.bt-wf-chip{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:999px;background:var(--bt-hover);color:var(--bt-ink-2);font-size:11.5px;line-height:16px;white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}
.bt-wf-chip[data-tone=ok]{background:color-mix(in srgb,var(--bt-green) 14%,transparent);color:var(--bt-green)}
.bt-wf-chip[data-tone=warn]{background:color-mix(in srgb,var(--bt-warn) 14%,transparent);color:var(--bt-warn)}
.bt-wf-chip[data-tone=bad]{background:color-mix(in srgb,var(--bt-danger) 14%,transparent);color:var(--bt-danger)}
.bt-wf-error{display:flex;align-items:baseline;gap:8px;padding:9px 12px;border-radius:10px;background:color-mix(in srgb,var(--bt-danger) 10%,transparent);color:var(--bt-danger);font-size:12.5px;line-height:18px}
.bt-wf-error .bt-wf-code{color:inherit;flex:none}
.bt-wf-notice{padding:9px 12px;border-radius:10px;background:color-mix(in srgb,var(--bt-green) 10%,transparent);color:var(--bt-green);font-size:12.5px;line-height:18px}
.bt-wf{display:grid;grid-template-columns:minmax(210px,280px) minmax(0,1fr);gap:12px;align-items:start}
.bt-wf-lines{display:flex;flex-direction:column;gap:2px;padding:5px}
.bt-wf-line{display:flex;flex-direction:column;gap:3px;width:100%;padding:8px 9px;border:0;border-radius:10px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background-color .12s ease}
.bt-wf-line:hover{background:var(--bt-hover)}
.bt-wf-line[aria-current=true]{background:var(--bt-active)}
.bt-wf-line-top{display:flex;align-items:center;gap:6px;min-width:0}
.bt-wf-name{flex:1;min-width:0;font-size:13px;font-weight:560;color:var(--bt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-wf-line-meta{display:flex;flex-wrap:wrap;gap:2px 10px;min-width:0;padding-left:13px;font-size:11.5px;color:var(--bt-ink-3)}
.bt-wf-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--bt-ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-wf-dot{width:7px;height:7px;border-radius:50%;background:var(--bt-ink-3);flex:none}
.bt-wf-dot[data-tone=ok]{background:var(--bt-green)}
.bt-wf-dot[data-tone=warn]{background:var(--bt-warn)}
.bt-wf-dot[data-tone=bad]{background:var(--bt-danger)}
.bt-wf-detail{display:flex;flex-direction:column;gap:12px;min-width:0}
.bt-wf-detail-head{display:flex;flex-direction:column;gap:6px;min-width:0}
.bt-wf-title-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}
.bt-wf-title{font-size:15px;font-weight:600;color:var(--bt-ink);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-wf-metas{display:flex;flex-wrap:wrap;gap:2px 14px;min-width:0}
.bt-wf-meta{display:inline-flex;align-items:baseline;gap:5px;min-width:0}
.bt-wf-meta-k{font-size:11.5px;color:var(--bt-ink-3)}
.bt-wf-meta-v{font-size:12px;color:var(--bt-ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:240px}
.bt-wf-panel{margin:0;font-size:12px;line-height:17px;color:var(--bt-ink-2)}
.bt-wf-hint{margin:0;padding:10px 12px}
.bt-wf-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(128px,1fr));gap:6px;padding:8px}
.bt-wf-node{display:flex;flex-direction:column;gap:3px;min-width:0;padding:7px 9px;border:.5px solid var(--bt-line);border-left:3px solid var(--bt-line-2);border-radius:10px;background:var(--bt-card)}
.bt-wf-node[data-status=passed]{border-left-color:var(--bt-green)}
.bt-wf-node[data-status=active]{border-left-color:var(--bt-accent)}
.bt-wf-node[data-status=blocked]{border-left-color:var(--bt-danger)}
.bt-wf-node[data-status=changes_requested]{border-left-color:var(--bt-warn)}
.bt-wf-node[data-status=stale]{opacity:.62}
.bt-wf-node-top{display:flex;align-items:baseline;justify-content:space-between;gap:6px;min-width:0}
.bt-wf-node-id{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;color:var(--bt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-wf-node-state{font-size:11px;color:var(--bt-ink-3);white-space:nowrap}
.bt-wf-node-line{font-size:11px;color:var(--bt-ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-wf-node-reason{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--bt-warn)}
.bt-wf-node .bt-wf-act{align-self:flex-start;margin-top:2px;height:22px;padding:0 8px;font-size:11.5px}
.bt-wf-gate{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-bottom:.5px solid var(--bt-line)}
.bt-wf-gate:last-child{border-bottom:0}
.bt-wf-gate-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}
.bt-wf-gate-id{font-size:12px;color:var(--bt-ink)}
.bt-wf-ask{display:flex;flex-direction:column;gap:1px;min-width:0}
.bt-wf-ask-q{font-size:12.5px;color:var(--bt-ink);line-height:18px}
.bt-wf-ask-no{font-size:11.5px;color:var(--bt-ink-3);line-height:16px}
.bt-wf-tags{display:flex;flex-wrap:wrap;align-items:center;gap:5px}
.bt-wf-self-item{font-size:11.5px;color:var(--bt-ink-2)}
.bt-wf-seat{display:flex;flex-direction:column;gap:4px;padding:9px 12px;border-bottom:.5px solid var(--bt-line)}
.bt-wf-seat:last-child{border-bottom:0}
.bt-wf-seat-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}
.bt-wf-seat-text{font-size:12px;line-height:17px;color:var(--bt-ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-wf-confirm{display:flex;flex-direction:column;gap:6px;margin:2px 0;padding:10px 12px;border:.5px solid var(--bt-line-2);border-radius:10px;background:var(--bt-hover)}
.bt-wf-confirm-q{margin:0;font-size:12.5px;font-weight:560;color:var(--bt-ink)}
.bt-wf-confirm-line{font-size:11.5px;line-height:17px;color:var(--bt-ink-2);overflow-wrap:anywhere}
.bt-wf-confirm-said{color:var(--bt-ink-3)}
.bt-wf-confirm-note{margin:0;font-size:11.5px;line-height:17px;color:var(--bt-ink-3)}
.bt-wf-confirm-actions{display:flex;justify-content:flex-end;gap:6px}
.bt-wf-act{height:24px;padding:0 10px;font-size:12px}
.bt-wf-danger{color:var(--bt-danger)}
.bt-wf-empty{display:flex;flex-direction:column;align-items:flex-start;gap:4px;padding:16px 14px}
.bt-wf-empty p{margin:0;font-size:13px;color:var(--bt-ink)}
.bt-wf-clean-list{display:flex;flex-direction:column;gap:1px;padding:6px 0}
.bt-wf-clean-head{font-size:11.5px;color:var(--bt-ink-3);padding:2px 12px}
.bt-wf-clean-row{display:flex;align-items:center;gap:8px;min-width:0;padding:5px 12px}
.bt-wf-clean-name{flex:1;min-width:0;font-size:12px;color:var(--bt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-wf-clean-size{font-size:11.5px;color:var(--bt-ink-3);white-space:nowrap}
.bt-wf-clean-skipped{opacity:.8;border-top:.5px solid var(--bt-line)}
.bt-wf-section-actions{display:flex;gap:6px}
@media (max-width:860px){.bt-wf{grid-template-columns:minmax(0,1fr)}}
`
