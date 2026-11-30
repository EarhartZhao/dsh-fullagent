import { run, arg, isFile, text, pass, fail } from './lib/check.mjs'

run((argv) => {
  const p = arg(argv, 0, '{artifact}')
  if (!isFile(p)) return fail(`a11y 清单不存在: ${p}`)
  const src = text(p)
  const unchecked = src.split('\n').filter((l) => /^\s*[-*]\s*\[ \]/.test(l))
  if (unchecked.length) return fail(`${unchecked.length} 项 a11y 未填结论`)
  const need = []
  if (!/对比度|contrast/i.test(src)) need.push('对比度')
  if (!/键盘|keyboard/i.test(src)) need.push('键盘路径')
  if (need.length) return fail(`a11y 清单缺少检查项: ${need.join('、')}`)
  const done = src.split('\n').filter((l) => /^\s*[-*]\s*\[[xX]\]/.test(l)).length
  if (!done) return fail('a11y 清单没有任何已结论的条目')
  return pass(`a11y 清单 ${done} 项已结论，含对比度与键盘路径`)
})
