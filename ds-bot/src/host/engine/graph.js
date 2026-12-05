// Pipeline definition parsing and graph validation. Pure: no IO, no clock.
// A definition is validated whole before a run starts; a refused definition leaves no
// half-built graph behind.
import { fail } from './events.js'

export const KINDS = Object.freeze(['work', 'review', 'gate'])
// The three permission presets DSH offers. Engine tasks default to workspace-write;
// a node may ask for another, and asking for a wider one is logged by the adapter.
export const SANDBOX_MODES = Object.freeze(['read-only', 'workspace-write', 'danger-full-access'])
// P2: a node seat is depth 1, the sub-agent a role builds from it is depth 2, and a
// sub-agent builds nothing below itself — that is the default shape. A definition that
// says `depth: 3` explicitly still gets three levels: `parse()` bakes this default into
// the frozen definition, so every existing run already carries its own number and no run
// is made illegal by changing the default here.
export const DEFAULT_QUOTA = Object.freeze({ tasksPerAgent: 20, workersPerTask: 4, depth: 2, globalRunning: 8 })

// How many checklist items a self-review must actually sample. It is a floor, not a cap:
// the rule is `min(n, max(3, sampleSize, ceil(n / 5)))` — see `requiredSamples` in core.
export const DEFAULT_SAMPLE_SIZE = 3
export const TASKS_MAX = 200
export const DEFAULT_FORBIDDEN = 'no-upstream-mutation'

// The five negative rules the engine knows. A pipeline may override a command, but a
// rule used without any registry entry is a definition error, exactly like machine DoD.
export const BUILTIN_FORBIDDEN = Object.freeze({
  'no-secret': { cmd: 'node tools/forbid-secret.mjs {dir}', expectExit: 0, timeoutMs: 60000, onFail: 'diff contains a suspected secret' },
  'no-new-high-risk-dep': { cmd: 'node tools/forbid-dep.mjs {dir}', expectExit: 0, timeoutMs: 60000, onFail: 'a new high-risk dependency was added' },
  'no-lockfile-change': { cmd: 'node tools/forbid-lockfile.mjs {dir}', expectExit: 0, timeoutMs: 60000, onFail: 'lockfile changed without approval' },
  'no-upstream-mutation': { cmd: 'node tools/forbid-upstream.mjs {dir} {needs}', expectExit: 0, timeoutMs: 60000, onFail: 'a signed upstream artifact hash changed' },
  'no-write-outside-node': { cmd: 'node tools/forbid-outside.mjs {dir}', expectExit: 0, timeoutMs: 60000, onFail: 'a file was written outside the node directory' },
})

const slug = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
const text = value => (value === undefined || value === null ? '' : String(value).trim())
const list = value => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value])

function cleanNames(value) {
  const out = []
  for (const item of list(value)) {
    const name = text(item)
    if (name === '') continue
    if (!out.includes(name)) out.push(name)
  }
  return out
}

function cleanForbidden(value) {
  const out = []
  for (const item of list(value)) {
    const rule = text(typeof item === 'string' ? item : item?.rule)
    if (rule === '') continue
    const entry = { rule }
    if (item?.params !== undefined) entry.params = item.params
    if (!out.some(other => other.rule === rule && JSON.stringify(other.params) === JSON.stringify(entry.params))) out.push(entry)
  }
  return out
}

// ask entries are { q, ifRejected }: a gate card without "what happens if I refuse"
// invites blind approval, so it is a definition error, not a runtime warning.
function cleanAsk(value, id) {
  const out = []
  for (const item of list(value)) {
    // `q` is the documented field; `question` is the panel's own name for it.
    const q = text(typeof item === 'string' ? item : item?.q ?? item?.question)
    if (q === '') continue
    const ifRejected = text(item?.ifRejected)
    if (ifRejected === '') fail('IllegalGraph', `Gate "${id}" has an ask without ifRejected: "${q}".`, { node: id, ask: q })
    out.push({ q, ifRejected })
  }
  return out
}

// Ancestor closure over `needs`; also detects a cycle (a node reached while walking
// itself). `nodes` is the normalized array.
export function ancestorsOf(nodes, id) {
  const byId = new Map(nodes.map(node => [node.id, node]))
  const memo = new Map()
  const visiting = new Set()
  const walk = (current) => {
    if (memo.has(current)) return memo.get(current)
    if (visiting.has(current)) fail('IllegalGraph', `The pipeline has a cycle through "${current}".`, { node: current })
    visiting.add(current)
    const set = new Set()
    for (const need of byId.get(current)?.needs ?? []) {
      set.add(need)
      for (const far of walk(need)) set.add(far)
    }
    visiting.delete(current)
    memo.set(current, set)
    return set
  }
  for (const node of nodes) walk(node.id)
  return memo.get(id) ?? new Set()
}

export function descendantsOf(nodes, id) {
  const out = new Set()
  let frontier = [id]
  while (frontier.length > 0) {
    const next = []
    for (const parent of frontier) {
      for (const node of nodes) {
        if (node.id === id || out.has(node.id) || !node.needs.includes(parent)) continue
        out.add(node.id)
        next.push(node.id)
      }
    }
    frontier = next
  }
  return [...out]
}

function validateRegistry(registry, field) {
  if (registry === undefined) return {}
  if (registry === null || typeof registry !== 'object' || Array.isArray(registry)) {
    fail('IllegalGraph', `${field} must be an object.`, { field })
  }
  const out = {}
  for (const [id, entry] of Object.entries(registry)) {
    if (entry === null || typeof entry !== 'object') fail('IllegalGraph', `${field} "${id}" must be an object.`, { id })
    const cmd = text(entry.cmd)
    if (cmd === '') fail('IllegalGraph', `${field} "${id}" has no cmd.`, { id })
    const expectExit = entry.expectExit === undefined ? 0 : Number(entry.expectExit)
    if (!Number.isInteger(expectExit)) fail('IllegalGraph', `${field} "${id}" expectExit must be an integer.`, { id })
    const timeoutMs = entry.timeoutMs === undefined ? 60000 : Number(entry.timeoutMs)
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) fail('IllegalGraph', `${field} "${id}" timeoutMs must be positive.`, { id })
    out[id] = {
      cmd, expectExit, timeoutMs,
      // `artifact:` names the one output a `{artifact}` check reads; a node that writes
      // several files would otherwise be judged by running the check on each of them.
      ...(text(entry.artifact) !== '' ? { artifact: text(entry.artifact) } : {}),
      ...(text(entry.onFail) !== '' ? { onFail: text(entry.onFail) } : {}),
    }
  }
  return out
}

export function parse(def) {
  if (def === null || typeof def !== 'object' || Array.isArray(def)) {
    fail('IllegalGraph', 'A pipeline definition must be an object.', { field: 'pipeline' })
  }
  const pipeline = text(def.pipeline ?? def.name)
  if (pipeline === '') fail('IllegalGraph', 'The pipeline needs a name.', { field: 'pipeline' })
  // The user's request verbatim. A long one is cut, not refused: it is context, not a rule.
  const brief = text(def.brief).slice(0, 8000)
  if (!Array.isArray(def.nodes) || def.nodes.length === 0) fail('IllegalGraph', 'The pipeline needs nodes.', { field: 'nodes' })
  if (def.nodes.length > TASKS_MAX) fail('IllegalGraph', `At most ${TASKS_MAX} nodes.`, { field: 'nodes' })

  const dodRegistry = validateRegistry(def.dodRegistry, 'dodRegistry')
  const forbiddenRegistry = { ...BUILTIN_FORBIDDEN, ...validateRegistry(def.forbiddenRegistry, 'forbiddenRegistry') }
  const quotaInput = def.quota ?? {}
  const quota = {
    tasksPerAgent: Number.isInteger(quotaInput.tasksPerAgent) ? quotaInput.tasksPerAgent : DEFAULT_QUOTA.tasksPerAgent,
    workersPerTask: Number.isInteger(quotaInput.workersPerTask) ? quotaInput.workersPerTask : DEFAULT_QUOTA.workersPerTask,
    depth: Number.isInteger(quotaInput.depth) ? quotaInput.depth : DEFAULT_QUOTA.depth,
    globalRunning: Number.isInteger(quotaInput.globalRunning) ? quotaInput.globalRunning : DEFAULT_QUOTA.globalRunning,
  }
  // Self-review is an explicit capability, never a silent change of the old rule: a
  // pipeline that says nothing keeps "the author may not review their own work". The
  // policy is written into the frozen definition only when the pipeline declares it, so
  // every existing definition keeps exactly the shape it had.
  const reviewInput = def.review
  let review
  if (reviewInput !== undefined && reviewInput !== null) {
    if (typeof reviewInput !== 'object' || Array.isArray(reviewInput)) {
      fail('IllegalGraph', '"review" must be an object with selfReview and sampleSize.', { field: 'review', value: reviewInput })
    }
    const selfReview = reviewInput.selfReview === undefined ? false : reviewInput.selfReview
    if (typeof selfReview !== 'boolean') {
      fail('IllegalGraph', '"review.selfReview" must be true or false.', { field: 'selfReview', value: selfReview })
    }
    const sampleSize = reviewInput.sampleSize === undefined ? DEFAULT_SAMPLE_SIZE : reviewInput.sampleSize
    if (!Number.isInteger(sampleSize) || sampleSize < 1) {
      fail('IllegalGraph', '"review.sampleSize" must be a whole number of at least 1.', { field: 'sampleSize', value: sampleSize })
    }
    review = { selfReview, sampleSize }
  }

  // A run-wide token budget. A missing or non-positive number means "no limit": the
  // engine never invents a ceiling a definition did not set.
  const budgetInput = def.budget ?? {}
  const budget = Number.isFinite(budgetInput.tokens) && budgetInput.tokens > 0
    ? { tokens: Math.floor(budgetInput.tokens) }
    : undefined
  const dialogInput = def.dialog ?? {}
  // Roles do not talk to each other directly in the target layering: a task line dispatches
  // roles, and a role reports to its line. Talking role-to-role is therefore off unless the
  // pipeline asks for it — it is useful (it found a real cross-end bug) but it must never be
  // the silent default. Written into the frozen definition only when declared, so every
  // existing definition keeps the shape it had.
  if (dialogInput.peerToPeer !== undefined && typeof dialogInput.peerToPeer !== 'boolean') {
    fail('IllegalGraph', '"dialog.peerToPeer" must be true or false.', { field: 'peerToPeer', value: dialogInput.peerToPeer })
  }
  const dialog = {
    pairLimit: Number.isInteger(dialogInput.pairLimit) ? dialogInput.pairLimit : 20,
    rootLimit: Number.isInteger(dialogInput.rootLimit) ? dialogInput.rootLimit : 6,
    hopLimit: Number.isInteger(dialogInput.hopLimit) ? dialogInput.hopLimit : 8,
    taskLimit: Number.isInteger(dialogInput.taskLimit) ? dialogInput.taskLimit : 60,
    ...(dialogInput.peerToPeer === undefined ? {} : { peerToPeer: dialogInput.peerToPeer }),
  }

  const nodes = []
  const ids = new Set()
  for (const [index, raw] of def.nodes.entries()) {
    const n = index + 1
    const id = text(raw?.id)
    if (id === '' || !slug.test(id)) fail('IllegalGraph', `Node ${n} needs a slug id.`, { index: n })
    if (ids.has(id)) fail('IllegalGraph', `Two nodes share the id "${id}".`, { node: id })
    ids.add(id)
    const kind = text(raw.kind ?? 'work')
    if (!KINDS.includes(kind)) fail('IllegalGraph', `Node "${id}" has an unknown kind "${kind}".`, { node: id })
    const owner = text(raw.owner)
    if (kind !== 'gate' && owner === '') fail('IllegalGraph', `Node "${id}" needs an owner.`, { node: id })
    if (kind === 'gate' && owner !== '') fail('IllegalGraph', `Gate "${id}" has no owner; only the user signs it.`, { node: id })
    const needs = cleanNames(raw.needs, 'needs')
    for (const need of needs) {
      if (need === id) fail('IllegalGraph', `Node "${id}" needs itself.`, { node: id })
    }
    const dodRaw = raw.dod ?? {}
    const machine = cleanNames(dodRaw.machine, 'dod.machine')
    for (const check of machine) {
      // file:<path> is the built-in "this artifact exists" check; everything else is a
      // registered command. A bare name with no implementation is a definition error.
      if (check.startsWith('file:')) {
        const path = check.slice(5).trim()
        if (path === '') fail('IllegalGraph', `Node "${id}" has an empty file: DoD.`, { node: id })
        if (!cleanNames(raw.outputs, 'outputs').includes(path)) {
          fail('IllegalGraph', `Node "${id}" checks file:${path}, which is not in its outputs.`, { node: id, path })
        }
        continue
      }
      if (dodRegistry[check] === undefined) {
        fail('DoDUnregistered', `Node "${id}" uses unregistered DoD "${check}". Register it under dodRegistry.`, { node: id, dod: check })
      }
    }
    const checklist = cleanNames(raw.checklist, 'checklist')
    const forbidden = cleanForbidden(dodRaw.forbidden)
    // A work node always carries the upstream-mutation guard: a signed artifact that
    // changed would otherwise keep a gate signature that no longer covers the content.
    if (kind === 'work' && !forbidden.some(entry => entry.rule === DEFAULT_FORBIDDEN)) forbidden.push({ rule: DEFAULT_FORBIDDEN })
    for (const entry of forbidden) {
      if (forbiddenRegistry[entry.rule] === undefined) {
        fail('ForbiddenUnregistered', `Node "${id}" uses unregistered forbidden rule "${entry.rule}". Register it under forbiddenRegistry.`, { node: id, rule: entry.rule })
      }
    }
    const sandbox = text(raw.sandbox)
    if (sandbox !== '' && !SANDBOX_MODES.includes(sandbox)) {
      fail('IllegalGraph', `Node "${id}" has unknown sandbox "${sandbox}"; use one of ${SANDBOX_MODES.join(', ')}.`, { node: id, sandbox })
    }
    const node = {
      id,
      kind,
      owner,
      mode: text(raw.mode ?? (kind === 'gate' ? 'gate' : 'worker')),
      ...(sandbox === '' ? {} : { sandbox }),
      needs,
      outputs: cleanNames(raw.outputs, 'outputs'),
      dod: { machine, forbidden },
      checklist,
      ...(kind === 'review'
        ? { checklistFrom: text(raw.checklistFrom ?? 'pipeline'), reviewOf: text(raw.reviewOf ?? needs[0] ?? '') }
        : {}),
      ...(kind === 'gate'
        ? {
            approver: text(raw.approver ?? 'human'),
            binds: cleanNames(raw.binds, 'binds'),
            rejectTargets: cleanNames(raw.rejectTargets, 'rejectTargets'),
            ask: cleanAsk(raw.ask, id),
          }
        : {}),
    }
    if (kind === 'gate' && node.approver !== 'human') {
      fail('IllegalGraph', `Gate "${id}" must be signed by a human.`, { node: id })
    }
    if (kind === 'review') {
      if (node.checklistFrom !== 'pipeline') fail('IllegalGraph', `Review "${id}" must take its checklist from the pipeline.`, { node: id })
      if (node.checklist.length === 0) fail('IllegalGraph', `Review "${id}" needs a checklist.`, { node: id })
      if (node.outputs.length === 0) fail('IllegalGraph', `Review "${id}" needs a reviews/<node>.yaml output.`, { node: id })
      for (const path of node.outputs) {
        if (!path.startsWith('reviews/') || !path.endsWith('.yaml')) {
          fail('IllegalGraph', `Review "${id}" output "${path}" must be a structured YAML under reviews/.`, { node: id, output: path })
        }
      }
    }
    nodes.push(node)
  }

  const byId = new Map(nodes.map(node => [node.id, node]))
  for (const node of nodes) {
    // §7.4 ③: a review is only worth something when the reviewer is not the author.
    if (node.kind === 'review') {
      if (node.reviewOf === '') fail('IllegalGraph', `Review "${node.id}" needs a reviewOf target.`, { node: node.id })
      const target = byId.get(node.reviewOf)
      if (target === undefined) fail('IllegalGraph', `Review "${node.id}" reviews unknown node "${node.reviewOf}".`, { node: node.id, reviewOf: node.reviewOf })
      if (!node.needs.includes(node.reviewOf)) {
        fail('IllegalGraph', `Review "${node.id}" reviews "${node.reviewOf}", which is not one of its needs.`, { node: node.id, reviewOf: node.reviewOf })
      }
      if (target.kind === 'gate') fail('IllegalGraph', `Review "${node.id}" cannot review a gate.`, { node: node.id, reviewOf: node.reviewOf })
      if (target.owner === node.owner && review?.selfReview !== true) {
        fail('IllegalGraph', `Review "${node.id}" must not be written by its own author "${node.owner}".`, { node: node.id, owner: node.owner })
      }
    }
    for (const need of node.needs) {
      if (!byId.has(need)) fail('IllegalGraph', `Node "${node.id}" needs "${need}", which is not in the pipeline.`, { node: node.id, need })
    }
  }
  // Walk every node so a cycle anywhere is refused, not only one reachable from a root.
  for (const node of nodes) ancestorsOf(nodes, node.id)

  for (const node of nodes) {
    if (node.kind === 'gate') {
      for (const target of node.rejectTargets) {
        if (!byId.has(target)) fail('IllegalGraph', `Gate "${node.id}" rejects "${target}", which is not in the pipeline.`, { node: node.id, target })
        if (!ancestorsOf(nodes, node.id).has(target)) {
          fail('IllegalGraph', `Gate "${node.id}" rejects "${target}", which is not upstream of it.`, { node: node.id, target })
        }
      }
    }
  }

  // One Bot cannot hold two active nodes at once unless one waits for the other.
  const owners = new Map()
  for (const node of nodes) {
    if (node.kind === 'gate' || node.owner === '') continue
    if (!owners.has(node.owner)) owners.set(node.owner, [])
    owners.get(node.owner).push(node)
  }
  for (const [owner, held] of owners) {
    for (let i = 0; i < held.length; i++) {
      for (let j = i + 1; j < held.length; j++) {
        const a = held[i]
        const b = held[j]
        const ordered = ancestorsOf(nodes, a.id).has(b.id) || ancestorsOf(nodes, b.id).has(a.id)
        if (!ordered) {
          fail('IllegalGraph', `${owner} would hold two active nodes at once: ${a.id} and ${b.id}. Make one need the other.`, { owner, nodes: [a.id, b.id] })
        }
      }
    }
  }

  return {
    pipeline,
    ...(brief === '' ? {} : { brief }),
    version: Number.isInteger(def.version) ? def.version : 1,
    policyVersion: def.policyVersion === undefined ? Number.isInteger(def.version) ? def.version : 1 : Number(def.policyVersion),
    quota,
    dialog,
    ...(review === undefined ? {} : { review }),
    ...(budget === undefined ? {} : { budget }),
    dodRegistry,
    forbiddenRegistry,
    gates: nodes.filter(node => node.kind === 'gate').map(node => node.id),
    nodes,
  }
}
