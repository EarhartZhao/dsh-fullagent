// 19 个 DoD 脚本的自检：先在临时目录造一份「合法 run」，全部期望通过；
// 再逐条制造坏数据，确认对应脚本真的会红——防的是「永远 exit 0」的假绿。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { parse as parseYaml } from './lib/yaml.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const sha = (s) => createHash('sha256').update(s).digest('hex')

const ACC = `acceptance:
  - id: ASC-001
    given: 用户已登录
    when: 打开订单页
    then: 显示最近 30 天订单
  - id: ASC-002
    given: 用户未登录
    when: 打开订单页
    then: 跳转登录
`

const FILES = {
  'run/S0-intake/brief.md': `# Brief\n\n## 目标\n让用户能查看订单。\n\n## 成功指标\n订单页可用率 99.9%。\n\n## 非目标\n不做订单导出。\n`,
  'run/S1-product/prd.md': `# PRD\n\n## 验收\nASC-001 / ASC-002\n`,
  'run/S1-product/acceptance.yaml': ACC,
  'run/S1-product/scope.md': `# Scope\n\n## 非目标\n- 不做订单导出\n- 不做多语言\n`,
  'run/S2-ux/flows.md': `# Flows\n\n| 验收 | 界面 |\n|---|---|\n| ASC-001 | 订单列表 |\n| ASC-002 | 登录页 |\n`,
  'run/S2-ux/wireframes/orders.md': `订单列表线框\n`,
  'run/S2-ux/a11y-checklist.md': `# A11y\n- [x] 对比度 ≥ 4.5:1\n- [x] 键盘路径可达\n`,
  'run/S3-arch/openapi.yaml': `openapi: 3.0.3\ninfo:\n  title: demo\n  version: 1.0.0\npaths:\n  /orders:\n    get:\n      responses:\n        "200":\n          description: ok\n        "401":\n          description: unauthorized\n`,
  'run/S3-arch/migrations/001_init.sql': `-- up\ncreate table orders(id int);\n-- down\ndrop table orders;\n`,
  'run/S4-build-frontend/package.json': JSON.stringify({ name: 'demo-fe', scripts: { build: 'tsc' } }, null, 2),
  'run/S4-build-frontend/.dsh/ci-report.json': JSON.stringify({ checks: [{ name: 'lint', status: 0 }, { name: 'typecheck', status: 0 }, { name: 'unit', status: 0 }, { name: 'contract', status: 0 }] }),
  'run/S4-build-frontend/.dsh/pr.json': JSON.stringify({ additions: 120, deletions: 40 }),
  'run/S4-build-frontend/.dsh/deps.json': JSON.stringify({ added: ['zod'] }),
  'run/S5-integrate/integration-url.txt': 'http://127.0.0.1:3100\n',
  'run/S5-integrate/.dsh/smoke.json': JSON.stringify({ status: 0 }),
  'run/S6-verify/test-plan.md': `# Test plan\n覆盖 ASC-001、ASC-002\n`,
  'run/S6-verify/e2e/orders.spec.js': `test('orders', () => { /* ASC-001 ASC-002 */ })\n`,
  'run/S6-verify/defects.yaml': `defects: []\n`,
  'run/S6-verify/quality-report.md': `# 质量报告\n覆盖率: 82%\n`,
  'run/S7-release/release-plan.md': `# 发布计划\n灰度 10% 起步。\n发布窗口：周二 22:00。\n`,
  'run/S7-release/runbook.md': `# Runbook\n`,
  'run/S7-release/rollback.sh': `#!/bin/sh\nkubectl rollout undo deploy/demo\n`,
  'run/S7-release/monitoring.md': `# 监控\n告警：5xx > 1%。\n`,
  'run/S7-release/.dsh/rollback-drill.json': JSON.stringify({ exitCode: 0, at: '2026-11-30T10:00:00Z' }),
  'run/S8-operate/release-report.md': `# 发布结果\n灰度 10% 观察 30 分钟。\n`,
  'run/S8-operate/changelog.md': `# Changelog\n\n## v0.1.0\n- 订单页\n`,
  'run/S8-operate/.dsh/observe.json': JSON.stringify({ errorRate: 0.002, p95Ms: 180 }),
  'run/S9-retro/retro.md': `# Retro\n\n## 假设错了什么\n- 以为订单接口能直接复用，实际需要新分页。\n`,
}

function build() {
  const root = mkdtempSync(join(tmpdir(), 'dod-'))
  const run = join(root, 'run')
  for (const [rel, body] of Object.entries(FILES)) {
    const abs = join(root, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, body)
  }
  const prd = FILES['run/S1-product/prd.md']
  writeFileSync(join(run, 'run.json'), JSON.stringify({
    runId: 'R1',
    gates: [{ id: 'G1', bound: [{ path: 'S1-product/prd.md', sha256: sha(prd) }] }],
  }, null, 2))
  return root
}

const R = (root, p) => join(root, 'run', p)

const CASES = [
  ['check-brief.mjs', (r) => [R(r, 'S0-intake/brief.md')], 0],
  ['check-scope.mjs', (r) => [R(r, 'S1-product/scope.md')], 0],
  ['check-acceptance.mjs', (r) => [R(r, 'S1-product/acceptance.yaml')], 0],
  ['check-flows-coverage.mjs', (r) => [R(r, 'S2-ux')], 0],
  ['check-a11y.mjs', (r) => [R(r, 'S2-ux/a11y-checklist.md')], 0],
  ['check-openapi.mjs', (r) => [R(r, 'S3-arch/openapi.yaml')], 0],
  ['check-migrations.mjs', (r) => [R(r, 'S3-arch')], 0],
  ['check-ci.mjs', (r) => [R(r, 'S4-build-frontend')], 0],
  ['check-pr-size.mjs', (r) => [R(r, 'S4-build-frontend')], 0],
  ['check-smoke.mjs', (r) => [R(r, 'S5-integrate')], 0],
  ['check-verify.mjs', (r) => [R(r, 'S6-verify')], 0],
  ['check-acceptance-refs.mjs', (r) => [R(r, 'S6-verify')], 0],
  ['check-release.mjs', (r) => [R(r, 'S7-release')], 0],
  ['check-release-report.mjs', (r) => [R(r, 'S8-operate')], 0],
  ['check-retro.mjs', (r) => [R(r, 'S9-retro/retro.md')], 0],
  ['forbid-secret.mjs', (r) => [R(r, 'S4-build-frontend')], 0],
  ['forbid-dep.mjs', (r) => [R(r, 'S4-build-frontend')], 0],
  ['forbid-lockfile.mjs', (r) => [R(r, 'S4-build-frontend')], 2],
  ['forbid-upstream.mjs', (r) => [R(r, 'S6-verify'), 'S1-product'], 0],
]

const MUTATIONS = [
  ['check-acceptance.mjs', 'run/S1-product/acceptance.yaml', ACC.replace('ASC-002', 'ASC-001'), (r) => [R(r, 'S1-product/acceptance.yaml')]],
  ['check-verify.mjs', 'run/S6-verify/defects.yaml', `defects:\n  - id: D1\n    severity: blocker\n`, (r) => [R(r, 'S6-verify')]],
  ['check-migrations.mjs', 'run/S3-arch/migrations/001_init.sql', `-- up\ncreate table orders(id int);\n`, (r) => [R(r, 'S3-arch')]],
  ['forbid-secret.mjs', 'run/S1-product/prd.md', `# PRD\nkey: "sk-proj-abcdefghijklmnopqrstuvwxyz012345"\n`, (r) => [R(r, 'S1-product')]],
  ['check-pr-size.mjs', 'run/S4-build-frontend/.dsh/pr.json', JSON.stringify({ additions: 1800, deletions: 400 }), (r) => [R(r, 'S4-build-frontend')]],
  ['check-brief.mjs', 'run/S0-intake/brief.md', `# Brief\n\n## 目标\n看订单。\n\n## 成功指标\n可用率。\n`, (r) => [R(r, 'S0-intake/brief.md')]],
  ['forbid-upstream.mjs', 'run/S1-product/prd.md', `# PRD 被改了\n`, (r) => [R(r, 'S6-verify'), 'S1-product']],
  ['check-a11y.mjs', 'run/S2-ux/a11y-checklist.md', `# A11y\n- [ ] 对比度\n- [x] 键盘路径\n`, (r) => [R(r, 'S2-ux/a11y-checklist.md')]],
  ['check-ci.mjs', 'DELETE:run/S4-build-frontend/.dsh/ci-report.json', null, (r) => [R(r, 'S4-build-frontend')]],
  ['check-release-report.mjs', 'DELETE:run/S8-operate/.dsh/observe.json', null, (r) => [R(r, 'S8-operate')]],
]

function exec(script, args) {
  const p = spawnSync(process.execPath, [join(HERE, script), ...args], { encoding: 'utf8' })
  const out = String(p.stdout || '').trim()
  return { code: p.status, out, lines: out ? out.split('\n').length : 0 }
}

let bad = 0
const rows = []
let root = build()
for (const [script, args, expect] of CASES) {
  const r = exec(script, args(root))
  const ok = r.code === expect && r.lines === 1 && (r.code !== 2 || expect === 2)
  if (!ok) bad++
  rows.push(`${ok ? 'PASS' : 'FAIL'}  ${script.padEnd(28)} code=${r.code} expect=${expect}  ${r.out.slice(0, 70)}`)
}
console.log('— 合法 run 全部脚本 —')
console.log(rows.join('\n'))
rmSync(root, { recursive: true, force: true })

console.log('\n— 坏数据必须变红 —')
for (const [script, target, body, args] of MUTATIONS) {
  root = build()
  if (target.startsWith('DELETE:')) unlinkSync(join(root, target.slice(7)))
  else writeFileSync(join(root, target), body)
  const expect = script === 'check-ci.mjs' || script === 'check-release-report.mjs' ? 2 : 1
  const r = exec(script, args(root))
  const ok = r.code === expect && r.lines === 1
  if (!ok) bad++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${script.padEnd(28)} code=${r.code} expect=${expect}  ${r.out.slice(0, 70)}`)
  rmSync(root, { recursive: true, force: true })
}

console.log('\n— 行内 brief 与节点相对绑定 —')
const INLINE_OK = `目标：做一个多 agent 流水线\n成功指标：S0 到 S7 全流程跑通\n非目标：不做移动端\n`
const BOUND_VIA_NODE = JSON.stringify({
  runId: 'R1',
  gates: [{ id: 'G1', bound: [{ path: 'prd.md', sha256: sha(FILES['run/S1-product/prd.md']) }] }],
  artifacts: { 'prd.md': { nodeId: 'S1-product' } },
}, null, 2)

const EXTRAS = [
  {
    name: 'brief 行内写法（目标：… / 非目标：…）',
    setup(r) { writeFileSync(join(r, 'run/S0-intake/brief.md'), INLINE_OK) },
    script: 'check-brief.mjs', args: (r) => [R(r, 'S0-intake/brief.md')], expect: 0,
  },
  {
    name: 'brief 行内写法漏了非目标',
    setup(r) { writeFileSync(join(r, 'run/S0-intake/brief.md'), '目标：做一个多 agent 流水线\n成功指标：跑通\n') },
    script: 'check-brief.mjs', args: (r) => [R(r, 'S0-intake/brief.md')], expect: 1,
  },
  {
    name: 'brief 三个小节写在同一行',
    setup(r) { writeFileSync(join(r, 'run/S0-intake/brief.md'), '目标：做流水线 成功指标：跑通 非目标：不做移动端\n') },
    script: 'check-brief.mjs', args: (r) => [R(r, 'S0-intake/brief.md')], expect: 0,
  },
  {
    name: 'bound 用 artifacts.nodeId 定位（run 根解析不到）',
    setup(r) { writeFileSync(join(r, 'run/run.json'), BOUND_VIA_NODE) },
    script: 'forbid-upstream.mjs', args: (r) => [R(r, 'S6-verify'), 'S1-product'], expect: 0,
  },
  {
    name: 'bound 用 nodeId 定位且工件已被改',
    setup(r) {
      writeFileSync(join(r, 'run/run.json'), BOUND_VIA_NODE)
      writeFileSync(join(r, 'run/S1-product/prd.md'), '# 被改了\n')
    },
    script: 'forbid-upstream.mjs', args: (r) => [R(r, 'S6-verify'), 'S1-product'], expect: 1,
  },
]

for (const c of EXTRAS) {
  root = build()
  c.setup(root)
  const r = exec(c.script, c.args(root))
  const ok = r.code === c.expect && r.lines === 1
  if (!ok) bad++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${c.name.padEnd(44)} code=${r.code} expect=${c.expect}  ${r.out.slice(0, 56)}`)
  rmSync(root, { recursive: true, force: true })
}

console.log('\n— 定义与脚本的一致性 —')
{
  const ROOT = join(HERE, '..')
  const pipeFile = join(ROOT, '.dsh', 'pipeline', 'product-full.yaml')
  if (!existsSync(pipeFile)) {
    bad++
    console.log('FAIL  找不到 product-full.yaml')
  } else {
    const doc = parseYaml(readFileSync(pipeFile, 'utf8'))
    const machine = doc.dodRegistry || {}
    const forbid = doc.forbiddenRegistry || {}
    const rows = []

    const missingScript = []
    for (const [id, e] of Object.entries({ ...machine, ...forbid })) {
      const rel = String(e.cmd || '').split(/\s+/)[1]
      if (!rel || !existsSync(join(ROOT, rel))) missingScript.push(`${id} -> ${rel}`)
    }
    rows.push([missingScript.length === 0, `19 个注册项都指向存在的脚本${missingScript.length ? ': ' + missingScript.join('、') : ''}`])

    const unreg = []
    for (const n of doc.nodes || []) {
      for (const m of (n.dod && n.dod.machine) || []) {
        if (!String(m).startsWith('file:') && !machine[m]) unreg.push(`${n.id}:${m}`)
      }
      for (const f of (n.dod && n.dod.forbidden) || []) {
        if (!forbid[f.rule]) unreg.push(`${n.id}:forbid:${f.rule}`)
      }
    }
    rows.push([unreg.length === 0, `所有节点引用的 DoD/禁用项均已注册${unreg.length ? ': ' + unreg.slice(0, 3).join('、') : ''}`])

    const gateBad = (doc.nodes || []).filter((n) => n.kind === 'gate' && (n.owner || !(n.ask || []).every((a) => a.ifRejected)))
    rows.push([gateBad.length === 0, `每个 gate 无 owner 且每条 ask 都写了 ifRejected${gateBad.length ? ': ' + gateBad.map((n) => n.id).join('、') : ''}`])

    // 第 5 条：gate 的每条 ifRejected 里「回 X」提到的节点，必须能在它自己的 rejectTargets 里选到。
    // 只看「回 …」片段，避免把「S2 不得启动」这类下游提及误判成回退目标。
    const nodeIds = (doc.nodes || []).map((n) => n.id)
    // 回退只能回到产出工件的 work 节点；review 是意见、gate 是人签，都不是"返工对象"。
    const workIds = (doc.nodes || []).filter((n) => (n.kind || 'work') === 'work').map((n) => n.id)
    const reworkOf = (text) => {
      const out = new Set()
      for (const m of String(text).matchAll(/回\s*([^，；。]+)/g)) {
        for (const r of m[1].matchAll(/S\d+(?:-[a-z][a-z-]*)?/g)) {
          const id = r[0]
          if (nodeIds.includes(id)) out.add(id)
          else if (/^S\d+$/.test(id)) workIds.filter((n) => n.startsWith(id + '-')).forEach((n) => out.add(n))
        }
      }
      return out
    }
    const unreachable = []
    for (const n of (doc.nodes || []).filter((x) => x.kind === 'gate')) {
      const targets = new Set(n.rejectTargets || [])
      for (const a of n.ask || []) {
        for (const t of reworkOf(a.ifRejected)) {
          if (!targets.has(t)) unreachable.push(`${n.id} -> ${t}`)
        }
      }
    }
    rows.push([unreachable.length === 0, `每条 ifRejected 的「回 X」都能在 rejectTargets 里选到${unreachable.length ? ': ' + [...new Set(unreachable)].join('、') : ''}`])

    const listed = new Set(doc.gates || [])
    const gateNodes = new Set((doc.nodes || []).filter((n) => n.kind === 'gate').map((n) => n.id))
    const mismatch = [...listed].filter((g) => !gateNodes.has(g)).concat([...gateNodes].filter((g) => !listed.has(g)))
    rows.push([mismatch.length === 0, `gates 列表与 gate 节点一致${mismatch.length ? ': ' + mismatch.join('、') : ''}`])

    for (const [ok, msg] of rows) {
      if (!ok) bad++
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`)
    }
  }
}

console.log(`\n${bad === 0 ? '全部通过' : `${bad} 条不符合预期`}：19 个脚本 × (1 合法 run + 10 坏数据 + 5 边界用例) + 5 条定义一致性`)
process.exitCode = bad === 0 ? 0 : 1
