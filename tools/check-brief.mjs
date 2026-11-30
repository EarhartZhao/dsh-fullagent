import { run, arg, isFile, text, pass, fail } from './lib/check.mjs'

// 两种写法都收：标题式（## 目标 + 正文）与行内式（目标：一句话）。
// 行内式必须把冒号后的内容算正文，否则「非目标：xxx」会因为后面没有正文被判成缺失，
// 报错原因还是错的——agent 会去补一个已经存在的小节。
const SECTIONS = [
  { key: 'goal', names: ['成功指标', '非目标', '目标', '一句话', '指标', '不做'] },
]

function labels() {
  return ['成功指标', '非目标', '目标', '一句话', '指标', '不做'].sort((a, b) => b.length - a.length)
}

function matchLabel(raw) {
  const norm = raw.replace(/^#+\s*/, '').trim()
  for (const name of labels()) {
    if (norm === name) return { name, rest: '' }
    const head = norm.slice(0, name.length)
    if (head === name) {
      const tail = norm.slice(name.length)
      if (/^[：:\s]/.test(tail)) return { name, rest: tail.replace(/^[：:\s]+/, '').trim() }
    }
  }
  return null
}

run((argv) => {
  const p = arg(argv, 0, '{artifact}')
  if (!isFile(p)) return fail(`brief 不存在: ${p}`)
  // 一行写完三个小节的情况：在「空格 + 标签 + 冒号」处断开，避免整段被算进上一个小节。
  const src = text(p).replace(/(?<=\s)(成功指标|非目标|目标)(?=[：:])/g, '\n$1')
  const lines = src.split('\n')

  const found = {}
  for (let i = 0; i < lines.length; i++) {
    const hit = matchLabel(lines[i])
    if (!hit) continue
    const body = []
    if (hit.rest) body.push(hit.rest)
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j]
      if (/^#{1,6}\s/.test(l)) break
      if (matchLabel(l)) break
      if (l.trim()) body.push(l.trim())
    }
    const key = hit.name === '成功指标' || hit.name === '指标' ? 'metric'
      : hit.name === '非目标' || hit.name === '不做' ? 'nongoal'
      : 'goal'
    if (!found[key] || body.length > found[key].length) found[key] = body
  }

  const missing = []
  if (!found.goal || !found.goal.length) missing.push('目标')
  if (!found.metric || !found.metric.length) missing.push('成功指标')
  if (!found.nongoal || !found.nongoal.length) missing.push('非目标')
  if (missing.length) return fail(`brief 缺少或为空: ${missing.join('、')}`)

  const goalText = found.goal.join(' ')
  if (goalText.length > 120) return fail(`目标超过 120 字（${goalText.length}），一句话说不清就是还没想清楚`)
  return pass(`brief 齐备：目标 ${goalText.length} 字、指标 ${found.metric.length} 条、非目标 ${found.nongoal.length} 条`)
})
