# Zhiyao Work 增强方案 PRD：智能工作流 / 多Key并发 / 沉浸模式

| 字段 | 值 |
|---|---|
| 文档版本 | v1.0 |
| 创建日期 | 2026-08-27 |
| 产品 | Zhiyao Work（Electron + React 客户端）/ apps/server（FastAPI 后端）/ apps/admin（Vue 管理后台） |
| 范围 | 设计模式工作流增强、模型多 API Key 并发、三模式沉浸模式 |
| 状态 | 待评审 |

---

## 0. 背景与目标

Zhiyao Work 定位为「AI 驱动的全能工作台」，已实现 Work / Code / Design 三大模式。当前在三个方面存在提升空间：

1. **设计模式工作流**：节点画布已具备基础能力（5 类节点、6 类参考边、SSE 执行），但在智能化（剧本→视频一键生成）、执行效率（无并行调度）、交互便捷度、视频一致性方面不足。
2. **模型并发能力**：每个模型仅支持单 API Key，对话/生图/生视频串行，无法利用多 Key 提升吞吐与容灾。
3. **沉浸体验**：三模式均为固定三栏布局，AI 对话占据中央主区，用户内容浏览/编辑空间受限，缺少专注模式。

本 PRD 将上述三项需求合并规划，统一设计数据模型、状态管理与交付节奏，使三者产生协同效应。

### 0.1 核心目标

| 编号 | 目标 | 衡量指标 |
|---|---|---|
| G1 | 设计模式支持剧本→分镜→视频端到端编排 | 一键生成 10 镜头短视频，人工干预步数 ≤ 3 |
| G2 | 工作流执行支持依赖感知并行 | N 个独立镜头节点执行耗时较串行降低 ≥ 50%（N≥4） |
| G3 | 跨镜头角色一致性可量化 | 同角色跨镜头人脸相似度 ≥ 0.85 |
| G4 | 单模型支持多 API Key 并发 | 4 Key 并发下吞吐 ≥ 单 Key 的 3 倍 |
| G5 | 三模式提供沉浸模式 | 切换沉浸模式 ≤ 1 次快捷键，AI 挂件拖动响应 ≤ 16ms |

---

## 1. 需求一：设计模式工作流增强

### 1.1 现状与缺陷（基于代码实证）

| 维度 | 现状实现 | 缺陷 |
|---|---|---|
| 画布引擎 | `@xyflow/react`，5 类节点 `text/note/image/video/audio` | — |
| 边语义 | 6 类参考边 `character/style/scene/prop/reference/context` | 仅参考注入，无条件分支/循环/参数传递 |
| 执行入口 | `runGraph()` → `POST /api/client/canvas/execute`，SSE 流式 | 全量下发，前端无拓扑排序，无并行分层 |
| 执行模式 | 全量执行 + 单节点执行（递归收集上游依赖） | 独立节点串行，耗时随镜头数线性增长 |
| AI 协同 | `canvasBridge` 单例 + 7 个 `canvas_*` 工具 | 单步操作，无多步 Pipeline 编排 |
| 模板 | `canvas_apply_template` 静态预设 | 无「剧本→分镜→节点」动态编排 |
| 角色一致性 | `character` 边传递参考图 URL，后端 weave 进 prompt | 无 LoRA/IP-Adapter 绑定，无首帧锚定，跨镜头脸崩 |
| 节点创建 | 右键空白 + 拖到空白快速连线 + 2×2 批量变体 | 无批量节点生成、无节点库拖拽、无快捷键体系 |
| 实时感知 | SSE 仅 `node_start/node_success` | 无生成中进度预览，用户干等 |
| 资产复用 | `assets_dir` 单 board 相对路径 | 无全局角色/场景/道具库 |

### 1.2 前沿项目对标

| 项目 | 借鉴点 |
|---|---|
| ComfyUI | DAG 拓扑排序 + 依赖感知并行；workflow.json 可移植；Group 子图封装 |
| n8n / Dify / Coze | 可视化编排 + 条件分支 + 子流程 + DSL 描述 |
| MovieFlow / BigBanana AI Director | 一键剧本→短剧；资产库复用；分镜表驱动 |
| AI 视频前沿 | 剧本→分镜→概念图→I2V→TTS→合成；LoRA/IP-Adapter/首帧锚定 |

**核心启示**：执行层学 ComfyUI（DAG 并行），编排层学 Dify（条件分支），产品层学 MovieFlow（一键+资产库）。

### 1.3 功能需求

#### FR-1.1 脚本→画布一键生成（智能）

**描述**：用户输入小说/剧本文本，系统自动拆分镜头表、生成分镜节点、连接参考边、填充 prompt。

**新增 AI 工具**：`canvas_script_to_storyboard`

**输入参数**：
```typescript
{
  script: string,                    // 剧本文本
  style?: '短剧' | '漫剧' | '电影' | '电商' | '口播' | 'MV',
  shot_count?: number,               // 目标镜头数（可选，LLM 自动估算）
  character_lock?: boolean,          // 是否启用角色锁定（默认 true）
  default_models?: {                 // 节点默认模型，缺省用 board 全局默认
    image?: string, video?: string, audio?: string
  }
}
```

**执行流程**：
1. LLM 解析剧本 → 输出结构化镜头表（JSON）：每镜含 `shot_id / scene / characters[] / camera(景别+运镜) / dialogue / duration / prompt`
2. 批量生成 `video` 节点（复用 `canvas_add_nodes` 批量版，见 FR-1.4）
3. 自动布局（dagre 层次布局算法）
4. 根据镜头表 `characters`/`scene` 自动连 `character`/`scene` 边到资产节点
5. 自动填充每节点 prompt（运镜 + 景别 + 对白 + 参考注入描述）
6. 返回镜头表预览，用户可微调后「生成全片」

**验收**：输入 2000 字剧本，30s 内生成 ≥ 8 个分镜节点并完成自动连线，prompt 填充完整。

#### FR-1.2 资产库系统（智能 + 准确）

**描述**：全局角色/场景/道具库，可跨 board 复用，绑定一致性配置。

**数据模型**（后端新增 `assets` 表）：
```sql
CREATE TABLE canvas_assets (
  id          VARCHAR PRIMARY KEY,
  user_id     BIGINT NOT NULL,
  asset_type  VARCHAR(20) NOT NULL,   -- character / scene / prop / style
  name        VARCHAR(100) NOT NULL,
  description TEXT,                    -- 角色外貌描述（一致性约束）
  reference_url VARCHAR(500),          -- 参考图
  lora_id     VARCHAR(100),            -- 绑定 LoRA（可选）
  ip_adapter_config JSONB,             -- IP-Adapter 配置（可选）
  metadata    JSONB,                   -- 附加元数据
  created_at  TIMESTAMP DEFAULT NOW(),
  updated_at  TIMESTAMP DEFAULT NOW()
);
```

**前端**：
- 右侧 `RightPanel` 新增 `assets-library` 标签页（区别于现有单 board 的 `assets`）
- 资产卡片拖入画布 → 自动生成带 `character/style` 边的引用节点
- 资产编辑面板：上传参考图、填写描述、绑定 LoRA ID

**验收**：同一角色资产在 3 个不同 board 引用，生成结果人脸相似度 ≥ 0.85。

#### FR-1.3 DAG 依赖感知并行执行（快速）

**描述**：执行引擎按拓扑排序分层，同层独立节点并行执行。

**前端改动**（[WorkflowCanvas.tsx](apps/desktop/src/components/design/WorkflowCanvas.tsx)）：
- `runGraph` 执行前先对 `execute_node_ids` 做拓扑分层
- 请求体新增 `parallel: true` 与分层信息

**后端改动**（`canvas/execute`）：
```python
async def execute_canvas(graph, execute_node_ids, parallel=False):
    if parallel:
        layers = topological_layers(graph, execute_node_ids)
        for layer in layers:
            results = await asyncio.gather(*[
                run_node(node, upstream_outputs) for node in layer
            ], return_exceptions=True)
            # 单节点失败不阻断同层其他节点
    else:
        # 兼容现有串行逻辑
```

**SSE 新增事件**：`node_progress`（生成中预览/进度百分比）、`layer_start`/`layer_done`

**验收**：4 个独立 image 节点并行执行，总耗时 ≤ 串行的 40%。

#### FR-1.4 批量节点生成与快捷操作（快速）

**新增 AI 工具**：`canvas_add_nodes`（复数）
```typescript
{
  nodes: Array<{
    type: CanvasNodeType,
    title?: string,
    prompt?: string,
    position?: { x: number, y: number }  // 缺省则 dagre 自动布局
  }>,
  auto_layout?: boolean  // 默认 true
}
```

**快捷键体系**（在 [App.tsx](apps/desktop/src/App.tsx) 全局快捷键中扩展，仅 design 模式生效）：
- `Ctrl+D`：复制选中节点（带边）
- `Ctrl+Shift+拖拽`：复制并保留连接
- `Tab`：从选中节点向下快速连线新建节点
- `Space+拖拽`：平移画布
- `F`：聚焦选中节点

**节点库面板**：左侧悬浮面板，预设组合（「角色对白镜头」「口播镜头」「产品展示」），拖入展开多节点。

**验收**：从镜头表一次生成 10 节点并自动布局 ≤ 2s；快捷键复制节点响应 ≤ 100ms。

#### FR-1.5 实时进度与内联调整（便捷）

**SSE `node_progress` 事件**：
```json
{ "event": "node_progress", "node_id": "n1", "progress": 45, "preview_url": "..." }
```
节点内显示进度条 + 中间预览图（如有）。

**内联重生成**：生成结果上方加「微调 prompt → regenerate」按钮，仅重跑当前节点（复用 `handleExecuteNode` 单节点执行）。

**A/B 对比**：`imageOutputs[]` / `videoHistory[]` 支持并排对比，一键设为主选。

**质量评估 + 自动重试**：生成后后端返回 `consistency_score`（0-1），低于阈值（默认 0.7）自动 regenerate，最多 3 次。

**验收**：生成中可见进度条与中间预览；单节点 regenerate 不影响其他节点；低分自动重试 ≤ 3 次。

#### FR-1.6 角色一致性引擎（准确）

**三重一致性机制**：

1. **资产绑定**：`character` 边注入时，后端根据资产 `lora_id`/`ip_adapter_config` 自动加载对应模型
2. **首帧锚定（Chain Continuity）**：
   - 新增边类型 `continuity`：上一 `video` 节点末帧 → 下一 `video` 节点首帧
   - 后端 I2V 调用传 `first_frame` 参数
3. **风格锁**：`style` 边 + 风格 LoRA，全片统一画风

**数据模型扩展**（[types.ts](apps/desktop/src/lib/canvas/types.ts)）：
```typescript
export type CanvasEdgeType =
  | 'character' | 'style' | 'scene' | 'prop'
  | 'reference' | 'context'
  | 'continuity'  // 新增：首帧锚定
```

**验收**：5 镜头连续叙事，同角色跨镜头人脸相似度 ≥ 0.85，服装/发型无突变。

---

## 2. 需求二：多 API Key 并发模型配置

### 2.1 可行性结论

**完全可行。** 工程量中等，易用性可设计良好。推荐渐进式落地：先 `api_keys[]` + 轮询，再叠加熔断与健康监控。

### 2.2 数据模型

**后端 ModelConfig 扩展**（apps/server）：
```python
class ApiKeyEntry(BaseModel):
    key: str
    weight: float = 1.0
    max_concurrent: int | None = None    # 单 key 并发上限
    status: Literal["healthy", "unhealthy", "cooldown"] = "healthy"
    fail_count: int = 0
    cooldown_until: float | None = None
    rpm_limit: int | None = None         # 供应商 RPM 限制
    rpm_used: int = 0                    # 当前窗口已用

class ModelConfig(BaseModel):
    # 兼容旧字段
    api_key: str | None = None
    # 新增
    api_keys: list[ApiKeyEntry] = []
    key_pool_strategy: Literal["round_robin", "least_used", "weighted"] = "round_robin"
    enable_concurrent: bool = True       # 是否启用并发（生图/生视频批量并行）
```

### 2.3 KeyPool 实现（服务端单例）

**核心逻辑**：
- **选择策略**：`round_robin`（默认）/ `least_used`（最少在途）/ `weighted`（按权重）
- **熔断器**：连续 3 次错误 → 标记 `unhealthy`，60s 冷却
- **升级冷却**：连续失败时指数退避（60s → 120s → 300s）
- **并发控制**：每 key 在途请求数，超过 `max_concurrent` 则跳过
- **RPM 计数**：滑动窗口统计，超 `rpm_limit` 自动跳过
- **自动恢复**：冷却到期自动恢复 `healthy`
- **错误分类**：4xx（key 问题→熔断）/ 5xx·超时（供应商问题→不熔断，仅重试到其他 key）

**chat.py 改造**（[chat.py](apps/server/app/api/client/chat.py)）：
```python
async def chat_stream(model_id, ...):
    key_entry = await keypool.acquire(model_id)
    try:
        async with httpx.AsyncClient(timeout=...) as client:
            async with client.stream("POST", url,
                headers={"Authorization": f"Bearer {key_entry.key}"}, ...) as resp:
                async for chunk in resp.aiter_bytes():
                    yield chunk
    except (httpx.HTTPStatusError) as e:
        if 400 <= e.response.status_code < 500:
            await keypool.report_failure(model_id, key_entry,熔断=True)
        else:
            await keypool.report_failure(model_id, key_entry, 熔断=False)
        # 自动 failover 到下一个 key 重试
        async for chunk in chat_stream(model_id, ...):
            yield chunk
    finally:
        await keypool.release(model_id, key_entry)
```

### 2.4 生图/生视频批量并发

**图片批量变体**：`numVariants=4` 时，从 KeyPool 取 4 个 key 并行跑 4 变体，速度 ≈ 4 倍。
**视频多镜头并行**：配合 FR-1.3 DAG 并行，每个镜头节点从 KeyPool 取独立 key 并发执行。

**前提**：多 API Key 是 FR-1.3 并行调度的基座。

### 2.5 管理后台（apps/admin）

**模型编辑页**：
- `api_keys` 多输入框（动态增删）
- 每行：key（脱敏显示）/ 权重 / 并发上限 / 健康状态指示灯（绿/黄/红）
- 操作：手动禁用/启用、立即重置冷却

**健康仪表盘**（新增页面）：
- 每 key 调用量曲线、错误率、当前状态、冷却剩余时间
- Key 池整体可用率、总吞吐
- 告警配置：key 异常通知（邮件/Webhook）、可用 key < 阈值告警

### 2.6 验收标准

| 项 | 指标 |
|---|---|
| 吞吐 | 4 有效 key，吞吐 ≥ 单 key 3 倍 |
| 容灾 | 单 key 失效，用户无感自动切换 |
| 熔断 | 连续 3 次错误 60s 内不再使用该 key |
| 恢复 | 冷却到期自动恢复 |
| 日志 | key 在日志中脱敏（仅显示后 4 位） |

---

## 3. 需求三：三模式沉浸模式

### 3.1 现状与可行性

**现状**：三模式布局完全一致——`LeftSidebar(224px) + AIPanel(中央全宽) + RightPanel(288px, 默认隐藏)`。AI 对话固定占据中央主区，内容浏览/编辑空间受限。

**可行性**：三模式沉浸均可行。

| 模式 | 可行性 | 工作量 | 说明 |
|---|---|---|---|
| Code | ✅ 最易 | 低 | EditorArea 已支持代码编辑，中右合并即用，AI 改挂件 |
| Design | ✅ 较易 | 中 | WorkflowCanvas 已具备全屏画布能力，左侧悬浮工具，AI 改挂件 |
| Work | ✅ 需补能力 | 中高 | 需新增 Excel/PDF/PPT/Txt 预览器（当前仅代码+图片） |

### 3.2 沉浸模式定义

#### FR-3.1 Work 沉浸模式

**布局**：
- 左侧栏：文件目录（保留，可折叠）
- 中右合并：文件浏览与编辑区（全宽），支持 Excel / PDF / PPT / Txt / Markdown / 图片
- AI 挂件：右下角悬浮，可拖动，点击弹出对话框（含当前任务历史聊天）

**需新增文件预览器**（[EditorArea](apps/desktop/src/components/EditorArea) 目录扩展）：
| 类型 | 方案 | 编辑性 |
|---|---|---|
| Excel (.xlsx/.xls/.csv) | SheetJS (xlsx) 解析 + 手写表格组件 或Luckysheet | 只读预览 / 可选编辑 |
| PDF | pdf.js (mozilla) 渲染 | 只读 |
| PPT (.pptx) | 后端转 PDF 或 前端 pptxjs 解析 | 只读 |
| Txt/Markdown | 现有 CodeEditor + MarkdownRenderer | 可编辑 |
| 图片 | 现有 ImageViewer | 只读 |

**`EditorArea` 改造**：当前 [EditorArea.tsx](apps/desktop/src/components/EditorArea/EditorArea.tsx) 仅判断 `isImageFile`，需扩展为按扩展名分发到对应预览器。

#### FR-3.2 Code 沉浸模式

**布局**：
- 左侧栏：文件目录（保留，可折叠）
- 中右合并：代码浏览与编辑区（全宽），复用 EditorArea（CodeEditor + DiffView + ImageViewer + ChangesPanel）
- AI 挂件：右下角悬浮，可拖动，点击弹出对话框

**改动最小**：EditorArea 已具备全部代码编辑能力，仅需布局重组 + AI 挂件化。

#### FR-3.3 Design 沉浸模式

**布局**：
- 全页面画板：WorkflowCanvas 占满（已有 `ReactFlow` 全屏能力）
- 左侧悬浮工具面板：节点库 / 模板 / 资产库（可收起为图标条）
- AI 挂件：右下角悬浮，可拖动

### 3.3 AI 挂件（通用组件）

**新增组件**：`AIFloatingWidget`

**功能**：
- 默认位置：右下角（距右/底各 24px）
- 可拖动：鼠标拖拽改变位置，位置持久化到 localStorage（按模式隔离）
- 点击：弹出对话框浮层（含当前任务历史聊天 + 输入框）
- 拖动时吸附：靠近屏幕边缘自动吸附
- 状态指示：流式输出中显示脉冲动画，有新消息显示红点
- 收起：对话框可最小化回挂件，挂件可隐藏（快捷键唤回）

**对话框浮层**：
- 复用现有 [AIPanel](apps/desktop/src/components/AIPanel/AIPanel.tsx) 核心逻辑（消息列表、输入、ReAct 循环、工具调用）
- 尺寸：默认 420×600，可拉伸
- 位置：默认挂件上方，可拖动独立移动

**数据复用**：挂件与对话框共享 `useAIStore` 状态（currentConversationId / messages / isStreaming），与三模式现有 AI 逻辑无缝衔接。

### 3.4 状态管理扩展

**useAppStore 新增**：
```typescript
interface AppState {
  // ... 现有字段
  immersive: boolean                    // 是否沉浸模式
  setImmersive: (v: boolean) => void
  aiWidgetOpen: boolean                 // AI 挂件对话框是否展开
  setAiWidgetOpen: (v: boolean) => void
  aiWidgetPosition: Record<Mode, {x: number, y: number}>  // 挂件位置（按模式隔离）
  setAiWidgetPosition: (mode: Mode, pos: {x: number, y: number}) => void
}
```

**布局组件改造**：三模式 Layout 根据 `immersive` 切换布局：
- `immersive === false`：现有三栏（保持向后兼容）
- `immersive === true`：Work/Code → 左栏 + 合并编辑区 + 挂件；Design → 全屏画布 + 悬浮工具 + 挂件

### 3.5 快捷键

在 [App.tsx](apps/desktop/src/App.tsx) 全局快捷键中新增：
- `Ctrl+Shift+I`：切换沉浸模式（Toggle）
- `Ctrl+Shift+A`：切换 AI 挂件对话框（Toggle）
- `Ctrl+B`：折叠/展开左侧栏（已有，沉浸模式同样适用）

### 3.6 验收标准

| 项 | 指标 |
|---|---|
| 切换沉浸 | `Ctrl+Shift+I` ≤ 100ms 完成布局切换，无闪烁 |
| AI 挂件拖动 | 响应 ≤ 16ms（60fps），边缘吸附生效 |
| 挂件位置 | 刷新后按模式恢复上次位置 |
| Work 预览 | Excel/PDF/PPT 打开 ≤ 2s，滚动流畅 |
| 对话框 | 含历史聊天，流式输出正常，工具调用正常 |
| 向后兼容 | 非沉浸模式行为与现状完全一致 |

---

## 4. 技术架构与依赖关系

### 4.1 三项需求的协同

```
多 API Key 并发（需求二）
        │
        ├── 是 ──> DAG 并行调度（FR-1.3）的基座
        │          └─> 批量节点并行执行（FR-1.4）
        │          └─> 质量评估自动重试（FR-1.5）
        │
        └── 支撑 ─> 脚本→全片一键生成（FR-1.1）

沉浸模式（需求三）
        └── 与需求一/二解耦，独立交付
            └─> AI 挂件化提升三模式专注体验
```

**关键依赖**：多 API Key 必须先于 DAG 并行调度落地，否则并行节点受单 key RPM 限制无法真正加速。

### 4.2 技术选型

| 需求 | 技术 | 说明 |
|---|---|---|
| DAG 拓扑分层 | 自研（Kahn 算法） | 轻量，无需引入库 |
| 自动布局 | dagre | React Flow 生态推荐 |
| Excel 预览 | SheetJS (xlsx) + 自绘表格 | 或 Luckysheet（支持编辑） |
| PDF 预览 | pdf.js (mozilla) | 行业标准 |
| PPT 预览 | 后端 LibreOffice 转 PDF | 前端渲染复杂，转 PDF 复用 pdf.js |
| AI 挂件拖动 | react-draggable 或自研 pointer events | 自研更轻量 |
| KeyPool | 自研（asyncio） | 无合适开源库完全匹配 |

### 4.3 数据库变更汇总

| 表 | 变更 |
|---|---|
| `canvas_assets`（新增） | 全局资产库 |
| `models`（扩展） | 新增 `api_keys JSONB` / `key_pool_strategy` / `enable_concurrent` |
| `canvas_boards`（扩展） | 新增 `asset_refs JSONB`（board 引用的资产 ID） |

---

## 5. 优先级与里程碑

### 5.1 优先级

| 优先级 | 需求 | 理由 |
|---|---|---|
| P0 | 需求二 多 API Key（Phase 1-2） | 并行能力基座，阻塞需求一 |
| P1 | FR-1.3 DAG 并行 + FR-1.4 批量节点 | 直接提升工作流效率 |
| P1 | 需求三 沉浸模式（三模式） | 独立交付，用户感知强 |
| P2 | FR-1.1 脚本→画布 + FR-1.2 资产库 | 智能化核心，依赖并行基座 |
| P2 | FR-1.6 一致性引擎 | 准确性，依赖资产库 |
| P3 | FR-1.5 实时进度 + 自动重试 | 体验打磨 |

### 5.2 里程碑

| 里程碑 | 内容 | 周期 |
|---|---|---|
| M1 | 多 API Key Phase 1-2（数据模型 + KeyPool + 熔断 + chat.py 接入 + 生图批量并发） | 3-4 周 |
| M2 | 沉浸模式三模式 + AI 挂件 + Work 预览器 | 3-4 周（与 M1 并行） |
| M3 | DAG 并行调度 + 批量节点 + 快捷键 | 2-3 周 |
| M4 | 脚本→画布 + 资产库 + 一致性引擎 | 3-4 周 |
| M5 | 实时进度 + 质量评估自动重试 + Admin 仪表盘 | 2 周 |

---

## 6. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| 供应商 TOS 禁止多 key 轮询 | 法律/封号 | 优先用官方更高 RPM 套餐；多 key 仅作容灾；KeyPool 支持单 key 模式 |
| 单 key 仍有 RPM/TPM 限制 | 并发无效 | KeyPool 内置 RPM 计数，超限自动跳过 |
| Office 预览器性能差 | Work 沉浸体验差 | PDF 用 pdf.js 虚拟化；Excel 大文件分页加载；PPT 转后端异步 |
| PPT 转 PDF 后端依赖 LibreOffice | 部署复杂 | Docker 镜像内置；或降级为「仅支持 .pdf 导出后预览」 |
| 角色一致性 LoRA 训练成本高 | FR-1.6 难落地 | 先用 IP-Adapter（无需训练）+ 首帧锚定；LoRA 作为高阶能力 |
| DAG 并行后 SSE 事件乱序 | 前端状态错乱 | 事件携带 `layer` 与 `node_id`，前端按 ID 路由更新 |
| 沉浸模式与现有布局兼容 | 回归风险 | `immersive` 默认 false，渐进切换；保留三栏模式 |
| 多 key 成本归集 | 财务对账难 | 按 key 记录调用量，后台仪表盘按 key 归集成本 |

---

## 7. 开放问题

1. **Excel 预览是否需要可编辑**？若需编辑，Luckysheet 体积较大（~2MB），是否接受？建议 P0 只读，P2 评估编辑。
2. **资产库 LoRA 管理**：LoRA 文件存储位置（本地 / 对象存储）？训练入口是否在产品内？建议 P2 单独立项。
3. **沉浸模式是否设为默认**？建议默认关闭，用户主动开启；新用户引导中介绍。
4. **多 key 并发对 credits 计费的影响**：并发生成是否按实际成功次数计费？建议成功才扣费，失败重试不重复扣。

---

## 附录 A：关键代码位置索引

| 关注点 | 文件 |
|---|---|
| 画布类型定义 | `apps/desktop/src/lib/canvas/types.ts` |
| 画布桥接 | `apps/desktop/src/lib/canvasBridge.ts` |
| 画布组件 | `apps/desktop/src/components/design/WorkflowCanvas.tsx` |
| AI 工具定义 | `apps/desktop/src/lib/tools.ts` |
| 设计状态 | `apps/desktop/src/store/useDesignStore.ts` |
| 应用状态 | `apps/desktop/src/store/useAppStore.ts` |
| AI 状态 | `apps/desktop/src/store/useAIStore.ts` |
| 三模式布局 | `apps/desktop/src/components/modes/{Work,Code,Design}ModeLayout.tsx` |
| 左侧栏 | `apps/desktop/src/components/modes/LeftSidebar.tsx` |
| 右侧面板 | `apps/desktop/src/components/modes/RightPanel.tsx` |
| AI 对话面板 | `apps/desktop/src/components/AIPanel/AIPanel.tsx` |
| 编辑区 | `apps/desktop/src/components/EditorArea/EditorArea.tsx` |
| 全局快捷键 | `apps/desktop/src/App.tsx` |
| 后端对话流 | `apps/server/app/api/client/chat.py` |
| 后端画布执行 | `apps/server/app/api/client/canvas.py`（推测） |
| Admin API | `apps/admin/src/api/index.ts` |

---

*本 PRD 基于代码库实证调研 + 前沿项目研究形成，所有现状描述均有对应源码依据。*
