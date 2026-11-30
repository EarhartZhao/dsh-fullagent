import { run, arg, isFile, text, pass, fail } from './lib/check.mjs'

run((argv) => {
  const p = arg(argv, 0, '{artifact}')
  if (!isFile(p)) return fail(`retro 不存在: ${p}`)
  const lines = text(p).split('\n')
  const idx = lines.findIndex((l) => /假设/.test(l) && /^#+\s/.test(l))
  const any = idx >= 0 ? idx : lines.findIndex((l) => /假设.*错|错了什么|假设被推翻/.test(l))
  if (any < 0) return fail('retro 缺「假设错了什么」段')
  const body = lines.slice(any + 1).filter((l) => l.trim() && !/^#+\s/.test(l))
  if (!body.length) return fail('「假设错了什么」段为空')
  return pass(`retro 含假设复盘 ${body.length} 行`)
})
