// DoD 脚本的公共骨架：参数、退出码、只读遍历、hash。
// 契约（M1-PLAN §4）：0 通过 / 1 不通过 / 2 无法判定；stdout 一行；不联网、不写、不改变仓库。
import { existsSync, statSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { resolve, join, relative, dirname } from 'node:path'

export function run(fn) {
  try {
    const code = fn(process.argv.slice(2))
    process.exitCode = code === 1 || code === 2 ? code : 0
  } catch (err) {
    line(`无法判定: ${err && err.message ? err.message : String(err)}`)
    process.exitCode = 2
  }
}

export function line(s) {
  const one = String(s).replace(/[\r\n]+/g, ' ').trim().slice(0, 480)
  process.stdout.write(one + '\n')
}

export function pass(s) { line(s); return 0 }
export function fail(s) { line(s); return 1 }
export function unknown(s) { line(s); return 2 }

export function arg(argv, i, what = '参数') {
  const v = argv[i]
  if (!v || v === 'undefined' || v === 'null' || v.startsWith('-')) throw new Error(`缺少${what}`)
  return v
}

export function isFile(p) {
  try { return statSync(p).isFile() } catch { return false }
}
export function isDir(p) {
  try { return statSync(p).isDirectory() } catch { return false }
}
export function text(p) { return readFileSync(p, 'utf8') }

export function problems(list, n = 3) {
  const head = list.slice(0, n).join('；')
  return list.length > n ? `${head} 等 ${list.length} 项` : head
}

const SKIP = new Set(['node_modules', '.git', '.dsh-tmp', 'dist', '.next', 'coverage'])

export function walk(root, { maxDepth = 6, maxBytes = 400_000 } = {}) {
  const out = []
  const seen = new Set()
  function go(dir, depth) {
    if (depth > maxDepth) return
    let real
    try { real = realpathSync(dir) } catch { return }
    if (seen.has(real)) return
    seen.add(real)
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (SKIP.has(e.name)) continue
      if (e.name.endsWith('.lock') || e.name === 'pnpm-lock.yaml') continue
      const full = join(dir, e.name)
      if (e.isSymbolicLink()) continue
      if (e.isDirectory()) { go(full, depth + 1); continue }
      if (!e.isFile()) continue
      let size = 0
      try { size = statSync(full).size } catch { continue }
      if (size > maxBytes || size === 0) continue
      out.push(full)
    }
  }
  go(resolve(root), 0)
  return out
}

export function readMaybe(p) {
  try { return text(p) } catch { return null }
}

// 从节点目录向上找 run.json（节点目录形如 runs/<runId>/<nodeId>）
export function findRunDir(start) {
  let cur = resolve(start)
  for (let i = 0; i < 4; i++) {
    if (isFile(join(cur, 'run.json'))) return cur
    const up = dirname(cur)
    if (up === cur) break
    cur = up
  }
  return null
}

export function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

export function rel(base, p) {
  return relative(base, p).split('\\').join('/')
}

export { resolve, join, dirname, relative }
