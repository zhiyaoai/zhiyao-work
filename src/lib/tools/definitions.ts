/**
 * W4-1 拆分：工具定义层（纯数据、零依赖，从 lib/tools.ts 迁出）
 * - TOOL_DEFINITIONS：注入 system prompt 的工具说明书（文本协议/ReAct 用）
 * - ToolSchema / getToolsSchema：OpenAI function calling 格式的结构化 schema（按模式过滤）
 * tools.ts re-export 保持 '@/lib/tools' 对外接口不变
 */
// ============ 工具定义（注入 system prompt） ============

export const TOOL_DEFINITIONS = `你可以使用以下工具直接操作用户的文件系统和执行命令：

## 可用工具

| 工具 | 说明 | 参数 |
|------|------|------|
| create_file | 创建新文件（已存在且内容不同时整体覆盖重建；旧内容自动记入变更面板，用户可看 diff 并一键撤销） | path(路径), content(完整内容) |
| create_ppt | 生成 PowerPoint 演示文稿（.pptx 二进制文件）。**用户要求"生成PPT/演示文稿"时必须用此工具，禁止生成 HTML 替代**。支持主题（theme: corporate/tech/elegant/vibrant/minimal）、6 种布局（cover/section/two_column/table/quote/bullets）、子级要点与图片，详见下方「Office 生成质量指引」 | path(.pptx 路径), slides([{title, subtitle?, layout?, bullets?, columns?, table?, quote?, image?, notes?}]), theme?(字符串预设或自定义对象) |
| create_docx | 生成 Word 文档（.docx 二进制文件）。**用户要求"生成Word/文档/报告/合同"时必须用此工具，禁止生成 HTML 替代**。支持表格、富文本段落（runs 加粗/斜体/颜色）、层级标题、对齐、页眉页脚。**写论文/开题报告时用 template 套学术模板**（journal_cnki 知网期刊 / thesis_bachelor 本科毕业论文 / thesis_master 硕博学位论文 / thesis_proposal 开题报告），paper 传题目/作者/摘要等元数据自动生成封面+摘要页+目录，详见下方「Office 生成质量指引」 | path(.docx 路径), sections([{heading?, heading_level?, paragraph?, runs?, bullets?, table?, alignment?}]), doc_options?({header_text?, footer_text?, page_numbers?, title?}), template?(论文模板名), paper?({title, school?, authors?, abstract?, keywords?, ...}) |
| create_excel | 生成 Excel 表格（.xlsx 二进制文件）。**用户要求"生成表格/Excel"时必须用此工具，禁止生成 CSV/Markdown 替代**。支持公式（= 开头自动识别）、表头样式、列宽、数字格式、合并单元格，详见下方「Office 生成质量指引」 | path(.xlsx 路径), sheets([{name, rows, header_row?, column_widths?, number_formats?, merge_cells?}]) |
| create_mindmap | 生成思维导图（.xmind 文件，XMind 可直接打开，应用内可交互预览）。**用户要求"思维导图/导图/脑图"时必须用此工具，禁止生成 HTML 或纯文本缩进替代**。大纲用 markdown（# 标题层级 + - 列表缩进）或 nodes 结构化数组 | path(.xmind 路径), outline(markdown 大纲, 推荐), nodes?([{text, children}] 层级数组), title?(中心主题) |
| edit_file | 编辑已有文件（精确文本替换，old_text 必须唯一匹配） | path(路径), old_text(原文本), new_text(新文本) |
| delete_file | 删除文件 | path(路径) |
| read_file | 读取**文本**文件内容（代码/配置/Markdown 等）。**二进制文件禁止用此工具**：.xlsx/.xls/.csv/.pdf/.docx/.pptx 用 parse_document 读取，图片扩展名可返回 base64。返回 result_data 第 1 行是 <meta> JSON（含 start_line/end_line/total_lines/has_more/next_offset 字段，全部是结构化事实），之后每行前缀 <L N> 行号。offset / limit **按行号语义**，offset 从 0 开始。FC 模式下可一次返回多个 read_file 调用实现批量读取。**已读过的文件内容已在上下文中，勿重复全量读取同一文件**；仅需查看特定行段时用 offset/limit 续读。 | path(路径), offset(起始行号 0-based, 可选), limit(最大行数, 可选) |
| list_directory | 列出目录内容。**禁止递归遍历整个目录树**——项目结构已在系统上下文「文件清单」中给出，仅当确需查看某个具体子目录时调用一次 | path(目录路径，可选) |
| search_codebase | 在代码库中搜索内容（关键字/符号/正则，大小写不敏感），返回匹配的 文件路径:行号:内容片段。**定位代码首选工具**——比逐个 read_file 盲读快得多 | query(搜索词或正则) |
| search_files | 按文件名搜索文件（与 search_codebase 按内容互补）。支持通配符 * 和 ?（如 *.test.ts、Button*.tsx），无通配符按子串模糊匹配。知道文件名但不知位置时用 | query(文件名/通配符模式) |
| research | **探索隔离**（对标 Trae Subagent 独立上下文）：在隔离子上下文中批量执行 search+read+符号提取，仅返回压缩摘要（符号概览+相关片段+file:line）。完整工具结果不进主上下文，大幅节省 token。需要理解多处代码时用此工具替代多次 read_file | goal(探索目标), query(搜索关键词,可选), files(文件路径列表,可选), max_files(最多精读数,默认5) |
| run_command | 执行终端命令（npm/git/node/构建命令等）。返回 result_data 含 command/cwd/exit_code/stdout/stderr 结构化字段。 | command(命令字符串) |
| terminal_run | 在画板终端会话中执行命令：立即返回 sessionId，命令输出实时流式显示在画板终端节点（用户可见），长驻进程（dev server/watch）输出累积在会话缓冲区。**长驻/交互式命令用此工具**，之后用 read_terminal 轮询读输出；短命令仍用 run_command（阻塞收 stdout 更直接） | command(命令字符串) |
| read_terminal | 读取终端会话的输出缓冲（scrollback 尾部 N 行，已去除 ANSI 转义）。terminal_run 之后用此工具读命令输出/日志；dev server 启动后等几秒再读，看到报错即可修复再验证 | session_id?(会话 id，缺省读最近的会话), tail?(尾部行数，默认 80) |
| read_browser | 读取画板浏览器节点当前页面的文本内容 + 控制台输出（错误/警告）。**项目运行调试闭环的感知端**：dev server 启动并页面打开后，用此工具看页面实际渲染文本与控制台报错，据此修 bug/优化，改完再读验证 | url?(匹配目标页面的 url 关键词，缺省取最近活动的页面) |
| browser_navigate | 打开/导航网页：画板中已有浏览器节点则导航它，没有则新建节点。访问网站、调研网页、调试本地 dev server 页面的入口动作 | url(完整网址，如 https://example.com 或 http://localhost:5173) |
| browser_snapshot | **浏览器操作的核心感知**：返回当前页面全部可交互元素的带编号清单（按钮/输入框/链接的标签、文本、placeholder）。click/type 按此编号操作。操作前先 snapshot 观察，操作后再 snapshot 验证 | target?(url 关键词，缺省最近活动页面) |
| browser_click | 点击 snapshot 清单中编号对应的元素（会先高亮目标让用户看见） | index(元素编号，来自最近一次 browser_snapshot), target?(url 关键词) |
| browser_type | 向编号对应的输入框/文本域输入文本。submit=true 时输入后按回车提交（搜索/登录场景） | index(元素编号), text(要输入的完整文本), submit?(是否回车提交，默认 false), target?(url 关键词) |
| browser_scroll | 滚动页面（查看视口外的内容，滚动后可再次 snapshot 获取新进入视口的元素） | direction?(down/up/left/right，默认 down), amount?(像素，默认 600), target?(url 关键词) |
| browser_wait | 等待页面就绪：文本出现或 CSS 选择器命中（导航/点击后的页面跳转加载） | text?(等待出现的文本), selector?(等待命中的 CSS 选择器), timeout?(毫秒，默认 8000) |
| get_errors | 获取项目或指定文件的编译/Lint 错误（TypeScript/ESLint）。修改代码后调用此工具验证是否引入新错误，无需先 edit_file。不传 path 检查整个项目（tsc --noEmit）；传 path 只检查单个文件（eslint，快）。 | path(文件路径，可选，不填则检查整个项目) |
| git_changes | 获取 Git 工作区变更（status + diff stat）。返回分支名、变更文件列表（XY 状态码）、未暂存/已暂存 diff 行数统计。比 run_command 跑 git status 更高效，一次调用返回结构化数据 | (无参数) |
| todo_write | 创建或更新计划待办列表（对标 Trae TodoWrite）。复杂任务开始时调用创建步骤；每步执行完后再次调用更新 status。用户在画板侧栏任务视图实时看到进度。 | todos(数组：[{id, text, status}]) status: pending/running/done/skipped |
| ask_user | 向用户提问并提供可选项（对标 Trae 交互卡片）。用于需要用户决策的场景：选择方案、确认配置等。用户点击选项或补充后自动继续。 | question(问题), options(选项数组，可空), allow_supplement(是否允许补充，默认true) |
| convert_document | 旧格式转换：.doc→.docx / .xls→.xlsx / .ppt→.pptx。生成新文件（原名换后缀，重名自动加 _converted）并自动打开。**编辑 .doc/.xls/.ppt 老文件、或读取 .doc/.ppt 前必须先调用此工具**（edit_document 仅支持新格式；读 .xls 数据可直接 parse_document 无需转换）：xls 走纯 Python 保数据（日期/前导零/合并单元格/列宽），doc/ppt 优先本机 Office COM、LibreOffice 兜底 | path(旧格式文件路径) |
| parse_document | **读取办公文档内容的标准工具**（read_file 拒绝二进制后请改用此工具）：解析 .xlsx/.xls/.csv/.pdf/.docx/.pptx 为结构化文本——Excel/CSV 输出 Markdown 表格，PDF/Word/PPT 输出纯文本。用户上传数据文件做分析、读取表格数据、搬运旧表数据时必用。需要完整搬运表格数据时传 max_rows（上限 2000，默认 200 会截断大表）。**禁止用 run_command/PowerShell 读取办公文档** | path(文件路径), max_rows?(最大返回行数, 表格搬运时调大, 上限 2000) |
| web_search | 联网搜索信息（竞品分析、市场调研、新闻资讯、资料汇总等），返回搜索结果摘要。回答时效性问题（"今天/最新/现在"）前必用 | query(搜索关键词) |
| generate_chart | 生成图表（bar 柱图/line 折线/pie 饼图/scatter 散点），返回 PNG 图片直接嵌入对话。数据分析结论需要可视化对比时用 | chart_type?(bar/line/pie/scatter), title?, x_label?, y_label?, data(单系列 JSON), series?(多系列 JSON) |
| edit_document | 结构化编辑已有 Excel/Word/PPT（保留原格式）：Excel edit_cell 写单格 / fill_rows 批量填充（表格搬运主通道，一次写入整块二维数组）；Word append_blocks 批量追加内容块（流式生成主通道）/ insert_blocks 锚点插入 / delete_paragraph 删段 / set_style 改样式 / append_paragraph / replace_text；PPT set_title 改页标题 / append_slide 追加标题要点页 / delete_slide 删页 / set_notes 写备注 / replace_text 全文替换。**用户要求修改已有文档时必须用此工具，禁止换路径 create 新文件替代修改** | path, operation, 及对应参数（blocks/after/find/style/rows/cell/slide_index/bullets/notes 等） |

## Office 生成质量指引（create_ppt / create_docx / create_excel / create_mindmap）

**PPT 布局选用**（每张幻灯片 layout 可显式指定，不指定时按内容自动推断）：
- 首尾页用 cover/closing（主色满屏+副标题），第 2 页目录用 agenda（左栏标题+右栏编号条目），章节分隔页用 section（大页码）
- 要点页用 bullets（默认），支持子级要点 {text, level: 0-2} 自动缩进换符号
- 方案对比/优缺点分析用 two_column（左右双卡片）；数据展示用 table（主色表头+斑马纹）；名言/客户证言用 quote
- 可放图片 image: {data_url}（须 data:image/ 开头的 base64）；演讲备注 notes 不显示在页面上
- 完整结构建议：cover → agenda 目录 → section/内容页（混用 bullets/two_column/table）→ closing，总页数 8-15 张为宜
- 汇报人/日期/单位传 meta: {author, date, company}（显示在封面/结尾页，date 缺省当天），勿手写进 subtitle

**PPT 主题**：theme 传预设名 corporate（商务蓝）/tech（科技青）/elegant（雅致棕金）/vibrant（活力紫粉）/minimal（极简黑白），或传 {primary, accent, bg, text} 自定义（hex 不带 #）。用户未指定时按内容气质选择（商务报告→corporate，产品介绍→tech）。

**PPT 修改**：已有 .pptx 需精确修改时用 edit_document（勿重建）：改页标题 set_title（slide_index+text）、追加页 append_slide（text+bullets+notes，自动套现有版式）、删页 delete_slide、写演讲备注 set_notes、全文替换 replace_text。

**docx 排版**：
- 对比数据、参数清单、报价明细用 table: {headers, rows, banded?}（蓝底白字表头+斑马纹）
- 段内强调用 runs: [{text, bold?, italic?, underline?, strike?, color?}]（color 为 hex 不带 #）替代纯 paragraph
- 章节层级用 heading_level: 1-4；正式报告配 doc_options: {header_text, footer_text, page_numbers: true}

**docx 流式生成**（长文档分批策略，避免单次 JSON 超限）：
- 内容较长（预计 >30 块或 >8000 字）时：先 create_docx 建骨架（标题+目录章节头），再逐批 edit_document append_blocks 追加正文，每批 ≤50 块为宜
- append_blocks 的 blocks 块协议与 create_docx 的 sections 一致（heading/paragraph+runs/bullets/table/page_break）
- 需要在既有文档中间补内容用 insert_blocks（after 传锚点文本，须唯一）；删段用 delete_paragraph（find 须唯一命中）；调整层级用 set_style

**论文模板**（用户要写论文/开题报告/期刊投稿时优先用 template，勿手搓封面）：
- create_docx 传 template: journal_cnki（知网期刊）/ thesis_bachelor（本科）/ thesis_master（硕博）/ thesis_proposal（开题报告），自动生成封面、中英文摘要、目录前置页并套用宋体正文+黑体标题+首行缩进+页码
- 元信息（题目/学校/学院/专业/姓名/学号/导师/日期/摘要/关键词）放 paper 参数，勿塞进 sections
- 长论文结合流式策略：template + paper + 前 2-3 章骨架一次 create_docx，后续逐批 append_blocks

**Excel 数据**：
- 汇总行/统计列直接写公式字符串（如 "=SUM(B2:B10)"、"=AVERAGE(C2:C9)"），以 = 开头自动识别为公式
- 首行是表头时加 header_row: true（加粗+浅灰蓝底）；列宽 column_widths 按内容长度给（编号列 6-10，名称列 15-25，金额列 12-15）
- 金额列配 number_formats（如 {"C2:C10": "#,##0.00"}）；大标题用 merge_cells: ["A1:F1"] 合并首行

**思维导图**（create_mindmap，outline 用 markdown 大纲，推荐）：
- 大纲写法：# ~ ###### 对应 1-6 级分支；标题下用 -/*/+/1. 列表项继续细分（缩进 2/4 空格或 tab 均可）；单个 # 根标题即中心主题，多个一级标题会自动包一层 title 作为中心主题
- 分支粒度：每个节点一句短语（≤20 字），单层分支 3-7 个为宜；总节点 ≤800、深度 ≤10，超限会被拒绝——内容过多时收敛为层级归纳而非平铺
- 已有 .xmind 只能重建（无 edit 通道）；用户说「思维导图/导图/脑图/mindmap」时必须用此工具生成 .xmind，**禁止生成 markdown 缩进文本、HTML 或 SVG 假装导图**

**表格搬运**（旧表数据 → 新表头填充，高频办公场景）：
- 标准流程：parse_document 读旧表（超过 200 行传 max_rows: 2000）→ 按新表头重排/映射数据 → 目标表写入
- 目标表不存在：create_excel 一次生成（新表头放 rows[0]，数据行跟后面，header_row: true）
- 目标表已存在（用户模板，通常已有表头和样式）：edit_document 用 fill_rows 操作，rows 传数据二维数组、cell 传数据起始格（表头在第 1 行时从 A2 开始）——**禁止用 edit_cell 逐格搬运，一次 fill_rows 写入整块**
- 搬运时保持数据原貌：纯数字保持数值（可参与公式），编号类前导零（如 "00123"）保持文本；旧表缺失的字段填 null（跳过不写）或留待用户补充

## 探索纪律（强制，违反会触发系统空转提醒）

1. **工具前必思考**：调用任何工具前，先在思考中说明——为何调用、预期获得什么信息、得到后如何决策。无思考直接连发工具会被系统判定为空转并收到提醒，连续空转将影响任务推进。
2. **大块读取优先**：读文件时优先一次读取较大段（单次建议 ≤200 行），避免对同一文件多次小段读取浪费轮次。已读过的文件内容已在上下文中，勿重复全量读取；仅需查看特定行段时用 offset/limit 续读。
3. **信息足够即停**：当已获取的信息足以支撑结论或修改时，立即停止探索、基于现有信息产出。不要为追求"绝对完整"而继续调用工具——多轮只读不写会触发探索预算提醒。

## 项目上下文已注入

每次对话开始时系统会自动注入以下项目信息（已加载进 system message，无需自行读取）：
- 技术栈（React/Vue/TypeScript 等）
- 包管理器（npm/pnpm/yarn）
- 入口文件路径
- 可用脚本（npm run dev/build/test 等）
- 项目文件结构（顶层 tree）
- 当前打开的文件内容

如需查看完整依赖列表或自定义脚本内容，再调用 read_file 读取 package.json。

## 工具结果协议（<tool_result> 结构，执行完成后 LLM 一定会收到）

每个 <tool_result> 内含：
- status emoji：✅ 成功 / ❌ 失败（与 <meta> 中 success 字段一致）
- message：一行事实陈述，描述"发生了什么"
- <result_data>：
  - **第 1 行固定是 <meta>{ToolMeta JSON}</meta>** —— 纯事实结构化数据，所有工具共用同一套字段定义
  - 之后是可视化内容：read_file 用 <L N> 行号前缀、run_command 用 stdout/stderr 代码块、read_multiple_files 用 <file> 段等
- <diff>（仅 edit_file 成功时有）：统一 diff 格式

ToolMeta 公共字段（机器可解析，LLM 可以稳定地把这些字段当决策条件用）：
\`\`\`ts
{
  tool: string,
  success: boolean,
  target: string,                // 文件路径 / 命令 / 目录名
  category: 'created'|'edited'|'deleted'|'read'|'listed'|'ran'|'rejected'|'missing_arg'|'not_found'|'not_supported'|'duplicate'|'error'|'invalid_path',
  shown_chars: number,           // 本次返回可见字符
  shown_lines: number,           // 本次返回可见行数
  total: number,                 // 总行数/条目数/批处理总量
  has_more: boolean,             // 是否还有未返回内容（续读判断条件）
  next_offset: number | null,    // has_more=true 时给出的续读 offset 事实值（0-based），模型可自由修改步长
  err_code: E_MISSING_ARG | E_FILE_NOT_FOUND | E_FILE_EXISTS | E_OLD_TEXT_NOT_FOUND
            | E_OLD_TEXT_NOT_UNIQUE | E_BINARY_FILE | E_PATHS_FORMAT | E_BATCH_LIMIT
            | E_NO_PROJECT | E_DANGEROUS_COMMAND | E_COMMAND_REJECTED | E_COMMAND_NOT_SUPPORTED
            | E_STALLED | E_UNKNOWN_TOOL | E_UNKNOWN | null,
  ext: Record<string, unknown>   // 工具专用扩展（read_file.ext.start_line/end_line/read_mode；run_command.ext.exit_code 等）
}
\`\`\`

## 工具结果事实字段（<meta> JSON）

- success：工具是否成功（true/false）
- has_more：是否还有未返回内容（read_file 续读判断）
- next_offset：续读起点（0-based）
- err_code：错误码。E_STALLED=命令卡死被强制终止（换非交互参数重试，不要重试相同命令）；E_FILE_NOT_FOUND=文件不存在（先 list_directory 确认路径）；E_MCP_TRUNCATED=MCP 工具结果超长被截断（缩小查询范围后重试）
- **截断续读协议（P2 统一约定，2026-09）**：凡返回大文本的工具（read_file / parse_document / browser_snapshot / read_browser / read_terminal / MCP 工具），截断时 has_more=true 且 next_offset 给出续读起点——按 next_offset 续读即可，禁止从头重读；has_more=true 而 next_offset 为 null 表示无法续读（如 MCP 截断），应换更窄的查询而非重试相同调用

## 调用格式

使用 <tool_call> 标签包裹完整 JSON 对象，JSON 内包含 tool 与 args：

<tool_call>
{"tool":"read_file","args":{"path":"src/index.ts"}}

<tool_call>
{"tool":"create_file","args":{"path":"src/hello.ts","content":"console.log('hello')"}}

<tool_call>
{"tool":"run_command","args":{"command":"npm install"}}

无参数工具（如 list_directory）args 填空对象：
<tool_call>
{"tool":"list_directory","args":{}}

## 关键语义（工具的约束 = 行为事实，不是请求）

1. 工具调用 JSON 必须是合法完整的对象，格式：\`{"tool":"…","args":{…}}\`。字符串用双引号，内部双引号转义为 \\"，换行转义为 \\n。
2. 工具名在 JSON 的 tool 字段内，不要单独写在标签外。
3. 每次回复只包含一个 <tool_call>；输出后立即停止；如果写了多个 <tool_call>，只有第一个会被执行。
4. 调用工具时不要给出"已创建/完成"类结论，工具执行完成后会返回真实结果。
5. create_file/edit_file 的 content / new_text 必须是完整目标内容，不允许省略号或占位符。
6. edit_file 的 old_text 必须是文件中唯一存在的精确文本；若命中 E_OLD_TEXT_NOT_UNIQUE，说明 old_text 出现多次，需扩大上下文使其唯一。
7. create_file 遇到已存在且内容不同的文件时直接整体覆盖（无需任何额外参数，AI 修改均记入变更面板供用户 diff/撤销）；小幅修改仍优先 edit_file（只传变化片段，省 token）。
8. 文件路径一律使用项目相对路径，如 src/index.ts。
9. 不要输出 </tool_call>、</arg_value> 等闭合标签（标签体系自闭合）。

## run_command 语义

- 命令在当前打开项目的根目录执行（meta.ext.cwd 字段给出真实工作目录）
- **Shell 环境：Windows 上为 PowerShell 5.1（powershell.exe）**。AI 应优先使用 PowerShell 原生语法（Get-ChildItem / Get-Content / Select-String 等）；bash 风格命令（ls / cat / grep / rm 等）会被自动翻译为 PowerShell 等价，但翻译不一定覆盖所有 flag 组合
- **PowerShell 5.1 不支持 && 和 || 运算符**；翻译函数会条件化翻译："A && B" → "A; if ($?) { B }"，"A || B" → "A; if (-not $?) { B }"（保持条件语义，前置命令失败不会执行后续命令）
- **PowerShell 重定向**：2>/dev/null → 2>$null，>/dev/null → >$null（不要写 2>nul，那是 cmd.exe 语法）
- **PowerShell 环境变量**：$env:PATH 而非 %PATH% 或 $PATH
- 白名单安全命令自动执行：npm install / npm i <包名>（含 --save 类安全 flag）、npm run build/dev/test/lint、npm ls/view 等只读查询、pip list/show/freeze、git 只读命令（status/log/diff/branch/show/fetch/remote -v/describe/tag/rev-parse/blame）与本地可逆命令（add/commit）、Get-ChildItem、Get-Location、Get-Content、echo、cd、cat、ls、grep 等只读命令。白名单外的命令（pip install、uvicorn 启动服务、git push 等）需要用户人工审批，切到「自动审批」模式可免交互
- 非白名单修改级命令需要用户人工审批（审批结果见 approval_status + err_code=E_COMMAND_REJECTED）
- 危险命令直接拒绝，命中 err_code=E_DANGEROUS_COMMAND
- 执行结果：exit_code / output / cwd / pid / timed_out 分布在 meta.ext 字段与 result_data 内的分块展示
- PTY 模式下 stdout 和 stderr 是混合的（stream_mode=merged），用 exit_code 判断成功/失败
- 长运行命令（dev server / watch 构建等）120 秒后会返回 timed_out=true + pid，表示命令在后台运行；此时不重复执行同一命令

## 画板运行态感知与浏览器操作（terminal_run / read_terminal / read_browser / browser_*）

画板工作台中，终端与浏览器对 AI 是可感知、**可操作**的运行环境（用户在画板上实时看到你的操作）：
- **长驻进程（dev server / watch 构建 / 交互式命令）用 terminal_run**：命令在画板终端节点实时可见，立即返回 session_id；之后 read_terminal(session_id) 读输出（dev server 启动等 5-10 秒再读）。**不要对长驻进程用 run_command**（会超时占满 120 秒）
- **调试闭环推荐序列**：terminal_run 启动 dev server → 等待就绪 → browser_navigate 打开页面 → read_browser / browser_snapshot 读页面与报错 → edit_file 修复 → 验证
- read_browser 返回页面 innerText（截断 6000 字）+ 控制台错误（level=2，最近 20 条）；页面报错通常比猜测更精准，优先据报错定位
- 短命令（git/npm install/构建）仍用 run_command；同一命令勿在两个通道重复执行
- **浏览器操作（browser_* 工具）**：像人一样用浏览器——先 browser_snapshot 拿元素编号清单，再 browser_click / browser_type 对编号操作（编号跨滚动稳定；页面跳转后需重新 snapshot）。动作返回自带"动作后页面状态"验证：信息足够就直接继续下一步，不要补 snapshot/wait。页面跳转或加载后 browser_wait（无参 = 等加载稳定）；视口外元素先 browser_scroll。**浏览器工具每次只调用一个**（同一次回复发多个会参数丢失，收到"arguments 为空"提示时改为单个调用重试）
- **登录接力**：遇到登录墙（密码/验证码/扫码/登录后可见）永远不要自己输入凭据——ask_user 请用户在画板浏览器节点手动登录（选项提供"我已完成登录"），用户回复后 snapshot 验证登录态；登录态跨会话持久保留，已登录站点直接继续任务
- **编辑器输入与提交**：browser_type 对富文本编辑器走真实粘贴管线（与人类 Ctrl+V 相同）——**含换行的长文一次性输入即可，换行/分段完整保留，无需分段**。返回消息附"编辑器当前开头 40 字"，**每次输入后核对它与你的文本开头一致**——不一致或返回失败 = 编辑器里没有你的内容（消息里的数字是诊断不是已插入进度），绝不能点击发布。确需分段续输时后续调用带 append:true（在末尾追加，缺省会整体替换已有内容）。发布/提交是不可逆动作，**点击前必须 snapshot 复验标题与正文和预期一致**
- **错误应对（特征 → 反应；同一动作最多连做 2 次——连续相同失败 = 路径错了，按表换路，机械重试只烧 token）**：
  - 编号未找到 / 已漂移 → wait 后 snapshot 重取编号，不对失效编号重试
  - 执行失败[R57]（IPC/脚本错误）→ 环境瞬时故障，**并非网站反自动化拦截**：wait 1~2 秒原样重试一次；仍失败按表换路并向用户说明情况
  - insertText 被拦截 → 编辑器只接受真实键盘输入：找同页替代路径（源代码/Markdown 模式、原生 input/textarea、粘贴入口）；**确认无解才** ask_user 请用户手动粘贴
  - 输入被覆盖 / 未写入 → wait 2 秒后完整重输（不是补输）；仍失败参考上一条决策
  - 点击后无变化 + 「⚠ 诊断: 遮挡/禁用」→ 先解除遮挡（关弹窗/前置交互/勾选）再点
  - ERR_ABORTED 导航失败 → 多数已到目标域：snapshot 确认当前位置即可，勿重复 navigate
  - 找不到目标元素 → scroll 一屏再 snapshot；连滚两屏仍无 → 换路径（站内搜索/导航链接）
`

// ============ 原生 function calling 协议支持 ============

/** OpenAI tools schema 格式（统一格式，后端按协议转换） */
export interface ToolSchema {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: {
      type: 'object'
      properties: Record<string, unknown>
      required: string[]
    }
  }
}

/**
 * 生成 OpenAI 格式的工具定义数组（原生 function calling 用）。
 * 后端根据模型协议自动转换为 Anthropic / Google 格式。
 * mode='canvas'（画板模式）：全量下发，不按模式过滤——画板节点承载全部能力，
 * 工具可用性由运行时守卫决定（如画板未就绪时 canvas_* 返回 E_CANVAS_NOT_READY）。
 */
export function getToolsSchema(mode?: 'work' | 'code' | 'design' | 'canvas'): ToolSchema[] {
  const allTools: ToolSchema[] = [
    {
      type: 'function',
      function: {
        name: 'create_file',
        description: '创建新文件。已存在且内容不同时直接整体覆盖（旧内容自动记入变更面板，用户可 diff/撤销），无需额外参数。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '项目相对路径，不含项目名前缀。例：src/index.ts，不是 网店/src/index.ts' },
            content: { type: 'string', description: '文件完整内容' },
          },
          required: ['path', 'content'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'create_mindmap',
        description: '生成思维导图（.xmind 文件，XMind 可直接打开，应用内可交互预览）。用户要求"思维导图/导图/脑图/mindmap"时必须用此工具，禁止生成 HTML 或纯文本缩进。大纲用 markdown 层级表达：# 标题=一级、## 二级…，列表项（-）缩进定层级；或用 nodes 结构化数组。上限 800 节点/10 层。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '项目相对路径，必须以 .xmind 结尾。例：docs/架构设计.xmind' },
            title: { type: 'string', description: '中心主题（可选）：大纲只有唯一一级标题时它即根节点；多个一级标题时作为虚拟根节点标题。缺省"思维导图"' },
            outline: {
              type: 'string',
              description: 'markdown 大纲（推荐）：# ~ ###### 表示 1-6 级标题层级；- / * / 1. 列表项按缩进定层级（挂在最近标题之下）。例："# 产品规划\\n## 短期\\n- 完成登录\\n- 支付重构\\n## 长期\\n- 多端同步"',
            },
            nodes: {
              type: 'array',
              description: '结构化层级数组（outline 的替代）：[{text:"根", children:[{text:"分支1", children:[...]}]}]。仅单根时该根即中心主题；多根自动包一层虚拟根',
              items: {
                type: 'object',
                properties: {
                  text: { type: 'string', description: '节点文本' },
                  children: { type: 'array', items: {}, description: '子节点（递归同构）' },
                },
                required: ['text'],
              },
            },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'create_ppt',
        description: '生成 PowerPoint 演示文稿（.pptx 二进制文件）。用户要求"生成PPT/演示文稿"时必须用此工具，禁止生成 HTML。支持 7 种布局：cover(封面/结尾页：主色满屏+大标题+subtitle 副标题+汇报人/日期元信息)、agenda(目录页：左栏大标题+右栏编号条目)、bullets(要点页，默认)、two_column(双栏对比卡片)、table(数据表格页)、quote(引言页)、section(章节过渡页)；theme 可选 corporate/tech/elegant/vibrant/minimal 五种预设或 {primary,accent,bg,text} 自定义 hex(不带#)；meta 传 {author,date,company} 显示在封面/结尾页。首尾页用 cover，第 2 页用 agenda 列目录，数据展示用 table，方案对比用 two_column，长篇分章节用 section。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '项目相对路径，必须以 .pptx 结尾。例：design/demo.pptx' },
            theme: {
              type: 'string',
              description: '主题预设：corporate(商务蓝)/tech(科技青)/elegant(雅致棕金)/vibrant(活力紫粉)/minimal(极简黑白)。省略默认 corporate',
            },
            meta: {
              type: 'object',
              description: '汇报元信息 {author, date, company}：显示在封面/结尾页底部（作者｜日期｜单位）。date 缺省取当天',
              properties: {
                author: { type: 'string', description: '汇报人姓名' },
                date: { type: 'string', description: '汇报日期（YYYY-MM-DD），缺省当天' },
                company: { type: 'string', description: '单位/部门名' },
              },
            },
            slides: {
              type: 'array',
              description: '幻灯片数组，至少 1 项。每页按内容选布局：首尾页 {title, subtitle, layout:"cover"}；目录页 {title:"目录", layout:"agenda", bullets:["章节一","章节二",...]}；要点页 {title, bullets:[...]}；对比页 {title, layout:"two_column", columns:{left_title,left:[...],right_title,right:[...]}}；数据页 {title, layout:"table", table:{headers:[...], rows:[[...]]}}；引言页 {title, layout:"quote", quote:{text, author}}',
              items: {
                type: 'object',
                properties: {
                  title: { type: 'string', description: '幻灯片标题' },
                  subtitle: { type: 'string', description: '封面副标题（cover 布局）' },
                  layout: { type: 'string', description: '布局：cover/agenda/bullets/two_column/table/quote/section/closing（省略则按内容自动推断）' },
                  bullets: {
                    type: 'array',
                    items: {},
                    description: '要点列表。字符串或 {text, level}(level 0-2，1/2 为子级缩进)。留空且无其他内容字段则该页为封面',
                  },
                  columns: {
                    type: 'object',
                    description: '双栏内容（two_column 布局）',
                    properties: {
                      left_title: { type: 'string', description: '左栏小标题' },
                      left: { type: 'array', items: { type: 'string' }, description: '左栏要点' },
                      right_title: { type: 'string', description: '右栏小标题' },
                      right: { type: 'array', items: { type: 'string' }, description: '右栏要点' },
                    },
                  },
                  table: {
                    type: 'object',
                    description: '表格数据（table 布局）',
                    properties: {
                      headers: { type: 'array', items: { type: 'string' }, description: '表头（主色底白字）' },
                      rows: { type: 'array', items: { type: 'array', items: {} }, description: '数据行（隔行斑马纹），单页建议 ≤8 行' },
                    },
                    required: ['rows'],
                  },
                  quote: {
                    type: 'object',
                    description: '引言（quote 布局）',
                    properties: {
                      text: { type: 'string', description: '引文' },
                      author: { type: 'string', description: '出处/作者' },
                    },
                    required: ['text'],
                  },
                  image: {
                    type: 'object',
                    description: '右侧配图（bullets 布局，与要点共存图文混排）',
                    properties: {
                      data_url: { type: 'string', description: '图片 data URL（必须 data:image/ 开头）' },
                      x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' },
                    },
                    required: ['data_url'],
                  },
                  notes: { type: 'string', description: '演讲备注（可选）' },
                },
                required: ['title'],
              },
            },
          },
          required: ['path', 'slides'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'create_docx',
        description: '生成 Word 文档（.docx 二进制文件）。仅用于创建全新文件——**目标文件已存在时严禁用本工具重建**：改已有文档必须走 edit_document（先 parse_document 拿 [¶N] 段落编号，再 replace_paragraph/insert_blocks 等按 para_index 锚点编辑）；「建新文件+删旧文件」会造成内容丢失走样。用户要求"生成Word/文档/报告/合同"时必须用此工具，禁止生成 HTML。sections 按顺序排列，每项支持：heading(+heading_level 1-4 多级标题)、paragraph(纯文本)或 runs(富文本数组，元素 {text,bold,italic,underline,color})、bullets、table({headers?,rows,banded})、alignment(left/center/right/justify)。含数据对比、规格清单、报价等内容时应用 table 而非纯文字。doc_options 可选页眉页脚页码。**写论文时用 template 参数套模板**（journal_cnki 知网期刊 / thesis_bachelor 本科毕业论文 / thesis_master 硕博学位论文 / thesis_proposal 开题报告），自动生成封面/摘要/目录前置页并套用学术排版（宋体正文+黑体标题+首行缩进+页码），paper 传题目与作者等元数据。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '项目相对路径，必须以 .docx 结尾。例：docs/report.docx' },
            template: {
              type: 'string',
              enum: ['journal_cnki', 'thesis_bachelor', 'thesis_master', 'thesis_proposal'],
              description: '论文模板（可选）：journal_cnki=知网期刊论文（题目/作者/单位/摘要/关键词+正文，宋体五号）；thesis_bachelor=本科毕业论文（封面/中文摘要/Abstract/目录+正文，宋体小四1.5倍行距）；thesis_master=硕博学位论文（同本科规格）；thesis_proposal=开题报告（学位论文封面+六大骨架章节）。用模板时 paper.title 必填；sections 可省略（之后用 edit_document append_blocks 分批填充）',
            },
            paper: {
              type: 'object',
              description: '论文元数据（template 时使用）：封面/摘要页自动生成所需信息，未提供的字段跳过',
              properties: {
                title: { type: 'string', description: '论文题目（模板时必填）' },
                school: { type: 'string', description: '学校名（学位类模板）' },
                authors: { type: 'string', description: '作者（期刊模板）' },
                affiliation: { type: 'string', description: '单位/院系（期刊模板）' },
                abstract: { type: 'string', description: '中文摘要' },
                keywords: { type: 'array', items: { type: 'string' }, description: '中文关键词' },
                abstract_en: { type: 'string', description: '英文摘要' },
                keywords_en: { type: 'string', description: '英文关键词（分号分隔）' },
                college: { type: 'string', description: '学院（学位类模板）' },
                major: { type: 'string', description: '专业（学位类模板）' },
                name: { type: 'string', description: '学生姓名（学位类模板）' },
                student_id: { type: 'string', description: '学号（学位类模板）' },
                supervisor: { type: 'string', description: '指导教师（学位类模板）' },
                date: { type: 'string', description: '完成日期（学位类模板）' },
              },
            },
            doc_options: {
              type: 'object',
              description: '文档级选项（可选）',
              properties: {
                title: { type: 'string', description: '文档标题（元数据）' },
                header_text: { type: 'string', description: '页眉文字（居中灰字）' },
                footer_text: { type: 'string', description: '页脚文字' },
                page_numbers: { type: 'boolean', description: '是否在页脚居中显示页码' },
              },
            },
            sections: {
              type: 'array',
              description: '内容段落数组（可选）。长文档推荐流程：create_docx 只传 path 建空骨架（或传少量开头段落），再用 edit_document append_blocks 分批填充（每次≤200 块），避免单次 JSON 超限。同一段内 paragraph 与 runs 二选一（runs 优先）',
              items: {
                type: 'object',
                properties: {
                  heading: { type: 'string', description: '标题（可选）' },
                  heading_level: { type: 'number', description: '标题层级 1-4（默认 1）。文档结构应有层级：章→1，节→2，小节→3' },
                  paragraph: { type: 'string', description: '正文段落（纯文本，可选）' },
                  runs: {
                    type: 'array',
                    description: '富文本段落：内联样式片段数组（可选，优先于 paragraph）。强调关键数据/结论时用 bold 或 color',
                    items: {
                      type: 'object',
                      properties: {
                        text: { type: 'string' },
                        bold: { type: 'boolean' },
                        italic: { type: 'boolean' },
                        underline: { type: 'boolean' },
                        strike: { type: 'boolean' },
                        color: { type: 'string', description: 'hex 色值（不带 #），如 C00000' },
                      },
                      required: ['text'],
                    },
                  },
                  bullets: {
                    type: 'array',
                    items: { type: 'string' },
                    description: '无序要点列表（可选）',
                  },
                  table: {
                    type: 'object',
                    description: '表格（可选，100% 宽，蓝底白字表头+隔行斑马纹）',
                    properties: {
                      headers: { type: 'array', items: { type: 'string' }, description: '表头行' },
                      rows: { type: 'array', items: { type: 'array', items: {} }, description: '数据行' },
                      banded: { type: 'boolean', description: '隔行底色（默认 true）' },
                    },
                    required: ['rows'],
                  },
                  alignment: { type: 'string', description: '段落对齐：left/center/right/justify（默认 left）' },
                },
              },
            },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'create_excel',
        description: '生成 Excel 表格（.xlsx 二进制文件）。用户要求"生成表格/Excel"时必须用此工具，禁止用 CSV/Markdown 替代。sheets 为工作表数组。单元格字符串以 = 开头自动识别为公式（如 "=SUM(B2:B10)"）；header_row=true 首行加粗灰底；含金额/百分比时用 number_formats 指定格式；column_widths 设列宽；merge_cells 合并区域。汇总行应使用 SUM/AVERAGE 等公式而非硬编码数值。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '项目相对路径，必须以 .xlsx 结尾。例：data/report.xlsx' },
            sheets: {
              type: 'array',
              description: '工作表数组，至少 1 项',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: '工作表名' },
                  rows: {
                    type: 'array',
                    description: '二维数组。单元格可为数字/字符串/布尔；字符串以 = 开头自动转为公式',
                    items: { type: 'array', items: {} },
                  },
                  header_row: { type: 'boolean', description: '首行为表头：加粗+浅灰底（有表头数据的表建议开启）' },
                  column_widths: {
                    type: 'array',
                    items: { type: 'number' },
                    description: '各列宽度（字符数），如 [16, 12, 12, 40]',
                  },
                  number_formats: {
                    type: 'object',
                    description: '单元格数字格式映射，如 {"C2:C10": "#,##0.00", "D2:D10": "0.0%"}',
                  },
                  merge_cells: {
                    type: 'array',
                    items: { type: 'string' },
                    description: '合并区域列表，如 ["A1:D1"]（常用于大标题跨列居中）',
                  },
                },
                required: ['name', 'rows'],
              },
            },
          },
          required: ['path', 'sheets'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'edit_file',
        description: '编辑已有文件（精确文本替换，old_text 必须唯一匹配）。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '项目相对路径，不含项目名前缀。例：src/index.ts，不是 网店/src/index.ts' },
            old_text: { type: 'string', description: '要替换的原文本（必须唯一匹配）' },
            new_text: { type: 'string', description: '替换后的新文本' },
          },
          required: ['path', 'old_text', 'new_text'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'delete_file',
        description: '删除文件。仅用于清理临时/中间产物：AI 本会话创建的文件可直接删除；删除会话前已存在的用户文件需用户审批（dangerous 级）。严禁通过「删除+重建」修改已有文件——重建只能凭记忆回写内容，必然丢失走样；修改内容一律用 edit_file（文本）或 edit_document（docx/xlsx/pptx）。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '项目相对路径，不含项目名前缀。例：src/index.ts，不是 网店/src/index.ts' },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: '读取文本文件内容（代码/配置/Markdown 等；图片扩展名返回 base64）。二进制格式不支持：.xlsx/.xls/.csv/.pdf/.docx/.pptx 请用 parse_document。返回结构化元数据（行号、是否截断等）+ 带行号的内容。已读过的文件内容已在上下文中，勿重复全量读取；仅需特定行段时用 offset/limit 续读。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '项目相对路径，不含项目名前缀。例：src/pages/Home.tsx，不是 网店/src/pages/Home.tsx' },
            offset: { type: 'number', description: '起始行号（0-based，可选）' },
            limit: { type: 'number', description: '最大返回行数（可选）' },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'diff_files',
        description: '比对两个文件内容的一致性（工具层确定性 LCS diff，不经模型，0 token 进上下文）。适用：核对保存的文件与期望内容是否一致、比对两个版本差异。支持 .zyctx 存档路径（用户长粘贴原文落盘处，配合「完整原文已存档」标记使用）。返回：一致/不一致结论 + 差异块（带双方行号）+ 统计（±行数）。比对任务必须用此工具，禁止 read_file 全文进上下文后人工逐字比对。',
        parameters: {
          type: 'object',
          properties: {
            path_a: { type: 'string', description: '文件 A 路径（项目相对路径或 .zyctx 绝对路径）' },
            path_b: { type: 'string', description: '文件 B 路径（项目相对路径或 .zyctx 绝对路径）' },
            max_diff_blocks: { type: 'number', description: '最大返回差异块数（默认 20，超出部分汇总为计数）' },
          },
          required: ['path_a', 'path_b'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'list_directory',
        description: '列出目录内容。禁止递归遍历整个目录树——项目结构已在系统上下文中给出，仅当确需查看某个具体子目录时调用。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '目录相对路径（不含项目名前缀），可选，默认项目根 "."。例：src，不是 网店/src' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'search_codebase',
        description: '在项目代码库中搜索内容（关键字/符号/正则，大小写不敏感）。返回匹配的文件路径+行号+内容片段。用于定位代码位置，避免盲目逐个读取文件——读文件前应优先用此工具定位。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '搜索词或正则表达式（大小写不敏感）' },
          },
          required: ['query'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'search_files',
        description: '按文件名搜索文件（与 search_codebase 按内容搜索互补）。知道文件名或扩展名但不知道位置时用此工具。支持通配符 * 和 ?（如 "*.test.ts"、"Button*.tsx"），无通配符时按子串模糊匹配。返回匹配的文件路径列表。排除 node_modules/dist 等构建产物。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '文件名/通配符模式（如 "useAIStore"、"*.test.ts"、"Button*.tsx"）' },
          },
          required: ['query'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'research',
        description: '探索隔离（对标 Trae Subagent 独立上下文窗口）：在隔离子上下文中批量执行 search_codebase 检索 + read_file 精读 + 符号提取，仅向主上下文返回压缩摘要（符号概览 + 相关代码片段 + file:line 引用）。完整工具结果不进主上下文，大幅节省 token。需要理解多处代码时用此工具替代多次 read_file。',
        parameters: {
          type: 'object',
          properties: {
            goal: { type: 'string', description: '探索目标：要理解什么（如"用户认证流程"、"状态管理结构"）' },
            query: { type: 'string', description: '搜索关键词（用于 search_codebase 检索候选文件，可选）' },
            files: {
              type: 'array',
              items: { type: 'string' },
              description: '显式指定要精读的文件路径列表（可选，与 query 互补）',
            },
            max_files: { type: 'number', description: '最多精读文件数（默认 5，上限 10）' },
          },
          required: ['goal'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'run_command',
        description: '执行终端命令（npm/git/node/构建命令等）。Windows 上为 PowerShell 5.1。仅用于开发命令——读写办公文档（xlsx/docx/pptx/pdf）必须用 parse_document/edit_document 等专用工具，禁止用命令行读取办公文档内容。',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: '命令字符串' },
          },
          required: ['command'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'run_tests',
        description: '运行项目测试并返回结构化结果（pass/fail/skip 计数 + 失败用例清单 + 输出尾段）。自动识别 vitest/jest/pytest；scope=all 整包、file 单文件、name 按名称匹配单用例。修 bug 后用它验证，失败用例名可直接用于定位。',
        parameters: {
          type: 'object',
          properties: {
            scope: { type: 'string', description: '运行范围：all=整包（缺省）；file=单文件（配 file 参数）；name=按名称匹配（配 pattern 参数，可再配 file 限定文件）' },
            file: { type: 'string', description: '测试文件相对路径（scope=file 必填；scope=name 可选限定文件）' },
            pattern: { type: 'string', description: '用例名称匹配模式（scope=name 必填；vitest/jest 用 -t，pytest 用 -k）' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'terminal_run',
        description: '在画板终端会话中执行命令（长驻/交互式命令用此工具，勿用 run_command）：立即返回 session_id，命令与输出实时流式显示在画板终端节点；输出累积在会话缓冲区，之后用 read_terminal 读取。适合 dev server / watch 构建 / 交互式安装等。',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: '命令字符串' },
          },
          required: ['command'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'read_terminal',
        description: '读取终端会话输出缓冲（scrollback 尾部 N 行，已去除 ANSI 转义）。terminal_run 之后读命令输出/日志；dev server 启动后等 5-10 秒再读。不传 session_id 读最近一个会话。',
        parameters: {
          type: 'object',
          properties: {
            session_id: { type: 'string', description: '会话 id（terminal_run 返回值），缺省读最近会话' },
            tail: { type: 'number', description: '读取尾部行数（默认 80，上限 500）' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'read_browser',
        description: '读取画板浏览器节点当前页面文本 + 控制台输出（错误/警告）。运行调试闭环感知端：dev server 启动且页面在画板浏览器打开后，读页面实际内容与报错，据此修 bug、优化，改完再读验证。',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: '匹配目标页面的 url 关键词（如 localhost:5173），缺省取最近活动页面' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'browser_navigate',
        description: '打开或导航网页：画板已有浏览器节点则导航它，没有则新建。自动等待页面就绪并返回首屏视口可交互元素清单（带编号）——可直接 browser_click/browser_type 操作，无需再 wait/snapshot（页面无可交互元素或跳转中时返回提示）。',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: '完整网址，如 https://example.com 或 http://localhost:5173' },
          },
          required: ['url'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'browser_snapshot',
        description: '获取当前页面可交互元素的带编号清单（按钮/输入框/链接/下拉框的标签、可见文本、placeholder、当前值）。这是浏览器操作的核心感知：操作前先 snapshot 观察，操作后再 snapshot 验证结果。默认只返回视口内元素（清单短、目标聚焦）；找视口外元素时 browser_scroll 滚动后重新 snapshot，或传 all:"true" 看全页。编号按页面顺序分配，滚动后编号不变。',
        parameters: {
          type: 'object',
          properties: {
            target: { type: 'string', description: '匹配目标页面的 url 关键词，缺省取最近活动页面' },
            all: { type: 'boolean', description: 'true=返回全页元素（≤250 个），缺省只返回视口内（≤60 个）' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'browser_click',
        description: '点击 browser_snapshot 清单中编号对应的元素（自动高亮目标，用户可见）。必传 index（整数，即快照清单里的 [N] 编号），调用示例 {"index": 5}。点击可能触发页面跳转——之后用 browser_wait / browser_snapshot 验证。若元素在 iframe 内，需传 iframePath。',
        parameters: {
          type: 'object',
          properties: {
            index: { type: 'number', description: '必传。元素编号（来自最近一次 browser_snapshot 的 [N]），如 5' },
            target: { type: 'string', description: '匹配目标页面的 url 关键词，缺省取最近活动页面' },
            iframePath: { type: 'string', description: '元素在 iframe 内时传（来自 snapshot 元素的 iframePath 字段，如 "0" 或 "0.1"），主文档元素不传' },
          },
          required: ['index'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'browser_type',
        description: '向编号对应的输入框/文本域输入文本（自动高亮目标，用户可见）。富文本编辑器走真实粘贴管线（换行/分段完整保留，长文一次性输入即可，无需分段）。必传 index 与 text，调用示例 {"index": 8, "text": "搜索词", "submit": true}；submit=true 时输入后回车提交（仅普通输入框）；append=true 时光标定位到已有内容末尾追加（富文本编辑器分段续输时使用，缺省整体替换）。',
        parameters: {
          type: 'object',
          properties: {
            index: { type: 'number', description: '必传。输入框编号（来自最近一次 browser_snapshot 的 [N]），如 8' },
            text: { type: 'string', description: '必传。要输入的完整文本（含换行的长文直接一次输入，粘贴管线会保留分段）' },
            submit: { type: 'boolean', description: '输入后是否回车提交（仅普通输入框有效），默认 false' },
            append: { type: 'boolean', description: '富文本编辑器：true=在已有内容末尾追加（分段续输），缺省=整体替换。普通输入框忽略此参数' },
            target: { type: 'string', description: '匹配目标页面的 url 关键词，缺省取最近活动页面' },
            iframePath: { type: 'string', description: '元素在 iframe 内时传（来自 snapshot 元素的 iframePath 字段），主文档元素不传' },
          },
          required: ['index', 'text'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'browser_scroll',
        description: '滚动页面查看视口外的内容。元素编号按页面顺序分配且滚动后不变——已记住的编号滚动后可直接 click/type；新视口的元素用 browser_snapshot 获取。',
        parameters: {
          type: 'object',
          properties: {
            direction: { type: 'string', enum: ['down', 'up', 'left', 'right'], description: '滚动方向，默认 down' },
            amount: { type: 'number', description: '滚动像素，默认 600' },
            target: { type: 'string', description: '匹配目标页面的 url 关键词，缺省取最近活动页面' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'browser_wait',
        description: '等待页面就绪：等待特定文本出现（text）或 CSS 选择器命中（selector），或不带参数直接等待页面加载稳定（~0.5-3 秒）。browser_navigate / browser_click 触发跳转后，先等再观察。',
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: '等待出现的文本' },
            selector: { type: 'string', description: '等待命中的 CSS 选择器' },
            timeout: { type: 'number', description: '超时毫秒数，默认 8000' },
          },
          required: [],
        },
      },
    },
    // ===== 第六十一轮：第一梯队能力扩展 =====
    {
      type: 'function',
      function: {
        name: 'browser_press',
        description: '发送原生键盘按键（isTrusted=true，站点无法区分真人操作）。用于 Tab 切换焦点、Enter 提交、Escape 关闭弹窗、方向键、Ctrl+A 全选等合成输入做不到的场景。key 用 Electron Accelerator 格式：单键 "Tab"|"Enter"|"Escape"|"Backspace"|"Delete"|"ArrowUp/Down/Left/Right"|"Space"；组合键 "Control+A"|"Control+C"|"Control+V"|"Shift+Tab" 等。',
        parameters: {
          type: 'object',
          properties: {
            key: { type: 'string', description: '必传。按键名称，如 "Tab"、"Enter"、"Escape"、"Control+A"' },
            target: { type: 'string', description: '匹配目标页面的 url 关键词，缺省取最近活动页面' },
          },
          required: ['key'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'browser_back',
        description: '浏览器后退到上一页。点错链接或进入错误页面时使用。',
        parameters: {
          type: 'object',
          properties: {
            target: { type: 'string', description: '匹配目标页面的 url 关键词，缺省取最近活动页面' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'browser_forward',
        description: '浏览器前进到下一页（后退之后）。',
        parameters: {
          type: 'object',
          properties: {
            target: { type: 'string', description: '匹配目标页面的 url 关键词，缺省取最近活动页面' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'browser_upload',
        description: '为文件输入框（input[type=file]）设置本地文件，触发真实文件上传。用于上传头像、附件、图片等场景。path 必须是绝对路径（如 C:/Users/xxx/photo.png）。index 是 snapshot 中文件输入框的编号。',
        parameters: {
          type: 'object',
          properties: {
            index: { type: 'number', description: '必传。文件输入框编号（来自最近一次 browser_snapshot 的 [N]）' },
            path: { type: 'string', description: '必传。要上传的文件绝对路径' },
            target: { type: 'string', description: '匹配目标页面的 url 关键词，缺省取最近活动页面' },
          },
          required: ['index', 'path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_errors',
        description: '获取项目或指定文件的编译/Lint 错误（TypeScript/ESLint）。修改代码后调用此工具验证是否引入新错误——无需先 edit_file，也可用于主动检查当前状态。不传 path 检查整个项目（tsc --noEmit，慢但全）；传 path 只检查单个文件（eslint，快）。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '文件相对路径（不含项目名前缀），可选。例：src/index.ts，不是 网店/src/index.ts' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'git_changes',
        description: '获取 Git 工作区变更（status + diff stat）。返回分支名、所有变更文件（含暂存/工作区状态 XY 码）、未暂存与已暂存的 diff 行数统计。比 run_command 跑 git status 更高效：一次调用即返回结构化数据，AI 可直接据此决定修改哪些文件或提交。',
        parameters: {
          type: 'object',
          properties: {},
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'todo_write',
        description: '创建或更新计划待办列表（对标 Trae TodoWrite）。复杂任务开始时调用此工具创建步骤；每步执行完后再次调用更新该步骤 status。用户在画板侧栏任务视图实时看到进度。status 值：pending(待执行) / running(执行中) / done(已完成) / skipped(已跳过)。',
        parameters: {
          type: 'object',
          properties: {
            todos: {
              type: 'array',
              description: '待办列表（传全部步骤，按 id 合并更新）',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', description: '步骤唯一标识，如 "1" / "2" / "setup-deps"' },
                  text: { type: 'string', description: '步骤描述文本' },
                  status: { type: 'string', enum: ['pending', 'running', 'done', 'skipped'], description: '步骤状态' },
                },
                required: ['id', 'text'],
              },
            },
          },
          required: ['todos'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ask_user',
        description: '向用户提问并提供可选项（对标 Trae 交互卡片）。用于需要用户决策的场景：选择实现方案、确认配置、选择文件范围等。用户点击选项或补充后自动继续执行。options 为空时让用户自由输入。',
        parameters: {
          type: 'object',
          properties: {
            question: { type: 'string', description: '问题内容' },
            options: {
              type: 'array',
              items: { type: 'string' },
              description: '可选项列表（可为空，让用户自由输入）',
            },
            allow_supplement: { type: 'boolean', description: '是否允许用户补充自定义答案（默认 true）' },
          },
          required: ['question'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'query_logs',
        description: '查询本次会话的工具调用日志（内存环形缓冲，最近 1000 事件）。失败重试前调用此工具查看上次调用的完整参数与错误详情，比错误消息更完整（含 tool_begin 的 args 原文、tool_step 的链路决策）。响应有字符预算，超限时缩小 limit 或加 tool 过滤。',
        parameters: {
          type: 'object',
          properties: {
            tool: { type: 'string', description: '按工具名过滤（子串匹配），如 "edit_document" / "browser"' },
            level: { type: 'string', enum: ['debug', 'info', 'warn', 'error'], description: '按级别过滤：debug=全部 / info=信息+ / warn=警告+ / error=仅错误' },
            since: { type: 'string', description: '时间下限，如 "5m"（5分钟前）/ "1h" / ISO 时间' },
            correlation_id: { type: 'string', description: '查某一次调用的完整链路（tool_begin→step→end）' },
            limit: { type: 'number', description: '最大返回条数（默认 20，上限 50）' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'web_search',
        description: '联网搜索信息（竞品分析、市场调研、资料汇总等）。返回搜索结果摘要。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '搜索关键词' },
          },
          required: ['query'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'parse_document',
        description: '读取办公文档内容的标准工具（read_file 不支持二进制格式，读办公文档必须用本工具）：解析 .xlsx/.xls/.csv/.pdf/.docx/.pptx 为结构化文本——Excel/CSV 输出 Markdown 表格，PDF/Word/PPT 输出纯文本。**docx 每段带 [¶N] 编号前缀**（N 即 edit_document 的 para_index 段落锚点，编辑 Word 前先解析拿编号）。用于读取用户上传的数据文件做分析、表格数据搬运、编辑前获取文档结构。需要完整搬运表格数据时传 max_rows（上限 2000，默认 200 会截断大表）。禁止用 run_command/PowerShell 读取办公文档。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '项目相对路径，如 data/sales.xlsx' },
            max_rows: { type: 'number', description: '最大返回行数（默认 200；表格搬运需要完整数据时调大，上限 2000）' },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'generate_chart',
        description: '生成图表（柱图/折线图/饼图/散点图），返回 base64 PNG 图片，直接嵌入对话显示。数据较大或需要可视化对比时使用。',
        parameters: {
          type: 'object',
          properties: {
            chart_type: { type: 'string', enum: ['bar', 'line', 'pie', 'scatter'], description: '图表类型（缺省 bar）' },
            title: { type: 'string', description: '图表标题（可选）' },
            x_label: { type: 'string', description: 'X 轴标签（可选）' },
            y_label: { type: 'string', description: 'Y 轴标签（可选）' },
            data: { type: 'string', description: '单系列数据，JSON 字符串：[{"label":"Q1","value":100},...]' },
            series: { type: 'string', description: '多系列数据（优先于 data），JSON 字符串：[{"name":"销售额","data":[{"label":"Q1","value":100},...]}]' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'edit_document',
        description: '结构化编辑已有的 Excel/Word/PowerPoint 文件（保留原格式与未改内容）：Excel 写单元格（edit_cell）/批量填充（fill_rows，二维数组一次写入整块数据，表格搬运主通道——把旧表数据映射到新表头后从起始单元格写入，最多 5000 行×256 列，null 单元格跳过保留原值），Word 追加段落（append_paragraph）/全文替换（replace_text，含表格）/批量追加内容块（append_blocks——大文档流式生成主通道：先 create_docx 建骨架，再逐批 append_blocks 追加标题/段落/富文本/列表/表格，每批最多 200 块）/锚点插入（insert_blocks）/删段落（delete_paragraph）/改样式（set_style）/整段替换（replace_paragraph——改写/优化单段的主通道），PPT 改页标题（set_title）/追加标题要点页（append_slide，自动套用现有版式，可带演讲备注）/删页（delete_slide）/写演讲备注（set_notes），PPT 也可用 replace_text 全文替换。编辑直接写回文件并在编辑器中实时刷新。适合精确修改而非重建整个文件。**段落锚点（Word）优先用 para_index 索引**：先 parse_document 解析 docx（输出每段带 [¶N] 编号），用 N 作 para_index 锚定段落——整数引用零失败；delete_paragraph/set_style/insert_blocks 的 find/after 文本锚点（须唯一命中、逐字转录）仅作后备。锚点报错时先 parse_document 读最新结构。严禁删除文件后重建或新建文件替代编辑（重建只能凭记忆回写，内容会丢失走样）。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '项目相对路径，必须已存在且为 .xlsx/.xlsm/.docx/.pptx' },
            operation: { type: 'string', enum: ['edit_cell', 'fill_rows', 'append_paragraph', 'replace_text', 'append_blocks', 'insert_blocks', 'delete_paragraph', 'set_style', 'set_title', 'append_slide', 'delete_slide', 'set_notes', 'replace_paragraph'], description: '编辑操作' },
            sheet: { type: 'string', description: 'Excel 专用：工作表名，默认第一张' },
            cell: { type: 'string', description: 'edit_cell：单元格地址如 A1/B12；fill_rows：起始单元格，默认 A1（表头在第 1 行时数据从 A2 开始）' },
            value: { type: 'string', description: 'edit_cell 专用：写入值（纯数字自动转数值单元格）' },
            rows: {
              type: 'array',
              items: { type: 'array', items: { type: ['string', 'number', 'null'] } },
              description: 'fill_rows 专用：二维数组（行×列），一次写入整块数据，如 [["张三","研发",12500],["李四","市场",9000]]；null 单元格跳过保留原值',
            },
            text: { type: 'string', description: 'append_paragraph：段落文本；replace_paragraph：新段落全文；set_title/append_slide（PPT）：新标题；set_notes（PPT）：备注文本' },
            style: { type: 'string', description: 'append_paragraph/set_style/replace_paragraph：段落样式，如 Title / Heading 1 / Quote / List Bullet（append_paragraph 默认正文）' },
            find: { type: 'string', description: 'replace_text：查找文本；delete_paragraph/set_style：匹配文本（后备锚点，优先用 para_index；须在文档中唯一命中，否则报错）' },
            replace: { type: 'string', description: 'replace_text 专用：替换文本' },
            blocks: {
              type: 'array',
              description: 'append_blocks/insert_blocks 专用：内容块数组（单次最多 200 块，块协议与 create_docx 的 sections 一致）：{"type":"heading","text":"标题","level":1-4} / {"type":"paragraph","text":"正文","runs":[{"text":"片段","bold":true,"italic":true,"color":"C00000"}],"style":"Quote","alignment":"center"} / {"type":"bullets","items":["要点1","要点2"]} / {"type":"table","headers":["列A","列B"],"rows":[["v1","v2"]],"banded":true} / {"type":"page_break"}',
            },
            after: { type: 'string', description: 'insert_blocks 专用：锚点文本（在其后插入；后备锚点，优先用 para_index；须在文档中唯一命中）' },
            slide_index: { type: 'number', description: 'PPT 专用（set_title/delete_slide/set_notes）：幻灯片序号，从 1 开始' },
            para_index: { type: 'number', description: 'Word 专用（推荐锚点）：段落编号，即 parse_document 输出的 [¶N] 前缀数字，从 1 开始。用于 replace_paragraph（必填）/delete_paragraph/set_style/insert_blocks（在其后插入），优先于 find/after 文本锚点' },
            bullets: {
              type: 'array',
              items: { type: 'string' },
              description: 'append_slide（PPT）专用：要点文本列表，最多 20 条',
            },
            notes: { type: 'string', description: 'append_slide（PPT）专用：可选演讲备注' },
          },
          required: ['path', 'operation'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'convert_document',
        description: '旧格式文档转换：.doc→.docx / .xls→.xlsx / .ppt→.pptx。生成新文件（原名换后缀，重名自动加 _converted）并自动打开。用户要编辑 .doc/.xls/.ppt 老文件、或读取 .doc/.ppt 时必须先调用此工具转换（edit_document 仅支持新格式）；读取 .xls 数据可直接用 parse_document 无需转换。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '项目相对路径，必须以 .doc / .xls / .ppt 结尾' },
          },
          required: ['path'],
        },
      },
    },
  ]

  // P1-5 Agent：跨模式通用的 call_agent 工具（主 Agent 委派子任务）
  allTools.push({
    type: 'function',
    function: {
      name: 'call_agent',
      description: '调用子 Agent 委派任务。主 Agent 把独立子任务（如「写前端组件」「查询数据库 schema」）委派给专门的子 Agent，自己专注主流程。返回子 Agent 处理结果。特别推荐：多文件信息收集/大文档提取类任务（如「梳理全部 API 端点」「提取所有 schema 字段」）委派给 agent_name=调研员——它在后端独立完成信息搬运，主对话只收结构化摘要（含文件:行号出处），一次调用替代 N 轮逐文件读取。',
      parameters: {
        type: 'object',
        properties: {
          agent_name: { type: 'string', description: '子 Agent 名称（如 调研员 / 知小红 / 知小蓝）' },
          prompt: { type: 'string', description: '委派给子 Agent 的任务描述（含上下文）' },
          context: { type: 'string', description: '可选 JSON 上下文（前序对话摘要等）' },
        },
        required: ['agent_name', 'prompt'],
      },
    },
  })

  // P1-8 Memory：跨模式通用的 memory 工具（AI 主动读写用户偏好/规则）
  allTools.push({
    type: 'function',
    function: {
      name: 'memory',
      description: '读取/写入用户记忆和规则。action=read 读取记忆（按 scope/category 过滤）；action=write 记录用户偏好/事实/规则（如「用户偏好函数式风格代码」）；action=list 列出全部；action=delete 删除。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['read', 'write', 'list', 'delete'], description: '操作类型' },
          scope: { type: 'string', enum: ['user', 'project', 'rule'], description: '作用域：user(用户级)/project(项目级)/rule(硬性规则)' },
          category: { type: 'string', enum: ['preference', 'fact', 'habit', 'rule', 'note'], description: '分类' },
          content: { type: 'string', description: '记忆内容（write 必填）' },
          memory_id: { type: 'number', description: '记忆 ID（delete 必填）' },
        },
        required: ['action'],
      },
    },
  })

  // P4 Design：canvas_* 工作流画板操控工具
  const canvasToolDefs: Array<{ name: string; description: string; parameters: { type: 'object'; properties: Record<string, unknown>; required: string[] } }> = [
    {
      name: 'canvas_get_snapshot',
      description: '获取当前工作流画板的节点和连线快照。AI 在编排工作流前应先调用此工具了解画板当前状态。节点 status 枚举：idle(未执行)/queued(排队)/running(执行中)/success(成功)/error(失败)/skipped(已跳过——未执行：复用已有输出或上游失败被依赖闸门跳过，此时节点无新产物，需先修复/重跑上游)。默认返回精简字段（每节点仅 id/type/title/status，prompt 超 200 字截断、modelId 省略），需查看某节点完整 prompt/模型配置时传 include_details（节点 id 数组），指定节点会附完整 data（prompt 全文、modelId、产物数量、shotIndex/shotGroup 等）。',
      parameters: {
        type: 'object',
        properties: {
          include_details: {
            type: 'array',
            description: '需要返回完整详情的节点 ID 列表（可选）——默认精简输出省略完整 prompt/modelId，传此参数后对应节点附带完整 data（prompt 全文、modelId、imageOutputs/videoHistory 数量、shotIndex/shotGroup 等）',
            items: { type: 'string', description: '节点 ID' },
          },
        },
        required: [],
      },
    },
    {
      name: 'canvas_add_node',
      description: '向工作流画板添加节点并设置属性。type 为节点类型（text/note/image/video/audio/stitch）。data 含节点属性，不同类型支持不同属性：\n' +
        '- text: { title, prompt, modelId }\n' +
        '- note: { title, noteHtml(便签内容) }\n' +
        '- image: { title, prompt, modelId, aspectRatio(1:1|3:4|4:3|16:9|9:16), resolution(1K|2K|4K), sceneMode(auto|text_to_image|image_to_image), numVariants(1|2|4，一次生成几张候选图，默认1), shotIndex(镜头序号), shotGroup(场次名) }\n' +
        '- video: { title, prompt, modelId, aspectRatio(1:1|16:9|9:16|4:3|3:4), resolution(480p|720p|1080p), duration(按所配模型能力 4-15 秒，**创建时必显式传**——不传默认 5 秒，不是模型上限；规划时先定总时长再分流：≤单段上限 1 段吃完，超过则按上限整除分段), referenceMode(auto|first_frame|first_last_frames|omni_reference), shotIndex(镜头序号·成片播放顺序), shotGroup(场次名·成片按场次分组串接) }\n' +
        '- audio: { title, prompt, modelId }\n' +
        '- stitch: { title, transition(cut|fade 硬切/叠化0.3s), colorMatch(统一调色开关) } —— 成片节点：接收视频镜头（shot 边连入），按 (shotGroup, shotIndex) 排序串接成片，不调模型\n' +
        'modelId 请勿传入（AI 无法获知有效模型 id，传入会触发自动校验丢弃）。系统会自动选择该类型默认模型（stitch 不需要模型）。返回新节点 ID。\n' +
        '**video 节点 prompt 必须写导演式结构化分镜脚本（禁止一句话场景描述！）**，六段结构（绑定区之外）：【资产图】上游图身份映射（正文用@图片N引用）→【全局画面风格】风格链+技术约束+光照+皮肤材质+音轨规则（"讲中文，自然口型精准同步；无自动字幕、无BGM，有与动作匹配的音效；每次原文发声仅一次"）+一致性禁令与负面清单（禁分身/镜像复制/重影拖尾/重复脸部/穿模/水印）→【环境与氛围】本段剧情摘要+照明+情绪→【角色站位关系及物理障碍物描述】空间几何：固定位置+摄影机位与轴线+障碍物方位+移动路径（不穿桌不穿人）→【出场人物】登记表每人一行"角色名：入场时机｜首次使用子镜NN｜外观锚定｜本段任务"（群像单列）→【子镜NN】时间轴精确0.1秒各子镜无缝衔接，每子镜七字段：运镜动机/结束落点/构图（开镜静态）/画面进程/表演与互动/声音与台词（配音指令：角色｜声线｜情绪｜重音｜约X字/秒 +【台词】…："逐字台词"）。**层次口径**：一个 video 节点 = 一个视频段 = 一次生成（duration 按所配模型能力，当前默认 4~15s，创建时必显式传，不传默认 5 秒）。**拆分原则（按总时长分流）**：叙事总时长 ≤ 单段模型上限 → 1 个节点 duration=总时长，全部内容用【子镜NN】时间轴表达；总时长超过上限 → 按上限整除分段；仅跨大场景（实景转场/跨天跨地）才提前断段。**子镜时间轴硬约束：所有子镜时长相加之和 = 节点 duration**（写完核对）。短镜头（≤2s）可精简子镜字段，但【资产图】【全局画面风格】负面清单不可省。image 节点 prompt 也要含风格链前缀与具体视觉细节（景别/光影/构图），不要只写主体。',
      parameters: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['text', 'note', 'image', 'video', 'audio', 'stitch'], description: '节点类型' },
          data: { type: 'object', description: '节点属性（见上方说明）', properties: {} },
          position: { type: 'object', description: '画布坐标（可选，不传则自动放置）', properties: { x: { type: 'number' }, y: { type: 'number' } } },
        },
        required: ['type'],
      },
    },
    {
      name: 'canvas_add_nodes',
      description: '批量向工作流画板添加多个节点（复数版，适合从镜头表/分镜脚本一次生成多节点）。**长度红线（工具链物理约束，违反必失败）**：节点 prompt ≤600 字**直接随本工具传入**（大部分定妆图 prompt 300-600 字，直接传即可，不要留空再补写）；单批含 ≤600 字 prompt 的节点每批 ≤3 个（超出分多批）。>600 字的长 prompt 禁止放入本工具——先建骨架（prompt 留空），建完后用 canvas_update_node 的 append_prompt 分段填入（每次 ≤800 字，**多个节点的 append_prompt 分段可在同一回复里并行批量发出，每轮 3-5 个**）。nodes 数组每项含 type 和可选 data/position。auto_layout 默认 true（网格自动布局，无需指定 position）。**每个节点的 data.title 必填且语义明确**（如"杜甫定妆""分镜1·月下吟诗"）——返回值含 {id, title, type} 映射表，后续 canvas_connect 按此映射用标题对应的 id 连线，不靠记忆对位。**video 节点的 prompt 必须按 canvas_add_node 中说明的导演式六段分镜脚本编写**（【资产图】/【全局画面风格】/【环境与氛围】/【角色站位及物理障碍物】/【出场人物】/【子镜NN】七字段），禁止一句话场景描述。**添加完节点必须逐条 canvas_connect**（角色→分镜 character、场景→分镜 scene、风格→分镜 style、道具→分镜 prop、道具→场景 prop（场景含该道具时）、镜头→成片 stitch、相邻分镜间按物理连续判据连 continuity——同空间+时间无缝即连（多机位切换/切掉无关时间不算断点），时空断点不连），不连线的资产节点不会注入下游。',
      parameters: {
        type: 'object',
        properties: {
          nodes: {
            type: 'array',
            description: '要批量添加的节点列表',
            items: {
              type: 'object',
              properties: {
                type: { type: 'string', enum: ['text', 'note', 'image', 'video', 'audio', 'stitch'], description: '节点类型' },
                data: { type: 'object', description: '节点属性（同 canvas_add_node 的 data）', properties: {} },
                position: { type: 'object', description: '画布坐标（可选，不传则 auto_layout 自动布局）', properties: { x: { type: 'number' }, y: { type: 'number' } } },
              },
              required: ['type'],
            },
          },
          auto_layout: { type: 'boolean', description: '是否自动网格布局（默认 true）。false 时未指定 position 的节点随机放置' },
        },
        required: ['nodes'],
      },
    },
    {
      name: 'canvas_update_node',
      description: '更新指定节点的属性。可修改任意属性：prompt(提示词), modelId(模型), title(标题), aspectRatio(比例), resolution(清晰度), duration(时长), referenceMode(参考模式: auto|first_frame|first_last_frames|omni_reference), sceneMode(场景模式), numVariants(变体数量1|2|4) 等。修改后可调用 canvas_execute 重新执行该节点。\n**长 prompt 写入协议（三条通道，按场景选）**：①整体改写（storyboard 预填后换模板/重写）→ 顶层 **rewrite_prompt**（替换语义，单段上限 3000 字，不触发 append 防线）——首选通道；②超长内容分段续写 → 顶层 **append_prompt**（单段上限 3000 字），同一节点首次 append 需 confirm_append: true 确认一次，**确认后本节点后续段不再重复拦截**；③短元数据（title/modelId 等）→ data patch。**批量并行（成本纪律）**：不同节点的 rewrite_prompt/append_prompt 互不影响，可在同一回复里并行发出多个 canvas_update_node（每轮 3-5 个，不同 node_id）——逐节点单发会让轮数 ×N、每轮全量重读上下文，成本线性放大（实测 28 次单发 ≈ 100 万名义 token）。同一节点的多段必须按顺序逐轮追加（段序依赖，不能并行）。',
      parameters: {
        type: 'object',
        properties: {
          node_id: { type: 'string', description: '节点 ID' },
          data: { type: 'object', description: '要更新的属性 patch（长 prompt 不要放这里——用顶层 rewrite_prompt/append_prompt）', properties: {} },
          rewrite_prompt: { type: 'string', description: '整体替换该节点 prompt 的新文本（单段上限 3000 字）。替换语义：一次调用 = 清空旧内容 + 写入新内容，不触发 append 防线。storyboard 预填后换自定义模板、单节点整体重写的首选通道。超 3000 字：先 rewrite 前 3000 字，再 append_prompt 逐段续写' },
          append_prompt: { type: 'string', description: '追加到该节点 prompt 末尾的文本段（单段上限 3000 字）。拼接语义：接在已有内容之后。目标节点已有 300+ 字时首次追加会被拦截提示（防 storyboard 预填内容上误叠双套），重发带 confirm_append: true 后本节点后续 append 不再拦截' },
          confirm_append: { type: 'boolean', description: '确认在已有内容后追加（节点 prompt 已有 300+ 字时的首次 append 需带此参数；确认一次后同节点后续段免拦）——默认 false' },
        },
        required: ['node_id'],
      },
    },
    {
      name: 'canvas_batch_update',
      description: '批量更新多个节点的 prompt/属性——一次调用指挥 N 个节点（≤8 个/批），返回 N 行摘要（id+字数+尾部切片），**替代逐节点多次 canvas_update_node**（每轮全量重发上下文，实测 6 节点 25 轮烧 45 万 token）。适用场景：统一改写多个镜头 prompt（rewrite）、逐节点追加内容（append）、批量改元数据。updates 数组每项独立校验独立执行——某项失败不影响其余项（失败原因逐行列明）。同一节点的 rewrite 与 append 互斥（rewrite 优先）；append 防线与 canvas_update_node 同款（300+ 字节点首次需该项 confirm_append: true）。超 8 个节点拆多批。',
      parameters: {
        type: 'object',
        properties: {
          updates: {
            type: 'array',
            description: '更新项数组（每批 ≤8 项）',
            items: {
              type: 'object',
              properties: {
                node_id: { type: 'string', description: '目标节点 ID' },
                rewrite_prompt: { type: 'string', description: '整体替换该节点 prompt（≤3000 字，替换语义）' },
                append_prompt: { type: 'string', description: '追加到该节点 prompt 末尾（≤3000 字，拼接语义；目标已有 300+ 字时需该项 confirm_append: true）' },
                confirm_append: { type: 'boolean', description: '该节点首次 append 的确认标志' },
                data: { type: 'object', description: '其他属性 patch（title/modelId/duration 等短元数据）', properties: {} },
              },
              required: ['node_id'],
            },
          },
        },
        required: ['updates'],
      },
    },
    {
      name: 'canvas_delete_node',
      description: '删除指定节点（同时清理关联的连线）。',
      parameters: {
        type: 'object',
        properties: { node_id: { type: 'string', description: '要删除的节点 ID' } },
        required: ['node_id'],
      },
    },
    {
      name: 'canvas_connect',
      description: '连接节点（建立链注入关系：上游节点输出注入下游节点）。这是保持角色/风格一致性的关键——把参考图节点连到下游生成节点。edge_type 决定注入哪个参考槽：character=角色参考(对标--cref，保持人物一致) / style=风格参考(对标--sref，保持画风一致) / reference=通用参考图(图生图/局部重绘底图) / shot=镜头顺序(成片时间轴，表达"谁在谁后面播"，不注入参考；**源必须是 video 节点、目标必须是 stitch 成片节点**，违反将被校验拒绝；成片节点按 shotIndex 排序串接) / context=上下文注入(默认，文本/通用)。weight 0-100 控制参考影响强度(对标--cw/--sw)，默认 100。连线后系统自动在下游媒体节点 prompt **开头**写入绑定区（「图片1是角色：{标题}」，对标即梦/Seedance 官方 @图片N 语法），下游正文用 @图片1 引用该图；删线自动重算。例如把人物图节点以 character 类型连到图生图节点，可保持角色一致。\n**批量连线（推荐）**：需要连多条线时传 edges 数组（如把角色/风格定妆图连到每个分镜），**必须用 edges 一次传完——禁止在一次回复中并行发多个 canvas_connect 调用**（并行工具调用的参数会在传输中丢失，实测 12 连发全部丢失参数）。',
      parameters: {
        type: 'object',
        properties: {
          source_id: { type: 'string', description: '上游节点 ID（输出方）——单条连线模式' },
          target_id: { type: 'string', description: '下游节点 ID（接收方）——单条连线模式' },
          edges: {
            type: 'array',
            description: '批量连线模式：一次传多条连线（推荐，多连线场景必用）',
            items: {
              type: 'object',
              properties: {
                source_id: { type: 'string', description: '上游节点 ID' },
                target_id: { type: 'string', description: '下游节点 ID' },
                edge_type: { type: 'string', enum: ['character', 'style', 'scene', 'prop', 'reference', 'continuity', 'context', 'shot'], description: '边类型（同单条模式）' },
                weight: { type: 'number', description: '权重 0-100，默认 100' },
              },
              required: ['source_id', 'target_id'],
            },
          },
          edge_type: { type: 'string', enum: ['character', 'style', 'scene', 'prop', 'reference', 'continuity', 'context', 'shot'], description: '边类型（单条模式）：character=角色参考 / style=风格参考 / scene=场景参考 / prop=道具参考 / reference=通用参考图 / continuity=连续性锚定(首帧锚定，上游尾帧作下游首帧，视频无缝衔接) / shot=镜头顺序(成片时间轴顺序边，不注入参考) / context=上下文注入(默认)' },
          weight: { type: 'number', description: '权重 0-100（单条模式），默认 100。定妆类（character/scene/prop）保持 100 锁死外观；style 防过拟合可 50-70；reference 多图融合/底图混入实拍元素时按融合比例 30-80' },
        },
        required: [],
      },
    },
    {
      name: 'canvas_execute',
      description: '执行工作流画板。按拓扑分层执行：同层并行、层间等待（上游全部完成才执行下游）；上游失败的节点其下游自动跳过并报错。已有输出的上游节点不会重复执行，只执行目标节点。模型无需手动配置——节点未显式指定 modelId 时系统自动使用该类型的默认模型。**铺板完成后必须先征得用户确认（"执行"）才调用本工具**——除非用户明确说了"直接生成/不用确认"。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
    {
      name: 'canvas_apply_template',
      description: '应用工作流模板（预设的节点+连线结构）。graph 含 nodes 和 edges。用于快速搭建漫剧/短剧/电商等常见工作流，推荐用它在一次调用中铺出「资产定妆图 + 分镜视频 + 全部连线」的完整工作流。布局为拓扑分层：资产定妆图一列在左、分镜按连线方向逐层右排、同层纵向对齐——无需为节点指定 position。edges 每条可指定 edge_type 决定参考槽类型（仅当 source 为 image 节点时生效，决定边从哪个颜色的参考手柄出来）。\n**复用已保存的工作流**：用户说"用之前的工作流/复用上次的结构"时，工作流可能已收起为目录里的 .zyflow 文件——read_file 读取该 JSON（结构即 {version, nodes, edges}），把 nodes/edges 原样传给本工具即可铺开（节点 data 含 prompt/duration/shotIndex 等完整配置，可铺开后再 canvas_update_node 改内容）。',
      parameters: {
        type: 'object',
        properties: {
          graph: {
            type: 'object',
            description: '模板图结构',
            properties: {
              nodes: { type: 'array', description: '节点列表', items: { type: 'object' } },
              edges: {
                type: 'array',
                description: '连线列表，每条边可指定 edge_type',
                items: {
                  type: 'object',
                  properties: {
                    source: { type: 'string', description: '上游节点 ID' },
                    target: { type: 'string', description: '下游节点 ID' },
                    edge_type: { type: 'string', enum: ['character', 'style', 'scene', 'prop', 'reference', 'continuity', 'context', 'shot'], description: '边类型（仅当 source 为 image/video 节点时生效，决定连到哪个参考手柄）：character=角色参考 / style=风格参考 / scene=场景参考 / prop=道具参考 / reference=通用参考图 / continuity=连续性锚定(首帧锚定) / shot=镜头顺序(成片时间轴) / context=上下文注入(默认)' },
                    weight: { type: 'number', description: '权重 0-100，默认 100' },
                  },
                  required: ['source', 'target'],
                },
              },
            },
          },
        },
        required: ['graph'],
      },
    },
    {
      name: 'canvas_auto_layout',
      description: '一键整理画板布局：把画板上所有工作流节点按当前连线关系重排为拓扑分层布局——资产定妆图（无上游）一列在左、分镜等下游节点按连线方向逐层右排、同层纵向对齐。canvas_add_node 逐个添加的节点会堆叠在视口中心，连线完成后必须调用此工具整理布局。canvas_apply_template 已内置自动布局，无需再调。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
    {
      name: 'canvas_script_to_storyboard',
      description: '脚本转画布：输入一段剧本文本，后端 LLM 自动完成全部编排——①拆分结构化镜头表（场景/景别运镜/角色/对白/导演式 prompt，每镜含出场道具 props 名单）；②解析资产定妆表（每个角色/场景/道具的定妆图 prompt，场景含道具依赖）。前端据此一次铺完：video 镜头节点（duration 按默认视频模型单镜上限自动设定，含 shotIndex/shotGroup）+ 定妆图 image 节点（角色/场景/道具/风格）+ 参考边（**自动连**：character/style 挂满每个镜头、scene 按场次名匹配挂边、prop 按镜头 props 名单挂出场道具、道具→场景 prop 边锁道具外观；scene 失配的镜头会在返回中列明需手动补连）。**审核指引（抽查，禁止逐镜普查）**：后端生成时已按六段结构/风格链/时长约束强制——返回后只需抽查 2-3 个代表镜头（首镜 + duration 最长镜 + scene 失配镜如有），调用 canvas_get_snapshot 一次并传 include_details——**ID 无需另外获取，直接用本工具返回值 data 里的 ids（全部镜头）与 asset_nodes（全部定妆）的值**——与本次修改任务无关的镜头不要查询（每次快照全量重读上下文，实测连环查烧 24 万 token）。**模板改写（首选通道）**：用户要求自定义模板时，**在调用本工具时就把完整模板传给 prompt_template 参数**——后端直接按模板生成全部镜头 prompt，一步到位；**不要**先生成六段结构再逐节点改写（两阶段写入 = 每节点 3-4 轮工具调用，实测烧 45 万 token）。用户模板在手且要改写既有节点时才走 canvas_update_node 的 rewrite_prompt。镜头数由剧本总时长自动估算。返回节点 ID 映射（ids 镜头 / asset_nodes 定妆）。**返回后必做——补连续性锚**：本工具不自动连 continuity，按物理连续判据补：相邻镜头同场景即连（scene 相同 = 同空间时间无缝，多机位切换/切掉无关时间不算断点；时空断点不连），用 canvas_connect 的 edges 数组一次批量连齐。',
      parameters: {
        type: 'object',
        properties: {
          script: { type: 'string', description: '剧本文本（必填）' },
          style: { type: 'string', description: '画面风格（如：短剧/动漫/写实/电商），默认短剧', enum: ['短剧', '动漫', '写实', '电商'] },
          shot_count: { type: 'number', description: '目标镜头数（可选，不传则按剧本总时长自动估算：总时长 ÷ 单镜时长）' },
          character_lock: { type: 'boolean', description: '是否启用角色锁定（自动匹配/创建角色资产，保持人物一致性），默认 true' },
          prompt_template: { type: 'string', description: '用户自定义 prompt 模板（可选，≤3000 字）。用户给出模板/格式要求时必传——后端 LLM 按此模板生成全部镜头 prompt（覆盖默认导演式六段结构），一步到位免改写。模板中段落名（如【标题】【全局画面风格】）按用户原样保留，剧本内容按模板结构填充' },
        },
        required: ['script'],
      },
    },
  ]
  for (const def of canvasToolDefs) {
    allTools.push({ type: 'function', function: def })
  }

  // 批次 D 后统一画板为唯一外壳，mode 恒为 'canvas'：全量下发，零过滤。
  // 运行时守卫已就位——画板未挂载画布时 canvas_* 返回 E_CANVAS_NOT_READY。
  // （mode 参数保留供后端会话隔离消费；work/code/design 分支随旧三模式 UI 一并移除）
  if (mode === 'canvas') {
    return allTools
  }
  // 防御性兜底：异常 mode 值也按画板全量处理，避免工具缺失导致 AI 幻觉调用
  return allTools
}

/* ============================================================
 * 工具目录（画板模式全量）——后台管理「工具管理」页数据源
 * 客户端登录后上报（POST /api/client/tools/catalog-report），
 * 后端存 data/tool_catalog.json，admin 拉取展示——消除前后台双维护。
 * 中文标签与分组仅目录页使用（schema 里的 name/description 为 AI 消费）。
 * ============================================================ */

/** 目录条目中文标签（新增工具时补一行；缺省回退用工具名） */
const TOOL_CATALOG_LABELS: Record<string, string> = {
  create_file: '创建文件',
  edit_file: '编辑文件',
  read_file: '读取文件',
  delete_file: '删除文件',
  list_directory: '列出目录',
  search_codebase: '代码库搜索',
  search_files: '文件名搜索',
  research: '探索隔离',
  run_command: '执行命令',
  terminal_run: 'AI 终端节点',
  read_terminal: '读取终端',
  get_errors: '获取错误',
  git_changes: 'Git 变更',
  browser_navigate: '打开网页',
  browser_snapshot: '页面快照',
  browser_click: '点击元素',
  browser_type: '输入文本',
  browser_scroll: '滚动页面',
  browser_wait: '等待',
  read_browser: '读取页面',
  browser_press: '键盘按键',
  browser_back: '后退',
  browser_forward: '前进',
  browser_upload: '上传文件',
  todo_write: '待办列表',
  ask_user: '向用户提问',
  query_logs: '查询日志',
  web_search: '联网搜索',
  parse_document: '文档解析',
  generate_chart: '生成图表',
  create_ppt: '生成 PPT',
  create_docx: '生成 Word',
  create_excel: '生成 Excel',
  create_mindmap: '生成思维导图',
  edit_document: '编辑文档',
  convert_document: '文档转换',
  canvas_get_snapshot: '画布快照',
  canvas_add_node: '添加节点',
  canvas_add_nodes: '批量添加节点',
  canvas_update_node: '更新节点',
  canvas_delete_node: '删除节点',
  canvas_connect: '连接节点',
  canvas_execute: '执行画布',
  canvas_apply_template: '应用模板',
  canvas_auto_layout: '整理布局',
  canvas_script_to_storyboard: '剧本分镜',
  call_agent: '调用子 Agent',
  memory: '用户记忆',
}

/** 目录分组规则：工具名 → 分组（顺序即展示顺序） */
const TOOL_CATALOG_GROUPS: Array<{ group: string; match: (name: string) => boolean }> = [
  { group: '文件操作', match: (n) => ['create_file', 'edit_file', 'read_file', 'delete_file', 'diff_files', 'list_directory', 'search_codebase', 'search_files', 'research'].includes(n) },
  { group: '终端', match: (n) => ['run_command', 'terminal_run', 'read_terminal', 'get_errors', 'git_changes'].includes(n) },
  { group: '浏览器', match: (n) => n.startsWith('browser_') || n === 'read_browser' },
  { group: '交互与规划', match: (n) => ['todo_write', 'ask_user', 'query_logs'].includes(n) },
  { group: '联网与办公', match: (n) => ['web_search', 'parse_document', 'generate_chart', 'create_ppt', 'create_docx', 'create_excel', 'create_mindmap', 'edit_document', 'convert_document'].includes(n) },
  { group: '画布工作流', match: (n) => n.startsWith('canvas_') },
  { group: '智能体与记忆', match: (n) => ['call_agent', 'memory'].includes(n) },
]

export interface ToolCatalogEntry {
  name: string
  label: string
  description: string
}

export interface ToolCatalogGroup {
  group: string
  tools: ToolCatalogEntry[]
}

/**
 * 生成工具目录（画板模式全量 schema 派生；供客户端上报后端）
 *
 * P2 修复（2026-09，T-2）：新增 mcpTools 参数注入 MCP 动态工具目录——
 * definitions.ts 保持零依赖（不 import store），由调用方（App.tsx 上报时）传入
 * getMcpSchemasSnapshot() 结果。MCP 工具名 mcp__{server}__{tool} 归入
 * 「MCP 扩展」分组，标签为「服务器名 · 工具名」。传入空数组时行为与旧版一致。
 */
export function getToolCatalog(mcpTools: Array<{ name: string; description?: string }> = []): ToolCatalogGroup[] {
  const schemas = getToolsSchema('canvas')
  const groups: ToolCatalogGroup[] = TOOL_CATALOG_GROUPS.map((g) => ({ group: g.group, tools: [] }))
  for (const s of schemas) {
    const name = s.function.name
    const hit = TOOL_CATALOG_GROUPS.find((g) => g.match(name))
    if (!hit) continue // 目录未登记分组的工具跳过（MCP 工具不在 schema 内，天然排除）
    const group = groups.find((g) => g.group === hit.group)!
    group.tools.push({
      name,
      label: TOOL_CATALOG_LABELS[name] ?? name,
      description: s.function.description,
    })
  }
  // MCP 动态分组（T-2）：仅在缓存非空时追加，避免空分组
  if (mcpTools.length > 0) {
    groups.push({
      group: 'MCP 扩展',
      tools: mcpTools.map((t) => {
        // mcp__{server}__{tool} → 「服务器 · 工具」
        const parts = t.name.split('__')
        const serverName = parts.length >= 3 ? parts[1] : 'MCP'
        const toolName = parts.length >= 3 ? parts.slice(2).join('__') : t.name
        return {
          name: t.name,
          label: `${serverName} · ${toolName}`,
          description: t.description ?? 'MCP 服务器扩展工具',
        }
      }),
    })
  }
  return groups.filter((g) => g.tools.length > 0)
}
