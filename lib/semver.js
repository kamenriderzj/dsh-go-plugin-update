/**
 * 极简 semver：解析、比较与范围判断。不引入外部依赖，覆盖 DSH 插件
 * engines.dsh 里常见的写法：>=、>、<=、<、=、^、~、x 通配、|| 分组。
 * 注意：这里按 includePrerelease 的宽松顺序比较，不做“比较器必须带预发布”的
 * 严格限制；真正的兼容性以插件管理器安装时的判定为准。
 */

const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

/** @returns {{ major:number, minor:number, patch:number, prerelease:Array<number|string> } | null} */
export function parseVersion(value) {
  if (typeof value !== 'string') return null
  const m = VERSION_RE.exec(value.trim())
  if (!m) return null
  const prerelease = m[4] === undefined
    ? []
    : m[4].split('.').filter(Boolean).map((part) => (/^\d+$/.test(part) ? Number(part) : part))
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease }
}

export function isPrerelease(value) {
  const p = parseVersion(value)
  return p !== null && p.prerelease.length > 0
}

function compareIds(a, b) {
  const an = typeof a === 'number'
  const bn = typeof b === 'number'
  if (an && bn) return a === b ? 0 : a < b ? -1 : 1
  if (an !== bn) return an ? -1 : 1
  return a === b ? 0 : a < b ? -1 : 1
}

/** @returns {number} -1 / 0 / 1；任一版本无法解析时返回 0 */
export function compareVersions(a, b) {
  const pa = typeof a === 'object' && a !== null ? a : parseVersion(a)
  const pb = typeof b === 'object' && b !== null ? b : parseVersion(b)
  if (!pa || !pb) return 0
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0
  if (pa.prerelease.length === 0) return 1
  if (pb.prerelease.length === 0) return -1
  const len = Math.min(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < len; i++) {
    const c = compareIds(pa.prerelease[i], pb.prerelease[i])
    if (c !== 0) return c
  }
  return pa.prerelease.length - pb.prerelease.length
}

const WILDCARD = new Set(['x', 'X', '*', ''])

function parseBound(token) {
  const opMatch = /^(\^|~|>=|<=|>|<|=)?/.exec(token)
  const op = opMatch[1] ?? ''
  const rest = token.slice(opMatch[0].length)
  const m = /^(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?$/.exec(rest)
  if (!m) return null
  const major = WILDCARD.has(m[1]) ? null : Number(m[1])
  const minor = m[2] === undefined || WILDCARD.has(m[2]) ? null : Number(m[2])
  const patch = m[3] === undefined || WILDCARD.has(m[3]) ? null : Number(m[3])
  const prerelease = m[4] === undefined ? [] : m[4].split('.').filter(Boolean)
  return { op, major, minor, patch, prerelease }
}

function exactBound(b, prerelease = [0]) {
  return { major: b.major ?? 0, minor: b.minor ?? 0, patch: b.patch ?? 0, prerelease }
}

/** 把单个比较令牌展开成 [下界, 上界]（null 表示该方向不限）。 */
function expand(token) {
  if (token === '' || WILDCARD.has(token)) return [null, null]
  const b = parseBound(token)
  if (!b) return [null, null]
  if (b.major === null) return [null, null]

  if (b.op === '^') {
    const lower = exactBound(b)
    let upper
    if (b.major > 0) upper = { major: b.major + 1, minor: 0, patch: 0, prerelease: [0] }
    else if (b.minor !== null && b.minor > 0) upper = { major: 0, minor: b.minor + 1, patch: 0, prerelease: [0] }
    else upper = { major: 0, minor: 0, patch: (b.patch ?? 0) + 1, prerelease: [0] }
    return [lower, upper]
  }
  if (b.op === '~') {
    const lower = exactBound(b)
    const upper = b.minor !== null
      ? { major: b.major, minor: b.minor + 1, patch: 0, prerelease: [0] }
      : { major: b.major + 1, minor: 0, patch: 0, prerelease: [0] }
    return [lower, upper]
  }
  if (b.major !== null && b.minor === null) {
    return [
      { major: b.major, minor: 0, patch: 0, prerelease: [] },
      { major: b.major + 1, minor: 0, patch: 0, prerelease: [0] },
    ]
  }
  if (b.minor !== null && b.patch === null) {
    return [
      { major: b.major, minor: b.minor, patch: 0, prerelease: [] },
      { major: b.major, minor: b.minor + 1, patch: 0, prerelease: [0] },
    ]
  }
  return [exactBound(b, b.prerelease), exactBound(b, b.prerelease)]
}

function matchesBound(v, bound, op) {
  if (bound === null) return null
  const c = compareVersions(v, bound)
  switch (op) {
    case '>=': return c >= 0
    case '>': return c > 0
    case '<=': return c <= 0
    case '<': return c < 0
    case '=': return c === 0
    case '~':
    case '^': return c >= 0
    default: return c === 0
  }
}

function matchesToken(v, token) {
  const b = parseBound(token)
  if (!b) return null
  if (b.major === null) return true
  if (b.op === '^' || b.op === '~' || b.op === '') {
    const [lower, upper] = expand(token)
    return matchesBound(v, lower, '>=') && matchesBound(v, upper, '<')
  }
  const [lower] = expand(token)
  return matchesBound(v, lower, b.op)
}

/**
 * 判断版本是否满足范围。
 * @returns {true | false | null} null 表示范围无法解析，按兼容处理（安装时再由管理器判定）
 */
export function satisfies(version, range) {
  const v = parseVersion(version)
  if (v === null || typeof range !== 'string' || range.trim() === '') return null
  let known = false
  for (const group of range.split('||')) {
    const tokens = group.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) continue
    let ok = true
    for (const token of tokens) {
      const r = matchesToken(v, token)
      if (r === null) { known = false; ok = false; break }
      known = true
      if (r === false) { ok = false; break }
    }
    if (ok) return true
  }
  return known ? false : null
}
