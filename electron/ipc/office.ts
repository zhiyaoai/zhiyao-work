/**
 * Office 域 IPC（2026-10 架构下沉：convert_document doc/ppt 分支本地化）。
 *
 * 旧链路：文件 base64 上云 → 后端 _convert_via_com 调"服务器的 Office" →
 * 传回。云端 Linux 没有 Office，该端点部署即死。
 * 新链路：Electron 主进程用 PowerShell 调"用户本机的 Office" COM 自动化
 * （Word.Application / PowerPoint.Application），保真度最高的转换宿主就是
 * 桌面端——用户装了 Office 就能转。
 *
 * 转换走临时目录：base64 落盘 → COM SaveAs → 读回 base64 → 清理。
 * PowerShell 超时 120s（与后端 COM 冷启动超时口径一致——Word/PowerPoint
 * 进程首次拉起较慢）。
 */
import { ipcMain } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { execFile } from 'node:child_process'

/** doc → docx 的 Word COM 格式码（wdFormatXMLDocument）；ppt → pptx 为 ppSaveAsOpenXMLPresentation */
const COM_FORMAT: Record<string, { progId: string; formatCode: number; outExt: string }> = {
  doc: { progId: 'Word.Application', formatCode: 12, outExt: 'docx' },
  ppt: { progId: 'PowerPoint.Application', formatCode: 24, outExt: 'pptx' },
}

interface ConvertResult {
  ok: boolean
  base64?: string
  error?: string
}

const runOfficeConvert = async (
  _event: Electron.IpcMainInvokeEvent,
  payload: { fileBase64: string; fileName: string; srcExt: string },
): Promise<ConvertResult> => {
  const { fileBase64, fileName, srcExt } = payload
  const cfg = COM_FORMAT[srcExt]
  if (!cfg) return { ok: false, error: `不支持的格式: ${srcExt}` }
  if (process.platform !== 'win32') {
    return { ok: false, error: 'doc/ppt 转换依赖 Windows 本机 Microsoft Office（当前平台不支持）' }
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zyconvert-'))
  const srcPath = path.join(tmpDir, `src.${srcExt}`)
  const outPath = path.join(tmpDir, `out.${cfg.outExt}`)
  try {
    fs.writeFileSync(srcPath, Buffer.from(fileBase64, 'base64'))

    // PowerShell COM 脚本：隐式启动 Office 进程 → Open → SaveAs → Close/Quit
    // 单引号路径转义；-BypassExecutionPolicy 避免 PS 执行策略拦截
    const psScript = `
$ErrorActionPreference = 'Stop'
$app = New-Object -ComObject ${cfg.progId}
try {
  $app.Visible = $false
  $doc = $app.Documents.Open('${srcPath.replace(/'/g, "''")}')
  try {
    $doc.SaveAs([ref]'${outPath.replace(/'/g, "''")}', [ref]${cfg.formatCode})
  } finally {
    $doc.Close($false)
  }
} finally {
  $app.Quit()
}
`
    await new Promise<void>((resolve, reject) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-BypassExecutionPolicy', '-Command', psScript],
        { timeout: 120_000, maxBuffer: 10 * 1024 * 1024 },
        (err, _stdout, stderr) => {
          if (err) reject(new Error(`Office COM 转换失败: ${stderr?.toString().slice(0, 300) || err.message}`))
          else resolve()
        },
      )
    })

    if (!fs.existsSync(outPath)) {
      return { ok: false, error: 'Office 转换未产出文件（本机 Office 版本异常？）' }
    }
    const outBuf = fs.readFileSync(outPath)
    return { ok: true, base64: outBuf.toString('base64') }
  } catch (e) {
    const msg = (e as Error).message
    if (/COM|New-Object|80080005|无法加载/.test(msg)) {
      return { ok: false, error: '本机未安装 Microsoft Office（Word/PowerPoint），无法转换。可安装 Office 或 LibreOffice 后重试' }
    }
    return { ok: false, error: msg }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

export function registerOfficeIpc(): void {
  ipcMain.handle('office:convert', runOfficeConvert)
}
