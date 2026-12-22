# ZyWork CLI

在终端里用自然语言生成代码，连接 ZyWork 后端完成认证与模型调度。

## 技术栈

- Node.js ≥ 18（ESM）
- Commander（命令解析）
- Inquirer（交互式问答）
- Ora（加载指示）
- Chalk（终端配色）

## 安装

```bash
npm install
npm run build

# 本地开发直接跑
npm run dev

# 或全局链接，之后可直接用 zywork 命令
npm link
```

## 命令

| 命令 | 说明 |
|---|---|
| `zywork login` | 登录（保存 token 到本地配置） |
| `zywork generate <描述>` | 一次性生成代码 |
| `zywork chat` | 交互式对话 |
| `zywork models` | 查看可用模型 |
| `zywork config set <key> <value>` | 设置配置项 |
| `zywork config get` | 查看当前配置 |
| `zywork config logout` | 退出登录 |
| `zywork connect --editor <name>` | 编辑器集成 |

## 配置

CLI 的配置保存在用户主目录 `~/.zycoderc`（不随仓库提交）。默认连接 `http://localhost:8000`，指向其他后端时用：

```bash
zywork config set server http://localhost:8000
```

> 只填服务根地址，`/api/client` 由 CLI 自动拼接。

## 目录结构

```
apps/cli/
├── bin/zycode          # 可执行入口
├── src/
│   ├── index.ts        # 主入口与命令注册
│   ├── api/            # 后端接口封装
│   ├── commands/       # 各子命令实现
│   ├── lib/            # 核心逻辑
│   ├── tools/          # 工具定义
│   └── utils/          # 配置、终端输出等
└── package.json
```

## 许可证

[MIT](../../LICENSE)
