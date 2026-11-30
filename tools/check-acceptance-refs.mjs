import { run, arg, isDir, join, walk, text, findRunDir, isFile, pass, fail, unknown } from './lib/check.mjs'
import { parse } from './lib/yaml.mjs'

run((argv) => {
  const dir = arg(argv, 0, '{dir}')
  if (!isDir(dir)) return fail(`目录不存在: ${dir}`)
  const runDir = findRunDir(dir)
  if (!runDir) return unknown('找不到 run.json，无法定位 acceptance.yaml')

  const accFile = walk(runDir).find((f) => f.endsWith('acceptance.yaml'))
  if (!accFile) return unknown('run 里没有 acceptance.yaml（需求节点尚未产出）')
  const doc = parse(text(accFile))
  const list = Array.isArray(doc) ? doc : doc.acceptance
  if (!Array.isArray(list)) return unknown('acceptance.yaml 结构无法识别')
  const ids = list.map((x) => x && x.id).filter(Boolean)
  if (!ids.length) return fail('acceptance.yaml 没有可用的 id')

  const own = walk(dir).filter((f) => /\.(md|ya?ml|js|mjs|ts|tsx|jsx|py|json)$/.test(f))
  const blob = own.map((f) => text(f)).join('\n')
  const missing = ids.filter((id) => !blob.includes(id))
  if (missing.length) return fail(`${missing.length} 条验收标准没有任何测试引用: ${missing.slice(0, 3).join('、')}`)
  return pass(`${ids.length} 条验收标准均被测试引用`)
})
