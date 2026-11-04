"""公告模型定义。

管理后台发布的系统公告，客户端登录后拉取展示：
- 草稿（draft）→ 发布（published）→ 归档（archived）三态生命周期
- pinned 置顶：客户端列表中置顶公告排在最前
- expires_at 过期时间：NULL 表示长期有效，过期后客户端不再展示
"""

from datetime import datetime

from sqlalchemy import Boolean, DateTime, Enum, ForeignKey, Integer, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base


class Announcement(Base):
    """系统公告表。

    status:
    - draft: 草稿（仅管理后台可见，客户端不拉取）
    - published: 已发布（客户端可见）
    - archived: 已归档（下线，客户端不再拉取，保留记录供审计）

    type 公告类型（仅展示分类用）:
    - notice: 通知（默认）
    - update: 产品更新
    - activity: 活动运营
    """

    __tablename__ = "announcements"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    title: Mapped[str] = mapped_column(String(200), nullable=False, comment="公告标题")
    content: Mapped[str] = mapped_column(Text, nullable=False, comment="公告正文（纯文本/markdown）")
    type: Mapped[str] = mapped_column(
        Enum("notice", "update", "activity", name="announcement_type"),
        nullable=False, default="notice", server_default="notice", comment="公告类型",
    )
    status: Mapped[str] = mapped_column(
        Enum("draft", "published", "archived", name="announcement_status"),
        nullable=False, default="draft", server_default="draft", comment="状态",
    )
    # 置顶：客户端列表中排在最前（同 pinned 内按发布时间倒序）
    pinned: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="0", comment="是否置顶",
    )
    created_by: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id"), nullable=False, comment="创建者（管理员）ID",
    )
    # 发布时间：首次发布时写入，重新发布不覆盖
    published_at: Mapped[datetime | None] = mapped_column(
        DateTime, nullable=True, comment="发布时间（NULL 表示尚未发布）",
    )
    # 过期时间：NULL 表示长期有效；过期后客户端不再展示（后台仍可见）
    expires_at: Mapped[datetime | None] = mapped_column(
        DateTime, nullable=True, comment="过期时间（NULL 表示长期有效）",
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), comment="创建时间",
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), onupdate=func.now(), comment="更新时间",
    )

    # 关联关系
    creator = relationship("User", foreign_keys=[created_by], lazy="joined")
