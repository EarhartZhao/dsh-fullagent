// Event names and the one error type the engine throws. Everything in this module is
// pure: no clock, no ids, no files. The journal (adapter side) owns seq and timestamps.

export const EVENT = Object.freeze({
  RUN_STARTED: 'run.started',
  RUN_PAUSED: 'run.paused',
  RUN_RESUMED: 'run.resumed',
  RUN_COMPLETED: 'run.completed',
  RUN_FAILED: 'run.failed',
  NODE_ACTIVATED: 'node.activated',
  NODE_COMPLETED: 'node.completed',
  NODE_REJECTED: 'node.rejected',
  NODE_STALE: 'node.stale',
  TASK_SPAWNED: 'task.spawned',
  TASK_REPORTED: 'task.reported',
  TASK_LOST: 'task.lost',
  TASK_REBUILT: 'task.rebuilt',
  ARTIFACT_REGISTERED: 'artifact.registered',
  ARTIFACT_CHANGED: 'artifact.changed',
  GATE_OPENED: 'gate.opened',
  GATE_SIGNED: 'gate.signed',
  GATE_REJECTED: 'gate.rejected',
  GATE_REOPENED: 'gate.reopened',
  PEER_MESSAGE: 'peer.message',
  // `dialog.js` has always emitted this refusal; the name was missing, so the journal
  // recorded an event with no kind at all.
  PEER_REJECTED: 'peer.rejected',
  PEER_CLOSED: 'peer.closed',
  QUOTA_BLOCKED: 'quota.blocked',
  QUOTA_RELEASED: 'quota.released',
  ATTENTION_RAISED: 'attention.raised',
  ATTENTION_ANSWERED: 'attention.answered',
  // A person answered the budget question with "raise the budget": the run's own limit
  // doubled. It is an event, not a field on the meter, because a rebuilt run must fold
  // the same limit back instead of returning to the definition's figure.
  BUDGET_RAISED: 'budget.raised',
  USER_MESSAGE: 'user.message',
  USER_DELIVERED: 'user.delivered',
  RECOVERY_TRUNCATED: 'recovery.truncated',
})

export class EngineError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'EngineError'
    this.code = code
    this.details = details
  }
}

export const fail = (code, message, details) => { throw new EngineError(code, message, details) }
export const isEngineError = error => error instanceof EngineError

// A returned action is always an event array. The few callers that need a verdict
// (accepted / reason / rebuilt) read it from the array's own properties, so the
// documented `events[]` shape stays true and nothing has to unwrap an envelope.
export function result(events, extra = {}) {
  return Object.assign(events, extra)
}

export const event = (kind, payload = {}) => ({ kind, ...payload })
