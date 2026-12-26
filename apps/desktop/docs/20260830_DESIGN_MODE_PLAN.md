# Zhiyao Work Design 模式方案

> 版本：v2（2026-08-23 重写）
> 变更：砍掉 UI 设计画板（Puck/tldraw），Design 模式重新定位为 **AI 工作流模式**；模型配置统一由后台管理，不再走 BYOK。

---

## 一、定位与背景

### 1.1 为什么砍掉 UI 设计画板

前期先后尝试了 tldraw 和 Puck 两套 UI 画板方案，经实测均不成立：

| 方案 | 失败原因 |
|------|---------|
| **tldraw** | 基础形状画板，无图层/自动布局/字体边框等精细能力，手动调不如 Figma，AI 画不如直接写代码 |
| **Puck + shadcn/ui** | 8 个固定组件，精细度远低于 Figma；288px 右侧面板装不下 Puck 三栏布局；AI 调 `puck_add_component` 受限于组件 props，远不如 Code 模式直接生成 JSX 灵活 |

**核心矛盾**：Zhiyao Work 定位是"让每一个人都能用 AI 做自己的产品"。在这个定位下——
- 真正的设计师用 Figma（专业工具，画板替代不了）
- 非设计师/开发者用 AI 直接生成代码（Code 模式已能做到）

UI 画板卡在中间：对设计师太弱，对非设计师多余。因此 **UI 界面生成统一收敛到 Code 模式**（Code 模式 + 内置浏览器选中评论修改，比画板更强）。

### 1.2 Design 模式新定位：AI 工作流模式

Design 模式不再做 UI 设计，转为 **AI 图像/视频创作工作流**：

- 集成 [ZeroLu/open-canvas](https://github.com/ZeroLu/open-canvas) 引擎（Cyberbara 内部 canvas 抽离的 local-first 工作流画布）
- 节点式画布编排图像/视频生成（text → image → video → audio）
- **模型配置由后台统一管理**（不走 open-canvas 原生的 BYOK 表单）
- 链注入式人物一致性（上游节点输出注入下游生成）
- AI 可通过 `canvas_*` 工具自动编排工作流

### 1.3 与其他模式的分工

| 模式 | 产出 | 引擎 |
|------|------|------|
| **Work** | 产品 PRD / 文档 | LLM 对话 |
| **Design** | 图像素材 / 视频 / 漫剧短剧 | open-canvas 节点工作流 |
| **Code** | 可运行代码 / UI 界面 | LLM 对话 + 内置浏览器评论改 UI |

产品一条龙：**Work 写 PRD → Design 出图/出视频 → Code 开发**，项目文件系统是三模式唯一桥梁。

---

## 二、核心架构

### 2.1 架构总览

```
┌─────────────────────────────────────────────────────────────┐
│                        Electron 桌面壳                        │
├──────────┬──────────────────────┬───────────────────────────┤
│ LeftSide │   AIPanel（中央对话）  │   RightPanel（工作流标签）  │
│  导航     │   AI 编排工作流        │   open-canvas 节点画布     │
│          │                      │                           │
│ AI工作流  │   canvas_* 工具调用    │   React Flow 节点编辑      │
│ 素材库    │   → 后端执行           │   ← SSE 任务状态回推        │
│ 设计规范  │                      │                           │
│ 模板库    │                      │                           │
├──────────┴──────────────────────┴───────────────────────────┤
│                      IPC（Electron 主进程）                   │
├─────────────────────────────────────────────────────────────┤
│                    FastAPI 后端（apps/server）              │
│  ┌─────────────┐  ┌──────────────┐  ┌────────────────────┐  │
│  │ ModelConfig │  │ 工作流执行服务 │  │ Provider 适配器     │  │
│  │ (后台管理)   │  │ (节点调度+轮询)│  │ (Cyberbara/Replicate)│  │
│  └─────────────┘  └──────────────┘  └────────────────────┘  │
└─────────────────────────────────────────────────────────────┘
```

### 2.2 三大改造模块

open-canvas 原生是 Next.js 应用，集成进 Zhiyao Work 需要三步改造：

| 模块 | open-canvas 原生 | Zhiyao Work 改造方向 | 成本 |
|------|-----------------|----------------|------|
| **前端画布** | Next.js App Router + React Flow | 剥离 Next 依赖，移植到 Vite + RightPanel 标签页 | 中 |
| **执行层** | Next.js API Routes（`/api/execute`） | 迁移到 FastAPI 后端，复用 ModelConfig | 高 |
| **模型配置** | BYOK 表单（用户填 key 存 cookie） | **改为后台 ModelConfig 统一管理** | 中 |

### 2.3 关键设计决策

1. **模型配置后台管理，不走 BYOK**
   - open-canvas 原生让用户在前端填 Cyberbara/OpenRouter/Replicate 的 API Key
   - Zhiyao Work 改为：管理员在后台配置模型（含 API Key），普通用户只选模型不碰 Key
   - 理由：符合 Zhiyao Work"开箱即用"定位；API Key 不暴露给前端更安全；与现有 chat 模型管理统一

2. **执行层迁移到 FastAPI，不在 Electron 主进程**
   - open-canvas 的 `/api/execute` 是服务端逻辑
   - Zhiyao Work 已有 FastAPI 后端，且 chat 调用链路成熟（动态读 base_url + api_key + protocol）
   - 图像/视频模型调用复用这套机制，统一在后台管理

3. **画布前端保留 React Flow**
   - open-canvas 用 `@xyflow/react` 12（React Flow），与 Zhiyao Work 技术栈兼容
   - 节点图模型（note/text/image/video/audio）直接移植

---

## 三、模型配置后台管理（核心改造点）

### 3.1 ModelConfig 表扩展

现有 `model_configs` 表不区分模型类型（全是 chat LLM）。新增 `model_type` 字段区分：

```python
# apps/server/app/models/model_config.py 扩展
class ModelConfig(Base):
    # ... 现有字段保留 ...
    model_name = Column(String(100))        # 如 gpt-4o / nano-banana-pro / seedance-1-lite
    provider = Column(String(30), index=True)  # 扩展枚举（见 3.2）
    base_url = Column(String(255))
    api_key = Column(String(255), nullable=True)
    protocol = Column(String(20), default="openai")  # 扩展枚举（见 3.2）

    # ★ 新增字段
    model_type = Column(String(10), default="chat")  # chat/text/image/video/audio
    # chat  = 对话类 LLM（现有，Work/Code 模式用）
    # text  = 工作流文本节点（LLM，可复用 chat 类）
    # image = 文生图/图生图（Cyberbara/Replicate）
    # video = 文生视频/图生视频（Cyberbara/Replicate）
    # audio = 语音合成/音乐生成（远期）

    # ★ 新增：异步任务轮询配置（image/video 模型专用）
    async_mode = Column(Boolean, default=False)  # True=需轮询任务状态
    poll_interval = Column(Integer, default=3)   # 轮询间隔（秒）
    max_poll_duration = Column(Integer, default=300)  # 最大轮询时长（秒）
```

### 3.2 Provider 与 Protocol 扩展

**provider 字段扩展**（现有 + 新增）：

| provider | 用途 | protocol | 示例 model_name |
|----------|------|----------|----------------|
| openai / anthropic / deepseek / google / mistral / ollama / lmstudio / custom | chat LLM（现有） | openai/anthropic/google | gpt-4o, claude-3.5 |
| **cyberbara**（新增） | 图像/视频生成 | cyberbara | nano-banana-pro, seedance-1-lite |
| **replicate**（新增） | 图像/视频生成 | replicate | stability-ai/sdxl, tencent/hunyuan-video |
| **openrouter**（新增） | 工作流文本节点 | openai | 任意 OpenRouter 模型 |

**protocol 字段扩展**：
- 现有：`openai` / `anthropic` / `google`（同步流式）
- 新增：`cyberbara` / `replicate`（异步任务：创建任务 → 轮询 → 取结果）

### 3.3 后台管理面板扩展

**文件**：`apps/admin/src/views/models/configs.vue`

现有表单增加：
- `model_type` 下拉（chat/text/image/video/audio，默认 chat）
- `async_mode` 开关（仅 image/video 可见）
- `poll_interval` / `max_poll_duration` 输入（仅 async_mode=true 可见）
- 按 model_type 筛选的 tab（全部 / 对话模型 / 图像模型 / 视频模型）

**provider 下拉动态联动**：
- model_type=chat/text → provider 显示 openai/anthropic/openrouter/...
- model_type=image/video → provider 显示 cyberbara/replicate

### 3.4 API Key 安全

- API Key 存数据库（现有机制，`ModelConfig.api_key` 字段）
- **客户端 API 下发时不包含 api_key**（现有 `OUTPUT_FIELDS` 白名单已实现）
- 前端 open-canvas 的 `provider-settings-dialog`（BYOK 表单）**整段删除**
- 工作流执行时，前端只传 `model_id`，后端读 ModelConfig 拿 key 调用

### 3.5 模型目录（Model Catalog）

open-canvas 原生没有 model catalog，每个节点的 model 字符串要手填。Zhiyao Work 改为：
- 后端新增 `GET /api/client/models?type=image` 接口，按 model_type 过滤返回可用模型列表
- 前端节点编辑器的 model 字段改为下拉（从后端拉取），不再手填
- 解决 open-canvas "没有 model catalog" 的已知限制

---

## 四、布局与交互

### 4.1 三栏布局（与 Work/Code 一致）

| 区域 | 内容 | 尺寸 |
|------|------|------|
| **LeftSidebar** | AI 工作流 / 素材库 / 设计规范 / 模板库 | 固定 224px |
| **AIPanel（中央）** | AI 对话（编排工作流） | 全宽 |
| **RightPanel（右侧）** | 工作流标签页（节点画布） | 可拉伸，**工作流标签打开时自动扩展到 480-600px** |

### 4.2 面板宽度自适应

288px 装不下节点编辑器。工作流标签页激活时：
- RightPanel 宽度自动从 288px 扩展到 520px（可配置）
- 切回 task 标签时恢复 288px
- 用户可手动拖拽调整

### 4.3 LeftSidebar 导航（Design 模式）

| 导航项 | 功能 |
|--------|------|
| AI 工作流 | 打开右侧"工作流"标签页 |
| 素材库 | 打开素材库面板（扫描 `design/assets/`） |
| 设计规范 | 打开 `design/spec.md` 编辑 |
| 模板库 | 打开模板库（预设工作流模板） |

### 4.4 AI 驱动工作流的交互流

```
用户在中央 AIPanel 输入"生成一个赛博朋克城市夜景"
     ↓
AI 调用 canvas_add_node({ type: "text", prompt: "赛博朋克城市夜景描述" })
AI 调用 canvas_add_node({ type: "image", model_id: "xxx" })
AI 调 canvas_connect({ from: text节点, to: image节点 })  // 链注入
AI 调 canvas_execute({ nodeId: image节点 })
     ↓
右侧面板自动切到"工作流"标签 + 扩展宽度
     ↓
后端创建图像生成任务 → 轮询 → SSE 回推进度
     ↓
画布上 image 节点显示生成结果
     ↓
AI："已生成赛博朋克城市夜景，需要调整可告诉我"
```

---

## 五、数据模型

### 5.1 画布图模型（移植自 open-canvas）

```typescript
// shared/lib/canvas/types.ts（从 open-canvas 移植）

interface SerializedCanvasGraph {
  nodes: CanvasNode[]
  edges: CanvasEdge[]
}

interface CanvasNode {
  id: string
  type: 'note' | 'text' | 'image' | 'video' | 'audio'
  position: { x: number; y: number }
  data: {
    prompt: string              // 提示词
    modelId?: string            // 后台 ModelConfig.id（替代 open-canvas 的 model 字符串）
    inputJson?: string          // 高级参数（JSON）
    outputUrl?: string          // 生成结果 URL
    outputText?: string         // text 节点输出
    status?: 'idle' | 'running' | 'success' | 'error'
    predictionId?: string       // 异步任务 ID（轮询用）
  }
}

interface CanvasEdge {
  id: string
  source: string  // 上游节点 id
  target: string  // 下游节点 id
}
```

### 5.2 节点类型

| 节点 | 输入 | 输出 | 模型类型 |
|------|------|------|---------|
| **note** | 无 | 无（仅画布注释） | 无 |
| **text** | prompt + 上游文本 | 文本 | chat/text LLM |
| **image** | prompt + 上游图片(URL) | 图片 URL | image 模型 |
| **video** | prompt + 上游图片/视频 | 视频 URL | video 模型 |
| **audio** | prompt + 上游文本 | 音频 URL | audio 模型（远期） |

### 5.3 持久化

```
<project>/
├── design/
│   ├── canvases/
│   │   └── wf_*.canvas.json    ← 工作流画布快照（节点图 JSON）
│   ├── assets/                  ← 生成的图片/视频落地到本地
│   │   ├── img_*.png
│   │   └── vid_*.mp4
│   └── spec.md                  ← 设计规范
```

- 画布 JSON 通过 Electron IPC 写本地文件（复用现有 `canvasPersistence.ts`）
- 生成结果（图片/视频）下载到 `design/assets/`，节点存本地路径 + 远程 URL

---

## 六、执行层

### 6.1 执行流程（迁移到 FastAPI）

open-canvas 的 `app/api/execute/route.ts` 迁移为 FastAPI 端点：

```
POST /api/client/canvas/execute
  body: { nodeId, canvasId, graph(节点+边) }
  → 后端解析节点 + 上游依赖
  → 从 ModelConfig 读 model_id 对应配置
  → 按 protocol 分流调用
  → async_mode=true 则创建任务 + 返回 predictionId
  → 前端轮询 GET /api/client/canvas/poll?predictionId=xxx
```

### 6.2 Provider 适配器（后端新增）

```python
# apps/server/app/services/canvas_providers/

class CyberbaraProvider:
    """Cyberbara 图像/视频生成"""
    async def create_generation(self, config, prompt, media_url, media_kind): ...
    async def query_task(self, config, task_id): ...

class ReplicateProvider:
    """Replicate 图像/视频生成"""
    async def create_prediction(self, config, prompt, media_url): ...
    async def query_prediction(self, config, prediction_id): ...
```

### 6.3 链注入机制（人物一致性核心）

open-canvas 的链注入逻辑移植到后端执行层：

```python
# 执行节点前，收集上游输出
def resolve_node_inputs(node, graph):
    upstream_edges = [e for e in graph.edges if e.target == node.id]
    media_url = None
    context_text = []
    for edge in upstream_edges:
        upstream = find_node(graph, edge.source)
        if upstream.type in ('image', 'video') and upstream.data.outputUrl:
            media_url = upstream.data.outputUrl  # ★ 注入上游图片
        elif upstream.type == 'text' and upstream.data.outputText:
            context_text.append(upstream.data.outputText)  # ★ 注入上游文本
    return media_url, context_text
```

**这是人物一致性的实现基础**：把角色参考图节点连到多个下游 image 节点，参考图 URL 自动注入每个下游生成请求（image-to-image），维持角色外观。

### 6.4 异步任务轮询

图像/视频生成是异步的（创建任务 → 轮询 → 完成）。open-canvas 用前端轮询，Zhiyao Work 改为 **SSE 回推**：

```
前端 canvas_execute(nodeId)
  → 后端创建任务，返回 predictionId
  → 后端开后台协程轮询任务状态
  → 状态变化时通过 SSE 推送（复用现有 /chat/stream 的 SSE 机制）
  → 前端更新节点 status + outputUrl
```

---

## 七、人物一致性方案

### 7.1 能力分层（诚实评估）

| 一致性层级 | 实现方式 | Zhiyao Work 能否做到 |
|-----------|---------|----------------|
| **基础链注入** | 上游参考图 → 下游 image-to-image | ✅ 能（open-canvas 原生支持） |
| **多角度维持** | 同一参考图连多个下游节点 | ✅ 能（节点连线即可） |
| **局部重绘修复** | Inpainting（只改坏掉区域） | ⚠️ 取决于所选模型是否支持 |
| **主体库+三视图锁定** | LibTV 级结构化资产管理 | ❌ 不能（需自建，工程量大） |

### 7.2 一致性瓶颈在模型，不在画布

关键认知：人物一致性的天花板由**所选模型能力**决定，不是画布框架。
- 选 Cyberbara 的 `nano-banana-pro`（支持图生图）→ 一致性不错
- 选纯文生图模型 → 一样会漂移
- 这与 LibTV 的区别是：LibTV 把"主体库+三视图"做成画布级功能，open-canvas 把它留给模型/用户

### 7.3 推荐工作流（中等一致性）

```
[text节点: 角色设定描述]
        ↓
[image节点: 生成角色定妆照]  ← 文生图
        ↓
┌───────┴───────┐
↓               ↓
[image节点]    [image节点]    ← 图生图（注入定妆照）
"角色在街景"    "角色在室内"
```

定妆照作为参考图注入所有下游场景，维持角色外观。这是 open-canvas 链注入能做到的上限。

---

## 八、AI 操控工作流（canvas_* 工具）

### 8.1 工具定义

替换已删除的 `puck_*` 工具，新增 `canvas_*` 工具供 AI 编排工作流：

| 工具 | 作用 |
|------|------|
| `canvas_get_graph` | 获取当前画布的节点+边结构 |
| `canvas_add_node` | 添加节点（type/prompt/modelId） |
| `canvas_update_node` | 修改节点属性 |
| `canvas_delete_node` | 删除节点 |
| `canvas_connect` | 连接两个节点（建立链注入关系） |
| `canvas_execute` | 执行某个节点（触发生成） |
| `canvas_list_models` | 列出可用的图像/视频模型（从后台 ModelConfig 拉） |

### 8.2 AI 自动编排示例

用户："帮我做一个三格分镜，主角是机甲少女"

AI 自动编排：
1. `canvas_list_models({ type: "image" })` → 拿到可用图像模型
2. `canvas_add_node({ type: "text", prompt: "机甲少女角色设定" })` → 角色设定节点
3. `canvas_add_node({ type: "image", modelId: "xxx", prompt: "机甲少女定妆照" })` → 定妆照节点
4. `canvas_connect({ from: text节点, to: 定妆照节点 })`
5. `canvas_execute({ nodeId: 定妆照节点 })` → 生成定妆照
6. 循环添加 3 个场景 image 节点，每个都 connect 定妆照节点（链注入）
7. 依次 execute 三个场景节点

---

## 九、跨模式协同

### 9.1 Work → Design → Code 闭环

```
Work 模式                Design 模式              Code 模式
(写 PRD)                (出图/出视频)            (开发)
   │                        │                       │
   ↓ docs/prd-*.md          ↓ design/assets/*.png    ↓ src/*
   │                        ↓ design/canvases/*.json │
   └────── 项目文件系统（三模式唯一桥梁）──────────────┘
```

### 9.2 上下文自动注入

| 模式 | 自动注入上下文 |
|------|--------------|
| **Design** | `docs/prd-*.md` + `design/spec.md` + `design/assets/` 清单 |
| **Code** | `design/spec.md` + `design/assets/` 清单（引用设计产物） |

### 9.3 资产共享

- Design 生成的图片/视频落地到 `design/assets/`
- Code 模式可直接引用这些素材（`import img from '../design/assets/xxx.png'`）
- Work 模式的 PRD 可被 Design 注入为创作上下文

---

## 十、分阶段实施路线图

### P0：空画布跑通（2-3 天）

- [ ] 安装 `@xyflow/react`
- [ ] 移植 open-canvas 图模型类型（`shared/lib/canvas/types.ts`）
- [ ] 重写 `WorkflowPlaceholder` → `WorkflowCanvas`（空 React Flow 画布）
- [ ] RightPanel 工作流标签页宽度自适应（288 → 520px）
- [ ] 手动添加/拖拽 note 节点验证画布可用

**产出**：能看到空节点画布，可手动添加 note 节点

### P1：节点编辑前端（3-5 天）

- [ ] 移植 open-canvas `canvas-app.tsx`（剥离 Next.js 依赖）
- [ ] 实现 5 种节点类型渲染（note/text/image/video/audio）
- [ ] 节点属性面板（prompt / modelId 下拉 / inputJson）
- [ ] 节点连线（拖拽建立 edge）
- [ ] 画布 JSON 持久化（复用 canvasPersistence.ts）

**产出**：能手动搭建完整工作流（连线、配模型），但还不能执行

### P2：模型配置后台管理（2-3 天）

- [ ] ModelConfig 表扩展 `model_type` + `async_mode` 等字段
- [ ] 后台 configs.vue 增加 model_type / async_mode 表单
- [ ] 新增 `GET /api/client/models?type=image|video` 接口
- [ ] 前端节点 modelId 下拉从后端拉取
- [ ] 新增 `cyberbara` / `replicate` provider 与 protocol

**产出**：管理员可在后台配置图像/视频模型，前端节点可选模型

### P3：执行层（4-6 天，分水岭）

- [ ] 后端新增 `POST /api/client/canvas/execute`
- [ ] 实现 CyberbaraProvider / ReplicateProvider 适配器
- [ ] 链注入逻辑（resolve_node_inputs）
- [ ] 异步任务轮询 + SSE 回推
- [ ] 生成结果下载到 `design/assets/`

**产出**：工作流可真实生图/生视频，链注入一致性可用

### P4：AI 操控工作流（3-4 天）

- [ ] 实现 7 个 `canvas_*` 工具（tools.ts）
- [ ] 更新 DESIGN_MODE_PROMPT（工作流编排指令）
- [ ] 后端 init_db.py 注册 canvas_* 工具到 design 模式
- [ ] AI 自动编排测试

**产出**：AI 能通过对话自动搭建并执行工作流

### P5（可选）：增强

- [ ] 工作流模板库（预设漫剧/短剧模板）
- [ ] 执行队列（多节点排队）
- [ ] 素材库面板（扫描 design/assets/ 缩略图）
- [ ] 局部重绘（Inpainting，取决于模型支持）

---

## 十一、风险点

1. **canvas-app.tsx 是 65KB 巨石组件**：耦合了节点渲染、属性面板、执行轮询等所有逻辑，移植时几乎必然要拆分。

2. **Cyberbara 是默认 provider**：open-canvas 默认走 Cyberbara API。需明确管理员去哪获取 Cyberbara/Replicate key——和 Zhiyao Work"开箱即用"定位有摩擦，需后台预置或文档引导。

3. **open-canvas 处于 alpha**：仓库仅 11 个 commit、2 个月未更新。集成后等于自接维护，不能指望上游修 bug。

4. **一致性天花板明显**：链注入只能达"中等一致性"，复杂多角色场景仍需 ComfyUI（远期，不在本方案范围）。

5. **288px 面板**：节点编辑器需要更宽空间，宽度自适应逻辑需仔细调试，避免与 task 标签页切换时抖动。

---

## 附录：已废弃方案（存档）

### A.1 tldraw 设计画板（已删除）

P0-P2 阶段曾实现 tldraw + 自定义 UI 形状方案，因精细度不足已删除。相关文件（`DesignBoardCanvas.tsx`、`uiShapes.tsx`、`canvasBridge.ts`）已清理。

### A.2 Puck + shadcn/ui 画板（已删除）

曾实现 Puck + 8 个 shadcn 组件方案，因 288px 装不下三栏布局 + AI 受限组件 props，已删除。相关文件（`PuckEditor.tsx`、`PuckConfig.tsx`、`puckBridge.ts`）已清理，`@puckeditor/core` 依赖已卸载。

### A.3 langchain-ai/open-canvas（调研误判）

前期误将 langchain-ai/open-canvas（文档协作画布）当作图像工作流引擎，实际它是文档协作工具且已归档。正确项目是 ZeroLu/open-canvas（图像/视频工作流画布）。
