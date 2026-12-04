// Human gates: signatures, artifact bindings, rejection routing and stale propagation.
// The core never hashes a file; the adapter puts sha256 into the event and the core
// only compares it, so this module stays pure and testable without a disk.
import { EVENT, event, fail, result } from './events.js'
import { ancestorsOf, descendantsOf } from './graph.js'

export const REASON_CODES = Object.freeze([
  'scope',
  'acceptance-missing',
  'design-conflict',
  'contract-break',
  'quality',
  'risk',
  'wrong-target',
])

const HEX64 = /^[a-f0-9]{64}$/i
const WEAK_NOTE = /^(再?改改|改改|不行|重做|不对|no|fix|nope)[.!。！]*$/i
const isBound = value => value !== null && typeof value === 'object' && typeof value.path === 'string' && HEX64.test(String(value.sha256 ?? ''))

// The gate in a state, with the static node beside it. Undefined when either is missing.
export function gateOf(state, gateId) {
  const gate = state.gates[gateId]
  const node = state.nodes[gateId]
  return gate === undefined || node === undefined ? undefined : { gate, node }
}

const staticNodes = state => state.pipeline?.nodes ?? []
const nodesOf = state => staticNodes(state)

// A rejected target reopens the blamed node and stales everything below it. The target
// itself is stale, not active: it becomes ready again on the next pump and gets a fresh
// task, so a rejection never silently resumes old work.
// A node going stale invalidates the questions hanging on it: the person no longer
// has that decision to make. The answer is recorded as an event, so a replay reaches
// the same state, and `note` (a rework reason) rides on the target's own event.
export function staleEvents(state, ids, target, reason, note) {
  const events = []
  for (const id of ids) {
    const node = state.nodes[id]
    if (node === undefined) continue
    events.push(event(EVENT.NODE_STALE, {
      nodeId: id,
      reason,
      target,
      ...(note !== undefined && note !== '' && id === target ? { note } : {}),
    }))
    for (const item of Object.values(state.attention ?? {})) {
      if (item.nodeId !== id || item.answered !== null) continue
      events.push(event(EVENT.ATTENTION_ANSWERED, { attentionId: item.id, answer: 'stale' }))
    }
  }
  return events
}

function staleDownstream(state, target, reason) {
  return staleEvents(state, [target, ...descendantsOf(nodesOf(state), target)], target, reason)
}

// Which reviews under this gate were the author checking their own work, and how many
// items each one sampled. Read here, at the moment of signing, so the signature itself
// carries the fact: a later reader of the run cannot tell self-review from independent
// review by the shape of anything else.
export function selfReviewUnder(state, gateId) {
  const under = ancestorsOf(state.pipeline?.nodes ?? [], gateId)
  const out = []
  for (const [nodeId, node] of Object.entries(state.nodes ?? {})) {
    if (node?.kind !== 'review' || node.selfReview === null || node.selfReview === undefined) continue
    if (!under.has(nodeId)) continue
    out.push({ nodeId, sampled: node.selfReview.sampled ?? 0 })
  }
  return out.sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0))
}

function closeGate(state, nodeId, note, bound) {
  return [
    event(EVENT.GATE_SIGNED, { gateId: nodeId, by: 'human', bound, selfReview: selfReviewUnder(state, nodeId), ...(note === undefined ? {} : { note }) }),
    event(EVENT.NODE_COMPLETED, { nodeId, gateId: nodeId, by: 'human', bound }),
  ]
}

// decision = approve | reject. An approval needs the exact bound set the gate declares;
// a rejection needs a whitelisted target, a reason code and a specific note.
export function sign(state, input = {}) {
  const gateId = String(input.gateId ?? input.nodeId ?? '')
  const found = gateOf(state, gateId)
  if (found === undefined) fail('IllegalTransition', `Unknown gate "${gateId}".`, { gateId })
  const { gate, node } = found
  if (node.kind !== 'gate') fail('IllegalTransition', `"${gateId}" is not a gate.`, { gateId, kind: node.kind })
  if (input.by !== undefined && String(input.by) !== 'human') {
    fail('GateNotSignable', `Gate "${gateId}" is signed by the user, not by an agent.`, { gateId, by: String(input.by) })
  }
  const rawDecision = String(input.decision ?? 'approve')
  const decision = rawDecision === 'approved' ? 'approve' : rawDecision === 'rejected' ? 'reject' : rawDecision
  // Revoking a signature is checked before the open/active condition: a signed gate
  // has already passed, so the normal decision gate would refuse it.
  if (decision === 'revoke') {
    if (gate.state !== 'signed') {
      fail('IllegalTransition', `Gate "${gateId}" is ${gate.state}; only a signed gate can be revoked.`, { gateId, state: gate.state })
    }
    const revokedNote = String(input.note ?? '').trim()
    if (revokedNote === '' || WEAK_NOTE.test(revokedNote)) {
      fail('IllegalTransition', `A revocation needs a specific reason, not "${revokedNote}".`, { gateId })
    }
    const stale = staleDownstream(state, gateId, `gate ${gateId} signature revoked`)
    const events = [
      event(EVENT.GATE_REOPENED, { gateId, reason: 'revoked', by: 'human', note: revokedNote }),
      ...stale,
    ]
    return result(events, { accepted: true, decision, gateId, staleCount: stale.length })
  }
  const readyAfterStale = node.status === 'stale' && node.needs.every(need => state.nodes[need]?.status === 'passed')
  if ((node.status !== 'active' && !readyAfterStale) || (gate.state !== 'open' && gate.state !== 'signed')) {
    fail('IllegalTransition', `Gate "${gateId}" is not open for a decision.`, { gateId, status: node.status, state: gate.state })
  }
  if (decision === 'approve') {
    const bound = Array.isArray(input.bound) ? input.bound : Array.isArray(input.binds) ? input.binds : []
    if (!bound.every(isBound)) fail('StaleArtifact', `Gate "${gateId}" needs a sha256 for every bound artifact.`, { gateId })
    const want = [...new Set(gate.binds)].sort()
    const got = [...new Set(bound.map(item => item.path))].sort()
    if (want.join('\n') !== got.join('\n')) {
      fail('StaleArtifact', `Gate "${gateId}" binds [${want.join(', ')}], but the signature covers [${got.join(', ')}].`, { gateId, binds: want, bound: got })
    }
    for (const item of bound) {
      const registered = state.artifacts[item.path]
      if (registered !== undefined && registered.sha256 !== item.sha256) {
        fail('StaleArtifact', `Artifact "${item.path}" changed after the signature was prepared.`, { gateId, path: item.path })
      }
    }
    return result(closeGate(state, gateId, input.note === undefined ? undefined : String(input.note), bound), { accepted: true, decision, gateId })
  }
  if (decision !== 'reject') fail('IllegalTransition', `Unknown gate decision "${decision}".`, { gateId, decision })
  const target = String(input.rejectTarget ?? input.target ?? '')
  if (target === '') fail('IllegalTransition', `Gate "${gateId}" needs a reject target.`, { gateId, allowed: gate.rejectTargets })
  if (!Array.isArray(gate.rejectTargets) || !gate.rejectTargets.includes(target)) {
    fail('IllegalTransition', `"${target}" is not one of the gate's reject targets: ${(gate.rejectTargets ?? []).join(', ')}.`, { gateId, target, allowed: gate.rejectTargets ?? [] })
  }
  if (!ancestorsOf(nodesOf(state), gateId).has(target)) {
    fail('IllegalTransition', `"${target}" is not upstream of gate "${gateId}".`, { gateId, target })
  }
  const reasonCode = String(input.reasonCode ?? input.reason?.code ?? '')
  if (!REASON_CODES.includes(reasonCode)) {
    fail('IllegalTransition', `Gate "${gateId}" needs a reason code (${REASON_CODES.join(', ')}).`, { gateId, reasonCode })
  }
  const note = String(input.note ?? '').trim()
  if (note === '' || WEAK_NOTE.test(note)) {
    fail('IllegalTransition', `A rejection needs a specific reason, not "${note}".`, { gateId, target })
  }
  const events = [
    event(EVENT.GATE_REJECTED, { gateId, target, reasonCode, note }),
    event(EVENT.GATE_REOPENED, { gateId, reason: 'rejected', target }),
    ...staleDownstream(state, target, `gate ${gateId} rejected`),
  ]
  return result(events, { accepted: true, decision, gateId, target })
}

// The adapter registers what the node actually wrote; a later change is what invalidates
// an old signature. Comparison only, never hashing.
export function registerArtifact(state, input = {}) {
  const nodeId = String(input.nodeId ?? '')
  const path = String(input.path ?? '')
  const sha256 = String(input.sha256 ?? '')
  if (state.nodes[nodeId] === undefined) fail('IllegalTransition', `Unknown node "${nodeId}".`, { nodeId })
  if (path === '' || !HEX64.test(sha256)) fail('IllegalTransition', 'An artifact needs a path and a sha256.', { nodeId, path })
  return result([event(EVENT.ARTIFACT_REGISTERED, { nodeId, path, sha256 })], { accepted: true, nodeId, path })
}

// A signed gate that binds `path` loses its signature the moment the hash changes; every
// node below that gate is stale. This is the whole value of binding a signature to a hash.
export function changeArtifact(state, input = {}) {
  const path = String(input.path ?? '')
  const sha256 = String(input.sha256 ?? '')
  const nodeId = String(input.nodeId ?? state.artifacts[path]?.nodeId ?? '')
  if (path === '' || !HEX64.test(sha256)) fail('IllegalTransition', 'A changed artifact needs a path and a sha256.', { path })
  const events = [event(EVENT.ARTIFACT_CHANGED, { nodeId, path, sha256 })]
  for (const gate of Object.values(state.gates)) {
    if (gate.state !== 'signed') continue
    const bound = gate.decision?.bound ?? []
    const hit = bound.find(item => item.path === path)
    if (hit === undefined || hit.sha256 === sha256) continue
    events.push(event(EVENT.GATE_REOPENED, { gateId: gate.id, reason: 'artifact-changed', path }))
    events.push(...staleDownstream(state, gate.id, `artifact ${path} changed after signing`))
  }
  return result(events, { accepted: true, path, reopened: events.some(item => item.kind === EVENT.GATE_REOPENED) })
}

// Called by the pump before dispatch: a gate whose bound file no longer matches is
// reopened even if nobody touched the gate itself.
export function verifyBindings(state) {
  const events = []
  for (const gate of Object.values(state.gates)) {
    if (gate.state !== 'signed') continue
    const changed = (gate.decision?.bound ?? []).filter(item => {
      const registered = state.artifacts[item.path]
      return registered !== undefined && registered.sha256 !== item.sha256
    })
    if (changed.length === 0) continue
    events.push(event(EVENT.GATE_REOPENED, { gateId: gate.id, reason: 'artifact-changed', paths: changed.map(item => item.path) }))
    events.push(...staleDownstream(state, gate.id, `bound artifact changed: ${changed.map(item => item.path).join(', ')}`))
  }
  return result(events, { reopened: events.length > 0 })
}
