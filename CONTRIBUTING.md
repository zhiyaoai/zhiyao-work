# 参与贡献

欢迎提交 Issue 与 Pull Request。

## 开发环境

- Node.js ≥ 18
- Python ≥ 3.10
- MySQL 8（utf8mb4）+ Redis（生产依赖；后端测试用内存 SQLite，无需外部服务）

## 本地开发

```bash
# 后端
cd apps/server
python -m venv .venv && source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env      # 至少改 DB_PASSWORD / JWT_SECRET_KEY / ADMIN_PASSWORD / MCP_ENCRYPTION_KEY / DEFAULT_LLM_API_KEY
uvicorn app.main:app --reload --port 8000

# 桌面端
cd apps/desktop
npm install
cp .env.example .env
npm run dev               # 浏览器调试
npm run dev:electron      # Electron 桌面应用

# 管理后台
cd apps/admin
npm install
cp .env.example .env
npm run dev

# CLI
cd apps/cli
npm install
npm run build
```

## 提交前检查

```bash
# 后端
cd apps/server
python -m pytest tests -q

# 桌面端
cd apps/desktop
npm test
npm run lint
```

- 所有测试必须通过，新增功能请补对应测试
- 提交信息使用 `feat:` / `fix:` / `docs:` / `chore:` 前缀
- 不要提交 `.env`、本地数据库文件（`*.db`）与构建产物

## 代码约定

- 启动期安全校验在 `apps/server/app/core/security.py`：弱密钥/弱密码/生产环境 `CORS_ALLOW_LAN` 会直接拒绝启动
- 画板持久化文件 `.zyboard` 由应用管理，AI 工具不得写入
- 新增 AI 工具需在 `apps/desktop/src/lib/tools/definitions.ts` 与对应 handler 同步登记

## 安全问题

请勿在公开 Issue 中披露漏洞细节，按 [SECURITY.md](./SECURITY.md) 的方式私下报告。
