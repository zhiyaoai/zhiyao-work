"""模式配置定义（对标 Trae Work 三大模式：work/code/design）。

一条记录即一个模式的完整配置，包含系统提示词、启用工具白名单、默认模型。
后端在 chat_stream 时根据请求中的 mode 字段读取此配置，注入系统提示词并过滤工具。
"""

from datetime import datetime

from sqlalchemy import DateTime, Integer, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column
from sqlalchemy.dialects.mysql import JSON

from app.database import Base


class ModeConfig(Base):
    """模式配置表：一条记录 = 一个模式的配置（work/code/design）。"""

    __tablename__ = "mode_configs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    mode: Mapped[str] = mapped_column(
        String(20), nullable=False, unique=True, index=True,
        comment="模式标识：work/code/design",
    )
    display_name: Mapped[str] = mapped_column(
        String(50), nullable=False, comment="显示名称",
    )
    system_prompt: Mapped[str] = mapped_column(
        Text, nullable=False, comment="系统提示词（注入到 messages 头部，覆盖前端默认）",
    )
    enabled_tools: Mapped[list | None] = mapped_column(
        JSON, nullable=True,
        comment="启用的工具白名单（工具名列表，如 ['create_file','read_file']）；null=不过滤（全部启用）",
    )
    default_model_id: Mapped[int | None] = mapped_column(
        Integer, nullable=True, comment="该模式的默认模型 ID（前端切换模式时可自动选此模型）",
    )
    status: Mapped[str] = mapped_column(
        String(10), nullable=False, default="active", server_default="active",
        comment="状态：active/disabled",
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), comment="创建时间",
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), onupdate=func.now(), comment="更新时间",
    )
