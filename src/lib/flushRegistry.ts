/**
 * 编辑器 flush 注册表：解决「debounce 未触发就保存」的竞态。
 * UniverEditor(600ms)/PptEditor(800ms) 编辑后延迟写回 store；
 * 若用户在延迟窗口内 Ctrl+S/点保存，saveBinaryFile 会读到旧缓存导致丢编辑。
 * 编辑器挂载时按文件路径注册 flush 函数，保存入口先 await flushEditor 再读缓存。
 */
type FlushFn = () => void | Promise<void>

const flushers = new Map<string, FlushFn>()

/** 编辑器挂载时注册（每次 effect 重建重复注册为覆盖，无副作用） */
export function registerFlusher(path: string, fn: FlushFn): void {
  flushers.set(path, fn)
}

/** 编辑器卸载时注销，避免闭包引用已销毁实例 */
export function unregisterFlusher(path: string): void {
  flushers.delete(path)
}

/** 保存前调用：触发该文件编辑器的立即写回并等待完成（未注册则为 no-op） */
export async function flushEditor(path: string): Promise<void> {
  const fn = flushers.get(path)
  if (fn) await fn()
}
