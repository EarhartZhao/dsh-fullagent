import { run, arg, isDir, join, isFile, text, pass, fail } from './lib/check.mjs'

run((argv) => {
  const dir = arg(argv, 0, '{dir}')
  if (!isDir(dir)) return fail(`目录不存在: ${dir}`)
  const need = ['release-plan.md', 'runbook.md', 'monitoring.md']
  const missing = need.filter((f) => !isFile(join(dir, f)) || !text(join(dir, f)).trim())
  if (missing.length) return fail(`缺发布工件: ${missing.join('、')}`)

  const plan = text(join(dir, 'release-plan.md'))
  const lack = []
  if (!/灰度|canary/i.test(plan)) lack.push('灰度策略')
  if (!/窗口|时间/i.test(plan)) lack.push('发布窗口')
  if (lack.length) return fail(`release-plan 缺: ${lack.join('、')}`)

  const rb = join(dir, 'rollback.sh')
  if (!isFile(rb) || !text(rb).trim()) return fail('缺 rollback.sh')
  if (!/告警|alert/i.test(text(join(dir, 'monitoring.md')))) return fail('monitoring.md 没有告警项')

  const drill = join(dir, '.dsh', 'rollback-drill.json')
  if (!isFile(drill)) return fail('缺回滚演练记录 .dsh/rollback-drill.json（没演练过不算就绪）')
  let d
  try { d = JSON.parse(text(drill)) } catch { return fail('rollback-drill.json 不是合法 JSON') }
  if (Number(d.exitCode) !== 0) return fail(`回滚演练未通过: exitCode=${d.exitCode}`)

  return pass('发布工件齐备，回滚已演练通过')
})
