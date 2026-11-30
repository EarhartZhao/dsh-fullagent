// 极简 YAML 子集解析器：map / seq / flow 集合 / 引号 / 注释。
// 够解析 pipeline 定义与 openapi 的头部；不支持的语法一律抛错（上层转成退出码 2），
// 绝不静默返回半截结果——那会让 DoD 变成假的通过。
function stripComment(raw) {
  let q = null
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]
    if (q) { if (c === q) q = null; continue }
    if (c === '"' || c === "'") { q = c; continue }
    if (c === '#' && (i === 0 || raw[i - 1] === ' ')) return raw.slice(0, i)
  }
  return raw
}

function isKeyLine(s) {
  const i = findColon(s)
  return i > 0 && /^[^\[\]{}]/.test(s) && !s.startsWith('- ')
}

function findColon(s) {
  let q = null, depth = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (q) { if (c === q) q = null; continue }
    if (c === '"' || c === "'") { q = c; continue }
    if (c === '[' || c === '{') depth++
    else if (c === ']' || c === '}') depth--
    else if (c === ':' && depth === 0) return i
  }
  return -1
}

function keyName(k) {
  const u = unquote(k.trim())
  return u === null ? k.trim() : u
}

function splitKV(s) {
  const i = findColon(s)
  return { key: s.slice(0, i).trim(), val: s.slice(i + 1).trim() }
}

function unquote(s) {
  if (s.length >= 2 && ((s[0] === '"' && s.at(-1) === '"') || (s[0] === "'" && s.at(-1) === "'"))) {
    const body = s.slice(1, -1)
    return s[0] === '"' ? body.replace(/\\n/g, '\n').replace(/\\"/g, '"') : body.replace(/''/g, "'")
  }
  return null
}

function splitFlow(s) {
  const parts = []
  let q = null, depth = 0, cur = ''
  for (const c of s) {
    if (q) { cur += c; if (c === q) q = null; continue }
    if (c === '"' || c === "'") { q = c; cur += c; continue }
    if (c === '[' || c === '{') depth++
    if (c === ']' || c === '}') depth--
    if (c === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; continue }
    cur += c
  }
  if (cur.trim()) parts.push(cur.trim())
  return parts
}

function scalar(s) {
  const u = unquote(s)
  if (u !== null) return u
  if (s === 'true') return true
  if (s === 'false') return false
  if (s === 'null' || s === '~' || s === '') return null
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s)
  return s
}

function value(s) {
  const t = s.trim()
  if (t.startsWith('[') && t.endsWith(']')) {
    const body = t.slice(1, -1).trim()
    return body ? splitFlow(body).map(value) : []
  }
  if (t.startsWith('{') && t.endsWith('}')) {
    const body = t.slice(1, -1).trim()
    if (!body) return {}
    const o = {}
    for (const part of splitFlow(body)) {
      const kv = splitKV(part)
      if (kv.key === null) throw new Error(`flow map 解析失败: ${part}`)
      o[kv.key] = value(kv.val)
    }
    return o
  }
  if (t === '|' || t === '>' || t.startsWith('|') || t.startsWith('>')) {
    throw new Error('暂不支持多行块标量')
  }
  return scalar(t)
}

export function parse(source) {
  const rows = []
  for (const raw of source.split('\n')) {
    const s = stripComment(raw)
    if (!s.trim()) continue
    if (/\t/.test(s.slice(0, s.search(/\S/)))) throw new Error('YAML 不支持 tab 缩进')
    rows.push({ indent: s.match(/^ */)[0].length, body: s.trim() })
  }
  let i = 0
  const peek = () => rows[i]
  const isSeq = (r) => r && (r.body === '-' || r.body.startsWith('- '))

  function block(indent) {
    const r = peek()
    if (!r || r.indent < indent) return null
    return isSeq(r) ? seq(r.indent) : map(r.indent)
  }

  function map(indent) {
    const o = {}
    while (i < rows.length) {
      const r = peek()
      if (!r || r.indent !== indent || isSeq(r)) break
      if (!isKeyLine(r.body)) throw new Error(`不是键值行: ${r.body}`)
      const { key, val } = splitKV(r.body)
      i++
      o[keyName(key)] = val === '' ? block(indent + 1) : value(val)
    }
    return o
  }

  function seq(indent) {
    const arr = []
    while (i < rows.length) {
      const r = peek()
      if (!r || r.indent !== indent || !isSeq(r)) break
      const rest = r.body.slice(1).trim()
      i++
      if (!rest) {
        const child = peek()
        arr.push(child && child.indent > indent ? block(child.indent) : null)
        continue
      }
      if (isKeyLine(rest)) {
        const { key, val } = splitKV(rest)
        const o = {}
        o[keyName(key)] = val === '' ? (peek() && peek().indent > indent ? block(peek().indent) : null) : value(val)
        while (i < rows.length && peek().indent > indent && !isSeq(peek()) && isKeyLine(peek().body)) {
          const n = peek()
          const kv = splitKV(n.body)
          i++
          o[keyName(kv.key)] = kv.val === '' ? (peek() && peek().indent > n.indent ? block(peek().indent) : null) : value(kv.val)
        }
        arr.push(o)
        continue
      }
      arr.push(value(rest))
    }
    return arr
  }

  const doc = block(rows[0] ? rows[0].indent : 0)
  if (i !== rows.length) throw new Error(`第 ${i + 1} 行无法归属到任何层级`)
  return doc
}
