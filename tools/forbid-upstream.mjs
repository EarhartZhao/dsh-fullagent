import { run, arg, isDir, isFile, join, text, pass, fail, unknown, findRunDir, sha256, resolve, rel } from './lib/check.mjs'

function collectBound(node, out) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) { node.forEach((x) => collectBound(x, out)); return }
  if (Array.isArray(node.bound)) {
    for (const b of node.bound) {
      if (b && typeof b.path === 'string' && typeof b.sha256 === 'string') out.push(b)
    }
  }
  for (const v of Object.values(node)) collectBound(v, out)
}

run((argv) => {
  const dir = arg(argv, 0, '{dir}')
  if (!isDir(dir)) return fail(`目录不存在: ${dir}`)
  const needs = argv[1] && argv[1] !== 'undefined' ? argv[1].split(',').filter(Boolean) : []
  const runDir = findRunDir(dir)
  if (!runDir) return unknown('找不到 run.json，无法比对上游签字')

  const runJson = join(runDir, 'run.json')
  let doc
  try { doc = JSON.parse(text(runJson)) } catch { return unknown('run.json 不是合法 JSON') }
  const bound = []
  collectBound(doc, bound)
  if (!bound.length) return pass('尚无已签字的工件，无上游可被篡改')

  const drift = []
  for (const b of bound) {
    const abs = resolve(runDir, b.path)
    if (!isFile(abs)) { drift.push(`${b.path} 已不存在`); continue }
    if (sha256(abs) !== b.sha256) drift.push(b.path)
  }
  if (drift.length) return fail(`${drift.length} 个已签字工件被改动: ${drift.slice(0, 3).join('、')}${needs.length ? `（本节点上游: ${needs.join(',')}）` : ''}`)
  return pass(`${bound.length} 个已签字工件 hash 均未变动`)
})
