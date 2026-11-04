"""Agent 相关 Pydantic schema。"""

from datetime import datetime

from pydantic import BaseModel, Field


class AgentBase(BaseModel):
    """Agent 基础字段。"""
    name: str = Field(..., description="Agent 名称（@ 调用时使用）")
    # 职位头衔（如"秘书 · 文档与表格操作"），展示于头像排 tooltip 与 Agent 卡片
    job_title: str | None = Field(None, description="职位头衔（展示用）")
    description: str | None = Field(None, description="简短描述")
    trigger: str | None = Field(None, description="触发关键词（默认等于 name）")
    system_prompt: str = Field(..., description="Agent 人设系统提示词")
    enabled_tools: list[str] | None = Field(None, description="允许的工具列表")
    allowed_mcp: list[str] | None = Field(None, description="允许的 MCP 服务器名列表（旧版，按名）")
    # 新版：MCP 服务器 ID 列表（按 ID 多选，AgentPanel 使用）
    mcp_server_ids: list[int] | None = Field(None, description="允许的 MCP 服务器 ID 列表")
    avatar: str | None = Field(None, description="头像 emoji 或 URL（旧版字段，兼容 AgentsSettingsTab）")
    # 新版：图标 emoji 或 URL（AgentPanel 使用，与 avatar 含义相同）
    icon: str | None = Field(None, description="图标 emoji 或 URL")
    # 推荐模型 ID（null = 不强制切换，沿用当前模型）
    model_id: int | None = Field(None, description="推荐模型 ID")
    # M1 模板标签：默认关联模板 ID 列表（@菜单选中 agent 后浮出推荐）
    default_template_ids: list[int] | None = Field(None, description="默认关联模板 ID 列表（@菜单浮出推荐）")
    # 适用模式：work / code（默认 work）
    mode: str = Field("work", description="适用模式：work/code")
    enabled: bool = Field(True, description="是否启用")


class AgentCreate(AgentBase):
    """创建 Agent。"""


class AgentUpdate(BaseModel):
    """更新 Agent（所有字段可选）。"""
    name: str | None = None
    job_title: str | None = None
    description: str | None = None
    trigger: str | None = None
    system_prompt: str | None = None
    enabled_tools: list[str] | None = None
    allowed_mcp: list[str] | None = None
    mcp_server_ids: list[int] | None = None
    avatar: str | None = None
    icon: str | None = None
    model_id: int | None = None
    default_template_ids: list[int] | None = None
    mode: str | None = None
    enabled: bool | None = None
    # 允许通过 PATCH 切换分享状态（一般通过 /share 接口生成，留作手动切换兜底）
    is_shared: bool | None = None
    share_code: str | None = None


class AgentOut(AgentBase):
    """Agent 输出（含 id 与统计字段）。

    注意：导出时含 is_shared / share_code，便于前端判断是否已分享并展示链接。
    分享场景下需另行调用 /import/{share_code} 接口拉取"对外公开"视图，
    此处 AgentOut 仅返回给 Agent 所属用户本人。
    """
    id: int
    user_id: int
    call_count: int = 0
    # M1 模板标签：默认关联模板 ID 列表（旧记录无此字段返回 None）
    default_template_ids: list[int] | None = None
    # 是否已公开分享（默认 False，向后兼容旧记录）
    is_shared: bool = False
    # 分享码（未分享时为 None）
    share_code: str | None = None
    created_at: datetime
    updated_at: datetime

    class Config:
        from_attributes = True


class AgentAdminOut(AgentOut):
    """管理后台输出：附带创建者信息便于审计。"""

    username: str | None = Field(None, description="创建者用户名")
    email: str | None = Field(None, description="创建者邮箱")


class AgentCallRequest(BaseModel):
    """子代理调用请求。"""
    agent_id: int = Field(..., description="目标 Agent ID")
    prompt: str = Field(..., description="委派给子代理的任务描述")
    context: dict | None = Field(None, description="可选上下文（前序对话摘要等）")


class AgentCallResponse(BaseModel):
    """子代理调用响应。"""
    agent_id: int
    agent_name: str
    result: str = Field(..., description="子代理返回的内容")
    tokens_used: int | None = None


class AgentShareOut(BaseModel):
    """分享接口返回结构（POST /agents/{id}/share 与 GET /agents/{id}/share-link 共用）。"""
    share_code: str = Field(..., description="6 位分享码")
    share_url: str = Field(..., description="完整分享链接（前端可拼接域名）")
    expires_at: datetime | None = Field(None, description="过期时间（None=永不过期）")


class AgentImportOut(BaseModel):
    """导入预览接口返回结构（GET /agents/import/{share_code}）。

    仅暴露对外公开字段，不含 user_id 等创建者隐私。
    前端拿到后展示预览，确认后 POST 同 URL 完成导入。
    """
    code: str = Field(..., description="分享码")
    name: str = Field(..., description="Agent 名称")
    description: str | None = Field(None, description="简短描述")
    system_prompt: str = Field(..., description="人设系统提示词")
    icon: str | None = Field(None, description="图标 emoji 或 URL")
    model_id: int | None = Field(None, description="推荐模型 ID")
    mode: str = Field("work", description="适用模式：work/code")
    mcp_server_ids: list[int] | None = Field(None, description="允许的 MCP 服务器 ID 列表")
    enabled_tools: list[str] | None = Field(None, description="允许的工具列表")
    allowed_mcp: list[str] | None = Field(None, description="允许的 MCP 服务器名列表（旧版）")
    expires_at: datetime | None = Field(None, description="过期时间（None=永不过期）")


# ============ 默认智能体蓝本（注册种子，admin 管理） ============


class BlueprintTemplate(BaseModel):
    """蓝本携带的单个默认模板。"""

    slug: str = Field(..., max_length=60, description="模板 slug（幂等 key）")
    name: str = Field(..., max_length=60, description="模板名称")
    description: str | None = Field(None, max_length=255, description="模板描述")
    category: str | None = Field(None, max_length=40, description="分类标签")
    usage_hint: str | None = Field(None, max_length=255, description="AI 用法说明（标签展开时随正文注入）")
    prompt: str = Field(..., description="模板正文（prompt 类型）")


class AgentBlueprintBase(BaseModel):
    """蓝本基础字段。"""

    slug: str = Field(..., max_length=60, description="蓝本 slug（幂等 key，如 xiaohong）")
    name: str = Field(..., max_length=60, description="Agent 名称")
    job_title: str | None = Field(None, max_length=120, description="职位头衔")
    description: str | None = Field(None, max_length=255, description="简短描述")
    system_prompt: str = Field(..., description="人设系统提示词")
    enabled_tools: list[str] | None = Field(None, description="允许的工具列表（null=全部）")
    icon: str | None = Field(None, max_length=255, description="图标 key 或 URL")
    templates: list[BlueprintTemplate] | None = Field(None, description="携带的默认模板列表")
    enabled: bool = Field(True, description="是否启用（停用后新用户不再发放）")
    sort_order: int = Field(0, description="发放顺序")


class AgentBlueprintCreate(AgentBlueprintBase):
    """创建蓝本。"""


class AgentBlueprintUpdate(BaseModel):
    """更新蓝本（部分更新，全字段可选）。"""

    slug: str | None = None
    name: str | None = None
    job_title: str | None = None
    description: str | None = None
    system_prompt: str | None = None
    enabled_tools: list[str] | None = None
    icon: str | None = None
    templates: list[BlueprintTemplate] | None = None
    enabled: bool | None = None
    sort_order: int | None = None


class AgentBlueprintOut(AgentBlueprintBase):
    """蓝本输出（含 id 与时间戳）。"""

    id: int
    created_at: datetime
    updated_at: datetime

    class Config:
        from_attributes = True
