/**
 * 已读行区间合并纯函数群（P2-1 store 提纯：从 useAIStore.ts 机械搬移，行为零变更）。
 * 本文件禁止 import 任何 store——保持纯函数，便于单测（PRD §8.1）。
 */

/** 已读行区间（方案 A 区间合并缓存）：[start, end) 0-based 半开区间，lines 与区间等长 */
export type FileSegment = { start: number; end: number; lines: string[] }

/** 把新区间合并进有序不相交区间集合（相交/无缝相邻即合并；返回新数组，不修改入参） */
export function mergeSegmentInto(segments: FileSegment[], seg: FileSegment): FileSegment[] {
  const merged = [...segments, seg].sort((a, b) => a.start - b.start)
  const out: FileSegment[] = []
  for (const s of merged) {
    const last = out[out.length - 1]
    if (last && s.start <= last.end) {
      const newEnd = Math.max(last.end, s.end)
      const extra = s.end <= last.end
        ? []
        : (s.start <= last.end ? s.lines.slice(last.end - s.start) : s.lines)
      out[out.length - 1] = { start: last.start, end: newEnd, lines: last.lines.concat(extra) }
    } else {
      out.push(s)
    }
  }
  return out
}

/** 判定区间并集是否无缝覆盖 [0, totalLines)（首段起点 0、无洞、末端达 totalLines） */
export function segmentsCoverAll(segments: FileSegment[], totalLines: number): boolean {
  let covered = 0
  for (const s of segments) {
    if (s.start > covered) return false
    covered = Math.max(covered, s.end)
    if (covered >= totalLines) return true
  }
  return covered >= totalLines
}

/** 区间并集按序拼接为文本（行间 \n；并集覆盖全文件时与原文件内容语义一致） */
export function segmentsToContent(segments: FileSegment[]): string {
  let out = ''
  for (const s of segments) {
    if (out.length > 0) out += '\n'
    out += s.lines.join('\n')
  }
  return out
}

/** 从区间集合切片 [start, end)：区间完全覆盖则返回行数组，存在空洞返回 null（调用方落真读） */
export function sliceFromSegments(segments: FileSegment[], start: number, end: number): string[] | null {
  if (end <= start) return []
  let out: string[] = []
  let pos = start
  for (const s of segments) {
    if (pos >= end) break
    if (s.end <= pos) continue
    if (s.start > pos) return null
    const takeEnd = Math.min(s.end, end)
    out = out.concat(s.lines.slice(pos - s.start, takeEnd - s.start))
    pos = takeEnd
  }
  return pos >= end ? out : null
}
