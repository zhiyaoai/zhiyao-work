/* ============================================================
 * 能力矩阵（Capability Matrix）
 * 后台模型配置可声明各模型支持的参数枚举（比例/清晰度/时长），
 * 画板节点按选中模型的 capabilities 动态渲染选项；null/空则
 * 降级到前端默认枚举（兼容存量配置）。对标 OpenRouter
 * supported_parameters / fal.ai model schema 的业界做法。
 * ============================================================ */

/** 后台 ModelConfig.capabilities 的结构 */
export interface ModelCapabilities {
  aspect_ratios?: string[]
  resolutions?: string[]
  durations?: string[]
}

/** by-type 接口返回的模型条目（画板节点参数渲染所需字段） */
export interface CapabilityModelOption {
  id: number
  name: string
  model_name?: string
  capabilities?: ModelCapabilities | null
}

/** 前端默认枚举（后台未配置能力时的降级值，与节点旧选项一致） */
export const DEFAULT_IMAGE_CAPS: Required<ModelCapabilities> = {
  aspect_ratios: ['1:1', '3:4', '4:3', '16:9', '9:16'],
  resolutions: ['1K', '2K', '4K'],
  durations: [],
}

export const DEFAULT_VIDEO_CAPS: Required<ModelCapabilities> = {
  aspect_ratios: ['16:9', '9:16', '1:1'],
  resolutions: ['720p', '1080p'],
  durations: ['5', '10'],
}

/** 解析模型能力：未配置/空 → 降级默认枚举 */
export function resolveCaps(
  model: { capabilities?: ModelCapabilities | null } | null | undefined,
  kind: 'image' | 'video',
): Required<ModelCapabilities> {
  const fallback = kind === 'image' ? DEFAULT_IMAGE_CAPS : DEFAULT_VIDEO_CAPS
  const cap = model?.capabilities
  if (!cap) return fallback
  return {
    aspect_ratios: cap.aspect_ratios?.length ? cap.aspect_ratios : fallback.aspect_ratios,
    resolutions: cap.resolutions?.length ? cap.resolutions : fallback.resolutions,
    durations: cap.durations?.length ? cap.durations : fallback.durations,
  }
}

/** 时长数值排序（"5"/"10"/"15" → 数值序，供下拉按大小排列） */
export function sortedDurations(durations: string[]): string[] {
  return [...durations].sort((a, b) => Number(a) - Number(b))
}

/** 当前值不在合法枚举内时钳到最近合法值；枚举空则原样返回 */
export function clampToOptions(value: string, options: string[]): string {
  if (!options.length) return value
  if (options.includes(value)) return value
  // 数值型（时长）：取数值最接近的合法值
  const nums = options.map((o) => Number(o)).filter((n) => !Number.isNaN(n))
  if (nums.length === options.length && !Number.isNaN(Number(value))) {
    const target = Number(value)
    let best = nums[0]
    for (const n of nums) {
      if (Math.abs(n - target) < Math.abs(best - target)) best = n
    }
    return String(best)
  }
  return options[0]
}
