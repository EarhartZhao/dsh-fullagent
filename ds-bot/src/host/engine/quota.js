// Quota and the one blockedReason vocabulary the panel groups on. Pure.
// The global gate is deliberately here and not in DS-Bot: DSH has no per-session
// scheduler, so without this a run can start 606 sessions at once.

export const BLOCKED_REASONS = Object.freeze([
  'human_gate',
  'human_decision',
  'upstream',
  'failed',
  'blocked_external',
  'quota',
  'stalled',
  // A seat that kept taking steps in one turn without settling. It reads as "no
  // progress" to a person, so it sits with the stalls until someone retries it.
  'turn-step-limit',
  // A turn that wrote nothing for longer than the watch allows. Same reading as above.
  'turn-time-limit',
  'running',
])

// The five panel groups, in the order a person can act on them.
export const BLOCKED_GROUPS = Object.freeze({
  human_gate: 'human',
  human_decision: 'human',
  failed: 'failed',
  blocked_external: 'failed',
  upstream: 'upstream',
  quota: 'quota',
  stalled: 'stalled',
  'turn-step-limit': 'stalled',
  'turn-time-limit': 'stalled',
  running: 'running',
})

export const ACTIVE_TASK_STATUS = Object.freeze(['queued', 'working', 'reported', 'blocked', 'lost'])

export function blockedGroupOf(reason) {
  return BLOCKED_GROUPS[reason] ?? null
}

export function quotaOf(state) {
  const quota = state.pipeline?.quota ?? {}
  return {
    tasksPerAgent: quota.tasksPerAgent ?? 20,
    workersPerTask: quota.workersPerTask ?? 4,
    depth: quota.depth ?? 2,
    globalRunning: quota.globalRunning ?? 8,
  }
}

export function runningCount(state) {
  return state.quota?.running ?? 0
}

// How many active tasks one owner holds. A lost task still holds its slot until the
// adapter rebuilds or gives up: otherwise a crash loop could over-subscribe the role.
export function roleLoad(state, owner) {
  let count = 0
  for (const task of Object.values(state.tasks)) {
    if (task.owner === owner && ACTIVE_TASK_STATUS.includes(task.status)) count += 1
  }
  return count
}

// A node may start only when the global gate and its owner's own quota both allow it.
export function checkActivation(state, node) {
  const quota = quotaOf(state)
  if (node.kind !== 'gate' && runningCount(state) >= quota.globalRunning) {
    return { ok: false, reason: 'global', running: runningCount(state), limit: quota.globalRunning }
  }
  if (node.kind !== 'gate' && roleLoad(state, node.owner) >= quota.tasksPerAgent) {
    return { ok: false, reason: 'role', owner: node.owner, load: roleLoad(state, node.owner), limit: quota.tasksPerAgent }
  }
  return { ok: true }
}

// A depth budget for nested tasks (M3). Kept here so the adapter and the future worker
// spawner share one rule: a child may go one level deeper, never past `depth`.
export function checkDepth(state, depth) {
  const limit = quotaOf(state).depth
  return depth >= 1 && depth <= limit ? { ok: true } : { ok: false, reason: 'depth', depth, limit }
}
