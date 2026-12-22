/**
 * 应用状态持久化 IPC（P6 修复）：userData/app-state.json 读写。
 * - lastProject：上次打开的项目绝对路径——渲染层启动时恢复（对标 VS Code
 *   workspace restore / Cursor 项目记忆），关闭重开即回到上次项目
 * - recentProjects：最近打开项目列表（新→旧，最多 10 个），后续"最近项目"
 *   菜单的数据源
 *
 * 为何不用渲染层 localStorage：主进程可直接读写（未来 CLI/多窗口共用），
 * 且与渲染层持久化（会话/设置）职责分离——项目是"工作区级"状态。
 * 写入为原子写（tmp+rename），避免进程被杀产生半截 JSON。
 */
import { app, ipcMain } from 'electron'
import path from 'node:path'
import fsp from 'node:fs/promises'

/** 持久化的应用状态 */
export interface PersistedAppState {
  /** 上次打开的项目绝对路径（null = 无记录，首次启动/项目被关闭） */
  lastProject: string | null
  /** 最近打开的项目（新→旧，去重，上限 10） */
  recentProjects: string[]
}

const MAX_RECENT = 10

function stateFilePath(): string {
  return path.join(app.getPath('userData'), 'app-state.json')
}

async function readState(): Promise<PersistedAppState> {
  try {
    const raw = await fsp.readFile(stateFilePath(), 'utf-8')
    const parsed = JSON.parse(raw) as Partial<PersistedAppState>
    return {
      lastProject: typeof parsed.lastProject === 'string' && parsed.lastProject ? parsed.lastProject : null,
      recentProjects: Array.isArray(parsed.recentProjects)
        ? parsed.recentProjects.filter((p): p is string => typeof p === 'string').slice(0, MAX_RECENT)
        : [],
    }
  } catch {
    // 文件不存在/JSON 损坏：返回空状态（损坏即丢弃，不阻塞启动）
    return { lastProject: null, recentProjects: [] }
  }
}

/** 原子写：tmp + rename，断电/被杀不会留下半截文件 */
async function writeState(state: PersistedAppState): Promise<void> {
  const file = stateFilePath()
  const tmp = `${file}.tmp`
  await fsp.writeFile(tmp, JSON.stringify(state, null, 2), 'utf-8')
  await fsp.rename(tmp, file)
}

/**
 * 读写互斥（单飞队列）：所有写操作串行化，且读也排在写后——
 * 否则 setLastProject(null)（closeProject 发起，async readState/writeState
 * 多次让出事件循环）尚未落盘时，渲染层 attachFallbackProject 的
 * getState 插队读到旧值 → 已关闭项目自动复活（2026-10-28 实测）。
 */
let stateOpQueue: Promise<unknown> = Promise.resolve()

function enqueueStateOp<T>(op: () => Promise<T>): Promise<T> {
  const run = stateOpQueue.then(op, op)
  // 队列只承载顺序语义，失败不阻断后续操作（下一个 op 独立执行）
  stateOpQueue = run.catch(() => undefined)
  return run
}

export function registerStateIpc(): void {
  /** 读取应用状态（渲染层启动恢复 / 最近项目菜单数据源）——排在队列尾，确保读到最新写入 */
  ipcMain.handle('app:getState', async (): Promise<PersistedAppState> => enqueueStateOp(() => readState()))

  /**
   * 记录/清除上次打开的项目。
   * projectPath = null 表示关闭项目（清除 lastProject，recent 列表保留——
   * 用户关掉项目不等于想把历史记录也清空）。
   * 写入经队列串行，完成后才返回——渲染层可安全依赖"返回即已落盘"。
   */
  ipcMain.handle('app:setLastProject', async (_event, projectPath: string | null): Promise<PersistedAppState> =>
    enqueueStateOp(async () => {
      const state = await readState()
      if (typeof projectPath === 'string' && projectPath) {
        state.lastProject = projectPath
        state.recentProjects = [
          projectPath,
          ...state.recentProjects.filter((p) => p !== projectPath),
        ].slice(0, MAX_RECENT)
      } else {
        state.lastProject = null
      }
      await writeState(state)
      return state
    }),
  )
}
