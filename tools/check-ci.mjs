import { run, arg, isDir, join, isFile, text, pass, fail, unknown } from './lib/check.mjs'

const NAMES = ['lint', 'typecheck', 'unit', 'contract']

run((argv) => {
  const dir = arg(argv, 0, '{dir}')
  if (!isDir(dir)) return fail(`目录不存在: ${dir}`)
  const rep = join(dir, '.dsh', 'ci-report.json')
  if (!isFile(rep)) return unknown('缺 .dsh/ci-report.json，没有可核对的 CI 记录（不采信构建报告里的自述）')
  let doc
  try { doc = JSON.parse(text(rep)) } catch { return unknown('ci-report.json 不是合法 JSON') }
  const checks = Array.isArray(doc.checks) ? doc.checks : []
  if (!checks.length) return unknown('ci-report.json 里没有 checks')

  const missing = NAMES.filter((n) => !checks.some((c) => c.name === n))
  if (missing.length) return fail(`CI 记录缺这几项: ${missing.join('、')}`)
  const red = checks.filter((c) => Number(c.status) !== 0)
  if (red.length) return fail(`${red.length} 项 CI 未通过: ${red.map((c) => `${c.name}=${c.status}`).slice(0, 3).join('、')}`)
  return pass(`lint/typecheck/unit/contract 四项 CI 全部 exit 0`)
})
