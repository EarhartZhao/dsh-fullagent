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

// bound 里的路径是节点相对路径；run.json 的 artifacts 带 nodeId。
// 两种定位都试，先原路径（兼容早期 fixture），再 A/<nodeId>/<path>。
function locate(runDir, doc, p) {
  const direct = resolve(runDir, p)
  if (isFile(direct)) return direct
  const meta = findArtifactMeta(doc, p)
  if (meta && meta.nodeId) {
    const alt = join(runDir, meta.nodeId, p)
    if (isFile(alt)) return alt
  }
  return null
}

function findArtifactMeta(node, p) {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const x of node) { const r = findArtifactMeta(x, p); if (r) return r }
    return null
  }
  const a = node.artifacts
  if (a && typeof a === 'object' && !Array.isArray(a) && a[p] && typeof a[p] === 'object') return a[p]
  for (const v of Object.values(node)) { const r = findArtifactMeta(v, p); if (r) return r }
  return null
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
    const abs = locate(runDir, doc, b.path)
    if (!abs) { drift.push(`${b.path} 已不存在`); continue }
    if (sha256(abs) !== b.sha256) drift.push(b.path)
  }
  if (drift.length) return fail(`${drift.length} 个已签字工件被改动: ${drift.slice(0, 3).join('、')}${needs.length ? `（本节点上游: ${needs.join(',')}）` : ''}`)
  return pass(`${bound.length} 个已签字工件 hash 均未变动`)
})
