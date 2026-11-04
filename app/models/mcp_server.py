"""MCP (Model Context Protocol) 服务器配置表。

对标 Trae 的 MCP Marketplace：用户可以注册外部 MCP 服务器，
AI Agent 调用其工具时由后端统一转发。

支持的传输类型：
  - sse: SSE 远程服务器（url 字段为 endpoint）
  - stdio: 本地命令行启动的 MCP 服务器（command + args）

工具调用流程：
  1. 用户在 Settings 配置 MCP 服务器（含 API Key 等敏感字段，加密存储可选）
  2. 启动时后端连接所有 enabled=True 的服务器，缓存其 tools 列表
  3. AI 对话时，把 tools 注入到 system prompt / functions schema（前缀 mcp__{server}__{tool}）
  4. AI 调用 mcp__* 工具时，前端转发到 /api/client/mcp/call_tool
"""

from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base


class McpServer(Base):
    """MCP 服务器配置：一条记录 = 一个外部 MCP 服务器。"""

    __tablename__ = "mcp_servers"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True,
        comment="所属用户",
    )
    name: Mapped[str] = mapped_column(String(60), nullable=False, comment="显示名称（如 my-gdrive）")
    description: Mapped[str | None] = mapped_column(String(255), nullable=True, comment="描述")

    # 传输方式
    transport: Mapped[str] = mapped_column(
        String(10), nullable=False, default="sse", server_default="sse",
        comment="传输类型：sse / stdio",
    )
    # SSE 模式：服务器 URL，例如 https://mcp.example.com/sse
    url: Mapped[str | None] = mapped_column(String(500), nullable=True, comment="SSE 服务器 URL")
    # stdio 模式：可执行命令 + 参数
    command: Mapped[str | None] = mapped_column(String(255), nullable=True, comment="stdio 模式可执行命令")
    args: Mapped[str | None] = mapped_column(Text, nullable=True, comment="stdio 参数 JSON 数组")

    # 环境变量（JSON 字符串）：API Key、Token 等
    # 安全说明：本字段在数据库中以 Fernet 密文形式存储，写入前由 app.utils.crypto.encrypt
    # 加密，读取时由 decrypt 解密。字段类型保持 Text 以兼容 schema 输出，但内容为密文。
    env: Mapped[str | None] = mapped_column(Text, nullable=True, comment="环境变量 JSON（密文存储）")

    # 启用状态
    enabled: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default="1",
        comment="是否启用",
    )

    # 缓存：连接成功后写入工具列表 JSON（避免每次对话都重新连接）
    cached_tools: Mapped[str | None] = mapped_column(Text, nullable=True, comment="缓存的 tools/list JSON")
    last_connected_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, comment="最近连接时间")
    last_error: Mapped[str | None] = mapped_column(String(500), nullable=True, comment="最近连接错误")

    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), comment="创建时间",
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), onupdate=func.now(), comment="更新时间",
    )
