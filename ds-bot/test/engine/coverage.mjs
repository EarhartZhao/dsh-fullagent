#!/usr/bin/env node
// Build §14.1's coverage table FROM the test file (R8: 覆盖表必须由测试文件生成).
//   node coverage.mjs           # print the Markdown table
//   node coverage.mjs --check   # exit 1 if a canonical id has no test, or is duplicated
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const CANONICAL = [
  ...Array.from({ length: 20 }, (_, index) => String.fromCodePoint(0x2460 + index)), // ①..⑳
  ...Array.from({ length: 5 }, (_, index) => String.fromCodePoint(0x3251 + index)), // ㉑..㉕
  'X1',
]

const source = readFileSync(fileURLToPath(new URL('./engine.contract.test.js', import.meta.url)), 'utf8')
const rows = []
for (const match of source.matchAll(/^test\('\[([^\]]+)\]\s*(.+?)(?:',|\\n)/gmu)) {
  rows.push({ id: match[1].trim(), title: match[2].trim() })
}
const byId = new Map()
for (const row of rows) byId.set(row.id, [...(byId.get(row.id) ?? []), row.title])

const missing = CANONICAL.filter(id => !byId.has(id))
const duplicates = CANONICAL.filter(id => (byId.get(id)?.length ?? 0) > 1)
const unknown = rows.filter(row => !CANONICAL.includes(row.id)).map(row => row.id)

console.log(`| 编号 | 用例 |\n|---|---|`)
for (const id of CANONICAL) {
  const titles = byId.get(id)
  console.log(`| ${id} | ${titles === undefined ? '**缺失**' : titles.join('<br>')} |`)
}
console.log(`\n共 ${rows.length} 条用例，覆盖 ${CANONICAL.length - missing.length}/${CANONICAL.length}。`)

if (process.argv.includes('--check')) {
  if (missing.length > 0) console.error(`缺少用例：${missing.join(' ')}`)
  if (duplicates.length > 0) console.error(`编号重复：${duplicates.join(' ')}`)
  if (unknown.length > 0) console.error(`未知编号：${unknown.join(' ')}`)
  process.exit(missing.length + duplicates.length + unknown.length === 0 ? 0 : 1)
}
