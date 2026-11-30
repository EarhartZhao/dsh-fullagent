import { run, arg, isDir, join, walk, text, isFile, pass, fail, unknown } from './lib/check.mjs'

const DENY = new Set(['event-stream', 'flatmap-stream', 'crossenv', 'd3.js', 'ffmpeg.js', 'nocaptcha', 'buffer-ponyfill'])

run((argv) => {
  const dir = arg(argv, 0, '{dir}')
  if (!isDir(dir)) return fail(`目录不存在: ${dir}`)
  const manifests = walk(dir, { maxDepth: 4 }).filter((f) => f.endsWith('package.json'))
  if (!manifests.length) return unknown('目录里没有 package.json，无法判定依赖')

  const risky = []
  for (const m of manifests) {
    let doc
    try { doc = JSON.parse(text(m)) } catch { risky.push(`${m.split('/').pop()} 不是合法 JSON`); continue }
    const scripts = doc.scripts || {}
    if (scripts.preinstall) risky.push(`${m} 含 preinstall（供应链风险）`)
    if (scripts.postinstall && /curl|wget|eval|node -e/i.test(scripts.postinstall)) risky.push(`${m} 的 postinstall 会执行下载/求值`)
  }

  const added = join(dir, '.dsh', 'deps.json')
  if (isFile(added)) {
    let doc
    try { doc = JSON.parse(text(added)) } catch { return unknown('deps.json 不是合法 JSON') }
    const list = Array.isArray(doc.added) ? doc.added : []
    for (const d of list) {
      const name = String(d).replace(/@[^/]*$/, '')
      if (DENY.has(name)) risky.push(`新增高危依赖 ${name}`)
    }
  }

  if (risky.length) return fail(`依赖风险 ${risky.length} 项: ${risky.slice(0, 3).join('；')}`)
  return pass(`依赖清单 ${manifests.length} 个，无高危新增或可疑安装脚本`)
})
