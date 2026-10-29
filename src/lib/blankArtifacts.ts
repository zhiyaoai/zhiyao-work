/**
 * 画板空白制品生成（节点即编辑器模型）
 * 「新建文档/表格/PPT」直接产出真实空白文件（docx/xlsx/pptx）落盘工作目录，
 * 画板节点以 path 挂载后内嵌 Univer/PptEditor 编辑器可直接编辑。
 */
import type { ProjectHandle } from './fs'

/** 渲染层可用的 Electron exists 通道（fs-access/upload 模式下不存在） */
function desktopExists(rootPath: string, relPath: string): Promise<boolean> | null {
  if (!rootPath || typeof window === 'undefined') return null
  const api = (window as unknown as {
    desktopAPI?: { exists: (root: string, p: string) => Promise<boolean> }
  }).desktopAPI
  return api?.exists(rootPath, relPath) ?? null
}

/** 工作目录内查重命名：未命名文档.docx → 未命名文档 2.docx …（无检测通道时直接返回首选名） */
async function uniqueName(project: ProjectHandle, base: string, ext: string): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const name = i === 0 ? `${base}.${ext}` : `${base} ${i + 1}.${ext}`
    const check = desktopExists(project.rootPath ?? '', name)
    if (!check) return name
    try {
      if (!(await check)) return name
    } catch {
      return name
    }
  }
  return `${base}-${Date.now()}.${ext}`
}

/** Uint8Array → base64（分块避免 String.fromCharCode 栈溢出） */
function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(bin)
}

export type BlankArtifactKind = 'doc' | 'sheet' | 'ppt' | 'txt'

/** 各类型默认文件基名 */
const BASE_NAMES: Record<BlankArtifactKind, { base: string; ext: string }> = {
  doc: { base: '未命名文档', ext: 'docx' },
  sheet: { base: '未命名表格', ext: 'xlsx' },
  ppt: { base: '未命名演示文稿', ext: 'pptx' },
  txt: { base: '新建文本文档', ext: 'txt' },
}

/**
 * 生成空白制品并写入工作目录，返回相对路径。
 * - docx：docx 包（一张 A4 空节）
 * - xlsx：SheetJS（Sheet1 空表，cellStyles 保证 Univer 样式层可读）
 * - pptx：pptxgenjs（一页空白 16:9）
 * - txt：纯文本空文件（writeFile 直接写空串）
 */
export async function createBlankArtifact(
  project: ProjectHandle,
  kind: BlankArtifactKind,
): Promise<string | null> {
  const { base, ext } = BASE_NAMES[kind]
  const path = await uniqueName(project, base, ext)
  try {
    if (kind === 'txt') {
      await project.writeFile(path, '')
      return path
    }
    let base64: string
    if (kind === 'doc') {
      const { Document, Packer, Paragraph } = await import('docx')
      const doc = new Document({ sections: [{ children: [new Paragraph('')] }] })
      const blob = await Packer.toBlob(doc)
      base64 = bytesToBase64(new Uint8Array(await blob.arrayBuffer()))
    } else if (kind === 'sheet') {
      const XLSX = await import('xlsx')
      const wb = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([]), 'Sheet1')
      base64 = XLSX.write(wb, { type: 'base64', bookType: 'xlsx', cellStyles: true }) as string
    } else {
      const pptxgen = (await import('pptxgenjs')).default
      const pptx = new pptxgen()
      pptx.layout = 'LAYOUT_16x9'
      pptx.addSlide()
      base64 = (await pptx.write({ outputType: 'base64' })) as string
    }
    await project.writeFileBase64(path, base64)
    return path
  } catch (e) {
    console.error('[createBlankArtifact] 失败:', kind, e)
    return null
  }
}
