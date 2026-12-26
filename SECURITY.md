# 安全策略

## 支持的版本

| 版本 | 是否接收安全更新 |
|---|---|
| 1.1.x | 是 |

## 报告漏洞

**请不要在公开 Issue 中披露漏洞细节。**

请通过 GitHub 的 [Security Advisories](../../security/advisories/new) 私下报告，内容包含：

- 受影响的版本或提交
- 复现步骤
- 影响范围与可能的利用方式

收到报告后会在确认问题时回复，并在修复发布后公开致谢（如你希望署名）。

## 部署安全基线

- `.env.example` 中的占位值**已公开**，部署时必须全部替换；服务端启动时会校验 `JWT_SECRET_KEY` / `ADMIN_PASSWORD` / `DB_PASSWORD`，命中占位值或强度不足会直接拒绝启动
- 生产环境必须 `DEBUG=False` 且 `CORS_ALLOW_LAN=False`
- `MCP_ENCRYPTION_KEY` 用于加密 MCP 配置，一旦有数据入库不可更改
- 限流、Key 池熔断、OAuth state 均为进程内存态，当前版本需固定 `--workers 1`
- 不要提交 `.env`、本地数据库文件或任何真实凭据
