import { run, arg, isFile, text, pass, fail } from './lib/check.mjs'
import { parse } from './lib/yaml.mjs'

run((argv) => {
  const p = arg(argv, 0, '{artifact}')
  if (!isFile(p)) return fail(`openapi 不存在: ${p}`)
  const doc = parse(text(p))
  if (!doc || typeof doc !== 'object') return fail('openapi 不是对象')
  if (!String(doc.openapi || '').startsWith('3.')) return fail(`openapi 版本不是 3.x: ${doc.openapi || '缺失'}`)
  if (!doc.info || !doc.info.title) return fail('缺 info.title')
  const paths = doc.paths
  if (!paths || typeof paths !== 'object' || !Object.keys(paths).length) return fail('paths 为空')

  const bad = []
  let ops = 0
  for (const [route, item] of Object.entries(paths)) {
    if (!item || typeof item !== 'object') { bad.push(`${route} 不是对象`); continue }
    for (const [method, op] of Object.entries(item)) {
      if (!['get', 'post', 'put', 'patch', 'delete', 'head', 'options'].includes(method)) continue
      ops++
      const res = op && op.responses
      if (!res || typeof res !== 'object' || !Object.keys(res).length) { bad.push(`${method.toUpperCase()} ${route} 没有 responses`); continue }
      if (!Object.keys(res).some((c) => /^4|^5/.test(c))) bad.push(`${method.toUpperCase()} ${route} 没有 4xx/5xx 响应（错误码不全）`)
    }
  }
  if (!ops) return fail('paths 里没有任何操作')
  if (bad.length) return fail(`契约有问题: ${bad.slice(0, 3).join('；')}${bad.length > 3 ? ` 等 ${bad.length} 项` : ''}`)
  return pass(`openapi 3.x：${Object.keys(paths).length} 个路径 / ${ops} 个操作，均定义了错误响应`)
})
