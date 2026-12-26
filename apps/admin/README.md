# Zhiyao Work Admin — 管理后台

基于 Vue 3 + Ant Design Vue 的管理后台，管理用户、模型配置与 Key 池健康、会员与积分、支付、智能体/模板、以及完整运营体系（公告/邀请/兑换码/注册奖励）。

## 技术栈

- **前端框架**: Vue 3（Composition API + `<script setup>`）+ TypeScript
- **UI 组件**: Ant Design Vue 4（unplugin 按需引入）
- **状态管理**: Pinia
- **HTTP**: Axios（30s 超时，Bearer 鉴权，401 全局登出）
- **构建工具**: Vite 5（开发端口 5174）
- **图表**: 纯 SVG 手写（仪表盘折线/漏斗、Key 健康双轴曲线），零图表库依赖

## 快速开始

```bash
# 安装依赖
npm install

# 启动开发服务器
npm run dev
# 访问 http://localhost:5174

# 类型检查 + 生产构建
npm run build
```

## 配置

后端 API 地址通过 `.env` 配置（缺失时回退相对路径 `/api`，依赖部署侧反向代理）：

```env
VITE_API_BASE_URL=http://localhost:8000/api
```

管理员账号由后端（apps/server）首次启动时创建——若 `ADMIN_PASSWORD` 为弱口令，服务端会自动生成 16 位随机密码并**打印在启动日志中（仅一次）**。请查阅后端控制台输出获取初始凭据，登录后立即修改。

## 功能模块

| 模块 | 路由 | 能力 |
|---|---|---|
| 仪表盘 | /dashboard | 用户/订单/收入统计 + DAU/MAU/ARPU/付费转化/留存高级指标 |
| 用户管理 | /users | 列表/搜索/启停/删除、积分调整、详情抽屉（订单/积分流水/对话历史/邀请关系） |
| 默认智能体 | /agents | 客户端 7 个内置 Agent 的系统提示词/工具白名单/头像管理 |
| 模板管理 | /templates | prompt / work_doc / code_repo（git 白名单校验）/ design_graph 四类模板 |
| 会员套餐 | /billing/memberships | 等级 CRUD、月度积分、功能特性 |
| 订单列表 | /billing/orders | 状态筛选、详情、手动履约/关闭/退款 |
| 积分包 | /billing/credits | 积分包 CRUD、上下架 |
| 消耗统计 | /billing/stats | 模型消耗 Top5、积分流水（按来源筛选） |
| 模型配置 | /models | 11 提供商 × 7 协议、多 Key 并发池（权重/并发/RPM）、能力矩阵、积分倍率 |
| Key 健康仪表盘 | /models/key-health | 实时状态、调用量曲线、告警规则与历史（5-60s 自动刷新） |
| 工具管理 | /tools | 客户端上报的工具目录快照（只读） |
| 支付配置 | /settings/payment | 支付宝/微信/易支付三通道参数 |
| 注册登录管理 | /settings/auth | 邮箱验证码（SMTP）/ GitHub OAuth / 手机短信三通道开关 |
| 运营 | /operation/* | 注册送积分、邀请奖励、兑换码（批量生成/多用途/有效期）、公告（草稿→发布→撤回→归档状态机） |

## 项目结构

```
apps/admin/
├── src/
│   ├── api/                # API 请求封装（13 个模块，统一走 index.ts 实例）
│   ├── layouts/
│   │   └── BasicLayout.vue # 主布局（侧边栏 + 面包屑顶栏 + 内容区）
│   ├── router/
│   │   └── index.ts        # 路由配置（懒加载 + 登录/管理员守卫）
│   ├── store/
│   │   └── auth.ts         # 认证状态（token、用户信息，localStorage 持久化）
│   ├── views/              # 18 个页面（见上表）
│   ├── types/index.ts      # 全量业务类型定义
│   ├── App.vue
│   └── main.ts
├── .env                    # VITE_API_BASE_URL
└── package.json
```

## 安全注意事项

- token 与用户信息存于 localStorage，`/admin/*` 接口的安全兜底依赖后端 `get_admin_user` 二次鉴权——前端路由守卫仅为体验层。
- 生产部署务必确认后端 `.env` 中 `CORS_ALLOW_LAN=False`、`ADMIN_PASSWORD` 已改为强密码。
