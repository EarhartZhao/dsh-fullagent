// Run state machine. Pure functions only: the adapter owns the journal, the clock and
// the sessions. Every action takes a snapshot and returns the events that follow from
// it; `snapshot(events)` replays the same log to the same state.
import { EVENT, event, fail, result } from './events.js'
import { DEFAULT_SAMPLE_SIZE, descendantsOf, parse } from './graph.js'
import { BLOCKED_REASONS, checkActivation, quotaOf } from './quota.js'
import { changeArtifact, staleEvents } from './gates.js'

export { parse } from './graph.js'
export { sign, changeArtifact, registerArtifact, verifyBindings, selfReviewUnder } from './gates.js'
export { peer, closePeer, refusePeer } from './dialog.js'
export { BLOCKED_REASONS, blockedGroupOf, checkDepth } from './quota.js'

const TASK_ACTIVE = new Set(['queued', 'working', 'reported', 'blocked', 'lost'])
const NODE_OPEN = new Set(['pending', 'stale', 'changes_requested'])
const REPORT_KINDS = new Set(['ready', 'blocked', 'failed', 'handback', 'attention'])

export function emptyState() {
  return {
    runId: null,
    // A run is one task line: a main agent built it and supervises it. Both are optional
    // in `run.started`, so a journal written before P1 reads as `line = runId` and no
    // owner at all instead of failing.
    line: null,
    ownerBot: null,
    pipeline: null,
    policyVersion: null,
    status: 'created',
    seq: 0,
    nodes: {},
    nodeOrder: [],
    tasks: {},
    pairs: {},
    roots: {},
    inbox: {},
    escalations: [],
    artifacts: {},
    gates: {},
    attention: {},
    quota: { running: 0 },
    seen: {},
    recovered: null,
  }
}

const now = input => (input?.at === undefined ? undefined : input.at)

function emitAll(state) {
  let seq = state.seq
  return (kind, payload = {}) => ({ ...event(kind, payload), seq: ++seq })
}

function decrementRunning(state) {
  state.quota.running = Math.max(0, (state.quota.running ?? 0) - 1)
  for (const node of Object.values(state.nodes)) {
    if (node.blockedReason === 'quota') node.blockedReason = null
  }
}

function taskStatusOf(kind) {
  return kind === 'failed' ? 'failed'
    : kind === 'blocked' ? 'blocked'
      : kind === 'handback' ? 'handback'
        : kind === 'attention' ? 'blocked'
          : 'reported'
}

// The single event-sourcing fold. Every field the panel or the scheduler reads is
// derived here from event payloads; nothing is read from the wall clock or a session.
export function apply(state, entry) {
  if (entry === undefined || entry === null) return state
  state.seq = Math.max(state.seq, Number.isInteger(entry.seq) ? entry.seq : state.seq + 1)
  if (entry.id !== undefined) state.seen[entry.id] = true
  const at = entry.at
  if (at !== undefined) state.updatedAt = at

  switch (entry.kind) {
    case EVENT.RUN_STARTED: {
      const pipeline = entry.pipeline
      state.runId = entry.runId
      // A line is a run, so an event without the field (every run written before P1)
      // means "this run is its own line" instead of an invalid state.
      state.line = entry.line ?? entry.runId ?? null
      state.ownerBot = entry.ownerBot ?? null
      state.pipeline = pipeline
      state.policyVersion = entry.policyVersion ?? pipeline?.policyVersion ?? null
      if (entry.brief !== undefined) state.brief = entry.brief
      state.status = 'running'
      state.startedAt = at
      state.nodeOrder = pipeline?.nodes?.map(node => node.id) ?? []
      for (const node of pipeline?.nodes ?? []) {
        state.nodes[node.id] = {
          id: node.id,
          kind: node.kind,
          owner: node.owner,
          mode: node.mode,
          sandbox: node.sandbox ?? null,
          needs: [...node.needs],
          outputs: [...node.outputs],
          dod: node.dod,
          checklist: [...node.checklist],
          // Self-review is decided at runtime from "who wrote what", so the reviewed node
          // has to be on the snapshot, not only in the frozen definition.
          ...(node.reviewOf === undefined ? {} : { reviewOf: node.reviewOf }),
          status: 'pending',
          blockedReason: null,
          attempt: 0,
          taskId: null,
          artifacts: [],
          rejected: 0,
        }
        if (node.kind === 'gate') {
          state.gates[node.id] = {
            id: node.id,
            state: 'closed',
            approver: 'human',
            ask: node.ask ?? [],
            binds: node.binds ?? [],
            rejectTargets: node.rejectTargets ?? [],
            decision: null,
            baseline: [],
          }
        }
      }
      break
    }
    case EVENT.RUN_PAUSED:
      state.status = 'paused'
      break
    case EVENT.RUN_RESUMED:
      state.status = 'running'
      break
    case EVENT.RUN_COMPLETED:
      state.status = 'completed'
      state.endedAt = at
      state.summary = entry.summary ?? null
      break
    case EVENT.RUN_FAILED:
      state.status = 'failed'
      state.endedAt = at
      state.failure = entry.reason ?? null
      break
    case EVENT.NODE_ACTIVATED: {
      const node = state.nodes[entry.nodeId]
      if (node === undefined) break
      node.status = 'active'
      node.blockedReason = 'running'
      // A fresh attempt is not waiting any more; the panel measures from here.
      delete node.blockedAt
      node.attempt = entry.attempt ?? (node.attempt ?? 0) + 1
      if (entry.taskId !== undefined) node.taskId = entry.taskId
      if (node.kind !== 'gate') state.quota.running = (state.quota.running ?? 0) + 1
      break
    }
    case EVENT.TASK_SPAWNED: {
      const parent = entry.parentTaskId === undefined || entry.parentTaskId === null ? undefined : state.tasks[entry.parentTaskId]
      state.tasks[entry.taskId] = {
        id: entry.taskId,
        nodeId: entry.nodeId,
        owner: entry.owner,
        status: 'queued',
        stage: 'idle',
        generation: 0,
        workers: { active: 0, limit: entry.workersLimit ?? quotaOf(state).workersPerTask },
        mandate: entry.mandate ?? null,
        depth: entry.depth ?? 1,
        mode: entry.mode ?? 'worker',
        parentTaskId: entry.parentTaskId ?? null,
        ...(entry.title === undefined ? {} : { title: entry.title }),
        ...(entry.brief === undefined ? {} : { brief: entry.brief }),
        dialogs: 0,
        startedAt: at,
      }
      // A worker occupies its parent's slot from spawn until its terminal report
      // (queued/working/lost count; any report releases it).
      if (parent !== undefined) parent.workers.active = (parent.workers.active ?? 0) + 1
      state.inbox[entry.taskId] ??= []
      break
    }
    case EVENT.TASK_REPORTED: {
      const task = state.tasks[entry.taskId]
      if (task !== undefined) {
        task.status = taskStatusOf(entry.reportKind)
        task.stage = entry.reportKind === 'ready' ? 'reported' : entry.reportKind === 'attention' ? 'waiting_decision' : 'blocked'
        task.report = {
          kind: entry.reportKind,
          evidence: entry.evidence ?? null,
          artifacts: entry.artifacts ?? [],
          review: entry.review ?? null,
          checks: entry.checks ?? [],
          forbidden: entry.forbidden ?? [],
          attention: entry.attention ?? null,
        }
        task.updatedAt = at
        // "Someone stopped it" is not the same fact as "it gave up": keep it on the task
        // so the panel, the view and an audit can tell them apart afterwards.
        if (entry.evidence?.interruptedBy === 'human') {
          task.interrupted = { by: 'human', at: entry.evidence.at ?? at ?? null }
        }
        if (entry.reportKind === 'failed') task.error = entry.evidence ?? entry.reason ?? 'failed'
        // A worker's report is a fact about the worker, never about the node: the node
        // only moves on its own task's report. The slot is free once it has reported.
        if (task.parentTaskId !== null && task.parentTaskId !== undefined) {
          const parent = state.tasks[task.parentTaskId]
          if (parent !== undefined) parent.workers.active = Math.max(0, (parent.workers.active ?? 0) - 1)
        }
        const reportedNode = task.parentTaskId !== null && task.parentTaskId !== undefined ? undefined : state.nodes[task.nodeId]
        if (reportedNode !== undefined) {
          if (entry.selfReview !== undefined && entry.selfReview !== null) reportedNode.selfReview = entry.selfReview
          if (entry.evidence?.interruptedBy === 'human') {
            reportedNode.interrupted = { by: 'human', at: entry.evidence.at ?? at ?? null }
          }
          if (entry.reportKind === 'blocked') reportedNode.blockedReason = entry.blockedReason ?? 'blocked_external'
          if (entry.reportKind === 'failed') reportedNode.blockedReason = 'failed'
          if (entry.reportKind === 'handback') reportedNode.blockedReason = 'upstream'
          if (entry.reportKind === 'failed' || entry.reportKind === 'blocked') {
            reportedNode.status = 'blocked'
            if (at !== undefined) reportedNode.blockedAt = at
          }
        }
      }
      break
    }
    case EVENT.NODE_COMPLETED: {
      const node = state.nodes[entry.nodeId]
      if (node !== undefined) {
        node.status = 'passed'
        node.blockedReason = null
        delete node.blockedAt
        node.completedAt = at
        node.evidence = entry.evidence ?? null
      }
      const task = entry.taskId === undefined ? undefined : state.tasks[entry.taskId]
      if (task !== undefined) task.status = 'done'
      // A recheck closes a node whose failed report already released its slot; a
      // second release would undercount the global gate.
      if (node !== undefined && node.kind !== 'gate' && entry.release !== false) decrementRunning(state)
      break
    }
    case EVENT.NODE_REJECTED: {
      const node = state.nodes[entry.nodeId]
      if (node === undefined) break
      node.rejected = (node.rejected ?? 0) + 1
      node.lastRejected = { attempted: entry.attempted ?? null, reason: entry.reason ?? null, at, code: entry.code ?? null }
      if (entry.status !== undefined) node.status = entry.status
      if (entry.blockedReason !== undefined) node.blockedReason = entry.blockedReason
      if ((entry.status === 'blocked' || entry.blockedReason !== undefined) && at !== undefined) node.blockedAt = at
      if (entry.release === true) decrementRunning(state)
      if (entry.reason === 'review-failed' && entry.taskId !== undefined) {
        const failedTask = state.tasks[entry.taskId]
        if (failedTask !== undefined) failedTask.status = 'failed'
      }
      break
    }
    case EVENT.NODE_STALE: {
      const node = state.nodes[entry.nodeId]
      if (node === undefined) break
      node.status = 'stale'
      node.blockedReason = 'upstream'
      node.staleReason = entry.reason ?? null
      // Only the node the user reopened records the request; descendants just went
      // stale because of it. The next dispatch reads this to say why it is redone.
      if (entry.reason === 'rework requested' && entry.nodeId === entry.target) {
        node.lastRework = { note: entry.note ?? '', attempt: node.attempt ?? 0, at }
      }
      if (at !== undefined) node.blockedAt = at
      if (node.kind === 'gate') {
        const gate = state.gates[entry.nodeId]
        if (gate !== undefined) {
          gate.decision = null
          // Only the gate whose own signature stopped covering its files may be
          // signed again. A downstream gate that merely went stale still waits for
          // its upstream, so it must not present itself as open for a decision.
          if (entry.target === undefined || entry.target === entry.nodeId) {
            gate.state = 'open'
          } else {
            gate.state = 'closed'
            gate.openedAt = null
          }
        }
      }
      const task = node.taskId === undefined ? undefined : state.tasks[node.taskId]
      if (task !== undefined && TASK_ACTIVE.has(task.status)) {
        decrementRunning(state)
        task.status = 'stale'
      }
      break
    }
    case EVENT.TASK_LOST: {
      const task = state.tasks[entry.taskId]
      if (task !== undefined) {
        if (TASK_ACTIVE.has(task.status)) decrementRunning(state)
        task.status = 'lost'
        task.stage = 'blocked'
        task.lostReason = entry.reason ?? 'session lost'
        // A lost worker keeps its slot: it is waiting for its rebuild, and releasing
        // it here would let the manager over-spawn before that rebuild takes it back.
      }
      const node = task === undefined ? undefined : state.nodes[task.nodeId]
      if (node !== undefined) {
        node.blockedReason = 'failed'
        if (at !== undefined) node.blockedAt = at
      }
      break
    }
    case EVENT.TASK_REBUILT: {
      const task = state.tasks[entry.taskId]
      if (task !== undefined) {
        task.status = 'queued'
        task.stage = 'idle'
        task.generation = entry.generation ?? (task.generation ?? 0) + 1
        task.rebuiltFromSeq = entry.fromSeq
        delete task.lostReason
        state.quota.running = (state.quota.running ?? 0) + 1
        // The slot was never released on TASK_LOST, so the rebuild must not take it
        // again either: the pair cancels out and the count stays exact.
      }
      break
    }
    case EVENT.ARTIFACT_REGISTERED:
    case EVENT.ARTIFACT_CHANGED: {
      const record = { path: entry.path, sha256: entry.sha256, nodeId: entry.nodeId }
      state.artifacts[entry.path] = record
      const node = state.nodes[entry.nodeId]
      if (node !== undefined) {
        node.artifacts = node.artifacts.filter(item => item.path !== entry.path)
        node.artifacts.push(record)
      }
      break
    }
    case EVENT.GATE_OPENED: {
      const gate = state.gates[entry.gateId]
      if (gate !== undefined) {
        gate.state = 'open'
        gate.openedAt = at
        gate.baseline = entry.baseline ?? []
        gate.decision = null
        const opened = state.nodes[entry.gateId]
        if (opened !== undefined && at !== undefined) opened.blockedAt = at
      }
      break
    }
    case EVENT.GATE_SIGNED: {
      const gate = state.gates[entry.gateId]
      if (gate !== undefined) {
        gate.state = 'signed'
        gate.decision = { by: entry.by ?? 'human', at, note: entry.note ?? null, bound: entry.bound ?? [], selfReview: entry.selfReview ?? [] }
      }
      break
    }
    case EVENT.GATE_REJECTED: {
      const gate = state.gates[entry.gateId]
      if (gate !== undefined) {
        gate.state = 'rejected'
        gate.decision = { target: entry.target, reasonCode: entry.reasonCode, note: entry.note ?? '', at }
      }
      // The blamed node keeps the decision that sent it back, so its next dispatch
      // can say what a person found wrong instead of repeating the same work blind.
      // `lastRejected` stays reserved for an illegal task report.
      const target = entry.target === undefined ? undefined : state.nodes[entry.target]
      if (target !== undefined) {
        target.lastRejection = {
          gateId: entry.gateId,
          target: entry.target,
          reasonCode: entry.reasonCode ?? null,
          note: entry.note ?? '',
          attempt: target.attempt ?? 0,
          at,
        }
      }
      break
    }
    case EVENT.GATE_REOPENED: {
      const gate = state.gates[entry.gateId]
      if (gate !== undefined) {
        gate.state = 'open'
        gate.decision = null
        gate.lastReopenedReason = entry.reason ?? null
      }
      break
    }
    case EVENT.PEER_MESSAGE: {
      const key = [entry.from, entry.to].sort().join('|')
      state.pairs[key] = (state.pairs[key] ?? 0) + 1
      const root = (state.roots[entry.rootId] ??= { rootId: entry.rootId, origin: entry.from, messages: 0, edges: [], chain: [], hop: 0, rejected: 0 })
      root.messages += 1
      root.hop = Math.max(root.hop, entry.hop ?? entry.path?.length ?? 1)
      for (const id of entry.path ?? []) if (!root.chain.includes(id)) root.chain.push(id)
      const edge = `${entry.from}>${entry.to}`
      if (!root.edges.includes(edge)) root.edges.push(edge)
      const task = state.tasks[entry.from]
      if (task !== undefined) task.dialogs = (task.dialogs ?? 0) + 1
      break
    }
    case EVENT.PEER_REJECTED: {
      const root = (state.roots[entry.rootId] ??= { rootId: entry.rootId, origin: entry.from, messages: 0, edges: [], chain: [], hop: 0, rejected: 0 })
      root.rejected = (root.rejected ?? 0) + 1
      if (!state.escalations.some(item => item.rootId === entry.rootId)) {
        const task = state.tasks[entry.from]
        state.escalations.push({
          taskId: entry.from,
          owner: task?.owner ?? null,
          role: task?.owner ?? null,
          rootId: entry.rootId,
          reason: entry.reason,
          // The other end of the exchange: a refusal concerns both role agents, and
          // recording it here keeps one escalation entry per chain.
          to: entry.to ?? null,
          toOwner: state.tasks[entry.to]?.owner ?? null,
          at,
        })
      }
      break
    }
    case EVENT.PEER_CLOSED: {
      const root = state.roots[entry.rootId]
      if (root !== undefined) {
        root.closed = true
        root.closeReason = entry.reason ?? 'closed'
      }
      break
    }
    case EVENT.QUOTA_BLOCKED: {
      // A node waiting for a seat and a worker waiting for one are different facts. The
      // node's task keeps running while its worker queues, so marking the node here would
      // draw a running node as blocked; the wait belongs to the task.
      const task = entry.taskId === undefined || entry.taskId === null ? undefined : state.tasks?.[entry.taskId]
      if (task !== undefined) {
        task.blockedReason = 'quota'
        if (at !== undefined) task.blockedAt = at
      } else {
        const node = state.nodes[entry.nodeId]
        if (node !== undefined) {
          node.blockedReason = 'quota'
          if (at !== undefined) node.blockedAt = at
        }
      }
      state.quota.lastBlocked = { nodeId: entry.nodeId, taskId: entry.taskId ?? null, reason: entry.reason, at }
      break
    }
    case EVENT.QUOTA_RELEASED: {
      // A task's wait ends when it gets a seat (or when its seat goes back): the mark has
      // to go with it, or the panel would keep saying a running worker is queued.
      const task = entry.taskId === undefined || entry.taskId === null ? undefined : state.tasks?.[entry.taskId]
      if (task !== undefined && task.blockedReason === 'quota') {
        task.blockedReason = null
        delete task.blockedAt
      }
      state.quota.lastReleased = { nodeId: entry.nodeId ?? null, taskId: entry.taskId ?? null, at }
      break
    }
    case EVENT.ATTENTION_RAISED: {
      const id = entry.attentionId ?? `${entry.taskId}:${state.seq}`
      state.attention[id] = {
        id,
        taskId: entry.taskId,
        nodeId: entry.nodeId,
        question: entry.question,
        options: entry.options ?? [],
        reason: entry.reason ?? 'question',
        raisedAt: at,
        answered: null,
      }
      const node = state.nodes[entry.nodeId]
      if (node !== undefined) {
        node.blockedReason = 'human_decision'
        if (at !== undefined) node.blockedAt = at
      }
      break
    }
    case EVENT.ATTENTION_ANSWERED: {
      const item = state.attention[entry.attentionId]
      if (item !== undefined) {
        item.answered = entry.answer ?? ''
        item.answeredAt = at
      }
      const node = item === undefined ? undefined : state.nodes[item.nodeId]
      // Clears the wait only for a node that is still in play. A staled or blocked
      // node keeps its own reason: this answer did not put it back to running.
      if (node !== undefined && node.status === 'active') node.blockedReason = 'running'
      break
    }
    case EVENT.BUDGET_RAISED: {
      const limit = Number(entry.to)
      if (Number.isFinite(limit) && limit > 0) {
        // The raised limit is run state, so it is folded from the event: a rebuilt run
        // must not fall back to the pipeline definition's figure. The pipeline is copied
        // rather than mutated, so the logged `run.started` record keeps its own object.
        state.pipeline = {
          ...state.pipeline,
          budget: { ...state.pipeline?.budget, tokens: limit },
        }
        state.budget = { ...state.budget, limit }
      }
      break
    }
    case EVENT.USER_MESSAGE: {
      const box = (state.inbox[entry.taskId] ??= [])
      if (!box.some(message => message.id === entry.messageId)) {
        box.push({ id: entry.messageId, text: entry.text ?? '', delivered: false, at })
      }
      break
    }
    case EVENT.USER_DELIVERED: {
      const message = (state.inbox[entry.taskId] ?? []).find(item => item.id === entry.messageId)
      if (message !== undefined) message.delivered = true
      break
    }
    case EVENT.RECOVERY_TRUNCATED:
      state.recovered = { truncated: entry.bytes }
      break
    default:
      break
  }
  return state
}

export function snapshot(events = []) {
  const state = emptyState()
  for (const entry of events) apply(state, entry)
  return state
}

export const replay = snapshot

// A helper for tests and the adapter: build the next event from the snapshot's seq so a
// pure action's output is already ordered. The journal rewrites seq only if it needs to.
function nextEvent(state) {
  return emitAll(state)
}

export function start(def, options = {}) {
  if (def === null || def === undefined) fail('IllegalGraph', 'A pipeline definition is required.', {})
  const pipeline = parse(def)
  const id = typeof options.id === 'function' ? options.id() : options.id
  const runId = String(options.runId ?? id ?? `${pipeline.pipeline}-1`)
  const at = typeof options.now === 'function' ? options.now() : options.now ?? options.at
  const make = nextEvent(emptyState())
  const line = typeof options.line === 'string' && options.line !== '' ? options.line : undefined
  const ownerBot = typeof options.ownerBot === 'string' && options.ownerBot !== '' ? options.ownerBot : undefined
  const entry = make(EVENT.RUN_STARTED, {
    runId,
    pipeline,
    policyVersion: options.policyVersion ?? pipeline.policyVersion,
    ...(pipeline.brief === undefined ? {} : { brief: pipeline.brief }),
    // Only written when known: an absent field is what makes an old journal readable
    // under the same fold.
    ...(line === undefined ? {} : { line }),
    ...(ownerBot === undefined ? {} : { ownerBot }),
    ...(at === undefined ? {} : { at }),
  })
  return result([entry], { runId, pipeline })
}

// A retried report must be safe end to end, not only at the journal's append path:
// every event of one report shares the caller's id as "<id>:<n>", so a replay of the
// whole batch is a duplicate batch and writes nothing.
function tagEvents(events, id) {
  if (id === undefined || id === null || String(id).trim() === '') return events
  const base = String(id)
  events.forEach((entry, index) => { if (entry.id === undefined) entry.id = `${base}:${index}` })
  return events
}

const openAttentionOn = (state, nodeId) => Object.values(state.attention).some(item => item.nodeId === nodeId && item.answered === null)

// `includeQuota` is for the host gate: a node queued by the shared counter must be
// retried on every pump pass, because the release that frees its slot happens in another
// run. A run-local quota wait keeps the old behaviour and is retried by a release.
export function ready(state, { includeQuota = false } = {}) {
  if (state.status !== 'running') return []
  const out = []
  for (const id of state.nodeOrder) {
    const node = state.nodes[id]
    if (node === undefined || !NODE_OPEN.has(node.status)) continue
    if (!includeQuota && node.blockedReason === 'quota') continue
    if (openAttentionOn(state, id)) continue
    if (node.needs.every(need => state.nodes[need]?.status === 'passed')) out.push(id)
  }
  return out
}

// Starts one node. A gate opens its card; a work/review node gets a fresh task id.
// A quota refusal is an event, not an exception, so the pump can retry after a release.
export function activate(state, nodeId) {
  const node = state.nodes[nodeId]
  if (node === undefined) fail('IllegalTransition', `Unknown node "${nodeId}".`, { nodeId })
  if (!NODE_OPEN.has(node.status)) fail('IllegalTransition', `Node "${nodeId}" is ${node.status}; it cannot start.`, { nodeId, status: node.status })
  const waiting = node.needs.filter(need => state.nodes[need]?.status !== 'passed')
  if (waiting.length > 0) fail('IllegalTransition', `Node "${nodeId}" still needs ${waiting.join(', ')}.`, { nodeId, waiting })
  if (openAttentionOn(state, nodeId)) fail('IllegalTransition', `Node "${nodeId}" waits for a person; answer the open attention first.`, { nodeId })
  const make = nextEvent(state)
  if (node.kind !== 'gate') {
    const verdict = checkActivation(state, node)
    if (!verdict.ok) {
      const reason = verdict.reason === 'role' ? 'role-limit' : 'global-limit'
      return result([make(EVENT.QUOTA_BLOCKED, { nodeId, reason, ...verdict })], { accepted: false, blocked: true, reason: verdict.reason })
    }
  }
  const attempt = (node.attempt ?? 0) + 1
  const taskId = `${nodeId}#${attempt}`
  const events = [make(EVENT.NODE_ACTIVATED, { nodeId, attempt, ...(node.kind === 'gate' ? {} : { taskId }) })]
  if (node.kind === 'gate') {
    const gate = state.gates[nodeId]
    const baseline = (gate?.binds ?? []).map(path => ({ path, sha256: state.artifacts[path]?.sha256 ?? null }))
    events.push(make(EVENT.GATE_OPENED, {
      gateId: nodeId,
      ask: gate?.ask ?? [],
      binds: gate?.binds ?? [],
      ifRejected: (gate?.ask ?? []).map(item => item.ifRejected),
      baseline,
      at: now({}),
    }))
  } else {
    events.push(make(EVENT.TASK_SPAWNED, {
      taskId, nodeId, owner: node.owner, workersLimit: quotaOf(state).workersPerTask,
      depth: 1, mode: node.mode ?? 'worker', parentTaskId: null,
    }))
  }
  return result(events, { accepted: true, nodeId, ...(node.kind === 'gate' ? {} : { taskId }) })
}

// The host-wide gate is the one counter every run shares; a refusal queues the node the
// same way the run's own quota does, so the pump retries it and the panel groups it under
// quota. A node already queued there does not add a second event.
export function gateBlocked(state, input = {}) {
  const nodeId = String(input.nodeId ?? '')
  const node = state.nodes[nodeId]
  if (node === undefined) fail('IllegalTransition', `Unknown node "${nodeId}".`, { nodeId })
  const reason = String(input.reason ?? 'host-limit')
  // A worker waits too, but through its task id: the node keeps running and must not
  // appear in the quota group, and one wait writes one event.
  const taskId = input.taskId === undefined || input.taskId === null ? undefined : String(input.taskId)
  if (taskId === undefined) {
    if (node.blockedReason === 'quota') return result([], { accepted: false, blocked: true, reason })
  } else if (state.tasks?.[taskId]?.blockedReason === 'quota') {
    return result([], { accepted: false, blocked: true, reason })
  }
  return result([nextEvent(state)(EVENT.QUOTA_BLOCKED, {
    nodeId,
    ...(taskId === undefined ? {} : { taskId }),
    reason, running: input.running ?? null, limit: input.limit ?? null, at: now(input),
  })], { accepted: false, blocked: true, reason })
}

// The run's own limit, read from its definition. A raise rewrites that figure in the fold
// (see `budget.raised`), so one reader serves the meter, the question text and the next
// raise, and the three can never disagree.
export function limitOf(state) {
  const configured = Number(state.pipeline?.budget?.tokens ?? 0)
  return Number.isFinite(configured) && configured > 0 ? configured : 0
}

// Answering the budget question with the raise option: one step that records the answer,
// doubles the limit and puts the run back to running. Only the run's own budget question
// can take it, and only while the run is paused and the question is unanswered — so a
// repeated click cannot double the limit twice.
export const BUDGET_RAISE = 'raise the budget'

export function raiseBudget(state, input = {}) {
  const attentionId = String(input.attentionId ?? '')
  const item = state.attention[attentionId]
  if (item === undefined) fail('IllegalTransition', `Unknown attention "${attentionId}".`, { attentionId })
  if (item.answered !== null) return result([], { accepted: false, reason: 'already-answered' })
  if (item.reason !== 'budget') return result([], { accepted: false, reason: 'not-budget' })
  const answer = String(input.answer ?? '').trim()
  if (answer !== BUDGET_RAISE) return result([], { accepted: false, reason: 'not-raise' })
  const options = Array.isArray(item.options) ? item.options : []
  if (!options.includes(answer)) return result([], { accepted: false, reason: 'not-an-option' })
  if (state.status !== 'paused') return result([], { accepted: false, reason: 'not-paused' })
  const from = limitOf(state)
  if (!(from > 0)) return result([], { accepted: false, reason: 'no-limit' })
  const to = from * 2
  const at = now(input)
  const make = nextEvent(state)
  return result([
    make(EVENT.ATTENTION_ANSWERED, { attentionId, answer, at }),
    make(EVENT.BUDGET_RAISED, { attentionId, nodeId: item.nodeId ?? null, from, to, at }),
    make(EVENT.RUN_RESUMED, {}),
  ], { accepted: true, attentionId, nodeId: item.nodeId ?? null, from, to })
}

// The run's token budget ran out: pause it and ask a person in one step. Both are events
// because the engine is the only writer; the question is what puts the run in front of a
// person instead of leaving it silently stopped.
export function budgetStop(state, input = {}) {
  if (state.status !== 'running') return result([], { accepted: false, reason: 'not-running' })
  const nodeId = String(input.nodeId ?? '')
  const node = state.nodes[nodeId]
  if (node === undefined) fail('IllegalTransition', `Unknown node "${nodeId}".`, { nodeId })
  const attentionId = String(input.attentionId ?? `budget:${state.seq + 1}`)
  const options = Array.isArray(input.options) && input.options.length > 0 ? input.options : ['raise the budget', 'stop the run']
  const make = nextEvent(state)
  return result([
    make(EVENT.RUN_PAUSED, { at: now(input) }),
    make(EVENT.ATTENTION_RAISED, {
      attentionId, taskId: null, nodeId,
      question: String(input.question ?? 'The token budget is used up.'),
      options, reason: 'budget', at: now(input),
    }),
  ], { accepted: true, attentionId, nodeId })
}

// Re-run the machine gates over a blocked node's existing artifacts, with no new agent
// turn. On success it closes the node like a report; on failure it throws and writes
// nothing, so the node stays blocked with its reason.
// The shared tail of a human-forced close (recheck / harvest): judge the files on disk
// with the node's own DoD, then register them and complete the node. Throws before
// writing anything when a gate fails.
function closeByMachineGates(state, node, input, { taskId, release }) {
  const checks = normalizeChecks(input.checks ?? input.machine)
  const forbidden = normalizeForbidden(input.forbidden ?? input.forbiddenHits)
  const rawArtifacts = normalizeArtifacts(input.artifacts)
  checkMachine(state, node, checks)
  checkForbidden(state, node, forbidden)
  const artifacts = checkClosure(state, node, rawArtifacts)
  if (node.kind === 'review') checkReview(state, node, input.review ?? (Array.isArray(input.checklist) ? { checklist: input.checklist } : undefined))
  const make = nextEvent(state)
  const events = []
  for (const [path, sha256] of artifacts) {
    const previous = state.artifacts[path]
    if (previous?.sha256 === sha256) continue
    if (previous === undefined) events.push(make(EVENT.ARTIFACT_REGISTERED, { nodeId: node.id, path, sha256, at: now(input) }))
    else events.push(...changeArtifact(state, { nodeId: node.id, path, sha256, at: now(input) }))
  }
  events.push(make(EVENT.NODE_COMPLETED, {
    nodeId: node.id,
    ...(taskId === undefined ? {} : { taskId }),
    evidence: input.evidence ?? null,
    artifacts: [...artifacts].map(([path, sha256]) => ({ path, sha256 })),
    ...(release === undefined ? {} : { release }),
    at: now(input),
  }))
  return events
}

export function recheck(state, input = {}) {
  const nodeId = String(input.nodeId ?? '')
  const node = state.nodes[nodeId]
  if (node === undefined) fail('IllegalTransition', `Unknown node "${nodeId}".`, { nodeId })
  if (node.kind === 'gate') fail('IllegalTransition', `"${nodeId}" is a gate; sign or reject it instead of rechecking.`, { nodeId })
  if (node.status !== 'blocked' || node.blockedReason !== 'failed') {
    fail('IllegalTransition', `Node "${nodeId}" is ${node.status}${node.blockedReason === null ? '' : ` (${node.blockedReason})`}; recheck only applies to a node blocked by a failed DoD.`, { nodeId, status: node.status, blockedReason: node.blockedReason })
  }
  const events = closeByMachineGates(state, node, input, { release: false })
  return result(tagEvents(events, input.id), { accepted: true, nodeId, rechecked: true })
}

// Harvest: the node's seat already ended but its completion event never arrived. The
// adapter has checked the host task is not running; this closes the node from the files
// on disk exactly as recheck does. A failed gate throws, and the adapter files the
// failure as the report the lost event would have carried.
export function harvest(state, input = {}) {
  const nodeId = String(input.nodeId ?? '')
  const node = state.nodes[nodeId]
  if (node === undefined) fail('IllegalTransition', `Unknown node "${nodeId}".`, { nodeId })
  if (node.kind === 'gate') fail('IllegalTransition', `"${nodeId}" is a gate; sign or reject it instead of harvesting.`, { nodeId })
  if (node.status !== 'active') {
    fail('IllegalTransition', `Node "${nodeId}" is ${node.status}; harvest only applies to an active node whose task already ended.`, { nodeId, status: node.status })
  }
  const events = closeByMachineGates(state, node, input, { taskId: node.taskId })
  return result(tagEvents(events, input.id), { accepted: true, nodeId, harvested: true })
}

// A node whose host task stopped sending events gets a fresh attempt without a person:
// the stuck task is recorded lost and the node is activated again. It is the pair a
// retry emits, without the blocked round trip, because the node never left `active`
// (the host still calls it running). The adapter decides when this is allowed.
export function stallRecover(state, input = {}) {
  const nodeId = String(input.nodeId ?? '')
  const node = state.nodes[nodeId]
  if (node === undefined) fail('IllegalTransition', `Unknown node "${nodeId}".`, { nodeId })
  if (node.kind === 'gate') fail('IllegalTransition', `"${nodeId}" is a gate; it waits for a person, not for a task.`, { nodeId })
  if (node.status !== 'active') {
    fail('IllegalTransition', `Node "${nodeId}" is ${node.status}; stall recovery only applies to an active node.`, { nodeId, status: node.status })
  }
  const make = nextEvent(state)
  const events = []
  const stuck = node.taskId === undefined ? undefined : state.tasks[node.taskId]
  // `lost` already released its slot; emitting TASK_LOST twice would undercount it.
  if (stuck !== undefined && stuck.status !== 'lost' && TASK_ACTIVE.has(stuck.status)) {
    events.push(make(EVENT.TASK_LOST, { taskId: stuck.id, reason: String(input.reason ?? 'stalled'), at: now(input) }))
  }
  const attempt = (node.attempt ?? 0) + 1
  const taskId = `${nodeId}#${attempt}`
  events.push(make(EVENT.NODE_ACTIVATED, { nodeId, attempt, taskId }))
  events.push(make(EVENT.TASK_SPAWNED, {
    taskId, nodeId, owner: node.owner, workersLimit: quotaOf(state).workersPerTask,
    depth: 1, mode: node.mode ?? 'worker', parentTaskId: null,
  }))
  return result(events, { accepted: true, nodeId, taskId, attempt })
}

// A new attempt for a blocked node: a fresh task id, the old failed task kept as history.
export function retryNode(state, input = {}) {
  const nodeId = String(input.nodeId ?? '')
  const node = state.nodes[nodeId]
  if (node === undefined) fail('IllegalTransition', `Unknown node "${nodeId}".`, { nodeId })
  if (node.kind === 'gate') fail('IllegalTransition', `"${nodeId}" is a gate; sign, reject or revoke it instead of retrying.`, { nodeId })
  if (node.status !== 'blocked') fail('IllegalTransition', `Node "${nodeId}" is ${node.status}; retry only applies to a blocked node.`, { nodeId, status: node.status })
  const attempt = (node.attempt ?? 0) + 1
  const taskId = `${nodeId}#${attempt}`
  const make = nextEvent(state)
  return result([
    make(EVENT.NODE_ACTIVATED, { nodeId, attempt, taskId }),
    make(EVENT.TASK_SPAWNED, {
      taskId, nodeId, owner: node.owner, workersLimit: quotaOf(state).workersPerTask,
      depth: 1, mode: node.mode ?? 'worker', parentTaskId: null,
    }),
  ], { accepted: true, nodeId, taskId, attempt })
}

// Reopen a node a person wants redone: the node and everything under it go stale, the
// next attempt is activated at once, and reviews waiting on this node are sent back so
// they rerun once it passes again. A gate is not reopened this way (revoke covers it).
export function rework(state, input = {}) {
  const nodeId = String(input.nodeId ?? '')
  const node = state.nodes[nodeId]
  if (node === undefined) fail('IllegalTransition', `Unknown node "${nodeId}".`, { nodeId })
  if (node.kind === 'gate') fail('IllegalTransition', `"${nodeId}" is a gate; revoke its signature instead of reopening it.`, { nodeId })
  if (node.status !== 'passed') {
    fail('IllegalTransition', `Node "${nodeId}" is ${node.status}; rework reopens a node that already passed.`, { nodeId, status: node.status })
  }
  const make = nextEvent(state)
  const note = String(input.note ?? '').trim()
  const order = state.pipeline?.nodes ?? []
  const staleIds = new Set([nodeId, ...descendantsOf(order, nodeId)])
  // Reviews waiting on this node are consequences of the same rework, even when they
  // are not downstream through `needs` alone.
  for (const review of order) {
    if (review.kind !== 'review' || review.reviewOf !== nodeId) continue
    const runtime = state.nodes[review.id]
    if (runtime?.status === 'changes_requested') staleIds.add(review.id)
  }
  // One rule closes every question the staling invalidates, on this node and on the
  // reviews it sends back; rework does not answer attention separately.
  const events = staleEvents(state, [...staleIds], nodeId, 'rework requested', note)
  for (const entry of events) if (entry.at === undefined) entry.at = now(input)
  const attempt = (node.attempt ?? 0) + 1
  const taskId = `${nodeId}#${attempt}`
  events.push(make(EVENT.NODE_ACTIVATED, { nodeId, attempt, taskId }))
  events.push(make(EVENT.TASK_SPAWNED, {
    taskId, nodeId, owner: node.owner, workersLimit: quotaOf(state).workersPerTask,
    depth: 1, mode: node.mode ?? 'worker', parentTaskId: null,
  }))
  return result(tagEvents(events, input.id), { accepted: true, nodeId, taskId, attempt, staleCount: staleIds.size })
}

// A task asks the engine for a worker. The engine owns the id and the quota; the event
// is the only place the parent link lives, so replay rebuilds the same tree.
//
// Who may split is decided by the node, not by `mode`: a role agent builds its own
// sub-agents, so every work node's task can, while a review or a gate must not have
// subordinates at all. `mode: manager` only changes the brief a task gets.
export function spawnWorker(state, input = {}) {
  const parentTaskId = String(input.taskId ?? input.parentTaskId ?? '')
  const parent = state.tasks[parentTaskId]
  if (parent === undefined) fail('IllegalTransition', `Unknown task "${parentTaskId}".`, { taskId: parentTaskId })
  const parentNode = parent.nodeId === undefined ? undefined : state.nodes?.[parent.nodeId]
  if (parentNode?.kind !== 'work') {
    fail('IllegalTransition', `Task "${parentTaskId}" belongs to a ${parentNode?.kind ?? 'unknown'} node; only a work node can spawn workers.`, { taskId: parentTaskId, nodeId: parent.nodeId ?? null, kind: parentNode?.kind ?? null })
  }
  const quota = quotaOf(state)
  const depth = (parent.depth ?? 1) + 1
  if (depth > quota.depth) {
    fail('DepthExceeded', `A worker of "${parentTaskId}" would be depth ${depth}; the limit is ${quota.depth}.`, { taskId: parentTaskId, depth, limit: quota.depth })
  }
  const active = parent.workers?.active ?? 0
  const limit = parent.workers?.limit ?? quota.workersPerTask
  if (active >= limit) {
    fail('WorkerLimitExceeded', `Task "${parentTaskId}" already runs ${active} of ${limit} workers.`, { taskId: parentTaskId, active, limit })
  }
  // The id is the count of this parent's children, so a replayed log rebuilds the
  // same ids in the same order instead of a random one.
  const sequence = Object.values(state.tasks).filter(task => task.parentTaskId === parentTaskId).length + 1
  const taskId = `${parentTaskId}#w${sequence}`
  const make = nextEvent(state)
  return result([make(EVENT.TASK_SPAWNED, {
    taskId,
    parentTaskId,
    nodeId: parent.nodeId,
    owner: parent.owner,
    depth,
    mode: 'worker',
    workersLimit: quota.workersPerTask,
    ...(input.title === undefined ? {} : { title: String(input.title) }),
    ...(input.brief === undefined ? {} : { brief: String(input.brief) }),
    at: now(input),
  })], { accepted: true, taskId, depth, parentTaskId })
}

function knownTask(state, taskId) {
  const task = state.tasks[taskId]
  if (task === undefined) fail('IllegalTransition', `Unknown task "${taskId}".`, { taskId })
  return task
}

// Accept the shapes an adapter or a test naturally produces: arrays or id→result maps,
// strings or {rule} entries, and an artifacts map as well as an array.
function normalizeChecks(checks) {
  if (Array.isArray(checks)) return checks
  if (checks === null || typeof checks !== 'object') return []
  return Object.entries(checks).map(([id, value]) => (value !== null && typeof value === 'object' ? { id, ...value } : { id, exitCode: value }))
}

function normalizeForbidden(forbidden) {
  if (!Array.isArray(forbidden)) return forbidden === undefined || forbidden === null ? [] : [forbidden]
  return forbidden.map(item => (typeof item === 'string' ? { rule: item } : item)).filter(Boolean)
}

function normalizeArtifacts(artifacts) {
  if (Array.isArray(artifacts)) return artifacts
  if (artifacts === null || typeof artifacts !== 'object') return []
  return Object.entries(artifacts).map(([path, sha256]) => (sha256 !== null && typeof sha256 === 'object' ? { path, ...sha256 } : { path, sha256 }))
}

function checkMachine(state, node, checks) {
  const registry = state.pipeline?.dodRegistry ?? {}
  const byId = new Map((checks ?? []).map(item => [String(item.id), item]))
  const missing = []
  const failed = []
  const absent = []
  for (const id of node.dod?.machine ?? []) {
    // Artifact existence is a closure question, not a command result: `parse` already
    // requires every file: path to be in outputs, so a missing file must surface as
    // ArtifactClosureBroken together with an extra one, not as DoDNotMet.
    if (id.startsWith('file:')) continue
    const item = byId.get(id)
    if (item === undefined) {
      missing.push(id)
      continue
    }
    if (item.missing === true || item.exitCode === 'ENOENT' || item.error === 'ENOENT') {
      absent.push(id)
      continue
    }
    const expected = registry[id]?.expectExit ?? 0
    if (Number(item.exitCode) !== expected) failed.push({ id, expected, got: item.exitCode, output: item.output ?? null })
  }
  if (absent.length > 0) fail('DoDScriptMissing', `DoD script missing for ${absent.join(', ')}; a missing script is a failure, not a pass.`, { nodeId: node.id, missing: absent })
  if (missing.length > 0) fail('DoDNotMet', `DoD checks missing: ${missing.join(', ')}.`, { nodeId: node.id, missing })
  if (failed.length > 0) fail('DoDNotMet', `DoD failed: ${failed.map(item => `${item.id} (expected ${item.expected}, got ${item.got})`).join(', ')}.`, { nodeId: node.id, failed })
}

function checkForbidden(state, node, hits) {
  const entries = Array.isArray(hits) ? hits : []
  if (entries.length === 0) return
  const unknown = entries.filter(item => state.pipeline?.forbiddenRegistry?.[item.rule] === undefined)
  if (unknown.length > 0) {
    fail('ForbiddenUnregistered', `Unknown forbidden rule(s): ${unknown.map(item => item.rule).join(', ')}.`, { nodeId: node.id, unknown: unknown.map(item => item.rule) })
  }
  fail('ForbiddenHit', `Forbidden rule hit: ${entries.map(item => item.rule).join(', ')}.`, { nodeId: node.id, hits: entries })
}

function checkClosure(state, node, artifacts) {
  const got = new Map()
  for (const item of Array.isArray(artifacts) ? artifacts : []) {
    const path = String(item?.path ?? '')
    if (path === '') continue
    const sha256 = String(item.sha256 ?? state.artifacts[path]?.sha256 ?? '')
    if (sha256 === '') fail('ArtifactClosureBroken', `Artifact "${path}" has no sha256.`, { nodeId: node.id, path })
    got.set(path, sha256)
  }
  const want = new Set(node.outputs ?? [])
  const missing = [...want].filter(path => !got.has(path))
  const extra = [...got.keys()].filter(path => !want.has(path))
  if (missing.length > 0 || extra.length > 0) {
    fail('ArtifactClosureBroken', `Artifacts of "${node.id}" do not match outputs: missing [${missing.join(', ')}], extra [${extra.join(', ')}].`, { nodeId: node.id, missing, extra })
  }
  return got
}

function evidenceOk(evidence) {
  if (evidence === undefined || evidence === null) return false
  if (typeof evidence === 'object') {
    if (typeof evidence.file === 'string' && Number.isInteger(evidence.line)) return true
    if (typeof evidence.command === 'string' && Number.isInteger(evidence.exitCode)) return true
    return false
  }
  const text = String(evidence).trim()
  if (text === '') return false
  return /(^|\s)[^\s:]+:\d+/.test(text) || /exit\s*(code\s*)?\(?-?\d+/i.test(text) || /退出码\s*-?\d+/.test(text)
}

// How many of a review's checklist items a self-review has to show evidence for:
// `min(n, max(3, sampleSize, ceil(n / 5)))`. The `min(n, ...)` matters: with a one- or
// two-item checklist, asking for three samples is impossible (ids are deduplicated) and
// the review could never pass.
export function requiredSamples(checklistLength, sampleSize = DEFAULT_SAMPLE_SIZE) {
  const n = Math.max(0, Number.isFinite(checklistLength) ? Math.trunc(checklistLength) : 0)
  return Math.min(n, Math.max(DEFAULT_SAMPLE_SIZE, Number.isInteger(sampleSize) ? sampleSize : DEFAULT_SAMPLE_SIZE, Math.ceil(n / 5)))
}

// Self-review applies to one review node only when the pipeline allows it AND this review
// really is the author checking their own work. A review node whose owner is somebody else
// is still an independent review, with the adversarial value that made it worth having.
export function selfReviewPolicyOf(state, node) {
  const policy = state.pipeline?.review
  if (policy?.selfReview !== true) return undefined
  if (node === undefined || node.kind !== 'review') return undefined
  const target = state.nodes?.[node.reviewOf]
  if (target === undefined || target.owner !== node.owner) return undefined
  return { sampleSize: Number.isInteger(policy.sampleSize) ? policy.sampleSize : DEFAULT_SAMPLE_SIZE, required: requiredSamples(node.checklist?.length ?? 0, policy.sampleSize) }
}

function checkSamples(node, review, policy) {
  const sampled = Array.isArray(review?.sampled) ? review.sampled : []
  const seen = new Set()
  for (const [index, item] of sampled.entries()) {
    const id = String(item?.id ?? '')
    const artifact = String(item?.artifact ?? '')
    if (id === '') fail('ReviewSampleMissing', `Review "${node.id}" has a sampled entry without an id.`, { nodeId: node.id, index, field: 'id' })
    if (artifact === '') fail('ReviewSampleMissing', `Review "${node.id}" sample "${id}" does not name the artifact it looked at.`, { nodeId: node.id, index, field: 'artifact' })
    if (!evidenceOk(item?.evidence)) fail('ReviewSampleMissing', `Review "${node.id}" sample "${id}" needs evidence (file:line or command + exit code).`, { nodeId: node.id, index, field: 'evidence' })
    if (!(node.checklist ?? []).includes(id)) {
      fail('ReviewSampleMissing', `Review "${node.id}" sampled "${id}", which is not one of its checklist items.`, { nodeId: node.id, id, allowed: node.checklist ?? [] })
    }
    seen.add(id)
  }
  if (seen.size < policy.required) {
    const missing = (node.checklist ?? []).filter(id => !seen.has(id))
    fail('ReviewSampleMissing', `Review "${node.id}" is a self-review and must sample at least ${policy.required} checklist items; it sampled ${seen.size}.`, { nodeId: node.id, required: policy.required, got: seen.size, missing })
  }
  return { sampled: seen.size }
}

function checkReview(state, node, review) {
  const given = Array.isArray(review?.checklist) ? review.checklist : []
  const byId = new Map()
  for (const item of given) {
    const id = String(item?.id ?? '')
    if (id === '') continue
    if (byId.has(id)) fail('ReviewChecklistIncomplete', `Review "${node.id}" reports "${id}" twice.`, { nodeId: node.id, id })
    byId.set(id, item)
  }
  const want = node.checklist ?? []
  const missing = want.filter(id => !byId.has(id))
  const extra = [...byId.keys()].filter(id => !want.includes(id))
  if (missing.length > 0 || extra.length > 0) {
    fail('ReviewChecklistIncomplete', `Review "${node.id}" must cover every checklist item: missing [${missing.join(', ')}], extra [${extra.join(', ')}].`, { nodeId: node.id, missing, extra })
  }
  let failed = false
  for (const id of want) {
    const item = byId.get(id)
    const status = String(item?.status ?? item?.result ?? '')
    if (status !== 'pass' && status !== 'fail') fail('ReviewChecklistIncomplete', `Review item "${id}" needs status pass or fail.`, { nodeId: node.id, id })
    if (!evidenceOk(item?.evidence)) fail('ReviewChecklistIncomplete', `Review item "${id}" needs evidence (file:line or command + exit code).`, { nodeId: node.id, id })
    if (status === 'fail') failed = true
  }
  // The checklist is checked first on purpose: a review that does not even cover its
  // items must be told that, not that it sampled too few.
  const policy = selfReviewPolicyOf(state, node)
  const samples = policy === undefined ? undefined : checkSamples(node, review, policy)
  return { failed, ...(samples === undefined ? {} : { selfReview: samples }) }
}

// One report covers all three closures in one step: machine DoD, forbidden rules and
// artifact/output equality, plus the review checklist when the node is a review.
export function report(state, input = {}) {
  const nodeId = String(input.nodeId ?? '')
  const node = state.nodes[nodeId]
  if (node === undefined) fail('IllegalTransition', `Unknown node "${nodeId}".`, { nodeId })
  const rawKind = String(input.kind ?? 'ready')
  const kind = rawKind === 'pass' || rawKind === 'done' ? 'ready' : rawKind
  if (!REPORT_KINDS.has(kind)) fail('IllegalTransition', `Unknown report kind "${rawKind}".`, { nodeId, kind: rawKind })
  const task = input.taskId === undefined ? undefined : knownTask(state, String(input.taskId))
  if (task !== undefined && task.nodeId !== nodeId) fail('IllegalTransition', `Task "${task.id}" belongs to "${task.nodeId}", not "${nodeId}".`, { nodeId, taskId: task.id })
  if (task !== undefined && !['queued', 'working', 'blocked'].includes(task.status)) {
    fail('IllegalTransition', `Task "${task.id}" is ${task.status}; only a running task can report.`, { nodeId, taskId: task.id, status: task.status })
  }
  if (node.kind === 'gate') {
    // A machine report on a gate is refused and audited; it never changes the status.
    const make = nextEvent(state)
    return result(tagEvents([make(EVENT.NODE_REJECTED, { nodeId, taskId: input.taskId ?? null, attempted: 'task.reported', reason: 'gate-requires-human', code: 'GateNotSignable', at: now(input) })], input.id),
      { accepted: false, code: 'GateNotSignable' })
  }
  // A worker reports to its manager, not to the node: no DoD, no closure, no node
  // transition. The relay effect tells the manager what came back.
  if (task !== undefined && task.parentTaskId !== null && task.parentTaskId !== undefined) {
    const make = nextEvent(state)
    const parentTaskId = task.parentTaskId
    if (kind === 'attention') {
      const attention = input.attention ?? {}
      const attentionId = `${task.id}:${state.seq + 1}`
      const events = [
        make(EVENT.TASK_REPORTED, { taskId: task.id, nodeId, parentTaskId, reportKind: 'attention', evidence: input.evidence ?? null, attention: { ...attention, id: attentionId }, at: now(input) }),
        make(EVENT.ATTENTION_RAISED, { attentionId, taskId: task.id, nodeId, question: String(attention.question ?? ''), options: attention.options ?? [], reason: attention.reason ?? 'question', at: now(input) }),
      ]
      return result(tagEvents(events, input.id), { accepted: true, worker: true, attentionId })
    }
    const blockedReason = kind === 'blocked'
      ? (input.blockedReason === 'external' ? 'blocked_external' : BLOCKED_REASONS.includes(input.blockedReason) ? input.blockedReason : BLOCKED_REASONS.includes(input.reason) ? input.reason : 'blocked_external')
      : kind === 'failed' ? 'failed' : kind === 'handback' ? 'upstream' : undefined
    const events = [make(EVENT.TASK_REPORTED, {
      taskId: task.id,
      nodeId,
      parentTaskId,
      reportKind: kind,
      evidence: input.evidence ?? null,
      artifacts: normalizeArtifacts(input.artifacts),
      checks: normalizeChecks(input.checks),
      forbidden: normalizeForbidden(input.forbidden),
      ...(blockedReason === undefined ? {} : { blockedReason }),
      reason: input.reason ?? null,
      at: now(input),
    })]
    return result(tagEvents(events, input.id), { accepted: true, worker: true, ...(blockedReason === undefined ? {} : { blockedReason }) })
  }
  if (node.status !== 'active') fail('IllegalTransition', `Node "${nodeId}" is ${node.status}; report needs it to be active.`, { nodeId, status: node.status })
  const make = nextEvent(state)
  const taskId = task?.id ?? node.taskId
  if (kind === 'attention') {
    const attention = input.attention ?? {}
    const attentionId = `${taskId}:${state.seq + 1}`
    const events = [
      make(EVENT.TASK_REPORTED, { taskId, nodeId, reportKind: 'attention', evidence: input.evidence ?? null, attention: { ...attention, id: attentionId }, at: now(input) }),
      make(EVENT.ATTENTION_RAISED, { attentionId, taskId, nodeId, question: String(attention.question ?? ''), options: attention.options ?? [], reason: attention.reason ?? 'question', at: now(input) }),
    ]
    return result(tagEvents(events, input.id), { accepted: true, attentionId })
  }
  if (kind === 'blocked' || kind === 'failed' || kind === 'handback') {
    const reason = kind === 'blocked'
      ? (input.blockedReason === 'external' ? 'blocked_external' : BLOCKED_REASONS.includes(input.blockedReason) ? input.blockedReason : BLOCKED_REASONS.includes(input.reason) ? input.reason : 'blocked_external')
      : kind === 'failed' ? 'failed' : 'upstream'
    const events = [
      make(EVENT.TASK_REPORTED, { taskId, nodeId, reportKind: kind, blockedReason: reason, evidence: input.evidence ?? null, reason: input.reason ?? null, at: now(input) }),
      make(EVENT.NODE_REJECTED, {
        nodeId, taskId, attempted: 'task.reported', reason: kind,
        status: kind === 'handback' ? 'pending' : 'blocked',
        blockedReason: reason, release: true, at: now(input),
      }),
    ]
    return result(tagEvents(events, input.id), { accepted: true, blockedReason: reason })
  }

  const checks = normalizeChecks(input.checks ?? input.machine ?? input.dod?.machine)
  const forbidden = normalizeForbidden(input.forbidden ?? input.forbiddenHits ?? input.dod?.forbidden)
  const rawArtifacts = normalizeArtifacts(input.artifacts)
  checkMachine(state, node, checks)
  checkForbidden(state, node, forbidden)
  const artifacts = checkClosure(state, node, rawArtifacts)
  let review
  if (node.kind === 'review') review = checkReview(state, node, input.review ?? (Array.isArray(input.checklist) ? { checklist: input.checklist } : undefined))

  const events = []
  for (const [path, sha256] of artifacts) {
    const previous = state.artifacts[path]
    if (previous?.sha256 === sha256) continue
    if (previous === undefined) {
      events.push(make(EVENT.ARTIFACT_REGISTERED, { nodeId, path, sha256, at: now(input) }))
    } else {
      // A changed artifact is not a fresh registration: signed gates that bind it lose
      // their signature and their downstream goes stale.
      events.push(...changeArtifact(state, { nodeId, path, sha256, at: now(input) }))
    }
  }
  events.unshift(make(EVENT.TASK_REPORTED, {
    taskId, nodeId, reportKind: 'ready',
    evidence: input.evidence ?? null,
    artifacts: [...artifacts].map(([path, sha256]) => ({ path, sha256 })),
    review: input.review ?? null,
    ...(review?.selfReview === undefined ? {} : { selfReview: review.selfReview }),
    checks,
    forbidden,
    at: now(input),
  }))

  if (node.kind === 'review' && review.failed) {
    const attempt = node.attempt ?? 0
    events.push(make(EVENT.NODE_REJECTED, {
      nodeId, taskId, attempted: 'review', reason: 'review-failed',
      status: 'changes_requested', blockedReason: attempt >= 2 ? 'human_decision' : 'running',
      release: true, at: now(input),
    }))
    if (attempt >= 2) {
      events.push(make(EVENT.ATTENTION_RAISED, {
        attentionId: `${taskId}:${state.seq + events.length + 1}`,
        taskId, nodeId,
        question: `Review "${nodeId}" failed twice; decide whether the upstream work should change.`,
        options: ['rework upstream', 'accept with the open findings', 'stop the run'],
        reason: 'review-escalation',
        at: now(input),
      }))
    }
    return result(tagEvents(events, input.id), { accepted: true, changesRequested: true, escalated: attempt >= 2 })
  }

  events.push(make(EVENT.NODE_COMPLETED, {
    nodeId, taskId,
    evidence: input.evidence ?? null,
    artifacts: [...artifacts].map(([path, sha256]) => ({ path, sha256 })),
    at: now(input),
  }))
  return result(tagEvents(events, input.id), { accepted: true, nodeId, taskId })
}

export function rebuild(state, input = {}) {
  const taskId = String(input.taskId ?? '')
  const task = state.tasks[taskId]
  if (task === undefined) return result([], { rebuilt: false, reason: 'unknown-task' })
  if (task.status !== 'lost') return result([], { rebuilt: false, reason: 'not-lost' })
  const make = nextEvent(state)
  const generation = (task.generation ?? 0) + 1
  const messages = (state.inbox[taskId] ?? []).filter(message => !message.delivered)
  const events = [make(EVENT.TASK_REBUILT, {
    taskId, generation, fromSeq: state.seq,
    messages: messages.map(message => ({ id: message.id, text: message.text })),
    at: now(input),
  })]
  for (const message of messages) {
    events.push(make(EVENT.USER_DELIVERED, { taskId, messageId: message.id, generation, at: now(input) }))
  }
  return result(events, {
    rebuilt: true,
    generation,
    delivered: messages.length,
    redeliver: messages.length === 0 ? [] : [{ taskId, messages: messages.map(message => ({ id: message.id, text: message.text })) }],
  })
}

export function userMessage(state, input = {}) {
  const taskId = String(input.taskId ?? '')
  knownTask(state, taskId)
  const make = nextEvent(state)
  const messageId = String(input.messageId ?? `um-${state.seq + 1}`)
  const events = [make(EVENT.USER_MESSAGE, { taskId, messageId, text: String(input.text ?? ''), at: now(input) })]
  if (state.tasks[taskId].status !== 'lost') {
    events.push(make(EVENT.USER_DELIVERED, { taskId, messageId, generation: state.tasks[taskId].generation ?? 0, at: now(input) }))
  }
  return result(events, { messageId })
}

// The adapter confirms delivery after the new session really started; a rebuild never
// marks a message delivered before that point.
export function deliver(state, input = {}) {
  const taskId = String(input.taskId ?? '')
  knownTask(state, taskId)
  const ids = new Set(Array.isArray(input.messageIds) ? input.messageIds.map(String) : [])
  const make = nextEvent(state)
  const events = []
  for (const message of state.inbox[taskId] ?? []) {
    if (message.delivered || !ids.has(message.id)) continue
    events.push(make(EVENT.USER_DELIVERED, { taskId, messageId: message.id, generation: state.tasks[taskId].generation ?? 0, at: now(input) }))
  }
  return result(events, { delivered: events.length })
}

export function answerAttention(state, input = {}) {
  const attentionId = String(input.attentionId ?? '')
  const item = state.attention[attentionId]
  if (item === undefined) fail('IllegalTransition', `Unknown attention "${attentionId}".`, { attentionId })
  if (item.answered !== null) return result([], { accepted: false, reason: 'already-answered' })
  const entry = nextEvent(state)(EVENT.ATTENTION_ANSWERED, { attentionId, answer: String(input.answer ?? ''), at: now(input) })
  return result([entry], { accepted: true, attentionId })
}

export function pause(state) {
  if (state.status !== 'running') return result([], { accepted: false, reason: 'not-running' })
  return result([nextEvent(state)(EVENT.RUN_PAUSED, {})], { accepted: true })
}

export function resume(state) {
  if (state.status !== 'paused') return result([], { accepted: false, reason: 'not-paused' })
  return result([nextEvent(state)(EVENT.RUN_RESUMED, {})], { accepted: true })
}

export function complete(state, input = {}) {
  if (state.status !== 'running') fail('IllegalTransition', `Run is ${state.status}; complete needs it to be running.`, { status: state.status })
  const open = state.nodeOrder.filter(id => state.nodes[id]?.status !== 'passed')
  if (open.length > 0) fail('IllegalTransition', `Nodes not passed: ${open.join(', ')}.`, { open })
  return result([nextEvent(state)(EVENT.RUN_COMPLETED, { summary: input.summary ?? null, evidence: input.evidence ?? null, at: now(input) })], { accepted: true })
}

export function failRun(state, input = {}) {
  if (state.status !== 'running' && state.status !== 'paused') return result([], { accepted: false, reason: 'not-running' })
  return result([nextEvent(state)(EVENT.RUN_FAILED, { reason: input.reason ?? 'failed', at: now(input) })], { accepted: true })
}

// A worker's result goes back as a short summary: enough for the manager to decide
// continue / aggregate / escalate, short enough not to duplicate the report.
const RELAY_WORDS = 100
function oneLine(value, max = 400) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}
function relaySummary(entry) {
  const parts = [`Worker ${entry.taskId} reported ${entry.reportKind}.`]
  const summary = entry.evidence?.summary ?? (typeof entry.evidence === 'string' ? entry.evidence : undefined)
  if (summary !== undefined && oneLine(summary) !== '') parts.push(`Summary: ${oneLine(summary)}`)
  const artifacts = (Array.isArray(entry.artifacts) ? entry.artifacts : []).map(item => String(item?.path ?? '')).filter(path => path !== '')
  if (artifacts.length > 0) parts.push(`Artifacts: ${artifacts.join(', ')}`)
  if (entry.blockedReason !== undefined) parts.push(`Blocked: ${entry.blockedReason}`)
  const error = entry.evidence?.error
  if (error !== undefined && error !== null) parts.push(`Error: ${oneLine(error, 300)}`)
  if (entry.reason !== undefined && entry.reason !== null) parts.push(`Reason: ${oneLine(entry.reason, 200)}`)
  const words = parts.join(' ').split(/\s+/)
  return words.length <= RELAY_WORDS ? words.join(' ') : `${words.slice(0, RELAY_WORDS).join(' ')}…`
}

// Effects are a pure projection of events; executing them is the adapter's job.
export function effects(events = []) {
  const out = { dispatch: [], notify: [], openGate: [], enqueue: [], redeliver: [], relay: [], killSession: [] }
  for (const entry of events) {
    switch (entry.kind) {
      case EVENT.TASK_SPAWNED:
        out.dispatch.push({
          taskId: entry.taskId,
          node: entry.nodeId,
          agentId: entry.owner,
          mode: entry.mode ?? 'worker',
          parentTaskId: entry.parentTaskId ?? null,
          depth: entry.depth ?? 1,
        })
        break
      case EVENT.TASK_REPORTED:
        if (entry.parentTaskId !== undefined && entry.parentTaskId !== null) {
          out.relay.push({ parentTaskId: entry.parentTaskId, taskId: entry.taskId, kind: entry.reportKind, text: relaySummary(entry) })
        }
        break
      case EVENT.GATE_OPENED:
        out.openGate.push({ gateId: entry.gateId, ask: entry.ask ?? [], binds: entry.binds ?? [], ifRejected: entry.ifRejected ?? [] })
        break
      case EVENT.QUOTA_BLOCKED:
        out.enqueue.push({ nodeId: entry.nodeId, taskId: entry.taskId ?? null, reason: entry.reason })
        break
      case EVENT.TASK_REBUILT:
        out.redeliver.push({ taskId: entry.taskId, messages: entry.messages ?? [] })
        break
      case EVENT.ATTENTION_RAISED:
        out.notify.push({ to: 'user', level: 'gate', text: entry.question ?? 'A decision is needed.' })
        break
      case EVENT.GATE_SIGNED:
        out.notify.push({ to: 'user', level: 'gate', text: `Gate ${entry.gateId} signed.` })
        break
      case EVENT.GATE_REJECTED:
        out.notify.push({ to: 'user', level: 'gate', text: `Gate ${entry.gateId} rejected; ${entry.target} goes back.` })
        break
      case EVENT.RUN_COMPLETED:
        out.notify.push({ to: 'user', level: 'milestone', text: entry.summary ?? 'Run completed.' })
        break
      default:
        break
    }
  }
  return out
}
