/**
 * 工作流自动分组引擎测试（2026-11-04 方案：连通分量 = .zyflow 文件）。
 *
 * 锁定四个公开行为契约：
 * 1. computeFlowGroups —— 连通分量正确分组，孤立节点自成一组
 * 2. groupSrcFlowVote —— srcFlow 多数决 + 同票取先出现者（大组保留原名的依据）
 * 3. freshBaseFor / pickRepresentNode —— 代表节点命名权重（shot 编号 > 自定义标题），
 *    默认标题（含自动编号「图像节点2」）不参与命名
 * 4. collectZyflowPaths —— 树扫描收集 .zyflow 全集（新名防覆盖用）
 */

import { describe, expect, it } from 'vitest'
import type { Edge, Node } from '@xyflow/react'
import {
  computeFlowGroups,
  groupSrcFlowVote,
  freshBaseFor,
  pickRepresentNode,
  flowFileSlug,
  collectZyflowPaths,
  NODE_TYPE_CN,
} from '../canvas/flowGrouping'

/** 造节点（wf 节点最小结构） */
function mkNode(id: string, data: Record<string, unknown> = {}): Node<Record<string, unknown>> {
  return { id, type: 'wf', position: { x: 0, y: 0 }, data }
}

/** 造边 */
function mkEdge(source: string, target: string): Edge {
  return { id: `e_${source}_${target}`, source, target }
}

/** 分组结果 → 「组内节点 id 集」数组（排序后比对，消除画板序噪声） */
function groupIdsOf(groups: ReturnType<typeof computeFlowGroups>): string[][] {
  return groups
    .map((g) => [...g.ids].sort())
    .sort((a, b) => a[0].localeCompare(b[0]))
}

describe('computeFlowGroups 连通分量分组', () => {
  it('无边时每个节点自成一组（孤立单节点 → 单节点文件）', () => {
    const groups = computeFlowGroups([mkNode('a'), mkNode('b'), mkNode('c')], [])
    expect(groupIdsOf(groups)).toEqual([['a'], ['b'], ['c']])
  })

  it('连线节点合并为一组（A-B-C 链 = 一个文件）', () => {
    const groups = computeFlowGroups(
      [mkNode('a'), mkNode('b'), mkNode('c')],
      [mkEdge('a', 'b'), mkEdge('b', 'c')],
    )
    expect(groupIdsOf(groups)).toEqual([['a', 'b', 'c']])
  })

  it('断开桥接边后 A 与 C 分离（B 归一侧）', () => {
    // A-B-C 链断 A-B：{B,C} 与 {A}
    const groups = computeFlowGroups(
      [mkNode('a'), mkNode('b'), mkNode('c')],
      [mkEdge('b', 'c')],
    )
    expect(groupIdsOf(groups)).toEqual([['a'], ['b', 'c']])
  })

  it('两个独立子图 = 两组', () => {
    const groups = computeFlowGroups(
      [mkNode('a'), mkNode('b'), mkNode('x'), mkNode('y')],
      [mkEdge('a', 'b'), mkEdge('x', 'y')],
    )
    expect(groupIdsOf(groups)).toEqual([['a', 'b'], ['x', 'y']])
  })

  it('菱形连接仍是一组（多路径不重复分组）', () => {
    const groups = computeFlowGroups(
      [mkNode('a'), mkNode('b'), mkNode('c'), mkNode('d')],
      [mkEdge('a', 'b'), mkEdge('a', 'c'), mkEdge('b', 'd'), mkEdge('c', 'd')],
    )
    expect(groups).toHaveLength(1)
    expect(groups[0].ids.size).toBe(4)
  })

  it('指向非 wf 节点的边被忽略（文件节点不参与分组）', () => {
    const groups = computeFlowGroups(
      [mkNode('wf1'), mkNode('wf2')],
      [mkEdge('wf1', 'fileNode'), mkEdge('wf2', 'fileNode')],
    )
    // fileNode 不在 parent 表中——两 wf 节点不会经它间接合并
    expect(groupIdsOf(groups)).toEqual([['wf1'], ['wf2']])
  })
})

describe('groupSrcFlowVote srcFlow 多数决', () => {
  it('多数 srcFlow 胜出（大组保留原文件名）', () => {
    const g = computeFlowGroups(
      [
        mkNode('a', { srcFlow: '旧工作流.zyflow' }),
        mkNode('b', { srcFlow: '旧工作流.zyflow' }),
        mkNode('c', { srcFlow: '新工作流.zyflow' }),
      ],
      [mkEdge('a', 'b'), mkEdge('b', 'c')],
    )[0]
    expect(groupSrcFlowVote(g)).toEqual({ src: '旧工作流.zyflow', votes: 2 })
  })

  it('同票时取先出现者（画板序稳定——命名不抖动）', () => {
    const g = computeFlowGroups(
      [
        mkNode('a', { srcFlow: '甲.zyflow' }),
        mkNode('b', { srcFlow: '乙.zyflow' }),
      ],
      [mkEdge('a', 'b')],
    )[0]
    expect(groupSrcFlowVote(g)?.src).toBe('甲.zyflow')
  })

  it('无任何 srcFlow 返回 null（新组走新名路径）', () => {
    const g = computeFlowGroups([mkNode('a'), mkNode('b')], [mkEdge('a', 'b')])[0]
    expect(groupSrcFlowVote(g)).toBeNull()
  })
})

describe('freshBaseFor / pickRepresentNode 代表节点命名', () => {
  it('shot 编号的 video 节点权重最高（最能代表该工作流）', () => {
    const g = computeFlowGroups(
      [
        mkNode('text1', { nodeType: 'text', title: '剧本设定' }),
        mkNode('shot1', { nodeType: 'video', title: '视频节点', shotIndex: 3 }),
      ],
      [mkEdge('text1', 'shot1')],
    )[0]
    expect(pickRepresentNode(g.nodes)?.id).toBe('shot1')
  })

  it('自定义标题优先于默认标题（图像节点2 是自动编号，不算自定义）', () => {
    const g = computeFlowGroups(
      [
        mkNode('img1', { nodeType: 'image', title: '图像节点1' }),
        mkNode('img2', { nodeType: 'image', title: '办公室短视频封面' }),
      ],
      [mkEdge('img1', 'img2')],
    )[0]
    expect(freshBaseFor(g)).toBe('办公室短视频封面')
  })

  it('全默认标题时兜底类型中文名（首个非 note 节点）', () => {
    const g = computeFlowGroups(
      [
        mkNode('note1', { nodeType: 'note', title: '注释' }),
        mkNode('img1', { nodeType: 'image', title: '图像节点' }),
      ],
      [mkEdge('note1', 'img1')],
    )[0]
    expect(freshBaseFor(g)).toBe(NODE_TYPE_CN.image)
  })

  it('全 note 组兜底「注释」', () => {
    const g = computeFlowGroups([mkNode('n1', { nodeType: 'note', title: '注释' })], [])[0]
    expect(freshBaseFor(g)).toBe('注释')
  })
})

describe('flowFileSlug 文件名清洗', () => {
  it('Windows 非法字符与中文标点归一为连字符', () => {
    expect(flowFileSlug('办公室：短视频（第一集）')).toBe('办公室-短视频-第一集')
  })

  it('NTFS 尾陷阱防护（结尾空格/点剥离）', () => {
    expect(flowFileSlug('片头封面. ')).toBe('片头封面')
  })

  it('emoji 清洗', () => {
    expect(flowFileSlug('🎉庆祝场景')).toBe('庆祝场景')
  })

  it('40 字符截断', () => {
    expect(flowFileSlug('一'.repeat(50)).length).toBeLessThanOrEqual(40)
  })
})

describe('collectZyflowPaths 树扫描', () => {
  it('递归收集全部 .zyflow 路径（防覆盖新名判定用）', () => {
    const tree = {
      name: '.',
      kind: 'dir',
      children: [
        { name: '甲.zyflow', kind: 'file' },
        {
          name: 'design',
          kind: 'dir',
          children: [
            { name: '乙.zyflow', kind: 'file' },
            { name: 'assets', kind: 'dir', children: [{ name: 'a.png', kind: 'file' }] },
          ],
        },
        { name: 'readme.md', kind: 'file' },
      ],
    }
    const out = new Set<string>()
    collectZyflowPaths(tree, out)
    // 集合语义断言（不关心顺序）
    expect(out.size).toBe(2)
    expect(out.has('甲.zyflow')).toBe(true)
    expect(out.has('design/乙.zyflow')).toBe(true)
  })

  it('空树/空目录安全', () => {
    const out = new Set<string>()
    collectZyflowPaths(null, out)
    collectZyflowPaths({ name: '.', kind: 'dir' }, out)
    expect(out.size).toBe(0)
  })
})
