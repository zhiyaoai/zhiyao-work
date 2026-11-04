"""MCP 服务器相关 Pydantic schema。"""

from datetime import datetime

from pydantic import BaseModel, Field


class McpServerBase(BaseModel):
    """MCP 服务器基础字段。"""
    name: str = Field(..., description="显示名称（如 my-gdrive）")
    description: str | None = Field(None, description="描述")
    transport: str = Field("sse", description="传输类型：sse / stdio")
    url: str | None = Field(None, description="SSE 服务器 URL")
    command: str | None = Field(None, description="stdio 模式可执行命令")
    args: str | None = Field(None, description="stdio 参数 JSON 数组字符串")
    env: str | None = Field(None, description="环境变量 JSON 字符串")
    enabled: bool = Field(True, description="是否启用")


class McpServerCreate(McpServerBase):
    """创建 MCP 服务器。"""


class McpServerUpdate(BaseModel):
    """更新 MCP 服务器（所有字段可选）。"""
    name: str | None = None
    description: str | None = None
    transport: str | None = None
    url: str | None = None
    command: str | None = None
    args: str | None = None
    env: str | None = None
    enabled: bool | None = None


class McpServerOut(McpServerBase):
    """MCP 服务器输出（含 id 与连接状态）。

    2026-10-30 本地直连改造：env 解密后返回明文 JSON（客户端需要它建立本地
    连接；不再有云端代连，密文对客户端无用）。解密失败返回 None。
    """
    id: int
    user_id: int
    cached_tools: str | None = Field(None, description="缓存的 tools/list JSON")
    last_connected_at: datetime | None = None
    last_error: str | None = None
    created_at: datetime
    updated_at: datetime

    class Config:
        from_attributes = True


class McpCallToolRequest(BaseModel):
    """调用 MCP 工具请求。

    full_tool_name 格式：mcp__{server_name}__{tool_name}
    """
    server_id: int = Field(..., description="MCP 服务器 ID")
    tool_name: str = Field(..., description="工具名（不含 mcp__ 前缀）")
    arguments: dict = Field(default_factory=dict, description="工具参数 JSON")


class McpToolSchema(BaseModel):
    """单个 MCP 工具的 schema（OpenAI function calling 格式）。"""
    type: str = "function"
    function: dict


class McpListToolsResponse(BaseModel):
    """列出某 MCP 服务器的所有工具。"""
    server_id: int
    server_name: str
    tools: list[dict] = Field(default_factory=list, description="原始 MCP tools 列表")
    schemas: list[McpToolSchema] = Field(default_factory=list, description="转成 OpenAI 格式的 function schema")
    error: str | None = None
