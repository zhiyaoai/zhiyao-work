# Zhiyao Work Server — 后端服务

基于 FastAPI 的后端服务，为 Zhiyao Work 客户端和管理后台提供统一 LLM 网关（三协议流式转发 + 多 Key 池）、积分计费、会员/支付/运营闭环、画布工作流执行、MCP 接入与办公文档工具链。

## 技术栈

- **Web 框架**: FastAPI（工厂模式 `create_app()`）
- **ORM**: SQLAlchemy 2.0（**双引擎**：同步 PyMySQL 仅启动建表/DDL + 异步 aiomysql 处理请求）
- **数据库**: MySQL（utf8mb4）
- **认证**: JWT（PyJWT + bcrypt）；三种登录方式（邮箱验证码 / GitHub OAuth / 手机短信）由 `system_settings` 动态开关
- **验证**: Pydantic v2
- **LLM 代理**: httpx.AsyncClient（按 origin 分组连接池）
- **定时任务**: 自研 asyncio 调度器（订单超时/邀请过期/流失召回，无 Celery 依赖）

## 快速开始

```bash
# 1. 安装依赖
pip install -r requirements.txt

# 2. 配置环境变量
cp .env.example .env
# 编辑 .env，必填项：DB_*、JWT_SECRET_KEY、ADMIN_PASSWORD、MCP_ENCRYPTION_KEY、DEFAULT_LLM_API_KEY

# 3. 启动服务（自动建表 + 手写迁移补列 + 种子数据 + 管理员创建）
python -m uvicorn app.main:app --host 0.0.0.0 --port 8000

# 4. 查看 API 文档
# Swagger UI: http://localhost:8000/docs
```

## 管理员账号

由 `.env` 中 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 在首次启动时创建。**安全机制**：弱密码（<10 字符或命中常见弱值）会导致启动失败。启动期同时校验 JWT_SECRET_KEY（≥32 字节且非模板占位值）与 DB_PASSWORD（≥8 字符且非已知弱值）强度。

## 运行测试

```bash
# 安装含测试依赖（pytest / pytest-asyncio / aiosqlite）
pip install -r requirements-dev.txt

# 需要先有 .env（测试会导入 app.core.security，其模块级校验会读取配置）
cp .env.example .env
# 编辑 .env：把 DB_PASSWORD / JWT_SECRET_KEY / ADMIN_PASSWORD 换成非占位的任意值
python -m pytest tests -q
```

## 部署约束（重要）

- **单进程部署**：限流桶、Key 池熔断/RPM 计数、GitHub OAuth state、验证码滑动窗口均为**进程内存态**，多 worker/多实例部署会导致计数失真与 OAuth 状态丢失。当前版本请固定 `--workers 1`，水平扩展前需先引入 Redis 共享态。
- **CORS**：生产环境必须 `CORS_ALLOW_LAN=False`，仅用 `CORS_ORIGINS` 显式列表。

## 项目结构

```
apps/server/
├── app/
│   ├── main.py              # 应用入口（lifespan 建表/调度器、中间件栈、全局异常脱敏）
│   ├── config.py            # 静态配置（.env，缺项启动失败）
│   ├── database.py          # 双引擎（同步 DDL + 异步请求处理）
│   ├── api/
│   │   ├── deps.py          # 公共依赖（JWT 强/弱认证、管理员鉴权）
│   │   ├── auth.py          # 后台账密登录
│   │   ├── admin/           # 管理端 16 模块（用户/模型/Key健康/积分/支付/运营等，均带审计日志）
│   │   └── client/          # 客户端 19 模块（auth/chat/canvas/agents/mcp/tools/memory 等）
│   ├── core/                # 安全（JWT/密码/启动校验）、积分计费、init_db（建表+手写迁移+种子）
│   ├── models/              # SQLAlchemy 数据模型（22 张业务表）
│   ├── schemas/             # Pydantic 请求/响应模型
│   ├── services/            # keypool（多 Key 池）、canvas_executor（工作流执行）、canvas_providers/
│   ├── middleware/          # 纯 ASGI 限流（流式接口 3 并发 + 普通 60 次/分）
│   └── utils/               # 统一响应、支付回调、asyncio 调度器
├── .env
└── requirements.txt
```

## API 概览

### 客户端接口 `/api/client`（19 模块，92 端点）

| 模块 | 核心端点 | 说明 |
|------|------|------|
| auth | `/auth/email/*`、`/auth/github/*`、`/auth/phone/*`、`/auth/methods` | 三通道登录 + 防刷 |
| chat | `POST /chat/stream`、`POST /chat/completion` | 对话 CRUD、流式 AI 转发、代码补全 |
| models | `GET /models` | 模型列表 + 默认模型（未登录降级） |
| canvas | `POST /canvas/execute`（SSE）、`/canvas/script-to-storyboard`、素材扫描/上传 | 工作流执行（拓扑排序 + 链注入） |
| mcp | `/mcp` CRUD、`/mcp/tools`、`/mcp/call_tool` | MCP 服务器管理（env Fernet 加密） |
| tools | `web_search`、`parse_document`、`edit_document`、`convert_document` 等 | 办公工具链 |
| 其余 | agents/share/templates/memory/credits/payments/checkin/invite/onboarding/announcements | 完整客户端能力 |

### 管理端接口 `/api/admin`（16 模块，78 端点）

用户/详情聚合、模型配置 + Key 池状态、Key 健康（调用量/告警）、积分（包/流水/调整）、支付（配置/订单/退款）、运营（兑换码/邀请/公告/注册奖励）、仪表盘（基础+高级指标）、对话审计、模式配置、智能体、模板、工具目录。敏感操作写 `admin_audit_logs`（前后快照 + IP/UA）。

## AI 对话转发（核心链路）

`POST /api/client/chat/stream`：

1. 模型解析（`custom_model` 直连免计费 / 按 `model_id` 查库）
2. 工具四道过滤（`supports_fc` → 模式白名单 → Agent 白名单 → MCP 范围）
3. 系统提示词注入（模式提示词 → Agent 人设 → 用户记忆规则）
4. 积分预检（tiktoken 估算 + 图片 800 token/张，不足返 402）
5. KeyPool 取 Key（round_robin / least_used / weighted；4xx 连续 3 次熔断，指数冷却 60s→120s→300s）
6. 三协议转发（OpenAI 兼容 / Anthropic 含 Prompt Caching / Google）+ 15s SSE 心跳
7. 流后独立事务保存回复 + 原子扣费（`ceil(tokens/1000 × 倍率)`，允许透支、下次预检拦截）

## 统一响应格式

```json
{ "code": 200, "message": "success", "data": {} }
```
