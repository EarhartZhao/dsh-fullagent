// Lateral task-to-task messages: the caller brings the causal chain, the engine
// verifies it against the journal instead of trusting it, then applies the budgets.
// Pure: no clock, no ids, no delivery.
import { EVENT, event, result } from './events.js'

export const DIALOG_DEFAULT = Object.freeze({ pairLimit: 20, rootLimit: 6, hopLimit: 8, taskLimit: 60 })

export function dialogConfig(state) {
  const config = state.pipeline?.dialog ?? {}
  return {
    pairLimit: Number.isInteger(config.pairLimit) ? config.pairLimit : DIALOG_DEFAULT.pairLimit,
    rootLimit: Number.isInteger(config.rootLimit) ? config.rootLimit : DIALOG_DEFAULT.rootLimit,
    hopLimit: Number.isInteger(config.hopLimit) ? config.hopLimit : DIALOG_DEFAULT.hopLimit,
    taskLimit: Number.isInteger(config.taskLimit) ? config.taskLimit : DIALOG_DEFAULT.taskLimit,
    // Off unless the run asked for it: roles report to their task line, they do not chat.
    peerToPeer: config.peerToPeer === true,
  }
}

export const pairKeyOf = (from, to) => [from, to].sort().join('|')

const refusal = (input, reason) => result(
  [event(EVENT.PEER_REJECTED, { ...input, reason })],
  { accepted: false, reason },
)

// A request whose target already appears on the caller's own chain is a loop. A reply
// is how a legitimate exchange closes, so replies only pay the budgets.
export function peer(state, input = {}) {
  const from = String(input.from ?? '')
  const to = String(input.to ?? '')
  const kind = input.kind === 'reply' ? 'reply' : 'request'
  const path = Array.isArray(input.path) ? input.path.map(String) : []
  const text = String(input.text ?? '')
  const base = { from, to, messageKind: kind, path, text }
  if (state.tasks[from] === undefined || state.tasks[to] === undefined) return refusal(base, 'unknown-task')
  // A task the engine cannot reach would make the sender believe it was heard. The
  // adapter passes the fact; a caller that does not know (core tests) leaves it out.
  if (input.targetReady === false) return refusal(base, 'no-session')
  // Before the path checks: the reason must be "roles do not talk", not "your chain is
  // malformed", or the sender learns the wrong lesson.
  if (dialogConfig(state).peerToPeer !== true) return refusal({ ...base, rootId: path[0] }, 'peer-to-peer-disabled')
  if (path.length === 0) return refusal(base, 'path-invalid')
  const rootId = path[0]
  let root = state.roots[rootId]
  const opening = root === undefined && path.length === 1 && path[0] === from
  if (root === undefined && !opening) return refusal({ ...base, rootId }, 'path-invalid')
  if (opening) root = { origin: from, messages: 0, edges: [], chain: [], hop: 0 }

  const config = dialogConfig(state)
  let reason
  if (path.at(-1) !== from) reason = 'path-invalid'
  else if (root.messages === 0) {
    // The opening message starts its own chain: [from]. Anything longer claims edges
    // the journal has never accepted.
    if (!(path.length === 1 && path[0] === from)) reason = 'path-invalid'
  } else if (path[0] !== root.origin) reason = 'path-invalid'
  else {
    for (let index = 0; index + 1 < path.length; index++) {
      if (!root.edges.includes(`${path[index]}>${path[index + 1]}`)) {
        reason = 'path-invalid'
        break
      }
    }
  }
  if (reason === undefined && path.length > config.hopLimit) reason = 'hop-limit'
  if (reason === undefined && root.messages >= config.rootLimit) reason = 'root-limit'
  if (reason === undefined && kind === 'request' && path.includes(to)) reason = 'cycle'
  if (reason === undefined && (state.pairs[pairKeyOf(from, to)] ?? 0) >= config.pairLimit) reason = 'pair-limit'
  if (reason === undefined && (state.tasks[from].dialogs ?? 0) >= config.taskLimit) reason = 'task-limit'
  if (reason !== undefined) return refusal({ ...base, rootId }, reason)
  return result(
    [event(EVENT.PEER_MESSAGE, { ...base, rootId, hop: path.length })],
    { accepted: true, rootId },
  )
}

// A refusal the tool entry makes before a chain reaches `peer()`: a chain that visits a
// task twice is a loop no budget should have to catch. Same event, so the refusal is
// audited and escalates like every other one.
export function refusePeer(state, input = {}) {
  const from = String(input.from ?? '')
  const to = String(input.to ?? '')
  const path = Array.isArray(input.path) ? input.path.map(String) : []
  const kind = input.kind === 'reply' ? 'reply' : 'request'
  const reason = String(input.reason ?? 'path-invalid')
  return result([event(EVENT.PEER_REJECTED, {
    from, to, messageKind: kind, path, text: String(input.text ?? ''),
    reason, rootId: input.rootId ?? path[0] ?? undefined,
  })], { accepted: false, reason })
}

export function closePeer(state, { rootId, reason = 'closed' } = {}) {
  if (state.roots[rootId] === undefined) return result([], { closed: false, reason: 'unknown-root' })
  return result([event(EVENT.PEER_CLOSED, { rootId, reason })], { closed: true, rootId })
}
