import { run, arg, isDir, join, isFile, text, pass, fail, unknown } from './lib/check.mjs'

run((argv) => {
  const dir = arg(argv, 0, '{dir}')
  if (!isDir(dir)) return fail(`目录不存在: ${dir}`)
  const url = join(dir, 'integration-url.txt')
  if (!isFile(url) || !text(url).trim()) return fail('缺 integration-url.txt（集成环境没拉起来）')
  const rep = join(dir, '.dsh', 'smoke.json')
  if (!isFile(rep)) return unknown('缺 .dsh/smoke.json，冒烟结果无记录')
  let doc
  try { doc = JSON.parse(text(rep)) } catch { return unknown('smoke.json 不是合法 JSON') }
  if (Number(doc.status) !== 0) return fail(`冒烟未通过: status=${doc.status}${doc.failed ? `，失败 ${doc.failed} 项` : ''}`)
  return pass(`集成环境 ${text(url).trim()} 冒烟通过`)
})
