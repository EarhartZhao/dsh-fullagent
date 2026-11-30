import { run, arg, isDir, join, walk, text, pass, fail, unknown } from './lib/check.mjs'

run((argv) => {
  const dir = arg(argv, 0, '{dir}')
  if (!isDir(dir)) return fail(`目录不存在: ${dir}`)
  const mig = join(dir, 'migrations')
  if (!isDir(mig)) return fail('缺 migrations/ 目录')
  const files = walk(mig)
  if (!files.length) return fail('migrations/ 为空')

  const bad = []
  for (const f of files) {
    const src = text(f)
    const hasDown = /--\s*down|exports\.down|def\s+down|rollback/i.test(src)
    if (!hasDown) bad.push(f.split('/').pop())
  }
  if (bad.length) return fail(`${bad.length} 个迁移没有 down/回滚段: ${bad.slice(0, 3).join('、')}`)
  return pass(`${files.length} 个迁移均可逆（含 down 段；未连库执行，仅结构校验）`)
})
