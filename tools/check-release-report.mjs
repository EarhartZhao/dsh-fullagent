import { run, arg, isDir, join, isFile, text, pass, fail, unknown } from './lib/check.mjs'

run((argv) => {
  const dir = arg(argv, 0, '{dir}')
  if (!isDir(dir)) return fail(`目录不存在: ${dir}`)
  if (!isFile(join(dir, 'release-report.md'))) return fail('缺 release-report.md')
  const cl = join(dir, 'changelog.md')
  if (!isFile(cl)) return fail('缺 changelog.md')
  if (!/^##\s+(v?\d|\[)/m.test(text(cl))) return fail('changelog.md 没有版本段')

  const obs = join(dir, '.dsh', 'observe.json')
  if (!isFile(obs)) return unknown('缺 .dsh/observe.json，观察窗指标无记录')
  let d
  try { d = JSON.parse(text(obs)) } catch { return unknown('observe.json 不是合法 JSON') }
  const errRate = Number(d.errorRate)
  const p95 = Number(d.p95Ms)
  if (!Number.isFinite(errRate) || !Number.isFinite(p95)) return unknown('observe.json 缺 errorRate/p95Ms')
  if (errRate > 0.01) return fail(`错误率 ${(errRate * 100).toFixed(2)}% 超过 1%`)
  if (p95 > 500) return fail(`p95 ${p95}ms 超过 500ms 基线`)
  return pass(`观察窗通过：错误率 ${(errRate * 100).toFixed(2)}%，p95 ${p95}ms`)
})
