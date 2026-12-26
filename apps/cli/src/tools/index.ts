/**
 * 工具执行层 — CLI 模式下直接操作本地文件系统
 *
 * 与 Electron 版本不同，CLI 不通过 IPC，直接使用 Node.js API。
 * 工具定义与 Zhiyao Work 前端 tools.ts 保持一致，但执行层独立实现。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { execSync } from 'node:child_process'
import type { ToolDefinition } from '../api/client.js'

/** 工具执行结果 */
export interface ToolResult {
  success: boolean
  output: string
  meta?: Record<string, unknown>
}

/** 工具定义（OpenAI function calling 格式） */
export const TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'create_file',
      description: '创建新文件。如已存在且内容不同会拒绝（需用 edit_file）。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '项目相对路径，如 src/index.ts' },
          content: { type: 'string', description: '文件完整内容' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: '编辑已有文件：将 old_text 替换为 new_text。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '项目相对路径' },
          old_text: { type: 'string', description: '要替换的原文（必须精确匹配）' },
          new_text: { type: 'string', description: '替换后的新文本' },
        },
        required: ['path', 'old_text', 'new_text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_file',
      description: '删除文件。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '项目相对路径' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '读取文件内容。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '项目相对路径' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_directory',
      description: '列出目录内容（文件和子目录）。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '项目相对路径，默认为根目录', default: '.' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_codebase',
      description: '在项目中搜索文本（使用 ripgrep，如不可用则降级为 grep）。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词或正则表达式' },
          path: { type: 'string', description: '搜索路径，默认为整个项目', default: '.' },
          glob: { type: 'string', description: '文件通配符，如 *.ts', default: '*' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: '执行 Shell 命令（Windows 用 PowerShell，macOS/Linux 用 bash）。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的命令' },
          cwd: { type: 'string', description: '工作目录，默认为当前项目', default: '.' },
        },
        required: ['command'],
      },
    },
  },
]

/**
 * 执行工具调用
 * @param name 工具名
 * @param args 参数对象
 * @param projectRoot 项目根目录
 */
export function executeTool(name: string, args: Record<string, string>, projectRoot: string): ToolResult {
  try {
    switch (name) {
      case 'create_file':
        return createFile(projectRoot, args.path, args.content)
      case 'edit_file':
        return editFile(projectRoot, args.path, args.old_text, args.new_text)
      case 'delete_file':
        return deleteFile(projectRoot, args.path)
      case 'read_file':
        return readFile(projectRoot, args.path)
      case 'list_directory':
        return listDirectory(projectRoot, args.path || '.')
      case 'search_codebase':
        return searchCodebase(projectRoot, args.query, args.path || '.', args.glob || '*')
      case 'run_command':
        return runCommand(args.command, args.cwd ? resolve(projectRoot, args.cwd) : projectRoot)
      default:
        return { success: false, output: `未知工具: ${name}` }
    }
  } catch (err) {
    return { success: false, output: `执行失败: ${(err as Error).message}` }
  }
}

function createFile(root: string, relPath: string, content: string): ToolResult {
  const fullPath = resolve(root, relPath)
  if (existsSync(fullPath)) {
    const existing = readFileSync(fullPath, 'utf-8')
    if (existing === content) {
      return { success: true, output: `文件已存在且内容相同: ${relPath}`, meta: { path: relPath, action: 'noop' } }
    }
    return { success: false, output: `文件已存在且内容不同，请用 edit_file: ${relPath}`, meta: { path: relPath, action: 'conflict' } }
  }
  mkdirSync(dirname(fullPath), { recursive: true })
  writeFileSync(fullPath, content, 'utf-8')
  return { success: true, output: `已创建文件: ${relPath}`, meta: { path: relPath, action: 'created', lines: content.split('\n').length } }
}

function editFile(root: string, relPath: string, oldText: string, newText: string): ToolResult {
  const fullPath = resolve(root, relPath)
  if (!existsSync(fullPath)) {
    return { success: false, output: `文件不存在: ${relPath}` }
  }
  const content = readFileSync(fullPath, 'utf-8')
  const idx = content.indexOf(oldText)
  if (idx === -1) {
    return { success: false, output: `old_text 未在文件中找到: ${relPath}\n请检查缩进和换行符是否匹配。`, meta: { path: relPath } }
  }
  const newContent = content.slice(0, idx) + newText + content.slice(idx + oldText.length)
  writeFileSync(fullPath, newContent, 'utf-8')
  return { success: true, output: `已编辑文件: ${relPath}`, meta: { path: relPath, action: 'edited' } }
}

function deleteFile(root: string, relPath: string): ToolResult {
  const fullPath = resolve(root, relPath)
  if (!existsSync(fullPath)) {
    return { success: false, output: `文件不存在: ${relPath}` }
  }
  unlinkSync(fullPath)
  return { success: true, output: `已删除文件: ${relPath}`, meta: { path: relPath, action: 'deleted' } }
}

function readFile(root: string, relPath: string): ToolResult {
  const fullPath = resolve(root, relPath)
  if (!existsSync(fullPath)) {
    return { success: false, output: `文件不存在: ${relPath}` }
  }
  const content = readFileSync(fullPath, 'utf-8')
  return { success: true, output: content, meta: { path: relPath, lines: content.split('\n').length } }
}

function listDirectory(root: string, relPath: string): ToolResult {
  const fullPath = resolve(root, relPath)
  if (!existsSync(fullPath)) {
    return { success: false, output: `目录不存在: ${relPath}` }
  }
  const entries = readdirSync(fullPath)
  const items = entries
    .filter((e) => !e.startsWith('.') || e === '.gitignore')
    .map((name) => {
      const stat = statSync(join(fullPath, name))
      return { name, type: stat.isDirectory() ? 'dir' : 'file', size: stat.size }
    })
  const formatted = items
    .map((item) => `${item.type === 'dir' ? '[DIR] ' : '      '}${item.name}`)
    .join('\n')
  return { success: true, output: formatted, meta: { path: relPath, count: items.length } }
}

function searchCodebase(root: string, query: string, relPath: string, glob: string): ToolResult {
  const searchPath = resolve(root, relPath)
  try {
    const shell = process.platform === 'win32' ? 'powershell.exe' : '/bin/bash'
    const cmd = process.platform === 'win32'
      ? `Select-String -Path "${join(searchPath, '**', glob)}" -Pattern "${query.replace(/"/g, '')}" -List | Select-Object -First 50 | ForEach-Object { "$($_.RelativePath):$($_.LineNumber): $($_.Line)" }`
      : `rg "${query}" "${searchPath}" --glob "${glob}" -n --max-count 50 2>/dev/null || grep -rn "${query}" "${searchPath}" --include="${glob}" 2>/dev/null | head -50`
    const output = execSync(cmd, { encoding: 'utf-8', timeout: 15000, maxBuffer: 1024 * 1024, shell })
    return { success: true, output: output || '未找到匹配结果', meta: { query, path: relPath } }
  } catch {
    return { success: false, output: `搜索失败: ${query}` }
  }
}

function runCommand(command: string, cwd: string): ToolResult {
  const shell = process.platform === 'win32' ? 'powershell.exe' : '/bin/bash'
  try {
    const output = execSync(command, {
      encoding: 'utf-8',
      cwd,
      timeout: 120000,
      maxBuffer: 10 * 1024 * 1024,
      shell,
    })
    return { success: true, output: output || '(命令执行成功，无输出)', meta: { command, cwd, exitCode: 0 } }
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; status?: number }
    return {
      success: false,
      output: `命令失败 (exit ${e.status || 1})\nstdout: ${e.stdout || ''}\nstderr: ${e.stderr || ''}`,
      meta: { command, cwd, exitCode: e.status || 1 },
    }
  }
}
