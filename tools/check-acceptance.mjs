import { run, arg, isFile, text, pass, fail } from './lib/check.mjs'
import { parse } from './lib/yaml.mjs'

run((argv) => {
  const p = arg(argv, 0, '{artifact}')
  if (!isFile(p)) return fail(`acceptance 不存在: ${p}`)
  const doc = parse(text(p))
  const list = Array.isArray(doc) ? doc : doc && doc.acceptance
  if (!Array.isArray(list) || !list.length) return fail('acceptance 为空或不是列表')

  const bad = []
  const ids = new Set()
  list.forEach((it, i) => {
    if (!it || typeof it !== 'object') { bad.push(`#${i + 1} 不是对象`); return }
    const id = it.id
    if (!id) bad.push(`#${i + 1} 缺 id`)
    else if (ids.has(id)) bad.push(`${id} 重复`) 
    else ids.add(id)
    const g = it.given ?? it['给定']
    const w = it.when ?? it['当']
    const t = it.then ?? it['则']
    const miss = []
    if (!g) miss.push('给定')
    if (!w) miss.push('当')
    if (!t) miss.push('则')
    if (miss.length) bad.push(`${id || `#${i + 1}`} 缺 ${miss.join('/')}`)
  })
  if (bad.length) return fail(`验收标准有问题: ${bad.slice(0, 3).join('；')}${bad.length > 3 ? ` 等 ${bad.length} 项` : ''}`)
  return pass(`${list.length} 条验收标准，id 唯一，给定/当/则齐全`)
})
