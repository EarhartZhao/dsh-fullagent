// The panel view model. Pure: it reads a snapshot and returns what a person needs on
// the first screen. No files, no clock (`now` is injected), no I/O — the same input
// always makes the same panel, which is what lets the model be asserted.
import { blockedGroupOf } from './quota.js'
import { ancestorsOf, descendantsOf } from './graph.js'

export const PANEL_GROUPS = Object.freeze(['human', 'failed', 'upstream', 'quota', 'stalled'])
const GROUP_TITLE = Object.freeze({
  human: '等你处理',
  failed: '失败待处置',
  upstream: '上游卡住',
  quota: '配额排队',
  stalled: '超时无进展',
})
const GROUP_TONE = Object.freeze({
  human: 'red',
  failed: 'red',
  upstream: 'yellow',
  quota: 'yellow',
  stalled: 'yellow',
})
const RED_REASONS = new Set(['human_gate', 'human_decision', 'failed'])
const YELLOW_REASONS = new Set(['blocked_external', 'quota', 'stalled'])

const nodesOf = state => (state.nodeOrder ?? []).map(id => state.nodes?.[id]).filter(Boolean)

// A gate waiting for the user is a human block even though its node is 'active' with
// blockedReason 'running': the gate being open is the reason nothing moves.
// `stalled` is the adapter's live observation that an active node's task stopped making
// progress; it is not in the journal (the host task state is not the engine's fact),
// so it arrives as an overlay instead of a blockedReason the fold would have written.
function reasonOf(state, node, stalled) {
  if (node.status === 'passed') return undefined
  if (node.kind === 'gate') {
    const gate = state.gates?.[node.id]
    if (gate?.state === 'open') {
      // Open is only "waiting for the user" when a decision would be accepted. A gate
      // whose own upstream went stale is blocked by that upstream, not by the person.
      const signable = node.status === 'active'
        || (node.status === 'stale' && (node.needs ?? []).every(need => state.nodes?.[need]?.status === 'passed'))
      return signable ? 'human_gate' : 'upstream'
    }
    if (gate?.state === 'signed') return undefined
  }
  if (node.status === 'active' && stalled?.get?.(node.id) !== undefined) return 'stalled'
  const reason = node.blockedReason ?? null
  if (reason === null || reason === 'running') return undefined
  return reason
}

// When the wait started, from that node's own record. A snapshot that carries no moment
// for the node returns null: the panel says "unknown", it never borrows the run's
// updatedAt or the current time, because a made-up wait would reorder the screen.
function blockedAtOf(state, node, stalled) {
  const since = node.status === 'active' ? stalled?.get?.(node.id) : undefined
  if (since !== undefined) return since
  const gate = node.kind === 'gate' ? state.gates?.[node.id] : undefined
  return node.blockedAt
    ?? gate?.openedAt
    ?? node.lastRejected?.at
    ?? node.activatedAt
    ?? state.startedAt
    ?? null
}

// A waiting node with no known start sorts after every node with a known one.
const weightOf = item => (item.waitingMs === null ? -1 : item.waitingMs * (1 + item.downstream))

// Ratio in [0, 1] or null. A number outside [0, 1] is an absolute count, not a ratio,
// and is refused rather than guessed at same as a missing budget.
export function budgetRatioOf(state) {
  const raw = state.budget ?? state.quota?.budget ?? state.pipeline?.budget
  if (raw === undefined || raw === null) return null
  if (typeof raw === 'number') return raw >= 0 && raw <= 1 ? raw : null
  if (typeof raw !== 'object') return null
  const direct = raw.ratio ?? raw.usedRatio ?? raw.usage
  if (typeof direct === 'number') return Math.min(1, Math.max(0, direct))
  const used = raw.used ?? raw.tokensUsed ?? raw.spent
  const limit = raw.limit ?? raw.tokenLimit ?? raw.total
  if (typeof used === 'number' && typeof limit === 'number' && limit > 0) {
    return Math.min(1, Math.max(0, used / limit))
  }
  return null
}

function compareItems(a, b) {
  const weight = weightOf(b) - weightOf(a)
  if (weight !== 0) return weight
  return a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0
}

// The ancestor a chain of upstream blocks really comes from: the topmost ancestor that
// has not passed yet and still has something below it. An active or stale ancestor
// counts — after a gate rejection the blamed node is running again, and folding each
// downstream node onto itself would hide the one line a person needs.
function rootCauseOf(state, node, byId, staticNodes) {
  const seen = new Set()
  const queue = [...(node.needs ?? [])]
  const candidates = new Set()
  while (queue.length > 0) {
    const id = queue.shift()
    if (seen.has(id)) continue
    seen.add(id)
    const candidate = byId.get(id)
    if (candidate === undefined) continue
    if (candidate.status !== 'passed' && descendantsOf(staticNodes, id).length > 0) candidates.add(id)
    queue.push(...(candidate.needs ?? []))
  }
  if (candidates.size === 0) return node.id
  // A candidate below another candidate is a consequence, not a root: keep only the
  // topmost ones, then prefer the widest blast radius (ties by node id).
  const topmost = [...candidates].filter(id => {
    const above = ancestorsOf(staticNodes, id)
    return ![...candidates].some(other => other !== id && above.has(other))
  })
  const pool = topmost.length > 0 ? topmost : [...candidates]
  pool.sort((a, b) => (descendantsOf(staticNodes, b).length - descendantsOf(staticNodes, a).length) || (a < b ? -1 : a > b ? 1 : 0))
  return pool[0]
}

export function panel(state = {}, { now, stalled } = {}) {
  const nodes = nodesOf(state)
  const byId = new Map(nodes.map(node => [node.id, node]))
  const staticNodes = state.pipeline?.nodes ?? []
  const clock = Number.isFinite(now) ? now : (state.updatedAt ?? state.startedAt ?? 0)
  const downstreamCount = id => descendantsOf(staticNodes, id).length

  // A run that has ended cannot be running or queueing for a slot. The per-run counter
  // and the quota-group items keep whatever the journal last said, so repeating them
  // would claim work inside a run that will never start it. Paused is not ended: its
  // tasks are still alive, so it keeps reporting what it has.
  const ended = state.status === 'completed' || state.status === 'failed'

  const items = []
  for (const node of nodes) {
    const reason = reasonOf(state, node, stalled)
    if (reason === undefined) continue
    const group = blockedGroupOf(reason)
    if (group === null) continue
    if (ended && group === 'quota') continue
    const at = blockedAtOf(state, node, stalled)
    items.push({
      nodeId: node.id,
      reason,
      group,
      waitingMs: at === null ? null : Math.max(0, clock - at),
      downstream: downstreamCount(node.id),
      at,
    })
  }

  // All five groups are present as fixed slots (an empty one is a shell with count 0)
  // so the panel layout never shifts; an empty slot is gray, never a false alarm.
  const groups = PANEL_GROUPS.map(id => {
    const sorted = items.filter(item => item.group === id).sort(compareItems)
    return {
      id,
      title: GROUP_TITLE[id],
      count: sorted.length,
      tone: sorted.length > 0 ? GROUP_TONE[id] : 'gray',
      items: sorted.map(item => ({ nodeId: item.nodeId, reason: item.reason, waitingMs: item.waitingMs, downstream: item.downstream, at: item.at })),
    }
  })

  const countOf = id => groups.find(group => group.id === id)?.count ?? 0
  const human = countOf('human')
  const blocked = countOf('failed') + countOf('upstream') + countOf('stalled')
  const quota = countOf('quota')
  const running = ended ? 0 : Number(state.quota?.running ?? 0)
  const budget = budgetRatioOf(state)
  // Sub-agents waiting for a host seat are not nodes: their task sits in the journal as
  // queued while the node it belongs to keeps running. Counting them here keeps the node
  // out of the quota group (it is not blocked) without hiding the wait.
  const workers = ended
    ? 0
    : Object.values(state.tasks ?? {}).filter(task => (task.parentTaskId ?? null) !== null && task.blockedReason === 'quota').length
  // Blocked because a person stopped it, which is a different thing from the agent
  // reporting a block: both wait for a person, but only one of them was that person's call.
  const interrupted = ended
    ? 0
    : nodes.filter(node => node.status === 'blocked' && node.interrupted !== null && node.interrupted !== undefined).length

  const parts = []
  if (human > 0) parts.push(`等你处理 ${human}`)
  if (blocked > 0) parts.push(`卡住 ${blocked}`)
  if (quota > 0) parts.push(`配额排队 ${quota}`)
  if (workers > 0) parts.push(`子agent排队 ${workers}`)
  if (interrupted > 0) parts.push(`人打断 ${interrupted}`)
  if (running > 0) parts.push(`在跑 ${running}`)
  if (budget !== null) parts.push(`预算 ${Math.round(budget * 100)}%`)
  const line = parts.length === 0 ? '没有进行中的节点' : parts.join(' · ')

  const upstreamItems = items.filter(item => item.group === 'upstream').sort(compareItems)
  const byRoot = new Map()
  for (const item of upstreamItems) {
    const node = byId.get(item.nodeId)
    const root = node === undefined ? item.nodeId : rootCauseOf(state, node, byId, staticNodes)
    if (!byRoot.has(root)) byRoot.set(root, [])
    byRoot.get(root).push(item.nodeId)
  }
  const folds = [...byRoot.entries()]
    .map(([root, ids]) => ({ root, blockedCount: ids.length, items: ids }))
    .sort((a, b) => (b.blockedCount - a.blockedCount) || (a.root < b.root ? -1 : a.root > b.root ? 1 : 0))

  const tone = items.some(item => RED_REASONS.has(item.reason))
    ? 'red'
    : items.some(item => YELLOW_REASONS.has(item.reason)) ? 'yellow' : 'gray'

  return {
    head: { human, blocked, quota, running, budget, workers, interrupted },
    line,
    tone,
    groups,
    folds,
  }
}

// ---- the host-level overview (M4 §5) -------------------------------------------
// `panel()` above stays the single-run projection: one node's five groups, one run's
// line. A host runs several rooms at once, and a person needs one row per run before
// opening any of them, so this is a separate aggregation over those panels — it reads
// them and never changes what they mean.
export const RUN_STATUS_TEXT = Object.freeze({
  created: '还没开始',
  running: '进行中',
  paused: '已暂停',
  completed: '已完成',
  failed: '已失败',
})

// The run a person can act on comes first: most questions waiting, then most blocked,
// then most running. Room id breaks ties, so the order is stable between reads.
function compareRuns(a, b) {
  if (b.human !== a.human) return b.human - a.human
  if (b.blocked !== a.blocked) return b.blocked - a.blocked
  if (b.running !== a.running) return b.running - a.running
  return a.roomId < b.roomId ? -1 : a.roomId > b.roomId ? 1 : 0
}

// `runs` is one entry per live run: { roomId, runId, pipeline, status, nodes?, driven?,
// open?, taskLine?, ownerBot?, queued?, queuePosition?, panel } where `panel` is what
// `panel(state, { now })` returned, `driven` says this process drives the run, `open`
// counts its unanswered questions, `taskLine`/`ownerBot` name the task line and the main
// agent that built it (P1), and `queued`/`queuePosition` say the line is waiting for a host
// line slot and where it stands. `nodes` is the
// run's node count (the adapter's view has it; `panel()` only counts blocked nodes), so it
// is taken from the entry and falls back to a panel that carries `progress.total` itself.
// Every count is copied from that run, never summed across runs.
//
// The rows keep every run; the text lists only what needs looking at and folds the rest,
// so a host that has been used for months still answers in one screen.
export function runsPanel(runs = []) {
  const rows = (Array.isArray(runs) ? runs : [])
    .filter(entry => entry !== null && typeof entry === 'object' && entry.panel !== undefined && entry.panel !== null)
    .map((entry) => {
      const single = entry.panel
      const head = single.head ?? {}
      const status = String(entry.status ?? 'created')
      const nodes = Number.isFinite(entry.nodes)
        ? entry.nodes
        : (Number.isFinite(single.progress?.total) ? single.progress.total : null)
      return {
        roomId: String(entry.roomId ?? ''),
        runId: entry.runId ?? null,
        pipeline: entry.pipeline ?? null,
        status,
        nodes,
        running: head.running ?? 0,
        blocked: head.blocked ?? 0,
        human: head.human ?? 0,
        // Unanswered questions in any state, and whether this process drives the run.
        // The rows keep both: the fold below only decides what is drawn.
        open: Number.isFinite(entry.open) ? entry.open : (head.human ?? 0),
        driven: entry.driven === true,
        budget: typeof head.budget === 'number' ? head.budget : null,
        // Sub-agents of this run waiting for a host seat. Copied like every other count.
        workers: Number.isFinite(head.workers) ? head.workers : 0,
        interrupted: Number.isFinite(head.interrupted) ? head.interrupted : 0,
        // Two names, one meaning each: `taskLine` is the task line id (P1: one run = one
        // line) and is null when the caller has no host to tell it; `panelLine` is that
        // run's panel sentence, which the text below reads. A single field for both made
        // every reader guess which one it got.
        taskLine: typeof entry.taskLine === 'string' && entry.taskLine !== '' ? entry.taskLine : null,
        panelLine: typeof single.line === 'string' ? single.line : '',
        ownerBot: entry.ownerBot ?? null,
        // A line waiting for a host line slot, and its place in that queue. Its nodes are
        // pending, so nothing here may draw it as work in progress.
        queued: entry.queued === true,
        queuePosition: Number.isFinite(entry.queuePosition) ? entry.queuePosition : null,
        tone: single.tone ?? 'gray',
      }
    })
    .sort(compareRuns)

  if (rows.length === 0) {
    return { empty: true, headline: '没有进行中的 run', rows: [], text: '没有进行中的 run' }
  }
  // What a person has to look at now: a run that is running, one with a question still
  // open in any state, or one with a blocked node. Everything else — finished, failed,
  // and a run only this host's disk remembers — is one count at the end, so a machine
  // that has been used for months still answers in one screen. The rows keep every run;
  // only the text is folded.
  const listed = rows.filter(row => row.status === 'running' || row.open > 0 || row.blocked > 0)
  const folded = rows.length - listed.length
  const lines = listed.map((row) => {
    const label = row.roomId === '' ? (row.runId ?? 'run') : row.roomId
    // A line waiting for a host line slot has no node running: saying "进行中" would claim
    // work that is not happening. It gets its own status, with its place in the queue.
    const status = row.queued
      ? (row.queuePosition === null ? '任务线排队' : `任务线排队（第 ${row.queuePosition} 位）`)
      : row.status === 'running' && row.driven === false
        // A run recovered from its journal is not being driven by this process: saying
        // "进行中" alone would read as if it were working right now.
        ? `${RUN_STATUS_TEXT.running}（本进程未驱动）`
        : (RUN_STATUS_TEXT[row.status] ?? row.status)
    // A question the run's own line does not already show. The panel only counts the
    // questions on nodes still in play, so a budget question on a node that already
    // passed is invisible there and must still be visible here — once, not twice.
    const waiting = row.open > 0 && !/等你处理/.test(row.panelLine) ? ` · 待答复 ${row.open}` : ''
    return `${label}：${status}${row.panelLine === '' ? '' : ` · ${row.panelLine}`}${waiting}`
  })
  if (folded > 0) lines.push(`另有 ${folded} 个已结束或未驱动的 run`)
  const text = lines.join('\n')
  const totalOf = key => rows.reduce((sum, row) => sum + (Number.isFinite(row[key]) ? row[key] : 0), 0)
  const budgets = rows.map(row => row.budget).filter(value => typeof value === 'number')
  const parts = [`${rows.length} 个 run`]
  if (totalOf('human') > 0) parts.push(`等你处理 ${totalOf('human')}`)
  if (totalOf('blocked') > 0) parts.push(`卡住 ${totalOf('blocked')}`)
  const queuedCount = rows.filter(row => row.queued).length
  if (queuedCount > 0) parts.push(`任务线排队 ${queuedCount}`)
  if (totalOf('workers') > 0) parts.push(`子agent排队 ${totalOf('workers')}`)
  if (totalOf('running') > 0) parts.push(`在跑 ${totalOf('running')}`)
  if (budgets.length > 0) parts.push(`预算 ${Math.round(Math.max(...budgets) * 100)}%`)
  return { empty: false, headline: parts.join(' · '), rows, text }
}
