# Zhiyao Work 办公（Work）模式完整功能报告

> 报告日期：2026-08-30
> 范围：Work（办公）模式前端（Zhiyao Work）+ 后端（apps/server）全链路功能梳理
> 依据：基于当前代码库实际调研，所有结论均标注源码位置

---

## 一、模式定位与总体架构

Zhiyao Work 采用三模式体系（[types/index.ts:74](apps/desktop/src/types/index.ts#L74)）：

```typescript
export type AppMode = 'work' | 'code' | 'design'
```

| 模式 | 定位 | 工具数 |
|------|------|--------|
| **work** | 办公全能模式：文档生成/表格数据/联网调研/思维导图，同时保留完整工程能力 | 24 |
| code | 纯编码模式：去掉全部办公工具，专注代码 | 15 |
| design | 画板模式（开发中）：跨模式工具 + 9 个 canvas_* 画布操控 | 11 |

**Work 模式是当前能力最完整的模式**——包含全部 24 个工具（仅排除 9 个尚未开放的 canvas_* 画布工具），既可生成 PPT/Word/Excel/思维导图，也保留读写文件、执行命令、Git 等工程能力。

模式过滤核心逻辑（[tools.ts:5686-5708](apps/desktop/src/lib/tools.ts#L5686-L5708)）：

```typescript
const crossModeTools = ['call_agent', 'memory']
const canvasTools = ['canvas_get_snapshot', 'canvas_add_node', /* ...共 9 个 */]
if (mode === 'work') {
  return allTools.filter((t) => !canvasTools.includes(t.function.name))
}
```

后端另有 ModeConfig 配置体系（[mode_config.py](apps/server/app/api/admin/mode_config.py)），管理后台可维护三模式的系统提示词、工具白名单与默认模型，其中 Work 模式默认提示词定义了"办公助手"定位与五大能力（文档/数据/调研/网页/PPT）。

---

## 二、UI 布局与交互

### 2.1 三栏布局（WorkModeLayout）

[WorkModeLayout.tsx](apps/desktop/src/components/modes/WorkModeLayout.tsx) 构成 Work 模式主界面：

| 区域 | 组件 | 说明 |
|------|------|------|
| 左栏 | LeftSidebar | 固定宽：会话列表 + Work 模式专属导航 |
| 中央 | AIPanel | 全宽 AI 对话主区（flex-1） |
| 右栏 | RightPanel | 可拉伸，多标签面板（模板库/技能/MCP/智能体/待办等）；隐藏时用 CSS 保留状态，切换回来不丢内容 |

### 2.2 沉浸模式

支持一键切换到 ImmersiveWorkLayout 沉浸布局，专注单一任务场景。

### 2.3 左栏导航（WORK_NAV_ITEMS）

[LeftSidebar.tsx:40+](apps/desktop/src/components/modes/LeftSidebar.tsx) 定义 Work 模式 4 个专属导航项，点击直达 RightPanel 对应标签：

- **templates** 模板库
- **skills** 技能
- **mcp** MCP 连接
- **agents** 智能体

左栏对话列表做了虚拟化优化（每页 50 条 + IntersectionObserver 增量加载），置顶会话按模式隔离存储于 localStorage。

### 2.4 文档上传

Work 模式输入区提供上传按钮（[AIPanel.tsx:3320-3380](apps/desktop/src/components/AIPanel/AIPanel.tsx#L3320-L3380)）：

- 文本类 13 种扩展名：txt/md/markdown/json/csv/log/xml/html/js/ts/py/yaml/yml → 直接读文本进上下文
- 文档类 4 种：pdf/docx/xlsx/pptx → 走 parse_document 结构化解析
- 单文件 10MB 上限

---

## 三、工具体系（24 个工具全集）

Work 模式工具按功能分为 7 类：

### 3.1 文件操作（8 个）

| 工具 | 说明 |
|------|------|
| create_file | 创建新文件（已存在且内容不同会拒绝，防覆盖） |
| edit_file | 精确文本替换（old_text 必须唯一匹配） |
| delete_file | 删除文件 |
| read_file | 读取文件，行号语义 offset/limit，返回 `<meta>` 结构化元信息 |
| list_directory | 列目录（禁止递归全树） |
| search_codebase | 内容搜索（关键字/正则），返回 `文件:行号:片段` |
| search_files | 文件名搜索（通配符 `*` `?`） |
| research | **探索隔离**：隔离子上下文批量 search+read，仅返回压缩摘要，主上下文省 token |

### 3.2 办公生成（4 个，Work 模式核心）

| 工具 | 产物 | 要点 |
|------|------|------|
| create_ppt | .pptx | 8 种布局 + 5 预设主题 + 自定义色板 |
| create_docx | .docx | 富文本块协议 + 4 套论文模板 |
| create_excel | .xlsx | 公式/样式/列宽/合并单元格 |
| create_mindmap | .xmind | markdown 大纲 → XMind Zen 格式 |

### 3.3 文档编辑与转换（2 个）

| 工具 | 说明 |
|------|------|
| edit_document | 结构化编辑已有 Excel/Word/PPT，13 种操作（详见第五章） |
| convert_document | .doc/.xls/.ppt 旧格式 → 新格式（详见第六章） |

### 3.4 数据与联网（3 个）

| 工具 | 说明 |
|------|------|
| web_search | DuckDuckGo 联网搜索 |
| parse_document | 解析 pdf/docx/xlsx/pptx/csv，默认 200 行、max_rows 最高 2000 |
| generate_chart | matplotlib 生成图表（Agg 后端），支持 pie/bar/line/scatter 四类型，内置中文字体处理 |

### 3.5 执行与工程（4 个）

run_command（终端命令，结构化 stdout/stderr/exit_code）、get_errors（tsc/ESLint 错误检查）、git_changes（Git status + diff stat）、todo_write（计划待办，右侧面板实时可见）。

### 3.6 用户交互（1 个）

ask_user：向用户提问并提供可选项卡片，点选后自动继续。

### 3.7 跨模式工具（2 个）

call_agent（调用子智能体）、memory（持久记忆），三模式共享。

---

## 四、四大办公生成能力详解

### 4.1 PPT 生成（create_ppt）

**技术栈**：pptxgenjs 动态导入（不进主 bundle），[tools.ts:1275+](apps/desktop/src/lib/tools.ts#L1275)

**布局系统（8 种）**：

| 布局 | 用途 |
|------|------|
| cover / closing | 封面/结尾页（主色满屏 + 副标题，显示作者\|日期\|单位） |
| agenda | 目录页（左栏标题 + 右栏编号条目） |
| section | 章节分隔页（大页码） |
| bullets | 要点页（默认，支持 level 0-2 子级缩进） |
| two_column | 左右双栏对比（方案对比/优缺点） |
| table | 数据表格（主色表头 + 斑马纹） |
| quote | 名言/客户证言页 |

**主题系统（5 预设 + 自定义）**（[tools.ts:1305-1311](apps/desktop/src/lib/tools.ts#L1305-L1311)）：

| 预设 | 配色 |
|------|------|
| corporate | 商务蓝（1F4E79/2E75B6） |
| tech | 科技青（0F3B4C/18A999） |
| elegant | 雅致棕金（5B4A3F/C0A062） |
| vibrant | 活力紫粉（5B2E91/E94F8A） |
| minimal | 极简黑白（1A1A1A/8A8A8A） |

传字符串预设名或 `{primary, accent, bg, text}` 自定义（hex 不带 #）。非法预设名直接报错并列出可用值，引导模型自纠。

**其他特性**：LAYOUT_WIDE 宽屏、Microsoft YaHei 字体、图片嵌入（data_url base64）、演讲备注（notes 不上页面）、meta 汇报元信息、已存在文件拒绝覆盖（E_FILE_EXISTS）。整体结构建议 8-15 页。

### 4.2 Word 生成（create_docx）

**sections 块协议**（块类型可混排）：

- `heading` + `heading_level`（1-4 级标题）
- `paragraph` / `runs`（段内富文本：bold/italic/underline/strike/color）
- `bullets` 列表、`table`（headers/rows/banded 斑马纹）、`alignment` 对齐
- `doc_options`：页眉 header_text / 页脚 footer_text / 页码 page_numbers / 文档标题

**4 套论文模板**（[tools.ts:1674+](apps/desktop/src/lib/tools.ts#L1674)）：

| 模板名 | 用途 |
|--------|------|
| journal_cnki | 知网期刊论文 |
| thesis_bachelor | 本科毕业论文（设计） |
| thesis_master | 硕博学位论文 |
| thesis_proposal | 开题报告 |

传 `template` + `paper`（题目/学校/学院/专业/姓名/学号/导师/日期/摘要/关键词）即自动生成**封面 + 中文摘要 + Abstract + 目录**前置页，并套用学术排版规范（宋体正文 + 黑体标题 + 首行缩进 + 页码）；期刊与学位论文的 Heading 样式规格不同（黑体四号/三号居中）。

**流式生成策略**：长文档（>30 块或 >8000 字）先 create_docx 建骨架，再逐批 edit_document append_blocks 追加正文（每批 ≤50 块），规避单次 JSON 超限。

### 4.3 Excel 生成（create_excel）

`sheets: [{name, rows, header_row, column_widths, number_formats, merge_cells}]`：

- **公式**：`=SUM(B2:B10)` 等 = 开头字符串自动识别为公式
- **表头**：header_row: true 加粗 + 浅灰蓝底
- **列宽**：按内容给值（编号列 6-10、名称列 15-25、金额列 12-15）
- **数字格式**：如 `{"C2:C10": "#,##0.00"}`
- **合并单元格**：如 `["A1:F1"]` 做大标题

### 4.4 思维导图生成（create_mindmap，P3 新交付）

**全链路**：markdown 大纲 → [xmind.ts](apps/desktop/src/lib/xmind.ts) 解析归一 → 构建 XMind 2020+ Zen 格式（content.json/metadata.json/manifest.json）→ jszip 打包 → base64 → 写入 .xmind

**大纲写法**：
- `#` ~ `######` 对应 1-6 级分支
- 标题下用 `-`/`*`/`+`/`1.` 列表项继续细分（缩进 2/4 空格或 tab 均可）
- 单个 `#` 根标题即中心主题；多个一级标题自动包一层虚拟根

**上限保护**：总节点 ≤800、深度 ≤10，超限拒绝并引导收敛为层级归纳。

**质量保障**：37 项冒烟断言全覆盖（markdown 解析/tree 归一/构建解析往返/zip 内部结构/XMind 8 与破损文件拒绝），tsc 严格模式 0 错误，构建产物为独立懒加载 chunk（xmind 3.5 kB + MindmapViewer 30 kB，jszip/markmap/d3 均不进主 bundle）。

---

## 五、结构化编辑（edit_document，13 操作）

保留原格式的精确编辑，三引擎矩阵：

### 5.1 Excel（2 操作，[tools.py:850-930](apps/server/app/api/client/tools.py#L850)）

| 操作 | 说明 |
|------|------|
| edit_cell | 单格写入，智能值识别（数字/公式/文本） |
| fill_rows | **批量填充主通道**：一次写入整块二维数组（5000 行/256 列上限）——禁止 edit_cell 逐格搬运 |

### 5.2 Word（6 操作，[tools.py:1100-1179](apps/server/app/api/client/tools.py#L1100)）

| 操作 | 说明 |
|------|------|
| append_paragraph | 追加段落 |
| append_blocks | **流式生成主通道**：批量追加内容块，协议与 create_docx sections 一致 |
| insert_blocks | 锚点插入（after 文本须唯一） |
| delete_paragraph | 删除段（find 须唯一命中） |
| set_style | 调整样式层级 |
| replace_text | 全文替换 |

### 5.3 PPT（5 操作，[tools.py:1250-1359](apps/server/app/api/client/tools.py#L1250)）

| 操作 | 说明 |
|------|------|
| set_title | 改页标题（slide_index + text） |
| append_slide | 追加标题要点页（自动套现有版式，20 条要点上限） |
| delete_slide | 删除页 |
| set_notes | 写演讲备注 |
| replace_text | run 级替换（保留原格式） |

**高频场景内建**——「表格搬运」流程（旧表数据 → 新表头填充）已写入工具指引：parse_document 读旧表（max_rows: 2000）→ 重排映射 → 目标表不存在则 create_excel 一次生成 / 已存在则 fill_rows 整块写入，并保持纯数字为数值、编号前导零为文本。

---

## 六、旧格式转换（convert_document）

支持 `.doc→.docx` / `.xls→.xlsx` / `.ppt→.pptx`（[tools.py:1366+](apps/server/app/api/client/tools.py#L1366)）：

| 格式 | 转换引擎 | 特点 |
|------|----------|------|
| .xls → .xlsx | 纯 Python（xlrd） | 保数据：日期/前导零/合并单元格/列宽，无外部依赖 |
| .doc → .docx | 本机 Office COM 优先 | 无 Office 时 LibreOffice 兜底 |
| .ppt → .pptx | 本机 Office COM 优先 | 同上 |

生成新文件（原名换后缀，重名自动加 `_converted`）并自动打开。**编辑或读取 .doc/.ppt 老文件前必须先转换**（edit_document 仅支持新格式；读 .xls 数据可直接 parse_document 无需转换）。

---

## 七、文件预览体系（OfficeViewer 六路分发）

[OfficeViewer.tsx](apps/desktop/src/components/EditorArea/OfficeViewer.tsx) 按扩展名分发到专用预览器，二进制内容走 base64 通道：

| 类型 | 预览能力 |
|------|----------|
| PDF | 内嵌文档预览 |
| CSV | 表格渲染 |
| Excel (.xlsx) | 多 sheet 表格预览 |
| Word (.docx) | 文档排版预览 |
| PPT (.pptx) | 幻灯片预览 |
| XMind (.xmind) | **MindmapViewer 交互式导图** |

[MindmapViewer](apps/desktop/src/components/EditorArea/MindmapViewer.tsx) 基于 markmap-view + d3：节点点击折叠/展开、滚轮缩放、拖拽平移、一键展开全部/收起到一级、SVG 导出下载；lazy 加载并适配具名导出。

---

## 八、辅助能力体系

### 8.1 斜杠命令（Work 模式专属 5 个）

[slashCommands.ts](apps/desktop/src/data/slashCommands.ts) 共 12 个命令，其中 Work 模式 5 个：

| 命令 | 用途 |
|------|------|
| /周报 | 生成工作周报 |
| /摘要 | 文档摘要 |
| /翻译 | 翻译 |
| /表格 | 生成表格 |
| /润色 | 文本润色 |

（另 Code 模式 5 个：/review /test /refactor /doc /commit；通用 2 个：/explain /optimize）

### 8.2 内置技能（6 个）

[builtinSkills.ts](apps/desktop/src/data/builtinSkills.ts)：代码审查员、测试工程师、文档撰写、数据分析师、重构专家、安全审计。

### 8.3 四大资源面板

RightPanel 多标签承载：**模板库**（PPT/Word/Excel 模板复用）、**技能**（内置 + 自定义）、**MCP 连接**（外部工具协议）、**智能体**（子智能体配置），与左栏导航四项一一对应。

### 8.4 跨模式能力

- call_agent：调用子智能体处理子任务
- memory：跨会话持久记忆

---

## 九、系统提示词与质量管控

### 9.1 双层提示词

- **前端 SYSTEM_PROMPT**（[llm/index.ts:300-405](apps/desktop/src/lib/llm/index.ts#L300-L405)）：定义 ReAct 循环语义、安全红线、工具调用协议（`<tool_call>` JSON 格式）、TOOL_DEFINITIONS 占位注入
- **后端 DEFAULT_PROMPTS**（mode_config.py）：Work 模式专属提示词，定义办公助手定位与五大能力输出规范，管理后台可改

### 9.2 Office 生成质量指引（内嵌工具表，[tools.ts:4770-4814](apps/desktop/src/lib/tools.ts#L4770-L4814)）

工具表不只是参数说明，还内嵌了**强制生成语义与排版规范**：

- **强制语义**：用户要 PPT/Word/Excel/导图时必须用对应工具生成真二进制文件，**禁止生成 HTML/CSV/Markdown 缩进文本等替代品**
- **PPT 指引**：布局选用规则（首尾页 cover/closing、第 2 页 agenda、章节 section、对比 two_column、数据 table、金句 quote）、完整结构建议（8-15 页）、meta 传汇报人信息勿手写
- **docx 指引**：对比数据用 table、段内强调用 runs、正式报告配页眉页脚页码、长文档流式分批策略
- **论文指引**：写论文优先 template 勿手搓封面，元信息放 paper 参数
- **Excel 指引**：汇总行写公式、表头 header_row、金额列 number_formats
- **导图指引**：分支一句短语 ≤20 字、单层 3-7 个、超限收敛为归纳
- **表格搬运指引**：标准四步流程 + 数据原貌保持规则

### 9.3 探索纪律

工具表尾部强制三条：**工具前必思考**（无思考连发工具判空转）、**大块读取优先**（单次 ≤200 行，勿重复全量读）、**信息足够即停**（多轮只读触发预算提醒）。

### 9.4 工具结果协议（ToolMeta）

每个 `<tool_result>` 首行为结构化 `<meta>` JSON，含 success/category/err_code 等 14 种机器可读错误码（E_FILE_EXISTS/E_OLD_TEXT_NOT_FOUND/E_STALLED 等），LLM 可稳定据此自纠（如 E_FILE_EXISTS → 改用 edit_file）。

---

## 十、工程实现亮点

1. **按需加载**：pptxgenjs/jszip/markmap-view/d3 全部动态 import，办公库零成本进主 bundle；MindmapViewer 独立 lazy chunk（gzip 后 10.7 kB）
2. **类型安全**：tsc 严格模式 0 错误；`import type` 编译期擦除不影响运行时懒加载；markmap IPureNode 接口完整适配（children 空数组兜底、payload 整体重建）
3. **测试覆盖**：xmind 链路 37 项冒烟断言（解析/归一/往返/zip 结构/错误路径），先行验证再交付
4. **错误码体系**：全工具统一 ToolMeta 结构化协议，错误可编程消费
5. **防呆设计**：create_* 拒绝覆盖已有文件、非法主题名报错列可用值、节点超限拒绝并给收敛建议——均引导模型自纠而非静默失败

---

## 十一、当前局限与待办

| 项 | 说明 |
|----|------|
| XMind 无编辑通道 | 已有 .xmind 只能重建，不支持增量 edit |
| 上传 10MB 限制 | 超大文件需先拆分 |
| .doc/.ppt 转换依赖 | 需本机 Office COM 或 LibreOffice，二者皆无则失败（.xls 不受影响，纯 Python） |
| 画布能力未开放 | canvas_* 9 个工具仅在 design 模式（开发中），Work 模式暂无画布生成 |
| design 模式开发中 | 三模式体系已就绪，画板模式尚未交付 |

---

## 附：核心文件索引

| 模块 | 文件 |
|------|------|
| 模式定义 | [types/index.ts](apps/desktop/src/types/index.ts) |
| 工具定义/过滤/指引 | [tools.ts](apps/desktop/src/lib/tools.ts) |
| XMind 构建 | [xmind.ts](apps/desktop/src/lib/xmind.ts) |
| Work 布局 | [WorkModeLayout.tsx](apps/desktop/src/components/modes/WorkModeLayout.tsx) |
| 左栏导航 | [LeftSidebar.tsx](apps/desktop/src/components/modes/LeftSidebar.tsx) |
| AI 对话面板 | [AIPanel.tsx](apps/desktop/src/components/AIPanel/AIPanel.tsx) |
| 文件预览分发 | [OfficeViewer.tsx](apps/desktop/src/components/EditorArea/OfficeViewer.tsx) |
| 导图预览器 | [MindmapViewer.tsx](apps/desktop/src/components/EditorArea/MindmapViewer.tsx) |
| 斜杠命令 | [slashCommands.ts](apps/desktop/src/data/slashCommands.ts) |
| 内置技能 | [builtinSkills.ts](apps/desktop/src/data/builtinSkills.ts) |
| 系统提示词（前端） | [llm/index.ts](apps/desktop/src/lib/llm/index.ts) |
| 后端工具实现 | [tools.py](apps/server/app/api/client/tools.py) |
| 模式配置（后端） | [mode_config.py](apps/server/app/api/admin/mode_config.py) |
