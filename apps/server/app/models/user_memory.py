"""用户记忆 / 规则引擎表。

对标 Trae Global Memory + Rules：
  - 项目级：.zhiyaow/rules.md（按 project_path 隔离）
  - 用户级：跨对话全局记忆（用户偏好、习惯等）

数据流：
  1. 每轮对话 system prompt 尾部自动拼接 rules
  2. AI 可主动调用 memory_write 工具记录用户习惯
  3. AI 可调用 memory_read 工具读取历史记忆
  4. 用户可在 Settings → Global Memory 中手动编辑规则

scope 字段：
  - "user"：用户级，跨项目持久
  - "project"：项目级，按 project_path 隔离
  - "rule"：硬性规则（必须遵守，权重更高）
"""

from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base


class UserMemory(Base):
    """用户记忆条目：一条记录 = 一条偏好/规则/事实。"""

    __tablename__ = "user_memories"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True,
        comment="所属用户",
    )
    # 作用域：user（用户级）/ project（项目级）/ rule（硬性规则）
    scope: Mapped[str] = mapped_column(
        String(10), nullable=False, default="user", server_default="user", index=True,
        comment="作用域：user/project/rule",
    )
    # 项目级记忆的项目路径（仅 scope=project 时使用）
    project_path: Mapped[str | None] = mapped_column(String(500), nullable=True, index=True, comment="项目路径（仅 scope=project）")
    # 记忆分类：preference（偏好）/ fact（事实）/ habit（习惯）/ rule（规则）/ note（笔记）
    category: Mapped[str] = mapped_column(
        String(20), nullable=False, default="preference", server_default="preference",
        comment="记忆分类",
    )
    # 记忆内容（人类可读）
    content: Mapped[str] = mapped_column(Text, nullable=False, comment="记忆内容")
    # 来源：user（用户手动）/ ai（AI 自动写入）
    source: Mapped[str] = mapped_column(
        String(10), nullable=False, default="user", server_default="user",
        comment="来源：user/ai",
    )
    # 权重（0-100，影响拼接顺序）
    weight: Mapped[int] = mapped_column(Integer, nullable=False, default=50, server_default="50", comment="权重")
    # 启用状态
    enabled: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default="1",
        comment="是否启用",
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), comment="创建时间",
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), onupdate=func.now(), comment="更新时间",
    )
