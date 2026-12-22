/**
 * 代码混合检索索引（Pillar A · 对标 Trae 索引/语义检索层）
 *
 * 后端无向量库/FTS 基础设施，故在前端维护会话级增量索引：
 *   - read_file / create_file / edit_file 触发 indexFile（增量建索引）
 *   - delete_file 触发 removeFromIndex
 *   - search_codebase 调用 searchCodebase：BM25 文件排序 + 符号命中加分 + 行级匹配
 *
 * 检索分两段：
 *   1. 索内（已读文件）：内存中 BM25 排序 + 符号加分，行级匹配直接扫 lines（无 I/O）
 *   2. 索外（未读文件）：批量读盘回退扫描，仅当索内结果不足 maxResults 时触发
 * 这样"已熟悉文件"的二次检索零 I/O，"新发现"仍可覆盖，冷启动不退化。
 *
 * 索引为模块级单例；会话切换/重置时由 useAIStore 调用 resetIndex() 清空。
 */

// ---------------------------------------------------------------
// 符号提取（结构化；与 useAIStore.extractFileSymbols 的格式化版解耦）
// ---------------------------------------------------------------

export interface CodeSymbol {
  kind: string
  name: string
  line: number
}

const JS_SYMBOL_PATTERNS: Array<{ kind: string; re: RegExp }> = [
  { kind: 'export function', re: /^export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/ },
  { kind: 'function', re: /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/ },
  { kind: 'export class', re: /^export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/ },
  { kind: 'class', re: /^(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/ },
  { kind: 'interface', re: /^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/ },
  { kind: 'type', re: /^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/ },
  { kind: 'export const', re: /^export\s+const\s+([A-Za-z_$][\w$]*)/ },
  { kind: 'export default', re: /^export\s+default\s+([A-Za-z_$][\w$]*)/ },
]
const PY_SYMBOL_PATTERNS: Array<{ kind: string; re: RegExp }> = [
  { kind: 'class', re: /^class\s+([A-Za-z_][\w]*)/ },
  { kind: 'async def', re: /^async\s+def\s+([A-Za-z_][\w]*)/ },
  { kind: 'def', re: /^def\s+([A-Za-z_][\w]*)/ },
]

/** P2 修复（2026-10，复盘-6）：Python 类体字段识别——pydantic 模型字段（`name: str = Field(...)`
 *  / `name: Optional[str] = None`）与 SQLAlchemy 列（`name: Mapped[str] = mapped_column(...)`）。
 *  此前符号概览只有函数/类签名，AI 要拿字段名/DB 列名只能整文件重读（上下文老化后尤其）。
 *  识别缩进字段行（非方法），返回 "name: 类型" 形式。 */
const PY_FIELD_RE = /^ {1,8}([a-z_][\w]*)\s*:\s*([^=#\n]+?)(?:\s*=\s*(?:Field\(|mapped_column\(|Column\(|[\w"'{}\[\]()., ]+))?$/

export function extractPyClassFields(lines: string[], classLineIdx: number, maxFields = 10): string[] {
  const fields: string[] = []
  const classIndent = (lines[classLineIdx]?.match(/^ */) ?? [''])[0].length
  for (let i = classLineIdx + 1; i < lines.length; i++) {
    const ln = lines[i]
    if (!ln.trim()) continue
    const indent = (ln.match(/^ */) ?? [''])[0].length
    // 缩进回落到类层级或更浅：类体结束
    if (indent <= classIndent) break
    // 方法/内嵌类跳过（def/class 开头）
    if (/^\s*(async\s+)?def\s|^\s*class\s/.test(ln)) continue
    // 字段赋值行：name: Type = ... 或 name: Mapped[Type] = mapped_column(...)
    const m = PY_FIELD_RE.exec(ln)
    if (m && m[2]) {
      // 私有字段跳过（_ 前缀约定）
      if (m[1].startsWith('_')) continue
      const typeStr = m[2].trim().slice(0, 40)
      fields.push(`${m[1]}: ${typeStr}`)
      if (fields.length >= maxFields) break
    }
  }
  return fields
}

function selectSymbolPatterns(ext: string): Array<{ kind: string; re: RegExp }> | null {
  if (['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs'].includes(ext)) return JS_SYMBOL_PATTERNS
  if (ext === 'py') return PY_SYMBOL_PATTERNS
  return null
}

export function extractSymbols(content: string, filePath: string): CodeSymbol[] {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? ''
  const patterns = selectSymbolPatterns(ext)
  if (!patterns) return []
  const lines = content.split(/\r?\n/)
  const symbols: CodeSymbol[] = []
  const MAX = 40
  for (let i = 0; i < lines.length && symbols.length < MAX; i++) {
    const ln = lines[i].replace(/\t/g, '  ')
    const indent = ln.match(/^( {0,2})\S/)
    if (!indent) continue
    for (const { kind, re } of patterns) {
      const m = ln.match(re)
      if (m) {
        // Python 类：附类体字段摘要（pydantic/SQLAlchemy 字段）进 name，AI 不读文件即知字段名
        if (ext === 'py' && kind === 'class') {
          const fields = extractPyClassFields(lines, i)
          const fieldSuffix = fields.length > 0 ? ` {${fields.join(', ')}}` : ''
          symbols.push({ kind, name: `${m[1]}${fieldSuffix}`, line: i + 1 })
        } else {
          symbols.push({ kind, name: m[1], line: i + 1 })
        }
        break
      }
    }
  }
  return symbols
}

// ---------------------------------------------------------------
// 分词（代码感知：标识符 + camelCase/snake_case 子词）
// ---------------------------------------------------------------

const STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'to', 'in', 'for', 'on', 'at', 'by', 'with', 'from',
  'is', 'as', 'be', 'this', 'that', 'it', 'or', 'and', 'not', 'if', 'else',
  'return', 'new', 'const', 'let', 'var', 'import', 'export', 'function',
])

function tokenize(text: string): string[] {
  const out: string[] = []
  const raw = text.match(/[A-Za-z0-9_]+/g) ?? []
  for (const tok of raw) {
    const lower = tok.toLowerCase()
    if (lower.length < 2) continue
    if (STOPWORDS.has(lower)) continue
    out.push(lower)
    // camelCase / PascalCase 拆子词：useAIStore → use / ai / store
    const subs = tok.match(/[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+/g)
    if (subs && subs.length > 1) {
      for (const s of subs) {
        const sl = s.toLowerCase()
        if (sl.length >= 2 && !STOPWORDS.has(sl) && sl !== lower) out.push(sl)
      }
    }
  }
  return out
}

// ---------------------------------------------------------------
// 索引数据结构
// ---------------------------------------------------------------

interface IndexEntry {
  tokens: string[]
  termFreq: Map<string, number>
  symbols: CodeSymbol[]
  lines: string[]
  lineCount: number
  mtime: number
}

const index = new Map<string, IndexEntry>()
let dfMap = new Map<string, number>() // document frequency per term
let totalTokens = 0

// BM25 参数
const K1 = 1.5
const B = 0.75
const SYMBOL_BOOST = 6.0
// 软容量上限：长期会话跨多项目时防止索引无限增长；超出按 mtime 淘汰最旧。
// P2 修复（2026-10）：200→500 与 useAppStore.openProject 的预读上限对齐
//（openProject 索引前 500 个文件，旧上限导致打开项目瞬间约 300 个文件
// 被逐个挤掉+全量 rebuildDf，纯浪费；500 后预读文件全部保留在索引内）
const MAX_INDEX_SIZE = 500

/** P2 修复：dfMap 增量维护——indexFile/removeFromIndex 只调整单文件的词项
 *  贡献，不再全量 rebuildDf（500 文件 × 每文件数万 token 的双重循环，
 *  打开项目预读阶段每文件 O(全索引) 是打开大项目卡顿的成分之一）。
 *  dfMap 的语义不变：每个 term 出现于多少个文件（文件级去重）。 */
function dfAdd(entry: IndexEntry, delta: 1 | -1): void {
  const seen = new Set<string>()
  for (const t of entry.tokens) {
    if (seen.has(t)) continue
    seen.add(t)
    const next = (dfMap.get(t) ?? 0) + delta
    if (next <= 0) dfMap.delete(t)
    else dfMap.set(t, next)
  }
}

/** 全量重建（resetIndex 专用；增量路径不再调用） */
function rebuildDf(): void {
  dfMap = new Map()
  for (const entry of index.values()) {
    dfAdd(entry, 1)
  }
}

// ---------------------------------------------------------------
// 公共 API
// ---------------------------------------------------------------

export function indexFile(path: string, content: string): void {
  const lines = content.split(/\r?\n/)
  const tokens = tokenize(content)
  const tf = new Map<string, number>()
  for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1)
  const symbols = extractSymbols(content, path)
  // P2 修复：同文件重复索引（预读后编辑再索引）先回滚旧词项贡献，df 不虚高
  const prev = index.get(path)
  if (prev) dfAdd(prev, -1)
  const entry: IndexEntry = {
    tokens, termFreq: tf, symbols, lines,
    lineCount: lines.length, mtime: Date.now(),
  }
  index.set(path, entry)
  dfAdd(entry, 1)
  // 软容量上限：超出时淘汰最旧条目（Map 保持插入序，但 mtime 更精确）
  if (index.size > MAX_INDEX_SIZE) {
    let oldestPath: string | null = null
    let oldestMtime = Infinity
    for (const [p, e] of index) {
      if (e.mtime < oldestMtime) {
        oldestMtime = e.mtime
        oldestPath = p
      }
    }
    if (oldestPath) removeFromIndex(oldestPath)
  }
}

export function removeFromIndex(path: string): void {
  const entry = index.get(path)
  if (!entry) return
  index.delete(path)
  dfAdd(entry, -1)
}

export function resetIndex(): void {
  index.clear()
  dfMap.clear()
  totalTokens = 0
}

export function getIndexedPaths(): string[] {
  return Array.from(index.keys())
}

export function isIndexed(path: string): boolean {
  return index.has(path)
}

export function getIndexedFileCount(): number {
  return index.size
}

// ---------------------------------------------------------------
// BM25 评分
// ---------------------------------------------------------------

function bm25Score(queryTerms: string[], entry: IndexEntry, avgdl: number, n: number): number {
  let score = 0
  const dl = entry.tokens.length || 1
  for (const term of queryTerms) {
    const df = dfMap.get(term) ?? 0
    if (df === 0) continue // 索内无此词
    const f = entry.termFreq.get(term) ?? 0
    if (f === 0) continue
    const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5))
    const denom = f + K1 * (1 - B + B * (dl / (avgdl || 1)))
    score += idf * (f * (K1 + 1)) / denom
  }
  return score
}

// ---------------------------------------------------------------
// 行级匹配（用于产出 file:line:text 结果）
// ---------------------------------------------------------------

function lineMatches(line: string, queryLower: string, queryTerms: string[]): boolean {
  const ll = line.toLowerCase()
  if (ll.includes(queryLower)) return true
  // 多词查询：所有词都出现才算命中（顺序无关）
  if (queryTerms.length > 1) {
    return queryTerms.every((t) => ll.includes(t))
  }
  return false
}

export interface CodeIndexHit {
  path: string
  line: number
  text: string
  score: number
  source: 'index' | 'bruteforce'
}

export interface SearchStats {
  indexedScanned: number
  bruteForceScanned: number
  totalFiles: number
}

export interface SearchCodebaseOptions {
  maxResults?: number
  maxBruteForceFiles?: number
  bruteForceBatch?: number
  /** 返回未索引的项目文件路径列表（已排除 node_modules 等） */
  getUnindexedFiles: () => string[]
  /** 读取未索引文件内容（用于回退扫描）；失败返回 null */
  readUnindexedFile: (path: string) => Promise<string | null>
  /** 范围过滤（自愈）：仅对当前项目文件集中的索引条目计分。
   *  索引为会话级单例，跨项目/跨会话可能残留陈旧条目；此过滤器确保
   *  不会返回当前项目不存在的文件的命中。未提供时默认全部在范围内。 */
  isInScope?: (path: string) => boolean
}

/**
 * 混合检索：
 *  1. 索内文件：BM25 排序 + 符号命中加分；直接扫内存 lines 找行级匹配（零 I/O）
 *  2. 索外文件：仅当索内命中不足 maxResults 时批量读盘回退扫描
 *  3. 合并：索内命中（按 score 降序）优先，索外命中（按路径）补足，截断到 maxResults
 */
export async function searchCodebase(
  query: string,
  opts: SearchCodebaseOptions,
): Promise<{ hits: CodeIndexHit[]; stats: SearchStats }> {
  const maxResults = opts.maxResults ?? 30
  const maxBrute = opts.maxBruteForceFiles ?? 300
  const batch = opts.bruteForceBatch ?? 20
  const inScope = opts.isInScope ?? (() => true)

  const queryTrim = query.trim()
  const queryLower = queryTrim.toLowerCase()
  const queryTerms = tokenize(queryTrim)
  const stats: SearchStats = { indexedScanned: 0, bruteForceScanned: 0, totalFiles: 0 }

  const hits: CodeIndexHit[] = []

  // ---- 1. 索内检索 ----
  if (index.size > 0) {
    const n = index.size
    let avgdl = 0
    for (const e of index.values()) avgdl += e.tokens.length
    avgdl = avgdl / (n || 1)

    // 计算每个索内文件的分数
    const scored: Array<{ path: string; score: number; entry: IndexEntry }> = []
    for (const [path, entry] of index) {
      // 自愈过滤：跳过当前项目范围外的陈旧索引条目
      if (!inScope(path)) continue
      stats.indexedScanned++
      let score = bm25Score(queryTerms, entry, avgdl, n)
      // 符号命中加分：查询词与某符号名（小写）完全相等或包含
      for (const sym of entry.symbols) {
        const sn = sym.name.toLowerCase()
        if (sn === queryLower || queryTerms.includes(sn)) {
          score += SYMBOL_BOOST
          break
        }
        // 子词命中（如查询 "store" 命中 useAIStore 的 store 子词）
        if (queryTerms.some((t) => sn.includes(t))) {
          score += SYMBOL_BOOST * 0.5
          break
        }
      }
      if (score > 0) scored.push({ path, score, entry })
    }

    // 按分数降序，逐文件扫行级匹配
    scored.sort((a, b) => b.score - a.score)
    for (const { path, score, entry } of scored) {
      if (hits.length >= maxResults) break
      for (let i = 0; i < entry.lines.length; i++) {
        if (hits.length >= maxResults) break
        if (lineMatches(entry.lines[i], queryLower, queryTerms)) {
          hits.push({
            path, line: i + 1,
            text: entry.lines[i].trim().slice(0, 200),
            score, source: 'index',
          })
        }
      }
    }
  }

  // ---- 2. 索外回退扫描（仅当结果不足）----
  if (hits.length < maxResults) {
    const unindexed = opts.getUnindexedFiles()
    stats.totalFiles = unindexed.length + index.size
    const toScan = unindexed.slice(0, maxBrute)
    for (let i = 0; i < toScan.length && hits.length < maxResults; i += batch) {
      const slice = toScan.slice(i, i + batch)
      const contents = await Promise.all(
        slice.map((p) => opts.readUnindexedFile(p).catch(() => null)),
      )
      contents.forEach((content, idx) => {
        if (!content || hits.length >= maxResults) return
        const p = slice[idx]
        stats.bruteForceScanned++
        const lines = content.split(/\r?\n/)
        for (let ln = 0; ln < lines.length; ln++) {
          if (hits.length >= maxResults) break
          if (lineMatches(lines[ln], queryLower, queryTerms)) {
            hits.push({
              path: p, line: ln + 1,
              text: lines[ln].trim().slice(0, 200),
              score: 0, source: 'bruteforce',
            })
          }
        }
      })
    }
  } else {
    stats.totalFiles = index.size
  }

  return { hits, stats }
}
