# Zhiyao Work — AI 原生一体化工作台

基于 Electron + React 的轻量级 AI 原生一体化工作台，涵盖办公（Work）、编程（Code）、设计（Design）三大模式，集成文档生成、代码编辑器、终端、文件管理器与 AI 对话面板。

## 技术栈

- **前端框架**: React 19 + TypeScript
- **构建工具**: Vite 5
- **状态管理**: Zustand 5
- **代码编辑器**: CodeMirror 6
- **终端**: xterm.js + node-pty（PTY 伪终端）
- **样式**: Tailwind CSS 3（CSS 变量驱动的多主题系统）
- **桌面框架**: Electron 43

## 快速开始

```bash
# 安装依赖
npm install

# Web 开发模式（热更新）
npm run dev

# Electron 桌面应用模式
npm run dev:electron
```

## 常用命令

| 命令 | 说明 |
|------|------|
| `npm run dev` | Web 开发服务器 |
| `npm run dev:electron` | 构建 + 启动桌面应用 |
| `npm run build` | TypeScript 检查 + 生产构建 |
| `npm run dist:win` | 打包 Windows（NSIS 安装包 + 便携版，x64） |
| `npm run dist:mac` | 打包 macOS（DMG，x64 + arm64） |
| `npm run dist:linux` | 打包 Linux（AppImage + deb，x64） |
| `npm run lint` | TypeScript 类型检查 |

### 跨平台打包说明

- `node-pty` 为原生模块，**必须在目标平台上执行打包**（Windows 打 win、mac 打 mac、Linux 打 linux），无法可靠交叉编译
- 三平台同时出包推荐使用 GitHub Actions 矩阵构建（`matrix: [macos-latest, windows-latest, ubuntu-latest]`），各平台独立运行对应 `dist:xxx` 脚本
- 产物输出至 `release/` 目录，命名格式：`Zhiyao Work-{版本}-{平台}-{架构}.{ext}`
- macOS 如需分发，需补充 Apple 开发者证书进行代码签名

## 项目结构

```
Zhiyao Work/
├── electron/
│   ├── main.ts            # 主进程（窗口、PTY、文件监听）
│   └── preload.ts         # 预加载脚本（IPC API 暴露）
├── scripts/
│   └── build-electron.mjs # Electron 构建脚本
├── src/
│   ├── components/        # UI 组件
│   │   ├── AIPanel/       # AI 对话面板（ReAct 循环、工具调用）
│   │   ├── EditorArea/    # 代码编辑器（多标签、CodeMirror）
│   │   ├── Sidebar/       # 侧边栏（文件树、Git、搜索）
│   │   ├── Terminal/      # 终端（xterm + node-pty）
│   │   └── common/        # 通用组件（FileIcon、MarkdownRenderer）
│   ├── config/app.ts      # 配置中心
│   ├── lib/
│   │   ├── llm/           # LLM 接口封装
│   │   ├── tools.ts       # AI 工具系统（8 个工具 + 元数据协议）
│   │   ├── fs.ts          # 文件系统操作
│   │   ├── git.ts         # Git 操作
│   │   └── theme.ts       # 主题定义与应用
│   ├── store/             # Zustand 状态管理
│   │   ├── useAIStore.ts  # AI 状态（消息、ReAct 循环、对话历史）
│   │   ├── useAppStore.ts # 应用状态（项目、文件、标签页、终端）
│   │   └── useSettingsStore.ts
│   └── types/index.ts     # 类型定义
├── .env                   # 环境变量
├── tailwind.config.js     # Tailwind 配置（颜色引用 CSS 变量）
└── package.json
```

## 配置

编辑 `.env` 文件配置默认 LLM 端点：

```env
VITE_API_BASE_URL=https://your-server.com
```

用户登录后，模型配置从后端 API 动态加载。

## 核心特性

### AI 编程

- **AI 对话编程**: 原生 Function Calling 协议，支持并行工具调用和思考模式
- **8 个内置工具**: 文件读写、目录列表、命令执行（PTY）、批量操作
- **计划模式**: AI 先输出步骤计划，用户确认后执行
- **上下文压缩**: 长对话自动摘要，避免 token 超限
- **双终端**: 用户终端（交互式）+ AI 终端（只读输出）
- **文件变更追踪**: AI 增删改文件生成 Diff 视图，支持接受/撤销/批量操作
- **窗口聚焦刷新**: 切回窗口时静默同步用户信息、积分余额、模型配置

### 编辑器与终端

- **多标签编辑器**: CodeMirror 6 语法高亮，支持 10+ 语言
- **文件树**: 增删改重命名，chokidar 实时监听外部变更
- **Git 集成**: 暂存/提交/历史，ActivityBar 角标显示变更数
- **全局搜索**: 正则 + 大小写过滤，结果按文件分组

### UI 设计系统

- **6 套主题**: Zhiyao Work Dark / GitHub Dark / GitHub Light / Tokyo Night / Dracula / One Dark，CSS 变量驱动全局换色
- **品牌色统一**: 强调色（紫色）跨主题保持一致，仅背景/文字层次随主题切换
- **卡片化布局**: 活动栏、文件树、编辑器、终端、AI 面板均为独立圆角卡片，区域间留白
- **对话框一体化**: 模型选择、消耗速率徽章、发送按钮收进输入框容器内部（对标 Trae）
- **消耗速率徽章**: 渐变背景配色（高消耗红橙 / 省钱绿青 / 标准灰紫）

## 后端

AI 对话、用户认证、积分系统由配套后端服务提供（本仓库 `apps/server`），通过 JWT 鉴权。前端通过 `VITE_API_BASE_URL` 指向后端地址。
