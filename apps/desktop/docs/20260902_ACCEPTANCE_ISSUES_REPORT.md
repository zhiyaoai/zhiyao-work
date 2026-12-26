# Zhiyao Work w3 验收问题分析报告

> 日期：2026-08-30 ｜ 性质：根因分析 + 修复方向（**不改代码，先定方向**）
> 验收结论：**不合格**。但问题大多不是「能力缺失」，而是「能力存在但链路断裂」——工具实现了、AI 不知道或不知道何时用；入口做了、用户看不见。

---

## 〇、总评：四个系统性根因

| # | 系统性根因 | 一句话概括 | 波及的验收问题 |
|---|---|---|---|
| R1 | **双通道工具说明不同步** | FC 通道（JSON schema）工具全且描述详尽；文本通道（TOOL_DEFINITIONS 表格）缺 3 个工具，且 parse_document 的 FC 描述与实现不符 | Q4 全部（读 docx 失败 / PowerShell 读 xlsx / 工具不准确） |
| R2 | **工具错误信息不引导纠错** | read_file 拒绝二进制、create_docx 拒绝覆盖，错误 message 都只说「不行」，不说「该用什么替代」→ AI 撞墙后自由发挥 | Q4（PowerShell 读 xlsx）、优化文档变重建 |
| R3 | **感知断层：能力在工具层，不在用户视野** | 论文模板/文档编辑/表格填充工具链完整，但入口只出现在空白任务页，生成后无「打开+继续改」闭环 | Q3 感知性、Q2 流式感知 |
| R4 | **一批实现层缺陷** | Electron 剪贴板、沉浸模式布局、stop 状态残留 | Q1、Q5、Q6 |

---

## 一、逐项根因分析（对应验收 6 问）

### Q1. 粘贴图片为什么无法发送

**根因（确凿）**：`handlePaste`（[AIPanel.tsx L2832-2834](apps/desktop/src/components/AIPanel/AIPanel.tsx#L2832-L2834)）只读 `e.clipboardData.files`：

```tsx
const images = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith('image/'))
if (images.length === 0) return   // ← Electron 下走到这里，静默返回
```

**Electron 渲染进程粘贴原生截图（Win+Shift+S / QQ / 微信截图）时 `clipboardData.files` 为空**——Electron 不像 Chrome 浏览器那样把剪贴板位图包装成 File。事件本身触发了，但列表为空，直接 return，**没有任何用户反馈**。只有从文件管理器复制真实图片文件时 files 才有值。

**修复方向**：三层兜底 + 反馈
1. `clipboardData.items`（`kind === 'file'` + `getAsFile()`）——覆盖部分场景
2. `navigator.clipboard.read()`（Chromium API）——无 files/items 时的兜底
3. **IPC 主进程 `clipboard.readImage()`**（Electron 原生，最可靠）——需要 preload 暴露
4. 兜底全部失败时 toast 提示「未检测到剪贴板图片」，而不是静默

### Q2. Work 模式生成文档是流式吗

**不是。** 分层事实：
- 对话文本回复：流式（SSE）✅
- 文档生成（create_docx / create_ppt / create_excel）：**一次性完整生成**——前端 JS 构建整个文档 → base64 → 写盘。期间对话区只有 ToolStep 转圈，无任何进度。
- TOOL_DEFINITIONS 里有「分批策略」指引（[tools.ts L4897-4899](apps/desktop/src/lib/tools.ts#L4897-L4899)：先 create_docx 建骨架，再逐批 edit_document append_blocks 追加），但：
  - 依赖**模型主动遵循**（弱模型不会拆批）
  - 本质是多轮工具调用的「伪流式」，且**没有进度 UI**——用户感知仍是「沉默很久后突然蹦出文件」

**修复方向**：
- 短期（P1）：ToolStep 卡片增加进度反馈（分批块数/字数/「正在生成第 N 批」）；生成完成用醒目结果卡片（含文件名 + 打开按钮）
- 中期（P2）：工具内部自动分批（不依赖模型拆批），每批回调更新 UI 进度

### Q3. 前端感知性：论文/表格/PPT 的生成与编辑

**事实：工具链是完整的**（这是本次调研最重要的结论）：
- create_docx：**4 套论文模板**（知网期刊/本科毕业论文/硕博学位论文/开题报告），自动生成封面+中英文摘要+目录
- edit_document：**12 种编辑操作**（Excel: edit_cell/fill_rows；Word: append_blocks/insert_blocks/delete_paragraph/set_style/replace_text；PPT: set_title/append_slide/delete_slide/set_notes/replace_text）
- create_excel（公式/表头样式/合并单元格）、create_ppt（6 布局 5 主题）、create_mindmap

**感知缺失的三个断点**：

1. **入口只出现在空白任务页**：Work 模式的模板卡片（「生成 PPT 大纲」「Excel 分析报告」等，[AIPanel.tsx L173-191](apps/desktop/src/components/AIPanel/AIPanel.tsx#L173-L191)）只在**没有任何消息**时显示。一旦对话开始，入口永久消失。
2. **前端没有 work 模式专属 prompt**：[useAIStore.ts L1826-1833](apps/desktop/src/store/useAIStore.ts#L1826-L1833) 只给 code/design 追加专属提示，work 没有（后端 init_db 有一段简短的「全能模式」prompt，但无场景→工具映射）。AI 在 work 模式拿到的行为指引与 code 模式几乎相同。
3. **生成后无闭环**：用户不知道文件在哪、能否在编辑器打开、能否让 AI 继续改。生成完成 = 对话里一行工具结果，体验链断裂。

**修复方向**：
- Work 专属 prompt：写明场景→工具映射（写论文→create_docx template；改论文→edit_document append_blocks；填表格→fill_rows；改 PPT→set_title/append_slide；禁止重建替代编辑）
- 常驻场景入口：输入框上方场景 chips（或扩充斜杠命令：`/论文` `/表格` `/PPT` `/改文档`）
- **生成完成卡片**：文件名 + 大小 + 「在编辑器打开」「继续让 AI 修改」两个按钮——这是感知闭环的关键一环

### Q4. 工具准确性（三个子问题）

#### 4a. AI 读 docx 用 read_file 且失败

失败链条（证据完整）：
1. AI 调 read_file 读 .docx → [tools.ts L2300-2333](apps/desktop/src/lib/tools.ts#L2300-L2333) 明确拒绝二进制，返回 `E_BINARY_FILE`
2. **read_file 的工具描述里没写「二进制文件请用 parse_document」**——错误码只在很靠后的协议表里出现
3. **parse_document 没进文本模式工具表格**（TOOL_DEFINITIONS L4856-4876 共 19 个工具，无 parse_document/web_search/generate_chart；只在 L4918「表格搬运」角落被提一句）
4. 更糟：parse_document 的 **FC 描述与实现不符**——FC description 写「解析办公文档（**Excel/CSV/PDF/TXT**）」（L5523），而实现走后端 /api/client/tools/parse_document，**实际支持 Word/PPT**。AI 看描述认为它不支持 docx → 不选它
5. read_file 失败后 AI 自由发挥 → `run_command` PowerShell 读 xlsx

**修复方向**（性价比最高的一组修改，改的全是字符串）：
- read_file 描述加一句：「.docx/.xlsx/.pptx 等二进制文件读取请用 parse_document」
- E_BINARY_FILE 错误 message 直接写：「二进制文件请改用 parse_document（读取）/ edit_document（编辑）」
- parse_document 补进文本模式工具表格 + FC 描述修正为完整格式清单（Excel/CSV/PDF/Word/PPT）
- web_search / generate_chart 同步补进文本表格

#### 4b. create_ppt 生成后只有简单文本

**实现层能力是够的**：[tools.ts L1450-1618](apps/desktop/src/lib/tools.ts#L1450-L1618) 支持 cover/agenda/section/two_column/table/quote/bullets 七种布局 + 5 套主题，TOOL_DEFINITIONS 有完整的布局选用指引（L4880-4890）。

现象 = AI 只传了 `{title, bullets}` 最简参数。两个候选根因：
- **模型遵循度**：测试用的模型如果偏弱（或非 FC），长 prompt 中靠后的「Office 生成质量指引」会被注意力稀释
- **prompt 结构**：工具表格在前、质量指引在 40 行之后，弱模型容易只看表格第一眼就行动

**待确认**：测试用的模型名称 + 是否开了 FC（admin 模型配置有 FC 字段）。换强模型复测若改善 → 主要是描述工程问题；若依旧 → 考虑把关键指引前移进工具 description 本身。

#### 4c. AI 用 PowerShell 读 xlsx

同 4a 完整链条：read_file 失败（无引导）→ parse_document 不可见/描述不含 Excel 认知错位 → fallback 到 run_command。修 4a 即修此条。

#### 4d. 「优化文档」变成重新创建

**根因（确凿）**：create_docx **拒绝覆盖已存在文件**（[tools.ts L1666-1669](apps/desktop/src/lib/tools.ts#L1666-L1669)）：

```python
message: `文件 ${path} 已存在，create_docx 拒绝覆盖。`
```

错误信息**不引导替代方案** → AI 换个文件名新建（report_v2.docx）→ 用户看到「重新创建而不是在原文档中修改」。而 edit_document 一直存在且 FC 描述极详尽（L5557），但没有被触发。

**修复方向**：E_FILE_EXISTS 错误 message 改为：「文件已存在。**修改已有文档请改用 edit_document**（追加内容 append_blocks / 替换文本 replace_text / 改样式 set_style），或换新路径另存副本」+ work 模式 prompt 写明「修改已有文档必须 edit_document，禁止另存新文件替代修改」。

### Q5. 沉浸模式对话框被挤压、不与挂件绑定

代码事实（[AIFloatingWidget.tsx](apps/desktop/src/components/AIFloatingWidget/AIFloatingWidget.tsx)）：
- **位置不绑定（实锤）**：L107 `if (aiWidgetOpen && !dialogPos)` —— 对话框位置**只在首次打开时计算**（挂件正上方），此后挂件拖到哪里、关闭再打开，对话框停在原地不再重算。用户反馈完全吻合。
- **被挤压（待复测具体机制）**：对话框内 `AIPanel variant="floating"` 放在 `flex-1 min-h-0` 容器（L222-224），输入框不是 fixed 底部——若 DIALOG_H 与 AIPanel 内部最小高度需求冲突，输入框会被推出可视区。
- 开关交互链长：点挂件打开 → X / Ctrl+Shift+A 关闭；挂件球（z-40）可能被对话框（z-50）遮挡。

**修复方向**：对话框每次打开时重算吸附挂件位置（挂件移动后重新吸附）；AIPanel floating variant 布局审计（输入区固定底部 + 消息列表独立滚动）；补 Esc 关闭。

### Q6. 点停止后还在转圈

**双层根因**：
1. 顶部三态指示器（AIPanel L1089，条件 `isStreaming`）：stop() 会立即置 false（[useAIStore.ts L1437-1439](apps/desktop/src/store/useAIStore.ts#L1437-L1439)）→ 这层其实**会立即消失**。
2. 用户看到的持续转圈是 **MessageItem 内 toolSteps 卡片**：
   - stop() **不清理 toolSteps 里 status='running' 的步骤**
   - 且**工具执行本身不可中断**：abort signal 只在 create_docx 入口检查一次（L1674），工具内部构建/写盘的长循环没有任何 abort 检查点。callLLM 主循环 `await` 工具期间，`ctrl.abort()` 无效——要等工具自然跑完（大文档可能 30s+）才进入 catch 分支置消息状态。
   - 结果：工具还在跑、toolSteps 还是 running → 卡片一直转。

**修复方向**：
- stop() 时同步把当前消息 toolSteps 的 running 项置为 `interrupted`（UI 立即停）
- 工具执行器在批处理循环内加 signal 检查点（create_docx/edit_document 的分块循环）
- 长任务工具执行期间顶部指示器文案区分「正在生成文档（不可中断/可中断）」

### 附：后台管理「眼花缭乱」

两个页面信息过载：
- [models/configs.vue](apps/admin/src/views/models/configs.vue)：17+ 列横向滚动大表 + 20+ 字段弹窗表单（key 池/协议/多模式/温度/倍率…）
- [modes/configs.vue](apps/admin/src/views/modes/configs.vue)：每模式一张卡 + **25 个工具白名单分组**全平铺

**修复方向**：基础字段常显 + 高级字段折叠收纳；启停/默认切换行内化（免开弹窗）；表格列自定义；工具白名单在 FC 模型下的意义提示。

---

## 二、修复优先级（建议）

| 级别 | 内容 | 理由 |
|---|---|---|
| **P0**（bug 级） | ① Q1 粘贴图片 Electron 剪贴板兜底<br>② Q6 stop 清理 toolSteps + 工具中断检查点<br>③ Q4a/R1 工具描述补全（parse_document 进文本表格 + 格式清单修正 + E_BINARY_FILE/E_FILE_EXISTS 错误引导） | ③ 是**纯字符串修改换工具准确性**，性价比全场最高；①② 是确定性 bug |
| **P1**（体验闭环） | ④ R3 work 专属 prompt（场景→工具映射 + 禁止重建替代编辑）<br>⑤ Q5 沉浸模式：对话框吸附挂件 + 输入框固定底部<br>⑥ 生成完成卡片（打开文件/继续修改）+ 常驻场景入口（/论文 /表格 /PPT） | 决定「用户感不感得到 work 模式价值」 |
| **P2**（打磨） | ⑦ Q2 文档生成进度反馈（分批 UI + 工具内自动分批）<br>⑧ admin 两页信息架构重构 | 体验增强，不阻断 |
| **P3** | w4 架构治理（三巨石拆分等） | **必须在以上修完后**——先修用户可见问题，再动结构 |

---

## 三、待用户确认的决策点

1. **测试用的模型**（名称 + admin 里 FC 是否开启）——决定 4b 的主攻方向是「描述工程」还是「引导换模型」；也决定工具准确性问题在 FC/文本哪个通道复现。
2. **沉浸模式期望形态**：A. 对话框每次打开吸附挂件当前位置；B. 固定右下角常驻面板（挂件只做开关）；C. 其他。
3. **优先级认可**：P0 → P1 → 复测 → P2 → w4 的顺序是否同意，或调整。
4. Q2「流式」的期望边界：是要「进度可见」（P1 做卡片进度即可满足），还是要「边生成边可看到文档内容在编辑器里生长」（后者是架构级改造，建议后置）。
