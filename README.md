# ZyWork（旧版）

> 这是 ZyWork 的**旧版**代码，对应 2026-11 的 1.x 系列。
> 新版（`zywork-next`）是一次架构重写，两者不共享代码。

**可运营的 AI 工作台：画板即工作台，办公 / 编程 / 媒体工作流一体。**

Electron 桌面端 + FastAPI 后端 + Vue 管理后台 + CLI 的完整四件套。
自带账号体系、积分计费、套餐支付、邀请签到、兑换码、公告与运营后台——
开箱就是一个能对外收费的 AI 产品，而不只是一个客户端。

## 能力

- **画板即工作台**：文档 / 表格 / PPT / 思维导图 / 图表 / UI / 代码 / 浏览器 / 终端 / 工作流 10 类节点
- **画板级编程**：代码 + 终端 + 浏览器节点，40 个内置工具，计划模式、子代理、上下文压缩
- **媒体工作流**：图像 / 视频 / 音频生成节点，6 个 provider 可插拔（Agnes / Seedance / Replicate / Cyberbara / Stitch / OpenAI 兼容）
- **可运营**：积分账本、会员套餐、易支付、邀请、签到、兑换码、公告、17 个管理接口模块
- **模型网关**：多 Key 池 + 权重负载 + 熔断（60s → 120s → 300s）+ RPM 限流

## 仓库结构

本仓库由四个子项目组成，按职责分目录：

```
zywork-legacy/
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
| `apps/desktop` | Electron 43 / React 19 / Vite 5 / Zustand 5 / CodeMirror 6 / xterm.js | AI 对话、代码编辑、终端、画板与工作流 |
| `apps/server` | FastAPI / SQLAlchemy 2 / MySQL / Redis | 认证、模型调度、积分计费、画布生成 |
| `apps/admin` | Vue 3 / Vite | 模型与 Key 管理、用量看板 |
| `apps/cli` | Node.js ≥18 / Commander | 终端里调 AI 生成代码 |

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

## 环境变量

每个子项目都有 `.env.example`，复制为 `.env` 后填写。**`.env` 已被 gitignore，不要提交真实凭据。**

必改项：

| 变量 | 说明 |
|---|---|
| `JWT_SECRET_KEY` | 64 字节随机值：`python -c "import secrets;print(secrets.token_urlsafe(64))"` |
| `MCP_ENCRYPTION_KEY` | Fernet 密钥：`python -c "from cryptography.fernet import Fernet;print(Fernet.generate_key().decode())"`。**一旦有数据入库不可更改** |
| `ADMIN_PASSWORD` | 管理员初始密码，至少 10 位 |
| `DB_PASSWORD` | 数据库密码 |
| `DEFAULT_LLM_API_KEY` | 你使用的 LLM 服务 API Key |

## 打包桌面端

```bash
cd apps/desktop
npm run dist:win      # Windows（NSIS 安装包 + 便携版）
npm run dist:mac      # macOS（DMG，x64 + arm64）
npm run dist:linux    # Linux（AppImage + deb）
```

> **`node-pty` 是原生模块，必须在目标平台上打包**，无法可靠交叉编译。
> 三平台同时出包建议用 GitHub Actions 矩阵构建。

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

## 版本

旧版最终版本：**1.1.2**（2026-11）

## 许可证

[MIT](./LICENSE)
