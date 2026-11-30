import { run, arg, isDir, join, isFile, text, pass, fail, unknown } from './lib/check.mjs'

const MAX = Number(process.env.DSH_PR_MAX || 800)

run((argv) => {
  const dir = arg(argv, 0, '{dir}')
  if (!isDir(dir)) return fail(`目录不存在: ${dir}`)
  const p = join(dir, '.dsh', 'pr.json')
  if (!isFile(p)) return unknown('缺 .dsh/pr.json，无法核对改动规模')
  let doc
  try { doc = JSON.parse(text(p)) } catch { return unknown('pr.json 不是合法 JSON') }
  const a = Number(doc.additions)
  const d = Number(doc.deletions)
  if (!Number.isFinite(a) || !Number.isFinite(d)) return unknown('pr.json 缺 additions/deletions')
  const total = a + d
  if (total > MAX) return fail(`改动 ${total} 行（+${a}/-${d}）超过阈值 ${MAX}，先拆再评审`)
  return pass(`改动 ${total} 行（+${a}/-${d}），在阈值 ${MAX} 内`)
})
