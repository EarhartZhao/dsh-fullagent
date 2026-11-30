import { run, arg, isDir, join, walk, text, findRunDir, isFile, pass, fail, unknown } from './lib/check.mjs'
import { parse } from './lib/yaml.mjs'

run((argv) => {
  const dir = arg(argv, 0, '{dir}')
  if (!isDir(dir)) return fail(`目录不存在: ${dir}`)
  const flows = join(dir, 'flows.md')
  if (!isFile(flows)) return fail('缺 flows.md')
  const wf = join(dir, 'wireframes')
  const shots = walk(wf).length

  const runDir = findRunDir(dir)
  if (!runDir) return unknown('找不到 run.json，无法比对验收标准')
  const accFile = walk(runDir).find((f) => f.endsWith('acceptance.yaml'))
  if (!accFile) return unknown('run 里没有 acceptance.yaml')

  const doc = parse(text(accFile))
  const list = Array.isArray(doc) ? doc : doc.acceptance
  const ids = (Array.isArray(list) ? list : []).map((x) => x && x.id).filter(Boolean)
  if (!ids.length) return unknown('acceptance.yaml 没有 id，无法判定覆盖率')

  const body = text(flows)
  const missing = ids.filter((id) => !body.includes(id))
  if (missing.length) return fail(`${missing.length} 条验收标准没有界面映射: ${missing.slice(0, 3).join('、')}`)
  if (!shots) return fail('wireframes/ 为空')
  return pass(`${ids.length} 条验收标准均有界面映射，线框 ${shots} 个`)
})
