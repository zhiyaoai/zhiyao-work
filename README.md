# ZyWork（旧版）

> 这是 ZyWork 的**旧版**代码，对应 2026-11 的 1.x 系列。
> 新版（[`zhiyao-code`](https://github.com/18835508637/zhiyao-code)）是一次架构重写，两者不共享代码。

**可运营的 AI 工作台：画板即工作台，办公 / 编程 / 媒体工作流一体。**

Electron 桌面端 + FastAPI 后端 + Vue 管理后台 + CLI 的完整四件套。
自带账号体系、积分计费、套餐支付、邀请签到、兑换码、公告与运营后台——
开箱就是一个能对外收费的 AI 产品，而不只是一个客户端。

---

## 功能特点

### 画板即工作台

应用外壳是统一画板（`AppMode = 'canvas'`），不是标签页式的多模式切换。
左侧活动栏 + 可折叠侧栏 + 画布 + 底部对话坞，AI 与用户操作同一块画布。

**10 类画板节点**

| 节点 | 说明 |
|---|---|
| 文档 | Markdown / Word，可编辑可预览 |
| 表格 | Univer 表格编辑器，支持多 sheet |
| PPT | 内置 PPT 编辑器，AI 可直接生成幻灯片 |
| 思维导图 | XMind 文件，应用内交互预览 |
| 图表 | AI 生成图表并渲染 |
| UI 界面 | 渲染 HTML 文件为可预览界面 |
| 代码 | CodeMirror 6，支持 10+ 语言 |
| 浏览器 | Electron webview，AI 可读取页面内容 |
| 终端 | PTY 伪终端，可交互 |
| 工作流 | 媒体生成节点，可连线编排 |

节点状态可折叠（expanded / icon），关闭的节点归档到 `.zyboard`（保留位置，重开回原位）。
画板持久化到项目根的 `.zyboard` 文件，随项目一起走。

### 画板级编程

- **40 个内置工具**：文件读写、目录列举、代码检索、终端执行、Git 操作、浏览器控制、文档生成（docx / xlsx / pptx / xmind）、图表生成、联网搜索、任务规划、记忆、子代理委派等
- **计划模式**：对话阶段状态机 `idle → planning → executing → done`，引导 AI 先输出计划再执行
- **三档权限审批**：`manual`（modify 级命令逐条弹窗审批，默认）/ `auto`（modify 级自动放行，dangerous 仍拦截）/ `full`（含 dangerous 全部放行）
- **子代理**：独立上下文执行子任务（`subAgentLoop`），配合 `loopGuard` 防止循环
- **上下文压缩**：`normal`（省 token，激进压缩）与 `lossless`（无损，保留完整上下文）两种模式
- **检查点 / 修改轮次**：AI 执行期间在工具批次边界自动打点，按「一次对话 = 一轮」分组，支持逐文件 diff 审阅、整轮接受、整轮撤回（每任务保留最近 20 个检查点）
- **代码索引**：会话级增量索引，BM25 文件排序 + 符号命中加分 + 行级匹配；已读文件走内存索引（零 I/O），未读文件批量扫盘回退
- **全局搜索**：`Ctrl+Shift+F`，UI 与 AI 工具共用同一检索内核（内容 / 文件名 / 正则 / 大小写）
- **双终端**：用户终端（完整继承环境变量）+ AI 终端（`sandbox=true`，过滤敏感环境变量）；AI 命令执行实时可见化
- **AI 感知浏览器**：读取页面文本与 console 输出（最近 200 条），支持「看页面 → 修 bug → 再看验证」闭环；AI 操作期间有人机锁防止输入交错

### 媒体工作流

画布上的 `wf` 节点可连线编排成工作流：

- **6 类工作流节点**：文本 / 注释 / 图像 / 视频 / 音频 / 成片
- **6 个生成 provider 可插拔**：Agnes（视频）/ Seedance / Replicate / Cyberbara / Stitch（本地成片）/ OpenAI 兼容
- **参考图绑定协议**：连线即绑定，下游节点 prompt 开头写入 `@图片N` 引用区，按角色 / 道具 / 场景 / 风格分桶，支持相似度权重（类比 Midjourney `--cw`）
- **首尾帧连续性**：`continuity` 边占图片 1 作为首帧，实现镜头间无缝衔接
- **成片拼接**：本地 ffmpeg 串接（`concat` 无重编码 / `xfade` 0.3s 叠化）、段首尾黑帧质检、色彩统一、分辨率归一
- **脚本转分镜**：后端 LLM 解析剧本，自动生成镜头表并铺到画板
- **模型能力矩阵**：后台可为每个模型声明支持的画面比例 / 分辨率 / 时长，画板节点按能力动态渲染选项

### 模型网关

- **多 Key 池**：单模型可配多个 API Key，权重负载均衡
- **熔断**：连续 4xx 触发熔断，冷却按 60s → 120s → 300s 递进；5xx 与超时不熔断
- **RPM 限流**：单 Key 请求速率控制
- **三协议流式转发**：OpenAI / Anthropic / Google，SSE 流式输出
- **BYOK 直连**：用户自定义模型走 Electron 主进程直连（不走后端转发、不扣积分）；平台模型维持后端转发以守住计费防线

### 可运营能力

- **积分体系**：账本（余额 / 流水 / 预警）、积分包、兑换码
- **会员与支付**：会员等级、套餐、易支付接入（支付宝 / 微信 / QQ 钱包），支持 MD5 旧算法与 HMAC-SHA256 新算法
- **增长运营**：每日签到、邀请奖励、注册奖励、公告
- **管理后台**：20 个页面，覆盖仪表盘、用户管理、模型与 Key 健康、积分、会员、支付配置与订单、公告、邀请奖励、兑换码、注册奖励、认证设置、客户端更新推送、工具目录、默认智能体蓝本
- **审计日志**：管理端操作全量记录

### 智能体与扩展

- **9 个内置 Agent 蓝本**：知小红 / 知小蓝 / 知小黄 / 知小白 / 知小黑 / 知小紫 / 知钥 / 调研员 / 改造员；注册时自动发放，管理员可在后台维护
- **Agent 人设与工具白名单**：每个 Agent 绑定独立系统提示词与可用工具集
- **MCP 支持**：本地 MCP 服务器接入 + 市场目录（28 个精选条目，按 `env_schema` 生成表单，env 加密落库）
- **Global Memory / Rules**：AI 自动识别用户偏好与规则并记录

### 登录与认证

- 三种登录方式，由后台动态开关：**邮箱验证码** / **GitHub OAuth** / **手机短信验证码**
- JWT + 会话表双校验：登出只吊销当前 token 对应会话，不踢掉其他设备
- Token 续期：过期后 7 天宽限期内可换取新 token（「只要 7 天内用过就不掉登录」）

### 界面与体验

- **主题**：夜间 / 日间 / 跟随系统，紫色强调色
- **快捷键**：`Ctrl+K` 命令面板、`Ctrl+P` 文件跳转、`Ctrl+S` 保存、`Ctrl+B` 侧栏、`Ctrl+J` 终端、`?` 快捷键速查表；编辑器内 `Ctrl+K` 触发选区 AI 改写
- **左侧活动栏**：目录 / 任务 / 上下文 / 搜索 / 源代码管理（5 个视图，点击展开侧栏，再点收起）
- **隐私护栏**：遥测默认关闭；崩溃上报只带 message 前缀与堆栈首行；匿名指标 ≤10 个且无任何字符串内容；prompt / 文件内容 / 文件路径绝不离机
- **更新检查**：启动 + 每 24 小时轮询，提示型更新引导
- **Office 文档转换**：调用本机 Office COM（Windows PowerShell），不依赖服务器端 Office

### CLI

`zywork login / generate / chat / models / config get|set|logout / connect`

---

## 仓库结构

```
zhiyao-work/
├── apps/
│   ├── desktop/     # 桌面端：Electron 43 + React 19 + Vite 5
│   ├── server/      # 后端：FastAPI + SQLAlchemy（异步）
│   ├── admin/       # 管理后台：Vue 3 + Vite
│   └── cli/         # 命令行工具：Node.js + Commander
├── LICENSE
└── README.md
```

| 子项目 | 技术栈 | 说明 |
|---|---|---|
| `apps/desktop` | Electron 43 / React 19 / Vite 5 / Zustand 5 / CodeMirror 6 / xterm.js / Tailwind CSS 3 | 画板工作台、AI 对话、代码编辑、终端、媒体工作流 |
| `apps/server` | FastAPI / SQLAlchemy 2 / MySQL / Redis | 认证、模型网关、积分计费、画布执行器 |
| `apps/admin` | Vue 3 / Vite | 模型与 Key 管理、用户运营、支付订单、系统设置 |
| `apps/cli` | Node.js ≥18 / Commander | 终端里调 AI 生成代码 |

后端规模：21 个客户端 API 模块 + 17 个管理 API 模块、27 张业务表。

---

## 快速开始

### 1. 后端

```bash
cd apps/server

# 安装依赖（建议用虚拟环境）
python -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt

# 配置环境变量
cp .env.example .env
# 编辑 .env，至少改这几项：
#   DB_PASSWORD / JWT_SECRET_KEY / ADMIN_PASSWORD / MCP_ENCRYPTION_KEY / DEFAULT_LLM_API_KEY

# 启动（默认 8000 端口）
uvicorn app.main:app --reload --port 8000
```

首次启动会自动建表并创建管理员账号（见 `.env` 的 `ADMIN_USERNAME` / `ADMIN_PASSWORD`）。
数据库仅支持 MySQL 8（utf8mb4），连接串由 `DB_*` 五项拼接。

### 2. 桌面端

```bash
cd apps/desktop
npm install
cp .env.example .env    # 默认指向 http://localhost:8000/api

npm run dev             # 浏览器里跑（热更新）
npm run dev:electron    # 桌面应用模式
```

### 3. 管理后台

```bash
cd apps/admin
npm install
cp .env.example .env
npm run dev
```

### 4. CLI

```bash
cd apps/cli
npm install
npm run build
npm link                # 之后可直接用 zywork 命令
```

---

## 环境变量

每个子项目都有 `.env.example`，复制为 `.env` 后填写。**`.env` 已被 gitignore，不要提交真实凭据。**

必改项：

| 变量 | 说明 |
|---|---|
| `JWT_SECRET_KEY` | 64 字节随机值：`python -c "import secrets;print(secrets.token_urlsafe(64))"` |
| `MCP_ENCRYPTION_KEY` | Fernet 密钥：`python -c "from cryptography.fernet import Fernet;print(Fernet.generate_key().decode())"`。**一旦有数据入库不可更改** |
| `ADMIN_PASSWORD` | 管理员初始密码，至少 10 位 |
| `DB_PASSWORD` | 数据库密码，至少 8 位 |
| `DEFAULT_LLM_API_KEY` | 你使用的 LLM 服务 API Key |

> 服务端启动时会做安全校验：`JWT_SECRET_KEY` 过短或仍是模板占位值、`ADMIN_PASSWORD` / `DB_PASSWORD` 命中弱密码、生产环境（`DEBUG=False`）开启 `CORS_ALLOW_LAN` —— 任一命中直接拒绝启动。

---

## 运行测试

```bash
# 后端（78 个用例）
cd apps/server
cp .env.example .env
# 编辑 .env：把 DB_PASSWORD / JWT_SECRET_KEY / ADMIN_PASSWORD 换成非占位的任意值
python -m pytest tests -q

# 桌面端（124 个用例）
cd apps/desktop
npm test
```

---

## 打包桌面端

```bash
cd apps/desktop
npm run dist:win      # Windows（NSIS 安装包 + 便携版）
npm run dist:mac      # macOS（DMG，x64 + arm64）
npm run dist:linux    # Linux（AppImage + deb）
```

> **`node-pty` 是原生模块，必须在目标平台上打包**，无法可靠交叉编译。
> 三平台同时出包建议用 GitHub Actions 矩阵构建。

---

## 架构说明

```
┌──────────────┐      ┌──────────────┐      ┌──────────────┐
│  desktop     │      │   admin      │      │    cli       │
│ (Electron)   │      │   (Vue 3)    │      │  (Node.js)   │
└──────┬───────┘      └──────┬───────┘      └──────┬───────┘
       │  JWT                │  JWT                │  JWT
       └─────────────────────┼─────────────────────┘
                             ▼
                    ┌─────────────────┐
                    │  server         │
                    │  (FastAPI)      │
                    ├─────────────────┤
                    │ 认证 / 积分计费  │
                    │ 模型调度 / 熔断  │
                    │ 画布生成执行器   │
                    └────────┬────────┘
                             │
              ┌──────────────┼──────────────┐
              ▼              ▼              ▼
          MySQL           Redis        LLM 上游
```

关键设计：

- **认证**：JWT + 会话表双校验。登出只吊销当前 token 对应的会话，不会踢掉其他设备
- **模型调度**：Key 池 + 权重负载均衡。连续 4xx 触发熔断，冷却按 60s → 120s → 300s 递进；5xx 与超时不熔断
- **积分计费**：按 token 消耗扣减，支持 BYOK（自带 Key 不扣积分）
- **画布生成**：工作流节点执行，服务端只做编排与 LLM 调用，文件落盘在客户端本地
- **单进程部署**：限流桶、Key 池熔断计数、OAuth state、验证码滑动窗口均为进程内存态，需固定 `--workers 1`

---

## 版本

旧版最终版本：**1.1.2**（2026-11）

## 许可证

[MIT](./LICENSE)
