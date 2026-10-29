/**
 * 客户端 Canvas 图表渲染器（generate_chart 工具本地化，2026-10 架构下沉）
 *
 * 对齐行业共识（Claude Code/Cline：桌面端工具全本地执行）——图表是纯计算，
 * 无 Key 无服务端依赖，原先 base64 上行 → 云端 matplotlib 渲染 → base64 回传
 * 的链路纯属绕路，且云端 Linux 无中文字体导致图表乱码。
 *
 * 规格：800×500（与原 matplotlib figsize 8×5 dpi100 对齐）、PNG dataURL 输出，
 * 支持 bar / line / pie / scatter，多系列自动配色 + 图例。中文字体直接用系统
 * 字体栈，天然无 matplotlib 的字体配置问题。
 */

const W = 800
const H = 500
const PAD = { top: 44, right: 24, bottom: 56, left: 64 }
const FONT = '13px system-ui, "Microsoft YaHei", "PingFang SC", sans-serif'
const FONT_TITLE = 'bold 16px system-ui, "Microsoft YaHei", "PingFang SC", sans-serif'

/** 系列配色（对比度优先，覆盖至 8 系列） */
const COLORS = ['#4C78A8', '#F58518', '#E45756', '#72B7B2', '#54A24B', '#EECA3B', '#B279A2', '#FF9DA6']

export interface ChartSeries {
  name: string
  data: Array<{ label: string; value: number }>
}

export interface ChartOptions {
  chartType: 'bar' | 'line' | 'pie' | 'scatter'
  title?: string
  xLabel?: string
  yLabel?: string
  data?: Array<{ label: string; value: number }>
  series?: ChartSeries[]
}

/** 渲染图表为 PNG dataURL（data:image/png;base64,...）——与原后端返回结构同构 */
export function renderChartDataURL(opts: ChartOptions): string {
  const canvas = document.createElement('canvas')
  canvas.width = W
  canvas.height = H
  const ctx = canvas.getContext('2d')!

  const allSeries: ChartSeries[] = opts.series?.length
    ? opts.series
    : opts.data?.length
      ? [{ name: opts.title || 'Series', data: opts.data }]
      : []

  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, W, H)

  if (opts.chartType === 'pie') {
    drawPie(ctx, allSeries[0]?.data ?? [], opts.title)
  } else {
    drawAxisChart(ctx, allSeries, opts)
  }

  return canvas.toDataURL('image/png')
}

/* ============ 坐标轴类（bar / line / scatter） ============ */

function drawAxisChart(ctx: CanvasRenderingContext2D, series: ChartSeries[], opts: ChartOptions) {
  const { chartType, title, xLabel, yLabel } = opts
  const plotW = W - PAD.left - PAD.right
  const plotH = H - PAD.top - PAD.bottom

  // 横轴类目并集（多系列按 label 对齐）
  const labels: string[] = []
  for (const s of series) {
    for (const d of s.data) if (!labels.includes(d.label)) labels.push(d.label)
  }
  const values = series.flatMap((s) => s.data.map((d) => Number(d.value) || 0))
  const vMax = Math.max(0, ...values)
  const vMin = Math.min(0, ...values)
  const range = vMax - vMin || 1
  // y 轴 5 段刻度取整
  const step = niceStep(range / 5)
  const yTop = Math.ceil(vMax / step) * step
  const yBot = Math.floor(vMin / step) * step

  // 标题
  if (title) {
    ctx.fillStyle = '#1a1a2e'
    ctx.font = FONT_TITLE
    ctx.textAlign = 'center'
    ctx.fillText(title, W / 2, 28)
  }

  // 网格线 + y 轴刻度
  ctx.font = FONT
  ctx.textAlign = 'right'
  ctx.textBaseline = 'middle'
  const yToPx = (v: number) => PAD.top + plotH * (1 - (v - yBot) / (yTop - yBot))
  for (let v = yBot; v <= yTop + 1e-9; v += step) {
    const y = yToPx(v)
    ctx.strokeStyle = '#e5e7eb'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(PAD.left, y)
    ctx.lineTo(W - PAD.right, y)
    ctx.stroke()
    ctx.fillStyle = '#6b7280'
    ctx.fillText(fmtNum(v), PAD.left - 8, y)
  }

  // x 轴类目标签（过长截断 + 自动抽稀防重叠）
  const labelStep = Math.ceil(labels.length * 14 / plotW)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'top'
  labels.forEach((lb, i) => {
    if (i % labelStep !== 0) return
    ctx.fillStyle = '#6b7280'
    ctx.fillText(truncate(lb, 10), PAD.left + plotW * ((i + 0.5) / labels.length), H - PAD.bottom + 10)
  })

  // 轴标题
  ctx.fillStyle = '#374151'
  if (xLabel) {
    ctx.textAlign = 'center'
    ctx.fillText(xLabel, W / 2, H - 16)
  }
  if (yLabel) {
    ctx.save()
    ctx.translate(16, PAD.top + plotH / 2)
    ctx.rotate(-Math.PI / 2)
    ctx.fillText(yLabel, 0, 0)
    ctx.restore()
  }

  // 数据系列
  series.forEach((s, si) => {
    const color = COLORS[si % COLORS.length]
    if (chartType === 'bar') {
      // 多系列分组柱
      const groupW = plotW / labels.length
      const barW = Math.min(28, (groupW * 0.7) / series.length)
      labels.forEach((lb, i) => {
        const d = s.data.find((x) => x.label === lb)
        if (!d) return
        const v = Number(d.value) || 0
        const x = PAD.left + groupW * i + groupW / 2 - (series.length * barW) / 2 + si * barW
        const y0 = yToPx(0)
        const y1 = yToPx(v)
        ctx.fillStyle = color
        ctx.fillRect(x, Math.min(y0, y1), barW - 1, Math.abs(y1 - y0))
      })
    } else if (chartType === 'line') {
      ctx.strokeStyle = color
      ctx.lineWidth = 2
      ctx.beginPath()
      let started = false
      labels.forEach((lb, i) => {
        const d = s.data.find((x) => x.label === lb)
        if (!d) return
        const x = PAD.left + plotW * ((i + 0.5) / labels.length)
        const y = yToPx(Number(d.value) || 0)
        if (!started) { ctx.moveTo(x, y); started = true } else ctx.lineTo(x, y)
      })
      ctx.stroke()
      // 数据点标记（与 matplotlib marker='o' 对齐）
      labels.forEach((lb, i) => {
        const d = s.data.find((x) => x.label === lb)
        if (!d) return
        const x = PAD.left + plotW * ((i + 0.5) / labels.length)
        const y = yToPx(Number(d.value) || 0)
        ctx.fillStyle = '#ffffff'
        ctx.beginPath()
        ctx.arc(x, y, 4, 0, Math.PI * 2)
        ctx.fill()
        ctx.strokeStyle = color
        ctx.lineWidth = 2
        ctx.stroke()
      })
    } else if (chartType === 'scatter') {
      labels.forEach((lb, i) => {
        const d = s.data.find((x) => x.label === lb)
        if (!d) return
        const x = PAD.left + plotW * ((i + 0.5) / labels.length)
        const y = yToPx(Number(d.value) || 0)
        ctx.fillStyle = color
        ctx.globalAlpha = 0.75
        ctx.beginPath()
        ctx.arc(x, y, 5, 0, Math.PI * 2)
        ctx.fill()
        ctx.globalAlpha = 1
      })
    }
  })

  // 图例（多系列时）
  if (series.length > 1) {
    ctx.font = FONT
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    let lx = PAD.left + 4
    const ly = PAD.top - 16
    for (const s of series) {
      const si = series.indexOf(s)
      ctx.fillStyle = COLORS[si % COLORS.length]
      ctx.fillRect(lx, ly - 5, 10, 10)
      ctx.fillStyle = '#374151'
      ctx.fillText(truncate(s.name, 12), lx + 14, ly)
      lx += 14 + ctx.measureText(truncate(s.name, 12)).width + 16
    }
  }
}

/* ============ 饼图 ============ */

function drawPie(ctx: CanvasRenderingContext2D, data: Array<{ label: string; value: number }>, title?: string) {
  if (title) {
    ctx.fillStyle = '#1a1a2e'
    ctx.font = FONT_TITLE
    ctx.textAlign = 'center'
    ctx.fillText(title, W / 2, 28)
  }
  const cx = W / 2
  const cy = H / 2 + 12
  const r = Math.min(W, H) / 2 - 80
  const total = data.reduce((a, d) => a + (Number(d.value) || 0), 0)

  if (!total) {
    ctx.fillStyle = '#6b7280'
    ctx.font = FONT
    ctx.fillText('无有效数据', cx, cy)
    return
  }

  let angle = -Math.PI / 2
  data.forEach((d, i) => {
    const frac = (Number(d.value) || 0) / total
    const a2 = angle + frac * Math.PI * 2
    ctx.fillStyle = COLORS[i % COLORS.length]
    ctx.beginPath()
    ctx.moveTo(cx, cy)
    ctx.arc(cx, cy, r, angle, a2)
    ctx.closePath()
    ctx.fill()
    // 百分比标注（扇区角度 > 18° 才标，避免挤死）
    if (frac > 0.05) {
      const mid = (angle + a2) / 2
      ctx.fillStyle = '#ffffff'
      ctx.font = FONT
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(`${(frac * 100).toFixed(1)}%`, cx + Math.cos(mid) * r * 0.65, cy + Math.sin(mid) * r * 0.65)
    }
    angle = a2
  })

  // 右侧图例
  ctx.font = FONT
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  const legendX = cx + r + 24
  let ly = cy - data.length * 11 + 8
  data.forEach((d, i) => {
    ctx.fillStyle = COLORS[i % COLORS.length]
    ctx.fillRect(legendX, ly - 5, 10, 10)
    ctx.fillStyle = '#374151'
    ctx.fillText(`${truncate(d.label, 12)} (${fmtNum(Number(d.value) || 0)})`, legendX + 14, ly)
    ly += 22
  })
}

/* ============ 工具函数 ============ */

/** 刻度步长取整（1/2/5×10^n，与 matplotlib 自动刻度同思路） */
function niceStep(raw: number): number {
  if (raw <= 0) return 1
  const exp = Math.floor(Math.log10(raw))
  const base = raw / 10 ** exp
  const nice = base <= 1 ? 1 : base <= 2 ? 2 : base <= 5 ? 5 : 10
  return nice * 10 ** exp
}

function fmtNum(v: number): string {
  return Math.abs(v) >= 1000 ? v.toLocaleString('zh-CN', { maximumFractionDigits: 0 }) : String(Math.round(v * 100) / 100)
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}
