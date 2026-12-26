# Zhiyao Work 全方位优化方案 PRD：问题修复 / 代码规范 / 请求响应 / AI 工具链 / Prompt 体系

| 字段 | 值 |
|---|---|
| 文档版本 | v1.0 |
| 创建日期 | 2026-09-17 |
| 产品 | Zhiyao Work（Electron + React 客户端）/ apps/server（FastAPI 后端）/ apps/admin（Vue 管理后台） |
| 分析范围 | 项目文件结构、代码规范、前后台与后端请求响应、AI 工具构造、AI 工具调用、AI 调用工具的 Prompt 提示、潜在问题与风险 |
| 状态 | 待评审 |
| 依据 | 全量代码实证调研（三端核心文件逐一阅读，关键疑点已在源码中复核定位） |

---

## 0. 执行摘要

### 0.1 项目全景

Zhiyao Work 是一款对标 Trae 的「AI 驱动全能工作台」，采用三端分离架构：

| 子系统 | 技术栈 | 定位 |
|---|---|---|
| **Zhiyao Work**（客户端） | Electron 43 + React 19 + Zustand 5 + Vite 5 + CodeMirror 6 + React Flow 12 | 用户桌面端。画板（Canvas）为唯一外壳，承载办公/编码/图像视频创作三类场景；内置 48 个 AI 工具 + ReAct 循环引擎 |
| **apps/server**（后端） | FastAPI + SQLAlchemy 2.0（异步 aiomysql）+ MySQL + JWT | 统一 LLM 网关（三协议流式代理 + 多 Key 池）+ 积分计费 + 会员/支付/运营闭环 + 画布工作流执行 |
| **apps/admin**（管理后台） | Vue 3 + Ant Design Vue 4 + Pinia + Vite 5 | 模型配置、Key 池健康监控、用户/积分/支付/运营管理，18 个页面 |

核心数据流：

```
用户输入 → 客户端 useAIStore.send()（ReAct 主循环）
  → buildContext + buildSystemContent（phase 相关提示词）
  → buildLLMMessages（老化 + 三级压缩 + auto-compact）
  → POST /api/client/chat/stream（SSE 流式）
  → 后端：工具四道过滤 → 系统提示词注入 → KeyPool 取 Key → 三协议转发上游 LLM
  → 客户端解析 content/thinking/tool_calls 事件
  → executeToolBatch（浏览器/文件写串行，读类并行）→ 48 组 handler / MCP 远程调用
  → <tool_result> + <meta> 协议回传 → 下一轮循环（上限 300 迭代）
```

### 0.2 问题全景与优先级矩阵

本次调研共发现 **58 项**可优化点，按「用户可感知影响 × 修复成本」分级：

| 级别 | 数量 | 定义 | 代表问题 |
|---|---|---|---|
| **P0（必须修）** | 8 | 功能性 bug / 安全隐患，影响正确性或资金安全 | internal 消息被过滤致守卫机制失效；admin 状态枚举不一致；API Key 明文入库；canvas assets_dir 任意路径读写 |
| **P1（应该修）** | 18 | 体验缺陷 / 可维护性陷阱 / 中等安全风险 | 流超时误标"已停止"；MCP 30s 超时无重试；双轨请求层提示词双维护；积分调整非原子；token 存 localStorage |
| **P2（建议修）** | 22 | 性能优化 / 代码规范 / 工程卫生 | refLines O(N×E)；快照无分页；ToolCall.args 类型不精确；临时文件入库；README 漂移 |
| **P3（长期规划）** | 10 | 架构演进方向 | Redis 化内存态；Alembic 迁移工具；多实例部署 |

---

## 1. 三端现状与核心链路复核

### 1.1 客户端（Zhiyao Work）核心机制

- **画板为唯一外壳**：`CanvasWorkbench.tsx` 为应用主布局，经三轮架构演进（三模式平行 → Design 工作流画布 → 批次 C/D 扁平化），当前无双实例概念。
- **双层节点体系**：制品节点（type='board'，10 种 kind：doc/sheet/ppt/mind/chart/ui/code/browser/terminal/wf）与工作流节点（type='wf'，6 种：text/note/image/video/audio/stitch）同画布平铺，统一存于 `useBoardStore`。
- **8 种语义边**：character/style/scene/prop/reference/context/continuity/shot，对标 Midjourney `--cref/--sref` 与即梦 `@图片N` 语法。
- **状态切分**：`useBoardStore`（数据域，持久化 .zyboard）与 `useFlowGraphStore`（执行域，SSE 执行与 canvasBridge API）分离。

### 1.2 后端（apps/server）核心机制

- **双引擎策略**：同步 PyMySQL（仅启动建表/DDL）+ 异步 aiomysql（请求处理），启动后释放同步池。
- **手写迁移体系**：`_migration_flags` 标记表 + 一次性 DDL + `SHOW COLUMNS` 检查补列（约 30 项）+ 枚举扩展，无 Alembic。
- **三协议流式转发**：OpenAI 兼容 / Anthropic（含 Prompt Caching）/ Google，统一 SSE 输出 + 15s 心跳。
- **KeyPool**：round_robin/least_used/weighted 三策略，4xx 连续 3 次熔断（60s→120s→300s 升级退避），RPM 滑动窗口，调用流水落库。

### 1.3 管理后台（apps/admin）核心机制

- 18 个页面覆盖：仪表盘（含 DAU/ARPU/留存等高级指标）、用户、智能体、模板、会员/订单/积分包/消耗统计、模型配置、Key 健康仪表盘、工具目录、支付/认证设置、四大运营模块。
- 纯 SVG 图表（零图表库依赖），模型配置支持 11 提供商 × 7 协议 × 多 Key 池 × 能力矩阵。

---

## 2. 项目文件结构分析

### 2.1 顶层结构现状

```
zhiyao-work/
├── apps/desktop/                  # 客户端（Electron + React）
├── apps/admin/           # 管理后台（Vue）
├── apps/server/           # 后端（FastAPI）
├── .smoke-home/             # 冒烟测试产物（遗留）
├── .trae/                   # Trae 工作文档
├── PRD-ZhiyaoWork增强方案.md    # 前一份 PRD
└── PRD-ZhiyaoWork全方位优化方案.md  # 本文档
```

### 2.2 问题清单

| 编号 | 问题 | 位置 | 严重度 |
|---|---|---|---|
| S-1 | **临时/调试文件入库**：`tmp-bad-action-no-iframe.js`、`tmp-bad-probe-no-iframe.js`、`ce-diag-out.txt`、`debug.log`、`_smoke_univer_exports.mjs` 散落在 Zhiyao Work 根目录 | `apps/desktop/` | P2 |
| S-2 | **构建产物入库**：`dist/`、`dist-electron/`、`vite.config.js` + `vite.config.d.ts`（TS 编译残留）、`tsconfig.*.tsbuildinfo` 同时存在于三个子项目，`.gitignore` 覆盖不全 | 三端 | P2 |
| S-3 | **运行时产物入库**：`apps/server/_stitch_smoke_out/`（4 个 mp4）、`.pytest_cache/`、全部 `__pycache__/`（含 .pyc 二进制） | `apps/server/` | P2 |
| S-4 | **目录命名不一致**：子目录 `Zhiyao Work` 与 `apps/admin`、`apps/server` 大小写/连字符风格不统一，Windows 下无感，Linux CI 检出即踩坑 | 顶层 | P2 |
| S-5 | **客户端巨型文件**：`useAIStore.ts` 约 4000+ 行、`WorkflowCanvas.tsx` 承载 6+ 组件、`BoardCanvas.tsx` 527 行；虽已从 5622 行巨文件拆出 tools 目录，但 store 层拆分未完成 | `apps/desktop/src/` | P1 |
| S-6 | **`.smoke-home/`、`.trae/find-docx.ps1` 等 IDE 专属文件**混入仓库 | 顶层 | P3 |

### 2.3 优化方案

**FR-S1 仓库卫生专项**

1. 三端 `.gitignore` 统一补齐：`*.tsbuildinfo`、`vite.config.js`、`vite.config.d.ts`、`_stitch_smoke_out/`、`.pytest_cache/`、`__pycache__/`、`*.log`、`tmp-*`、`ce-diag-*`、`_smoke_*`、`.smoke-home/`。
2. `git rm --cached` 清理已入库产物（保留 dist 若作为发版渠道则移入 release 分支或制品库）。
3. 顶层新增 `CONTRIBUTING.md` 约定三端目录结构与命名规范（可选，不强制）。

**FR-S2 客户端 store 拆分（对齐 tools 拆分先例）**

参照 `tools.ts` 拆分模式（5622 行 → tools/ 目录 7 组 handler），将 `useAIStore.ts` 拆为：

```
src/store/ai/
├── index.ts              # 组合导出（保持 useAIStore 引用兼容）
├── contextCache.ts       # conversationContext 区间缓存（L84-298，纯逻辑无 store 依赖）
├── compression.ts        # 老化 + 三级压缩 + dropOrphanToolResults（纯函数）
├── summarize.ts          # auto-compact + per-step 摘要（callLLMLightweight 封装）
├── sseParser.ts          # handleStreamChunk + readSSE（纯函数）
├── reactLoop.ts          # send() 主循环（保持薄壳，依赖注入上述模块）
└── types.ts              # TaskSession / ToolStep 等本域类型
```

**验收**：
- `git ls-files | grep -E "(tmp-|ce-diag|debug\.log|tsbuildinfo|_pycache_|\.pyc)"` 输出为空。
- `useAIStore.ts` 单文件 ≤ 800 行，拆分后 `npm run lint`（tsc --noEmit）零错误。

---

## 3. 代码规范与质量

### 3.1 现状评价

三端代码质量整体较高：注释密度大且保留问题复盘（"第 N 轮实测"）、防御性编程贯穿、类型体系基本完整（admin 端 types 620+ 行）。但存在以下规范问题：

### 3.2 问题清单

| 编号 | 问题 | 位置 | 严重度 |
|---|---|---|---|
| C-1 | **ToolCall.args 类型不精确**：声明 `Record<string, string>` 但运行时承载对象/数组（代码注释自认），全链路 `as unknown as` 断言维持，重构时易引入隐性类型事故 | `apps/desktop/src/lib/tools/shared.ts` | P1 |
| C-2 | **死代码**：`executeTools`（tools.ts L1014-1022）串行执行且不传 streamMode/signal，与 executeToolBatch 语义不一致，疑似遗留；`useWfTheme` 的 legacy 分支在批次 D 后已无宿主 | `apps/desktop/src/lib/tools.ts`、`WorkflowCanvas.tsx` | P2 |
| C-3 | **硬编码脱节**：`parseToolCalls` 无标签兜底名单（knownTools）仅 13 个工具，后加的 browser_*/canvas_* 等 30+ 工具不享受该兜底 | `apps/desktop/src/lib/tools.ts` L96 | P2 |
| C-4 | **缩进错乱**：MCP 分支（tools.ts L925-1003）多余嵌套 block 与顶格 `}`，可读性差 | `apps/desktop/src/lib/tools.ts` | P3 |
| C-5 | **admin 端绕过 API 分层**：`/admin/dashboard/advanced`、`/admin/users/{id}/detail`、订单 fulfill/close/refund 四组接口在视图中直接 `import request` 调用，破坏"接口清单单点可查"约定 | `apps/admin/src/views/` 多处 | P2 |
| C-6 | **admin 端 user 启停走全量 PUT**：手工拼装整条用户记录提交，并发编辑时存在覆盖风险（对比模型模块"只传 status"的部分更新模式更优） | `apps/admin/src/views/users/index.vue` | P1 |
| C-7 | **后端 README 漂移**：仍写"密码 admin123 / POST /login 旧端点 / SQLAlchemy 同步模式"，与现状（强密码校验、验证码/OAuth 登录、异步双引擎）不符；admin README 同样泄露默认凭据且结构树过时 | `apps/server/README.md`、`apps/admin/README.md` | P1（含安全成分） |
| C-8 | **前端守卫与 store 双轨解析**：路由守卫手动 `JSON.parse(localStorage.user)` 而非复用 Pinia store，逻辑重复易漂移 | `apps/admin/src/router/index.ts` | P2 |
| C-9 | **Vue 响应式写法欠稳**：`statusTogglingIds` 用 `ref(new Set())`，`.has()` 触发的更新在部分版本下不可靠 | `apps/admin/src/views/models/configs.vue` | P3 |
| C-10 | **两处边去重口径不一致**：`parseBoardFile` 去重键是 (source,target,edgeType)，`connectNodes` 运行时去重还比较 sourceHandle/targetHandle——(source,target,edgeType) 相同但 handle 不同的边可多条落盘、hydrate 时被静默去重丢失 | `apps/desktop/src/store/useBoardStore.ts` | P1 |

### 3.3 优化方案

**FR-C1 ToolCall.args 类型修正**

```typescript
// shared.ts 修正
export interface ToolCall {
  id: string
  name: string
  args: Record<string, unknown>   // string → unknown，如实反映运行时
  // ...
}
```
同步消除全链路 `as unknown as` 断言（tsc 会逐一指出断点）。**这是一次性迁移成本，但杜绝未来重构的隐性事故**。

**FR-C2 死代码清理**

- 确认 `executeTools` 无引用后删除；有引用则统一迁移到 `executeToolBatch`。
- 删除 `useWfTheme` legacy 分支。
- `parseToolCalls` 的 knownTools 改为从 `TOOL_HANDLERS` 的 `Object.keys()` 动态派生。

**FR-C3 admin API 分层收口**

将四处视图直调接口下沉到对应 API 模块（dashboard.ts / user.ts / payment.ts），视图层禁止直接 import request。

**FR-C4 边去重口径统一**

`parseBoardFile` 与 `connectNodes` 统一以 `(source, target, edgeType, effSourceHandle)` 四元组为去重键；hydrate 时若发现同三元组多 handle 的边，保留权重最高的一条并写 warning 日志。

**验收**：
- `npm run lint`（三端各自）零错误零警告；grep `as unknown as` 在 apps/desktop/src 结果为零（或逐一注释豁免理由）。
- admin 视图文件中 `import request` 出现次数为 0。
- 构造 (source,target,edgeType) 相同、handle 不同的两条边 → 落盘 → 重启 hydrate 后仅剩一条且与运行时行为一致。

---

## 4. 前后台与后端的请求响应

### 4.1 现状架构

客户端存在**双轨请求层**：

| 轨道 | 路径 | 用途 |
|---|---|---|
| 主轨 | `callLLM` → `fetch(${API_BASE_URL}/api/client/chat/stream)` | ReAct 主循环（含 custom_model 也经后端转发） |
| 辅轨 | `llm/index.ts` chatStream → 8 provider 直连（浏览器 dev 经 /llm-proxy） | 直连配置场景；此层内嵌 SYSTEM_PROMPT + TOOL_DEFINITIONS |

后端响应规范：`{code, message, data}` 统一格式；SSE 事件流（content/thinking/tool_calls/tool_progress/done/error/conversation_id）；错误统一脱敏（状态码 + 简短提示）；15s SSE 心跳防代理掐连接。

admin 端：axios 实例（30s 超时）+ Bearer 注入 + 401 全局登出 + 错误统一 toast。

### 4.2 问题清单

| 编号 | 问题 | 位置 | 严重度 |
|---|---|---|---|
| R-1 | **双轨请求层提示词双维护**：`llm/index.ts` 的 SYSTEM_PROMPT 拼接 TOOL_DEFINITIONS，主循环走后端由后端注入模式提示词；两套体系并存，工具定义变更时易漂移（callLLMLightweight 已踩过 mode 污染坑） | `apps/desktop/src/lib/llm/index.ts` vs 后端注入 | **P0** |
| R-2 | **internal 消息被过滤，守卫机制疑似失效**：`buildLLMMessages` L3928 `if (m.internal && m.role === 'user' && !m.content.includes('<tool_results>')) continue`——原意过滤旧 transient 执行指令，但后续加入的全部事实注入（解析失败回传、空响应事实、token 预算提醒、软上限提示、探索预算、同错复发指引）均 `internal: true` 且不含 `<tool_results>`，按此条件在下一轮构建时被丢弃，与"注入后下一轮 LLM 可见"的设计目的直接矛盾 | `apps/desktop/src/store/useAIStore.ts:3928` | **P0** |
| R-3 | **流超时误标为用户主动停止**：120s 流超时调用 `ctrl.abort()`，外层 catch 以 `AbortError` 判 aborted → status='done' + '(已停止)'。网络卡顿与用户点击停止不可区分 | `useAIStore.ts:2479-2487、2950-2960` | P1 |
| R-4 | **MCP 调用 30s 固定超时偏短且无重试**：爬虫/批量查询类 MCP 工具常超 30s；结果硬截断 8000 字符无 has_more 提示，模型无从知晓被截断 | `apps/desktop/src/lib/tools.ts` MCP 分支 | P1 |
| R-5 | **admin 积分调整非原子**：`updateUser` 与 `adjustUserCredits` 两个串行请求，第二个失败造成"资料已改、积分未调"中间态；credits 字段也在表单可传，两处入口易混淆 | `apps/admin/src/views/users/index.vue` | P1 |
| R-6 | **admin 无 token 刷新机制**：refreshToken API 已封装但从未调用，token 过期即强制重登 | `apps/admin/src/api/auth.ts` | P2 |
| R-7 | **后端扣费失败静默**：流后 `_save_assistant_and_charge` 扣费失败仅记日志不上报，done 事件 credits_consumed=0 可能与用户感知不符 | `apps/server/app/api/client/chat.py` | P2 |
| R-8 | **时区漂移风险**：调度器 `DATE_SUB(NOW(), INTERVAL ...)` 依赖 DB 时区与 UTC 一致，MySQL 默认 SYSTEM 时区时订单过期判断可能偏差 8 小时 | `apps/server/app/utils/scheduler.py` | P2 |
| R-9 | **admin 公告过期判定跨时区偏差**：提交时 `new Date().toISOString()`（转 UTC），展示侧字符串截断比较，跨时区部署"已过期"判定可能偏 8 小时 | `apps/admin/src/views/operation/announcements.vue` | P2 |
| R-10 | **审批串行队列累计超时**：一轮 4 条 modify 命令且用户离开时，第 4 条需等 180s 才开始 60s 倒计时，期间 ReAct 循环整体阻塞 | `apps/desktop/src/lib/tools/commandApproval.ts:396-414` | P1 |

### 4.3 优化方案

**FR-R1 提示词单源化（P0）**

原则：**工具定义与系统提示词只允许一个源**。方案：

1. `llm/index.ts` 的 SYSTEM_PROMPT 改为引用 `tools/definitions.ts` 导出的同一份 TOOL_DEFINITIONS（若已如此则消除其余拼接差异）；辅轨仅保留"直连协议适配"职责，删除其自带的场景提示词拼接。
2. 后端 mode_configs 表的系统提示词定位为"平台侧人设/规则"，与客户端"工具说明书"职责分离，拼接顺序固化并在两端文档化：`后端模式提示词 → Agent 人设 → 用户记忆规则 → 客户端工具说明书 + 场景指引`。
3. 增加 CI 校验脚本：grep 两处 TOOL_DEFINITIONS 引用是否同源。

**FR-R2 internal 消息语义拆分（P0，最高优先）**

先做**运行时验证**：在 send() 循环中打印事实注入消息（如 w1-6 解析失败回传）是否出现在下一轮 `buildLLMMessages` 输出中。

确认过滤后，修复方案：

```typescript
// 消息类型新增语义标记，区分两类 internal 消息
interface ChatMessage {
  // ...
  internal?: boolean
  /** 一次性 transient 指令：仅本轮生效，下一轮构建时丢弃（旧执行指令） */
  transient?: boolean
}
```

- 旧执行指令类：改标 `transient: true`，保留 L3928 过滤逻辑（条件改为 `m.transient`）。
- 事实注入类（解析失败回传/空响应事实/token 预算/软上限/探索预算/同错复发指引）：`internal: true` 但 `transient` 不设 → 不被过滤，正常参与下一轮。
- 审计全部 `internal: true` 的写入点，逐个归类（预计 6-8 处）。

**验收**：注入软上限提示后，下一轮请求体（DevTools Network 中 messages 数组）包含该消息；解析失败回传后下一轮 AI 不再重复同样的解析失败（对照修复前基线）。

**FR-R3 超时语义区分**

```typescript
// 流超时使用独立标记而非复用 abort
let streamTimedOut = false
const resetStreamTimer = () => { /* ...超时回调中: streamTimedOut = true; ctrl.abort() */ }
// 外层 catch：
if (err.name === 'AbortError' && streamTimedOut) {
  // 网络超时：status='error'，提示"网络中断/生成超时，可点击重试"
} else if (aborted) {
  // 用户主动停止：status='done' + '(已停止)'
}
```

**FR-R4 MCP 调用增强**

- 超时提至 120s（或按后端 mcp_servers 表配置化）；失败对 5xx/超时重试 1 次。
- 截断时 meta 补 `has_more: true, err_code: 'E_MCP_TRUNCATED'`，与内置工具协议对齐，让模型可决策"换更窄的查询"。

**FR-R5 admin 积分调整原子化**

后端新增 `POST /admin/users/{id}/adjust` 复合接口（更新资料 + 调整积分同事务），或前端将两请求顺序反过来（先调积分后改资料）并在失败时回滚提示。推荐前者。用户编辑表单中移除 credits 只读字段，避免双入口。

**FR-R10 审批并行化**

`requestCommandApproval` 改为支持多条 pending 并存（`pendingCommandApprovals: ApprovalRequest[]`），UI 渲染卡片列表；或保持串行但把队尾等待上限压缩为"总时长 ≤ 90s，超出自动拒绝整批"。

**验收汇总**：
- R1：修改工具定义文案后，直连模式与后端中转模式的 AI 行为一致。
- R2：见 FR-R2。
- R3：拔网线复现流超时 → 消息显示"生成超时"而非"已停止"。
- R4：调用一个 >30s 的 MCP 工具成功返回；超 8000 字结果带截断标记。
- R10：AI 一轮发 4 条命令 → 4 张审批卡同屏可见，各自独立倒计时。

---

## 5. AI 工具构造（工具定义 / 注册 / 路由 / 审批）

### 5.1 现状架构

48 个内置工具按 7 组分发（fileOps 8 / terminal 5 / browser 11 / interaction 3 / office 9 / canvas 10 / agents 2）+ MCP 动态工具（`mcp__{server}__{tool}`）。三层构造：

1. **TOOL_DEFINITIONS**（Markdown 说明书，注入 system prompt）
2. **getToolsSchema(mode)**（OpenAI FC schema 数组，画板模式全量下发零过滤，运行时守卫兜底）
3. **getToolCatalog()**（中文标签目录，登录后上报后端，消除前后台双维护）

路由链：abort 检查 → edit_document 枚举启发式 → path 别名容错（11 个别名）→ validateToolArgs（Schema 校验，缺参即拒省一轮往返）→ TOOL_HANDLERS 查表 → default 分支走 MCP。

审批：三级分类（白名单约 50 条正则优先 → 黑名单拦截 → 默认 modify）+ 复合命令拆分聚合 + 三档模式（manual/auto/full）+ 串行队列 + 60s 超时 + bash→PowerShell 翻译。

### 5.2 问题清单

| 编号 | 问题 | 位置 | 严重度 |
|---|---|---|---|
| T-1 | **MCP 工具不受前端参数校验**：schema 未登记则跳过校验，MCP 工具传错参数只能到远端才失败，浪费一轮往返且错误信息可能不含自纠线索 | `apps/desktop/src/lib/tools.ts` L704 | P1 |
| T-2 | **MCP 工具不进 ToolCatalog**：admin 工具管理页看不到 MCP 工具目录，AI 的 getToolIcon 也没有 MCP 映射 | `definitions.ts` L1314 | P2 |
| T-3 | **edit_document 枚举启发式（14 条规则）与 schema description 双轨维护**：启发式规则散在 executeOneInner，schema 中的描述另写一份，新增 operation 时两处都要改 | `apps/desktop/src/lib/tools.ts` L805-842 | P2 |
| T-4 | **path 别名容错（ARG_ALIASES 11 个）掩盖模型传参错误**：容错提升鲁棒性的同时，模型学不到正确参数名（每轮都靠别名救回），可在 meta.ext 中回显"实际使用的参数名"供模型自学习 | `apps/desktop/src/lib/tools.ts` L440-451 | P3 |
| T-5 | **浏览器工具串行链无超时上界**：11 个浏览器工具串行执行，单条无独立超时（依赖 webview 侧），极端场景一条卡死拖住整链 | `useAIStore.ts` executeToolBatch | P2 |
| T-6 | **危险命令黑名单无法覆盖 PowerShell 全部破坏性 cmdlet**（如 `Format-Volume`、`Clear-RecycleBin -Force`、`Stop-Computer`），当前依赖"未命中白名单即审批"兜底，但 full 模式下黑名单是唯一防线 | `commandApproval.ts` L92-148 | P1（安全） |
| T-7 | **UserChoiceCard 跳过发送空串**：`resolveUserChoice('')` 以空 user 消息触发新一轮，模型可能困惑 | `UserChoiceCard.tsx` L69 | P2 |
| T-8 | **ToolFeedbackCard 图标/名称映射不全**：getToolIcon/getDisplayName 仅覆盖 7 个基础工具，48 个工具中其余显示通用扳手/英文名（有 getToolCatalog 中文标签却未复用） | `ToolFeedback.tsx` | P3 |

### 5.3 优化方案

**FR-T1 MCP 工具本地校验**

`loadMcpToolSchemas()` 拉取的 schema 本身含 parameters JSON Schema，`validateToolArgs` 增加分支：工具名以 `mcp__` 开头时，用远端 schema 做同款校验（缺必填/类型不匹配 → E_MISSING_ARG/E_SCHEMA，附实际传参名集合）。

**FR-T2 MCP 目录上报**

`getToolCatalog()` 增加 MCP 分组：从已启用的 MCP schema 缓存派生 `{ name: mcp__server__tool, label: server 名 · 工具名 }`；ToolFeedback 图标映射兜底为 `mcp__` 前缀 → Plug 图标。

**FR-T6 黑名单增补 + full 模式收敛**

1. 黑名单补 PowerShell 破坏性 cmdlet 族：`Format-Volume|Clear-RecycleBin|Stop-Computer|Restart-Computer|Remove-PSDrive|Clear-Disk|Initialize-Disk|Reset-ComputerMachinePassword`、注册表写入（`reg add`/`Set-ItemProperty HKLM`）、计划任务持久化（`schtasks /create`、`Register-ScheduledTask`）。
2. **full（全部自动）模式重新定义**：dangerous 级在 full 模式下仍拦截（当前已拦截则确认），并在设置页文案明示"全部自动=modify 级免审，危险命令仍需确认"。

**FR-T7 跳过占位符**

```typescript
onSkip={() => resolveUserChoice('（用户跳过了此问题，请基于现有信息继续）')}
```

**FR-T8 图标映射复用目录**

`getToolIcon/getDisplayName` 改为从 `getToolCatalog()` 的 label 映射派生，新增工具自动获得中文名。

**验收**：
- 传错参数调用 MCP 工具 → 本地即返回 E_MISSING_ARG 附参数名，不发起远端请求。
- full 模式下执行 `Format-Volume` → 弹红色审批卡。
- 任意 48 工具的 ToolStep 行显示中文名与语义图标。
- 点跳过 → 下一轮 AI 明确继续任务而非反问。

---

## 6. AI 工具调用（ReAct 引擎 / 并行调度 / 上下文管理）

### 6.1 现状架构

主循环（send，L1333-3003）：任务级流式互斥 → 每轮迭代（上限 300，270 软收尾）→ 构建（动态上下文每轮重建 + 老化 + 三级压缩 + auto-compact）→ callLLM（SSE + rAF 节流 + 三级超时）→ 解析（FC 优先 + repairJsonRaw 宽松修复 + 文本标签 fallback）→ 死循环检测（签名比对 3/5 次）→ executeToolBatch → 后置守卫（故障检测/校验熔断/探索预算/ask_user 暂停/token 预算）。

**并行调度分类**：浏览器工具串行（共享 webview 踩踏）、文件写类串行（9 个，防 lost update）、读/搜索并行。GLM 并行丢参三层防御：parse 层拦截 → failed 回传指导单发 → forceToolNext 协议强制单调用。

**上下文五层管理**：文件区间缓存（segments 并集模型）→ 重复读防御 → ageToolResults 主动老化 → 三级压缩（原子对连带丢弃 + 孤儿清理 + 同角色合并）→ P0 auto-compact（LLM 摘要）+ P1 per-step 摘要。

### 6.2 问题清单

| 编号 | 问题 | 位置 | 严重度 |
|---|---|---|---|
| E-1 | **同 FR-R2**（internal 过滤），此处列为 ReAct 引擎头号风险：六大守卫机制的事实注入可能全部无效 | `useAIStore.ts:3928` | **P0** |
| E-2 | **read_file 双重截断历史教训的制度化缺失**：工具层 60000 / 格式化层对 read_file 提额已修，但其他工具（parse_document、browser_snapshot、MCP 结果）仍各有截断上限且互不一致，缺一个统一的"截断协议"（都带 has_more + next_offset + err_code） | `apps/desktop/src/lib/tools.ts` 各 handler | P2 |
| E-3 | **探索预算硬编码**："连续 3 轮纯只读注入事实"等阈值散落循环体，无法按模型/场景调参 | `useAIStore.ts` L2883-2904 | P3 |
| E-4 | **MAX_ITERATIONS=300 对长任务过紧的风险已由软收尾缓解，但 270 软上限提示依赖 E-1 的修复才能生效** | `useAIStore.ts` L2543-2564 | P0（随 E-1） |
| E-5 | **后台任务（top/task 双路由）间无资源隔离**：多任务并行时共享 codeIndex、文件缓存、toolTrace，长任务可能挤占短任务的上下文预算 | `useAIStore.ts` resolveTarget | P3 |
| E-6 | **canvas_get_snapshot 无分页/裁剪**：40+ 节点长片时全量进上下文，配合 storyboard 四步指引长文本，token 开销随画板规模线性增长 | `apps/desktop/src/lib/tools/handlers/canvas.ts` | P2 |
| E-7 | **审批队列阻塞主循环**（同 FR-R10） | `commandApproval.ts` | P1 |
| E-8 | **classifyCache 跨会话不清**（仅 >500 条清空），长会话内存增长无界（实际影响小） | `commandApproval.ts` L14 | P3 |

### 6.3 优化方案

**FR-E2 统一截断协议**

所有返回大文本的工具（read_file / parse_document / browser_snapshot / browser_read / read_terminal / MCP 结果 / canvas_get_snapshot）强制输出统一的 meta 字段：

```json
{ "success": true, "has_more": true, "next_offset": 12000, "total_chars": 45678, "err_code": null }
```

并约定：**凡截断必带 next_offset**，凡 has_more 必可续读。在 definitions.ts 的 meta 协议段补充该约定，让模型形成稳定的续读行为模式。

**FR-E6 canvas_get_snapshot 分层**

- 默认输出：节点统计 + 边列表（紧凑格式）+ 每节点仅 `id/title/type/status`（省略 prompt/modelId）。
- 新增参数 `include_details?: string[]`（节点 id 数组）→ 第二次调用拉取指定节点的完整 data。
- prompt 超过 200 字符时截断为前 200 字 + `...（共 N 字，可 include_details 查看）`。

**FR-E3 守卫参数集中配置**

```typescript
// useAIStore.ts 顶部
const REACT_GUARD_CONFIG = {
  maxIterations: 300,
  softStopAt: 270,
  loopSignatureFail: 3,       // 连续相同成功调用
  loopSignatureAnyFail: 5,    // 连续相同调用含失败
  schemaFuseRounds: 4,        // 校验失败熔断
  exploreBudgetRounds: 3,     // 探索预算
  parseRetryConsecutive: 2,
}
```

**验收**：
- 45 节点画板 get_snapshot 输出 ≤ 4K token（对照优化前基线测量）。
- 任一截断工具的返回 JSON 含完整四字段协议。
- 守卫阈值可通过配置对象一次性调整（改一处生效）。

---

## 7. AI 调用工具的 Prompt 体系

### 7.1 现状架构

提示词拼接顺序（后端 chat.py）：`模式提示词（前插）→ Agent 人设（前插）→ 用户记忆规则（尾部追加）→ Plan/Spec 工作流指令（叠加）`；客户端再叠加场景指引（WORK/CODE/DESIGN 三段）+ PLAN_PHASE_PROMPT + TODO_RULES_PROMPT。

`DESIGN_MODE_PROMPT` 是最长的一段（约 230 行），包含：节点类型表、8 种边类型注入槽表、多边连线范式、连线调用纪律（批量合并）、资产先行原则、长叙事四层防线、风格先行原则、导演式六段 Prompt 结构（含完整 15 秒示例）、@图片N 绑定区协议、布局规范、三大编排示例。

### 7.2 问题清单

| 编号 | 问题 | 位置 | 严重度 |
|---|---|---|---|
| P-1 | **DESIGN_MODE_PROMPT 体积失控**：约 8K+ token 常驻每轮请求，即使任务是"改个标题"也全额注入；无按需加载机制 | `apps/desktop/src/lib/prompts.ts` | P1 |
| P-2 | **双源提示词漂移**（同 FR-R1）：客户端 prompts.ts 与后端 mode_configs.system_prompt、llm/index.ts SYSTEM_PROMPT 三处并存 | 三端 | **P0** |
| P-3 | **场景判断逻辑隐性化**：画板为唯一外壳后，三段场景指引（WORK/CODE/DESIGN）全量注入，AI 靠自判选场景；缺一个显式的"当前任务类型"信号（如首条消息分类），导致办公任务也背负 8K 画布指引 | `prompts.ts` 头注释 | P2 |
| P-4 | **示例与约束的Token性价比未度量**：导演式六段结构的 15 秒完整示例（约 1.5K token）对简单"画一张图"任务是纯开销；无 A/B 数据支撑哪些段落贡献了生成质量 | `prompts.ts` L137-164 | P3 |
| P-5 | **TODO_RULES_PROMPT 与后端 Plan 指令存在职责重叠**：两处都描述"计划→执行→验证"流程，模型可能收到双重表述 | `prompts.ts` vs 后端 chat.py | P2 |
| P-6 | **prompt 中部分约束缺对应运行时强制**：如"shot 边目标必须为 stitch 节点"仅靠 prompt 约束，connectNodes 未校验（PRD Phase 4 遗留）；prompt 约束 + 运行时守卫双层防线缺失一半 | `prompts.ts` L105 vs `useBoardStore.connectNodes` | P1 |

### 7.3 优化方案

**FR-P1/P3 场景指引按需注入（分层提示词）**

1. **首条分类信号**：send() 首轮对用户消息做轻量分类（规则匹配优先：含"文档/表格/PPT/论文"→ work；含"画/生成图/视频/分镜/漫剧"→ design；含"代码/函数/编译/refactor"→ code；默认 base）。分类结果注入一条 user 前置消息（`[task_type: design]`），并据此选择场景指引段。
2. **三层拆分 DESIGN_MODE_PROMPT**：
   - **L1 常驻**（~1.5K token）：工具速查表 + 直接执行纪律 + 铺板确认纪律 + 注意事项。
   - **L2 连续叙事按需**（~3K token）：首条消息或后续消息命中"连续叙事/漫剧/短剧/多镜头/成片"关键词时注入——资产先行、四层防线、风格先行。
   - **L3 导演式结构按需**（~3.5K token）：仅在创建 video 节点时（add_node/add_nodes 参数含 type=video 且 prompt 为空或用户给了剧本）注入。
3. 允许用户在设置中开关"精简提示词模式"（只留 L1）。

**预期收益**：普通办公/编码任务每轮节省 6-8K token（按 48K 预算约 15% 上下文空间 + 直接计费成本）。

**FR-P5 职责去重**

明确分工并删除重叠段：**客户端 TODO_RULES_PROMPT 保留**（todo_write 是客户端工具，规则必须贴着工具走）；**后端 Plan/Spec 指令收敛为一句引用**："多步骤任务请遵循客户端注入的待办管理规则"。

**FR-P6 prompt 约束运行时化**

`connectNodes` 增加校验：`edgeType === 'shot' && target 节点 type !== 'stitch'` → 拒绝并返回 E_INVALID_EDGE_TARGET（附"shot 边只能连到 stitch 成片节点"）。审计 prompts.ts 中全部"必须/禁止"语句，逐条标注是否有运行时守卫，缺失者补齐（形成 prompt-守卫映射表，防漂移）。

**验收**：
- 改标题类任务的请求体 system 段 ≤ 6K token（含工具说明书）。
- 画三格漫画任务 → L1 注入、L2/L3 不注入；"做一段 5 镜头漫剧" → L1+L2 注入。
- shot 边连普通视频节点 → 工具返回明确错误而非静默成功。
- prompts.ts 中每条"必须/禁止"在映射表中可查到对应守卫或标注"仅 prompt 约束（有意为之）"。

---

## 8. 安全与风险清单（跨端汇总）

| 编号 | 风险 | 位置 | 严重度 | 缓解方案 |
|---|---|---|---|---|
| A-1 | **API Key 明文入库**：model_configs.api_key/api_keys 数据库明文存储（对比 MCP env 已做 Fernet），数据库泄露即泄露全部上游 Key | `apps/server/app/models/model_config.py` | **P0** | 参照 MCP env 方案：Fernet 加密存储、admin 列表返回脱敏（`sk-***abcd`）、编辑"留空不修改"语义（配套修复 admin 端空值转 null 的反向 bug：configs.vue 提交逻辑空值应 `delete field` 而非置 null） |
| A-2 | **canvas assets_dir 接受前端绝对路径**：`_validate_assets_dir` 仅基础校验，仍可传任意路径读写素材，本机文件系统暴露面大 | `apps/server/app/api/client/canvas.py` | **P0** | 白名单根目录约束：assets_dir 必须位于用户工作区根（服务端可配置 `CANVAS_ASSETS_ROOTS`）之下，resolve 后校验前缀 |
| A-3 | **内存态单点**：限流桶、GitHub OAuth state、注册/验证码滑动窗口、KeyPool 运行时状态、MCP 工具缓存全部进程内存，多 worker 部署即失真 | `apps/server` 多处 | P1（部署约束） | 短期：uvicorn 固定单 worker 并写入部署文档；长期：Redis 化（FR-A3） |
| A-4 | **admin 凭据存 localStorage**：token + user（含 is_admin）可被 XSS 窃取/篡改，前端路由守卫可绕过 | `apps/admin` | P1 | 依赖后端 `/admin/*` 二次鉴权兜底（已有 get_admin_user）；前端提示文案改为"无权限"而非误导性跳转；长期 HttpOnly Cookie |
| A-5 | **CORS_ALLOW_LAN=True 生产风险**：.env 当前开发模式放行所有私有网段，生产忘关即内网任意来源可访问 | `apps/server/.env` | P1 | 启动时检测：非 DEBUG 模式下 CORS_ALLOW_LAN=True → 拒绝启动（对齐现有弱密码拒绝启动机制） |
| A-6 | **README 默认凭据泄露**：admin README 明文 `admin/admin123` | `apps/admin/README.md` | P1 | 删除默认凭据文案，改为"首次启动见服务端日志输出的随机密码" |
| A-7 | **免费模型+补全接口不计费 × 负余额不拦截** = 透支无回收手段 | `apps/server/app/api/client/chat.py` completion | P2 | 负余额时补全接口也拦截（或免计费路径统一走余额 ≥ 0 检查） |
| A-8 | **tool_choice 强制降级无用户感知**：过滤后 forced name 不在集合时降级 auto 仅告警日志，用户不知"强制单调用没生效" | `apps/server/app/api/client/chat.py` | P2 | done 事件增加 `warnings: ["tool_choice_downgraded"]`，前端 toast 提示 |

**FR-A3 Redis 化（P3 长期）**

引入 Redis（或可选 SQLite 共享态作为轻量替代），迁移顺序：限流桶 → KeyPool 运行时状态（熔断计数/RPM 窗口）→ OAuth state → 验证码滑动窗口。配置化开关：`STATE_BACKEND=memory|redis`，memory 保持零依赖开发体验。

**验收**：
- A-1：数据库 SELECT api_key 返回密文；admin 编辑模型保存空 key → 原 key 不变（当前 bug：会置 null）。
- A-2：assets_dir 传 `C:\Windows\System32` → 400 拒绝。
- A-5：CORS_ALLOW_LAN=True + DEBUG=False 启动 → 拒绝并打印修复指引。

---

## 9. 性能与可扩展性

| 编号 | 问题 | 位置 | 严重度 | 方案 |
|---|---|---|---|---|
| F-1 | **refLines 全量重算 O(N×E)**：每次 nodes/edges 变化对每个媒体节点过滤全部边；50+ 节点画板连续拖动可感卡顿（PRD 自认 ≤50 节点未压测） | `useBoardStore.ts` 模块级订阅 | P2 | 增量计算：仅重算与变更节点直接相连的下游；拖动期间（onNodesChange position 类）跳过 refLines，dragStop 时统一算 |
| F-2 | **appendNodeStream 30ms 一次 set 触发全 store 订阅者重渲染**：流式播放期与 React Flow 节点数叠加帧成本 | `useBoardStore.ts` | P2 | 流式文本走局部 state（NodeFrame 内部）或独立轻 store，播放结束才写回主 store |
| F-3 | **双 store 写放大**：单次 SSE 事件 → updateNodeData → refLines 重算 + .zyboard 防抖落盘连锁；video 节点 data 含大数组每次全量替换引用 | `useFlowGraphStore/useBoardStore` | P2 | updateNodeData 做 shallow diff，无变化直接 return |
| F-4 | **AgentDock 全局 mousemove 常驻监听** | `AgentDock.tsx` | P3 | 改 IntersectionObserver + 顶部热区 hover 触发 |
| F-5 | **长视频自动重排误触发**：edgeStreak 不区分 AI 与用户，用户 3 秒内手连 3 边也触发重排破坏手工布局；重排 origin 会卷入用户手动摆放的节点 | `useBoardStore.ts` 订阅 | P2 | 重排仅作用于"本 streak 中新增边涉及的连通分量"，未涉及节点保持原位 |
| F-6 | **能力降级静默**：clampToOptions 静默钳参数、resolveMaxShotSeconds 失败回退 15s 与真实上限不符时分镜公式失真 | `capabilities.ts` | P2 | 钳制后在节点上显示"参数已调整"徽标；模型 durations 查询失败时暂停 storyboard 并提示管理员配置缺失 |
| F-7 | **admin SVG 图表无响应式**：key-health 固定 width=800 仅靠滚动；dashboard preserveAspectRatio="none" 拉伸变形 | `key-health.vue`/`dashboard` | P3 | viewBox + 容器宽度响应式 |

---

## 10. 实施路线图

### 10.1 优先级总览

| 批次 | 内容 | 包含项 | 交付节奏建议 |
|---|---|---|---|
| **M1 正确性修复** | 全部 P0 | R-1、R-2（E-1/E-4）、A-1、A-2、A-6 | 1-2 周 |
| **M2 体验与安全加固** | 高价值 P1 | R-3、R-4、R-5、R-10、T-1、T-6、P-1/P-3（分层提示词）、P-6、C-1、C-6、C-7、C-10、A-3（短期单 worker 文档化）、A-4、A-5 | 2-3 周 |
| **M3 规范与工程卫生** | P2 主体 | S-1、S-2、S-3、C-2、C-3、C-5、C-8、R-6、R-7、R-8、R-9、T-2、T-5、T-7、E-2、E-6、F-1、F-2、F-3、F-5、F-6、A-7、A-8、S-5（store 拆分） | 2-3 周（可与 M2 并行） |
| **M4 打磨与长期** | P3 + 长期项 | C-4、C-9、E-3、E-5、E-8、T-4、T-8、P-2/P-4/P-5、F-4、F-7、S-4、S-6、FR-A3（Redis 化）、Alembic 迁移 | 持续 |

### 10.2 M1 详细任务分解（P0 清单）

| ID | 任务 | 文件 | 验收标准 |
|---|---|---|---|
| M1-1 | internal/transient 消息语义拆分（先运行时验证再改） | `useAIStore.ts:3928` 及全部 6-8 处 internal 写入点 | 事实注入消息出现在下一轮请求体；解析失败回传后 AI 自纠率对照基线提升 |
| M1-2 | admin 模型行内启停 'inactive' → 'disabled'（后端 status 为 String 非 Enum，脏值虽被 active 过滤巧合掩盖，但列表徽标误显示） | `configs.vue:396` | 行内禁用后列表徽标显示"禁用"，与编辑表单保存结果一致 |
| M1-3 | admin API Key 留空语义修复（空值 delete 字段而非置 null）+ 后端 Fernet 加密 + 列表脱敏 | `configs.vue` + `apps/server` models/admin API | DB 中密文；编辑保存空 key 原 key 不变 |
| M1-4 | canvas assets_dir 白名单根目录 | `canvas.py` | 传任意绝对路径 → 400 |
| M1-5 | README 凭据清理（admin/admin123 文案删除） | `apps/admin/README.md`、`apps/server/README.md` 同步更新 | grep admin123 无结果 |
| M1-6 | 提示词单源化（R-1/P-2） | `llm/index.ts` + 后端 mode_configs | 修改工具定义后双轨行为一致；CI 校验脚本通过 |

### 10.3 度量指标

| 指标 | 基线方式 | 目标 |
|---|---|---|
| 普通任务 system prompt 体积 | DevTools 抓包 | ≤ 6K token（M2 后） |
| GLM 解析失败自纠成功率 | toolTrace 统计（对照修复前日志） | ≥ 90%（M1-1 后） |
| 45 节点画板 get_snapshot 输出 | 工具返回字符数 | ≤ 4K token（M3 后） |
| 50 节点画板拖动帧率 | DevTools Performance | ≥ 45fps（M3 后） |
| 审批队列最坏等待 | 4 条命令场景计时 | ≤ 90s（M2 后） |

---

## 11. 附录：关键代码位置索引

| 关注点 | 文件 |
|---|---|
| internal 过滤（M1-1 核心） | `apps/desktop/src/store/useAIStore.ts:3928` |
| ReAct 主循环 | `apps/desktop/src/store/useAIStore.ts` send() L1333-3003 |
| 并行工具调度 | `useAIStore.ts` executeToolBatch L1715-2099 |
| 命令审批 | `apps/desktop/src/lib/tools/commandApproval.ts` |
| 工具定义/schema/目录 | `apps/desktop/src/lib/tools/definitions.ts` |
| 工具路由 | `apps/desktop/src/lib/tools.ts` executeOneInner L787-1011 |
| 场景提示词 | `apps/desktop/src/lib/prompts.ts` |
| 画布桥接 | `apps/desktop/src/lib/canvasBridge.ts` |
| 画布状态（数据域/执行域） | `apps/desktop/src/store/useBoardStore.ts` / `useFlowGraphStore.ts` |
| admin 模型状态 bug | `apps/admin/src/views/models/configs.vue:396` |
| 后端 chat 链路 | `apps/server/app/api/client/chat.py` |
| 后端 KeyPool | `apps/server/app/services/keypool.py` |
| 后端计费 | `apps/server/app/core/credits.py` |
| 后端手写迁移 | `apps/server/app/core/init_db.py` |
| assets_dir 校验 | `apps/server/app/api/client/canvas.py` |

---

## 12. 开放问题（需产品决策）

1. **分层提示词的默认档位**：普通用户默认"自动分层"还是"全量注入"？自动分类误判时用户如何手动纠正？（建议：设置项默认自动，消息输入框右上角显示当前任务类型徽标可点击切换）
2. **A-1 API Key 加密的密钥管理**：Fernet key 与 MCP_ENCRYPTION_KEY 共用还是独立？轮换策略？
3. **Redis 化的引入时机**：当前单实例部署是否已在产品 roadmap 中规划多实例？若无，FR-A3 可降级为 P3 观察项。
4. **MCP 超时配置化**：按 server 粒度配置（mcp_servers 表加 timeout 列）还是全局配置？
5. **免费模型透支策略**：负余额是否应拦截免计费路径（A-7）？涉及免费模型的产品定位（引流 vs 福利）。

---

*本 PRD 基于三端全量代码实证调研形成，全部问题均带源码定位；M1-1（internal 消息过滤）与 M1-2（admin 状态枚举）已在源码中二次复核确认。执行前建议先完成 M1-1 的运行时验证步骤。*
