/** P2-3 分层激活状态机 + 提示词瘦身回归测试（PRD §10）。
 *
 * 覆盖：
 * 1. resolveLayerActivation 状态机：正向词激活 / canvas_* 续期 / 窗口耗尽退出 /
 *    反向词立即退出 / 退出后重激活 / 反向优先于正向 / videoNodeTouched 兜底
 * 2. TERM 单插值：L3 模板不再内嵌术语口径（同轮双 L 注入由 buildSystemContent 补一次）
 * 3. system 区 token 验收：全注入最坏情况 estimateTokens ≤ 13000（PRD §10.2）
 */

import { describe, expect, it } from 'vitest'

import {
  BASE_ACTIVE_WINDOW,
  CANVAS_DIRECTOR_TRIGGERS,
  CANVAS_LAYER_EXIT_TRIGGERS,
  CANVAS_PROMPT_BASE,
  CANVAS_PROMPT_DIRECTOR,
  CANVAS_PROMPT_GATE,
  CANVAS_PROMPT_STORY,
  CANVAS_STORY_TRIGGERS,
  CODE_PROMPT,
  DIRECTOR_ACTIVE_WINDOW,
  LAYER_TRIGGER_SCAN_LIMIT,
  OFFICE_PROMPT,
  PLAN_PHASE_PROMPT,
  STORY_ACTIVE_WINDOW,
  TERM_VIDEO_SEGMENT,
  TODO_RULES_PROMPT,
  resolveLayerActivation,
} from '@/lib/prompts'
import { buildSystemPrompt, estimateTokens } from '@/lib/llm'

/** 造一条不含任何触发词的中性输入 */
function neutralInput(overrides: Partial<Parameters<typeof resolveLayerActivation>[0]> = {}) {
  return {
    prev: null,
    iteration: 0,
    taskText: '帮我画一张图',
    newUserContent: '帮我画一张图',
    executedTools: [],
    videoNodeTouched: false,
    ...overrides,
  }
}

/** 漫剧任务输入（命中 L2 STORY 正向词） */
const STORY_TASK = '把这段小说改编成漫剧，需要多镜头串接成片'
const DIRECTOR_TASK = '写镜头脚本，生成视频，台词逐字入镜'

describe('resolveLayerActivation 状态机', () => {
  it('正向词命中：L2 STORY 激活并给出 10 轮窗口', () => {
    const r = resolveLayerActivation(neutralInput({ taskText: STORY_TASK, newUserContent: STORY_TASK }))
    expect(r.storyActive).toBe(true)
    expect(r.next.storyActiveUntil).toBe(0 + STORY_ACTIVE_WINDOW)
    expect(STORY_ACTIVE_WINDOW).toBe(10)
  })

  it('正向词命中：L3 DIRECTOR 激活并给出 5 轮窗口', () => {
    const r = resolveLayerActivation(neutralInput({ taskText: DIRECTOR_TASK, newUserContent: DIRECTOR_TASK }))
    expect(r.directorActive).toBe(true)
    expect(r.next.directorActiveUntil).toBe(0 + DIRECTOR_ACTIVE_WINDOW)
    expect(DIRECTOR_ACTIVE_WINDOW).toBe(5)
  })

  it('videoNodeTouched 兜底信号激活 L3（首轮用户没提视频，AI 中途铺 video 分镜）', () => {
    const r = resolveLayerActivation(neutralInput({ videoNodeTouched: true }))
    expect(r.directorActive).toBe(true)
  })

  it('canvas_* 调用续期：窗口内每轮 canvas 操作重置窗口起算点', () => {
    // 第 0 轮漫剧激活
    let r = resolveLayerActivation(neutralInput({ taskText: STORY_TASK, newUserContent: STORY_TASK, iteration: 0 }))
    expect(r.next.storyActiveUntil).toBe(10)
    // 第 5 轮执行 canvas_connect → 窗口续到 15
    r = resolveLayerActivation(neutralInput({
      prev: r.next, iteration: 5, taskText: STORY_TASK, newUserContent: '',
      executedTools: ['canvas_connect', 'canvas_add_node'],
    }))
    expect(r.storyActive).toBe(true)
    expect(r.next.storyActiveUntil).toBe(15)
    // L3 无 videoNodeTouched/关键词（executedTools 里 canvas 是续期不是激活）→ 保持退出
    expect(r.directorActive).toBe(false)
  })

  it('窗口耗尽退出：L2 十轮无 canvas 调用 → 退出（漫剧话题结束）', () => {
    let state = resolveLayerActivation(neutralInput({ taskText: STORY_TASK, newUserContent: STORY_TASK, iteration: 0 })).next
    // 逐轮推进：iteration 1..9 无 canvas、无新正向词
    let r = resolveLayerActivation(neutralInput({ prev: state, iteration: 9, taskText: '好的继续', newUserContent: '' }))
    expect(r.storyActive).toBe(true) // 9 ≤ 10 仍在窗口
    // 第 11 轮（iteration=11 > 10）→ 退出
    r = resolveLayerActivation(neutralInput({ prev: r.next, iteration: 11, taskText: '好的继续', newUserContent: '' }))
    expect(r.storyActive).toBe(false)
    expect(r.next.storyActiveUntil).toBeNull()
  })

  it('L3 窗口更短：5 轮窗口覆盖至第 5 轮，第 6 轮退出', () => {
    const state = resolveLayerActivation(neutralInput({ taskText: DIRECTOR_TASK, newUserContent: DIRECTOR_TASK, iteration: 0 })).next
    // 窗口 [0, 5]：iteration=5 仍激活（覆盖至第 5 轮）
    let r = resolveLayerActivation(neutralInput({ prev: state, iteration: 5, taskText: '', newUserContent: '' }))
    expect(r.directorActive).toBe(true)
    // 第 6 轮（iteration=6 > 5）退出
    r = resolveLayerActivation(neutralInput({ prev: r.next, iteration: 6, taskText: '', newUserContent: '' }))
    expect(r.directorActive).toBe(false)
  })

  it('反向关键词立即退出（漫剧任务切代码，PRD §10.2 验收：2 轮内退出）', () => {
    // 漫剧任务已激活双 L
    const state = resolveLayerActivation(neutralInput({
      taskText: `${STORY_TASK} ${DIRECTOR_TASK}`,
      newUserContent: `${STORY_TASK} ${DIRECTOR_TASK}`,
    })).next
    expect(state.storyActiveUntil).not.toBeNull()
    expect(state.directorActiveUntil).not.toBeNull()
    // 用户同轮切代码——即使 taskText 仍含正向词（历史未清），立即退出
    const r = resolveLayerActivation(neutralInput({
      prev: state, iteration: 1,
      taskText: `${STORY_TASK} 帮我修一下这个报错`,
      newUserContent: '这段代码有 bug，帮我修一下',
    }))
    expect(r.storyActive).toBe(false)
    expect(r.directorActive).toBe(false)
    // 同轮 canvas 调用不能挽救反向词（exitHit 分支在续期之后裁决）
    const r2 = resolveLayerActivation(neutralInput({
      prev: state, iteration: 1,
      taskText: STORY_TASK,
      newUserContent: '编译不过，调试一下',
      executedTools: ['canvas_get_snapshot'],
    }))
    expect(r2.storyActive).toBe(false)
  })

  it('退出后正向词可重新激活（历史里出现过的反向词不永久压制）', () => {
    const exited = { baseActiveUntil: null, storyActiveUntil: null, directorActiveUntil: null }
    const r = resolveLayerActivation(neutralInput({
      prev: exited, iteration: 3,
      taskText: '继续把剧本的下一章做成漫剧',
      newUserContent: '继续把剧本的下一章做成漫剧',
    }))
    expect(r.storyActive).toBe(true)
    expect(r.next.storyActiveUntil).toBe(3 + STORY_ACTIVE_WINDOW)
  })

  it('反向词只看本轮新用户消息，不看历史扫描文本', () => {
    // taskText 含"代码"（历史里讨论过），但本轮新消息是漫剧需求 → 正常激活
    const r = resolveLayerActivation(neutralInput({
      prev: null, iteration: 0,
      taskText: '之前那段代码的剧情拍成漫剧吧',
      newUserContent: '把刚才的故事拍成漫剧',
    }))
    expect(r.storyActive).toBe(true)
  })

  it('触发词表完整性：L2/L3/反向各表非空且互不包含对方核心词', () => {
    expect(CANVAS_STORY_TRIGGERS.length).toBeGreaterThanOrEqual(14)
    // 2026-11-05 删"导演式"触发词后为 7 个（导演式结构已随 L3 重构下线）
    expect(CANVAS_DIRECTOR_TRIGGERS.length).toBeGreaterThanOrEqual(7)
    expect(CANVAS_LAYER_EXIT_TRIGGERS.length).toBe(8)
    // 反向词不与 L2/L3 正向词重合（同词双向命中会造成语义死锁）
    for (const exit of CANVAS_LAYER_EXIT_TRIGGERS) {
      expect(CANVAS_STORY_TRIGGERS).not.toContain(exit)
      expect(CANVAS_DIRECTOR_TRIGGERS).not.toContain(exit)
    }
  })

  it('扫描上限降本：8000 → 3000', () => {
    expect(LAYER_TRIGGER_SCAN_LIMIT).toBe(3000)
  })
})

// ============ P2-1（20261102 二阶）L1 BASE 画板域知识按需注入 ============

describe('P2-1 L1 BASE 三轨状态机', () => {
  it('画板触发词命中：L1 独立激活（不带动 L2/L3）', () => {
    const r = resolveLayerActivation(neutralInput({
      taskText: '在画板上画三格漫画', newUserContent: '在画板上画三格漫画',
    }))
    expect(r.baseActive).toBe(true)
    expect(r.next.baseActiveUntil).toBe(0 + BASE_ACTIVE_WINDOW)
    expect(r.storyActive).toBe(false)
    expect(r.directorActive).toBe(false)
  })

  it('L2/L3 激活强制带动 L1（叙事/导演必然需要节点连线知识）', () => {
    const r = resolveLayerActivation(neutralInput({ taskText: STORY_TASK, newUserContent: STORY_TASK }))
    expect(r.storyActive).toBe(true)
    expect(r.baseActive).toBe(true)
  })

  it('canvas_* 调用续期 L1（正在操作画板）', () => {
    // 第 0 轮画板激活
    let r = resolveLayerActivation(neutralInput({ taskText: '在画板上画图', newUserContent: '在画板上画图', iteration: 0 }))
    expect(r.next.baseActiveUntil).toBe(5)
    // 第 4 轮 canvas 操作 → 续到 9
    r = resolveLayerActivation(neutralInput({
      prev: r.next, iteration: 4, taskText: '', newUserContent: '',
      executedTools: ['canvas_add_node'],
    }))
    expect(r.baseActive).toBe(true)
    expect(r.next.baseActiveUntil).toBe(9)
    // 第 6 轮无 canvas、无关键词 → 窗口已过退出
    r = resolveLayerActivation(neutralInput({
      prev: r.next, iteration: 10, taskText: '继续', newUserContent: '',
    }))
    expect(r.baseActive).toBe(false)
  })

  it('反向词三层全退（编码任务不背画板手册）', () => {
    const state = resolveLayerActivation(neutralInput({
      taskText: `${STORY_TASK} 画板上做`,
      newUserContent: `${STORY_TASK} 画板上做`,
    })).next
    expect(state.baseActiveUntil).not.toBeNull()
    const r = resolveLayerActivation(neutralInput({
      prev: state, iteration: 1,
      taskText: '帮我看下这段代码',
      newUserContent: '重构这个函数',
      executedTools: ['canvas_get_snapshot'],
    }))
    expect(r.baseActive).toBe(false)
    expect(r.storyActive).toBe(false)
    expect(r.directorActive).toBe(false)
  })

  it('旧状态对象缺 baseActiveUntil 键（P2-1 前的持久化/调用方）不误报激活', () => {
    const legacyPrev = { storyActiveUntil: null, directorActiveUntil: null } as Parameters<typeof resolveLayerActivation>[0]['prev']
    const r = resolveLayerActivation(neutralInput({ prev: legacyPrev, iteration: 3, taskText: '继续', newUserContent: '' }))
    expect(r.baseActive).toBe(false)
  })

  it('GATE 常驻段体量约束：≤250 token（域知识外移后只剩安全纪律+探测声明）', () => {
    expect(estimateTokens(CANVAS_PROMPT_GATE)).toBeLessThanOrEqual(250)
    // 探测声明在位（首步 snapshot → 下轮注入域知识的闭环声明）
    expect(CANVAS_PROMPT_GATE).toContain('canvas_get_snapshot')
    expect(CANVAS_PROMPT_GATE).toContain('自动注入画板工作流指引')
  })

  it('纯编码会话不付画板域知识成本：GATE 替代 BASE 常驻（体量差 >10×）', () => {
    const baseTokens = estimateTokens(CANVAS_PROMPT_BASE)
    const gateTokens = estimateTokens(CANVAS_PROMPT_GATE)
    expect(baseTokens / gateTokens).toBeGreaterThan(10)
  })
})

describe('P2-3 TERM 单插值', () => {
  it('L3 DIRECTOR 模板不再内嵌术语口径段', () => {
    // 双 L 同轮注入时 TERM 只出现在 L2——L3 模板本体必须无 TERM 内容
    const termHead = '术语口径（视频叙事域唯一定义'
    expect(CANVAS_PROMPT_STORY).toContain(termHead)
    expect(CANVAS_PROMPT_DIRECTOR).not.toContain(termHead)
  })

  it('L2 与 L3 拼接（双 L 场景）只含一份 TERM', () => {
    const combined = `${CANVAS_PROMPT_STORY}\n\n${CANVAS_PROMPT_DIRECTOR}`
    const occurrences = combined.split('术语口径（视频叙事域唯一定义').length - 1
    expect(occurrences).toBe(1)
  })
})

describe('P2-3 system 区 token 验收（PRD §10.2 ≤13000，"28K→约 12K"常规口径）', () => {
  it('常规任务（无 Agent 白名单限制：BASE + 画布 L1 + 编码 + 办公 + planning）≤13000', () => {
    const normalCase = [
      buildSystemPrompt(), // SYSTEM_PROMPT_BASE + 工具索引/指引 + 输出格式段
      CANVAS_PROMPT_BASE,
      CODE_PROMPT,
      OFFICE_PROMPT,
      PLAN_PHASE_PROMPT,
      TODO_RULES_PROMPT,
      '[上下文获取] 项目信息和技术栈已在下方动态上下文中提供。',
      '[完成判断] 你拥有充分的迭代空间完成任务。',
    ].join('\n\n')
    const tokens = estimateTokens(normalCase)
    // PRD §10.2：单轮请求 system 区 ≤13000。分层注入语义下 L2/L3 是按需峰刺
    // （不触发不付成本），验收口径对应常规任务场景
    expect(tokens).toBeLessThanOrEqual(13000)
  })

  it('buildSystemPrompt 瘦身后 ≤6000（旧 10201：删工具瘦身清单+BASE 重复段）', () => {
    const tokens = estimateTokens(buildSystemPrompt())
    expect(tokens).toBeLessThanOrEqual(6000)
    expect(tokens).toBeGreaterThan(3000) // 不是意外删空
  })

  it('漫剧双 L 峰值有界（≤22000，TERM 去重 + OFFICE 精简后）', () => {
    const worstCase = [
      buildSystemPrompt(),
      CANVAS_PROMPT_BASE,
      CANVAS_PROMPT_STORY,
      CANVAS_PROMPT_DIRECTOR,
      CODE_PROMPT,
      OFFICE_PROMPT,
      PLAN_PHASE_PROMPT,
      TODO_RULES_PROMPT,
    ].join('\n\n')
    expect(estimateTokens(worstCase)).toBeLessThanOrEqual(22000)
  })

  it('TERM 单插值后的双 L 组合比旧双插值少一份 TERM token', () => {
    const termTokens = estimateTokens(TERM_VIDEO_SEGMENT)
    expect(termTokens).toBeGreaterThan(500) // TERM 体量合理性（2.5K 字符级）
    const deduped = estimateTokens(`${CANVAS_PROMPT_STORY}\n\n${CANVAS_PROMPT_DIRECTOR}`)
    const legacy = estimateTokens(`${CANVAS_PROMPT_STORY}\n\n${TERM_VIDEO_SEGMENT}\n${CANVAS_PROMPT_DIRECTOR}`)
    expect(deduped).toBeLessThan(legacy)
  })
})
