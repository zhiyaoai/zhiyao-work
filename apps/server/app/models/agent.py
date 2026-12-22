"""多 Agent 系统配置表。

对标 Trae @Agent：用户可定义专属 Agent（如 @FrontendAgent / @BackendAgent），
对话中输入 @Agent 名 即可激活该 Agent 的人设 + 默认工具集 + 允许的 MCP 列表。

数据流：
  1. 用户在 Settings → 我的 Agents 创建 Agent（name + system_prompt + tools + mcp_list）
  2. 对话输入框支持 @ 菜单选择，send 时把 agent_id 一并提交
  3. 后端 chat.py 收到 agent_id 后，读取 Agent 配置，把 system_prompt 拼到 messages 首条
  4. 工具白名单：Agent.tools 与 mode_config.enabled_tools 取交集（更细粒度隔离）
  5. 子代理调用：AI 调用 call_agent(name, prompt) 工具，后端转发到 /api/client/agents/call
"""

from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, String, Text, func
from sqlalchemy.dialects.mysql import JSON
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base


class Agent(Base):
    """Agent 配置：一条记录 = 一个用户自定义 Agent。"""

    __tablename__ = "agents"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True,
        comment="所属用户",
    )
    name: Mapped[str] = mapped_column(String(60), nullable=False, comment="Agent 名称（@ 调用时使用，唯一约束 user_id+name）")
    # 职位头衔（展示用）：如"秘书 · 文档与表格操作"，头像排 tooltip / Agent 卡片副标题
    job_title: Mapped[str | None] = mapped_column(String(120), nullable=True, comment="职位头衔（展示用）")
    description: Mapped[str | None] = mapped_column(String(255), nullable=True, comment="简短描述")
    # 触发关键词：用户输入 @name 时高亮匹配
    trigger: Mapped[str | None] = mapped_column(String(60), nullable=True, comment="触发关键词（默认等于 name）")
    # 人设 system prompt：拼接在 messages 首条 system 之前
    system_prompt: Mapped[str] = mapped_column(Text, nullable=False, comment="Agent 人设系统提示词")
    # 默认工具白名单（JSON 数组，元素为工具名）：为空表示继承模式工具集
    enabled_tools: Mapped[list | None] = mapped_column(JSON, nullable=True, comment="允许的工具列表 JSON")
    # 允许的 MCP 服务器名列表（JSON 数组，元素为 server name）：为空表示不允许 MCP
    allowed_mcp: Mapped[list | None] = mapped_column(JSON, nullable=True, comment="允许的 MCP 服务器名 JSON")
    # 允许的 MCP 服务器 ID 列表（JSON 数组，元素为 server id）：与 allowed_mcp 并存，
    # 新版前端 AgentPanel 用 ID 多选；旧版 AgentsSettingsTab 仍用 allowed_mcp（按名）
    mcp_server_ids: Mapped[list | None] = mapped_column(
        JSON, nullable=True, comment="允许的 MCP 服务器 ID 列表 JSON",
    )
    # 头像 emoji 或 URL（旧版字段，保留兼容 AgentsSettingsTab）
    avatar: Mapped[str | None] = mapped_column(String(255), nullable=True, comment="头像 emoji 或 URL")
    # 图标 emoji 或 URL（新版字段，AgentPanel 使用，与 avatar 含义相同，并存不冲突）
    icon: Mapped[str | None] = mapped_column(String(255), nullable=True, comment="图标 emoji 或 URL")
    # 推荐模型 ID（null = 不强制切换，沿用当前模型）
    model_id: Mapped[int | None] = mapped_column(Integer, nullable=True, comment="推荐模型 ID")
    # 适用模式：work / code（默认 work）
    mode: Mapped[str] = mapped_column(
        String(20), nullable=False, default="work", server_default="work",
        comment="适用模式：work/code",
    )
    # 是否启用
    enabled: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default="1",
        comment="是否启用",
    )
    # 调用次数统计
    call_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0", comment="被调用次数")
    # 是否已公开分享（true = 可凭 share_code 被其他用户导入副本）
    is_shared: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="0",
        comment="是否已公开分享",
    )
    # 默认关联模板 ID 列表（M1 模板标签功能）：@菜单选中 agent 后浮出这些模板
    # 供用户一键打标签。JSON 数组，元素为 templates.id；空/null = 无预配模板。
    # 知小红=办公类、知小黄=定妆/视频类等由前端种子写入，用户可改
    default_template_ids: Mapped[list | None] = mapped_column(
        JSON, nullable=True, comment="默认关联模板 ID 列表 JSON（@菜单浮出推荐）",
    )
    # 分享码（6 位随机字符串，is_shared=True 时有效；加索引便于按分享码查询）
    share_code: Mapped[str | None] = mapped_column(
        String(32), nullable=True, index=True, comment="分享码（6 位随机字符串）",
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), comment="创建时间",
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), onupdate=func.now(), comment="更新时间",
    )
