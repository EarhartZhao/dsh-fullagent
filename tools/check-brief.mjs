import { run, arg, isFile, text, pass, fail } from './lib/check.mjs'

run((argv) => {
  const p = arg(argv, 0, '{artifact}')
  if (!isFile(p)) return fail(`brief 不存在: ${p}`)
  const src = text(p)

  function section(name, aliases) {
    const lines = src.split('\n')
    const all = [name, ...aliases]
    const idx = lines.findIndex((l) => all.some((a) => l.replace(/^#+\s*/, '').includes(a)))
    if (idx < 0) return null
    const body = []
    for (let i = idx + 1; i < lines.length; i++) {
      if (/^#{1,6}\s/.test(lines[i])) break
      if (lines[i].trim()) body.push(lines[i].trim())
    }
    return body
  }

  const goal = section('目标', ['一句话'])
  const metric = section('成功指标', ['指标'])
  const nongoal = section('非目标', ['不做'])

  const missing = []
  if (!goal || !goal.length) missing.push('目标')
  if (!metric || !metric.length) missing.push('成功指标')
  if (!nongoal || !nongoal.length) missing.push('非目标')
  if (missing.length) return fail(`brief 缺少或为空: ${missing.join('、')}`)

  const goalText = goal.join(' ')
  if (goalText.length > 120) return fail(`目标超过 120 字（${goalText.length}），一句话说不清就是还没想清楚`)
  return pass(`brief 齐备：目标 ${goalText.length} 字、指标 ${metric.length} 条、非目标 ${nongoal.length} 条`)
})
