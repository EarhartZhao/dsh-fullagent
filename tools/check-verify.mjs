import { run, arg, isDir, join, isFile, text, walk, pass, fail, unknown } from './lib/check.mjs'
import { parse } from './lib/yaml.mjs'

const COVERAGE_MIN = Number(process.env.DSH_COVERAGE_MIN || 60)
const BLOCKING = ['blocker', 'critical', 'blocking', '阻断', '严重']

run((argv) => {
  const dir = arg(argv, 0, '{dir}')
  if (!isDir(dir)) return fail(`目录不存在: ${dir}`)

  const defects = join(dir, 'defects.yaml')
  if (!isFile(defects)) return fail('缺 defects.yaml')
  let doc
  try { doc = parse(text(defects)) } catch (e) { return fail(`defects.yaml 无法解析: ${e.message}`) }
  const list = Array.isArray(doc) ? doc : doc && doc.defects
  if (!Array.isArray(list)) return fail('defects.yaml 结构无法识别（应为 defects: []）')
  const blocking = list.filter((x) => x && BLOCKING.includes(String(x.severity || '').toLowerCase()))
  if (blocking.length) return fail(`还有 ${blocking.length} 个阻断/严重缺陷未清`)

  const e2e = walk(join(dir, 'e2e'))
  if (!e2e.length) return fail('e2e/ 为空，主路径没跑')

  const qr = join(dir, 'quality-report.md')
  if (!isFile(qr)) return fail('缺 quality-report.md')
  const m = text(qr).match(/覆盖率\s*[:：]\s*(\d+(?:\.\d+)?)\s*%/)
  if (!m) return unknown('quality-report.md 里没有「覆盖率: N%」，无法判定')
  const cov = Number(m[1])
  if (cov < COVERAGE_MIN) return fail(`覆盖率 ${cov}% 低于阈值 ${COVERAGE_MIN}%`)

  return pass(`无阻断缺陷，e2e ${e2e.length} 个，覆盖率 ${cov}%`)
})
