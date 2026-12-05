// Settings → Workflows: the host's task lines, read-only.
//
// The shell already pulls `state` every 1.5 s; this page reads the same roster the other
// pages read. `engineRuns` is the line list (status, queue place, builder) and
// `rooms[].engine` carries each line's nodes, gates and seats. Nothing here fetches or
// writes: a line is started, signed, interrupted or cleaned from the tools that own it.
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

// The words the rest of the interface already uses for these states.
const LINE_STATUS = { created: 'Created', running: 'Running', paused: 'Paused', completed: 'Completed', failed: 'Failed' }
const NODE_STATUS = { created: 'Created', pending: 'Pending', active: 'Active', passed: 'Passed', blocked: 'Blocked', stale: 'Stale', changes_requested: 'Changes requested' }
const SEAT_STATUS = { queued: 'Queued', working: 'Active', blocked: 'Blocked', reported: 'Completed', failed: 'Failed', handback: 'Finished', lost: 'Failed' }
const TONE = { running: 'ok', completed: 'ok', passed: 'ok', active: 'ok', failed: 'bad', blocked: 'bad', paused: 'warn', queued: 'warn', changes_requested: 'warn', stale: 'warn' }
const wordOf = (table, key) => (Object.hasOwn(table, key) ? t(table[key]) : text(key))

const chip = (tone, body) => h('span', { className: 'bt-wf-chip', 'data-tone': tone ?? undefined }, body)
const meta = (label, value) => h('span', { key: label, className: 'bt-wf-meta' },
  h('span', { className: 'bt-wf-meta-k' }, label),
  h('span', { className: 'bt-wf-meta-v' }, value))

// Only for a page drawn outside the settings shell (a standalone render).
function PlainSection({ title, children }) {
  return h('section', { className: 'bt-set-section' },
    title ? h('h3', null, title) : null,
    h('div', { className: 'bt-set-card' }, children))
}

const lineState = row => (row?.queued === true
  ? t('Queued · #{n}', { n: count(row?.queuePosition) ?? '?' })
  : wordOf(LINE_STATUS, row?.status))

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
    chip(tone, lineState(row))),
  h('span', { className: 'bt-wf-line-meta' },
    h('span', { className: 'bt-wf-code' }, text(row?.taskLine) || roomId || '—'),
    builder ? h('span', null, `${t('Owner')} ${builder}`) : null,
    total === null && passed === null
      ? null
      : h('span', null, passed === null ? `${t('Nodes')} ${total ?? '—'}` : `${passed}/${total ?? '—'}`),
    budget === null ? null : h('span', null, `${t('Budget')} ${Math.round(budget * 100)}%`)))
}

function NodeTile({ node }) {
  const attempt = count(node?.attempt)
  const raw = text(node?.blockedReason)
  const reason = raw === 'running' ? '' : raw
  return h('div', { className: 'bt-wf-node', 'data-status': text(node?.status) },
    h('span', { className: 'bt-wf-node-top' },
      h('span', { className: 'bt-wf-node-id', title: text(node?.id) || undefined }, text(node?.id) || '—'),
      h('span', { className: 'bt-wf-node-state' }, wordOf(NODE_STATUS, node?.status))),
    attempt !== null && attempt > 1 ? h('span', { className: 'bt-wf-node-line' }, t('Attempt {n}', { n: attempt })) : null,
    reason ? h('span', { className: 'bt-wf-node-line bt-wf-node-reason', title: reason }, reason) : null,
    node?.interrupted ? h('span', { className: 'bt-wf-node-line' }, t('Interrupted')) : null)
}

function GateCard({ gate }) {
  const bound = list(gate?.bound)
  const selfReview = list(gate?.selfReview)
  const state = text(gate?.state)
  return h('div', { className: 'bt-wf-gate', 'data-state': state },
    h('div', { className: 'bt-wf-gate-head' },
      h('span', { className: 'bt-wf-code bt-wf-gate-id' }, text(gate?.gateId) || '—'),
      // `closed` is a gate that has not opened yet: its questions are declared, but
      // nobody is being asked. Only the two states a person acts on get a chip.
      state === 'open'
        ? chip('warn', t('Waiting for your answer'))
        : state === 'signed' ? chip('ok', t('Signed')) : null),
    list(gate?.ask).map((item, at) => h('div', { key: at, className: 'bt-wf-ask' },
      h('span', { className: 'bt-wf-ask-q' }, text(item?.q)),
      text(item?.ifRejected) ? h('span', { className: 'bt-wf-ask-no' }, text(item.ifRejected)) : null)),
    bound.length > 0
      ? h('div', { className: 'bt-wf-tags' }, bound.map(item => h('span', {
          key: text(item?.path),
          className: 'bt-wf-chip',
          title: text(item?.sha256),
        }, `${text(item?.path)}${item?.changed ? ` · ${t('Changed')}` : ''}`)))
      : null,
    selfReview.length > 0
      ? h('div', { className: 'bt-wf-tags' },
          chip('warn', t('Self-review')),
          selfReview.map(item => h('span', { key: text(item?.nodeId), className: 'bt-wf-self-item' },
            `${text(item?.nodeId)} · ${t('Sampled {n}', { n: count(item?.sampled) ?? 0 })}`)))
      : null)
}

function SeatRow({ seat }) {
  const said = oneLine(seat?.lastText)
  return h('div', { className: 'bt-wf-seat' },
    h('span', { className: 'bt-wf-seat-head' },
      h('span', { className: 'bt-wf-code' }, text(seat?.nodeId) || text(seat?.taskId) || '—'),
      chip(seat?.blockedReason ? 'warn' : TONE[seat?.status] ?? null, wordOf(SEAT_STATUS, seat?.status))),
    h('span', { className: 'bt-wf-seat-text', title: text(seat?.lastText) || undefined }, said || '—'))
}

function LineDetail({ row, room, bots, Section }) {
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
  return h('div', { className: 'bt-wf-detail' },
    h('div', { className: 'bt-wf-detail-head' },
      h('div', { className: 'bt-wf-title-row' },
        h('span', { className: 'bt-wf-title' }, text(room?.name) || text(row?.taskLine) || text(row?.roomId) || '—'),
        chip(tone, lineState(row))),
      h('div', { className: 'bt-wf-metas' },
        meta(t('Task line'), h('span', { className: 'bt-wf-code' }, text(row?.taskLine) || '—')),
        builder ? meta(t('Owner'), builder) : null,
        text(row?.pipeline) ? meta(t('Pipeline'), text(row.pipeline)) : null,
        total === null ? null : meta(t('Progress'), passed === null ? `${total}` : `${passed}/${total}`),
        budget === null ? null : meta(t('Budget'), `${Math.round(budget * 100)}%`),
        row?.queued === true ? meta(t('Queued'), `#${count(row?.queuePosition) ?? '?'}`) : null),
      text(row?.panelLine) ? h('p', { className: 'bt-wf-panel' }, text(row.panelLine)) : null),
    h(Section, { title: t('Nodes') },
      nodes.length === 0
        ? h('p', { className: 'bt-set-hint bt-wf-hint' }, t('This line has no node detail yet.'))
        : h('div', { className: 'bt-wf-grid' }, nodes.map(node => NodeTile({ key: text(node?.id), node })))),
    gates.length === 0 ? null : h(Section, { title: t('Gates') }, gates.map(gate => GateCard({ key: text(gate?.gateId), gate }))),
    h(Section, { title: t('Seats') },
      seats.length === 0
        ? h('p', { className: 'bt-set-hint bt-wf-hint' }, t('No seat has spoken yet.'))
        : seats.map((seat, at) => SeatRow({ key: text(seat?.taskId) || String(at), seat }))))
}

export function WorkflowPage({ roster, focusId = null, Section = PlainSection }) {
  const [picked, setPicked] = useState(focusId)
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
  const summary = h('div', { className: 'bt-wf-summary' },
    h('span', { className: 'bt-wf-total' }, t('Task lines · {count}', { count: lines.length })),
    running > 0 ? chip('ok', `${t('Running')} ${running}`) : null,
    queued > 0 ? chip('warn', `${t('Queued')} ${queued}`) : null,
    waiting > 0 ? chip('warn', `${t('Waiting for your answer')} ${waiting}`) : null,
    blocked > 0 ? chip('bad', `${t('Blocked')} ${blocked}`) : null)
  if (lines.length === 0) {
    return h('div', { className: 'bt-wf-root' },
      summary,
      h('div', { className: 'bt-set-section' },
        h('div', { className: 'bt-set-card bt-wf-empty' },
          h('p', null, t('No task lines are running.')),
          h('p', { className: 'bt-set-hint' }, t('A Main Bot starts a task line with engine_start.')))))
  }
  return h('div', { className: 'bt-wf-root' },
    summary,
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
        : LineDetail({ row: line, room: roomOf(line?.roomId), bots, Section })))
}

export const WORKFLOW_CSS = `
.bt-wf-root{display:flex;flex-direction:column;gap:12px;min-width:0}
.bt-wf-summary{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.bt-wf-total{font-size:13px;font-weight:560;color:var(--bt-ink);margin-right:2px}
.bt-wf-chip{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:999px;background:var(--bt-hover);color:var(--bt-ink-2);font-size:11.5px;line-height:16px;white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}
.bt-wf-chip[data-tone=ok]{background:color-mix(in srgb,var(--bt-green) 14%,transparent);color:var(--bt-green)}
.bt-wf-chip[data-tone=warn]{background:color-mix(in srgb,var(--bt-warn) 14%,transparent);color:var(--bt-warn)}
.bt-wf-chip[data-tone=bad]{background:color-mix(in srgb,var(--bt-danger) 14%,transparent);color:var(--bt-danger)}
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
.bt-wf-title-row{display:flex;align-items:center;gap:8px;min-width:0}
.bt-wf-title{font-size:15px;font-weight:600;color:var(--bt-ink);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-wf-metas{display:flex;flex-wrap:wrap;gap:2px 14px;min-width:0}
.bt-wf-meta{display:inline-flex;align-items:baseline;gap:5px;min-width:0}
.bt-wf-meta-k{font-size:11.5px;color:var(--bt-ink-3)}
.bt-wf-meta-v{font-size:12px;color:var(--bt-ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:240px}
.bt-wf-panel{margin:0;font-size:12px;line-height:17px;color:var(--bt-ink-2)}
.bt-wf-hint{margin:0;padding:10px 12px}
.bt-wf-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(128px,1fr));gap:6px;padding:8px}
.bt-wf-node{display:flex;flex-direction:column;gap:2px;min-width:0;padding:7px 9px;border:.5px solid var(--bt-line);border-left:3px solid var(--bt-line-2);border-radius:10px;background:var(--bt-card)}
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
.bt-wf-gate{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-bottom:.5px solid var(--bt-line)}
.bt-wf-gate:last-child{border-bottom:0}
.bt-wf-gate-head{display:flex;align-items:center;gap:8px;min-width:0}
.bt-wf-gate-id{font-size:12px;color:var(--bt-ink)}
.bt-wf-ask{display:flex;flex-direction:column;gap:1px;min-width:0}
.bt-wf-ask-q{font-size:12.5px;color:var(--bt-ink);line-height:18px}
.bt-wf-ask-no{font-size:11.5px;color:var(--bt-ink-3);line-height:16px}
.bt-wf-tags{display:flex;flex-wrap:wrap;align-items:center;gap:5px}
.bt-wf-self-item{font-size:11.5px;color:var(--bt-ink-2)}
.bt-wf-seat{display:flex;flex-direction:column;gap:3px;padding:9px 12px;border-bottom:.5px solid var(--bt-line)}
.bt-wf-seat:last-child{border-bottom:0}
.bt-wf-seat-head{display:flex;align-items:center;gap:8px;min-width:0}
.bt-wf-seat-text{font-size:12px;line-height:17px;color:var(--bt-ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-wf-empty{display:flex;flex-direction:column;align-items:flex-start;gap:4px;padding:16px 14px}
.bt-wf-empty p{margin:0;font-size:13px;color:var(--bt-ink)}
@media (max-width:860px){.bt-wf{grid-template-columns:minmax(0,1fr)}}
`
