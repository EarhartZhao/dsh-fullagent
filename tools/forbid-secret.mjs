import { run, arg, isDir, walk, text, pass, fail, rel } from './lib/check.mjs'

const RULES = [
  { name: 'OpenAI key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/ },
  { name: 'GitHub token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b/ },
  { name: 'AWS key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: '私有密钥', re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { name: 'Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: '硬编码口令', re: /(?:api[_-]?key|secret|password|passwd|token)\s*[:=]\s*['"][^'"\s]{12,}['"]/i },
]

run((argv) => {
  const dir = arg(argv, 0, '{dir}')
  if (!isDir(dir)) return fail(`目录不存在: ${dir}`)
  const hits = []
  for (const f of walk(dir)) {
    let src
    try { src = text(f) } catch { continue }
    if (src.includes('\u0000')) continue
    const lines = src.split('\n')
    for (let i = 0; i < lines.length; i++) {
      for (const r of RULES) {
        if (r.re.test(lines[i])) {
          if (/example|placeholder|xxx+|\*\*\*|redacted|dummy/i.test(lines[i])) continue
          hits.push(`${r.name} @ ${rel(dir, f)}:${i + 1}`)
          break
        }
      }
      if (hits.length >= 20) break
    }
    if (hits.length >= 20) break
  }
  if (hits.length) return fail(`检出疑似密钥 ${hits.length} 处: ${hits.slice(0, 3).join('；')}`)
  return pass('未检出密钥或硬编码口令')
})
