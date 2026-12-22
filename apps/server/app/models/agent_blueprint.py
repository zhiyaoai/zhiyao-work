"""默认智能体蓝本表（注册种子配置源）。

背景（2026-09 默认智能体服务端化）：默认 agent/模板原硬编码在客户端
useAgentStore.ts（DEFAULT_AGENTS + DEFAULT_AGENT_TEMPLATES），注册后首启由前端
逐个创建，admin 无法管理。现改为服务端蓝本（Blueprint）架构：

  - 本表存「注册时发放哪些默认智能体」的配置（管理员在 admin 后台维护）
  - 用户注册（或老用户首次拉列表）时按蓝本批量复制 agents / templates 记录
  - 复制后的记录属于用户本人（user_id=用户），与用户自建 agent 完全同权可改删
  - 蓝本模板（prompt 类型）随蓝本一起发放，关联关系走 agent.default_template_ids

与 agent_avatars 上传头像的关系：icon 存 zy: 内置 key 或 agent_avatars/ 相对路径，
与用户端 agent 一致。
"""

from datetime import datetime

from sqlalchemy import Boolean, DateTime, Integer, String, Text, func
from sqlalchemy.dialects.mysql import JSON
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base


class AgentBlueprint(Base):
    """一条记录 = 一个默认智能体蓝本（注册种子）。"""

    __tablename__ = "agent_blueprints"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    # 蓝本 slug（幂等 key）：迁移/重发时按 slug 判重，如 "xiaohong"
    slug: Mapped[str] = mapped_column(String(60), unique=True, nullable=False, index=True, comment="蓝本 slug（幂等 key）")
    name: Mapped[str] = mapped_column(String(60), nullable=False, comment="Agent 名称（如 知小红）")
    job_title: Mapped[str | None] = mapped_column(String(120), nullable=True, comment="职位头衔（展示用）")
    description: Mapped[str | None] = mapped_column(String(255), nullable=True, comment="简短描述")
    system_prompt: Mapped[str] = mapped_column(Text, nullable=False, comment="人设系统提示词")
    # 允许的工具白名单（JSON 数组）：null = 不限制（全部工具，如知钥）
    enabled_tools: Mapped[list | None] = mapped_column(JSON, nullable=True, comment="允许的工具列表 JSON（null=全部）")
    # 头像：zy: 内置 key / agent_avatars/ 路径 / URL
    icon: Mapped[str | None] = mapped_column(String(255), nullable=True, comment="图标 key 或 URL")
    # 该蓝本携带的默认模板列表（JSON 数组，元素为模板对象）：
    #   [{ "slug": "tpl-dingzhuang", "name": "定妆模版", "description": "...",
    #      "category": "定妆", "usage_hint": "...", "prompt": "..." }]
    # 模板随蓝本一起复制给用户（kind=prompt，is_system=False 归属用户），
    # 创建后把模板 id 写入 agent.default_template_ids 完成关联
    templates: Mapped[list | None] = mapped_column(JSON, nullable=True, comment="蓝本携带的默认模板列表 JSON")
    # 启用状态：停用后新注册用户不再发放该蓝本（已发放的不回收）
    enabled: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default="1",
        comment="是否启用（停用后新用户不再发放）",
    )
    # 发放顺序（升序），决定划入排/列表的展示顺序
    sort_order: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0", comment="发放顺序",
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), comment="创建时间",
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), onupdate=func.now(), comment="更新时间",
    )
