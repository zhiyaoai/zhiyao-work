/**
 * 联网与办公组（后台「联网与办公」分组，9 个工具）——第六十二轮 B 批自 lib/tools.ts 原样迁移
 * web_search / parse_document / generate_chart（后端 /api/client/tools/* 转发）+
 * create_mindmap / create_ppt / create_docx / create_excel / edit_document / convert_document
 * （本地生成：docx/xlsx/pptxgenjs 等重依赖均为 case 内动态 import，不进初始 bundle）
 */

import { useAppStore } from '@/store/useAppStore'
import { useAIStore } from '@/store/useAIStore'
import { useAuthStore } from '@/store/useAuthStore'
import { API_BASE_URL } from '@/config/app'
import type { MindNode } from '@/lib/xmind'
import { argStr, debugLog, failResult, makeMetaLine, stripAnsiCodes, type ToolCtx, type ToolMeta, type ToolResult } from '@/lib/tools/shared'
import { TIMEOUTS } from '@/lib/constants'
import { renderChartDataURL } from '@/lib/tools/chartRenderer'
import { parseDocumentBase64 } from '@/lib/tools/docParser'
import { editDocumentBase64 } from '@/lib/tools/docEditor'

export const OFFICE_TOOLS = [
  'web_search',
  'parse_document',
  'generate_chart',
  'create_mindmap',
  'create_ppt',
  'create_docx',
  'create_excel',
  'edit_document',
  'convert_document',
] as const

/** 联网与办公组统一 handler：ctx 解构还原 executeOneInner 前言局部变量，case 体原样迁移 */
export async function officeHandler(ctx: ToolCtx): Promise<ToolResult> {
  const { tool, args, app, path, summary, t, streamMode, signal, recordChange, resolveSlot, resolveTree } = ctx
  switch (tool) {

      case 'create_mindmap': {
        if (!path) return failResult({
          tool, target: '', category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 path 参数', summary,
        })
        if (!path.toLowerCase().endsWith('.xmind')) {
          return failResult({
            tool, target: path, category: 'invalid_path', err_code: null,
            message: 'create_mindmap 的 path 必须以 .xmind 结尾', summary,
          })
        }
        const outline = typeof args.outline === 'string' ? args.outline : ''
        const rawNodes = Array.isArray(args.nodes) ? args.nodes : null
        if (!outline.trim() && !rawNodes) {
          return failResult({
            tool, target: path, category: 'missing_arg', err_code: 'E_MISSING_ARG',
            message: '缺少 outline（markdown 大纲）或 nodes（层级数组）参数，两者提供其一', summary,
          })
        }

        // 文件已存在校验（与 create_ppt 对称：拒绝覆盖）
        const slotMm = resolveSlot()
        const slotMmProject = slotMm.project
        if (slotMmProject?.rootPath) {
          const desktopAPI = (window as unknown as {
            desktopAPI?: { exists: (root: string, p: string) => Promise<boolean> }
          }).desktopAPI
          if (desktopAPI) {
            const diskExists = await desktopAPI.exists(slotMmProject.rootPath, path)
            if (diskExists) {
              return failResult({
                tool, target: path, category: 'duplicate', err_code: 'E_FILE_EXISTS',
                message: `文件 ${path} 已存在，create_mindmap 拒绝覆盖。`, summary,
              })
            }
          }
        }

        if (signal?.aborted) {
          return failResult({ tool, target: path, category: 'rejected', err_code: null, message: '思维导图创建已被用户中止', summary })
        }

        let base64: string
        let nodeCount = 0
        let treeDepth = 0
        try {
          // 动态导入（jszip 随包加载，避免增加初始 bundle 体积；MindNode 类型见文件顶部 import type）
          const { parseOutlineMarkdown, nodesToTree, buildXmindBase64, countTree, MINDMAP_MAX_NODES } = await import('@/lib/xmind')
          const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim().slice(0, 100) : '思维导图'
          let tree: MindNode | null = null
          if (outline.trim()) tree = parseOutlineMarkdown(outline, title)
          if (!tree && rawNodes) tree = nodesToTree(rawNodes, title)
          if (!tree || (!tree.children && !tree.text)) {
            return failResult({
              tool, target: path, category: 'invalid_path', err_code: null,
              message: '大纲解析后为空：outline 需包含 # 标题或 - 列表项；nodes 需为 [{text, children}] 层级数组', summary,
            })
          }
          const stats = countTree(tree)
          nodeCount = stats.count
          treeDepth = stats.depth
          if (nodeCount > MINDMAP_MAX_NODES) {
            return failResult({
              tool, target: path, category: 'invalid_path', err_code: null,
              message: `节点数 ${nodeCount} 超过上限 ${MINDMAP_MAX_NODES}，请精简大纲后重试`, summary,
            })
          }
          base64 = await buildXmindBase64(tree)
        } catch (e) {
          return failResult({
            tool, target: path, category: 'error', err_code: 'E_UNKNOWN',
            message: `思维导图生成失败: ${e instanceof Error ? e.message : String(e)}`, summary,
          })
        }

        await app.createBinaryFile(path, base64, streamMode)

        const meta: ToolMeta = {
          tool, success: true, target: path, category: 'created',
          shown_chars: outline.length, shown_lines: nodeCount, total: nodeCount,
          has_more: false, next_offset: null, err_code: null,
          ext: { nodes: nodeCount, depth: treeDepth, bytes: Math.floor(base64.length * 0.75) },
        }

        // P0（第六十三轮）：登记 AI 自建文件（create_* 全系拒绝覆盖已有文件，产物必为纯新建）
        useAIStore.getState().markAiCreated(path)
        return {
          tool, success: true,
          message: `思维导图已创建: ${path} (${nodeCount} 节点 · ${treeDepth} 层)`,
          summary,
          data: makeMetaLine(meta),
        }
      }

      case 'create_ppt': {
        if (!path) return failResult({
          tool, target: '', category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 path 参数', summary,
        })
        if (!path.toLowerCase().endsWith('.pptx')) {
          return failResult({
            tool, target: path, category: 'invalid_path', err_code: null,
            message: 'create_ppt 的 path 必须以 .pptx 结尾', summary,
          })
        }
        const rawSlides = args.slides
        if (!Array.isArray(rawSlides) || rawSlides.length === 0) {
          return failResult({
            tool, target: path, category: 'missing_arg', err_code: 'E_MISSING_ARG',
            message: '缺少 slides 参数（至少 1 张幻灯片）', summary,
          })
        }

        // 文件已存在校验（与 create_file 对称：拒绝覆盖）
        const slotPpt = resolveSlot()
        const slotProject = slotPpt.project
        if (slotProject?.rootPath) {
          const desktopAPI = (window as unknown as {
            desktopAPI?: { exists: (root: string, p: string) => Promise<boolean> }
          }).desktopAPI
          if (desktopAPI) {
            const diskExists = await desktopAPI.exists(slotProject.rootPath, path)
            if (diskExists) {
              return failResult({
                tool, target: path, category: 'duplicate', err_code: 'E_FILE_EXISTS',
                message: `文件 ${path} 已存在，create_ppt 拒绝覆盖。`, summary,
              })
            }
          }
        }

        if (signal?.aborted) {
          return failResult({ tool, target: path, category: 'rejected', err_code: null, message: 'PPT 创建已被用户中止', summary })
        }

        let base64: string
        try {
          // 动态导入 pptxgenjs（仅在调用时加载，避免增加初始 bundle 体积）
          const { default: pptxgen } = await import('pptxgenjs')
          const pptx = new pptxgen()
          pptx.layout = 'LAYOUT_WIDE'

          // 主题系统：5 种预设 + 自定义色板（hex 不带 #）。非法预设名直接报错引导模型自纠
          const PPT_THEMES: Record<string, { primary: string; accent: string; bg: string; text: string }> = {
            corporate: { primary: '1F4E79', accent: '2E75B6', bg: 'FFFFFF', text: '333333' },
            tech: { primary: '0F3B4C', accent: '18A999', bg: 'FFFFFF', text: '2B2B2B' },
            elegant: { primary: '5B4A3F', accent: 'C0A062', bg: 'FAF8F5', text: '3D3D3D' },
            vibrant: { primary: '5B2E91', accent: 'E94F8A', bg: 'FFFFFF', text: '333333' },
            minimal: { primary: '1A1A1A', accent: '8A8A8A', bg: 'FFFFFF', text: '333333' },
          }
          const themeArg = args.theme as string | { primary?: string; accent?: string; bg?: string; text?: string } | undefined
          const presetTheme = typeof themeArg === 'string' ? PPT_THEMES[String(themeArg).toLowerCase()] : undefined
          if (typeof themeArg === 'string' && themeArg && !presetTheme) {
            return failResult({
              tool, target: path, category: 'invalid_path', err_code: null,
              message: `未知主题 "${themeArg}"。可用预设: ${Object.keys(PPT_THEMES).join('/')}，或传对象 {primary, accent, bg, text} 自定义（hex 不带 #）`, summary,
            })
          }
          const theme = presetTheme ?? {
            primary: String((themeArg as { primary?: string })?.primary ?? '1F4E79'),
            accent: String((themeArg as { accent?: string })?.accent ?? '2E75B6'),
            bg: String((themeArg as { bg?: string })?.bg ?? 'FFFFFF'),
            text: String((themeArg as { text?: string })?.text ?? '333333'),
          }
          const FONT = 'Microsoft YaHei'
          const PANEL_BG = theme.bg.toUpperCase() === 'FFFFFF' ? 'F5F6F8' : 'FFFFFF'
          // 汇报元信息：封面/结尾页显示（作者｜日期｜单位），日期缺省取当天
          const rawMeta = args.meta as { author?: string; date?: string; company?: string } | undefined
          const metaLine = [
            rawMeta?.author ? `汇报人：${rawMeta.author}` : '',
            rawMeta?.date ?? new Date().toISOString().slice(0, 10),
            rawMeta?.company ?? '',
          ].filter(Boolean).join(' ｜ ')

          for (let i = 0; i < rawSlides.length; i++) {
            const sl = rawSlides[i] as {
              title?: string
              subtitle?: string
              layout?: string
              bullets?: (string | { text: string; level?: number })[]
              columns?: { left_title?: string; left: string[]; right_title?: string; right: string[] }
              table?: { headers?: string[]; rows: string[][] }
              quote?: { text: string; author?: string }
              image?: { data_url: string; x?: number; y?: number; w?: number; h?: number }
              notes?: string
            }
            const slide = pptx.addSlide()
            slide.background = { color: theme.bg }

            const title = sl.title ?? `第 ${i + 1} 页`
            const rawBullets = Array.isArray(sl.bullets) ? sl.bullets : []
            // 布局路由：显式指定优先，否则按内容字段自动推断（无内容则封面——兼容旧调用）
            const layout = String(sl.layout ?? (
              sl.table ? 'table' : sl.columns ? 'two_column' : sl.quote ? 'quote'
                : rawBullets.length > 0 || sl.image ? 'bullets' : 'cover'
            )).toLowerCase()
            const toBulletRuns = (items: (string | { text: string; level?: number })[], mainSize: number, subColor: string) =>
              items.map((b) => {
                const item = typeof b === 'string' ? { text: b, level: 0 } : { text: b.text ?? '', level: b.level ?? 0 }
                const lv = Math.min(Math.max(item.level, 0), 2)
                return {
                  text: item.text,
                  options: {
                    bullet: lv > 0 ? { characterCode: '2013' } : true,
                    indentLevel: lv,
                    breakLine: true,
                    fontSize: lv > 0 ? mainSize - 2 : mainSize,
                    color: lv > 0 ? subColor : theme.text,
                  },
                }
              })

            if (layout === 'cover' || layout === 'closing') {
              // 封面/结尾页：全屏主色 + 居中大标题 + accent 装饰条 + 汇报元信息
              slide.background = { color: theme.primary }
              slide.addShape('rect', { x: 5.67, y: 2.02, w: 2, h: 0.06, fill: { color: theme.accent } })
              slide.addText(title, {
                x: 0.8, y: 2.3, w: 11.73, h: 1.6,
                fontSize: 40, bold: true, color: 'FFFFFF', align: 'center', fontFace: FONT,
              })
              if (sl.subtitle) {
                slide.addText(sl.subtitle, {
                  x: 1.5, y: 4.05, w: 10.33, h: 0.8,
                  fontSize: 18, color: 'D8DCE3', align: 'center', fontFace: FONT,
                })
              }
              if (metaLine) {
                slide.addText(metaLine, {
                  x: 1.5, y: 5.0, w: 10.33, h: 0.6,
                  fontSize: 14, color: 'C8CCD4', align: 'center', fontFace: FONT,
                })
              }
            } else if (layout === 'agenda') {
              // 目录页：左栏主色块大标题 + 右栏编号条目（bullets 作目录项）
              slide.addShape('rect', { x: 0, y: 0, w: 13.33, h: 0.12, fill: { color: theme.accent } })
              slide.addShape('rect', { x: 0.7, y: 1.8, w: 3.2, h: 3.9, fill: { color: theme.primary } })
              slide.addText(title || '目录', {
                x: 0.7, y: 3.0, w: 3.2, h: 1.0,
                fontSize: 34, bold: true, color: 'FFFFFF', align: 'center', fontFace: FONT,
              })
              slide.addText('CONTENTS', {
                x: 0.7, y: 4.05, w: 3.2, h: 0.5,
                fontSize: 12, color: theme.accent, align: 'center', fontFace: 'Georgia',
              })
              const agendaItems = rawBullets.map((b) => (typeof b === 'string' ? b : b.text))
              if (agendaItems.length > 0) {
                slide.addText(agendaItems.map((t, k) => ({
                  text: `${String(k + 1).padStart(2, '0')}   ${t}`,
                  options: { breakLine: true, fontSize: 17, color: theme.text },
                })), {
                  x: 5.0, y: 1.9, w: 7.6, h: 4.6,
                  lineSpacingMultiple: 1.8, fontFace: FONT, valign: 'middle',
                })
              }
            } else if (layout === 'section') {
              // 章节过渡页：左侧 1/3 主色块 + 页码 + 右侧标题
              slide.addShape('rect', { x: 0, y: 0, w: 4.5, h: 7.5, fill: { color: theme.primary } })
              slide.addText(String(i + 1).padStart(2, '0'), {
                x: 0.6, y: 2.55, w: 3.3, h: 1.2,
                fontSize: 44, bold: true, color: theme.accent, fontFace: 'Georgia',
              })
              slide.addText(title, {
                x: 5.1, y: 3.0, w: 7.4, h: 1.5,
                fontSize: 32, bold: true, color: theme.primary, fontFace: FONT,
              })
            } else if (layout === 'two_column') {
              // 双栏对比页：两张浅底圆角卡片
              slide.addShape('rect', { x: 0, y: 0, w: 13.33, h: 0.12, fill: { color: theme.accent } })
              slide.addText(title, { x: 0.7, y: 0.35, w: 12, h: 0.9, fontSize: 28, bold: true, color: theme.primary, fontFace: FONT })
              const colDefs = [
                { heading: sl.columns?.left_title ?? '', items: Array.isArray(sl.columns?.left) ? sl.columns!.left : [], x: 0.7 },
                { heading: sl.columns?.right_title ?? '', items: Array.isArray(sl.columns?.right) ? sl.columns!.right : [], x: 6.85 },
              ]
              for (const col of colDefs) {
                slide.addShape('roundRect', {
                  x: col.x, y: 1.5, w: 5.78, h: 5.4, rectRadius: 0.08,
                  fill: { color: PANEL_BG }, line: { color: 'E0E0E0', width: 0.75 },
                })
                if (col.heading) {
                  slide.addText(col.heading, { x: col.x + 0.35, y: 1.75, w: 5.1, h: 0.6, fontSize: 18, bold: true, color: theme.accent, fontFace: FONT })
                }
                if (col.items.length > 0) {
                  slide.addText(toBulletRuns(col.items, 15, '777777'), {
                    x: col.x + 0.35, y: col.heading ? 2.45 : 1.8, w: 5.1, h: 4.3,
                    lineSpacingMultiple: 1.35, fontFace: FONT,
                  })
                }
              }
            } else if (layout === 'table') {
              // 数据表格页：主色表头 + 隔行斑马纹
              slide.addShape('rect', { x: 0, y: 0, w: 13.33, h: 0.12, fill: { color: theme.accent } })
              slide.addText(title, { x: 0.7, y: 0.35, w: 12, h: 0.9, fontSize: 28, bold: true, color: theme.primary, fontFace: FONT })
              const headers = Array.isArray(sl.table?.headers) ? sl.table!.headers.map(String) : []
              const bodyRows = Array.isArray(sl.table?.rows) ? sl.table!.rows.map((r) => (Array.isArray(r) ? r.map(String) : [String(r)])) : []
              const tableRows: { text: string; options: Record<string, unknown> }[][] = []
              if (headers.length > 0) {
                tableRows.push(headers.map((h) => ({ text: h, options: { fill: { color: theme.primary }, color: 'FFFFFF', bold: true, fontSize: 14 } })))
              }
              bodyRows.forEach((r, ri) => {
                tableRows.push(r.map((c) => ({ text: c, options: { fill: { color: ri % 2 === 1 ? 'F2F4F7' : theme.bg }, color: theme.text, fontSize: 13 } })))
              })
              if (tableRows.length > 0) {
                const colCount = Math.max(headers.length, ...bodyRows.map((r) => r.length), 1)
                slide.addTable(tableRows, {
                  x: 0.7, y: 1.6, w: 11.93,
                  colW: Array.from({ length: colCount }, () => +(11.93 / colCount).toFixed(2)),
                  border: { pt: 0.5, color: 'D9D9D9' }, fontFace: FONT, valign: 'middle', rowH: 0.42, autoPage: false,
                })
              }
            } else if (layout === 'quote') {
              // 引言页：大引号 + 斜体引文 + 出处
              slide.addText('❝', { x: 0.9, y: 1.1, w: 1.6, h: 1.6, fontSize: 72, color: theme.accent, fontFace: 'Georgia' })
              slide.addText(sl.quote?.text ?? title, {
                x: 1.6, y: 2.3, w: 10.1, h: 2.9,
                fontSize: 24, italic: true, color: theme.primary, align: 'center', lineSpacingMultiple: 1.4, fontFace: FONT,
              })
              if (sl.quote?.author) {
                slide.addText(`—— ${sl.quote.author}`, { x: 1.6, y: 5.35, w: 10.1, h: 0.7, fontSize: 16, color: '808080', align: 'center', fontFace: FONT })
              }
            } else {
              // bullets 布局（默认内容页）：accent 顶条 + 主色标题 + 要点（支持 2 级缩进与右侧配图）
              slide.addShape('rect', { x: 0, y: 0, w: 13.33, h: 0.12, fill: { color: theme.accent } })
              slide.addText(title, { x: 0.7, y: 0.35, w: 12, h: 0.9, fontSize: 28, bold: true, color: theme.primary, fontFace: FONT })
              const hasImage = typeof sl.image?.data_url === 'string' && sl.image.data_url.startsWith('data:image/')
              if (rawBullets.length > 0) {
                slide.addText(toBulletRuns(rawBullets, 18, '666666'), {
                  x: 0.9, y: 1.6, w: hasImage ? 6.3 : 11.6, h: 5.3,
                  lineSpacingMultiple: 1.4, fontFace: FONT,
                })
              }
              if (hasImage) {
                const im = sl.image!
                slide.addImage({ data: im.data_url, x: im.x ?? 7.5, y: im.y ?? 1.7, w: im.w ?? 5.2, h: im.h ?? 4.6 })
              }
            }

            if (sl.notes) {
              slide.addNotes(sl.notes)
            }
          }

          base64 = await pptx.write({ outputType: 'base64' }) as string
        } catch (e) {
          return failResult({
            tool, target: path, category: 'error', err_code: 'E_UNKNOWN',
            message: `PPT 生成失败: ${e instanceof Error ? e.message : String(e)}`, summary,
          })
        }

        await app.createBinaryFile(path, base64, streamMode)

        const meta: ToolMeta = {
          tool, success: true, target: path, category: 'created',
          shown_chars: base64.length, shown_lines: rawSlides.length, total: rawSlides.length,
          has_more: false, next_offset: null, err_code: null,
          ext: { slides: rawSlides.length, bytes: Math.floor(base64.length * 0.75) },
        }

        // P0（第六十三轮）：登记 AI 自建文件（create_* 全系拒绝覆盖已有文件，产物必为纯新建）
        useAIStore.getState().markAiCreated(path)
        return {
          tool, success: true,
          message: `PowerPoint 已创建: ${path} (${rawSlides.length} 张幻灯片)`,
          summary,
          data: makeMetaLine(meta),
        }
      }

      case 'create_docx': {
        if (!path) return failResult({
          tool, target: '', category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 path 参数', summary,
        })
        if (!path.toLowerCase().endsWith('.docx')) {
          return failResult({
            tool, target: path, category: 'invalid_path', err_code: null,
            message: 'create_docx 的 path 必须以 .docx 结尾', summary,
          })
        }
        const rawSections = args.sections
        const hasTemplate = typeof args.template === 'string' && args.template.trim()
        // 空骨架放行：只传 path（无 sections/template）→ 创建空文档骨架，AI 随后 append_blocks 分批填充。
        // 之前此处直接拒绝导致 AI 顽固重试同一调用 5 次触发死循环跳出（实测：create_docx:{path} 连续 5 次）
        const isSkeleton = !hasTemplate && (!Array.isArray(rawSections) || rawSections.length === 0)
        let tplName = ''
        let tplLabel = ''

        const slotDocx = resolveSlot()
        const slotProjectDocx = slotDocx.project
        if (slotProjectDocx?.rootPath) {
          const desktopAPI = (window as unknown as {
            desktopAPI?: { exists: (root: string, p: string) => Promise<boolean> }
          }).desktopAPI
          if (desktopAPI) {
            const diskExists = await desktopAPI.exists(slotProjectDocx.rootPath, path)
            t.step('已存在检查', { root: slotProjectDocx.rootPath, path, diskExists })
            if (diskExists) {
              // P0-3：错误信息直接引导 edit_document——否则 AI 会换名另存新文件（report_v2.docx），
              // 用户看到的是"重新创建"而非"在原文档中修改"（验收 Q4d 根因）
              return failResult({
                tool, target: path, category: 'duplicate', err_code: 'E_FILE_EXISTS',
                message: `文件 ${path} 已存在，create_docx 拒绝覆盖。修改已有文档请改用 edit_document：追加内容 append_blocks（长文档分批主通道）/ 锚点插入 insert_blocks / 替换文本 replace_text / 删段 delete_paragraph / 改样式 set_style。仅当用户明确要求另存新文件时才换新路径 create_docx。`, summary,
              })
            }
          }
        }

        if (signal?.aborted) {
          return failResult({ tool, target: path, category: 'rejected', err_code: null, message: 'Word 创建已被用户中止', summary })
        }

        let docxBase64: string
        try {
          const { Document, Paragraph, TextRun, HeadingLevel, Packer, Table, TableRow, TableCell, WidthType, AlignmentType, Header, Footer, PageNumber, PageBreak } = await import('docx')
          const alignMap: Record<string, (typeof AlignmentType)[keyof typeof AlignmentType]> = {
            left: AlignmentType.LEFT,
            center: AlignmentType.CENTER,
            right: AlignmentType.RIGHT,
            justify: AlignmentType.JUSTIFIED,
          }
          const headingLevels = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3, HeadingLevel.HEADING_4]

          // ===== P1-B 论文模板系统 =====
          // 中文字体族与字号（docx size 单位为半磅：三号=32 小四=24 五号=21 小五=18 二号=44 一号=52 小三=30 四号=28）
          const F_SONG = { ascii: 'Times New Roman', eastAsia: 'SimSun' }
          const F_HEI = { ascii: 'Times New Roman', eastAsia: 'SimHei' }
          const F_KAI = { ascii: 'Times New Roman', eastAsia: 'KaiTi' }
          type PaperMeta = {
            title?: string; school?: string; authors?: string; affiliation?: string;
            abstract?: string; keywords?: string; abstract_en?: string; keywords_en?: string;
            college?: string; major?: string; name?: string; student_id?: string;
            supervisor?: string; date?: string;
          }
          const pCenter = (text: string, font: { ascii: string; eastAsia: string }, size: number, opts: { bold?: boolean; before?: number; after?: number } = {}) =>
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { before: opts.before ?? 0, after: opts.after ?? 0 },
              children: [new TextRun({ text, font, size, bold: opts.bold })],
            })
          const pBreak = () => new Paragraph({ children: [new PageBreak()] })
          // 学位论文封面信息行：标签（黑体）+ 值（宋体带下划线）
          const coverLine = (label: string, value: string) =>
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { before: 120, after: 120 },
              children: [
                new TextRun({ text: `${label}：`, font: F_HEI, size: 30 }),
                new TextRun({ text: value, font: F_SONG, size: 30, underline: {} }),
              ],
            })
          // 学位论文前置页：封面 → 中文摘要 → Abstract → 目录（各自分页）
          const thesisFront = (paper: PaperMeta, docType: string): import('docx').Paragraph[] => {
            const out: import('docx').Paragraph[] = []
            out.push(pCenter(paper.school || 'XX大学', F_SONG, 52, { bold: true, before: 600 }))
            out.push(pCenter(docType, F_HEI, 44, { before: 240, after: 240 }))
            out.push(pCenter(paper.title || '', F_HEI, 36, { before: 360, after: 480 }))
            if (paper.college) out.push(coverLine('学院（系）', paper.college))
            if (paper.major) out.push(coverLine('专业', paper.major))
            if (paper.name) out.push(coverLine('姓名', paper.name))
            if (paper.student_id) out.push(coverLine('学号', paper.student_id))
            if (paper.supervisor) out.push(coverLine('指导教师', paper.supervisor))
            if (paper.date) out.push(coverLine('完成日期', paper.date))
            out.push(pBreak())
            // 中文摘要页
            out.push(pCenter('摘  要', F_HEI, 32, { after: 240 }))
            if (paper.abstract) out.push(new Paragraph({
              indent: { firstLine: 480 },
              spacing: { line: 360, lineRule: 'auto' },
              children: [new TextRun({ text: paper.abstract, font: F_SONG, size: 24 })],
            }))
            out.push(new Paragraph({
              spacing: { before: 240 },
              children: [
                new TextRun({ text: '关键词：', font: F_HEI, size: 24, bold: true }),
                new TextRun({ text: Array.isArray(paper.keywords) ? (paper.keywords as string[]).join('；') : String(paper.keywords ?? ''), font: F_SONG, size: 24 }),
              ],
            }))
            out.push(pBreak())
            // 英文摘要页
            out.push(pCenter('Abstract', { ascii: 'Times New Roman', eastAsia: 'Times New Roman' }, 32, { after: 240 }))
            if (paper.abstract_en) out.push(new Paragraph({
              indent: { firstLine: 480 },
              spacing: { line: 360, lineRule: 'auto' },
              children: [new TextRun({ text: paper.abstract_en, font: { ascii: 'Times New Roman', eastAsia: 'Times New Roman' }, size: 24 })],
            }))
            out.push(new Paragraph({
              spacing: { before: 240 },
              children: [
                new TextRun({ text: 'Keywords: ', font: { ascii: 'Times New Roman', eastAsia: 'Times New Roman' }, size: 24, bold: true }),
                new TextRun({ text: String(paper.keywords_en ?? ''), font: { ascii: 'Times New Roman', eastAsia: 'Times New Roman' }, size: 24 }),
              ],
            }))
            out.push(pBreak())
            // 目录页（Word 打开后引用→目录可自动生成，此处给标题占位）
            out.push(pCenter('目  录', F_HEI, 32, { after: 240 }))
            out.push(new Paragraph({ children: [new TextRun({ text: '（正文完成后：引用 → 目录 → 自动目录，即可生成）', font: F_KAI, size: 21, color: '808080' })] }))
            out.push(pBreak())
            return out
          }
          // 开题报告骨架章节
          const proposalSkeleton = (): import('docx').Paragraph[] => {
            const heads = ['一、选题背景与意义', '二、国内外研究现状', '三、研究内容与目标', '四、研究方法与技术路线', '五、进度安排', '六、参考文献']
            return heads.map((h) => new Paragraph({ text: h, heading: HeadingLevel.HEADING_1 }))
          }
          const PAPER_TEMPLATES: Record<string, {
            label: string
            bodyFont: { ascii: string; eastAsia: string }
            bodySize: number
            bodyLine: number
            bodyFirstLine: number
            front: (paper: PaperMeta) => import('docx').Paragraph[]
            skeleton?: () => import('docx').Paragraph[]
          }> = {
            journal_cnki: {
              label: '知网期刊论文',
              bodyFont: F_SONG, bodySize: 21, bodyLine: 240, bodyFirstLine: 420,
              front: (paper) => {
                const out: import('docx').Paragraph[] = []
                out.push(pCenter(paper.title || '', F_HEI, 44, { after: 120 }))
                if (paper.authors) out.push(pCenter(paper.authors, F_KAI, 24))
                if (paper.affiliation) out.push(pCenter(paper.affiliation, F_SONG, 18))
                if (paper.abstract) out.push(new Paragraph({
                  spacing: { before: 240 },
                  children: [
                    new TextRun({ text: '摘  要：', font: F_HEI, size: 21 }),
                    new TextRun({ text: paper.abstract, font: F_KAI, size: 21 }),
                  ],
                }))
                if (paper.keywords) out.push(new Paragraph({
                  spacing: { before: 120 },
                  children: [
                    new TextRun({ text: '关键词：', font: F_HEI, size: 21 }),
                    new TextRun({ text: Array.isArray(paper.keywords) ? (paper.keywords as string[]).join('；') : String(paper.keywords), font: F_KAI, size: 21 }),
                  ],
                }))
                return out
              },
            },
            thesis_bachelor: {
              label: '本科毕业论文（设计）',
              bodyFont: F_SONG, bodySize: 24, bodyLine: 360, bodyFirstLine: 480,
              front: (paper) => thesisFront(paper, '本科毕业论文（设计）'),
            },
            thesis_master: {
              label: '硕博学位论文',
              bodyFont: F_SONG, bodySize: 24, bodyLine: 360, bodyFirstLine: 480,
              front: (paper) => thesisFront(paper, '硕士学位论文'),
            },
            thesis_proposal: {
              label: '开题报告',
              bodyFont: F_SONG, bodySize: 24, bodyLine: 360, bodyFirstLine: 480,
              front: (paper) => thesisFront(paper, '开题报告'),
              skeleton: proposalSkeleton,
            },
          }
          tplName = typeof args.template === 'string' ? args.template.trim() : ''
          if (tplName && !PAPER_TEMPLATES[tplName]) {
            return failResult({
              tool, target: path, category: 'missing_arg', err_code: 'E_MISSING_ARG',
              message: `未知论文模板 ${tplName}，可选：${Object.entries(PAPER_TEMPLATES).map(([k, v]) => `${k}（${v.label}）`).join(' / ')}`, summary,
            })
          }
          const tpl = tplName ? PAPER_TEMPLATES[tplName] : null
          tplLabel = tpl?.label ?? ''
          const paper = (tpl ? (args.paper ?? {}) : {}) as PaperMeta
          if (tpl && !paper.title) {
            return failResult({
              tool, target: path, category: 'missing_arg', err_code: 'E_MISSING_ARG',
              message: '使用论文模板时 paper.title（论文题目）必填', summary,
            })
          }
          const children: (import('docx').Paragraph | import('docx').Table)[] = []
          const secs = (Array.isArray(rawSections) ? rawSections : []) as Array<{
            heading?: string
            heading_level?: number
            paragraph?: string
            runs?: { text?: string; bold?: boolean; italic?: boolean; underline?: boolean; strike?: boolean; color?: string }[]
            bullets?: string[]
            table?: { headers?: string[]; rows?: string[][]; banded?: boolean }
            alignment?: string
          }>
          // 模板样式：正文段落统一字体/字号/行距/首行缩进（仅 tpl 时生效）
          const bodyPara = (runs: import('docx').TextRun[], alignment?: (typeof AlignmentType)[keyof typeof AlignmentType]) =>
            new Paragraph({
              children: runs,
              alignment,
              ...(tpl ? {
                spacing: { line: tpl.bodyLine, lineRule: 'auto' as const },
                indent: { firstLine: tpl.bodyFirstLine },
              } : {}),
            })
          for (let i = 0; i < secs.length; i++) {
            const sec = secs[i]
            const alignment = sec.alignment && alignMap[sec.alignment] ? alignMap[sec.alignment] : undefined
            if (sec.heading) {
              const lvl = Math.min(Math.max(Number(sec.heading_level) || 1, 1), 4)
              children.push(new Paragraph({ text: sec.heading, heading: headingLevels[lvl - 1] }))
            }
            // 富文本段（runs）优先于纯文本段（paragraph），两者可共存于不同 section
            if (Array.isArray(sec.runs) && sec.runs.length > 0) {
              children.push(bodyPara(sec.runs.map((r) => new TextRun({
                text: r.text ?? '',
                bold: r.bold,
                italics: r.italic,
                strike: r.strike,
                underline: r.underline ? {} : undefined,
                color: r.color ? String(r.color).replace('#', '').toUpperCase() : undefined,
                font: tpl?.bodyFont,
                size: tpl?.bodySize,
              })), alignment))
            } else if (sec.paragraph) {
              children.push(bodyPara([new TextRun({ text: sec.paragraph, font: tpl?.bodyFont, size: tpl?.bodySize })], alignment))
            }
            if (Array.isArray(sec.bullets)) {
              for (const b of sec.bullets) {
                children.push(new Paragraph({
                  children: [new TextRun({ text: b, font: tpl?.bodyFont, size: tpl?.bodySize })],
                  bullet: { level: 0 },
                }))
              }
            }
            // 表格：主色表头（白字加粗）+ 可选隔行斑马纹
            if (sec.table && Array.isArray(sec.table.rows) && sec.table.rows.length > 0) {
              const mkCell = (text: string, opts: { bold?: boolean; fill?: string; color?: string } = {}) =>
                new TableCell({
                  children: [new Paragraph({ children: [new TextRun({ text, bold: opts.bold, color: opts.color })] })],
                  shading: opts.fill ? { fill: opts.fill, type: 'clear', color: 'auto' } : undefined,
                })
              const tRows: import('docx').TableRow[] = []
              if (Array.isArray(sec.table.headers) && sec.table.headers.length > 0) {
                tRows.push(new TableRow({
                  tableHeader: true,
                  children: sec.table.headers.map((h) => mkCell(String(h), { bold: true, fill: '2E5B8F', color: 'FFFFFF' })),
                }))
              }
              sec.table.rows.forEach((r, ri) => {
                const cells = Array.isArray(r) ? r : [r]
                tRows.push(new TableRow({
                  children: cells.map((c) => mkCell(String(c), sec.table!.banded !== false && ri % 2 === 1 ? { fill: 'F2F2F2' } : {})),
                }))
              })
              children.push(new Table({ rows: tRows, width: { size: 100, type: WidthType.PERCENTAGE } }))
              children.push(new Paragraph({ text: '' }))
            }
          }
          // ===== 组装：模板前置页（封面/摘要/目录）→ 骨架章节 → 正文 sections =====
          const finalChildren: (import('docx').Paragraph | import('docx').Table)[] = [
            ...(tpl ? tpl.front(paper) : []),
            ...(tpl?.skeleton ? tpl.skeleton() : []),
            ...children,
          ]
          // 空骨架兜底：无模板无 sections 时 section.children 为空数组，塞一个空段落保证文档结构合法
          if (finalChildren.length === 0) {
            finalChildren.push(new Paragraph({ text: '' }))
          }
          // 文档级选项：页眉/页脚/页码/标题（模板模式页码默认开启）
          const docOpt = (args.doc_options ?? {}) as { header_text?: string; footer_text?: string; page_numbers?: boolean; title?: string }
          const sectionConf: Record<string, unknown> = { children: finalChildren }
          if (docOpt.header_text) {
            sectionConf.headers = {
              default: new Header({
                children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: docOpt.header_text, color: '808080', size: 18 })] })],
              }),
            }
          }
          if (docOpt.footer_text || docOpt.page_numbers || tpl) {
            const footerChildren: import('docx').Paragraph[] = []
            if (docOpt.footer_text) {
              footerChildren.push(new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: docOpt.footer_text, color: '808080', size: 18 })] }))
            }
            footerChildren.push(new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ children: [PageNumber.CURRENT], color: '808080', size: 18 })] }))
            sectionConf.footers = { default: new Footer({ children: footerChildren }) }
          }
          // 模板 Heading 样式覆盖：期刊（H1 黑体四号居中）与学位论文（H1 黑体三号居中）规格不同
          const isJournalTpl = tplName === 'journal_cnki'
          const tplHeadingStyles = tpl ? [
            { id: 'Heading1', name: 'Heading 1', basedOn: 'Normal', next: 'Normal', quickFormat: true,
              run: { font: F_HEI, size: isJournalTpl ? 28 : 32, bold: true },
              paragraph: { spacing: { before: 240, after: 120 }, alignment: AlignmentType.CENTER } },
            { id: 'Heading2', name: 'Heading 2', basedOn: 'Normal', next: 'Normal', quickFormat: true,
              run: { font: F_HEI, size: isJournalTpl ? 21 : 28, bold: true },
              paragraph: { spacing: { before: 120, after: 60 } } },
            { id: 'Heading3', name: 'Heading 3', basedOn: 'Normal', next: 'Normal', quickFormat: true,
              run: { font: F_HEI, size: isJournalTpl ? 21 : 24, bold: true },
              paragraph: { spacing: { before: 120, after: 60 } } },
            { id: 'Heading4', name: 'Heading 4', basedOn: 'Normal', next: 'Normal', quickFormat: true,
              run: { font: F_HEI, size: 21, bold: true },
              paragraph: { spacing: { before: 60, after: 60 } } },
          ] : undefined
          const doc = new Document({
            title: docOpt.title ?? paper.title,
            ...(tpl ? {
              styles: {
                default: {
                  document: {
                    run: { font: tpl.bodyFont, size: tpl.bodySize },
                    paragraph: { spacing: { line: tpl.bodyLine, lineRule: 'auto' } },
                  },
                },
                paragraphStyles: tplHeadingStyles,
              },
            } : {}),
            sections: [sectionConf as import('docx').ISectionOptions],
          })
          const blob = await Packer.toBlob(doc)
          docxBase64 = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () => {
              const result = reader.result as string
              resolve(result.split(',')[1])
            }
            reader.onerror = reject
            reader.readAsDataURL(blob)
          })
        } catch (e) {
          return failResult({
            tool, target: path, category: 'error', err_code: 'E_UNKNOWN',
            message: `Word 文档生成失败: ${e instanceof Error ? e.message : String(e)}`, summary,
          })
        }

        t.step('docx 生成完成', { sections: Array.isArray(rawSections) ? rawSections.length : 0, base64Len: docxBase64.length })
        await app.createBinaryFile(path, docxBase64, streamMode)
        t.step('写盘完成（createBinaryFile）', { path, mode: streamMode })

        const secCount = Array.isArray(rawSections) ? rawSections.length : 0
        const docxMeta: ToolMeta = {
          tool, success: true, target: path, category: 'created',
          shown_chars: docxBase64.length, shown_lines: secCount, total: secCount,
          has_more: false, next_offset: null, err_code: null,
          ext: { sections: secCount, bytes: Math.floor(docxBase64.length * 0.75), ...(tplLabel ? { template: tplName, template_label: tplLabel } : {}) },
        }

        // P0（第六十三轮）：登记 AI 自建文件（create_* 全系拒绝覆盖已有文件，产物必为纯新建）
        useAIStore.getState().markAiCreated(path)
        return {
          tool, success: true,
          message: isSkeleton
            ? `Word 空文档骨架已创建: ${path}。⚠ 文档当前为空——必须立即用 edit_document 的 append_blocks 分批填充正文（块协议：heading/paragraph/bullets/table，每次≤200 块），不要重复调用 create_docx`
            : tplLabel
              ? `Word 文档已创建: ${path}（${tplLabel}模板，${secCount} 段正文）——长正文可继续用 edit_document append_blocks 分批追加`
              : `Word 文档已创建: ${path} (${secCount} 段)`,
          summary,
          data: makeMetaLine(docxMeta),
        }
      }

      case 'create_excel': {
        if (!path) return failResult({
          tool, target: '', category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 path 参数', summary,
        })
        if (!path.toLowerCase().endsWith('.xlsx')) {
          return failResult({
            tool, target: path, category: 'invalid_path', err_code: null,
            message: 'create_excel 的 path 必须以 .xlsx 结尾', summary,
          })
        }
        const rawSheets = args.sheets
        if (!Array.isArray(rawSheets) || rawSheets.length === 0) {
          return failResult({
            tool, target: path, category: 'missing_arg', err_code: 'E_MISSING_ARG',
            message: '缺少 sheets 参数（至少 1 个工作表）', summary,
          })
        }

        const slotXls = resolveSlot()
        const slotProjectXls = slotXls.project
        if (slotProjectXls?.rootPath) {
          const desktopAPI = (window as unknown as {
            desktopAPI?: { exists: (root: string, p: string) => Promise<boolean> }
          }).desktopAPI
          if (desktopAPI) {
            const diskExists = await desktopAPI.exists(slotProjectXls.rootPath, path)
            if (diskExists) {
              return failResult({
                tool, target: path, category: 'duplicate', err_code: 'E_FILE_EXISTS',
                message: `文件 ${path} 已存在，create_excel 拒绝覆盖。`, summary,
              })
            }
          }
        }

        if (signal?.aborted) {
          return failResult({ tool, target: path, category: 'rejected', err_code: null, message: 'Excel 创建已被用户中止', summary })
        }

        let xlsBase64: string
        try {
          const XLSX = await import('xlsx')
          const wb = XLSX.utils.book_new()
          for (let i = 0; i < rawSheets.length; i++) {
            const sh = rawSheets[i] as {
              name?: string
              rows?: unknown[][]
              header_row?: boolean
              column_widths?: number[]
              number_formats?: Record<string, string>
              merge_cells?: string[]
            }
            const name = sh.name || `Sheet${i + 1}`
            const rows = Array.isArray(sh.rows) ? sh.rows : []
            const ws = XLSX.utils.aoa_to_sheet(rows as unknown[][])
            const range = ws['!ref'] ? XLSX.utils.decode_range(ws['!ref'] as string) : null
            // 公式支持：单元格字符串以 = 开头自动转为公式（aoa_to_sheet 不做此转换）
            if (range) {
              for (let r = range.s.r; r <= range.e.r; r++) {
                for (let c = range.s.c; c <= range.e.c; c++) {
                  const addr = XLSX.utils.encode_cell({ r, c })
                  const cell = ws[addr] as { t?: string; v?: unknown; f?: string } | undefined
                  if (cell && cell.t === 's' && typeof cell.v === 'string' && cell.v.startsWith('=')) {
                    cell.f = cell.v
                    cell.v = 0
                    cell.t = 'n'
                  }
                }
              }
            }
            const getStyle = (addr: string): Record<string, unknown> => {
              const cell = ws[addr] as Record<string, unknown> | undefined
              if (!cell) return {}
              if (!cell.s || typeof cell.s !== 'object') cell.s = {}
              return cell.s as Record<string, unknown>
            }
            // 表头行样式：加粗 + 浅灰蓝底
            if (sh.header_row && range && range.e.r >= range.s.r) {
              for (let c = range.s.c; c <= range.e.c; c++) {
                const addr = XLSX.utils.encode_cell({ r: range.s.r, c })
                const s = getStyle(addr)
                s.font = { ...((s.font as object) ?? {}), bold: true }
                s.fill = { patternType: 'solid', fgColor: { rgb: 'EEF2F7' } }
              }
            }
            if (Array.isArray(sh.column_widths) && sh.column_widths.length > 0) {
              ws['!cols'] = sh.column_widths.map((w) => ({ wch: Number(w) || 10 }))
            }
            if (sh.number_formats && typeof sh.number_formats === 'object') {
              for (const [addr, fmt] of Object.entries(sh.number_formats)) {
                if (typeof fmt !== 'string') continue
                const s = getStyle(addr)
                if (Object.keys(s).length > 0 || ws[addr]) s.numFmt = fmt
              }
            }
            if (Array.isArray(sh.merge_cells) && sh.merge_cells.length > 0) {
              const merges = sh.merge_cells
                .map((r) => { try { return XLSX.utils.decode_range(String(r)) } catch { return null } })
                .filter((x): x is import('xlsx').Range => !!x)
              if (merges.length > 0) ws['!merges'] = merges
            }
            XLSX.utils.book_append_sheet(wb, ws, name)
          }
          xlsBase64 = XLSX.write(wb, { type: 'base64', bookType: 'xlsx', cellStyles: true }) as string
        } catch (e) {
          return failResult({
            tool, target: path, category: 'error', err_code: 'E_UNKNOWN',
            message: `Excel 表格生成失败: ${e instanceof Error ? e.message : String(e)}`, summary,
          })
        }

        await app.createBinaryFile(path, xlsBase64, streamMode)

        const xlsMeta: ToolMeta = {
          tool, success: true, target: path, category: 'created',
          shown_chars: xlsBase64.length, shown_lines: rawSheets.length, total: rawSheets.length,
          has_more: false, next_offset: null, err_code: null,
          ext: { sheets: rawSheets.length, bytes: Math.floor(xlsBase64.length * 0.75) },
        }

        // P0（第六十三轮）：登记 AI 自建文件（create_* 全系拒绝覆盖已有文件，产物必为纯新建）
        useAIStore.getState().markAiCreated(path)
        return {
          tool, success: true,
          message: `Excel 表格已创建: ${path} (${rawSheets.length} 个工作表)`,
          summary,
          data: makeMetaLine(xlsMeta),
        }
      }

      case 'web_search': {
        const query = argStr(args, 'query') ?? ''
        if (!query) return failResult({
          tool, target: '', category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 query 参数', summary,
        })
        // Work 模式联网搜索：调用后端 /api/client/tools/web_search
        // 后端负责实际搜索 API 调用（Google/Bing 等），前端只转发
        try {
          const token = useAuthStore.getState().token
          const _timeoutCtrl = new AbortController()
          const _timeoutTimer = setTimeout(() => _timeoutCtrl.abort(), TIMEOUTS.TOOL_CALL)
          const res = await fetch(`${API_BASE_URL}/api/client/tools/web_search`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify({ query }),
            signal: _timeoutCtrl.signal,
          })
          clearTimeout(_timeoutTimer)
          if (!res.ok) {
            const errText = await res.text().catch(() => '')
            return failResult({
              tool, target: query, category: 'error', err_code: 'E_UNKNOWN',
              message: `搜索请求失败 (${res.status}): ${errText.slice(0, 200)}`, summary,
            })
          }
          const data = await res.json()
          const results = data?.data?.results ?? []
          const summaryText = results.length
            ? results.slice(0, 5).map((r: { title: string; snippet: string; url: string }, i: number) =>
                `${i + 1}. ${r.title}\n   ${r.snippet}\n   ${r.url}`
              ).join('\n\n')
            : '未找到相关结果。'
          // 搜索结果走 data 通道（同 parse_document 修复：content 是死通道，AI 看不到搜索结果）
          const searchMeta: ToolMeta = {
            tool: 'web_search', success: true, target: query,
            category: 'ran' as const, shown_chars: summaryText.length, shown_lines: results.length,
            total: results.length, has_more: results.length > 5, next_offset: null,
            err_code: null, ext: { query, results: results.slice(0, 5) },
          }
          return {
            tool, success: true, message: `已搜索: ${query}`, summary,
            meta: searchMeta,
            data: makeMetaLine(searchMeta) + (summaryText ? '\n' + summaryText : ''),
          }
        } catch (e) {
          return failResult({
            tool, target: query, category: 'error', err_code: 'E_UNKNOWN',
            message: `搜索执行失败: ${(e as Error).message}`, summary,
          })
        }
      }

      case 'parse_document': {
        // Work 模式办公工具：解析 Excel/CSV/PDF/Word/PPT 为结构化文本
        const filePath = argStr(args, 'path') ?? ''
        if (!filePath) return failResult({
          tool, target: '', category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 path 参数', summary,
        })
        try {
          // 通过 readFileBase64 IPC 读取二进制；无项目时降级 fallback cwd（与 openFile 对称）
          const st = useAppStore.getState()
          const root = (await st.getEffectiveCwd()) || ''
          if (!root) {
            return failResult({
              tool, target: filePath, category: 'error', err_code: 'E_NO_PROJECT',
              message: '未打开项目，无法读取文件', summary,
            })
          }
          const desktopAPI = (window as unknown as { desktopAPI?: { readFileBase64: (root: string, rel: string) => Promise<{ base64: string; mime: string; size: number }> } }).desktopAPI
          if (!desktopAPI?.readFileBase64) {
            return failResult({
              tool, target: filePath, category: 'error', err_code: 'E_UNKNOWN',
              message: '当前环境不支持文件读取（desktopAPI 未注入）', summary,
            })
          }
          const fileData = await desktopAPI.readFileBase64(root, filePath)
          const fileName = filePath.split('/').pop() ?? filePath

          // 2026-10 架构下沉：本地解析（SheetJS/jszip/pdfjs），不再上传云端。
          // 输出结构与原后端同构（含 docx 的 [¶N] 段落编号锚点协议）
          const result = await parseDocumentBase64(
            fileName,
            fileData.base64,
            Math.min(Math.max(Number(argStr(args, 'max_rows')) || 200, 1), 2000),
          )
          const format = result.format

          // 拼装给 AI 看的文本内容
          let content = ''
          if (format === 'excel' || format === 'csv') {
            const sheets = result.sheets ?? []
            content = sheets.map((s: { name: string; row_count: number; col_count: number; markdown: string; truncated: boolean }) =>
              `## Sheet: ${s.name} (${s.row_count} 行 × ${s.col_count} 列${s.truncated ? '，已截断' : ''})\n\n${s.markdown}`
            ).join('\n\n---\n\n')
          } else if (format === 'pdf' || format === 'text' || format === 'docx' || format === 'pptx') {
            content = result.text ?? ''
          }

          // 关键：解析内容必须走 data 通道（meta 头 + 正文）——content 字段是死通道，
          // formatSingleToolResult 从不消费（bug 根因：AI 只见"已解析"不见表格内容，
          // 被逼用 PowerShell 读 XML 野路子触发审批拒绝）
          const parseMeta: ToolMeta = {
            tool: 'parse_document', success: true, target: filePath,
            category: 'read' as const,
            shown_chars: content.length, shown_lines: content.split('\n').length,
            total: result.total_rows ?? result.total_pages ?? 0,
            has_more: !!result.truncated,
            next_offset: null,
            err_code: null,
            ext: { format, file_name: fileName, file_size: fileData.size },
          }
          return {
            tool, success: true, message: `已解析 ${fileName} (${format})`, summary,
            meta: parseMeta,
            data: makeMetaLine(parseMeta) + (content ? '\n' + content : ''),
          }
        } catch (e) {
          return failResult({
            tool, target: filePath, category: 'error', err_code: 'E_UNKNOWN',
            message: `解析执行失败: ${(e as Error).message}`, summary,
          })
        }
      }

      case 'generate_chart': {
        // Work 模式办公工具：生成图表，返回 base64 PNG（嵌入对话流）
        const chartType = (argStr(args, 'chart_type') ?? 'bar') as 'bar' | 'line' | 'pie' | 'scatter'
        const title = argStr(args, 'title') ?? ''
        const xLabel = argStr(args, 'x_label') ?? ''
        const yLabel = argStr(args, 'y_label') ?? ''
        let data: Array<{ label: string; value: number }> | undefined
        let series: Array<{ name: string; data: Array<{ label: string; value: number }> }> | undefined
        try {
          data = argStr(args, 'data') ? JSON.parse(argStr(args, 'data')!) : undefined
        } catch { /* 不是 JSON，下面 fallback */ }
        try {
          series = argStr(args, 'series') ? JSON.parse(argStr(args, 'series')!) : undefined
        } catch { /* ignore */ }

        if (!data && !series) return failResult({
          tool, target: title || chartType, category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 data 或 series 参数（JSON 字符串）', summary,
        })

        try {
          // 2026-10 架构下沉：图表是纯计算，本地 Canvas 渲染（原先走云端 matplotlib，
          // 网络往返且云端 Linux 无中文字体会乱码）。规格与原实现一致（800×500 PNG）
          const dataUrl = renderChartDataURL({ chartType, title, xLabel, yLabel, data, series })
          const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
          const md = `![${title || chartType}](${dataUrl})`

          return {
            tool, success: true, message: `已生成图表 (${chartType}): ${title || '无标题'}`, summary,
            meta: {
              tool: 'generate_chart', success: true, target: title || chartType,
              category: 'created' as const,
              shown_chars: md.length, shown_lines: 1,
              total: 1, has_more: false, next_offset: null,
              err_code: null,
              ext: {
                chart_type: chartType,
                image_base64_chars: b64.length,
                series_count: series?.length ?? (data ? 1 : 0),
                // 在 ext 中保留 data_url，方便 UI 单独提取大图渲染（如果需要）
                data_url: dataUrl,
              },
            },
            content: md,
          }
        } catch (e) {
          return failResult({
            tool, target: title || chartType, category: 'error', err_code: 'E_UNKNOWN',
            message: `图表生成执行失败: ${(e as Error).message}`, summary,
          })
        }
      }

      case 'edit_document': {
        // Work 模式结构化编辑：Excel 单元格写入 / Word 追加段落、文本替换。
        // 后端 openpyxl/python-docx 执行编辑返回新 base64，前端写回文件并触发编辑器热更新。
        if (!path) return failResult({
          tool, target: '', category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 path 参数', summary,
        })
        if (!/\.(xlsx|xlsm|docx|pptx)$/i.test(path)) {
          return failResult({
            tool, target: path, category: 'invalid_path', err_code: null,
            message: 'edit_document 仅支持 .xlsx / .xlsm / .docx / .pptx 文件', summary,
          })
        }
        // operation 别名容错（与 ARG_ALIASES.operation 同一份语义）：模型长上下文下会传
        // op/action/operation_type 等变体，校验层已放行，执行层必须同口径取到
        const operation = String(
          args.operation ?? args.op ?? args.action ?? args.operation_type ?? args.edit_operation ?? args.edit_type ?? '',
        )
        if (!['edit_cell', 'fill_rows', 'append_paragraph', 'replace_text', 'append_blocks', 'insert_blocks', 'delete_paragraph', 'set_style', 'set_title', 'append_slide', 'delete_slide', 'set_notes', 'replace_paragraph'].includes(operation)) {
          return failResult({
            tool, target: path, category: 'missing_arg', err_code: 'E_MISSING_ARG',
            message: 'operation 必须是 edit_cell / fill_rows / append_paragraph / replace_text / append_blocks / insert_blocks / delete_paragraph / set_style / set_title / append_slide / delete_slide / set_notes / replace_paragraph 之一', summary,
          })
        }
        if (operation === 'fill_rows' && !/\.(xlsx|xlsm)$/i.test(path)) {
          return failResult({
            tool, target: path, category: 'invalid_path', err_code: null,
            message: 'fill_rows 仅支持 Excel 文件（.xlsx / .xlsm）', summary,
          })
        }
        if (['append_paragraph', 'append_blocks', 'insert_blocks', 'delete_paragraph', 'set_style', 'replace_paragraph'].includes(operation) && !/\.docx$/i.test(path)) {
          return failResult({
            tool, target: path, category: 'invalid_path', err_code: null,
            message: `${operation} 仅支持 Word 文件（.docx）；旧格式 .doc 请先用 convert_document 转换`, summary,
          })
        }
        if (['set_title', 'append_slide', 'delete_slide', 'set_notes'].includes(operation) && !/\.pptx$/i.test(path)) {
          return failResult({
            tool, target: path, category: 'invalid_path', err_code: null,
            message: `${operation} 仅支持 PowerPoint 文件（.pptx）；旧格式 .ppt 请先用 convert_document 转换`, summary,
          })
        }
        // 按操作预校验必要参数（后端仍会校验，前端先拦截省一次网络往返）
        if (operation === 'edit_cell' && !args.cell) {
          return failResult({
            tool, target: path, category: 'missing_arg', err_code: 'E_MISSING_ARG',
            message: 'edit_cell 需要 cell 参数（如 A1）', summary,
          })
        }
        if (operation === 'fill_rows') {
          const rows = args.rows
          if (!Array.isArray(rows) || rows.length === 0) {
            return failResult({
              tool, target: path, category: 'missing_arg', err_code: 'E_MISSING_ARG',
              message: 'fill_rows 需要 rows 参数（二维数组，至少 1 行，如 [["姓名","部门"],["张三","研发"]]）', summary,
            })
          }
          if (rows.length > 5000) {
            return failResult({
              tool, target: path, category: 'invalid_path', err_code: null,
              message: `fill_rows 单次最多 5000 行（收到 ${rows.length} 行），请分批调用`, summary,
            })
          }
        }
        if (operation === 'append_paragraph' && args.text == null) {
          return failResult({
            tool, target: path, category: 'missing_arg', err_code: 'E_MISSING_ARG',
            message: 'append_paragraph 需要 text 参数', summary,
          })
        }
        if (operation === 'replace_text' && !args.find) {
          return failResult({
            tool, target: path, category: 'missing_arg', err_code: 'E_MISSING_ARG',
            message: 'replace_text 需要 find 参数', summary,
          })
        }
        if (operation === 'append_blocks' || operation === 'insert_blocks') {
          const blocks = args.blocks
          if (!Array.isArray(blocks) || blocks.length === 0) {
            return failResult({
              tool, target: path, category: 'missing_arg', err_code: 'E_MISSING_ARG',
              message: `${operation} 需要 blocks 参数（内容块数组，至少 1 块，如 [{"type":"heading","text":"标题","level":1}]）`, summary,
            })
          }
          if (blocks.length > 200) {
            return failResult({
              tool, target: path, category: 'invalid_path', err_code: null,
              message: `${operation} 单次最多 200 块（收到 ${blocks.length} 块），请分批调用`, summary,
            })
          }
        }
        // 第六十五轮：锚点操作改双锚点校验——para_index（推荐）或 find/after 文本锚点
        if (operation === 'insert_blocks' && !args.after && args.para_index == null) {
          return failResult({
            tool, target: path, category: 'missing_arg', err_code: 'E_MISSING_ARG',
            message: 'insert_blocks 需要 para_index（推荐，parse_document 输出的 [¶N] 编号）或 after（锚点文本，须在文档中唯一匹配）参数', summary,
          })
        }
        if (operation === 'delete_paragraph' && !args.find && args.para_index == null) {
          return failResult({
            tool, target: path, category: 'missing_arg', err_code: 'E_MISSING_ARG',
            message: 'delete_paragraph 需要 para_index（推荐，parse_document 输出的 [¶N] 编号）或 find（匹配文本，须唯一命中，否则会被拒绝）参数', summary,
          })
        }
        if (operation === 'replace_paragraph') {
          if (args.para_index == null) {
            return failResult({
              tool, target: path, category: 'missing_arg', err_code: 'E_MISSING_ARG',
              message: 'replace_paragraph 需要 para_index 参数（parse_document 输出的 [¶N] 段落编号，从 1 开始）', summary,
            })
          }
          if (args.text == null) {
            return failResult({
              tool, target: path, category: 'missing_arg', err_code: 'E_MISSING_ARG',
              message: 'replace_paragraph 需要 text 参数（新段落全文）', summary,
            })
          }
        }
        if (operation === 'set_style') {
          if (!args.find && args.para_index == null) {
            return failResult({
              tool, target: path, category: 'missing_arg', err_code: 'E_MISSING_ARG',
              message: 'set_style 需要 para_index（推荐，parse_document 输出的 [¶N] 编号）或 find（匹配文本，须唯一命中）参数', summary,
            })
          }
          if (!args.style) {
            return failResult({
              tool, target: path, category: 'missing_arg', err_code: 'E_MISSING_ARG',
              message: 'set_style 需要 style 参数（如 "Heading 1" / "Quote" / "Title"）', summary,
            })
          }
        }
        if (['set_title', 'delete_slide', 'set_notes'].includes(operation) && !args.slide_index) {
          return failResult({
            tool, target: path, category: 'missing_arg', err_code: 'E_MISSING_ARG',
            message: `${operation} 需要 slide_index 参数（幻灯片序号，从 1 开始）`, summary,
          })
        }
        if (['set_title', 'append_slide', 'set_notes'].includes(operation) && args.text == null) {
          return failResult({
            tool, target: path, category: 'missing_arg', err_code: 'E_MISSING_ARG',
            message: operation === 'append_slide'
              ? 'append_slide 需要 text 参数（新页标题）'
              : `${operation} 需要 text 参数`, summary,
          })
        }
        if (operation === 'append_slide') {
          const bullets = args.bullets
          if (bullets != null && (!Array.isArray(bullets) || bullets.length === 0)) {
            return failResult({
              tool, target: path, category: 'missing_arg', err_code: 'E_MISSING_ARG',
              message: 'append_slide 的 bullets 若传入须为非空数组（要点文本列表）', summary,
            })
          }
          if (Array.isArray(bullets) && bullets.length > 20) {
            return failResult({
              tool, target: path, category: 'invalid_path', err_code: null,
              message: `append_slide 单次最多 20 条要点（收到 ${bullets.length} 条）`, summary,
            })
          }
        }

        try {
          // 编辑基线：优先用编辑器缓存（含用户未保存的修改，避免覆盖丢失），
          // 无缓存时从磁盘读取（项目根目录，无项目则 fallback cwd）
          const slotEd = resolveSlot()
          const stEd = useAppStore.getState()
          let fileBase64 = stEd.binaryContents[path] ?? ''
          if (!fileBase64) {
            const root = slotEd.project?.rootPath || (await stEd.getFallbackCwd()) || ''
            t.step('读盘来源: 磁盘', { root, path })
            if (!root) {
              return failResult({
                tool, target: path, category: 'error', err_code: 'E_NO_PROJECT',
                message: '未打开项目，无法读取文件', summary,
              })
            }
            const desktopAPI = (window as unknown as {
              desktopAPI?: { readFileBase64: (root: string, rel: string) => Promise<{ ok?: boolean; base64?: string; error?: string }> }
            }).desktopAPI
            if (!desktopAPI?.readFileBase64) {
              return failResult({
                tool, target: path, category: 'error', err_code: 'E_UNKNOWN',
                message: '当前环境不支持文件读取（desktopAPI 未注入）', summary,
              })
            }
            // 返回 {ok:false} 不抛异常（路径超根/文件不存在）：必须显式检查，
            // 否则 file_base64=undefined 被发往后端 → 400 参数校验失败（AI 反复重试的根因之一）
            const fileData = await desktopAPI.readFileBase64(root, path)
            if (fileData?.ok === false || !fileData?.base64) {
              t.step('磁盘读取失败', { error: fileData?.error ?? '未知', root, path })
              return failResult({
                tool, target: path, category: 'not_found', err_code: 'E_FILE_NOT_FOUND',
                message: `文件读取失败（${fileData?.error ?? '未知错误'}）。path 必须是项目相对路径且文件已存在——当前值 "${path}"。若文件尚未创建，先 create_docx/create_excel；不要使用绝对路径或项目名前缀。`, summary,
              })
            }
            fileBase64 = fileData.base64
          } else {
            t.step('读盘来源: 编辑器缓存', { path, base64Len: fileBase64.length })
          }
          // 缓存值可能带 data URL 前缀（历史写入），剥前缀保后端 b64decode 不炸
          const b64Comma = fileBase64.indexOf('base64,')
          if (b64Comma >= 0 && fileBase64.slice(0, 5) === 'data:') {
            fileBase64 = fileBase64.slice(b64Comma + 7)
            t.step('已剥 data URL 前缀', { base64Len: fileBase64.length })
          }
          if (!fileBase64) {
            return failResult({
              tool, target: path, category: 'error', err_code: 'E_UNKNOWN',
              message: '文件内容为空，无法编辑', summary,
            })
          }

          const fileName = path.split('/').pop() ?? path
          // 2026-10 架构下沉：本地编辑（SheetJS/jszip XML），不再整文件上云。
          // 13 种操作语义与原后端对齐（含 ¶N 索引锚点、唯一匹配校验、blocks 视觉规范）
          t.step('本地编辑', { operation, file_name: fileName })
          const result = await editDocumentBase64(fileName, fileBase64, {
            operation,
            sheet: (args.sheet as string) || null,
            cell: (args.cell as string) || null,
            value: args.value as string | number | null,
            rows: operation === 'fill_rows' ? (args.rows as unknown as unknown[][]) : null,
            text: (args.text as string) ?? null,
            style: (args.style as string) || null,
            find: (args.find as string) || null,
            replace: (args.replace as string) ?? null,
            blocks: operation === 'append_blocks' || operation === 'insert_blocks'
              ? (args.blocks as unknown as unknown[]) : null,
            after: operation === 'insert_blocks' ? ((args.after as string) ?? null) : null,
            slideIndex: ['set_title', 'delete_slide', 'set_notes'].includes(operation)
              ? (typeof args.slide_index === 'number' ? args.slide_index : null) : null,
            paraIndex: ['replace_paragraph', 'delete_paragraph', 'set_style', 'insert_blocks'].includes(operation)
              ? (typeof args.para_index === 'number' ? args.para_index : null) : null,
            bullets: operation === 'append_slide' && Array.isArray(args.bullets)
              ? (args.bullets as unknown as string[]) : null,
            notes: operation === 'append_slide' && args.notes != null ? String(args.notes) : null,
          })
          const newBase64: string = result.fileBase64
          const opSummary: string = result.summary
          t.step('本地编辑成功', { summary: opSummary, newBase64Len: newBase64.length })
          if (!newBase64) {
            return failResult({
              tool, target: path, category: 'error', err_code: 'E_UNKNOWN',
              message: '编辑引擎未返回内容', summary,
            })
          }

          // 写回：更新编辑器缓存 → 落盘（preserveDirty=true 保留 dirty 标记提示 AI 有改动）
          // → 记录到发起模式的变更面板
          if (signal?.aborted) {
            return failResult({ tool, target: path, category: 'rejected', err_code: null, message: '编辑已被用户中止（未写回）', summary })
          }
          const stWrite = useAppStore.getState()
          stWrite.updateBinaryContent(path, newBase64)
          await stWrite.saveBinaryFile(path, streamMode, true)
          recordChange({
            path, type: 'edit',
            oldContent: '', newContent: `[edit_document] ${opSummary}`,
            timestamp: Date.now(), viewed: false,
          })

          const editMeta: ToolMeta = {
            tool, success: true, target: path, category: 'edited',
            shown_chars: opSummary.length, shown_lines: 1, total: 1,
            has_more: false, next_offset: null, err_code: null,
            ext: { operation, op_summary: opSummary, file_name: fileName, bytes: Math.floor(newBase64.length * 0.75) },
          }
          return {
            tool, success: true,
            message: `已编辑 ${fileName}: ${opSummary}`,
            summary,
            data: makeMetaLine(editMeta),
          }
        } catch (e) {
          return failResult({
            tool, target: path, category: 'error', err_code: 'E_UNKNOWN',
            message: `编辑执行失败: ${(e as Error).message}`, summary,
          })
        }
      }

      case 'convert_document': {
        // 旧格式转换：doc/xls/ppt → docx/xlsx/pptx，打通旧文件到新编辑器的最后一公里。
        // xls 走纯 Python（保数据/日期/合并/列宽）；doc/ppt 优先本机 Office COM，LibreOffice headless 兜底。
        // 转换生成新文件（原名换后缀，重名自动加 _converted 后缀）并自动打开。
        if (!path) return failResult({
          tool, target: '', category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 path 参数', summary,
        })
        const srcExtMatch = path.toLowerCase().match(/\.(xls|doc|ppt)$/)
        if (!srcExtMatch) {
          return failResult({
            tool, target: path, category: 'invalid_path', err_code: null,
            message: 'convert_document 仅支持旧格式 .doc / .xls / .ppt 文件（.docx/.xlsx/.pptx 已是新格式，可直接编辑）', summary,
          })
        }
        const srcExt = srcExtMatch[1]
        const targetFormat = srcExt === 'xls' ? 'xlsx' : srcExt === 'doc' ? 'docx' : 'pptx'

        try {
          // 读取源文件：编辑器缓存优先（含未保存修改），否则从磁盘读取
          const slotConv = resolveSlot()
          const stConv = useAppStore.getState()
          let fileBase64 = stConv.binaryContents[path] ?? ''
          if (!fileBase64) {
            const root = slotConv.project?.rootPath || (await stConv.getFallbackCwd()) || ''
            if (!root) {
              return failResult({
                tool, target: path, category: 'error', err_code: 'E_NO_PROJECT',
                message: '未打开项目，无法读取文件', summary,
              })
            }
            const desktopAPI = (window as unknown as {
              desktopAPI?: { readFileBase64: (root: string, rel: string) => Promise<{ base64: string; mime: string; size: number }> }
            }).desktopAPI
            if (!desktopAPI?.readFileBase64) {
              return failResult({
                tool, target: path, category: 'error', err_code: 'E_UNKNOWN',
                message: '当前环境不支持文件读取（desktopAPI 未注入）', summary,
              })
            }
            const fileData = await desktopAPI.readFileBase64(root, path)
            fileBase64 = fileData.base64
          }
          if (!fileBase64) {
            return failResult({
              tool, target: path, category: 'not_found', err_code: 'E_FILE_NOT_FOUND',
              message: `源文件 ${path} 内容为空或读取失败`, summary,
            })
          }

          // 目标路径：原名换后缀；重名时自动加 _converted 后缀（最多 _converted99，防御死循环）
          const baseName = path.slice(0, -(srcExt.length + 1))
          let targetPath = `${baseName}.${targetFormat}`
          const rootConv = slotConv.project?.rootPath || (await stConv.getFallbackCwd()) || ''
          const desktopAPIExists = (window as unknown as {
            desktopAPI?: { exists: (root: string, p: string) => Promise<boolean> }
          }).desktopAPI
          if (desktopAPIExists?.exists && rootConv) {
            let n = 1
            while (n < 100 && await desktopAPIExists.exists(rootConv, targetPath)) {
              targetPath = n === 1 ? `${baseName}_converted.${targetFormat}` : `${baseName}_converted${n}.${targetFormat}`
              n++
            }
          }

          if (signal?.aborted) {
            return failResult({ tool, target: path, category: 'rejected', err_code: null, message: '转换已被用户中止', summary })
          }

          const fileName = path.split('/').pop() ?? path
          // 2026-10 架构下沉：xls→xlsx 本地 SheetJS（保数据/日期/公式值）；
          // doc/ppt→主进程 PowerShell 调本机 Office COM（云端 Linux 无 Office，
          // 旧云端链路部署即死；COM 的正确宿主是装了 Office 的用户桌面端）
          let newBase64 = ''
          let convSummary = `.${srcExt} → .${targetFormat}`
          if (srcExt === 'xls') {
            const XLSX = await import('xlsx')
            const wb = XLSX.read(fileBase64, { type: 'base64', cellStyles: true })
            newBase64 = XLSX.write(wb, { bookType: 'xlsx', type: 'base64', cellStyles: true }) as string
          } else {
            const officeAPI = (window as unknown as {
              desktopAPI?: { officeConvert: (payload: { fileBase64: string; fileName: string; srcExt: string }) => Promise<{ ok: boolean; base64?: string; error?: string }> }
            }).desktopAPI
            if (!officeAPI?.officeConvert) {
              return failResult({
                tool, target: path, category: 'error', err_code: 'E_UNKNOWN',
                message: '当前环境不支持本机 Office 转换（desktopAPI 未注入，网页版无法转换旧格式）', summary,
              })
            }
            const r = await officeAPI.officeConvert({ fileBase64, fileName, srcExt })
            if (!r.ok || !r.base64) {
              return failResult({
                tool, target: path, category: 'error', err_code: 'E_UNKNOWN',
                message: `转换失败: ${r.error ?? '未知错误'}`, summary,
              })
            }
            newBase64 = r.base64
          }
          if (!newBase64) {
            return failResult({
              tool, target: path, category: 'error', err_code: 'E_UNKNOWN',
              message: '转换引擎未返回内容', summary,
            })
          }

          // 写入新文件（前台模式自动打开），并记录到发起模式的变更面板
          await useAppStore.getState().createBinaryFile(targetPath, newBase64, streamMode)
          recordChange({
            path: targetPath, type: 'create',
            oldContent: '', newContent: `[convert_document] ${path} → ${targetPath}`,
            timestamp: Date.now(), viewed: false,
          })

          const convMeta: ToolMeta = {
            tool, success: true, target: targetPath, category: 'created',
            shown_chars: convSummary.length, shown_lines: 1, total: 1,
            has_more: false, next_offset: null, err_code: null,
            ext: { operation: 'convert', op_summary: convSummary, file_name: fileName, bytes: Math.floor(newBase64.length * 0.75) },
          }
          return {
            tool, success: true,
            message: `已转换 ${fileName} → ${targetPath.split('/').pop()}（${convSummary}），新文件已打开`,
            summary,
            data: makeMetaLine(convMeta),
          }
        } catch (e) {
          return failResult({
            tool, target: path, category: 'error', err_code: 'E_UNKNOWN',
            message: `转换执行失败: ${(e as Error).message}`, summary,
          })
        }
      }
default:
      return failResult({ tool, target: path, category: 'not_supported', err_code: 'E_UNKNOWN_TOOL', message: `未知工具: ${tool}`, summary })
  }
}
