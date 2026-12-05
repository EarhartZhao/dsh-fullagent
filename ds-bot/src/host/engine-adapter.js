// The engine adapter: the only place where a Run meets DS Bot. It owns the journal,
// the pump and the task dispatch map; the core stays pure and knows nothing about
// Sessions. Every write to engine state goes through `journal.commit` — the adapter
// never edits the snapshot by hand.
//
// Layout of a node's work:
//   <room.workDir>/<nodeId>/<output>   the files the node writes
//   <room.workDir>/<nodeId>/meta.json  optional {artifacts:[{path,sha256}]}
// Artifact paths in events stay node-relative (as the pipeline declares them); the
// physical file is resolved through the node that produced it.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as core from './engine/core.js'
import { createJournal } from './engine/journal.js'
import { EVENT } from './engine/events.js'
import { descendantsOf } from './engine/graph.js'
import { panel } from './engine/panel.js'
import { createPump } from './pump.js'

const ACTIVE_TASK = new Set(['queued', 'working', 'blocked'])
const DONE_TASK = new Set(['reported', 'failed', 'handback', 'lost'])
const REPORTABLE_TASK = new Set(['queued', 'working', 'blocked'])
// A task the stall scan watches: it was dispatched and has not reported yet.
const RUNNING_TASK = new Set(['queued', 'working'])
const MAX_ACTIVATE_PER_STEP = 1000
// §10.2: the same dispatch is tried three more times before the node is blocked.
const DISPATCH_BACKOFF_MS = Object.freeze([30_000, 120_000, 600_000])
// A DoD command may only run a repository script with the three documented
// placeholders. The registry itself comes from the caller, so anything that could
// reach a shell (`;`, `$()`, backticks) is refused here, not at spawn time.
const SAFE_DOD_CMD = /^node tools\/[A-Za-z0-9._-]+\.(?:mjs|cjs|js)(?: \{(?:artifact|dir|needs)\})*$/

// Returns a human-readable problem, or undefined when the definition is safe to run.
export function validatePipelineDefinition(def, { maxNodes = 200 } = {}) {
  if (def === null || typeof def !== 'object' || Array.isArray(def)) return 'pipeline must be an object'
  if (!Array.isArray(def.nodes) || def.nodes.length === 0) return 'pipeline needs nodes'
  if (def.nodes.length > maxNodes) return `pipeline has ${def.nodes.length} nodes; the limit is ${maxNodes}`
  for (const field of ['dodRegistry', 'forbiddenRegistry']) {
    const registry = def[field]
    if (registry === undefined) continue
    if (registry === null || typeof registry !== 'object' || Array.isArray(registry)) return `${field} must be an object`
    for (const [id, entry] of Object.entries(registry)) {
      const cmd = String(entry?.cmd ?? '').trim()
      if (!SAFE_DOD_CMD.test(cmd)) {
        return `${field}.${id} must run a script under tools/ with only {artifact}, {dir} or {needs} placeholders`
      }
      // `artifact:` picks the one output a `{artifact}` check reads. It stays inside the
      // node directory: the check may not be pointed at an upstream signed artifact.
      if (entry?.artifact !== undefined) {
        const target = String(entry.artifact)
        if (target === '' || target.startsWith('/') || target.split(/[\\/]/).includes('..')) {
          return `${field}.${id}.artifact must be a relative path inside the node directory`
        }
      }
    }
  }
  return undefined
}

const sha256 = text => createHash('sha256').update(text).digest('hex')
const shellQuote = value => `"${String(value).replace(/(["\\$`])/g, '\\$1')}"`
const shortHash = value => (typeof value === 'string' && value.length >= 12 ? value.slice(0, 12) : String(value ?? ''))

// A directory output is hashed as a manifest of its files, so `wireframes/` and
// `adr/` still produce one stable sha256 for the signature to bind.
export function hashPath(path) {
  if (!existsSync(path)) return undefined
  const info = statSync(path)
  if (info.isFile()) return sha256(readFileSync(path))
  const lines = []
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name)
      const rel = prefix === '' ? name : `${prefix}/${name}`
      const child = statSync(full)
      if (child.isDirectory()) walk(full, rel)
      else lines.push(`${rel} ${sha256(readFileSync(full))}`)
    }
  }
  walk(path, '')
  return sha256(lines.join('\n'))
}

// The narrow review schema: checklist items with id, status and evidence, plus the
// `sampled` list a self-review must carry (id, artifact, evidence). Sections are read
// wherever they sit; anything outside the schema is a malformed review, not a guess.
export function parseReviewYaml(text) {
  const checklist = []
  const sampled = []
  let section = null
  let current = null
  const unquote = value => {
    const trimmed = String(value ?? '').trim()
    const quoted = trimmed.match(/^(['"])(.*)\1$/)
    return quoted === null ? trimmed : quoted[2]
  }
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\s+$/, '')
    if (/^\s*(#.*)?$/.test(line)) continue
    // A top-level key opens a section; any key this schema does not read ends the one we
    // were in, so `findings:` after the checklist cannot leak in as checklist items.
    const top = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:(.*)$/)
    if (top !== null) {
      section = top[2].trim() === '' && (top[1] === 'checklist' || top[1] === 'sampled') ? top[1] : 'other'
      current = null
      continue
    }
    if (section !== 'checklist' && section !== 'sampled') continue
    const start = line.match(/^\s*-\s+id\s*:\s*(.+)$/)
    if (start !== null) {
      current = { id: unquote(start[1]) }
      ;(section === 'checklist' ? checklist : sampled).push(current)
      continue
    }
    const pair = line.match(/^\s+(id|status|evidence|artifact)\s*:\s*(.*)$/)
    if (pair !== null && current !== null) current[pair[1]] = unquote(pair[2])
  }
  if (checklist.length === 0) throw new Error('reviews/<node>.yaml needs a checklist with at least one item')
  return { checklist, ...(sampled.length === 0 ? {} : { sampled }) }
}

function defaultRunCheck({ cmd, cwd, timeoutMs }) {
  const script = cmd.match(/^\s*node\s+(?:--\S+\s+)*(\S+\.(?:mjs|cjs|js))/)
  if (script !== null) {
    const file = isAbsolute(script[1]) ? script[1] : resolve(cwd, script[1])
    // A missing script is a definition failure, never a pass: M1 day one would
    // otherwise turn every DoD green before a single check is written.
    if (!existsSync(file)) return { exitCode: 'ENOENT', missing: true, output: `missing script ${file}` }
  }
  const result = spawnSync(cmd, { cwd, shell: true, timeout: timeoutMs, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  if (result.error?.code === 'ENOENT') return { exitCode: 'ENOENT', missing: true, output: String(result.error.message ?? '') }
  const exitCode = result.status === null ? 2 : result.status
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().split('\n')[0] ?? ''
  return { exitCode, output }
}

function fillCommand(cmd, { artifact, dir, needs = [] }) {
  return String(cmd)
    .replaceAll('{artifact}', artifact === undefined ? '' : shellQuote(artifact))
    .replaceAll('{dir}', shellQuote(dir))
    // `{needs}` is the upstream node id list the DoD scripts expect, not file paths.
    .replaceAll('{needs}', shellQuote(needs.join(',')))
}

// How a task reaches another task of the run: its own id, the seats of its upstream
// nodes, and the one tool that relays a message through the engine.
function peerHint(taskId, state, node) {
  const seats = (node.needs ?? [])
    .map(need => [need, state.nodes?.[need]?.taskId])
    .filter(([, id]) => typeof id === 'string' && id !== '')
    .map(([need, id]) => `${need}=${id}`)
  // The layering says a role reports to its task line, not to the other roles, so the
  // default has to be stated here: an agent that only learns it from a refusal has
  // already spent a turn on it.
  if (state.pipeline?.dialog?.peerToPeer !== true) {
    return [
      `You are engine task "${taskId}". peer_send is disabled in this run: roles do not talk to each other directly, they report to their task line.`,
      'If you need another part of the work changed or confirmed, put it in your report — the agent that dispatched you decides what happens next.',
    ].join('\n')
  }
  const lines = [`You are engine task "${taskId}". To ask another task of this run something, use peer_send({ to, text, path }) with your own task id last in the path; the engine relays it and applies the talk budget.`]
  if (seats.length > 0) lines.push(`Upstream task seats: ${seats.join(', ')}.`)
  return lines.join('\n')
}

// A self-review has to show what it actually looked at: the engine refuses the report
// without it, so the brief must say the rule, the count and the three keys. Saying it
// only in the error would make the agent find out by failing.
function sampleRuleOf(state, node) {
  const policy = core.selfReviewPolicyOf(state, node)
  if (policy === undefined) return ''
  return `

This is a self-review: you wrote the work you are reviewing, so the engine requires sample evidence. Add a "sampled:" list with at least ${policy.required} entries, one per checklist item you actually opened:
  sampled:
    - id: <one of the checklist ids above, verbatim>
      artifact: <the file you opened>
      evidence: <path:line, or command + exit code>
Writing fewer than ${policy.required}, or naming an id that is not in the checklist, makes the engine refuse this report.`
}

function renderBrief({ pipeline, state, node, workDir, artifacts, taskId }) {
  const manager = node.mode === 'manager'
  const lines = []
  // The request comes first so an agent that reads only the top of the brief still
  // knows what the run is for. A gate never gets a dispatch; a worker's brief is
  // derived from the manager's request, so neither carries the block.
  if (node.kind !== 'gate' && typeof state.brief === 'string' && state.brief.trim() !== '') {
    lines.push("The user's request, verbatim:", '', state.brief, '', 'Everything below serves that request.')
  }
  // A redone round says why it is redone: a person asked for rework, or a gate sent it
  // back. Keyed on the runtime attempt, not the node alone, so a later activation for
  // another reason does not carry an old decision.
  const runtime = state.nodes?.[node.id]
  const rework = runtime?.lastRework
  const rejection = runtime?.lastRejection
  const attempt = runtime?.attempt ?? 0
  if (rework !== undefined && rework !== null && attempt === (rework.attempt ?? 0) + 1) {
    const note = String(rework.note ?? '').trim()
    lines.push(
      `This is rework attempt ${attempt} requested by the user${note === '' ? '' : `: ${note}`}${/[.。!！?？]$/.test(note) ? '' : '.'} Redo this node; the previous result is no longer final.`,
      '',
    )
  } else if (rejection !== undefined && rejection !== null && attempt === (rejection.attempt ?? 0) + 1) {
    const note = String(rejection.note ?? '').trim()
    const sentence = note === ''
      ? `Previous attempt was rejected at gate ${rejection.gateId}: ${rejection.reasonCode ?? 'rejected'}.`
      : `Previous attempt was rejected at gate ${rejection.gateId}: ${rejection.reasonCode ?? 'rejected'} — ${note}${/[.。!！?？]$/.test(note) ? '' : '.'}`
    lines.push(`${sentence} Fix exactly what the reviewer named; the other outputs may be reused if they still match.`, '')
  }
  lines.push(
    `Engine run "${state.runId}" of pipeline "${pipeline?.pipeline ?? ''}", node "${node.id}" (${node.kind}).`,
    `You are the ${node.owner} agent responsible for this node. Work inside ${workDir}.`,
    node.kind === 'review'
      ? `Review the upstream work of "${node.reviewOf}". Write reviews/${node.id}.yaml with exactly these checklist ids, verbatim: ${node.checklist.join(', ')}.
Each item is three lines: "- id: <id>", "status: pass|fail", "evidence: <path:line or command + exit code>". No item may be missing or added.
The checklist block may appear anywhere in the file; any other top-level key (for example "findings:" or "strengths:") ends it, so put other sections before or after — putting the checklist last is simplest.${sampleRuleOf(state, node)}`
      : manager
        ? [
            'You are the manager of this node: do not do the detailed work yourself.',
            'Split it with worker_spawn({ title, brief }). Each call starts one worker; worker_list() shows the remaining slots and every worker\'s status.',
            'Each worker runs in its own folder; when it finishes, its result arrives in this conversation as a message.',
            `When every worker has reported, aggregate their output into exactly these files yourself: ${node.outputs.join(', ')}.`,
            'If worker_spawn is refused with { ok: false, code: "WorkerLimitExceeded" }, do not retry the same split; wait for a running worker to report first.',
          ].join('\n')
        : `Write exactly these outputs, no more and no less: ${node.outputs.join(', ')}.`,
    node.needs.length > 0 ? `This node needs: ${node.needs.join(', ')}. Read their outputs before you start.` : 'This is a root node; no upstream work.',
  )
  if (typeof taskId === 'string' && taskId !== '') lines.push(peerHint(taskId, state, node))
  if (artifacts.length > 0) {
    lines.push('Upstream artifacts already accepted:')
    for (const item of artifacts) {
      lines.push(`- ${item.path} (${item.node}${item.sha256 === null ? '' : `, sha256 ${shortHash(item.sha256)}`})`)
    }
  }
  if ((node.dod?.machine ?? []).length > 0) lines.push(`DoD checks: ${(node.dod.machine ?? []).join(', ')}.`)
  if ((node.dod?.machine ?? []).some(id => !id.startsWith('file:'))) {
    lines.push('The engine runs these checks itself when you finish; do not fake their output.')
  }
  if ((node.dod?.forbidden ?? []).length > 0) lines.push(`Forbidden: ${node.dod.forbidden.map(item => item.rule).join(', ')}.`)
  lines.push('When the work is done, end your turn with a short summary. The engine verifies the files, records their hashes and advances the run; you do not report status yourself.')
  return lines.join('\n')
}

export function createEngineAdapter({
  rt,
  room,
  pipeline,
  dir,
  root,
  toolsDir,
  // The task line this run is and the main agent that built it. Both are optional: a run
  // started without them is its own line (`line = runId`) and has no owner.
  line,
  ownerBot,
  journal: givenJournal,
  now = () => Date.now(),
  runId = () => `run-${now()}`,
  hashFile = hashPath,
  runCheck,
  readReview,
  startTask,
  groupSessionFor,
  notify,
  save,
  warn,
  materialize = true,
  gateTimeoutMs = 6 * 60 * 60 * 1000,
  // A dispatched task that sends no event and changes no file for this long while no
  // turn runs is treated as hung: the host will never settle it. 0 turns the scan off.
  stallTimeoutMs = 10 * 60 * 1000,
  stallScanMs = 60 * 1000,
  // A seat that keeps taking steps in one turn without settling is stopped: 200 steps is
  // far beyond any real node (a 20 KB review took 37) and still bounds a runaway turn.
  turnStepLimit = 200,
  // The turn watch: a turn that writes nothing for long is first called out, then ended.
  // A real 49-minute turn (44 steps, 61 tool calls, zero files, 88K tokens) showed why a
  // low step cap cannot be the answer — normal reviews take 37 steps and a heavy node 70
  // minutes — so silence is measured by the node directory, not by step count.
  turnWatchWarnMs = 30 * 60 * 1000,
  turnWatchLimitMs = 90 * 60 * 1000,
  setTimer,
  clearTimer,
} = {}) {
  if (givenJournal === undefined && (typeof dir !== 'string' || dir === '')) {
    throw new Error('createEngineAdapter needs a run directory or a journal')
  }
  const journal = givenJournal ?? createJournal({ dir, now })
  journal.load()
  const runDir = givenJournal?.dir ?? dir
  // The pipeline's DoD commands are relative to the repository root (`node tools/x.mjs`).
  // Default to the checkout this plugin lives in; a packaged install can pass `root`.
  const ownRoot = fileURLToPath(new URL('../../..', import.meta.url))
  const scriptRoot = root ?? (toolsDir === undefined
    ? (existsSync(join(ownRoot, 'tools')) ? ownRoot : process.cwd())
    : resolve(toolsDir, '..'))
  const taskFile = join(runDir, 'tasks.json')

  // Engine task id -> the DS Bot task it was dispatched as. Persisted so a restart
  // can still match `task.completed` back to the right node without re-dispatching.
  const dispatched = new Map()
  try {
    const saved = JSON.parse(readFileSync(taskFile, 'utf8'))
    for (const [key, value] of Object.entries(saved)) dispatched.set(key, value)
  } catch {
    // no map yet, or a torn file: dispatch writes the file again on the next task
  }
  // The sessions the budget meter sums: every seat this adapter dispatched, kept across
  // continuations so a run that replaced a seat still counts what the old one spent. A run
  // rebuilt in a fresh process starts its meter at zero: the stream it folds is only what
  // this process sees (see the budget section below).
  const budgetSeats = new Set(
    [...dispatched.values()].map(mapping => mapping?.sessionId).filter(id => typeof id === 'string' && id !== ''),
  )
  // Engine task id -> a dispatch that failed and waits for its backoff slot.
  const retryFile = join(runDir, 'retries.json')
  const retries = new Map()
  try {
    const saved = JSON.parse(readFileSync(retryFile, 'utf8'))
    for (const [key, value] of Object.entries(saved)) {
      if (Number.isFinite(value?.nextAt) && value.effect !== undefined) retries.set(key, value)
    }
  } catch {
    // no failed dispatch yet
  }
  // Gates already reminded once; a decision clears the entry so a later open can remind again.
  // Managers whose seat ended while workers were still running. Their relay wakes a
  // fresh round with the accumulated summaries; the engine task id never changes.
  const waitingManagers = new Map()
  const pendingRelays = new Map()
  // Kept as defence in depth: the synchronous "any active child?" check already makes
  // two relays unable to both start a continuation, so removing this flag does not
  // turn a test red. I-N13 covers the observable rule (one continuation per batch).
  const renewedManagers = new Set()
  // Host task ids and sessions replaced by a continuation or a rebuild. Their events
  // must never be mapped to the new seat: in a real host every event carries its
  // title, so the title alone would match the new round (same task id).
  const retired = new Set()
  // Engine task ids whose host task is being created. The host emits task events
  // while startTask runs, before the mapping exists; those are expected, not noise.
  const dispatching = new Set()
  const gateReminders = new Set()
  // Gate id -> the deadline armed when it opened. The adapter clock and the journal
  // clock are the same in production; keeping the moment here also makes the delay
  // exact when a test injects its own clock.
  const gateDeadlines = new Map()
  // Gate ids whose changed artifacts were already announced in this open epoch, so
  // several changes (or several files) notify once, not once per change.
  const gateChangeNotified = new Set()
  // Node id -> when the adapter first saw its task hung. This is an observation about
  // the host, not a fact of the run, so it stays out of the journal (the panel reads it
  // as an overlay and it clears the moment the node moves).
  const stalledNodes = new Map()
  // Node ids already announced for the current stall episode: one log and one notice per
  // episode, however many scans look at the same hung task.
  const stallWarned = new Set()
  // Did this process ever dispatch a task of this run, or receive one of its task events?
  // A run recovered from tasks.json alone is a room from an earlier life: nothing here
  // drives it, so the stall scan must leave it alone instead of "recovering" dead runs.
  let active = false

  function clearStall(nodeId) {
    if (nodeId === undefined) return
    stalledNodes.delete(nodeId)
    stallWarned.delete(nodeId)
  }

  // A node works in its own directory under the run directory: the DoD scripts find
  // run.json by walking up from there, and `<runDir>/<nodeId>/meta.json` is where the
  // adapter looks when a task reports.
  const nodeDirOf = nodeId => join(runDir, nodeId)

  const log = message => {
    if (warn !== undefined) warn(message)
    else rt?.warn?.(`ds-bot: engine: ${message}`)
  }

  function saveMap() {
    mkdirSync(runDir, { recursive: true })
    const plain = Object.fromEntries(dispatched)
    const temp = `${taskFile}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(plain, null, 2))
    renameSync(temp, taskFile)
  }

  function saveRetries() {
    mkdirSync(runDir, { recursive: true })
    const temp = `${retryFile}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(Object.fromEntries(retries), null, 2))
    renameSync(temp, retryFile)
  }

  function nodeOf(nodeId) {
    return journal.state().pipeline?.nodes?.find(node => node.id === nodeId)
  }

  // Artifact paths are node-relative; find the node that owns one. A registered
  // artifact knows its owner; before the first report, search the declared outputs.
  function physicalOf(state, path) {
    const owner = state.artifacts[path]?.nodeId
    if (owner !== undefined) return join(nodeDirOf(owner), path)
    for (const node of state.pipeline?.nodes ?? []) {
      if ((node.outputs ?? []).includes(path)) return join(nodeDirOf(node.id), path)
    }
    return join(runDir, path)
  }

  // What a node claims it produced. meta.json is the node's own declaration; the
  // output list from the pipeline is the contract the closure check compares it to.
  function artifactListOf(node) {
    const nodeDir = nodeDirOf(node.id)
    try {
      const meta = JSON.parse(readFileSync(join(nodeDir, 'meta.json'), 'utf8'))
      const declared = (Array.isArray(meta.artifacts) ? meta.artifacts : [])
        .map(item => String(item?.path ?? '').trim()).filter(path => path !== '')
      if (declared.length > 0) return { dir: nodeDir, paths: declared }
    } catch {
      // no meta.json: fall back to the declared outputs and let the closure check talk
    }
    return { dir: nodeDir, paths: [...node.outputs] }
  }

  function upstreamArtifacts(state, node) {
    const out = []
    for (const need of node.needs) {
      const upstream = state.nodes[need]
      if (upstream === undefined) continue
      for (const path of upstream.outputs) {
        const full = physicalOf(state, path)
        if (!existsSync(full)) continue
        out.push({ node: need, path, full, sha256: state.artifacts[path]?.sha256 ?? null })
      }
    }
    return out
  }

  function view() {
    const state = journal.state()
    const stalled = node => node.status === 'active' && stalledNodes.get(node.id) !== undefined
    const nodes = state.nodeOrder.map(id => state.nodes[id]).filter(Boolean).map(node => ({
      id: node.id,
      kind: node.kind,
      owner: node.owner,
      status: node.status,
      // The stall is the adapter's observation, not a journal fact: the panel and the
      // view report it while it holds and drop it as soon as the node moves.
      blockedReason: stalled(node) ? 'stalled' : node.blockedReason,
      interrupted: node.interrupted ?? null,
      attempt: node.attempt,
      taskId: node.taskId,
      group: stalled(node) ? 'stalled' : (node.blockedReason === null ? null : core.blockedGroupOf(node.blockedReason)),
      artifacts: node.artifacts.map(item => ({ path: item.path, sha256: item.sha256 })),
    }))
    const gates = Object.values(state.gates).map(gate => {
      // `changed` compares what the card was opened with against what is registered
      // now. It is a display fact; the signature itself is still checked by the core.
      const changedPaths = new Set((gate.baseline ?? [])
        .filter(item => (state.artifacts[item.path]?.sha256 ?? null) !== item.sha256)
        .map(item => item.path))
      // For an open gate `bound` is what a signature would cover now (the registered
      // hash, not the opened-time baseline); `changed` says the baseline moved.
      const bound = gate.decision?.bound
        ? gate.decision.bound.map(item => ({ path: item.path, sha256: item.sha256, changed: changedPaths.has(item.path) }))
        : (gate.baseline ?? []).map(item => ({
            path: item.path,
            sha256: state.artifacts[item.path]?.sha256 ?? item.sha256,
            changed: changedPaths.has(item.path),
          }))
      return {
        gateId: gate.id,
        state: gate.state,
        ask: gate.ask.map(item => ({ q: item.q, ifRejected: item.ifRejected })),
        binds: gate.binds,
        bound,
        ifRejected: gate.ask.map(item => item.ifRejected),
        hashPreview: bound.map(item => shortHash(item.sha256)).join(' · '),
        changed: changedPaths.size > 0,
        // Who reviewed self-authored work under this gate, and how much each sampled. On
        // the card before a decision, because that is when a person needs it.
        selfReview: core.selfReviewUnder(state, gate.id),
        decision: gate.decision === null
          ? null
          : { by: gate.decision.by, note: gate.decision.note ?? null, selfReview: gate.decision.selfReview ?? [] },
      }
    })
    const attention = Object.values(state.attention)
      .filter(item => item.answered === null)
      .map(item => ({ id: item.id, nodeId: item.nodeId, question: item.question, options: item.options, reason: item.reason }))
    const count = status => nodes.filter(node => node.status === status).length
    return {
      runId: state.runId,
      // A run is one task line, built by one main agent. An old journal reads as its own
      // line with no owner, which is what the overview then shows.
      taskLine: state.line ?? state.runId ?? null,
      ownerBot: state.ownerBot ?? null,
      pipeline: state.pipeline?.pipeline ?? null,
      policyVersion: state.policyVersion,
      status: state.status,
      progress: {
        total: nodes.length,
        passed: count('passed'),
        active: count('active'),
        blocked: count('blocked'),
        stale: count('stale'),
        changesRequested: count('changes_requested'),
      },
      nodes,
      gates,
      cards: gates,
      attention,
      // Is anything in this run alive in *this* process? A run recovered from its journal
      // alone is a room from an earlier life: the host shows it, but nothing here drives
      // it, and the overview must say so instead of reporting it as running.
      driven: active,
      panel: panel(state, { now: now(), stalled: stalledNodes }),
      tasks: Object.values(state.tasks).map(task => {
        const mapping = dispatched.get(task.id)
        const sessionId = mapping?.sessionId ?? null
        const lastHeard = sessionId === null ? undefined : heard.get(sessionId)
        const lastSaid = sessionId === null ? undefined : saidOf(sessionId)
        return {
          taskId: task.id,
          nodeId: task.nodeId,
          status: task.status,
          generation: task.generation,
          // A worker can wait for a host seat while its node keeps running; this is where
          // that wait is visible without pretending the node is blocked.
          blockedReason: task.blockedReason ?? null,
          depth: task.depth ?? 1,
          parentTaskId: task.parentTaskId ?? null,
          // Someone stopped this task, as opposed to the agent giving up on its own.
          interrupted: task.interrupted ?? null,
          rtTaskId: mapping?.rtTaskId ?? null,
          // Where the seat runs and what it last said: one line, so the room panel can show
          // "this seat is doing X right now" without anyone opening the Bot's own chat.
          sessionId,
          lastEventAt: lastHeard ?? null,
          lastText: lastSaid === undefined ? null : lastSaid.text,
        }
      }),
    }
  }

  // `room.engine` is a projection, not a second source of truth: it is rebuilt from
  // the journal after every step so the panel and the gate card never drift.
  function sync() {
    const model = view()
    if (!materialize || room === undefined || room === null) return model
    room.engine = { ...model, updatedAt: now() }
    return model
  }

  // Engine tasks run confined by default. The fence is DSH's: the session's cwd is the
  // workspace-write root, and that cwd is the task's workdir, so a worker can write its
  // own folder and nothing else. A node may ask for a different preset explicitly; a
  // wider one is written to the log with the node that asked.
  async function applyTaskSandbox(node, taskId, sessionId) {
    const wanted = node.sandbox ?? 'workspace-write'
    if (typeof rt?.setSessionPreset !== 'function') {
      log(`no per-session permission service: ${taskId} keeps its Bot preset`)
      return
    }
    try {
      await rt.setSessionPreset(sessionId, wanted)
      if (node.sandbox !== undefined) log(`node ${node.id} asks for sandbox ${wanted}; ${taskId} runs with it`)
    } catch (error) {
      log(`sandbox ${wanted} for ${taskId} not applied: ${error?.message ?? error}`)
    }
  }

  async function persist() {
    if (save !== undefined) await save()
    else await rt?.save?.()
  }

  function notifyUser(text, card) {
    if (notify !== undefined) return notify(text, card)
    if (typeof rt?.notifyUser === 'function') return rt.notifyUser(text, card === undefined ? {} : { card })
    if (room !== undefined && typeof rt?.logRoom === 'function') {
      return rt.logRoom(room, { who: 'DS Bot', kind: 'notice', reason: 'engine', text, ...(card === undefined ? {} : { card }) })
    }
    rt?.warn?.(`ds-bot: engine: ${text}`)
  }

  function cardOf(gateId) {
    return view().cards.find(card => card.gateId === gateId)
  }

  async function openGate(effect) {
    const state = journal.state()
    const gate = state.gates[effect.gateId]
    const card = cardOf(effect.gateId) ?? { gateId: effect.gateId, ask: effect.ask ?? [], binds: effect.binds ?? [], bound: [], ifRejected: effect.ifRejected ?? [], hashPreview: '' }
    const questions = (gate?.ask ?? effect.ask ?? []).map(item => `- ${item.q}（不签：${item.ifRejected}）`).join('\n')
    const changed = card.changed === true ? '\n工件已变更，请重新确认。' : ''
    notifyUser(`门禁 ${effect.gateId} 待你决定。\n${questions}\n绑定工件：${(gate?.binds ?? effect.binds ?? []).join(', ')}${changed}`, card)
    if (gateTimeoutMs > 0) {
      // Every open is a new waiting epoch: a gate that was staled and came back must
      // get the full timeout again, not the deadline it had before it closed.
      const deadline = now() + gateTimeoutMs
      gateDeadlines.set(effect.gateId, deadline)
      gateReminders.delete(effect.gateId)
      gateChangeNotified.delete(effect.gateId)
      pump.arm(deadline)
    }
  }

  function formatWait(ms) {
    return ms >= 3_600_000 ? `${(ms / 3_600_000).toFixed(1)} 小时` : `${Math.max(1, Math.round(ms / 60_000))} 分钟`
  }

  // A gate nobody answered is the delay a person needs to hear about once. The check
  // also re-arms the pump to the earliest open deadline every pass.
  function gateTimeoutsDue() {
    if (!(gateTimeoutMs > 0)) return false
    const state = journal.state()
    let notified = false
    for (const gate of Object.values(state.gates)) {
      if (gate.state !== 'open') {
        gateDeadlines.delete(gate.id)
        gateReminders.delete(gate.id)
        continue
      }
      if (gateReminders.has(gate.id)) continue
      const due = gateDeadlines.get(gate.id)
        ?? (Number.isFinite(gate.openedAt) ? gate.openedAt + gateTimeoutMs : null)
      if (due === null) continue
      if (due > now()) {
        gateDeadlines.set(gate.id, due)
        pump.arm(due)
        continue
      }
      gateReminders.add(gate.id)
      const blocked = descendantsOf(state.pipeline?.nodes ?? [], gate.id).length
      notifyUser(`门禁 ${gate.id} 已等待 ${formatWait(Math.max(0, now() - gate.openedAt))}：${gate.ask.length} 个问题待你决定，签了能放行 ${blocked} 个节点。`)
      notified = true
    }
    return notified
  }

  // §8.4: an open gate whose bound file changed under the card. One notice per
  // changed set; signing still uses the current hashes and the core compares them.
  function noticeGateChanges() {
    const state = journal.state()
    for (const gate of Object.values(state.gates)) {
      if (gate.state !== 'open') {
        gateChangeNotified.delete(gate.id)
        continue
      }
      const changed = (gate.baseline ?? []).filter(item => (state.artifacts[item.path]?.sha256 ?? null) !== item.sha256)
      if (changed.length === 0) {
        gateChangeNotified.delete(gate.id)
        continue
      }
      if (gateChangeNotified.has(gate.id)) continue
      gateChangeNotified.add(gate.id)
      notifyUser(`门禁 ${gate.id} 绑定的工件已变更，请重新确认后再签：${changed.map(item => item.path).join(', ')}`)
    }
  }

  // Who may split: every work node's task, up to the run's depth budget. A review or a
  // gate never has subordinates, and a task already at the limit would be refused anyway.
  function canSpawnOf(node, effect) {
    if (node?.kind !== 'work') return false
    const limit = journal.state()?.pipeline?.quota?.depth ?? 2
    return (effect.depth ?? 1) < limit
  }

  async function dispatchTask(effect) {
    const state = journal.state()
    const node = nodeOf(effect.node)
    if (node === undefined) throw new Error(`unknown node "${effect.node}"`)
    const worker = effect.parentTaskId !== undefined && effect.parentTaskId !== null
    const taskRecord = state.tasks[effect.taskId]
    const dispatcher = startTask ?? rt?.startTask
    if (typeof dispatcher !== 'function') {
      // A host without task dispatch (the seam harness) can still activate nodes;
      // refusing to invent a task keeps the node visibly active instead of failed.
      log(`no task dispatcher for ${effect.taskId}; node ${effect.node} stays active`)
      return undefined
    }
    // A worker is an agent session of its own, so it takes a host seat before that session
    // exists — the same counter the node seats use, keyed by the worker task id (the parent
    // id already carries the node, so this is (run, node, worker)). A refusal creates no
    // session: the task stays in the journal as `queued` with `blockedReason: 'quota'`, the
    // wait is written once, and the pump asks again when a seat comes free. Queuing it in
    // the journal rather than in this process's memory is what keeps a restart from losing
    // the request, and it is how a node waits too.
    if (worker) {
      const gate = rt?.engineGate
      if (gate !== undefined && typeof gate.acquire === 'function') {
        const since = Number.isFinite(taskRecord?.startedAt) ? taskRecord.startedAt : now()
        const verdict = gate.acquire(gateKey(), effect.taskId, since)
        if (verdict.ok === false) {
          if (taskRecord?.blockedReason !== 'quota') {
            commit((snapshot) => core.gateBlocked(snapshot, {
              nodeId: effect.node,
              taskId: effect.taskId,
              reason: 'host-limit',
              running: verdict.running,
              limit: verdict.limit,
              at: now(),
            }))
            log(`task ${effect.taskId} waits for a host seat (${verdict.running}/${verdict.limit})`)
            sync()
          }
          return undefined
        }
        if (taskRecord?.blockedReason === 'quota') {
          // Its wait is over; clearing the mark keeps a running worker out of the queue.
          commit(() => [{ kind: EVENT.QUOTA_RELEASED, nodeId: effect.node, taskId: effect.taskId, at: now() }])
        }
      }
    }
    // The pipeline names a role (产品/前端/…); findBot resolves an id or a name, the way
    // every other host lookup does. botOf alone would refuse the role name.
    const find = rt?.findBot ?? rt?.botOf
    const bot = find === undefined ? undefined : find(effect.agentId)
    if (bot === undefined && rt?.botOf !== undefined) throw new Error(`unknown agent "${effect.agentId}": no Bot on the team is named or plays that role`)
    let sessionId
    if (typeof rt?.groupSessionFor === 'function') {
      // groupSessionFor answers { id, brief }; a task needs the id alone.
      const got = await rt.groupSessionFor(room, bot)
      sessionId = got?.id ?? got
    } else if (groupSessionFor !== undefined) sessionId = await groupSessionFor(effect.agentId, room)
    else if (room?.sessions?.[effect.agentId] !== undefined) sessionId = room.sessions[effect.agentId]
    else if (typeof rt?.sessionOfRoom === 'function') sessionId = rt.sessionOfRoom(room)
    else sessionId = room?.id
    if (sessionId === undefined) throw new Error(`no Session for "${effect.agentId}"`)
    // A worker writes in its own subdirectory: the parent's artifacts and the
    // worker's partial output never share a folder.
    const workdir = worker
      ? join(nodeDirOf(node.id), 'workers', String(effect.taskId).replace(/[\\/]/g, '_'))
      : nodeDirOf(node.id)
    mkdirSync(workdir, { recursive: true })
    // A nested manager is a spawned task too, but it still gets the manager brief:
    // what makes it a manager is `mode`, not where the dispatch came from.
    const managerTask = (effect.mode ?? node.mode) === 'manager'
    const brief = worker && !managerTask
      ? [
          `You are a worker of manager task ${effect.parentTaskId} in node "${node.id}" (pipeline "${state.pipeline?.pipeline ?? ''}").`,
          taskRecord?.title ? `Task: ${taskRecord.title}` : '',
          taskRecord?.brief ? String(taskRecord.brief) : '',
          `Work inside ${workdir}. Write only the files this task needs; the manager aggregates them.`,
          'When done, end your turn with a short summary. The engine relays it to the manager.',
          peerHint(effect.taskId, state, node),
        ].filter(Boolean).join('\n')
      : renderBrief({
          pipeline: state.pipeline,
          state,
          node,
          workDir: workdir,
          artifacts: upstreamArtifacts(state, node),
          taskId: effect.taskId,
        })
    const continuation = Array.isArray(effect.continuation) ? effect.continuation : undefined
    const finalBrief = continuation === undefined
      ? brief
      : `${brief}\n\nYour earlier turn in this manager task ended while its workers were still running. Their results are now in:\n${continuation.map((text, index) => `${index + 1}. ${text}`).join('\n')}\nNow aggregate them into exactly these files yourself: ${node.outputs.join(', ')} and end your turn. If a worker failed, decide whether to spawn a replacement or report the failure upstream.`
    const title = worker ? `[${effect.taskId}] worker of ${effect.parentTaskId}` : `[${effect.taskId}] ${node.id}`
    dispatching.add(effect.taskId)
    let started
    try {
      // `memoryless`: the seat is a sub-agent, so the host must not put the Bot's memory
      // in front of it. Set here, at creation, because the seat's first turn can start
      // before this adapter has recorded the task in its own map.
      started = await dispatcher(sessionId, { title, brief: finalBrief, workdir, memoryless: true })
    } catch (error) {
      dispatching.delete(effect.taskId)
      throw error
    }
    const rtTaskId = started?.task?.id ?? started?.id ?? started
    const nextSessionId = started?.sessionId ?? sessionId
    budgetSeats.add(nextSessionId)
    await applyTaskSandbox(node, effect.taskId, nextSessionId)
    // A continuation or a rebuild replaces the seat for the same engine task. The
    // replaced host ids are retired so their late events cannot report for the new one.
    const previous = dispatched.get(effect.taskId)
    if (previous !== undefined) {
      if (previous.rtTaskId !== undefined && previous.rtTaskId !== rtTaskId) retired.add(previous.rtTaskId)
      if (previous.sessionId !== undefined && previous.sessionId !== nextSessionId) retired.add(previous.sessionId)
    }
    dispatched.set(effect.taskId, {
      rtTaskId,
      nodeId: node.id,
      botId: bot?.id ?? effect.agentId,
      sessionId: nextSessionId,
      workDir: workdir,
      title,
      parentTaskId: worker ? effect.parentTaskId : null,
      depth: effect.depth ?? 1,
      mode: effect.mode ?? 'worker',
      nodeKind: node.kind,
      canSpawn: canSpawnOf(node, effect),
      at: now(),
      // The stall scan measures silence from here; a real event moves it forward.
      lastEventAt: now(),
    })
    dispatching.delete(effect.taskId)
    active = true
    saveMap()
    // A work node's task may split; a review or a gate may not, and a task already at the
    // depth limit would only be refused. Those sessions get no worker tools at all, so a
    // model is never shown a door that is bolted shut.
    if (canSpawnOf(node, effect)) {
      try {
        await rt?.attachWorkerTools?.(started?.sessionId ?? sessionId)
      } catch (error) {
        log(`worker tools for ${effect.taskId} not attached: ${error?.message ?? error}`)
      }
    }
    // Every seat may talk to the other tasks of the run; the engine relays it.
    try {
      await rt?.attachPeerTools?.(started?.sessionId ?? sessionId)
    } catch (error) {
      log(`peer tools for ${effect.taskId} not attached: ${error?.message ?? error}`)
    }
    return rtTaskId
  }

  // A worker's report goes back into the manager's own task session, as a message the
  // manager reasons about next turn. The parent link is only in the engine's map.
  async function relayToParent(effect) {
    const parentId = effect.parentTaskId
    const pending = pendingRelays.get(parentId) ?? []
    pending.push(String(effect.text ?? ''))
    pendingRelays.set(parentId, pending)
    const state = journal.state()
    const activeChildren = Object.values(state.tasks)
      .filter(child => child.parentTaskId === parentId && ['queued', 'working', 'lost'].includes(child.status))
    // While any child still runs, this summary only waits in the batch: waking the
    // manager once per worker would make it aggregate incomplete output.
    if (activeChildren.length > 0) return
    const parentTask = state.tasks[parentId]
    if (parentTask === undefined) {
      pendingRelays.delete(parentId)
      waitingManagers.delete(parentId)
      return
    }
    const waiting = waitingManagers.get(parentId)
    if (waiting === undefined) {
      // The manager's seat is still alive: deliver the batch as one message.
      const parent = dispatched.get(parentId)
      if (parent === undefined || parent.sessionId === undefined) {
        log(`relay for ${effect.taskId} dropped: parent ${parentId} has no session`)
        pendingRelays.delete(parentId)
        return
      }
      if (typeof rt?.deliver !== 'function') {
        log(`relay for ${effect.taskId} dropped: the host has no deliver`)
        pendingRelays.delete(parentId)
        return
      }
      try {
        await rt.deliver({
          toId: parent.botId,
          sessionId: parent.sessionId,
          role: 'task-report',
          taskId: parent.rtTaskId,
          text: pending.join('\n'),
        })
        pendingRelays.delete(parentId)
      } catch (error) {
        log(`relay for ${effect.taskId} to ${parentId} failed: ${error?.message ?? error}`)
      }
      return
    }
    // The seat that spawned the workers has ended: continue the same manager task
    // under the same engine task id. One continuation per waiting epoch.
    if (renewedManagers.has(parentId)) return
    if (pending.length === 0) return
    renewedManagers.add(parentId)
    waitingManagers.delete(parentId)
    pendingRelays.delete(parentId)
    const continuationEffect = {
      taskId: parentId,
      node: waiting.nodeId,
      agentId: waiting.agentId,
      mode: 'manager',
      parentTaskId: parentTask.parentTaskId ?? null,
      depth: parentTask.depth ?? 1,
      continuation: [...pending],
    }
    try {
      await dispatchTask(continuationEffect)
    } catch (error) {
      log(`continuation of ${parentId} failed: ${error?.message ?? error}`)
      await scheduleRetry(continuationEffect, error)
    }
  }

  // A dispatch that throws must not leave the node active with a task nobody runs:
  // fold it into a failed report so the node shows up as blocked for a person.
  async function failNode(nodeId, taskId, reason) {
    try {
      const produced = journal.commit((snapshot) => core.report(snapshot, {
        nodeId,
        taskId,
        kind: 'failed',
        evidence: { reason: String(reason).slice(0, 500) },
        at: now(),
      }))
      await runEffects(produced)
      notifyUser(`节点 ${nodeId} 没能派单：${String(reason).slice(0, 200)}`)
    } catch (error) {
      log(`marking ${taskId} failed after a dispatch error also failed: ${error?.message ?? error}`)
    }
  }

  // §10.2: a failed dispatch waits 30s / 2min / 10min and is tried again; only after
  // all three waits fail does the node block. A permanent configuration error (unknown
  // agent, no Session) would never succeed, so it fails at once instead of wasting
  // twelve minutes.
  function permanentDispatchError(error) {
    return /unknown agent|no Session|not a member|Unknown group chat|no task dispatcher/i.test(String(error?.message ?? error))
  }

  async function scheduleRetry(effect, error) {
    const count = (retries.get(effect.taskId)?.count ?? 0) + 1
    if (permanentDispatchError(error) || count > DISPATCH_BACKOFF_MS.length) {
      retries.delete(effect.taskId)
      saveRetries()
      await failNode(effect.node, effect.taskId, error?.message ?? error)
      return
    }
    const delay = DISPATCH_BACKOFF_MS[count - 1]
    retries.set(effect.taskId, {
      effect,
      count,
      nextAt: now() + delay,
      lastError: String(error?.message ?? error).slice(0, 300),
    })
    saveRetries()
    pump.arm(now() + delay)
    log(`dispatch of ${effect.taskId} failed (attempt ${count}/${DISPATCH_BACKOFF_MS.length}); retry in ${Math.round(delay / 1000)}s: ${error?.message ?? error}`)
  }

  // A worker whose seat was not free is already in the journal as `queued`; this scan
  // dispatches it as soon as the shared gate admits it. The gate serves the earliest ask
  // across nodes and workers, so it is not "workers first" or "nodes first".
  async function dispatchQueuedWorkers() {
    const gate = rt?.engineGate
    if (gate === undefined || typeof gate.acquire !== 'function') return false
    const state = journal.state()
    if (state.status !== 'running') return false
    let progressed = false
    for (const task of Object.values(state.tasks ?? {})) {
      if (task.parentTaskId === null || task.parentTaskId === undefined) continue
      if (task.status !== 'queued') continue
      // Already dispatched (or rebuilt through its own path): never start a second session.
      if (dispatched.has(task.id)) continue
      const node = state.nodes[task.nodeId]
      if (node === undefined || node.status !== 'active') continue
      const effect = {
        taskId: task.id,
        node: task.nodeId,
        agentId: task.owner,
        mode: task.mode ?? 'worker',
        parentTaskId: task.parentTaskId,
        depth: task.depth ?? 2,
      }
      try {
        const started = await dispatchTask(effect)
        if (started !== undefined) progressed = true
      } catch (error) {
        log(`dispatch of queued worker ${task.id} failed: ${error?.message ?? error}`)
        await scheduleRetry(effect, error)
      }
    }
    return progressed
  }

  async function retryDue() {
    if (retries.size === 0) return false
    let progressed = false
    for (const [taskId, entry] of retries) {
      if (entry.nextAt > now()) {
        pump.arm(entry.nextAt)
        continue
      }
      const node = nodeOf(entry.effect.node)
      const task = journal.state().tasks[taskId]
      if (node === undefined || task === undefined || !ACTIVE_TASK.has(task.status)) {
        retries.delete(taskId)
        saveRetries()
        continue
      }
      try {
        await dispatchTask(entry.effect)
        retries.delete(taskId)
        saveRetries()
        progressed = true
      } catch (error) {
        await scheduleRetry(entry.effect, error)
      }
    }
    return progressed
  }

  // Newest mtime under a node directory. A shallow, capped walk: this runs on every
  // scan, and the answer only has to show whether anything moved at all.
  function latestChangeUnder(workdir) {
    if (typeof workdir !== 'string' || workdir === '') return 0
    let latest = 0
    let seen = 0
    const walk = (dir, depth) => {
      if (depth > 6 || seen >= 2000) return
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (seen++ >= 2000) return
        if (entry.name === '.git' || entry.name === 'node_modules') continue
        const full = join(dir, entry.name)
        try {
          const info = statSync(full)
          if (info.mtimeMs > latest) latest = info.mtimeMs
        } catch {
          continue
        }
        if (entry.isDirectory()) walk(full, depth + 1)
      }
    }
    walk(workdir, 0)
    return latest
  }

  // A worker's delivery is its own files: meta.json declares them, and a round whose
  // turn died after writing them has in fact delivered. Anything less is not a report.
  function workerFilesReady(mapping) {
    const dir = mapping.workDir ?? runDir
    let declared
    try {
      const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'))
      declared = (Array.isArray(meta.artifacts) ? meta.artifacts : [])
        .map(item => String(item?.path ?? '').trim()).filter(path => path !== '')
    } catch {
      return false
    }
    return declared.length > 0 && declared.every(path => existsSync(join(dir, path)))
  }

  function turnInFlight(sessionId) {
    const live = typeof rt?.live?.get === 'function' ? rt.live.get(sessionId) : undefined
    return live?.turn !== undefined || live?.retrying === true
  }

  // The host can end a round without ever sending its completion: a background job that
  // never exits keeps every settle gate closed, and the node then stays active for ever.
  // This is the fallback that reads the disk instead of waiting: an event-less, file-less
  // task with no turn running for `stallTimeoutMs` is hung. Recover from the files when
  // they already pass, otherwise record the loss the host never reported and dispatch the
  // node again. It never overrides the manual recheck / retry / harvest entries.
  async function stallDue() {
    if (!(stallTimeoutMs > 0)) return false
    // Only a run this process really drives can be watched: a run merely replayed from
    // tasks.json has no task here to be hung.
    if (!active) return false
    if (journal.state().status !== 'running') return false
    // Without the live map the host cannot say whether a turn is running; a wrong
    // stalled verdict would end live work, so the scan stays off.
    if (typeof rt?.live?.get !== 'function') return false
    const state = journal.state()
    const candidates = []
    let watching = false
    for (const [taskId, mapping] of dispatched) {
      const task = state.tasks[taskId]
      const node = mapping.nodeId === undefined ? undefined : state.nodes?.[mapping.nodeId]
      if (task === undefined || node === undefined || node.status !== 'active' || !RUNNING_TASK.has(task.status)) {
        clearStall(mapping.nodeId)
        continue
      }
      // A seat still out is something to watch even while its turn runs: the timer has to
      // exist BEFORE the turn ends, or a turn that ends without reporting leaves nothing
      // to wake this scan and the node waits for ever. This was the hole a real run fell
      // through: one seat, no sibling to report, 83 minutes of silence with no scan.
      watching = true
      if (turnInFlight(mapping.sessionId)) {
        clearStall(mapping.nodeId)
        continue
      }
      // A person's pending approval or question is a wait, not a hang.
      if (rt.waitsForApproval?.(mapping.sessionId) === true) {
        clearStall(mapping.nodeId)
        continue
      }
      const attentionOpen = Object.values(state.attention ?? {})
        .some(item => item.answered === null && item.nodeId === mapping.nodeId)
      if (attentionOpen) {
        clearStall(mapping.nodeId)
        continue
      }
      // A manager waiting for its workers is legitimately quiet: they are watched instead.
      const children = Object.values(state.tasks)
        .filter(child => child.parentTaskId === taskId && ['queued', 'working', 'lost'].includes(child.status))
      if (children.length > 0) continue
      const lastEvent = Math.max(mapping.lastEventAt ?? 0, mapping.at ?? 0, task.updatedAt ?? 0)
      // The cheap half first: a task that reported an event recently cannot be hung, so
      // the directory walk only runs for the ones that are already silent.
      if (now() - lastEvent < stallTimeoutMs) continue
      const lastFile = Math.max(latestChangeUnder(mapping.workDir), mapping.at ?? 0)
      if (now() - lastFile < stallTimeoutMs) continue
      // A settling background job is a wake source of its own: the host delivers its
      // output into the seat and that turn ends the task. A job can also never settle
      // (a server nobody stops), which is the hang this scan exists for — so a live job
      // only rules out *killing* the seat, not closing the node from the files.
      const jobs = rt.runningJobs?.(mapping.sessionId) ?? []
      candidates.push({ taskId, mapping, idleMs: now() - lastEvent, liveJobs: jobs.length })
    }
    // Nothing dispatched is running: no scan to schedule, and no timer that a host
    // without work would otherwise keep re-arming.
    if (!watching) return false
    // One scan per `stallScanMs`; `arm` keeps the earliest deadline, so this never
    // pushes a gate deadline back.
    pump.arm(now() + stallScanMs)
    let progressed = false
    for (const candidate of candidates) {
      const nodeId = candidate.mapping.nodeId
      const since = stalledNodes.get(nodeId)
      if (since === undefined) {
        // First sighting: mark it so the panel says "超时无进展" and act on the next
        // scan. That one scan of grace also keeps a slow file write from being taken
        // for a hang.
        stalledNodes.set(nodeId, now())
        if (!stallWarned.has(nodeId)) {
          stallWarned.add(nodeId)
          const minutes = Math.max(1, Math.round(candidate.idleMs / 60_000))
          log(`node ${nodeId} looks stalled: ${candidate.taskId} silent for ${minutes} minutes`)
          notifyUser(`节点 ${nodeId} 已经 ${minutes} 分钟没有事件、没有文件变化，也没有在跑的回合；下一次检查若仍未恢复，就按磁盘产物收成或重派。`)
          sync()
          await persist()
        }
        continue
      }
      // Act one scan after the marker, not on the very next wake: the panel shows the
      // stall for a full interval before anything is ended.
      if (now() - since < Math.max(1, stallScanMs)) continue
      if (await recoverStalled(candidate)) progressed = true
    }
    return progressed
  }

  // The turn watch. A turn that keeps taking steps is stopped, and one that writes nothing
  // is called out first: the node goes blocked with a reason a person can act on (retry),
  // the panel shows it under the stalls, and every line names the seat and the step count.
  // Silence is measured by the node directory's last change, not by step count: a real
  // 49-minute turn took only 44 steps (61 tool calls) and wrote nothing, while a normal
  // review takes 37 steps — a low step cap would kill the review and miss the runaway.
  function dirLastChange(entry, mapping) {
    const dir = entry.dir ?? mapping.workDir
    if (entry.dir === undefined) entry.dir = dir
    return dir === undefined ? 0 : latestChangeUnder(dir)
  }

  async function stopSeatTurn(taskId, mapping, task, node, { code, reason, evidence, notice }) {
    // The report lands before the seat is stopped: a late task event then finds the task
    // already done instead of recording a second, vaguer block.
    const produced = commit((snapshot) => core.report(snapshot, {
      nodeId: node.id,
      taskId,
      kind: 'blocked',
      blockedReason: code,
      reason,
      evidence: { ...evidence, sessionId: mapping.sessionId, task: mapping.rtTaskId },
      at: now(),
    }))
    await runEffects(produced)
    turnSteps.delete(mapping.sessionId)
    log(`seat ${mapping.sessionId} (${taskId}, node ${node.id}) stopped: ${reason}`)
    notifyUser(notice)
    await stopHostTask(mapping, reason)
  }

  async function turnGuardDue() {
    if (!(turnStepLimit > 0) && !(turnWatchWarnMs > 0) && !(turnWatchLimitMs > 0)) return false
    if (!active) return false
    if (journal.state().status !== 'running') return false
    const state = journal.state()
    for (const [taskId, mapping] of dispatched) {
      const entry = turnSteps.get(mapping.sessionId)
      if (entry === undefined) continue
      const task = state.tasks[taskId]
      const node = task === undefined ? undefined : state.nodes?.[task.nodeId]
      if (task === undefined || node === undefined || node.status !== 'active' || !RUNNING_TASK.has(task.status)) {
        turnSteps.delete(mapping.sessionId)
        continue
      }
      // A file written since the last check is progress: move the clock and let the
      // warning's once-per-silence marker reset.
      const latest = dirLastChange(entry, mapping)
      if (latest > entry.dirAt) {
        entry.dirAt = latest
        entry.warned = false
      }
      // A node directory that does not exist yet (or was empty at turn start) has no
      // stamp of its own; without this, `dirAt` stayed 0 and the idle clock read as
      // 1970 — a real run's first probe hit the limit in its first minute. Measure from
      // the turn's own start instead.
      if (entry.dirAt === 0) entry.dirAt = entry.startedAt
      const at = now()
      const elapsed = at - entry.startedAt
      const idle = at - entry.dirAt
      const minutes = value => Math.max(1, Math.round(value / 60_000))
      const lastChangeText = entry.dirAt > 0 ? `${minutes(idle)} 分钟前` : '无'
      if (turnWatchLimitMs > 0 && idle >= turnWatchLimitMs) {
        await stopSeatTurn(taskId, mapping, task, node, {
          code: 'turn-time-limit',
          reason: `turn ran ${minutes(elapsed)} minutes with no new file for ${minutes(idle)} minutes (${entry.steps} steps in turn ${entry.turn})`,
          evidence: { limitMs: turnWatchLimitMs, elapsedMs: elapsed, idleMs: idle, steps: entry.steps, turn: entry.turn },
          notice: `节点 ${node.id} 的席位已经 ${minutes(idle)} 分钟没有任何新文件（回合已跑 ${minutes(elapsed)} 分钟，${entry.steps} 步），已中止；节点转 blocked，可用 retry 接手。`,
        })
        return true
      }
      if (turnWatchWarnMs > 0 && idle >= turnWatchWarnMs && entry.warned !== true) {
        entry.warned = true
        log(`turn watch: seat ${mapping.sessionId} (${taskId}, node ${node.id}) has no new file for ${minutes(idle)} min (elapsed ${minutes(elapsed)} min, ${entry.steps} steps, last change ${lastChangeText})`)
        notifyUser(`节点 ${node.id} 的席位已跑 ${minutes(elapsed)} 分钟，目录自上次变化起 ${minutes(idle)} 分钟没有新文件（最后变化：${lastChangeText}），${entry.steps} 步。可能只是慢，也可能是空转；到 ${minutes(turnWatchLimitMs)} 分钟没有新文件会自动中止。`)
      }
      if (turnStepLimit > 0 && entry.steps >= turnStepLimit) {
        await stopSeatTurn(taskId, mapping, task, node, {
          code: 'turn-step-limit',
          reason: `turn step limit ${turnStepLimit} reached: ${entry.steps} steps in turn ${entry.turn}`,
          evidence: { limit: turnStepLimit, steps: entry.steps, turn: entry.turn },
          notice: `节点 ${node.id} 的席位一个回合跑了 ${entry.steps} 步（上限 ${turnStepLimit}），已中止；节点转 blocked，可用 retry 接手。`,
        })
        return true
      }
    }
    return false
  }

  async function recoverStalled({ taskId, mapping, idleMs, liveJobs = 0 }) {
    const state = journal.state()
    const task = state.tasks[taskId]
    const node = mapping.nodeId === undefined ? undefined : state.nodes?.[mapping.nodeId]
    if (task === undefined || node === undefined || node.status !== 'active' || !RUNNING_TASK.has(task.status)) {
      clearStall(mapping.nodeId)
      return false
    }
    const minutes = Math.max(1, Math.round(idleMs / 60_000))
    const reason = `${minutes} minutes without an event, a file change or a running turn`
    const worker = task.parentTaskId !== null && task.parentTaskId !== undefined
    if (worker) {
      // A worker has no node of its own: deliver or rebuild it, then clear the marker
      // its stall put on the parent node.
      if (workerFilesReady(mapping)) {
        clearStall(node.id)
        await reportTask(mapping, { summary: `the worker wrote its files but never reported; recovered from the disk after ${minutes} minutes without progress` })
        return true
      }
      if (liveJobs > 0) {
        // The worker may still be producing output, and its job will wake it. Wait for
        // that instead of rebuilding a seat that is alive.
        log(`worker ${taskId} has ${liveJobs} background job(s) running; not rebuilding it`)
        return false
      }
      clearStall(node.id)
      commit(() => [{ kind: EVENT.TASK_LOST, taskId, reason: `stalled: ${reason}`, at: now() }])
      await rebuildLostTask(taskId)
      await stopHostTask(mapping, 'stalled: worker rebuilt')
      log(`rebuilt stalled worker ${taskId} of ${task.parentTaskId}`)
      return true
    }
    log(`task ${taskId} of node ${node.id} is hung: ${reason}; judging the files`)
    const expected = ['DoDNotMet', 'DoDScriptMissing', 'ForbiddenHit', 'ForbiddenUnregistered', 'ArtifactClosureBroken', 'ReviewChecklistIncomplete', 'ReviewSampleMissing', 'StaleArtifact']
    let failure
    try {
      const { artifacts, checks, forbidden, review } = judgeNode(node)
      const produced = commit((snapshot) => core.harvest(snapshot, {
        nodeId: node.id,
        artifacts,
        checks,
        forbidden,
        ...(review === undefined ? {} : { review }),
        evidence: { harvested: true, stalled: reason, checks },
        at: now(),
      }))
      clearStall(node.id)
      await runEffects(produced)
      notifyUser(`节点 ${node.id} 卡住了 ${minutes} 分钟没有进展：磁盘产物已通过 DoD，按收成继续。`)
      log(`harvested stalled node ${node.id} (task ${taskId})`)
      await stopHostTask(mapping, 'stalled: harvested from the files')
      return true
    } catch (error) {
      // Only a judgement of the files means "the work is not done". A bug in the engine
      // must still surface instead of silently redispatching the node.
      if (error?.code !== undefined && !expected.includes(error.code)) throw error
      failure = error
      log(`stalled node ${node.id} does not pass on the disk: ${error?.code ?? ''} ${error?.message ?? error}`)
    }
    if (liveJobs > 0) {
      // The disk does not pass yet, and the seat is still running a job that can wake it
      // when it settles. Redispatching now would kill live work; wait for that wake.
      log(`stalled node ${node.id} keeps waiting: ${liveJobs} background job(s) still running`)
      return false
    }
    const produced = commit((snapshot) => core.stallRecover(snapshot, {
      nodeId: node.id,
      reason: `stalled: ${reason}`,
      at: now(),
    }))
    clearStall(node.id)
    await runEffects(produced)
    notifyUser(`节点 ${node.id} 卡住了 ${minutes} 分钟没有进展，磁盘产物不过判（${failure?.code ?? 'unreadable'}），已重派第 ${produced.attempt} 次。`)
    log(`redispatched stalled node ${node.id} as attempt ${produced.attempt}`)
    await stopHostTask(mapping, 'stalled: no progress, node redispatched')
    return true
  }

  // The hung host task would otherwise keep its job and its tokens: stop it once the new
  // seat exists. Its late events are dropped by `retired` in `mappingOf`.
  async function stopHostTask(mapping, reason) {
    if (typeof rt?.stopTask !== 'function') return
    if (mapping.botId === undefined || mapping.rtTaskId === undefined) return
    try {
      await rt.stopTask(mapping.botId, mapping.rtTaskId, reason)
    } catch (error) {
      log(`stopping hung host task ${mapping.rtTaskId} failed: ${error?.message ?? error}`)
    }
  }

  async function runEffects(events) {
    const fx = core.effects(events)
    for (const effect of fx.dispatch) {
      try {
        await dispatchTask(effect)
      } catch (error) {
        log(`dispatch of ${effect.taskId} failed: ${error?.message ?? error}`)
        await scheduleRetry(effect, error)
      }
    }
    for (const effect of fx.openGate) await openGate(effect)
    for (const effect of fx.enqueue) {
      log(effect.taskId === null || effect.taskId === undefined
        ? `node ${effect.nodeId} waits for quota (${effect.reason})`
        : `task ${effect.taskId} of node ${effect.nodeId} waits for quota (${effect.reason})`)
    }
    for (const effect of fx.redeliver) {
      for (const message of effect.messages ?? []) log(`task ${effect.taskId} still needs "${message.text}" after rebuild`)
    }
    for (const effect of fx.relay) await relayToParent(effect)
    for (const effect of fx.notify) notifyUser(effect.text)
    sync()
    await persist()
  }

  function commit(build) {
    return journal.commit(build)
  }

  // ---- host-wide gate (M4) -----------------------------------------------------
  // The run id keys the host counter: the room is stable across restarts, while a run
  // of the same pipeline may be replayed. Without a gate (a seam harness) the engine
  // behaves as before: one run, its own limit.
  const gateKey = () => String(room?.id ?? journal.state()?.runId ?? 'run')

  // The task line this run belongs to. A journal from before P1 has no `line`; the fold
  // already reads it as the run id, so this is the same value by another name.
  const lineOf = () => {
    const state = journal.state()
    return String(state?.line ?? state?.runId ?? gateKey())
  }

  // The line slot is taken before any node asks for a seat: a host runs a few lines at
  // once, and a line that has no slot must not put its nodes in the node queue (that
  // would hold seats while being invisible as a line). Without the host line counter (a
  // seam harness) the engine behaves as before: one run, no line limit.
  function acquireLineSlot(state) {
    const gate = rt?.engineGate
    if (gate === undefined || typeof gate.acquireLine !== 'function') return undefined
    const since = Number.isFinite(state?.startedAt) ? state.startedAt : now()
    return gate.acquireLine(lineOf(), since)
  }

  function releaseLineSlot() {
    const gate = rt?.engineGate
    if (gate === undefined || typeof gate.releaseLine !== 'function') return false
    return gate.releaseLine(lineOf()) > 0
  }

  // Does this line need its slot right now? This process driving it counts, so a line whose
  // first nodes are gates keeps its place while a person reads the card. A work node that
  // wants a seat counts too, so a line rebuilt after a restart with work in flight keeps
  // its own. A run parked at a gate that nothing here drives wants neither, and gives the
  // slot back instead of holding one of the host's lines for ever.
  function lineHeld(state) {
    if (active) return true
    for (const node of Object.values(state.nodes ?? {})) {
      if (node.kind === 'gate') continue
      if (slotWanted(state, node)) return true
    }
    return false
  }

  // Does this node occupy a host slot right now? An active node whose task died no
  // longer does: its seat is gone and its next attempt asks again.
  function nodeHoldsSlot(state, node) {
    if (node === undefined || node.kind === 'gate' || node.status !== 'active') return false
    const task = node.taskId === undefined ? undefined : state.tasks?.[node.taskId]
    if (task === undefined) return true
    return !['lost', 'failed', 'handback', 'stale', 'done', 'reported'].includes(task.status)
  }

  // Could this node take a slot? An active node holds or wants one; a node that is about
  // to start needs one. A node waiting for an upstream or for a person wants nothing.
  function slotWanted(state, node) {
    if (node === undefined || node.kind === 'gate') return false
    if (node.status === 'active') return nodeHoldsSlot(state, node)
    if (!['pending', 'stale', 'changes_requested'].includes(node.status)) return false
    if ((node.needs ?? []).some(need => state.nodes?.[need]?.status !== 'passed')) return false
    return !Object.values(state.attention ?? {}).some(item => item.answered === null && item.nodeId === node.id)
  }

  // Slots follow the journals, not the bookkeeping: a node that finished (or whose task
  // died) gives its slot back with a QUOTA_RELEASED event, and a node recorded as active
  // when the count was rebuilt takes its own slot back. Requests whose node can no longer
  // start are dropped so they cannot hold the FIFO head.
  async function reconcileSlots() {
    const gate = rt?.engineGate
    if (gate === undefined || typeof gate.acquire !== 'function') return false
    const state = journal.state()
    const runId = gateKey()
    // A paused, failed or completed run holds nothing — neither a node seat nor its line.
    // Releasing first and returning here also keeps a finished run from adopting a slot in
    // the same pass it releases it: that pair reported progress for ever and spun the host.
    if (state.status !== 'running') {
      const releasedNodes = (gate.releaseRun?.(runId) ?? 0) > 0
      const releasedLine = releaseLineSlot()
      return releasedNodes || releasedLine
    }
    let changed = false
    for (const node of Object.values(state.nodes ?? {})) {
      if (node.kind === 'gate') continue
      const held = gate.holds?.(runId, node.id) === true
      const queued = gate.queued?.(runId, node.id) === true
      const wanted = slotWanted(state, node)
      if (held && !wanted) {
        gate.release(runId, node.id)
        // `quota.released` has existed in the event table since M1 and was never emitted;
        // the audit wants the moment a slot went back.
        commit(() => [{ kind: EVENT.QUOTA_RELEASED, nodeId: node.id, at: now() }])
        changed = true
        continue
      }
      if (queued && !wanted) {
        gate.forget?.(runId, node.id)
        changed = true
        continue
      }
      if (!held && !queued && node.status === 'active' && wanted) {
        gate.adopt?.(runId, node.id)
        changed = true
      }
    }
    // Workers hold seats in the same counter. Journal state, not bookkeeping, decides:
    // a worker that reported, was lost, or whose node went away gives its seat back; one
    // that was already dispatched when this process took the run over takes its seat back.
    for (const task of Object.values(state.tasks ?? {})) {
      if (task.parentTaskId === null || task.parentTaskId === undefined) continue
      const held = gate.holds?.(runId, task.id) === true
      const waiting = gate.queued?.(runId, task.id) === true
      // A worker whose node is no longer active cannot run either: a stale node keeps no
      // seat, or its worker would hold one for ever.
      const node = state.nodes?.[task.nodeId]
      const wanted = (task.status === 'queued' || task.status === 'working') && node?.status === 'active'
      if (held && !wanted) {
        gate.release(runId, task.id)
        commit(() => [{ kind: EVENT.QUOTA_RELEASED, nodeId: task.nodeId, taskId: task.id, at: now() }])
        changed = true
        continue
      }
      if (waiting && !wanted) {
        gate.forget?.(runId, task.id)
        changed = true
        continue
      }
      if (!held && !waiting && wanted && dispatched.has(task.id)) {
        gate.adopt?.(runId, task.id)
        changed = true
      }
    }
    return changed
  }

  // ---- token budget (M4) --------------------------------------------------------
  // The meter reads the host's own session event stream. Every settled attempt appends an
  // `assistant/message` (or `assistant/attempt`) whose `data.usage` is the provider's
  // sample, and that stream is what the `tokenUsage` projection folds; an agent's own
  // claim is never used. Reading the stream instead of the projection is what keeps the
  // figure live: a projection only ever sees one part of a task session (measured on a
  // real run, the live Session had 8 events while the same session's durable log had 39,
  // usage included). The figure is a meter read from the sessions, not a run fact, so it
  // lives on the live state object and starts over when the run is rebuilt.
  const BUDGET_WARN_RATIO = 0.8
  // sessionId -> { slots, totals }. The fold is `dsh-token-meter`'s own rule
  // (dsh-token-meter/lib/index.js:408-425): one sample slot is one turn+step, so a second
  // sample for the same slot replaces the first instead of adding to it, and an
  // `llm/retry-started` clears the slot it restarts.
  const budgetUsage = new Map()
  // A row exists for every session the host reports in, not only for the seats known at
  // dispatch time: a task can settle its first sample before the dispatcher has returned
  // its session id. Only the seats of this run are summed, and the map is bounded like
  // any other per-host cache.
  const BUDGET_MAX_SESSIONS = 128
  let budgetWarned = false
  let budgetStopped = false

  const zeroBuckets = () => ({ uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })
  const bucketsEqual = (left, right) => left.uncachedInputTokens === right.uncachedInputTokens
    && left.outputTokens === right.outputTokens
    && left.cacheReadTokens === right.cacheReadTokens
    && left.cacheWriteTokens === right.cacheWriteTokens
  const totalOf = buckets => buckets.uncachedInputTokens + buckets.outputTokens + buckets.cacheReadTokens + buckets.cacheWriteTokens
  const shiftBuckets = (totals, buckets, sign) => ({
    uncachedInputTokens: totals.uncachedInputTokens + sign * buckets.uncachedInputTokens,
    outputTokens: totals.outputTokens + sign * buckets.outputTokens,
    cacheReadTokens: totals.cacheReadTokens + sign * buckets.cacheReadTokens,
    cacheWriteTokens: totals.cacheWriteTokens + sign * buckets.cacheWriteTokens,
  })
  // The slot a sample belongs to. Turn and step are provider numbers, so the same key in
  // two sessions means nothing: rows are per session.
  const slotOf = event => `${String(event?.data?.turn)}:${String(event?.data?.step)}`

  // A settled attempt's provider usage: `assistant/message` carries it in `data.usage`;
  // an `assistant/attempt` may only carry it inside its stream.
  function usageSampleOf(event) {
    if (event === null || typeof event !== 'object') return undefined
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return undefined
    if (event.data?.usage !== undefined) return event.data.usage
    const stream = event.data?.stream
    if (Array.isArray(stream)) {
      for (let index = stream.length - 1; index >= 0; index -= 1) {
        if (stream[index]?.type === 'usage' && stream[index]?.usage !== undefined) return stream[index].usage
      }
    }
    return undefined
  }

  // One host event folded into its session's meter. Synchronous on purpose: it runs on the
  // host's append path, so it must not read files or wait for anything.
  function recordUsage(sessionId, event) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const type = event?.type
    if (type !== 'assistant/message' && type !== 'assistant/attempt' && type !== 'llm/retry-started') return
    const slot = slotOf(event)
    // Only a row that already has a sample can be cleared: an event with nothing to fold
    // leaves the session's meter unknown rather than creating a zero for it.
    const known = budgetUsage.get(sessionId)
    if (type === 'llm/retry-started') {
      const previous = known?.slots.get(slot)
      if (previous === undefined) return
      known.slots.delete(slot)
      known.totals = shiftBuckets(known.totals, previous, -1)
      return
    }
    const sample = usageSampleOf(event)
    if (sample === undefined) return
    let entry = known
    if (entry === undefined) {
      entry = { slots: new Map(), totals: zeroBuckets() }
      budgetUsage.set(sessionId, entry)
      if (budgetUsage.size > BUDGET_MAX_SESSIONS) {
        // Drop the oldest row that is not a seat of this run: a seat's row is the run's own
        // figure, an unrelated session's row only waits for its dispatch to be mapped.
        for (const key of budgetUsage.keys()) {
          if (key !== sessionId && !budgetSeats.has(key)) {
            budgetUsage.delete(key)
            break
          }
        }
      }
    }
    const buckets = {
      uncachedInputTokens: Number.isFinite(sample.inputTokens) ? sample.inputTokens : 0,
      outputTokens: Number.isFinite(sample.outputTokens) ? sample.outputTokens : 0,
      cacheReadTokens: Number.isFinite(sample.cacheReadTokens) ? sample.cacheReadTokens : 0,
      cacheWriteTokens: Number.isFinite(sample.cacheWriteTokens) ? sample.cacheWriteTokens : 0,
    }
    const previous = entry.slots.get(slot)
    // The same sample twice (a replay, or a projection re-read) must not double the figure.
    if (previous !== undefined && bucketsEqual(previous, buckets)) return
    if (previous !== undefined) entry.totals = shiftBuckets(entry.totals, previous, -1)
    entry.slots.set(slot, buckets)
    entry.totals = shiftBuckets(entry.totals, buckets, 1)
  }

  // What this session has spent, or undefined when the host has not reported a single
  // sample for it: an unreadable meter stays unknown instead of becoming 0.
  function tokenUsageOf(sessionId) {
    const entry = budgetUsage.get(sessionId)
    return entry === undefined ? undefined : totalOf(entry.totals)
  }

  function budgetNodeOf(state) {
    const nodes = (state.nodeOrder ?? []).map(id => state.nodes[id]).filter(Boolean)
    const running = nodes.find(node => node.status === 'active' && node.kind !== 'gate')
    return (running ?? nodes.find(node => node.kind !== 'gate') ?? nodes[0])?.id
  }

  // 80% is a report nobody has to answer; 100% pauses the run and asks a person once.
  // A seat the host has not reported a sample for yet leaves the budget unknown — no
  // figure is invented. A finished seat keeps its last figure: the meter is cumulative.
  async function budgetDue() {
    const state = journal.state()
    if (state.status !== 'running') return false
    // A limit a person already raised wins over the definition's figure (see `limitOf`).
    const limit = core.limitOf(state)
    if (!(limit > 0) || budgetSeats.size === 0) return false
    let used = 0
    let measured = false
    for (const sessionId of budgetSeats) {
      const value = tokenUsageOf(sessionId)
      if (value === undefined) continue
      measured = true
      used += value
    }
    if (!measured) return false
    state.budget = { used, limit }
    const ratio = used / limit
    let changed = false
    if (ratio >= BUDGET_WARN_RATIO && !budgetWarned) {
      budgetWarned = true
      log(`run ${state.runId} token budget at ${Math.round(ratio * 100)}% (${used}/${limit})`)
      notifyUser(`Run ${state.runId} 的 token 预算已用 ${Math.round(ratio * 100)}%（${used}/${limit}）。`)
      changed = true
    }
    if (ratio >= 1 && !budgetStopped) {
      const nodeId = budgetNodeOf(state)
      if (nodeId !== undefined) {
        budgetStopped = true
        const produced = commit((snapshot) => core.budgetStop(snapshot, {
          nodeId,
          question: `Run ${state.runId} 的 token 预算已用尽（${used}/${limit}）。加预算继续，还是停掉这个 run？`,
          options: ['raise the budget', 'stop the run'],
          at: now(),
        }))
        if (produced.length > 0) {
          await runEffects(produced)
          changed = true
        }
      }
    }
    return changed
  }

  // A run has no separate closing step: once every node passed and nothing is in flight,
  // the pump completes it. Completion is one-way — `core.complete` only accepts a running
  // run, so a run that ended stays ended; a later rework of one of its nodes starts from a
  // run that already has an end, and the adapter never sets it back to running.
  async function finishDue() {
    const state = journal.state()
    if (state.status !== 'running') return false
    const order = state.nodeOrder ?? []
    if (order.length === 0) return false
    if (order.some(id => state.nodes[id]?.status !== 'passed')) return false
    // A question waiting for a person is work, even when every node's files passed.
    if (Object.values(state.attention ?? {}).some(item => item.answered === null)) return false
    // A task still queued or working means a report may yet change the outcome.
    if (Object.values(state.tasks ?? {}).some(task => task.status === 'queued' || task.status === 'working')) return false
    const attempts = order.reduce((sum, id) => sum + (state.nodes[id]?.attempt ?? 0), 0)
    const tasks = Object.keys(state.tasks ?? {}).length
    const elapsed = Number.isFinite(state.startedAt) ? Math.max(0, now() - state.startedAt) : null
    const spent = elapsed === null ? '' : (elapsed < 60_000 ? '，用时不到 1 分钟' : `，用时 ${formatWait(elapsed)}`)
    const summary = `${order.length} 个节点全部通过${spent}，共 ${attempts} 次尝试、${tasks} 个任务。`
    const produced = commit((snapshot) => core.complete(snapshot, { summary, at: now() }))
    if (produced.length === 0) return false
    await runEffects(produced)
    log(`run ${state.runId} completed: ${summary}`)
    // A plain report, not a decision: the run is over, nobody has to answer.
    notifyUser(`Run ${state.runId} 已收尾：${summary}`)
    return true
  }

  // One pass: verify signed bindings, activate everything that is ready, then run the
  // effects the new events produce. Returns true when something changed, so the pump
  // runs another pass.
  async function step() {
    let progress = false
    // Slots are reconciled before anything starts or stops: a finished node must give its
    // host slot back even when its run is pausing, and a paused run holds none.
    if (await reconcileSlots()) progress = true
    const state = journal.state()
    if (state.status !== 'running') return progress
    if (await retryDue()) return true
    if (await turnGuardDue()) return true
    if (await stallDue()) return true
    const reopened = core.verifyBindings(state)
    if (reopened.length > 0) {
      commit(() => reopened)
      await runEffects(reopened)
      progress = true
    }
    // The line slot comes first, before any node asks for a seat. A host runs a few lines
    // at once; a line that is still waiting gets no seat for its nodes, so it holds no
    // model session and its nodes stay pending with reason `line-limit`. That is a wait,
    // not a refusal: the run stays `running` and its own journal is unchanged otherwise.
    //
    // A line holds that slot only while it has something to run: this process drives it,
    // or one of its work nodes wants a seat. Without that, a run parked at a gate after a
    // restart — nothing here drives it, no node of it may start — would keep one of the
    // host's three lines for ever, and every new line would queue behind it. It asks again
    // the moment a signature gives it work, and `since` is still its start, so it keeps its
    // place in the queue.
    // Workers waiting for a seat are asked for again before new nodes take one: the gate
    // decides whose turn it is, and a worker that already queued must not be overtaken by
    // a node that asks later.
    if (await dispatchQueuedWorkers()) progress = true
    if (!lineHeld(state)) {
      if (releaseLineSlot()) progress = true
    } else {
      const lineVerdict = acquireLineSlot(state)
      if (lineVerdict !== undefined && lineVerdict.ok === false) {
        for (const nodeId of core.ready(state, { includeQuota: true })) {
          const node = state.nodes[nodeId]
          if (node === undefined || node.blockedReason === 'quota') continue
          const blocked = commit((snapshot) => core.gateBlocked(snapshot, {
            nodeId, reason: 'line-limit', running: lineVerdict.running, limit: lineVerdict.limit, at: now(),
          }))
          if (blocked.length > 0) {
            await runEffects(blocked)
            progress = true
          }
        }
        return progress
      }
    }
    let guard = 0
    while (guard++ < MAX_ACTIVATE_PER_STEP) {
      // Nodes queued by the shared gate are retried on every pass: the release that frees
      // their slot happens in another run, and the gate decides whose turn it is.
      const ready = core.ready(state, { includeQuota: true })
      if (ready.length === 0) break
      let activated = false
      for (const nodeId of ready) {
        const node = state.nodes[nodeId]
        const gate = rt?.engineGate
        // The host slot is taken before the node starts. A refusal leaves the node
        // pending and records when it first asked, so releases serve the oldest request.
        if (gate !== undefined && typeof gate.acquire === 'function' && node?.kind !== 'gate') {
          const verdict = gate.acquire(gateKey(), nodeId, node?.blockedAt ?? now())
          if (verdict.ok === false) {
            if (node.blockedReason !== 'quota') {
              const blocked = commit((snapshot) => core.gateBlocked(snapshot, {
                nodeId, reason: 'host-limit', running: verdict.running, limit: verdict.limit, at: now(),
              }))
              if (blocked.length > 0) {
                await runEffects(blocked)
                progress = true
              }
            }
            continue
          }
        }
        let produced
        try {
          produced = core.activate(state, nodeId)
        } catch (error) {
          gate?.release?.(gateKey(), nodeId)
          log(`activating ${nodeId} failed: ${error?.message ?? error}`)
          continue
        }
        if (produced.accepted === false) {
          // The run's own quota refused after the host admitted it: give the slot back.
          gate?.release?.(gateKey(), nodeId)
          break
        }
        const written = commit(() => produced)
        if (written.length === 0) {
          gate?.release?.(gateKey(), nodeId)
          continue
        }
        progress = true
        activated = true
        await runEffects(written)
      }
      if (!activated) break
    }
    gateTimeoutsDue()
    noticeGateChanges()
    // Before closing the run: a last turn that pushed the run over its budget must pause
    // it, not be hidden behind a completed run.
    if (await budgetDue()) progress = true
    if (await finishDue()) progress = true
    return progress
  }

  const pump = createPump({
    step,
    onError: error => log(`pump failed: ${error?.stack ?? error}`),
    // A round that never settles is cut, not allowed to eat the host: the next event or
    // timer starts a new one, and this line is the evidence that something did.
    onStuck: ({ streak }) => {
      const state = journal.state()
      log(`pump stopped after ${streak} progress passes without settling (run ${state.runId}, status ${state.status}, seq ${state.seq}); the next wake starts a new round`)
    },
    now,
    ...(setTimer === undefined ? {} : { setTimer }),
    ...(clearTimer === undefined ? {} : { clearTimer }),
  })

  // DS Bot's task events are a wake source, not the driver: the pump decides what runs.
  // A task event arrives asynchronously (DS Bot does not await its listeners). The
  // adapter keeps those runs here so `pump()` waits for a report already in flight:
  // otherwise a caller that pumps right after an event could see the state just before
  // that event's report landed.
  const pending = new Set()
  const unsubscribe = typeof rt?.onTaskEvent === 'function'
    ? rt.onTaskEvent((event) => {
      const started = onTaskEvent(event)
        .catch(error => log(`task event failed: ${error?.message ?? error}`))
        .finally(() => pending.delete(started))
      pending.add(started)
    })
    : undefined

  // The budget's meter: the host's session event stream. One listener for every session;
  // which of them the run is charged for is decided by `budgetSeats` (see `recordUsage`).
  // The last thing each seat said, and when it was last heard from. One line of summary
  // for the room panel — never the transcript, which would drown the room it is shown in.
  const said = new Map()
  const heard = new Map()
  // Per seat, the steps of the turn it is in. The guard reads this; a new turn starts at
  // zero, so a retried node gets its own budget.
  const turnSteps = new Map()
  const saidOf = sessionId => {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    return said.get(sessionId)
  }
  function seatWorkDirOf(sessionId) {
    for (const mapping of dispatched.values()) {
      if (mapping.sessionId === sessionId) return mapping.workDir
    }
    return undefined
  }

  function recordStep(sessionId, event) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    if (!budgetSeats.has(sessionId)) return
    if (event?.type !== 'step/start') return
    const turn = event?.data?.turn
    const at = now()
    const entry = turnSteps.get(sessionId)
    if (entry === undefined || entry.turn !== turn) {
      // A new turn starts a new watch: no warning yet, and the directory's state now is
      // the baseline a later check compares against.
      const dir = seatWorkDirOf(sessionId)
      const latest = dir === undefined ? 0 : latestChangeUnder(dir)
      turnSteps.set(sessionId, { turn, steps: 1, startedAt: at, at, warned: false, dir, dirAt: latest })
    } else {
      entry.steps += 1
      entry.at = at
    }
  }

  function recordSaid(sessionId, event) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    // Only this run's own seats: the listener sees every session in the host, and the room
    // materialization must not be rebuilt for unrelated traffic.
    if (!budgetSeats.has(sessionId)) return
    heard.set(sessionId, now())
    if (heard.size > BUDGET_MAX_SESSIONS) {
      for (const key of heard.keys()) if (!budgetSeats.has(key) && key !== sessionId) { heard.delete(key); break }
    }
    if (event?.type !== 'assistant/message') return
    const content = event?.data?.message?.content
    const text = Array.isArray(content)
      ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join(' ')
      : ''
    const oneLine = text.replace(/\s+/g, ' ').trim()
    if (oneLine === '') return
    said.set(sessionId, { text: oneLine.length > 240 ? `${oneLine.slice(0, 240)}…` : oneLine, at: now() })
    if (said.size > BUDGET_MAX_SESSIONS) {
      for (const key of said.keys()) if (!budgetSeats.has(key) && key !== sessionId) { said.delete(key); break }
    }
    // The room panel renders `room.engine`, so a new caption has to land there without
    // waiting for the next engine event (a long turn may produce none for minutes).
    sync()
  }

  const unsubscribeUsage = typeof rt?.ctx?.on === 'function'
    ? rt.ctx.on('session/event', (session, event) => {
      try {
        recordUsage(session?.id, event)
      } catch (error) {
        log(`token usage meter failed on ${String(event?.type ?? 'an event')}: ${error?.message ?? error}`)
      }
      try {
        recordSaid(session?.id, event)
      } catch (error) {
        log(`last-said caption failed on ${String(event?.type ?? 'an event')}: ${error?.message ?? error}`)
      }
      try {
        recordStep(session?.id, event)
      } catch (error) {
        log(`turn step count failed on ${String(event?.type ?? 'an event')}: ${error?.message ?? error}`)
      }
    })
    : undefined

  const checkRunner = ({ cmd, cwd, timeoutMs }) => {
    if (runCheck !== undefined) return runCheck({ cmd, cwd, timeoutMs })
    if (typeof rt?.runCheck === 'function') return rt.runCheck({ cmd, cwd, timeoutMs })
    return defaultRunCheck({ cmd, cwd, timeoutMs })
  }

  // DoD scripts. `{artifact}` runs once per output; one failing output fails the id,
  // with the failing command's first stdout line as the reason.
  function runMachineChecks(node) {
    const state = journal.state()
    const registry = state.pipeline?.dodRegistry ?? {}
    const { dir, paths } = artifactListOf(node)
    const checks = []
    for (const id of node.dod?.machine ?? []) {
      if (id.startsWith('file:')) continue
      const entry = registry[id]
      if (entry === undefined) continue
      // A registry entry may name the one output its check reads (`artifact:`). Without
      // it a `{artifact}` check runs against every output, so a node that writes a PRD,
      // an acceptance list and a scope in one go fails its DoD on files the check was
      // never written for. With it the check judges its own artifact only.
      const pinned = typeof entry.artifact === 'string' && entry.artifact !== '' ? entry.artifact : undefined
      const targets = String(entry.cmd).includes('{artifact}')
        ? (pinned !== undefined ? [pinned] : (paths.length > 0 ? paths : ['']))
        : [undefined]
      let verdict = { exitCode: entry.expectExit, output: '' }
      for (const path of targets) {
        verdict = checkRunner({
          cmd: fillCommand(entry.cmd, { artifact: path === undefined ? undefined : resolve(dir, path), dir, needs: [] }),
          cwd: scriptRoot,
          timeoutMs: entry.timeoutMs,
        })
        if (Number(verdict.exitCode) !== entry.expectExit) break
      }
      checks.push({ id, exitCode: verdict.exitCode, output: verdict.output, ...(verdict.missing === true ? { missing: true } : {}) })
    }
    return checks
  }

  function runForbidden(node) {
    const state = journal.state()
    const registry = state.pipeline?.forbiddenRegistry ?? {}
    const needs = [...node.needs]
    const { dir } = artifactListOf(node)
    const hits = []
    for (const item of node.dod?.forbidden ?? []) {
      const entry = registry[item.rule]
      if (entry === undefined) continue
      const verdict = checkRunner({
        cmd: fillCommand(entry.cmd, { artifact: undefined, dir, needs }),
        cwd: scriptRoot,
        timeoutMs: entry.timeoutMs,
      })
      if (Number(verdict.exitCode) !== entry.expectExit) {
        hits.push({ rule: item.rule, output: verdict.output ?? '', exitCode: verdict.exitCode })
      }
    }
    return hits
  }

  // A changed hash is its own fact, whether or not the node is active: a signed gate
  // that binds it must lose the signature and everything below it goes stale.
  async function detectChanges(node) {
    const state = journal.state()
    const { dir, paths } = artifactListOf(node)
    const events = []
    for (const path of paths) {
      const next = hashFile(join(dir, path))
      const registered = state.artifacts[path]
      if (next === undefined || registered === undefined || registered.sha256 === next) continue
      events.push(...core.changeArtifact(state, { nodeId: node.id, path, sha256: next, at: now() }))
    }
    if (events.length === 0) return false
    commit(() => events)
    await runEffects(events)
    return true
  }

  async function reportTask(mapping, event) {
    const state = journal.state()
    const node = nodeOf(mapping.nodeId)
    if (node === undefined) return
    const task = state.tasks[mapping.taskId]
    if (task === undefined || !REPORTABLE_TASK.has(task.status)) return
    // A manager that still has running or lost workers has not delivered anything yet:
    // its turn ending is a wait, not a report. The worker relay wakes it to continue;
    // only once every child is done does the next completion count. A manager that
    // never split (zero workers) reports normally.
    if (task.parentTaskId === null || task.parentTaskId === undefined) {
      // The round just ended: a later completion may start a new continuation cycle.
      renewedManagers.delete(task.id)
      const waiting = Object.values(state.tasks)
        .filter(child => child.parentTaskId === task.id && ['queued', 'working', 'lost'].includes(child.status))
      if (waiting.length > 0) {
        waitingManagers.set(task.id, { nodeId: task.nodeId, agentId: task.owner })
        log(`manager ${task.id} waits for ${waiting.length} worker(s): ${waiting.map(child => child.id).join(', ')}`)
        return
      }
      waitingManagers.delete(task.id)
      pendingRelays.delete(task.id)
    }
    // A worker reports to its manager: no node DoD, no closure, no node transition.
    if (task.parentTaskId !== null && task.parentTaskId !== undefined) {
      const workdir = mapping.workDir ?? runDir
      const artifacts = []
      try {
        const meta = JSON.parse(readFileSync(join(workdir, 'meta.json'), 'utf8'))
        for (const item of Array.isArray(meta.artifacts) ? meta.artifacts : []) {
          const artifactPath = String(item?.path ?? '').trim()
          if (artifactPath === '') continue
          const sha = hashFile(join(workdir, artifactPath))
          if (sha !== undefined) artifacts.push({ path: artifactPath, sha256: sha })
        }
      } catch {
        // a worker need not declare meta.json; its summary is still relayed
      }
      try {
        const produced = journal.commit((snapshot) => core.report(snapshot, {
          nodeId: node.id,
          taskId: mapping.taskId,
          kind: 'ready',
          evidence: { task: mapping.rtTaskId, summary: event.summary ?? null },
          artifacts,
          at: now(),
        }))
        await runEffects(produced)
      } catch (error) {
        log(`worker report of ${mapping.taskId} failed: ${error?.message ?? error}`)
        try {
          const produced = journal.commit((snapshot) => core.report(snapshot, {
            nodeId: node.id,
            taskId: mapping.taskId,
            kind: 'failed',
            evidence: { code: error?.code ?? 'ReportFailed', reason: String(error?.message ?? error).slice(0, 500) },
            at: now(),
          }))
          await runEffects(produced)
        } catch (fallback) {
          log(`marking worker ${mapping.taskId} failed also failed: ${fallback?.message ?? fallback}`)
        }
      }
      return
    }
    // Hashing and DoD scripts are slow IO: they run before the commit so the one
    // writer's critical section stays short and synchronous.
    const { dir, paths } = artifactListOf(node)
    const artifacts = []
    const missing = []
    for (const path of paths) {
      const hash = hashFile(join(dir, path))
      if (hash === undefined) missing.push(path)
      else artifacts.push({ path, sha256: hash })
    }
    let review
    if (node.kind === 'review') {
      const path = join(dir, paths[0] ?? node.outputs[0])
      if (existsSync(path)) {
        const text = readFileSync(path, 'utf8')
        review = readReview === undefined ? parseReviewYaml(text) : readReview({ path, text, node })
      }
    }
    const checks = runMachineChecks(node)
    const forbidden = runForbidden(node)
    let produced
    try {
      produced = journal.commit((snapshot) => core.report(snapshot, {
        nodeId: node.id,
        taskId: mapping.taskId,
        kind: 'ready',
        evidence: {
          task: mapping.rtTaskId,
          summary: event.summary ?? null,
          ...(missing.length > 0 ? { note: `missing outputs: ${missing.join(', ')}` } : {}),
        },
        artifacts,
        checks,
        forbidden,
        ...(review === undefined ? {} : { review }),
        at: now(),
      }))
    } catch (error) {
      log(`report of ${mapping.taskId} failed: ${error?.code ?? ''} ${error?.message ?? error}`)
      // The node stays active otherwise, waiting for a report that will never come.
      // A failed report keeps the reason visible and lets a person decide.
      try {
        journal.commit((snapshot) => core.report(snapshot, {
          nodeId: node.id,
          taskId: mapping.taskId,
          kind: 'failed',
          evidence: { code: error?.code ?? 'ReportFailed', reason: String(error?.message ?? error).slice(0, 500) },
          at: now(),
        }))
      } catch (fallback) {
        log(`marking ${mapping.taskId} failed also failed: ${fallback?.message ?? fallback}`)
      }
      notifyUser(`节点 ${node.id} 未通过：${error?.code ?? 'ReportFailed'} ${String(error?.message ?? error).slice(0, 300)}`)
      return
    }
    await runEffects(produced)
  }

  function mappingOf(event) {
    const state = journal.state()
    if (retired.has(event.taskId) || retired.has(event.sessionId)) {
      log(`ignoring event for a retired seat ${event.taskId ?? event.sessionId}`)
      return undefined
    }
    // Tests and direct callers pass the engine task id itself. A real host event
    // always carries its own k_… host task id, which is matched through `dispatched`
    // below, so this level is not a production path.
    const direct = state.tasks?.[event.taskId]
    if (direct !== undefined) {
      return { taskId: direct.id, nodeId: direct.nodeId, rtTaskId: event.taskId, sessionId: event.sessionId, workDir: nodeDirOf(direct.nodeId) }
    }
    for (const [taskId, mapping] of dispatched) {
      if (mapping.rtTaskId !== undefined && mapping.rtTaskId === event.taskId) return { taskId, ...mapping }
    }
    for (const [taskId, mapping] of dispatched) {
      if (mapping.sessionId !== undefined && mapping.sessionId === event.sessionId) return { taskId, ...mapping }
    }
    // Never guess from the title when the host gave a task id: a real host puts the
    // title on every event, and a continuation round has the same title as the seat
    // it replaced, so the title would map a retired seat's late event onto the new
    // round. Title lookup only serves events that carry no task id at all.
    if (event.taskId !== undefined && event.taskId !== null) {
      const found = String(event.title ?? '').match(/^\[([^\]]+)\]/)
      // Only the suspicious case is logged (the title names an engine task): every
      // ordinary background task also passes through here, and logging all of them
      // would flood the host log.
      if (found !== null && dispatched.has(found[1]) && !dispatching.has(found[1])) {
        log(`ignoring event for unknown host task ${event.taskId}; its title names ${found[1]} but it is not the current seat`)
      }
      return undefined
    }
    const found = String(event.title ?? '').match(/^\[([^\]]+)\]/)
    if (found !== null && dispatched.has(found[1])) return { taskId: found[1], ...dispatched.get(found[1]) }
    return undefined
  }

  // `options.line`/`options.ownerBot` name this run when the caller knows them (the HTTP
  // entry does); otherwise the adapter's own values apply. A second run started in the
  // same room therefore carries its own identity instead of the first run's.
  async function start(def = pipeline, options = {}) {
    const state = journal.state()
    if (state.status === 'running' || state.status === 'paused') return { runId: state.runId, started: false, view: sync() }
    const problem = validatePipelineDefinition(def)
    if (problem !== undefined) throw Object.assign(new Error(problem), { code: 'bot/invalid' })
    const startLine = typeof options.line === 'string' && options.line !== '' ? options.line : line
    const startOwner = typeof options.ownerBot === 'string' && options.ownerBot !== '' ? options.ownerBot : ownerBot
    const produced = commit(() => core.start(def, {
      now,
      id: runId,
      policyVersion: def?.policyVersion,
      ...(startLine === undefined ? {} : { line: startLine }),
      ...(startOwner === undefined ? {} : { ownerBot: startOwner }),
    }))
    // Starting it is this process driving it. A run whose first nodes are gates dispatches
    // nothing for a while, and the overview must not call it "not driven" meanwhile: that
    // sentence means "rebuilt from its journal, nobody here runs it".
    active = true
    await pump.pump()
    return { runId: journal.state().runId, started: true, events: produced, view: sync() }
  }

  async function onTaskEvent(event = {}) {
    const type = String(event.type ?? '')
    if (!['task.completed', 'task.failed', 'task.interrupted', 'task.stopped'].includes(type)) return { handled: false }
    const mapping = mappingOf(event)
    if (mapping === undefined) return { handled: false }
    // The run is alive in this process from the first event on.
    active = true
    const node = nodeOf(mapping.nodeId)
    if (node === undefined) return { handled: false }
    // Any event for this task means the host is alive; restart its stall clock and stop
    // showing the node as stalled.
    const record = dispatched.get(mapping.taskId)
    if (record !== undefined) {
      record.lastEventAt = now()
      saveMap()
    }
    clearStall(mapping.nodeId)
    // Hash first: a passed node may still be re-reporting a changed artifact, and that
    // must reopen a signed gate even though no node transition happens.
    await detectChanges(node)
    const state = journal.state()
    const task = state.tasks[mapping.taskId]
    let handled = false
    if (task !== undefined && !DONE_TASK.has(task.status) && ACTIVE_TASK.has(task.status)) {
      if (type === 'task.completed') {
        await reportTask(mapping, event)
      } else {
        const kind = type === 'task.failed' ? 'failed' : 'blocked'
        const produced = commit((snapshot) => core.report(snapshot, {
          nodeId: mapping.nodeId,
          taskId: mapping.taskId,
          kind,
          blockedReason: type === 'task.failed' ? 'failed' : 'blocked_external',
          evidence: {
            task: mapping.rtTaskId,
            summary: event.summary ?? null,
            error: event.error ?? null,
            event: type,
          },
          at: now(),
        }))
        await runEffects(produced)
      }
      handled = true
    }
    await pump.pump()
    return { handled, view: sync() }
  }

  // Re-runs a blocked node's DoD over the files already on disk, without a new agent
  // turn. A passing recheck closes the node; a failing one returns every check result
  // so the caller can see which file failed and why.
  // The files on disk judged by the node's own DoD: shared by recheck and harvest so a
  // human-forced close always runs exactly the checks a normal report would.
  function judgeNode(node) {
    const { dir, paths } = artifactListOf(node)
    const artifacts = []
    const missing = []
    for (const path of paths) {
      const hash = hashFile(join(dir, path))
      if (hash === undefined) missing.push(path)
      else artifacts.push({ path, sha256: hash })
    }
    let review
    if (node.kind === 'review') {
      const path = join(dir, paths[0] ?? node.outputs[0])
      if (existsSync(path)) {
        const text = readFileSync(path, 'utf8')
        review = readReview === undefined ? parseReviewYaml(text) : readReview({ path, text, node })
      }
    }
    return { artifacts, missing, checks: runMachineChecks(node), forbidden: runForbidden(node), review }
  }

  async function recheckNode(nodeId) {
    const node = journal.state().nodes?.[nodeId]
    if (node === undefined) throw Object.assign(new Error(`Unknown node "${nodeId}".`), { code: 'bot/invalid' })
    if (node.kind === 'gate') throw Object.assign(new Error(`"${nodeId}" is a gate; sign or reject it instead of rechecking.`), { code: 'IllegalTransition' })
    if (node.status !== 'blocked' || node.blockedReason !== 'failed') {
      throw Object.assign(new Error(`Node "${nodeId}" is ${node.status}; recheck only applies to a node blocked by a failed DoD.`), { code: 'IllegalTransition' })
    }
    const { artifacts, missing, checks, forbidden, review } = judgeNode(node)
    try {
      const produced = commit((snapshot) => core.recheck(snapshot, {
        nodeId,
        artifacts,
        checks,
        forbidden,
        ...(review === undefined ? {} : { review }),
        evidence: { rechecked: true, missing, checks },
        at: now(),
      }))
      await runEffects(produced)
      await pump.pump()
      return { accepted: true, nodeId, events: produced, checks, forbidden, view: sync() }
    } catch (error) {
      const expected = ['DoDNotMet', 'DoDScriptMissing', 'ForbiddenHit', 'ForbiddenUnregistered', 'ArtifactClosureBroken', 'ReviewChecklistIncomplete', 'ReviewSampleMissing', 'StaleArtifact']
      if (!expected.includes(error?.code)) throw error
      return { accepted: false, nodeId, code: error.code, message: error.message, ...error.details, checks, forbidden, view: sync() }
    }
  }

  // Harvest a node whose seat already ended without sending its completion event. An
  // in-flight host task means the work is still alive: harvest must not end it early.
  async function harvestNode(nodeId) {
    const state = journal.state()
    const node = state.nodes?.[nodeId]
    if (node === undefined) throw Object.assign(new Error(`Unknown node "${nodeId}".`), { code: 'bot/invalid' })
    if (node.kind === 'gate') throw Object.assign(new Error(`"${nodeId}" is a gate; sign or reject it instead of harvesting.`), { code: 'IllegalTransition' })
    if (node.status !== 'active') throw Object.assign(new Error(`Node "${nodeId}" is ${node.status}; harvest only applies to an active node whose task already ended.`), { code: 'IllegalTransition' })
    const mapping = node.taskId === undefined ? undefined : dispatched.get(node.taskId)
    if (mapping === undefined) throw Object.assign(new Error(`Node "${nodeId}" has no host task recorded; nothing to harvest.`), { code: 'IllegalTransition' })
    if (typeof rt?.taskById !== 'function') throw Object.assign(new Error('This host cannot tell whether the task is still running; refusing to harvest.'), { code: 'IllegalTransition' })
    const found = rt.taskById(mapping.rtTaskId)
    const hostTask = found?.task ?? found
    if (['queued', 'working', 'running'].includes(hostTask?.status)) {
      throw Object.assign(new Error(`Task ${mapping.rtTaskId} is still ${hostTask.status}; harvest would end live work. Wait for it, or stop it first.`), { code: 'IllegalTransition' })
    }
    const { artifacts, missing, checks, forbidden, review } = judgeNode(node)
    const expected = ['DoDNotMet', 'DoDScriptMissing', 'ForbiddenHit', 'ForbiddenUnregistered', 'ArtifactClosureBroken', 'ReviewChecklistIncomplete', 'ReviewSampleMissing', 'StaleArtifact']
    try {
      const produced = commit((snapshot) => core.harvest(snapshot, {
        nodeId,
        artifacts,
        checks,
        forbidden,
        ...(review === undefined ? {} : { review }),
        evidence: { harvested: true, missing, checks },
        at: now(),
      }))
      await runEffects(produced)
      await pump.pump()
      return { accepted: true, nodeId, events: produced, checks, forbidden, view: sync() }
    } catch (error) {
      if (!expected.includes(error?.code)) throw error
      // The round really did end and really did fail: file the report the lost event
      // would have carried, so the node blocks for a person instead of waiting forever.
      try {
        const produced = commit((snapshot) => core.report(snapshot, {
          nodeId,
          taskId: node.taskId,
          kind: 'failed',
          evidence: { code: error.code, reason: String(error.message ?? error).slice(0, 500), harvested: true },
          at: now(),
        }))
        await runEffects(produced)
        await pump.pump()
      } catch (fallback) {
        log(`filing the harvested failure of ${nodeId} also failed: ${fallback?.message ?? fallback}`)
      }
      return { accepted: false, nodeId, code: error.code, message: error.message, ...error.details, checks, forbidden, view: sync() }
    }
  }

  // A fresh attempt for a blocked node: new task id, the failed task kept as history.
  async function retryBlocked(nodeId) {
    const node = journal.state().nodes?.[nodeId]
    if (node === undefined) throw Object.assign(new Error(`Unknown node "${nodeId}".`), { code: 'bot/invalid' })
    if (node.kind === 'gate') throw Object.assign(new Error(`"${nodeId}" is a gate; sign, reject or revoke it instead of retrying.`), { code: 'IllegalTransition' })
    if (node.status !== 'blocked') throw Object.assign(new Error(`Node "${nodeId}" is ${node.status}; retry only applies to a blocked node.`), { code: 'IllegalTransition' })
    const produced = commit((snapshot) => core.retryNode(snapshot, { nodeId, at: now() }))
    await runEffects(produced)
    await pump.pump()
    return { accepted: true, nodeId, taskId: produced.taskId, events: produced, view: sync() }
  }

  // Reopen a node a person asked to redo: it and everything under it go stale, a new
  // attempt starts at once, and the panel is told once how much was invalidated.
  async function reworkNode(nodeId, note) {
    const node = journal.state().nodes?.[nodeId]
    if (node === undefined) throw Object.assign(new Error(`Unknown node "${nodeId}".`), { code: 'bot/invalid' })
    if (node.kind === 'gate') throw Object.assign(new Error(`"${nodeId}" is a gate; revoke its signature instead of reopening it.`), { code: 'IllegalTransition' })
    if (node.status !== 'passed') throw Object.assign(new Error(`Node "${nodeId}" is ${node.status}; rework reopens a node that already passed.`), { code: 'IllegalTransition' })
    const produced = commit((snapshot) => core.rework(snapshot, { nodeId, note, at: now() }))
    await runEffects(produced)
    await pump.pump()
    const staleCount = produced.staleCount ?? produced.filter(entry => entry.kind === EVENT.NODE_STALE).length
    notifyUser(`节点 ${nodeId} 已重开返工${String(note ?? '').trim() === '' ? '' : `：${String(note).trim()}`}，${staleCount} 个节点已作废。`)
    return { accepted: true, nodeId, taskId: produced.taskId, events: produced, view: sync() }
  }

  // Why the raise was refused, in the words the person who clicked needs. A refusal
  // writes nothing at all: the question stays open, so the same click can be made again
  // once the run is in a state that allows it.
  const BUDGET_RAISE_REFUSALS = {
    'already-answered': 'That budget question is already answered; the limit is not raised twice.',
    'not-paused': 'The run is not paused, so there is no budget question to raise.',
    'not-budget': 'That question is not the run\'s budget question.',
    'not-raise': 'That is not the raise answer.',
    'not-an-option': 'That is not one of the budget question\'s own options.',
    'no-limit': 'This run has no token limit to raise.',
  }

  // The person's answer to the budget question: double the limit and put the run back to
  // running in one step, so both thresholds fire again on the new limit instead of the
  // fuse staying held down for the rest of the run.
  async function raiseBudgetAnswer(attentionId, answer) {
    let produced
    try {
      produced = commit((snapshot) => core.raiseBudget(snapshot, { attentionId, answer, at: now() }))
    } catch (error) {
      if (error?.code === 'IllegalTransition') return { accepted: false, code: 'bot/refused', message: error.message }
      throw error
    }
    if (produced.accepted === false) {
      return { accepted: false, code: 'bot/refused', message: BUDGET_RAISE_REFUSALS[produced.reason] ?? `The budget question cannot be raised (${produced.reason}).` }
    }
    // A new limit is a new budget epoch: 80% reports and the 100% stop belong to it too.
    budgetWarned = false
    budgetStopped = false
    log(`attention ${attentionId} answered: ${answer}; the token budget moved to ${produced.to} (was ${produced.from})`)
    await runEffects(produced)
    await pump.pump()
    return {
      accepted: true,
      attentionId,
      from: produced.from,
      to: produced.to,
      events: produced,
      view: sync(),
    }
  }

  const REVIEW_ESCALATION_REFUSALS = {
    'already-answered': 'That review question is already answered.',
    'not-review-escalation': 'That question is not a review escalation.',
    'unknown-review': 'The review node of that question is not in the run definition any more.',
    'unknown-answer': 'Answer a review escalation with "rework upstream" or "stop the run".',
    'accept-unwired': 'Accepting a failed review with its open findings is not implemented yet; rework the upstream node or stop the run.',
  }

  // The review escalation's answer decides the upstream work: "rework upstream" reopens
  // the reviewed node (its own and its reviews' attempts are spent, so the new round
  // carries the reason), and "stop the run" ends the run. The answer is recorded first,
  // so the journal says what the person chose.
  async function answerReviewEscalation(attentionId, answer) {
    const state = journal.state()
    const item = state.attention?.[attentionId]
    if (item === undefined || item.answered !== null) {
      return { accepted: false, code: 'bot/refused', message: REVIEW_ESCALATION_REFUSALS['already-answered'] }
    }
    if (item.reason !== 'review-escalation') {
      return { accepted: false, code: 'bot/refused', message: REVIEW_ESCALATION_REFUSALS['not-review-escalation'] }
    }
    if (answer === 'accept with the open findings') {
      return { accepted: false, code: 'bot/refused', message: REVIEW_ESCALATION_REFUSALS['accept-unwired'] }
    }
    if (answer !== 'rework upstream' && answer !== 'stop the run') {
      return { accepted: false, code: 'bot/refused', message: REVIEW_ESCALATION_REFUSALS['unknown-answer'] }
    }
    commit((snapshot) => core.answerAttention(snapshot, { attentionId, answer, at: now() }))
    if (answer === 'stop the run') {
      const produced = commit((snapshot) => core.failRun(snapshot, {
        reason: `review escalation on ${item.nodeId} stopped by the human`,
        at: now(),
      }))
      log(`attention ${attentionId} answered: ${answer}; the run is stopped`)
      await runEffects(produced)
      return { accepted: true, attentionId, stopped: true, events: produced, view: sync() }
    }
    const review = (state.pipeline?.nodes ?? []).find(node => node.id === item.nodeId)
    const upstreamId = review?.reviewOf
    if (typeof upstreamId !== 'string' || upstreamId === '') {
      return { accepted: false, code: 'bot/refused', message: REVIEW_ESCALATION_REFUSALS['unknown-review'] }
    }
    const note = `Review "${item.nodeId}" failed twice and asked for upstream changes; its open findings are in that review's file.`
    let produced
    try {
      produced = commit((snapshot) => core.rework(snapshot, { nodeId: upstreamId, note, at: now() }))
    } catch (error) {
      if (error?.code === 'IllegalTransition') return { accepted: false, code: 'bot/refused', message: error.message }
      throw error
    }
    log(`attention ${attentionId} answered: ${answer}; node ${upstreamId} reworked as attempt ${produced.attempt}`)
    await runEffects(produced)
    await pump.pump()
    return {
      accepted: true,
      attentionId,
      reworked: upstreamId,
      taskId: produced.taskId,
      attempt: produced.attempt,
      staleCount: produced.staleCount,
      events: produced,
      view: sync(),
    }
  }

  // Answer a question raised by an agent or an escalated review. It only records the
  // answer; a stale node that was held by that question becomes activatable, so the
  // pump runs once afterwards. Refusals are structured, never thrown at the caller.
  async function answerQuestion(attentionId, answer) {
    const id = String(attentionId ?? '').trim()
    const text = String(answer ?? '').trim()
    if (id === '') return { accepted: false, code: 'bot/refused', message: 'answer needs an attentionId.' }
    if (text === '') return { accepted: false, code: 'bot/refused', message: 'answer needs a non-empty answer.' }
    // The raise option on the budget question is not a recorded answer: it changes the
    // run's limit and resumes it, so it takes its own action.
    if (text === core.BUDGET_RAISE && journal.state().attention?.[id]?.reason === 'budget') {
      return raiseBudgetAnswer(id, text)
    }
    // A review escalation asks a person what to do about the upstream work. Answering it
    // must decide that work: recording the answer alone re-dispatches the same review on
    // the same artifacts (measured on a real run: attempt 3 failed exactly like 1 and 2).
    if (journal.state().attention?.[id]?.reason === 'review-escalation') {
      return answerReviewEscalation(id, text)
    }
    let produced
    try {
      produced = commit((snapshot) => core.answerAttention(snapshot, { attentionId: id, answer: text, at: now() }))
    } catch (error) {
      if (error?.code === 'IllegalTransition') return { accepted: false, code: 'bot/refused', message: error.message }
      throw error
    }
    if (produced.accepted === false) {
      return { accepted: false, code: 'bot/refused', message: `Attention "${id}" is already answered.` }
    }
    // His own action, not a status the user needs to be told about.
    log(`attention ${id} answered: ${text}`)
    await pump.pump()
    return { accepted: true, attentionId: id, events: produced, view: sync() }
  }

  // User decisions: the gate card signs or rejects, the run pauses or resumes. The
  // gate binds the hashes the card shows; the core compares them with what it
  // registered and refuses a stale signature. Signing itself does not pump — the
  // caller wakes the run once, so a seam sees exactly the decision's events.
  async function onGoalControl(input = {}) {
    const state = journal.state()
    const action = String(input.action ?? '')
    if (action === 'pause' || action === 'resume') {
      const produced = commit((snapshot) => (action === 'pause' ? core.pause(snapshot) : core.resume(snapshot)))
      await runEffects(produced)
      // A paused run holds neither a node seat nor a line slot, and nothing will pump it
      // again by itself: hand both back now so the next line enters immediately.
      await reconcileSlots()
      return { events: produced, view: sync() }
    }
    if (action === 'stop') {
      const produced = commit((snapshot) => core.failRun(snapshot, { reason: input.reason ?? 'stopped by the user', at: now() }))
      await runEffects(produced)
      await reconcileSlots()
      return { events: produced, view: sync() }
    }
    if (action === 'interrupt') return interruptTask(String(input.taskId ?? ''), input)
    if (action === 'recheck') return recheckNode(String(input.nodeId ?? input.gateId ?? ''))
    if (action === 'harvest') return harvestNode(String(input.nodeId ?? input.gateId ?? ''))
    if (action === 'rework') return reworkNode(String(input.nodeId ?? input.gateId ?? ''), input.note)
    if (action === 'answer') return answerQuestion(input.attentionId, input.answer)
    if (action === 'retry') return retryBlocked(String(input.nodeId ?? input.gateId ?? ''))
    const gateId = String(input.gateId ?? input.nodeId ?? '')
    if (!['sign', 'approve', 'gate-sign', 'reject', 'gate-reject', 'revoke', 'gate-revoke'].includes(action)) {
      throw Object.assign(new Error(`Unknown engine action "${action}".`), { code: 'bot/invalid' })
    }
    if (action === 'revoke' || action === 'gate-revoke') {
      // A signature can be taken back; the core appends a reopened event and stales
      // the gate and everything under it, and the pump re-dispatches.
      const produced = commit((snapshot) => core.sign(snapshot, {
        gateId,
        decision: 'revoke',
        note: input.note,
        by: 'human',
        at: now(),
      }))
      gateReminders.delete(gateId)
      gateDeadlines.delete(gateId)
      gateChangeNotified.delete(gateId)
      await runEffects(produced)
      const staleCount = produced.filter(entry => entry.kind === EVENT.NODE_STALE).length
      notifyUser(`门禁 ${gateId} 的签字已撤销，${staleCount} 个节点重新排队。原因：${String(input.note ?? '').trim()}`)
      return { events: produced, view: sync() }
    }
    const reject = action === 'reject' || action === 'gate-reject'
    let produced
    if (reject) {
      produced = commit((snapshot) => core.sign(snapshot, {
        gateId,
        decision: 'reject',
        target: input.target ?? input.rejectTarget,
        reasonCode: input.reasonCode ?? input.reason?.code,
        note: input.note ?? input.reason?.note,
        by: 'human',
        at: now(),
      }))
      gateReminders.delete(gateId)
      gateDeadlines.delete(gateId)
      gateChangeNotified.delete(gateId)
    } else {
      const gate = state.gates[gateId]
      if (gate === undefined) throw Object.assign(new Error(`Unknown gate "${gateId}".`), { code: 'bot/invalid' })
      // The card's bound set is what the user saw; the core still compares it with
      // the registered hashes, so a stale card cannot sign a changed file.
      const bound = Array.isArray(input.bound) && input.bound.length > 0
        ? input.bound.map(item => ({ path: String(item.path), sha256: String(item.sha256 ?? '') }))
        : gate.binds.map(path => ({ path, sha256: hashFile(physicalOf(state, path)) ?? null }))
      produced = commit((snapshot) => core.sign(snapshot, {
        gateId,
        decision: 'approve',
        bound,
        note: input.note,
        by: 'human',
        at: now(),
      }))
      gateReminders.delete(gateId)
      gateDeadlines.delete(gateId)
      gateChangeNotified.delete(gateId)
    }
    await runEffects(produced)
    return { events: produced, view: sync() }
  }

  // A lost worker is rebuilt through the same task id: generation+1, then dispatched
  // again. Rebuilding must not create a second engine task for the same work.
  // A lost task is rebuilt under the same id, and a worker's host seat is handed straight
  // to the new session: TASK_LOST and TASK_REBUILT are committed in one synchronous step
  // and the pump never runs between them, so no `release`/`acquire` happens here. That is
  // deliberate — a released seat could be taken by another run in the gap, and the same
  // worker would then queue behind work that arrived later.
  // Stop one task and let the run continue. The node is not failed: it is blocked because
  // a person decided to stop this seat, which the panel shows under "waiting for you" and
  // `retry`/`recheck` can pick up. The prohibition on inventing facts is why the reason,
  // the evidence and the node's own `interrupted` mark all say a human did it — an agent
  // that gave up and a person who stopped it must never look the same afterwards.
  async function interruptTask(taskId, input = {}) {
    const state = journal.state()
    const task = state.tasks?.[taskId]
    if (task === undefined) {
      return { accepted: false, code: 'bot/not-found', message: `Unknown task "${taskId}".` }
    }
    const node = state.nodes?.[task.nodeId]
    if (node === undefined) {
      return { accepted: false, code: 'bot/not-found', message: `Task "${taskId}" belongs to unknown node "${task.nodeId}".` }
    }
    if (task.status !== 'queued' && task.status !== 'working') {
      return { accepted: false, code: 'IllegalTransition', status: task.status, message: `Task "${taskId}" is ${task.status}; only a running task can be interrupted.` }
    }
    const isWorker = task.parentTaskId !== null && task.parentTaskId !== undefined
    if (!isWorker && node.status !== 'active') {
      return { accepted: false, code: 'IllegalTransition', status: node.status, message: `Node "${node.id}" is ${node.status}; its task is not the one running it.` }
    }
    const at = now()
    const note = String(input.note ?? '').trim()
    const reason = `interrupted by the user at ${new Date(at).toISOString()} (task ${taskId})${note === '' ? '' : `: ${note}`}`
    const produced = commit((snapshot) => core.report(snapshot, {
      nodeId: node.id,
      taskId,
      kind: 'blocked',
      blockedReason: 'human_decision',
      reason,
      evidence: { interruptedBy: 'human', at, taskId, ...(note === '' ? {} : { note }) },
      at,
    }))
    await runEffects(produced)
    const mapping = dispatched.get(taskId)
    if (mapping !== undefined) await stopHostTask(mapping, 'interrupted by the user')
    await pump.pump()
    // One notice, in the room: the run goes on, and this is where the seat stopped.
    notifyUser(`任务 ${taskId} 已被你打断（节点 ${node.id}）：run 继续，可用 retry 或 recheck 接手。`)
    log(`task ${taskId} of node ${node.id} interrupted by the user at ${new Date(at).toISOString()}`)
    return { accepted: true, taskId, nodeId: node.id, events: produced, view: sync() }
  }

  async function rebuildLostTask(taskId) {
    const state = journal.state()
    const task = state.tasks[taskId]
    if (task === undefined || task.status !== 'lost') return false
    const produced = commit((snapshot) => core.rebuild(snapshot, { taskId, at: now() }))
    if (produced.rebuilt !== true) return false
    await runEffects(produced)
    const rebuilt = journal.state().tasks[taskId]
    if (rebuilt === undefined) return false
    const effect = {
      taskId,
      node: rebuilt.nodeId,
      agentId: rebuilt.owner,
      mode: rebuilt.mode ?? 'worker',
      parentTaskId: rebuilt.parentTaskId ?? null,
      depth: rebuilt.depth ?? 1,
    }
    try {
      await dispatchTask(effect)
    } catch (error) {
      log(`re-dispatch of rebuilt task ${taskId} failed: ${error?.message ?? error}`)
      await scheduleRetry(effect, error)
    }
    return true
  }

  // Restart recovery: a dispatched task whose Session is gone is marked lost, and the
  // pump rebuilds its inbox before dispatching anything new.
  async function recover() {
    const state = journal.state()
    for (const [taskId, mapping] of dispatched) {
      const task = state.tasks[taskId]
      if (task === undefined || !ACTIVE_TASK.has(task.status)) continue
      const alive = typeof rt?.taskById === 'function' ? rt.taskById(mapping.rtTaskId) : undefined
      if (alive !== undefined) continue
      commit(() => [{ kind: EVENT.TASK_LOST, taskId, reason: 'session lost', at: now() }])
      const lost = journal.state().tasks[taskId]
      if (lost !== undefined && lost.parentTaskId !== null && lost.parentTaskId !== undefined) await rebuildLostTask(taskId)
    }
    await pump.pump()
    return sync()
  }

  // Drop a task whose agent reported it cannot continue, without waiting for DS Bot.
  async function taskLost(rtTaskId, reason = 'session lost') {
    for (const [taskId, mapping] of dispatched) {
      if (mapping.rtTaskId !== rtTaskId) continue
      commit(() => [{ kind: EVENT.TASK_LOST, taskId, reason, at: now() }])
      const lost = journal.state().tasks[taskId]
      if (lost !== undefined && lost.parentTaskId !== null && lost.parentTaskId !== undefined) await rebuildLostTask(taskId)
      await pump.pump()
      return true
    }
    return false
  }

  // ---- lateral task-to-task messages (M4) ---------------------------------------
  // A task agent talks to another task agent through the engine, never directly: the
  // core checks the causal chain and the budgets, the journal records the message, and
  // only then is it delivered once into the target seat. A refusal is an event too, so
  // it cannot look like a delivery, and the run's escalations keep it visible.
  async function peerSend(fromTaskId, input = {}) {
    const from = String(fromTaskId ?? '')
    const to = String(input.to ?? '').trim()
    const text = String(input.text ?? '').trim()
    if (to === '') return { ok: false, code: 'bot/invalid', message: 'peer_send needs the engine task id of the recipient.' }
    if (text === '') return { ok: false, code: 'bot/invalid', message: 'peer_send needs a non-empty text.' }
    if (from === '') return { ok: false, code: 'NotEngineTask', message: 'peer_send only works inside a task the engine started.' }
    const requested = Array.isArray(input.path) ? input.path.map(String).filter(id => id !== '') : []
    const path = requested.length > 0 ? requested : [from]
    // A one-hop path opens an exchange; a longer one continues it, so it is a reply
    // unless the caller says otherwise.
    const kind = input.kind === 'request' || input.kind === 'reply' ? input.kind : (path.length > 1 ? 'reply' : 'request')
    const target = dispatched.get(to)
    const before = journal.state().escalations?.length ?? 0
    // A chain that visits a task twice is a loop, however plausible the edges look: the
    // core's own budget check allows a chain to walk back and forth, the tool does not.
    const seen = new Set()
    const loops = path.some(id => (seen.has(id) ? true : (seen.add(id), false)))
    const written = commit((snapshot) => (loops
      ? core.refusePeer(snapshot, { from, to, kind, path, text, reason: 'cycle' })
      : core.peer(snapshot, { from, to, kind, path, text, targetReady: target?.sessionId !== undefined })))
    if (written.accepted === false) {
      const reason = String(written.reason ?? 'refused')
      log(`peer message ${from} -> ${to} refused: ${reason}`)
      // One escalation per chain: the core records it, this only tells the room once.
      if ((journal.state().escalations?.length ?? 0) > before) {
        const state = journal.state()
        const entry = state.escalations.at(-1)
        const who = [entry?.owner, entry?.toOwner].filter(name => typeof name === 'string' && name !== '')
        notifyPeerEscalation(from, to, reason, who)
      }
      sync()
      await persist()
      return {
        ok: false,
        // The reason is the code a caller branches on; PEER_REJECTED names the refusal
        // class so one check still catches every limit.
        code: reason,
        error: 'PEER_REJECTED',
        reason,
        message: reason === 'peer-to-peer-disabled'
          ? 'peer_send 被拒（peer-to-peer-disabled）：角色之间不直接对话，请把需要协调的事报告给你所属的任务线（主-子agent），由它决定下一步；不要重试。'
          : `peer_send was refused: ${reason}. Report it to the agent that dispatched you instead of retrying.`,
      }
    }
    // Accepted: the event is the audit record and stays even if delivery fails; the
    // target is told once, in its own seat.
    const delivered = await deliverPeer(to, from, text)
    if (!delivered) log(`peer message ${from} -> ${to} recorded but not delivered: no seat to deliver to`)
    sync()
    await persist()
    return { ok: true, taskId: to, kind, hop: written.hop ?? path.length + 1 }
  }

  async function deliverPeer(to, from, text) {
    const mapping = dispatched.get(to)
    if (mapping?.sessionId === undefined) return false
    if (typeof rt?.deliver !== 'function') return false
    try {
      await rt.deliver({
        ...(dispatched.get(from)?.botId === undefined ? {} : { fromId: dispatched.get(from).botId }),
        toId: mapping.botId,
        sessionId: mapping.sessionId,
        role: 'task-report',
        taskId: mapping.rtTaskId,
        recordExchange: false,
        // A peer message is for the turn the target is in: a follow-up waits for its next
        // turn, and a task seat usually answers and reports in one turn, so the queued
        // message is dropped when that turn ends (measured on a real run: the inbox was
        // spliced out with nothing inserted and the message never reached the turn). Steer
        // cuts into the running turn, which is what "the engine relays it" means. An idle
        // seat takes the follow-up as its next message.
        steer: turnInFlight(mapping.sessionId),
        text: `A message from another task of this run (${from}):\n${text}`,
      })
      return true
    } catch (error) {
      log(`delivering the peer message ${from} -> ${to} failed: ${error?.message ?? error}`)
      return false
    }
  }

  // The role agents of both ends hear about a refused exchange once per chain. The
  // escalation entry is the record; this is the sentence a person in the room reads.
  function notifyPeerEscalation(from, to, reason, owners) {
    const who = owners.length === 0 ? '双方角色 agent' : owners.join(' 与 ')
    notifyUser(`Task ${from} 与 Task ${to} 的对话被引擎拒绝（${reason}）：请 ${who} 决定是继续、换路径还是上 Conductor。`)
  }

  // The worker_spawn tool calls `requestWorker`; the alias is the natural shape a
  // host or a caller may expect from the core API's name.
  const requestWorker = async (parentTaskId, input = {}) => {
    try {
      const produced = commit((snapshot) => core.spawnWorker(snapshot, {
        taskId: parentTaskId,
        title: input.title,
        brief: input.brief,
        at: now(),
      }))
      // The spawn committed outside a pump pass, so its dispatch effect is run here;
      // a pump alone would only look at state and never see the new event's effect.
      await runEffects(produced)
      await pump.pump()
      // The task exists in the journal either way; whether a session exists yet is the
      // host's answer, and the caller is told which one it got.
      if (!dispatched.has(produced.taskId)) {
        return { ok: false, queued: true, reason: 'host-limit', taskId: produced.taskId, depth: produced.depth }
      }
      return { ok: true, taskId: produced.taskId, depth: produced.depth }
    } catch (error) {
      if (error?.code === 'WorkerLimitExceeded' || error?.code === 'DepthExceeded' || error?.code === 'IllegalTransition') {
        return { ok: false, code: error.code, ...error.details }
      }
      throw error
    }
  }

  const adapter = {
    dir: runDir,
    pump: async () => {
      while (pending.size > 0) await Promise.all(pending)
      return pump.pump()
    },
    start,
    onTaskEvent,
    onGoalControl,
    recover,
    taskLost,
    view: () => sync(),
    journal,
    // The host tools resolve an engine task session through this.
    taskOfSession: sessionId => {
      for (const [taskId, mapping] of dispatched) {
        if (mapping.sessionId !== sessionId) continue
        return { engineTaskId: taskId, roomId: room?.id, ...mapping }
      }
      return undefined
    },
    // worker_spawn commits the event and lets the pump dispatch; a quota refusal
    // commits nothing, so no session is created for a rejected worker.
    requestWorker,
    // peer_send: the engine validates the chain and the budgets, records the message,
    // and only then relays it to the other task's own seat.
    peerSend,
    workersOf: parentTaskId => {
      const state = journal.state()
      const parent = state.tasks[parentTaskId]
      if (parent === undefined) return undefined
      const limit = parent.workers?.limit ?? 0
      const active = parent.workers?.active ?? 0
      return {
        taskId: parentTaskId,
        mode: parent.mode ?? 'worker',
        limit,
        active,
        remaining: Math.max(0, limit - active),
        workers: Object.values(state.tasks)
          .filter(task => task.parentTaskId === parentTaskId)
          .map(task => ({ taskId: task.id, status: task.status, depth: task.depth, title: task.title ?? null })),
      }
    },
    dispose: () => {
      pump.dispose()
      budgetUsage.clear()
      rt?.engineGate?.releaseRun?.(gateKey())
      releaseLineSlot()
      unsubscribe?.()
      if (typeof unsubscribeUsage === 'function') unsubscribeUsage()
      if (rt?.engines instanceof Map && room?.id !== undefined && rt.engines.get(room.id) === adapter) rt.engines.delete(room.id)
    },
    _internal: { step, hashPath, parseReviewYaml },
  }
  if (rt?.engines instanceof Map && room?.id !== undefined) rt.engines.set(room.id, adapter)
  return adapter
}
