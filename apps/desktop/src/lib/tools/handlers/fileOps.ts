/**
 * 文件操作组（后台「文件操作」分组，8 个工具）——第六十二轮 B 批自 lib/tools.ts 原样迁移
 * create_file / edit_file / delete_file / read_file / list_directory /
 * search_codebase / search_files / research
 *
 * 组内私有助手（随组迁移）：generateDiff（diff 预览）、lintFile（编辑后静默 Lint）、
 * findSimilarFiles（裸文件名反查纠错）、serializeTreeNode（目录树序列化）、
 * _searchCodebaseUsed 标志（resetSearchCodebaseFlag 由 '@/lib/tools' re-export 供新对话重置）。
 */

import { useAppStore, getAllFilePaths } from '@/store/useAppStore'
import { useAIStore, sliceFromSegments } from '@/store/useAIStore'
import { formatUnifiedDiff } from '@/lib/diff'
import { indexFile, removeFromIndex, searchCodebase as searchCodebaseViaIndex, getIndexedPaths, extractSymbols } from '@/lib/codeIndex'
import { requestCommandApproval } from '@/lib/tools/commandApproval'
import type { FileChange, FileNode } from '@/types'
import { argArr, argStr, debugLog, failResult, makeMetaLine, stripAnsiCodes, type ToolCtx, type ToolMeta, type ToolResult } from '@/lib/tools/shared'
import { TIMEOUTS } from '@/lib/constants'

/** 删除快照需走 base64 通道的扩展名（第六十三轮 P1）：与 useAppStore 的
 *  BINARY_OFFICE_EXTS（办公文档编辑通道判定）语义不同——这里是「文本 readFile
 *  读出乱码、写回即损坏」的判定，额外覆盖图片/音频/视频/压缩包，故独立清单 */
const DELETE_SNAPSHOT_BINARY_EXTS = new Set([
  'xlsx', 'xls', 'xlsm', 'docx', 'doc', 'pptx', 'ppt', 'xmind',
  'png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'ico', 'svg',
  'pdf', 'zip', 'rar', '7z', 'gz',
  'wav', 'mp3', 'm4a', 'flac', 'mp4', 'mov', 'avi', 'webm',
])

/** 删除前快照是否应走 base64 通道 */
function isBinarySnapshotFile(p: string): boolean {
  const ext = p.split('.').pop()?.toLowerCase() ?? ''
  return DELETE_SNAPSHOT_BINARY_EXTS.has(ext)
}

/** 生成统一 diff（基于 LCS 行级对比，供 UI 预览用） */
function generateDiff(oldText: string, newText: string, path: string): string {
  return formatUnifiedDiff(oldText, newText, path)
}

/** 本轮对话是否已用过 search_codebase：用于引导 AI 从盲读转向搜索优先（每次 send 重置） */
let _searchCodebaseUsed = false
/** 重置 search_codebase 使用标志（新的一轮对话开始时调用） */
export function resetSearchCodebaseFlag() {
  _searchCodebaseUsed = false
}

/** P3-5b（20261102 二阶 PRD，SparkIcon 白屏事故）edit_file 依赖预检：
 *  编辑的文件 import 了本会话从未读取过的本地模块时附软提示（不阻断）——
 *  实测事故链：AI 改 Home.tsx 保留 `import { SparkIcon }` 但从未读过 icons.tsx，
 *  基于未验证假设编辑 → 白屏。lint 不查跨模块导出（ESLint 无 import 插件配置时），
 *  tsc 才查——预检把"未验证依赖"在编辑当下暴露给 AI。
 *  范围限定：①只解析静态 import/export-from 的具名/默认导入（不碰动态 import 和
 *  require——它们常是运行时条件性的，误报率高）；②只对项目内相对/别名路径且能
 *  在文件树里找到的模块报警（npm 包无法读、报了也是噪音）；③每文件每会话只提示
 *  一次（Set 去重，防重复编辑同文件刷屏）。 */
const _importWarnedPaths = new Set<string>()
function checkUnreadImports(content: string, path: string): string | null {
  if (!_JS_LIKE_RE.test(path)) return null
  const warnedKey = path
  if (_importWarnedPaths.has(warnedKey)) return null
  // 提取 import 说明符：import { A, B as C } from '...' / import X from '...' / export ... from '...'
  const specRe = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:([\w$]+)\s*,?\s*)?(?:\{([^}]*)\})?\s*(?:from\s+)?['"]([^'"]+)['"]/g
  const ctxFiles = useAIStore.getState().conversationContext.files
  const tree = useAppStore.getState().tree
  const treePaths = new Set(tree ? getAllFilePaths(tree) : [])
  const unread: string[] = []
  let m: RegExpExecArray | null
  while ((m = specRe.exec(content)) !== null) {
    const specifiers = [
      ...(m[1] ? [m[1]] : []),
      ...((m[2] ?? '').split(',').map((s) => s.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean)),
    ]
    if (specifiers.length === 0) continue
    const src = m[3]
    // 只看项目内模块：相对路径或 @/ 别名（npm 包读不到，报了是噪音）
    if (!src.startsWith('.') && !src.startsWith('@/')) continue
    // 解析到项目内真实文件（试扩展名组合）
    const base = src.startsWith('@/') ? src.slice(2) : src
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    const joined = src.startsWith('./') || src.startsWith('../')
      ? normalizeRel(dir, base)
      : base
    const candidates = [joined, `${joined}.ts`, `${joined}.tsx`, `${joined}.js`, `${joined}.jsx`, `${joined}/index.ts`, `${joined}/index.tsx`]
    const resolved = candidates.find((c) => treePaths.has(c))
    if (!resolved) continue
    // 已读（conversationContext 注册过）则跳过——导出清单 AI 已见过
    if (ctxFiles[resolved]) continue
    unread.push(`《${resolved}》（导入了 ${specifiers.slice(0, 4).join('、')}${specifiers.length > 4 ? ' 等' : ''}）`)
    if (unread.length >= 3) break
  }
  if (unread.length === 0) return null
  _importWarnedPaths.add(warnedKey)
  return `\n〔依赖预检〕${path} 引用了本会话未读取过的本地模块：${unread.join('、')}。你在编辑中保留/引用了这些导入——若不确定其导出清单，先 read_file 确认再引用（lint 不检查跨模块导出缺失，只有 tsc/build 会炸，实测该疏漏曾致整站白屏）。`
}
/** JS/TS 家族扩展名（预检范围；.vue/.svelte 单文件组件同样适用） */
const _JS_LIKE_RE = /\.(ts|tsx|js|jsx|mjs|cjs|vue|svelte|astro)$/
/** 相对路径规范化（./x、../x 相对编辑文件目录） */
function normalizeRel(dir: string, rel: string): string {
  const parts = (dir ? dir.split('/') : [])
  for (const seg of rel.split('/')) {
    if (seg === '.' || seg === '') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return parts.join('/')
}

/** 对标 Trae Effective Feedback：文件修改后静默执行 Lint 检查
 *  根据文件扩展名选择对应的语法检查工具，通过临时 PTY 静默执行
 *  返回 Lint 错误信息（前 500 字符）或 null（无错误/无 Linter/超时） */
async function lintFile(filePath: string): Promise<string | null> {
  const ext = filePath.split('.').pop()?.toLowerCase()
  // project.rootPath 优先；Work/Code 模式无项目时回退到 fallback cwd
  const cwd = useAppStore.getState().project?.rootPath
    ?? (await useAppStore.getState().getEffectiveCwd())
    ?? ''
  if (!cwd) return null

  let command: string | null = null
  if (ext === 'js' || ext === 'jsx' || ext === 'mjs' || ext === 'cjs') {
    command = `node --check "${filePath}"`
  } else if (ext === 'ts' || ext === 'tsx') {
    // .ts/.tsx 使用 ESLint 单文件检查（比 tsc --noEmit 快得多）；
    // --no-error-on-unmatched-pattern：无对应规则时静默退出，不报错
    command = `npx --no-install eslint --no-error-on-unmatched-pattern --format compact "${filePath}" 2>$null`
  } else if (ext === 'py') {
    command = `python -m py_compile "${filePath}"`
  } else if (ext === 'php') {
    command = `php -l "${filePath}"`
  }

  if (!command) return null

  try {
    const desktopAPI = (window as unknown as {
      desktopAPI?: {
        runCommandPty: (cmd: string, cwd: string, opts?: { timeout?: number }) =>
          Promise<{ rawOutput: string; exitCode: number }>
      }
    }).desktopAPI
    if (!desktopAPI) return null
    const result = await desktopAPI.runCommandPty(command, cwd, { timeout: TIMEOUTS.PTY_PROBE })
    if (result.exitCode !== 0) {
      const clean = stripAnsiCodes(result.rawOutput).trim()
      return clean.slice(0, 500) || null
    }
  } catch {
    // Lint 执行失败不影响编辑结果
  }
  return null
}

/** read_file 失败时的相似文件建议（在内存文件树中按 basename 反查）：
 *  消灭盲猜循环——AI 拿用户消息里的裸文件名猜根路径失败后，没有纠错信息会继续换名盲猜
 *  （实测连续 4 轮迭代 34K token 纯浪费）。返回完整相对路径，AI 一步纠正。
 *  匹配优先级：basename 全等 > basename 去扩展名全等（网文_v2 → 网文_v2.py）> 互为包含。
 *  排除 node_modules/.git 等噪音目录；上限 5 条防刷屏。 */
function findSimilarFiles(guessedPath: string, tree: { name: string; path: string; kind: string; children?: unknown[] } | null): string[] {
  if (!tree) return []
  const guessedName = guessedPath.replace(/[/\\]/g, '/').split('/').pop() ?? ''
  if (!guessedName) return []
  const guessedStem = guessedName.replace(/\.[^.]+$/, '')
  const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.nuxt', 'target', '.cache', '__pycache__', '.venv', 'venv', '.electron-data'])
  const exact: string[] = []
  const stem: string[] = []
  const fuzzy: string[] = []
  const walk = (nodes: { name: string; path: string; kind: string; children?: unknown[] }[] | undefined): void => {
    if (!nodes) return
    for (const n of nodes) {
      if (exact.length >= 5) return
      if (n.kind === 'dir') {
        if (!SKIP.has(n.name)) walk(n.children as typeof nodes)
      } else if (n.path) {
        const lower = n.name.toLowerCase()
        const gLower = guessedName.toLowerCase()
        if (n.name === guessedName || lower === gLower) exact.push(n.path)
        else if (guessedStem && n.name.replace(/\.[^.]+$/, '').toLowerCase() === guessedStem.toLowerCase()) stem.push(n.path)
        else if ((lower.includes(gLower) || gLower.includes(lower)) && Math.min(lower.length, gLower.length) >= 3) fuzzy.push(n.path)
      }
    }
  }
  walk(tree.children as { name: string; path: string; kind: string; children?: unknown[] }[])
  return [...new Set([...exact.slice(0, 5), ...stem.slice(0, 3), ...fuzzy.slice(0, 3)])].slice(0, 5)
}

/** 序列化文件树节点 */
function serializeTreeNode(
  node: { name: string; kind: string; children?: Array<{ name: string; kind: string; children?: unknown[] }> },
  depth: number,
): string {
  const indent = '  '.repeat(depth)
  let line = `${indent}${node.name}${node.kind === 'dir' ? '/' : ''}`
  if (node.children && node.children.length > 0) {
    const children = node.children.slice(0, 100)
    const childStr = children
      .map((c) =>
        serializeTreeNode(
          c as { name: string; kind: string; children?: Array<{ name: string; kind: string; children?: unknown[] }> },
          depth + 1,
        ),
      )
      .join('\n')
    line += '\n' + childStr
    if (node.children.length > 100) {
      line += `\n${'  '.repeat(depth + 1)}... 还有 ${node.children.length - 100} 项`
    }
  }
  return line
}

export const FILE_OPS_TOOLS = [
  'create_file',
  'edit_file',
  'delete_file',
  'read_file',
  'diff_files',
  'list_directory',
  'search_codebase',
  'search_files',
  'research',
] as const

/** 文件操作组统一 handler：ctx 解构还原 executeOneInner 前言局部变量，case 体原样迁移 */
export async function fileOpsHandler(ctx: ToolCtx): Promise<ToolResult> {
  const { tool, args, app, path, summary, t, streamMode, signal, recordChange, resolveSlot, resolveTree } = ctx
  switch (tool) {

      case 'create_file': {
        if (!path) return failResult({
          tool, target: '', category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 path 参数', summary,
        })
        // 二进制扩展名防护（直接覆盖语义下的必要闸）：createFile 是纯文本写入，
        // 写入 .docx/.xlsx/.pptx 等路径会把二进制文件损坏成文本文件——且撤销链路
        // （readFile 读旧内容作 oldContent）对二进制同样无效，覆盖后不可还原。
        // 旧的 E_FILE_EXISTS 至少能挡"覆盖已存在的 Office 文档"，直接覆盖语义把该场景
        // 放开后此防护成为唯一闸门。办公格式引导正确工具（read_file P0-3 同款模式）。
        {
          const lowerPath = path.toLowerCase()
          // .zyboard 是画板工作台的应用状态文件（节点位置/会话归档，useBoardStore 防抖持久化），
          // AI 覆写会清空/篡改用户画板（实际发生过：AI 迭代中 create_file .zyboard 成功执行）
          if (lowerPath === '.zyboard' || lowerPath.endsWith('/.zyboard')) {
            return failResult({
              tool, target: path, category: 'not_supported', err_code: 'E_APP_STATE_FILE',
              message: `${path} 是画板状态文件（应用自动管理），AI 不可写入。画板节点布局由用户操作驱动，无需也请不要用文件工具改动它。`,
              summary,
            })
          }
          const officeExts = ['.docx', '.xlsx', '.pptx', '.doc', '.xls', '.ppt', '.pdf']
          const otherBinaryExts = ['.zip', '.gz', '.tar', '.rar', '.7z', '.bz2', '.exe', '.dll',
            '.so', '.dylib', '.bin', '.dat', '.mp3', '.mp4', '.avi', '.mov', '.wav', '.flv',
            '.mkv', '.ttf', '.otf', '.woff', '.woff2', '.eot', '.class', '.jar', '.pyc', '.pyo', '.wasm']
          const isOffice = officeExts.some((ext) => lowerPath.endsWith(ext))
          if (isOffice) {
            return failResult({
              tool, target: path, category: 'not_supported', err_code: 'E_BINARY_FILE',
              message: `${path} 是二进制文档，create_file（纯文本写入）会损坏它。请改用正确工具：新建用 create_docx（.docx）/ create_excel（.xlsx）/ create_ppt（.pptx）；修改已有文档用 edit_document（追加 append_blocks / 插入 insert_blocks / 替换 replace_text 等）。`,
              summary,
            })
          }
          if (otherBinaryExts.some((ext) => lowerPath.endsWith(ext))) {
            return failResult({
              tool, target: path, category: 'not_supported', err_code: 'E_BINARY_FILE',
              message: `${path} 是二进制文件，create_file 只支持文本文件。`,
              summary,
            })
          }
        }
        const content = argStr(args, 'content') ?? ''
        // 覆盖语义（回归旧版方法）：已存在且内容不同 → 直接覆盖，不再拒绝。
        // 旧版的安全模型 = "AI 顺畅写入 + recordChange 记录旧内容 + 变更面板 diff/一键撤销"，
        // 用户有最终否决权；此前画板重构期加的 E_FILE_EXISTS 拒绝保护是安全模型错位——
        // 把"保护用户"做成了"拦截 AI"，重建项目时全链被拒、死循环，还要靠 overwrite 参数自愈。
        // 现撤销旧保护，覆盖一律放行；overwrite/force 参数保留兼容位（宽容解析，忽略值）。
        const overwriteRaw = (args.overwrite ?? args.force ?? args.allow_overwrite) as unknown
        void overwriteRaw

        const slot0 = resolveSlot()
        let existing: string | undefined = slot0.fileContents[path]
        // 缓存未命中但磁盘已存在（外部编辑器/shell 新建、chokidar 尚未推送）：
        // 先读磁盘旧内容作 oldContent——覆盖本身放行，但撤销链路（变更面板恢复 oldContent）
        // 必须有真实旧内容，否则撤销会把文件恢复成空、造成数据丢失
        if (existing === undefined) {
          try {
            existing = await app.readFile(path, streamMode)
          } catch { existing = undefined }
        }
        const isOverwrite = existing !== undefined && existing !== '' && existing !== content

        // 写文件前检查中止信号——用户点击停止后不再创建文件
        if (signal?.aborted) {
          return failResult({ tool, target: path, category: 'rejected', err_code: null, message: '文件创建已被用户中止', summary })
        }
        await app.createFile(path, content, streamMode)
        // P0（第六十三轮）：登记 AI 本会话创建的文件——delete_file 分级审批的
        // 免审依据（纯新建才登记；覆盖已有文件记 edit、仍视为用户文件，删除走审批）
        if (!isOverwrite) useAIStore.getState().markAiCreated(path)
        // 记录 AI 文件变更（供变更面板 diff 可视化与一键撤销——旧版安全模型的兜底位）
        // 覆盖已有文件记 edit（oldContent=旧内容，可撤销还原），纯新建记 create（撤销=删除）
        recordChange({
          path,
          type: isOverwrite ? 'edit' : 'create',
          oldContent: isOverwrite ? existing! : '',
          newContent: content,
          timestamp: Date.now(), viewed: false,
        })
        // P1 修复（2026-10，复盘-2）：覆盖重建时 AI 需核对"被删掉的旧内容"——
        // 此前 data 只含新 content，AI 凭记忆回写存在误删风险（上下文旧内容已老化时尤甚）。
        // 覆盖场景生成旧→新 diff 附在返回体（截断保护），AI 可核对未误删；纯新建不附。
        let overwriteDiff: string | undefined
        if (isOverwrite) {
          const fullDiff = generateDiff(existing!, content, path)
          // 删除行摘要：旧内容中被本次覆盖删掉的行（超过 40 行截断）
          const delLines = fullDiff.split('\n').filter((l) => l.startsWith('- '))
          const delSummary = delLines.length > 40
            ? delLines.slice(0, 40).join('\n') + `\n- …（其余 ${delLines.length - 40} 行省略）`
            : delLines.join('\n')
          overwriteDiff = delSummary
        }
        // Lint 反馈：对标 Trae Effective Feedback，创建后静默检查语法
        const lintErrors = await lintFile(path)
        const lines = content ? content.split(/\r?\n/).length : 0
        const meta: ToolMeta = {
          tool, success: true, target: path, category: isOverwrite ? 'edited' : 'created',
          shown_chars: content.length, shown_lines: lines, total: lines,
          has_more: false, next_offset: null, err_code: null,
          ext: {
            overwrite: isOverwrite,
            ...(isOverwrite ? { old_chars: existing!.length, deleted_lines: overwriteDiff ? overwriteDiff.split('\n').length : 0 } : {}),
            ...(lintErrors ? { lint_errors: lintErrors } : {}),
          },
        }
        // 对标 Trae：create_file 成功后写入 context
        useAIStore.getState().updateFileInContext(path, content)
        // 对标 Trae 索引层：新建文件同步进入混合检索索引（BM25 + 符号）
        indexFile(path, content)
        const diffBlock = overwriteDiff
          ? `\n\n<diff>\n# 覆盖删除的旧内容（核对：这些行是你有意删除的吗？误删需 read_file 后用 edit_file 补回）\n${overwriteDiff}\n</diff>`
          : ''
        return {
          tool, success: true,
          message: isOverwrite
            ? `文件已覆盖: ${path} (${content.length} 字符, ${lines} 行，旧内容 ${existing!.length} 字符已记入变更面板可撤销，被删行见 diff 块)`
            : `文件已创建: ${path} (${content.length} 字符, ${lines} 行)`,
          summary,
          data: makeMetaLine(meta) + (content ? '\n' + content : '') + diffBlock,
        }
      }

      case 'edit_file': {
        // 参数容错：部分模型在长上下文下误用 old_string/new_string（Cursor 风格）等别名，自动映射
        const oldText = (argStr(args, 'old_text') ?? argStr(args, 'old_string') ?? argStr(args, 'oldString') ?? argStr(args, 'oldText'))
        const newText = (argStr(args, 'new_text') ?? argStr(args, 'new_string') ?? argStr(args, 'newString') ?? argStr(args, 'newText'))
        if (!path || !oldText || newText === undefined) {
          return failResult({
            tool, target: path ?? '', category: 'missing_arg', err_code: 'E_MISSING_ARG',
            message: `缺少必要参数 path/old_text/new_text（接受别名: path→file/filepath/filename, old_text→old_string/oldText, new_text→new_string/newText）`, summary,
          })
        }
        // .zyboard 应用状态文件防护（与 create_file 同款）：画板状态由应用自动管理，AI 不可写
        {
          const lowerPath = path.toLowerCase()
          if (lowerPath === '.zyboard' || lowerPath.endsWith('/.zyboard')) {
            return failResult({
              tool, target: path, category: 'not_supported', err_code: 'E_APP_STATE_FILE',
              message: `${path} 是画板状态文件（应用自动管理），AI 不可写入。`, summary,
            })
          }
        }
        let content: string
        try {
          content = await app.readFile(path, streamMode)
        } catch {
          return failResult({
            tool, target: path, category: 'not_found', err_code: 'E_FILE_NOT_FOUND',
            message: `文件不存在: ${path}`, summary,
          })
        }
        // 记录读取时的内容快照——写回前对比检测用户是否在此期间修改了文件
        const contentSnapshot = content

        // 精确匹配优先
        let firstIdx = content.indexOf(oldText)
        let matchedText = oldText

        // 精确匹配失败 → 模糊匹配（允许换行符 \r\n vs \n 和行尾空白差异）
        // 对标 Trae Agent 的 fuzzy matching（difflib.SequenceMatcher, 0.85 threshold）
        if (firstIdx === -1) {
          const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          const fuzzyPattern = escapeRegex(oldText)
            .replace(/ /g, '[ \\t]*')      // 空格 → 0个或多个空格/制表符
            .replace(/\n/g, '\\r?\\n')     // 换行 → 可选 \r + \n
          const fuzzyRegex = new RegExp(fuzzyPattern, 's')
          const fuzzyMatch = content.match(fuzzyRegex)
          if (fuzzyMatch && fuzzyMatch.index !== undefined) {
            firstIdx = fuzzyMatch.index
            matchedText = fuzzyMatch[0]
            debugLog(`[edit_file] 精确匹配失败，模糊匹配成功（位置 ${firstIdx}，匹配长度 ${matchedText.length} vs old_text ${oldText.length}）`)
          } else {
            // 精确匹配 + 模糊匹配都失败 → 返回文件内容预览供 AI 参考
            // 避免 AI 反复 read_file 形成死循环
            const previewLines = content.split(/\r?\n/).slice(0, 30)
            const preview = previewLines.map((line, i) => `${i + 1}: ${line}`).join('\n')
            return failResult({
              tool, target: path, category: 'error', err_code: 'E_OLD_TEXT_NOT_FOUND',
              message: `未在 ${path} 中找到要替换的 old_text（old_text 长度=${oldText.length}）\n\n文件前 ${previewLines.length} 行预览:\n${preview}\n\n提示：请对照文件内容检查 old_text 是否准确匹配。`,
              summary,
              ext: { old_text_length: oldText.length, file_length: content.length, preview_lines: previewLines.length },
            })
          }
        }

        // 唯一性检查（用实际匹配到的文本）
        const secondIdx = content.indexOf(matchedText, firstIdx + 1)
        if (secondIdx !== -1) {
          return failResult({
            tool, target: path, category: 'duplicate', err_code: 'E_OLD_TEXT_NOT_UNIQUE',
            message: `old_text 在 ${path} 中出现多次（位置 ${firstIdx} 与 ${secondIdx}），替换目标不唯一。`,
            summary,
            ext: { first_index: firstIdx, second_index: secondIdx },
          })
        }

        // 用实际匹配到的文本长度做精确替换（模糊匹配时 matchedText 可能与 old_text 长度不同）
        const newContent = content.slice(0, firstIdx) + newText + content.slice(firstIdx + matchedText.length)
        const diff = generateDiff(content, newContent, path)

        // 写文件前检查中止信号——用户点击停止后不再保存修改到磁盘
        if (signal?.aborted) {
          return failResult({ tool, target: path, category: 'rejected', err_code: null, message: '文件修改已被用户中止', summary })
        }
        // 竞态条件检测：在写入缓存之前对比当前缓存与读取快照——
        // readFile 优先返回缓存（快照=读取时刻的缓存），用户在 read→write 之间修改
        // 会使缓存偏离快照 → 拒绝覆盖。必须先于下方 setState：AI 自己的缓存写入会
        // 污染对比基准（旧版顺序颠倒，每次 edit_file 都误判为用户修改过）。
        // 批次 D 收敛：mode 恒 canvas，发起模式即前台模式。
        const stRace = useAppStore.getState()
        const cachedBeforeWrite = stRace.fileContents[path]
        if (cachedBeforeWrite !== undefined && cachedBeforeWrite !== contentSnapshot) {
          return failResult({
            tool, target: path, category: 'error', err_code: null,
            message: `文件 ${path} 在编辑期间被用户修改，edit_file 拒绝覆盖用户修改。请重新 read_file 获取最新内容后再编辑。`,
            summary,
          })
        }
        // 更新 fileContents 缓存与 canvas slot（批次 D 收敛：唯一模式，双层同源写入）
        useAppStore.setState((s) => {
          const targetSlot = s.modeProjects.canvas
          return {
            modeProjects: {
              ...s.modeProjects,
              canvas: {
                ...targetSlot,
                fileContents: { ...targetSlot.fileContents, [path]: newContent },
              },
            },
            fileContents: { ...s.fileContents, [path]: newContent },
          }
        })
        // preserveDirty=true：AI 修改不清除 dirty 标记，让用户知道文件被 AI 改过需确认
        await app.saveFile(path, streamMode, true)
        // 记录 AI 文件变更（供编辑器 Diff 可视化）
        recordChange({
          path, type: 'edit', oldContent: content, newContent,
          timestamp: Date.now(), viewed: false,
        })
        // Lint 反馈：对标 Trae Effective Feedback，修改后静默检查语法
        const lintErrors = await lintFile(path)
        const preview = newContent.slice(0, 2000)
        const lines = preview.split(/\r?\n/).length
        const meta: ToolMeta = {
          tool, success: true, target: path, category: 'edited',
          shown_chars: preview.length, shown_lines: lines, total: newContent.split(/\r?\n/).length,
          has_more: preview.length < newContent.length, next_offset: preview.length < 2000 ? 2000 : null, err_code: null,
          ext: { diff_chars: diff.length, replaced_at: firstIdx, ...(lintErrors ? { lint_errors: lintErrors } : {}) },
        }
        // 对标 Trae：edit_file 成功后更新 context 中的文件内容
        // 这样 AI 在后续轮次能从 context 看到最新内容，无需再 read_file
        useAIStore.getState().updateFileInContext(path, newContent)
        // 对标 Trae 索引层：编辑后用最新内容重建该文件的索引（BM25 + 符号）
        indexFile(path, newContent)
        // P3-5b 依赖预检：编辑后内容引用了未读本地模块 → 软提示（每文件一次，不阻断）
        const importWarn = checkUnreadImports(newContent, path)
        return {
          tool, success: true,
          message: `文件已编辑: ${path}（替换成功，替换位置 ${firstIdx}，diff ${diff.length} 字符）${importWarn ?? ''}`,
          summary,
          data: makeMetaLine(meta) + (importWarn ? '\n' + importWarn.trim() + '\n---\n' : '') + (preview ? preview : ''),
          diff,
        }
      }

      case 'delete_file': {
        if (!path) return failResult({
          tool, target: '', category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 path 参数', summary,
        })
        // P0（第六十三轮）：删除分级审批。AI 本会话创建的文件（aiCreatedFiles 登记）
        // 免审直接删——「create 草稿 → edit 修改 → delete 推倒重来」是模型自我纠错的
        // 常规路径，弹窗会打断它并诱发绕路。会话前已存在的用户文件视为 dangerous 级
        // 不可逆操作：manual/auto 模式都弹审批卡片（对齐 classifyCommand 的 dangerous
        // 语义——auto 只降级 modify），仅 full（用户明示完全交给 AI）豁免。
        const aiState = useAIStore.getState()
        if (!aiState.aiCreatedFiles[path] && aiState.approvalMode !== 'full') {
          const approved = await requestCommandApproval(`删除文件「${path}」`, { kind: 'delete' })
          if (!approved) {
            return failResult({
              tool, target: path, category: 'rejected', err_code: 'E_COMMAND_REJECTED',
              message: `用户拒绝删除文件 ${path}。严禁通过「删除+重建」修改已有文件——内容会丢失且再次删除仍触发审批；修改内容请用 edit_file（文本）或 edit_document（docx/xlsx/pptx）。`,
              summary,
            })
          }
        }
        // P1（第六十三轮）：删除前捕获完整快照（供 revertFileChange 恢复）。
        // 文本文件读文本；二进制文件（docx/xlsx/图片等）文本读取得到乱码、
        // 写回即损坏，必须走 base64 通道（project.readFileBase64，
        // 无项目 fallback 场景走 desktopAPI）
        let oldContent = ''
        let oldBase64: string | undefined
        try {
          if (isBinarySnapshotFile(path)) {
            const slot = resolveSlot()
            if (slot.project) {
              oldBase64 = (await slot.project.readFileBase64(path)).base64
            } else {
              const cwd = await useAppStore.getState().getFallbackCwd()
              const desktopAPI = (window as unknown as {
                desktopAPI?: { readFileBase64: (root: string, rel: string) => Promise<{ base64: string; mime: string; size: number }> }
              }).desktopAPI
              if (cwd && desktopAPI) oldBase64 = (await desktopAPI.readFileBase64(cwd, path)).base64
            }
          } else {
            oldContent = await app.readFile(path, streamMode)
          }
        } catch {
          // 读取失败忽略（文件可能不存在于缓存）——快照缺失时该文件删除后不可恢复，删除照常执行
        }
        // 删除文件前检查中止信号——用户点击停止后不再执行删除
        if (signal?.aborted) {
          return failResult({ tool, target: path, category: 'rejected', err_code: null, message: '文件删除已被用户中止', summary })
        }
        // .zyflow 防线（2026-11-04 自检 Bug2）：删除 .zyflow = 删除整个工作流组
        //（板上节点+连线一并移除）。手动删除有确认弹窗，AI 删除必须同标准——
        // 首次拦截（列明将连带删除的节点数），用户同意后带 confirm: true 重发。
        // 与 A4（canvas_delete_node 含产物防线）同构
        if (path.toLowerCase().endsWith('.zyflow') && args.confirm !== true) {
          let wfCount = 0
          let hasOutput = false
          try {
            const { useBoardStore } = await import('@/store/useBoardStore')
            const st = useBoardStore.getState()
            wfCount = st.nodes.filter(
              (n) => n.type === 'wf' && (n.data as { srcFlow?: string }).srcFlow === path,
            ).length
            hasOutput = st.nodes.some((n) => {
              if (n.type !== 'wf' || (n.data as { srcFlow?: string }).srcFlow !== path) return false
              const d = n.data as Record<string, unknown>
              return d?.status === 'success' || (Array.isArray(d?.videoHistory) && (d.videoHistory as unknown[]).length > 0) || (Array.isArray(d?.imageOutputs) && (d.imageOutputs as unknown[]).length > 0)
            })
          } catch { /* 画板不可用（纯浏览器模式）——文件删除无连带影响，放行 */ }
          if (wfCount > 0) {
            return failResult({
              tool, target: path, category: 'conflict', err_code: 'E_DELETE_CONFIRM',
              message: `「${path}」是工作流组文件，删除将连带移除画板上该组的 ${wfCount} 个节点及连线${hasOutput ? '（含已有生成产物的节点）' : ''}。**必须先向用户确认**（自然语言转述），用户同意后带 confirm: true 重发本调用；用户不同意则不要删。板上无该组节点时无需确认`,
              summary,
            })
          }
        }
        await app.deleteFile(path, streamMode)
        // 画板联动：被删文件若在画板开着节点（含归档），一并移除——
        // 否则画板上留下指向不存在文件的节点（ProjectTree 手动删除同款 removeNodesByPath；
        // AI delete_file 此前漏接此链路，"AI 删除文件后画板节点还在"的根因）
        try {
          const { useBoardStore } = await import('@/store/useBoardStore')
          useBoardStore.getState().removeNodesByPath(path)
        } catch { /* 画板不可用时静默（纯浏览器模式） */ }
        // 记录 AI 文件变更（供编辑器 Diff 可视化；oldBase64 携带二进制快照，
        // revertFileChange 据此恢复——第六十三轮 P1 起 delete 类型可撤销）
        recordChange({
          path, type: 'delete', oldContent, newContent: '',
          ...(oldBase64 !== undefined ? { oldBase64 } : {}),
          timestamp: Date.now(), viewed: false,
        })
        const meta: ToolMeta = {
          tool, success: true, target: path, category: 'deleted',
          shown_chars: 0, shown_lines: 0, total: 1,
          has_more: false, next_offset: null, err_code: null,
        }
        // 对标 Trae：delete_file 成功后从 context 移除
        const files = { ...useAIStore.getState().conversationContext.files }
        delete files[path]
        useAIStore.setState({ conversationContext: { files } })
        // 对标 Trae 索引层：删除文件同步从检索索引移除
        removeFromIndex(path)
        return { tool, success: true, message: `文件已删除: ${path}`, summary, data: makeMetaLine(meta) }
      }

      case 'read_file': {
        if (!path) return failResult({
          tool, target: '', category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 path 参数', summary,
        })
        // 无项目降级：允许用 fallback cwd 读文件（画板模式对齐 Work/Code 旧行为）
        const readSlot = resolveSlot()
        if (!readSlot.project) return failResult({
          tool, target: path, category: 'not_supported', err_code: 'E_NO_PROJECT',
          message: '请先打开一个项目', summary,
        })

        // 图片扩展名：支持 base64 编码返回供 AI 视觉分析
        const imageExts = ['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp', '.svg']
        // 非图片二进制扩展名：仍然拒绝
        const binaryExts = [
          '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
          '.zip', '.gz', '.tar', '.rar', '.7z', '.bz2',
          '.exe', '.dll', '.so', '.dylib', '.bin', '.dat',
          '.mp3', '.mp4', '.avi', '.mov', '.wav', '.flv', '.mkv',
          '.ttf', '.otf', '.woff', '.woff2', '.eot',
          '.class', '.jar', '.pyc', '.pyo', '.wasm',
        ]
        const lowerPath = path.toLowerCase()
        const isImage = imageExts.some((ext) => lowerPath.endsWith(ext))
        const isBinary = binaryExts.some((ext) => lowerPath.endsWith(ext))
        if (isBinary) {
          // P0-3：错误信息直接引导正确工具——否则 AI 撞墙后会自由发挥
          // （实测用 PowerShell 读 xlsx、把 docx 当文本硬读）
          const isOffice = ['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx'].some((ext) => lowerPath.endsWith(ext))
          return failResult({
            tool, target: path, category: 'not_supported', err_code: 'E_BINARY_FILE',
            message: `${path} 是二进制文件，read_file 无法读取。` + (
              isOffice
                ? `请改用正确工具：读取内容用 parse_document（支持 .xlsx/.xls/.csv/.pdf/.docx/.pptx）；编辑/修改用 edit_document（支持 .xlsx/.docx/.pptx，修改已有文件禁止重建新文件）；旧格式 .doc/.xls/.ppt 先用 convert_document 转换。禁止用 run_command 或 PowerShell 读取办公文档。`
                : '该格式不支持读取。'
            ),
            summary,
            ext: { extension: lowerPath.slice(lowerPath.lastIndexOf('.')) },
          })
        }

        // 图片文件：返回 base64 编码供 AI 分析
        if (isImage) {
          try {
            // Work/Code 模式无项目降级：用 desktopAPI + fallback cwd 读图片
            let base64Data: { base64: string; mime: string; size: number }
            if (readSlot.project) {
              base64Data = await readSlot.project.readFileBase64(path)
            } else {
              const cwd = await useAppStore.getState().getEffectiveCwd()
              const desktopAPI = (window as unknown as {
                desktopAPI?: { readFileBase64: (root: string, rel: string) => Promise<{ base64: string; mime: string; size: number }> }
              }).desktopAPI
              if (!cwd || !desktopAPI) throw new Error('no fallback cwd')
              base64Data = await desktopAPI.readFileBase64(cwd, path)
            }
            const { base64, mime, size } = base64Data
            const meta: ToolMeta = {
              tool, success: true, target: path, category: 'read',
              shown_chars: base64.length, shown_lines: 1, total: 1,
              has_more: false, next_offset: null, err_code: null,
              ext: { image: true, mime, size },
            }
            const dataUrl = `data:${mime};base64,${base64}`
            return {
              tool, success: true,
              message: `图片已读取: ${path} (${size} bytes, ${mime})\n  - 已转换为 base64 格式，AI 可直接分析图片内容`,
              summary,
              data: makeMetaLine(meta) + '\n' + dataUrl,
            }
          } catch {
            return failResult({
              tool, target: path, category: 'not_found', err_code: 'E_FILE_NOT_FOUND',
              message: `图片文件读取失败: ${path}`, summary,
            })
          }
        }

        // P1-1 去重：读取前检查 conversationContext 缓存（全量读 + 续读均查）。
        // 全量读：已缓存（完整 + 未修改 + 未 stale）→ 不重读，直接回灌完整内容。
        // 续读（带 offset/limit）：缓存完整时从缓存切片返回对应行段，避免真读磁盘→
        //   截断→老化→再读的放大循环（方案1已消除 12000 截断根因，此为防御层）。
        //   仅缓存完整才命中；大文件部分读缓存是 partial → 不命中 → 走真读磁盘（正确）。
        {
          const off = argStr(args, 'offset') ? parseInt(argStr(args, 'offset')!, 10) : 0
          const lim = argStr(args, 'limit') ? parseInt(argStr(args, 'limit')!, 10) : 0
          const lineOff = Number.isFinite(off) ? Math.max(0, off) : 0
          const lineLim = Number.isFinite(lim) && lim > 0 ? lim : 0
          if (lineOff === 0 && lineLim === 0) {
            const cached = useAIStore.getState().getFileFromContext(path)
            if (cached && !cached.partial && !cached.modified && !cached.stale) {
              const cachedLines = cached.content.split(/\r?\n/).length
              const meta: ToolMeta = {
                tool, success: true, target: path, category: 'read',
                shown_chars: cached.content.length, shown_lines: cachedLines, total: cachedLines,
                has_more: false, next_offset: null, err_code: null,
                ext: { read_mode: 'cached', start_line: 0, end_line: cachedLines, total_chars: cached.content.length },
              }
              // 闭环A修复：去重命中时直接回灌 conversationContext 缓存的完整内容，
              // 而非指向"上方历史 tool_result"——上方历史可能已被压缩分支截断，
              // 直接回灌内容 = 内容确定可见，AI 无需再读。
              // 回灌闸已拆（2026-11-03 P0，调研报告 20261103_调研-上下文机制三重闸与竞品对标）：
              // 源码考古证实 Cline 占位符改写的是历史旧结果、第二次读取照常返回全文，
              // Roo 更是无任何拦截——"第2次起不给内容"是竞品没有的形态，且把机制
              // 甩给模型消化（AI 分心绕行 offset/limit）。恢复竞品哲学：工具层从不
              // 拒绝服务，重复读命中缓存回灌（零 I/O），token 成本由压缩层治理。
              // bumpFullReadCount 保留（缺页钉住信号：count≥2 自动钉进工作集，
              // ageToolResults 跳过该文件——热页承认是热页，不再是闸）。
              useAIStore.getState().bumpFullReadCount(path)
              const message = `文件已在上下文中（${cachedLines} 行），完整内容已重新注入下方（来自 context 缓存，零 I/O）。`
              return {
                tool, success: true,
                message,
                summary,
                data: makeMetaLine(meta) + '\n' + cached.content,
              }
            }
          } else {
            // 方案2：续读也查缓存（防御层）。
            // 缓存完整时从缓存切片，不真读磁盘；行号语义与真读分支一致（offset 0-based，
            // 行范围展示 1-based）。命中后不 updateFileInContext/indexFile（缓存已完整且已索引）。
            const cached = useAIStore.getState().getFileFromContext(path)
            if (cached && !cached.partial && !cached.modified && !cached.stale) {
              const allCachedLines = cached.content.split(/\r?\n/)
              const cachedTotal = allCachedLines.length
              const startLine = lineOff
              const count = lineLim > 0 ? lineLim : (cachedTotal - startLine)
              const endLine = Math.min(startLine + count, cachedTotal)
              const resultLines = allCachedLines.slice(startLine, endLine)
              const slicedContent = resultLines.join('\n')
              const hasMore = endLine < cachedTotal
              const meta: ToolMeta = {
                tool, success: true, target: path, category: 'read',
                shown_chars: slicedContent.length, shown_lines: endLine - startLine, total: cachedTotal,
                has_more: hasMore, next_offset: hasMore ? endLine : null, err_code: null,
                ext: { read_mode: 'cached_range', offset: startLine, limit: lineLim > 0 ? lineLim : null, start_line: startLine, end_line: endLine, total_chars: cached.content.length },
              }
              const lineRangeInfo = `读取行范围: ${startLine + 1}-${endLine} / 共 ${cachedTotal} 行（来自 context 缓存）`
              const charInfo = `字符数: ${slicedContent.length} / ${cached.content.length}`
              const tail = hasMore ? `，还有 ${cachedTotal - endLine} 行未返回` : `，已读到文件尾`
              const message = `文件内容已读取(缓存切片): ${path}（按行 offset=${startLine}，limit=${lineLim || '剩余全部'}）\n  - ${lineRangeInfo}\n  - ${charInfo}${tail}`
              return {
                tool, success: true,
                message,
                summary,
                data: makeMetaLine(meta) + '\n' + slicedContent,
              }
            }
            // 方案 A（区间级去重）：partial 缓存的已读行段也可命中——请求区间被 segments
            // 完全覆盖时从缓存切片回灌（零 I/O），治"前半读后半丢"乒乓循环的关键一环：
            // 老化截断历史消息后 AI 重读前半 → 命中缓存回灌 → 无需真读、无需重复注入。
            // 请求区间有洞（未读行）或 offset 已超文件尾 → 落真读（真读后区间合并进缓存，下次同区间即可命中）。
            if (cached && cached.partial && !cached.modified && !cached.stale && cached.segments && cached.segments.length > 0 && cached.totalLines && cached.totalLines > 0 && lineOff < cached.totalLines) {
              const segTotal = cached.totalLines
              const startLine = lineOff
              const endLine = lineLim > 0 ? Math.min(startLine + lineLim, segTotal) : segTotal
              if (endLine > startLine) {
                const resultLines = sliceFromSegments(cached.segments, startLine, endLine)
                if (resultLines) {
                  const slicedContent = resultLines.join('\n')
                  const hasMore = endLine < segTotal
                  const meta: ToolMeta = {
                    tool, success: true, target: path, category: 'read',
                    shown_chars: slicedContent.length, shown_lines: endLine - startLine, total: segTotal,
                    has_more: hasMore, next_offset: hasMore ? endLine : null, err_code: null,
                    ext: { read_mode: 'cached_range', offset: startLine, limit: lineLim > 0 ? lineLim : null, start_line: startLine, end_line: endLine, total_chars: undefined },
                  }
                  const lineRangeInfo = `读取行范围: ${startLine + 1}-${endLine} / 共 ${segTotal} 行（来自已读行段缓存，零 I/O）`
                  const tail = hasMore ? `，还有 ${segTotal - endLine} 行未返回` : `，已读到文件尾`
                  const message = `文件内容已读取(已读行段缓存切片): ${path}（按行 offset=${startLine}，limit=${lineLim || '剩余全部'}）\n  - ${lineRangeInfo}${tail}`
                  return {
                    tool, success: true,
                    message,
                    summary,
                    data: makeMetaLine(meta) + '\n' + slicedContent,
                  }
                }
              }
            }
          }
        }

        try {
          const fullContent = await app.readFile(path, streamMode)
          const totalLength = fullContent.length
          const allLines = fullContent.split(/\r?\n/)
          const totalLines = allLines.length

          const rawOffset = argStr(args, 'offset') ? parseInt(argStr(args, 'offset')!, 10) : 0
          const rawLimit = argStr(args, 'limit') ? parseInt(argStr(args, 'limit')!, 10) : 0
          const lineOffset = Math.max(0, Number.isFinite(rawOffset) ? rawOffset : 0)
          const lineLimit = rawLimit > 0 && Number.isFinite(rawLimit) ? rawLimit : 0

          let resultLines: string[]
          let startLine: number
          let endLine: number
          let hasMoreLines: boolean
          let usedLineMode: boolean

          if (lineOffset > 0 || lineLimit > 0) {
            usedLineMode = true
            startLine = lineOffset
            const count = lineLimit > 0 ? lineLimit : (totalLines - lineOffset)
            endLine = Math.min(startLine + count, totalLines)
            resultLines = allLines.slice(startLine, endLine)
            hasMoreLines = endLine < totalLines
          } else {
            usedLineMode = false
            const MAX_READ = 50000
            if (totalLength > MAX_READ) {
              let slice = fullContent.slice(0, MAX_READ)
              const lastNl = slice.lastIndexOf('\n')
              if (lastNl > 0 && lastNl >= MAX_READ - 4000) {
                slice = slice.slice(0, lastNl + 1)
              }
              const sliceLines = slice.split(/\r?\n/).length - (slice.endsWith('\n') ? 1 : 0)
              startLine = 0
              endLine = sliceLines
              hasMoreLines = endLine < totalLines
              resultLines = slice.split(/\r?\n/)
              if (slice.endsWith('\n')) resultLines.pop()
            } else {
              resultLines = allLines
              startLine = 0
              endLine = totalLines
              hasMoreLines = false
            }
          }

          const slicedContent = resultLines.join('\n')
          const hasMore = hasMoreLines
          const meta: ToolMeta = {
            tool,
            success: true,
            target: path,
            category: 'read',
            shown_chars: slicedContent.length,
            shown_lines: endLine - startLine,
            total: totalLines,
            has_more: hasMore,
            next_offset: hasMore ? endLine : null,
            err_code: null,
            ext: {
              read_mode: usedLineMode ? 'line_range' : (hasMore ? 'auto_truncated' : 'full'),
              offset: usedLineMode ? startLine : 0,
              limit: usedLineMode ? (lineLimit > 0 ? lineLimit : null) : null,
              start_line: startLine,
              end_line: endLine,
              total_chars: totalLength,
            },
          }
          const lineRangeInfo = `读取行范围: ${startLine + 1}-${endLine} / 共 ${totalLines} 行`
          const charInfo = `字符数: ${slicedContent.length} / ${totalLength}`
          let message
          if (usedLineMode) {
            const tail = hasMore ? `，还有 ${totalLines - endLine} 行未返回` : `，已读到文件尾`
            message = `文件内容已读取: ${path}（按行 offset=${startLine}，limit=${lineLimit || '剩余全部'}）\n  - ${lineRangeInfo}\n  - ${charInfo}${tail}`
          } else {
            const tail = hasMore ? `\n  - 文件较大，自动截断到前 ${endLine} 行 (${slicedContent.length}/${totalLength} 字符)` : ''
            message = `文件内容已读取: ${path} (全文件 ${totalLines} 行, ${totalLength} 字符)\n  - ${lineRangeInfo}\n  - ${charInfo}${tail}`
          }
          // 事实反馈层：由真实 totalLength 触发，每轮可见，覆盖所有全量读分支
          // 不放系统提示（覆盖有限、退化态会被忽略）；阈值 30000 = 小文件全量读无妨、中大文件引导走 search/分段
          const LARGE_FILE_THRESHOLD = 30000
          if (!usedLineMode && totalLength > LARGE_FILE_THRESHOLD) {
            message += '\n  - 提示: 如仅需查找特定配置项/符号，用 search_codebase 按关键字定位比逐段全量读更高效；如需通读全文，用 read_file 的 offset/limit 分段续读。'
          }
          // 大文件闸与区间闸已拆（2026-11-03 P0，调研报告 20261103_调研-上下文机制三重闸
          // 与竞品对标）：竞品工具层从不拒绝服务（Cline 第二次读照常返回全文、Roo 无任何
          // 拦截）；"不给内容+硬中断"治的是逐轮老化自己造出来的"重复读"症状，且把绕行
          // 成本转嫁给模型注意力。保留上方 >30K 的 search/分段**提示**（Roo 同款 2000 行
          // 截断提示，只提示不拦截）；重复读取正常返回内容，token 由压缩层治理。
          // 缺页钉住信号保留（count≥2 = 热页，ageToolResults 跳过该文件，非闸）。
          if (!usedLineMode && hasMore) {
            useAIStore.getState().bumpFullReadCount(path)
          }
          const dataWithMeta = slicedContent
            ? makeMetaLine(meta) + '\n' + slicedContent
            : makeMetaLine(meta)
          // 对标 Trae：把完整文件内容写入 conversationContext（独立于 messages 流）
          // 这样即使 messages 中 read_file 结果被老化压缩，AI 仍能从 context 看到完整内容
          // 方案 A（区间回写）：行段读（offset/limit/auto_truncated 截断）带 range 增量合并进
          // segments——治"前半读后半丢"乒乓死循环 + 修复双跳过 bug：
          // 旧逻辑续读到尾（hasMore=false && usedLineMode）时 hasMore/!usedLineMode 两个条件
          // 都不满足 → 永不回写 → 缓存永远停留旧 partial；区间模型下任何行段读都回写，
          // 并集无缝覆盖 [0, totalLines) 时自动升级为完整缓存（AI 无需再读）
          if (usedLineMode) {
            useAIStore.getState().updateFileInContext(path, slicedContent, { partial: true, cachedLines: endLine, range: { start: startLine, end: endLine, totalLines } })
          } else if (hasMore) {
            useAIStore.getState().updateFileInContext(path, slicedContent, { partial: true, cachedLines: endLine, range: { start: 0, end: endLine, totalLines } })
          } else {
            useAIStore.getState().updateFileInContext(path, fullContent)
          }
          // 对标 Trae 索引层：read_file 触发增量建索引（用完整内容，即便本次只返回切片）
          // 这样后续 search_codebase 可走索内 BM25 排序，零 I/O 命中已读文件
          indexFile(path, fullContent)
          return { tool, success: true, message, summary, data: dataWithMeta }
        } catch (e) {
          const errMsg = (e as Error)?.message ?? String(e)
          // 路径超界（E_PATHS_FORMAT）：AI 传了绝对路径/跨盘符路径/.. 逃逸路径。
          // 返回明确的修正指引——附 rootPath + 正确路径示例，引导 AI 用相对路径重试。
          // 对标 Trae：结构化错误 + 明确修正指引，而非吞掉返回空内容让 AI 盲猜。
          if (errMsg.includes('E_PATHS_FORMAT')) {
            const root = useAppStore.getState().project?.rootPath ?? '（未知）'
            const activeTab = useAppStore.getState().activeTab
            const example = activeTab || 'src/index.ts'
            return failResult({
              tool, target: path, category: 'invalid_path', err_code: 'E_PATHS_FORMAT',
              message: `路径超出项目根目录: ${path}\n项目根: ${root}\n请使用相对项目根的路径（不含项目名前缀、不含绝对路径、不含 .. 逃逸）。\n正确示例: "${example}"\n若需查找文件，用 search_files 按文件名搜索，或查系统上下文「文件清单」反查完整相对路径。`,
              summary,
            })
          }
          // NOT_FOUND 附带纠错信息（消灭盲猜循环）：在内存文件树按 basename 反查相似文件，
          // 给出完整相对路径一步纠正；树为空/无相似时兜底提示用 list_directory 或文件清单
          const similar = findSimilarFiles(path, app.tree as { name: string; path: string; kind: string; children?: unknown[] } | null)
          let notFoundMsg: string
          if (similar.length > 0) {
            notFoundMsg = `文件不存在: ${path}\n找到相似文件（read_file 直接用以下完整路径）:\n${similar.map((s) => `- ${s}`).join('\n')}`
          } else {
            notFoundMsg = `文件不存在: ${path}\n未找到相似文件。注意：\n- 若是路径猜错：查系统上下文「文件清单」反查完整路径，或用 search_files 按文件名搜索\n- 若用户提到的文件确实不存在：向用户报告缺失（可能是旧会话产物已清理），禁止用 create_file 创建同名空文件来"修复"读取失败——那会污染工作区且读到的是假内容`
          }
          return failResult({
            tool, target: path, category: 'not_found', err_code: 'E_FILE_NOT_FOUND',
            message: notFoundMsg, summary,
          })
        }
      }

      case 'diff_files': {
        // 比对型任务专用通道（复盘三修复 #4）：工具层确定性 LCS diff，
        // 全文不进模型上下文——治"逐字比对"类任务的老化死锁（比对两边
        // 都会被老化删除，模型永远凑不齐完整两侧）。支持 .zyctx 存档路径
        // （用户长粘贴原文落盘处）与项目相对路径同通道读取。
        const pathA = argStr(args, 'path_a') ?? ''
        const pathB = argStr(args, 'path_b') ?? ''
        if (!pathA || !pathB) return failResult({
          tool, target: `${pathA} ↔ ${pathB}`, category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: 'diff_files 需要 path_a 和 path_b 参数', summary,
        })
        const diffSlot = resolveSlot()
        if (!diffSlot.project) return failResult({
          tool, target: pathA, category: 'not_supported', err_code: 'E_NO_PROJECT',
          message: '请先打开一个项目', summary,
        })
        // 读两文件（.zyctx 相对路径与普通项目文件同通道；超出根目录的绝对路径会被 E_PATHS_FORMAT 拒绝）
        let contentA: string
        let contentB: string
        try {
          ;[contentA, contentB] = await Promise.all([
            diffSlot.project.readFile(pathA),
            diffSlot.project.readFile(pathB),
          ])
        } catch (e) {
          const errMsg = (e as Error)?.message ?? String(e)
          const missing = errMsg.includes(pathA) ? pathA : pathB
          const similar = findSimilarFiles(missing, app.tree as { name: string; path: string; kind: string; children?: unknown[] } | null)
          return failResult({
            tool, target: missing, category: 'not_found', err_code: 'E_FILE_NOT_FOUND',
            message: `文件读取失败: ${missing}${similar.length ? `\n找到相似文件:\n${similar.map((s) => `- ${s}`).join('\n')}` : '\n若为 .zyctx 存档路径，请从「完整原文已存档」标记中逐字复制路径'}`,
            summary,
          })
        }
        const maxBlocks = Math.max(1, parseInt(argStr(args, 'max_diff_blocks') ?? '20', 10) || 20)
        const diff = formatUnifiedDiff(contentA, contentB, `${pathA} → ${pathB}`)
        const linesA = contentA.split(/\r?\n/).length
        const linesB = contentB.split(/\r?\n/).length
        const identical = contentA === contentB
        // 统计差异行数（diff 输出中 +/- 开头，排除 +++/--- 头）
        const diffBodyLines = diff.split('\n').filter((l) => (/^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l)))
        const added = diffBodyLines.filter((l) => l.startsWith('+')).length
        const removed = diffBodyLines.filter((l) => l.startsWith('-')).length
        let message: string
        let data: string
        if (identical) {
          message = `比对完成: ${pathA} 与 ${pathB} 内容完全一致（${linesA} 行，${contentA.length} 字符）`
          data = makeMetaLine({
            tool, success: true, target: `${pathA} ↔ ${pathB}`, category: 'diff',
            shown_chars: 0, shown_lines: 0, total: linesA,
            has_more: false, next_offset: null, err_code: null,
            ext: { identical: true, added: 0, removed: 0, lines_a: linesA, lines_b: linesB },
          })
        } else {
          // 超大 diff 截断（防 diff 本身变成新的大结果）：超过块数上限保留统计
          const diffLines = diff.split('\n')
          const blockHeads = diffLines.map((l, i) => (/^@@/.test(l) ? i : -1)).filter((i) => i >= 0)
          const truncatedBlocks = Math.max(0, blockHeads.length - maxBlocks)
          let shownDiff = diff
          if (truncatedBlocks > 0 && blockHeads[maxBlocks] !== undefined) {
            shownDiff = diffLines.slice(0, blockHeads[maxBlocks]).join('\n') + `\n...（另有 ${truncatedBlocks} 个差异块未展示，总计 +${added}/-${removed} 行）`
          }
          message = `比对完成: ${pathA} 与 ${pathB} 不一致（+${added} 行 / -${removed} 行差异，A ${linesA} 行 ↔ B ${linesB} 行）`
          data = makeMetaLine({
            tool, success: true, target: `${pathA} ↔ ${pathB}`, category: 'diff',
            shown_chars: shownDiff.length, shown_lines: shownDiff.split('\n').length, total: linesA,
            has_more: truncatedBlocks > 0, next_offset: null, err_code: null,
            ext: { identical: false, added, removed, lines_a: linesA, lines_b: linesB, blocks_shown: Math.min(blockHeads.length, maxBlocks), blocks_total: blockHeads.length },
          }) + '\n' + shownDiff
        }
        return { tool, success: true, message, summary: message.slice(0, 120), data }
      }

      case 'list_directory': {
        // 同路径重复检测：第2次起不给树只给提示
        // 70万token回测发现：list_directory 被调 8+ 次每次返回整树 ≈ 7.6万 token
        // 系统提示已写"禁止递归遍历整个目录树"但退化态 AI 忽略——物理特征补强
        const dirKey = (argStr(args, 'path') ?? '__root__')
        const listCount = useAIStore.getState().bumpListDirCount(dirKey)
        if (listCount >= 2) {
          const repeatMeta: ToolMeta = {
            tool, success: true, target: dirKey === '__root__' ? '<root>' : dirKey, category: 'listed',
            shown_chars: 0, shown_lines: 0, total: 0,
            has_more: false, next_offset: null, err_code: null,
          }
          return {
            tool, success: true,
            message: `[事实] 你已列出${dirKey === '__root__' ? '项目根目录' : `目录 ${dirKey}`} ${listCount} 次。完整目录树已在系统上下文「文件清单」中给出，首次列出时也已注入工具结果。重复列出只会消耗 token 而不会获得新信息。如需查看具体文件内容，请用 read_file；如需搜索代码，请用 search_codebase("关键字") 按关键字定位。`,
            summary,
            data: makeMetaLine(repeatMeta),
          }
        }
        const listSlot = resolveSlot()
        let tree = listSlot.project ? useAppStore.getState().modeProjects.canvas.tree : app.tree
        // 无项目降级：用 fallback cwd + desktopAPI.readTree 临时扫描
        if (!tree) {
          const cwd = await useAppStore.getState().getFallbackCwd()
          if (cwd) {
            const desktopAPI = (window as unknown as {
              desktopAPI?: { readTree: (root: string) => Promise<{ tree: typeof tree; isGit: boolean }> }
            }).desktopAPI
            if (desktopAPI) {
              try {
                const res = await desktopAPI.readTree(cwd)
                tree = res.tree
              } catch {
                // 扫描失败，tree 保持 null，下面会走 E_NO_PROJECT
              }
            }
          }
        }
        if (!tree) return failResult({
          tool, target: '', category: 'not_supported', err_code: 'E_NO_PROJECT',
          message: '未打开项目，没有可列出的目录结构。', summary,
        })
        const result = serializeTreeNode(tree, 0)
        const lines = result.split(/\r?\n/).length
        const meta: ToolMeta = {
          tool, success: true, target: tree.name ?? '<root>', category: 'listed',
          shown_chars: result.length, shown_lines: lines, total: lines,
          has_more: false, next_offset: null, err_code: null,
        }
        return {
          tool, success: true,
          message: `目录内容已列出（${lines} 行，${result.length} 字符）`,
          summary,
          data: makeMetaLine(meta) + '\n' + result,
        }
      }

      case 'search_codebase': {
        // 代码库内容搜索（对标 Trae 索引/语义检索层）：
        // 先定位符号/关键字所在的文件与行号，再 read_file 精读，避免盲读。
        // 混合检索：① 已读文件走 BM25 + 符号索引（零 I/O）② 未读文件回退批量扫描
        _searchCodebaseUsed = true
        const query = (argStr(args, 'query') ?? '').trim()
        if (!query) return failResult({
          tool, target: '', category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 query 参数', summary,
        })

        const tree = await resolveTree()
        if (!tree) return failResult({
          tool, target: '', category: 'not_supported', err_code: 'E_NO_PROJECT',
          message: '未打开项目，无法搜索。', summary,
        })

        // 收集所有文件路径，排除依赖/构建产物目录
        const allFiles = getAllFilePaths(tree)
        const projectFiles = allFiles.filter((p) =>
          !/(^|[/\\])(node_modules|dist|build|out|\.git|\.next|target|vendor|\.cache)([/\\]|$)/i.test(p),
        )
        const indexedSet = new Set(getIndexedPaths())
        // 索外文件：项目文件中尚未建索引的部分（回退扫描范围）
        const unindexed = projectFiles.filter((p) => !indexedSet.has(p))
        // 范围集合：自愈过滤，确保索引中跨项目/跨会话的陈旧条目不会产生命中
        const projectFilesSet = new Set(projectFiles)

        const MAX_RESULTS = 30
        const { hits, stats } = await searchCodebaseViaIndex(query, {
          maxResults: MAX_RESULTS,
          maxBruteForceFiles: 300,
          bruteForceBatch: 20,
          getUnindexedFiles: () => unindexed,
          isInScope: (p) => projectFilesSet.has(p),
          readUnindexedFile: async (p) => {
            try {
              return await app.readFile(p, streamMode)
            } catch {
              return null
            }
          },
        })

        const meta: ToolMeta = {
          tool, success: true, target: query, category: 'listed',
          shown_chars: 0, shown_lines: hits.length, total: hits.length,
          has_more: false, next_offset: null, err_code: null,
          ext: {
            indexed_files: indexedSet.size,
            indexed_scanned: stats.indexedScanned,
            bruteforce_scanned: stats.bruteForceScanned,
            total_project_files: projectFiles.length,
          },
        }
        const body = hits.length === 0
          ? `未找到匹配 "${query}" 的内容（索引 ${indexedSet.size} 文件 + 扫描 ${stats.bruteForceScanned} 个未索引文件）`
          : hits.map((h) => {
              const tag = h.source === 'index' && h.score > 0 ? ` [score ${h.score.toFixed(2)}]` : ''
              return `${h.path}:${h.line}: ${h.text}${tag}`
            }).join('\n')
        return {
          tool, success: true,
          message: `搜索 "${query}"：${hits.length} 处匹配（索引命中 ${hits.filter((h) => h.source === 'index').length}，回退扫描 ${hits.filter((h) => h.source === 'bruteforce').length}；索引 ${indexedSet.size} 文件 / 项目共 ${projectFiles.length} 文件）`,
          summary,
          data: makeMetaLine(meta) + '\n' + body,
        }
      }

      case 'search_files': {
        // 文件名搜索：按文件名（而非内容）定位文件。
        // 与 search_codebase（按内容）互补：知道文件名/扩展名但不知道位置时用此工具。
        // 支持通配符（* / ?）和模糊匹配；排除 node_modules/dist 等构建产物
        const query = (argStr(args, 'query') ?? '').trim()
        if (!query) return failResult({
          tool, target: '', category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 query 参数', summary,
        })

        const tree = await resolveTree()
        if (!tree) return failResult({
          tool, target: query, category: 'not_supported', err_code: 'E_NO_PROJECT',
          message: '未打开项目，无法搜索文件。', summary,
        })

        const allFiles = getAllFilePaths(tree)
        // 排除依赖/构建产物目录
        const files = allFiles.filter((p) =>
          !/(^|[/\\])(node_modules|dist|build|out|\.git|\.next|target|vendor|\.cache)([/\\]|$)/i.test(p),
        )

        // 构建匹配正则：支持通配符 * / ?，否则按子串匹配（大小写不敏感）
        // 例如 "useAIStore"、"*.test.ts"、"Button*.tsx"
        let regex: RegExp
        const hasWildcard = /[*?]/.test(query)
        if (hasWildcard) {
          // 通配符转正则：* → .*，? → . ，其余字符转义
          const pattern = query
            .replace(/[.+^${}()|[\]\\]/g, '\\$&')
            .replace(/\*/g, '.*')
            .replace(/\?/g, '.')
          regex = new RegExp(`(^|[/\\\\])${pattern}$`, 'i')
        } else {
          // 无通配符：按文件名/路径子串匹配
          regex = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
        }

        const MAX_RESULTS = 50
        const results: string[] = []
        for (const p of files) {
          // 取文件名部分做匹配（路径也匹配，便于按目录查找）
          const fileName = p.split(/[/\\]/).pop() ?? p
          if (hasWildcard ? regex.test(fileName) : regex.test(p)) {
            results.push(p)
            if (results.length >= MAX_RESULTS) break
          }
        }

        const meta: ToolMeta = {
          tool, success: true, target: query, category: 'listed',
          shown_chars: 0, shown_lines: results.length, total: results.length,
          has_more: false, next_offset: null, err_code: null,
          ext: {
            match_mode: hasWildcard ? 'wildcard' : 'substring',
            searched_files: files.length,
            excluded_dirs: true,
          },
        }
        const body = results.length === 0
          ? `未找到匹配 "${query}" 的文件（在 ${files.length} 个文件中搜索）`
          : results.map((p) => p).join('\n')
        return {
          tool, success: true,
          message: `文件名搜索 "${query}"：${results.length} 个匹配（搜索 ${files.length} 个文件）`,
          summary,
          data: makeMetaLine(meta) + '\n' + body,
        }
      }

      case 'research': {
        // 探索隔离（对标 Trae Subagent 独立上下文窗口）：
        // 在隔离子上下文中批量执行只读探索（search_codebase 检索 + read_file 精读 + 符号提取），
        // 仅向主流返回压缩摘要（关键 file:line + 符号概览 + 相关片段），
        // 避免多次 read_file/search_codebase 的完整结果逐条污染主上下文。
        // 子工具的完整结果不进消息流——只有这一条摘要进主流。
        const goal = (argStr(args, 'goal') ?? '').trim()
        const query = (argStr(args, 'query') ?? '').trim()
        const fileHintsRaw = args.files ?? args.file ?? ''
        const fileHints = Array.isArray(fileHintsRaw)
          ? fileHintsRaw.map((s) => String(s).trim()).filter(Boolean)
          : String(fileHintsRaw).split(/[\s,;\n]+/).map((s) => s.trim()).filter(Boolean)
        const maxFiles = Math.min(parseInt(argStr(args, 'max_files') ?? '5', 10) || 5, 10)

        if (!goal && !query && fileHints.length === 0) return failResult({
          tool, target: '', category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 goal/query/files 参数（至少提供一个）', summary,
        })

        const tree = app.tree
        if (!tree) return failResult({
          tool, target: goal || query, category: 'not_supported', err_code: 'E_NO_PROJECT',
          message: '未打开项目，无法探索。', summary,
        })

        // ---- 1. 收集候选文件（显式指定 + search_codebase 检索补充）----
        const candidates: string[] = []
        const seenFiles = new Set<string>()
        for (const f of fileHints) {
          if (!seenFiles.has(f)) { seenFiles.add(f); candidates.push(f) }
        }

        if (query) {
          const allFiles = app.getProjectFiles()
          const projectFiles = allFiles.filter((p) =>
            !/(^|[/\\])(node_modules|dist|build|out|\.git|\.next|target|vendor|\.cache)([/\\]|$)/i.test(p),
          )
          const indexedSet = new Set(getIndexedPaths())
          const unindexed = projectFiles.filter((p) => !indexedSet.has(p))
          const projectFilesSet = new Set(projectFiles)
          const { hits } = await searchCodebaseViaIndex(query, {
            maxResults: 20,
            maxBruteForceFiles: 200,
            bruteForceBatch: 20,
            getUnindexedFiles: () => unindexed,
            isInScope: (p) => projectFilesSet.has(p),
            readUnindexedFile: async (p) => {
              try { return await app.readFile(p, streamMode) } catch { return null }
            },
          })
          for (const h of hits) {
            if (!seenFiles.has(h.path)) { seenFiles.add(h.path); candidates.push(h.path) }
          }
        }

        if (candidates.length === 0) {
          const meta: ToolMeta = {
            tool, success: true, target: goal || query, category: 'read',
            shown_chars: 0, shown_lines: 0, total: 0,
            has_more: false, next_offset: null, err_code: null,
            ext: { files_explored: 0, search_query: query || null },
          }
          return {
            tool, success: true,
            message: `探索完成：未找到相关文件${query ? `（查询 "${query}"）` : ''}`,
            summary,
            data: makeMetaLine(meta) + '\n未找到相关文件。请尝试不同的查询词或提供具体文件路径。',
          }
        }

        // ---- 2. 逐文件读取 + 符号提取 + 相关片段截取（隔离执行，不进主流）----
        const toExplore = candidates.slice(0, maxFiles)
        const queryTerms = query ? query.toLowerCase().split(/\s+/).filter((t: string) => t.length >= 2) : []
        const goalTerms = goal ? goal.toLowerCase().split(/\s+/).filter((t: string) => t.length >= 2) : []
        const allTerms = [...new Set([...queryTerms, ...goalTerms])]

        const fileSummaries: string[] = []
        let totalSymbols = 0
        let totalSnippets = 0

        for (const filePath of toExplore) {
          let content: string
          try {
            content = await app.readFile(filePath, streamMode)
          } catch {
            fileSummaries.push(`### ${filePath}\n(读取失败，跳过)`)
            continue
          }
          if (!content) {
            fileSummaries.push(`### ${filePath}\n(空文件或不存在)`)
            continue
          }

          // 增量建索引（副作用：后续 search_codebase 可零 I/O 命中此文件）
          indexFile(filePath, content)

          const lines = content.split(/\r?\n/)
          const symbols = extractSymbols(content, filePath)
          totalSymbols += symbols.length

          // 找相关行（与查询/目标词匹配），截取 ±2 行上下文片段（最多 3 个，去重叠）
          const SNIPPET_CTX = 2
          const MAX_SNIPPETS = 3
          const snippets: string[] = []
          const usedLines = new Set<number>()
          for (let i = 0; i < lines.length && snippets.length < MAX_SNIPPETS; i++) {
            const ll = lines[i].toLowerCase()
            if (allTerms.length === 0 || !allTerms.some((t) => ll.includes(t))) continue
            const start = Math.max(0, i - SNIPPET_CTX)
            const end = Math.min(lines.length - 1, i + SNIPPET_CTX)
            // 跳过与已截取片段重叠的行
            let overlap = false
            for (let k = start; k <= end; k++) { if (usedLines.has(k)) { overlap = true; break } }
            if (overlap) continue
            for (let k = start; k <= end; k++) usedLines.add(k)
            const snippet = lines.slice(start, end + 1)
              .map((l, idx) => `  L${start + idx + 1}: ${l}`)
              .join('\n')
            snippets.push(snippet)
            totalSnippets++
          }

          const symStr = symbols.length > 0
            ? symbols.slice(0, 15).map((s) => `  - ${s.kind} ${s.name} (L${s.line})`).join('\n')
            : '  (无可识别符号)'
          const snippetStr = snippets.length > 0
            ? snippets.map((s, i) => `[片段 ${i + 1}]\n${s}`).join('\n\n')
            : (allTerms.length > 0 ? '(无匹配片段)' : '(未提供查询词，跳过片段截取)')

          fileSummaries.push(
            `### ${filePath}\n${lines.length} 行 | ${symbols.length} 符号\n\n**符号:**\n${symStr}\n\n**相关片段:**\n${snippetStr}`,
          )
        }

        // ---- 3. 返回压缩摘要（仅此一条进主流，子工具结果全部隔离）----
        const meta: ToolMeta = {
          tool, success: true, target: goal || query, category: 'read',
          shown_chars: 0, shown_lines: fileSummaries.length, total: toExplore.length,
          has_more: candidates.length > toExplore.length, next_offset: null, err_code: null,
          ext: {
            files_explored: toExplore.length,
            files_candidates: candidates.length,
            symbols_extracted: totalSymbols,
            snippets_shown: totalSnippets,
            search_query: query || null,
          },
        }
        const header = `## 探索摘要${goal ? `：${goal}` : ''}\n\n探索了 ${toExplore.length} 个文件${candidates.length > toExplore.length ? `（共 ${candidates.length} 个候选，已截断到 ${maxFiles}）` : ''}，提取 ${totalSymbols} 个符号，截取 ${totalSnippets} 个相关片段。完整文件内容未注入主上下文——如需精读某文件特定行段，用 read_file(path, offset, limit) 按需读取。`
        const body = fileSummaries.join('\n\n---\n\n')
        return {
          tool, success: true,
          message: `探索完成：${toExplore.length} 文件 / ${totalSymbols} 符号 / ${totalSnippets} 片段（隔离执行，子工具结果未进主流）`,
          summary,
          data: makeMetaLine(meta) + '\n' + header + '\n\n' + body,
        }
      }
default:
      return failResult({ tool, target: path, category: 'not_supported', err_code: 'E_UNKNOWN_TOOL', message: `未知工具: ${tool}`, summary })
  }
}
