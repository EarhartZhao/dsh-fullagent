// The room's own line, one row above the composer: a compact strip that says what this
// task line is doing and opens the full workflow page with this line selected. It is a
// projection of the same roster the page reads — `lineProgress` decides the words and the
// numbers — and it is read-only: the actions live on the page.
import { createElement as h } from 'react'
import { t } from './i18n.js'
import { lineProgress } from './workflow-lines.js'

export function LineStrip({ sessionId, useRoster, actions }) {
  const roster = useRoster(value => value)
  const room = roster?.roomsById?.[sessionId]
  if (room === undefined) return null
  const row = (roster.engineRuns ?? []).find(item => item?.roomId === room.id)
  const info = lineProgress({ row, room })
  // A room with no engine, or an engine that never started a run, has no line to show.
  if (info === null) return null
  const label = [info.state, ...info.parts].filter(part => part !== '').join(' · ')
  return h('button', {
    type: 'button',
    className: 'bt-wf-strip',
    'data-tone': info.tone ?? undefined,
    'data-state': info.status,
    title: t('See the full workflow'),
    'aria-label': label,
    onClick: () => actions.openSettings('workflows', room.id),
  },
  h('span', { className: 'bt-wf-strip-dot', 'data-tone': info.tone ?? undefined, 'aria-hidden': true }),
  h('span', { className: 'bt-wf-strip-state' }, info.state),
  info.parts.length === 0
    ? null
    : h('span', { className: 'bt-wf-strip-parts' }, info.parts.map((part, at) => h('span', { key: `${at}:${part}` }, part))))
}

export const LINE_STRIP_CSS = `
/* The dock wrapper also holds DSH's context meter, so it stays hidden until one of our
   entries is in it; the strip is one of them now. */
[data-composer-dock]:has(.bt-wf-strip){display:flex!important;flex-direction:column;align-items:center;width:100%;max-width:var(--dsh-composer-card-max-width,748px)}
.bt-wf-strip{box-sizing:border-box;display:flex;align-items:center;gap:7px;width:100%;max-width:var(--dsh-composer-card-max-width,748px);height:26px;margin:2px auto 6px;padding:0 10px;border:.5px solid var(--bt-line);border-radius:999px;background:var(--bt-card);color:var(--bt-ink-3);font-family:inherit;font-size:11.5px;line-height:16px;text-align:left;cursor:pointer;overflow:hidden;transition:background-color .12s ease}
.bt-wf-strip:hover{background:var(--bt-hover)}
.bt-wf-strip:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-wf-strip-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--bt-ink-3)}
.bt-wf-strip-dot[data-tone=ok]{background:var(--bt-green)}
.bt-wf-strip-dot[data-tone=warn]{background:var(--bt-warn)}
.bt-wf-strip-dot[data-tone=bad]{background:var(--bt-danger)}
.bt-wf-strip-state{flex:none;font-weight:560;color:var(--bt-ink-2);white-space:nowrap}
.bt-wf-strip[data-tone=ok] .bt-wf-strip-state{color:var(--bt-green)}
.bt-wf-strip[data-tone=warn] .bt-wf-strip-state{color:var(--bt-warn)}
.bt-wf-strip[data-tone=bad] .bt-wf-strip-state{color:var(--bt-danger)}
.bt-wf-strip-parts{display:flex;flex:1;gap:8px;min-width:0;overflow:hidden;white-space:nowrap}
.bt-wf-strip-parts>span{flex:none;overflow:hidden;text-overflow:ellipsis}
`
