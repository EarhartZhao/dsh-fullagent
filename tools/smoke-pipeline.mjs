// Runs product-full.yaml from S0 to S9 with stub check results, so CI proves the
// defined pipeline is parseable and complete, not just that the engine unit-tests pass.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { start, ready, activate, report, snapshot, replay } from '../ds-bot/src/host/engine/core.js'
import { sign } from '../ds-bot/src/host/engine/gates.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const yaml = readFileSync(join(root, '.dsh/pipeline/product-full.yaml'), 'utf8')

const { parse: parseYaml } = await import('../tools/lib/yaml.mjs')
const def = parseYaml(yaml)
const H = 'a'.repeat(64)
let events = start(def, { runId: 'ci' })
let state = snapshot(events)
let waves = 0
while (waves++ < 60) {
  const next = ready(state)
  if (next.length === 0) break
  for (const id of next) {
    const node = state.nodes[id]
    events.push(...activate(state, id)); state = snapshot(events)
    if (node.kind === 'gate') {
      const bound = state.gates[id].binds.map(p => ({ path: p, sha256: state.artifacts[p].sha256 }))
      events.push(...sign(state, { gateId: id, decision: 'approve', by: 'human', bound, note: 'ci' }))
      state = snapshot(events)
      continue
    }
    const checks = (node.dod?.machine ?? []).filter(x => !String(x).startsWith('file:'))
      .map(x => ({ id: String(x).replace(/^cmd:/, ''), exitCode: 0 }))
    const input = { nodeId: id, taskId: state.nodes[id].taskId, kind: 'ready', checks, artifacts: node.outputs.map(p => ({ path: p, sha256: H })) }
    if (node.kind === 'review') input.review = { checklist: node.checklist.map(c => ({ id: c, status: 'pass', evidence: `${node.outputs[0]}:1` })) }
    events.push(...report(state, input)); state = snapshot(events)
  }
}
const passed = state.nodeOrder.filter(id => state.nodes[id].status === 'passed').length
if (passed !== state.nodeOrder.length) {
  console.error(`pipeline stalled: ${passed}/${state.nodeOrder.length} passed`)
  process.exit(1)
}
if (JSON.stringify(snapshot(events)) !== JSON.stringify(replay(events))) {
  console.error('snapshot != replay')
  process.exit(1)
}
console.log(`ok: ${state.nodeOrder.length} nodes, ${waves} waves, ${state.seq} events`)
