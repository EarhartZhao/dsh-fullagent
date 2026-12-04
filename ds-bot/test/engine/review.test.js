// A review file is YAML a person writes, not a format the agent must reverse-engineer.
// The real run showed the parser collecting everything after `checklist:` to EOF, so
// `findings: - id: F-01…` counted as extra items and the node was bounced.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { nodeStatus, world } from './harness.js'
import { parseReviewYaml } from '../../src/host/engine-adapter.js'

const sha = text => createHash('sha256').update(text).digest('hex')
const CHECKLIST = ['不可测条目', '验收覆盖', '边界与异常']

const item = (id, status = 'pass', evidence = 'prd.md:12') => `  - id: ${id}\n    status: ${status}\n    evidence: ${evidence}`

// The format block an agent writes; `where` decides whether the checklist comes first.
const reviewFile = (where, options = {}) => {
  const checklist = CHECKLIST.map(id => item(id)).join('\n')
  const findings = 'findings:\n  - id: F-01\n    severity: minor\n  - id: F-02\n    severity: minor'
  const strengths = 'strengths:\n  - id: S-01\n    note: 结构清楚'
  const body = where === 'middle'
    ? `# Review\n${strengths}\nchecklist:\n${checklist}\n${findings}\n`
    : `# Review\n${findings}\n${strengths}\nchecklist:\n${checklist}\n`
  return options.replaceChecklist === undefined
    ? body
    : body.replace(`checklist:\n${checklist}`, `checklist:\n${options.replaceChecklist}`)
}

test('[R-P1] checklist 在中间、findings 在后：恰好 3 项，F-01 不算清单', () => {
  const parsed = parseReviewYaml(reviewFile('middle'))
  assert.deepEqual(parsed.checklist.map(entry => entry.id), CHECKLIST)
  assert.ok(!parsed.checklist.some(entry => String(entry.id).startsWith('F-')), 'findings 不是清单项')
  assert.ok(parsed.checklist.every(entry => entry.status === 'pass' && entry.evidence === 'prd.md:12'))
})

test('[R-P2] checklist 在最后、findings 在前：仍然 3 项（别为了修前面把常见写法弄坏）', () => {
  const parsed = parseReviewYaml(reviewFile('last'))
  assert.deepEqual(parsed.checklist.map(entry => entry.id), CHECKLIST)
})

test('[R-P3] 没有 checklist：仍然报 needs a checklist with at least one item', () => {
  assert.throws(
    () => parseReviewYaml('findings:\n  - id: F-01\n    severity: minor\n'),
    /needs a checklist with at least one item/,
  )
})

test('[R-P4] 清单里混进一个错的 id：checkReview 仍然判 extra/missing', async (t) => {
  const def = {
    pipeline: 'review', version: 1, policyVersion: 1,
    quota: { tasksPerAgent: 20, workersPerTask: 4, depth: 3, globalRunning: 20 },
    dodRegistry: {},
    dialog: { pairLimit: 20, rootLimit: 100, hopLimit: 8, taskLimit: 60 },
    nodes: [
      { id: 'A', owner: 'dev', needs: [], kind: 'work', outputs: ['A.md'], dod: { machine: [] } },
      { id: 'R', owner: 'qa', needs: ['A'], kind: 'review', reviewOf: 'A', outputs: ['reviews/R.yaml'], checklist: CHECKLIST, checklistFrom: 'pipeline' },
    ],
  }
  const w = await world(t, def)
  w.start()
  w.attempt(() => w.core.report(w.snapshot(), {
    nodeId: 'A', taskId: w.taskIdOf('A'), kind: 'ready', evidence: 'A done',
    artifacts: [{ path: 'A.md', sha256: sha('A') }], checks: [],
  }))
  w.attempt(() => w.core.activate(w.snapshot(), 'R'))
  assert.equal(nodeStatus(w.snapshot(), 'R'), 'active')

  // 直接给校验这一层，不经过 parser：这条测的是「校验没被放松」，不是解析。
  const mixed = {
    checklist: [
      { id: '不可测条目', status: 'pass', evidence: 'prd.md:12' },
      { id: '验收覆盖', status: 'pass', evidence: 'prd.md:18' },
      { id: 'F-01', status: 'pass', evidence: 'prd.md:30' },
    ],
  }
  const result = w.attempt(() => w.core.report(w.snapshot(), {
    nodeId: 'R', taskId: w.taskIdOf('R'), kind: 'ready', evidence: '评审完成', review: mixed,
    artifacts: [{ path: 'reviews/R.yaml', sha256: sha('review') }],
  }))
  assert.equal(result.error?.code, 'ReviewChecklistIncomplete', '错 id 仍要被拦')
  const details = JSON.stringify(result.error?.details ?? {})
  assert.match(details, /F-01/, '要多报出多出来的项')
  assert.match(details, /边界与异常/, '也要报出缺的项')
})

// P3：sampled 与 checklist 一样是 section，谁先谁后都行，遇到下一个顶级键即停。
// 解析器只负责把文件读成结构；「够不够、id 对不对」由引擎判（见 self-review.test.js）。
const sampledSection = (ids = CHECKLIST) =>
  `sampled:\n${ids.map((id, index) => `  - id: ${id}\n    artifact: prd.md\n    evidence: "prd.md:${20 + index}"`).join('\n')}`

test('[R-P5] sampled 在 checklist 之前：两段都读到，findings 不算抽样', () => {
  const text = `# Review\n${sampledSection()}\n${reviewFile('last')}`
  const parsed = parseReviewYaml(text)
  assert.deepEqual(parsed.checklist.map(entry => entry.id), CHECKLIST)
  assert.equal(parsed.sampled?.length, 3, 'sampled 段要被解析出来')
  assert.deepEqual(parsed.sampled[0], { id: '不可测条目', artifact: 'prd.md', evidence: 'prd.md:20' })
})

test('[R-P6] sampled 在 checklist 之后、findings 之前：遇到下一个顶级键就停', () => {
  const text = `# Review\nchecklist:\n${CHECKLIST.map(id => item(id)).join('\n')}\n${sampledSection()}\nfindings:\n  - id: F-01\n    severity: minor\n`
  const parsed = parseReviewYaml(text)
  assert.deepEqual(parsed.checklist.map(entry => entry.id), CHECKLIST)
  assert.equal(parsed.sampled?.length, 3, 'findings 的 - id: 不许混进 sampled')
  assert.ok(!parsed.sampled.some(entry => String(entry.id).startsWith('F-')))
})

test('[R-P7] 没有 sampled 段：解析结果里没有抽样（缺省不要求）', () => {
  const parsed = parseReviewYaml(reviewFile('last'))
  assert.equal((parsed.sampled ?? []).length, 0, '独立审的旧文件一字不改也要能读')
})
