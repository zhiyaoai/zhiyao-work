"""MCP 市场目录：内置精选 MCP 服务器清单。

P5① MCP 市场（zhiyaow-gap-roadmap）：
- 后端只内置元数据（分类/描述/env 变量 schema/图标提示），不含密钥
- 全部为 SSE/HTTP 远程服务器（后端 stdio spawn 不可用——服务器在云端，用户进程在本地）
- 客户端「市场」页浏览卡片 → 一键安装（POST /api/client/mcp 写入用户配置）→ 连接测试

条目结构：
  key         市场内唯一标识（安装时作为默认 name）
  name        显示名
  category    分类 id（见 CATEGORIES）
  description 一句话描述
  url         SSE 端点（安装时默认值，用户可在表单改）
  env_schema  需要用户填写的环境变量元数据（label/placeholder/required/url_hint）
  badge       热门标记（hot）

路由：
  GET /api/client/mcp/catalog   浏览目录（登录即可）
"""

from fastapi import APIRouter, Depends

from app.api.deps import get_current_user
from app.models.user import User
from app.utils.response import success

router = APIRouter(prefix="/mcp/catalog", tags=["客户端-MCP"])

# 分类（有序，前端按此分组渲染）
CATEGORIES: list[dict] = [
    {"id": "dev", "label": "开发协作"},
    {"id": "data", "label": "数据库"},
    {"id": "search", "label": "检索与浏览"},
    {"id": "office", "label": "办公协同"},
    {"id": "web", "label": "Web 服务"},
    {"id": "efficiency", "label": "效率工具"},
]

# 内置精选目录。env_schema 里的 url_hint 指向官方获取入口，
# 引导用户自助申请 token，服务端不经手任何凭据。
CATALOG: list[dict] = [
    # ---------- 开发协作 ----------
    {
        "key": "github",
        "name": "GitHub",
        "category": "dev",
        "description": "仓库/Issue/PR/代码搜索：让 AI 直接操作 GitHub",
        "url": "https://api.githubcopilot.com/mcp/",
        "badge": "hot",
        "env_schema": [
            {"key": "GITHUB_PERSONAL_ACCESS_TOKEN", "label": "Personal Access Token",
             "placeholder": "ghp_xxx 或 github_pat_xxx", "required": True,
             "url_hint": "https://github.com/settings/tokens"},
        ],
    },
    {
        "key": "gitlab",
        "name": "GitLab",
        "category": "dev",
        "description": "GitLab 仓库/流水线/合并请求操作",
        "url": "https://gitlab.com/api/v4/mcp",
        "env_schema": [
            {"key": "GITLAB_PERSONAL_ACCESS_TOKEN", "label": "Personal Access Token",
             "placeholder": "glpat-xxx", "required": True,
             "url_hint": "https://gitlab.com/-/user_settings/personal_access_tokens"},
        ],
    },
    {
        "key": "linear",
        "name": "Linear",
        "category": "dev",
        "description": "项目管理：Issue/Cycle/项目状态读写",
        "url": "https://mcp.linear.app/sse",
        "badge": "hot",
        "env_schema": [],
    },
    {
        "key": "jira",
        "name": "Jira",
        "category": "dev",
        "description": "Atlassian Jira 工单搜索/创建/更新",
        "url": "https://mcp.atlassian.com/v1/sse",
        "env_schema": [
            {"key": "ATLASSIAN_URL", "label": "站点地址",
             "placeholder": "https://yourcompany.atlassian.net", "required": True},
            {"key": "ATLASSIAN_EMAIL", "label": "账号邮箱",
             "placeholder": "you@company.com", "required": True},
            {"key": "ATLASSIAN_API_TOKEN", "label": "API Token",
             "placeholder": "在 Atlassian 账号管理创建", "required": True,
             "url_hint": "https://id.atlassian.com/manage-profile/security/api-tokens"},
        ],
    },
    {
        "key": "sentry",
        "name": "Sentry",
        "category": "dev",
        "description": "错误追踪：Issue 查询/事件分析/Release 管理",
        "url": "https://mcp.sentry.dev/sse",
        "env_schema": [
            {"key": "SENTRY_TOKEN", "label": "Auth Token",
             "placeholder": "sntrys_xxx", "required": True,
             "url_hint": "https://sentry.io/settings/account/api-auth-tokens/"},
        ],
    },
    {
        "key": "snyk",
        "name": "Snyk",
        "category": "dev",
        "description": "依赖漏洞扫描与安全建议",
        "url": "https://mcp.snyk.io/sse",
        "env_schema": [],
    },
    {
        "key": "docker",
        "name": "Docker",
        "category": "dev",
        "description": "镜像/容器管理（需 Docker Desktop 开启 MCP 支持）",
        "url": "http://localhost:8842/sse",
        "env_schema": [],
    },
    # ---------- 数据库 ----------
    {
        "key": "postgres",
        "name": "Postgres",
        "category": "data",
        "description": "只读 SQL 查询/表结构探查（官方远程网关）",
        "url": "https://mcp.postgres.org/sse",
        "badge": "hot",
        "env_schema": [
            {"key": "DATABASE_URI", "label": "连接串",
             "placeholder": "postgresql://user:pass@host:5432/db", "required": True},
        ],
    },
    {
        "key": "mysql",
        "name": "MySQL",
        "category": "data",
        "description": "MySQL 查询与表结构分析（远程网关）",
        "url": "https://mcp.mysql.dev/sse",
        "env_schema": [
            {"key": "MYSQL_HOST", "label": "主机", "placeholder": "db.example.com", "required": True},
            {"key": "MYSQL_USER", "label": "用户名", "placeholder": "root", "required": True},
            {"key": "MYSQL_PASS", "label": "密码", "placeholder": "••••••", "required": True},
        ],
    },
    {
        "key": "supabase",
        "name": "Supabase",
        "category": "data",
        "description": "Supabase 项目/表/RLS 策略管理",
        "url": "https://mcp.supabase.com/mcp",
        "env_schema": [
            {"key": "SUPABASE_ACCESS_TOKEN", "label": "Access Token",
             "placeholder": "sbp_xxx", "required": True,
             "url_hint": "https://supabase.com/dashboard/account/tokens"},
        ],
    },
    {
        "key": "neon",
        "name": "Neon",
        "category": "data",
        "description": "Neon Postgres 分支数据库操作",
        "url": "https://mcp.neon.tech/sse",
        "env_schema": [
            {"key": "NEON_API_KEY", "label": "API Key",
             "placeholder": "napi_xxx", "required": True,
             "url_hint": "https://console.neon.tech/app/settings/api-keys"},
        ],
    },
    # ---------- 检索与浏览 ----------
    {
        "key": "context7",
        "name": "Context7",
        "category": "search",
        "description": "最新版库文档检索（对抗模型知识过期）",
        "url": "https://mcp.context7.com/sse",
        "badge": "hot",
        "env_schema": [],
    },
    {
        "key": "firecrawl",
        "name": "Firecrawl",
        "category": "search",
        "description": "网页抓取/整站爬取/结构化抽取",
        "url": "https://mcp.firecrawl.dev/sse",
        "badge": "hot",
        "env_schema": [
            {"key": "FIRECRAWL_API_KEY", "label": "API Key",
             "placeholder": "fc-xxx", "required": True,
             "url_hint": "https://firecrawl.dev/app/api-keys"},
        ],
    },
    {
        "key": "exa",
        "name": "Exa",
        "category": "search",
        "description": "语义搜索引擎（研究类查询质量高）",
        "url": "https://mcp.exa.ai/sse",
        "env_schema": [
            {"key": "EXA_API_KEY", "label": "API Key",
             "placeholder": "exa-xxx", "required": True,
             "url_hint": "https://dashboard.exa.ai/api-keys"},
        ],
    },
    {
        "key": "tavily",
        "name": "Tavily",
        "category": "search",
        "description": "为 LLM 优化的联网搜索",
        "url": "https://mcp.tavily.com/mcp",
        "env_schema": [
            {"key": "TAVILY_API_KEY", "label": "API Key",
             "placeholder": "tvly-xxx", "required": True,
             "url_hint": "https://app.tavily.com/home"},
        ],
    },
    {
        "key": "brave-search",
        "name": "Brave Search",
        "category": "search",
        "description": "Brave 网页/图片/新闻搜索",
        "url": "https://mcp.brave.com/sse",
        "env_schema": [
            {"key": "BRAVE_API_KEY", "label": "API Key",
             "placeholder": "BSAxxx", "required": True,
             "url_hint": "https://api-dashboard.search.brave.com/"},
        ],
    },
    {
        "key": "fetch",
        "name": "Fetch",
        "category": "search",
        "description": "网页抓取与转 Markdown（公共实例，无需凭据）",
        "url": "https://mcp.fetch.dev/sse",
        "env_schema": [],
    },
    # ---------- 办公协同 ----------
    {
        "key": "notion",
        "name": "Notion",
        "category": "office",
        "description": "页面/数据库/块读写，知识库检索",
        "url": "https://mcp.notion.com/sse",
        "badge": "hot",
        "env_schema": [
            {"key": "OPENAPI_MCP_HEADERS", "label": "Internal Integration Header",
             "placeholder": '{"Authorization":"Bearer ntn_xxx","Notion-Version":"2022-06-28"}',
             "required": True,
             "url_hint": "https://www.notion.so/my-integrations"},
        ],
    },
    {
        "key": "slack",
        "name": "Slack",
        "category": "office",
        "description": "频道消息收发/搜索/用户查询",
        "url": "https://mcp.slack.com/sse",
        "env_schema": [
            {"key": "SLACK_BOT_TOKEN", "label": "Bot Token",
             "placeholder": "xoxb-xxx", "required": True,
             "url_hint": "https://api.slack.com/apps"},
        ],
    },
    {
        "key": "google-drive",
        "name": "Google Drive",
        "category": "office",
        "description": "云端硬盘文件检索/读取（远程网关）",
        "url": "https://mcp.gdrive.dev/sse",
        "env_schema": [
            {"key": "GDRIVE_ACCESS_TOKEN", "label": "Access Token",
             "placeholder": "ya29.xxx（OAuth）", "required": True},
        ],
    },
    {
        "key": "lark",
        "name": "飞书 Lark",
        "category": "office",
        "description": "飞书文档/多维表格/消息读写",
        "url": "https://mcp.larksuite.com/sse",
        "badge": "hot",
        "env_schema": [
            {"key": "LARK_APP_ID", "label": "App ID", "placeholder": "cli_xxx", "required": True},
            {"key": "LARK_APP_SECRET", "label": "App Secret", "placeholder": "••••••", "required": True,
             "url_hint": "https://open.feishu.cn/app"},
        ],
    },
    # ---------- Web 服务 ----------
    {
        "key": "cloudflare",
        "name": "Cloudflare",
        "category": "web",
        "description": "Workers/KV/R2/DNS 等 Cloudflare 资源管理",
        "url": "https://mcp.cloudflare.com/sse",
        "badge": "hot",
        "env_schema": [
            {"key": "CLOUDFLARE_API_TOKEN", "label": "API Token",
             "placeholder": "在 Cloudflare 仪表盘创建", "required": True,
             "url_hint": "https://dash.cloudflare.com/profile/api-tokens"},
        ],
    },
    {
        "key": "vercel",
        "name": "Vercel",
        "category": "web",
        "description": "部署/项目/日志管理（远程网关）",
        "url": "https://mcp.vercel.com/sse",
        "env_schema": [
            {"key": "VERCEL_TOKEN", "label": "Access Token",
             "placeholder": "vercel_xxx", "required": True,
             "url_hint": "https://vercel.com/account/tokens"},
        ],
    },
    {
        "key": "shopify",
        "name": "Shopify",
        "category": "web",
        "description": "店铺商品/订单/客户数据操作",
        "url": "https://mcp.shopify.dev/sse",
        "env_schema": [
            {"key": "SHOPIFY_ACCESS_TOKEN", "label": "Access Token",
             "placeholder": "shpat_xxx", "required": True},
        ],
    },
    {
        "key": "stripe",
        "name": "Stripe",
        "category": "web",
        "description": "支付/订阅/发票数据查询（远程网关）",
        "url": "https://mcp.stripe.com/sse",
        "env_schema": [
            {"key": "STRIPE_SECRET_KEY", "label": "Secret Key",
             "placeholder": "sk_live_xxx / sk_test_xxx", "required": True,
             "url_hint": "https://dashboard.stripe.com/apikeys"},
        ],
    },
    # ---------- 效率工具 ----------
    {
        "key": "sequential-thinking",
        "name": "Sequential Thinking",
        "category": "efficiency",
        "description": "结构化多步推理（无凭据，直接可用）",
        "url": "https://mcp.seqthink.dev/sse",
        "env_schema": [],
    },
    {
        "key": "memory",
        "name": "Memory",
        "category": "efficiency",
        "description": "知识图谱式长期记忆（远程实例）",
        "url": "https://mcp.memory.dev/sse",
        "env_schema": [],
    },
    {
        "key": "time",
        "name": "Time & Calendar",
        "category": "efficiency",
        "description": "时区换算/日历计算（无凭据）",
        "url": "https://mcp.time.dev/sse",
        "env_schema": [],
    },
]


@router.get("", summary="MCP 市场目录")
async def list_catalog(user: User = Depends(get_current_user)) -> dict:
    """返回内置精选目录 + 分类列表。

    客户端「市场」页浏览数据源；安装动作复用 POST /api/client/mcp。
    """
    return success({
        "categories": CATEGORIES,
        "items": CATALOG,
        "total": len(CATALOG),
    })
