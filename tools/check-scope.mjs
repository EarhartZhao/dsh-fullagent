import { run, arg, isFile, text, pass, fail } from './lib/check.mjs'

run((argv) => {
  const p = arg(argv, 0, '{artifact}')
  if (!isFile(p)) return fail(`scope 不存在: ${p}`)
  const lines = text(p).split('\n')
  const idx = lines.findIndex((l) => /^#+\s*/.test(l) === false && /非目标|不做/.test(l) || /^#+\s*(非目标|不做)/.test(l))
  const start = idx >= 0 ? idx : lines.findIndex((l) => /非目标|不做/.test(l))
  if (start < 0) return fail('scope 没有「非目标」段')
  const bullets = lines.slice(start + 1).filter((l) => /^\s*[-*]\s+\S/.test(l))
  if (!bullets.length) return fail('「非目标」段存在但没有条目（空段等于没写）')
  return pass(`scope 非目标 ${bullets.length} 条`)
})
