import { useEffect, useMemo, useState } from 'react'
import { Table } from 'lucide-react'
import { useAppStore } from '@/store/useAppStore'

/**
 * sheet 节点渲染器（PRD §5.2 / C2）
 * - xlsx：readFileBase64 → XLSX.read；csv：readFile 文本 → XLSX.read string
 * - 形态：页签条（当前项高亮）+ 表格网格（表头 brand-soft 底）
 *   + 数值列 mini bar（列内归一化，正绿负红）+ 统计脚注
 * - 节点空间有限：仅渲染前 N 行，统计脚注给出全貌
 */

/** 节点内最多渲染的数据行数（不含表头） */
const MAX_ROWS = 9
/** 判定数值列的阈值：该列（非表头）数字单元格占比 */
const NUMERIC_RATIO = 0.6

interface SheetData {
  /** 工作表名列表 */
  names: string[]
  /** 每表数据（二维数组，首行视为表头） */
  sheets: Record<string, string[][]>
}

interface CellStat {
  isNum: boolean
  ratio: number
  max: number
}

/** 列统计：是否数值列 / 绝对值最大（mini bar 归一化用） */
function colStats(rows: string[][]): CellStat[] {
  const colCount = Math.max(...rows.map((r) => r.length), 0)
  const stats: CellStat[] = []
  for (let c = 0; c < colCount; c++) {
    let nums = 0
    let total = 0
    let max = 0
    for (let r = 1; r < rows.length; r++) {
      const v = rows[r][c]
      if (v === undefined || v === '') continue
      total++
      const n = Number(String(v).replace(/[%,\s]/g, ''))
      if (Number.isFinite(n)) {
        nums++
        max = Math.max(max, Math.abs(n))
      }
    }
    stats.push({ isNum: total > 0 && nums / total >= NUMERIC_RATIO, ratio: total ? nums / total : 0, max })
  }
  return stats
}

export function SheetView({ path }: { path: string }) {
  const project = useAppStore((s) => s.project)
  const [data, setData] = useState<SheetData | null>(null)
  const [failed, setFailed] = useState(false)
  const [tab, setTab] = useState(0)

  useEffect(() => {
    if (!project) return
    let alive = true
    setData(null)
    setFailed(false)
    setTab(0)
    const isCsv = /\.csv$/i.test(path)
    const load = async () => {
      const XLSX = await import('xlsx')
      let wb: import('xlsx').WorkBook | null = null
      if (isCsv) {
        const text = await project.readFile(path)
        wb = XLSX.read(text, { type: 'string' })
      } else {
        const { base64 } = await project.readFileBase64(path)
        wb = XLSX.read(base64, { type: 'base64' })
      }
      if (!alive) return
      const names = wb.SheetNames
      const sheets: Record<string, string[][]> = {}
      for (const name of names) {
        const ws = wb.Sheets[name]
        if (!ws) continue
        const raw = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: '' })
        sheets[name] = raw.map((row) =>
          (Array.isArray(row) ? row : []).map((cell) =>
            cell === null || cell === undefined ? '' : String(cell),
          ),
        )
      }
      if (alive) setData({ names, sheets })
    }
    load().catch(() => {
      if (alive) setFailed(true)
    })
    return () => {
      alive = false
    }
  }, [path, project])

  const rows = useMemo(() => {
    if (!data || data.names.length === 0) return null
    const name = data.names[Math.min(tab, data.names.length - 1)]
    return data.sheets[name] ?? null
  }, [data, tab])

  if (failed) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1 text-zy-text-dim">
        <Table className="h-4 w-4" />
        <span className="text-[11px]">表格解析失败</span>
      </div>
    )
  }

  if (!rows) {
    return (
      <div className="flex h-full items-center justify-center gap-1.5 text-[11px] text-zy-text-dim">
        <span className="h-1 w-1 animate-pulse rounded-full bg-zy-accent" />
        正在读取表格…
      </div>
    )
  }

  const stats = colStats(rows)
  const header = rows[0] ?? []
  const body = rows.slice(1, 1 + MAX_ROWS)
  const totalRows = Math.max(rows.length - 1, 0)

  return (
    <div className="flex h-full flex-col overflow-hidden text-left" aria-label="表格内容">
      {/* 页签条（当前项高亮） */}
      {data && data.names.length > 1 && (
        <div className="flex shrink-0 gap-0.5 overflow-x-auto border-b border-zy-border pb-1">
          {data.names.map((name, i) => (
            <button
              key={name}
              onClick={() => setTab(i)}
              className={`shrink-0 rounded-t px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                i === tab
                  ? 'bg-zy-accent/10 text-zy-accent'
                  : 'text-zy-text-dim hover:bg-zy-bg-soft hover:text-zy-text'
              }`}
            >
              {name}
            </button>
          ))}
        </div>
      )}

      {/* 表格网格 */}
      <div className="nowheel min-h-0 flex-1 overflow-auto">
        <table className="w-full border-collapse text-[10px] leading-tight">
          <thead>
            <tr>
              {header.map((h, i) => (
                <th
                  key={i}
                  className="sticky top-0 z-[1] max-w-[90px] truncate bg-zy-accent-soft px-1.5 py-1 text-left font-medium text-zy-text"
                  title={h}
                >
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {body.map((row, r) => (
              <tr key={r} className="border-b border-zy-border-soft/50">
                {header.map((_, c) => {
                  const v = row[c] ?? ''
                  const st = stats[c]
                  // 数值列：mini bar（列内 |v| 归一化，正绿负红）
                  const n = st?.isNum ? Number(String(v).replace(/[%,\s]/g, '')) : NaN
                  const canBar = st?.isNum && Number.isFinite(n) && v !== '' && st.max > 0
                  return (
                    <td key={c} className="max-w-[90px] truncate px-1.5 py-[3px] align-middle text-zy-text-soft" title={v}>
                      <span className="flex items-center gap-1">
                        {canBar && (
                          <span
                            className={`h-1 shrink-0 rounded-sm ${n >= 0 ? 'bg-zy-green' : 'bg-zy-danger'}`}
                            style={{ width: `${Math.max(3, Math.round((Math.abs(n) / st.max) * 26))}px` }}
                          />
                        )}
                        <span className="truncate">{v}</span>
                      </span>
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* 统计脚注 */}
      <div className="shrink-0 truncate border-t border-zy-border pt-1 text-[10px] text-zy-text-dim">
        {data && data.names.length > 1 && `${data.names.length} 工作表 · `}
        {totalRows} 行 × {header.length} 列
        {totalRows > MAX_ROWS && ` · 已显示前 ${MAX_ROWS} 行`}
      </div>
    </div>
  )
}
