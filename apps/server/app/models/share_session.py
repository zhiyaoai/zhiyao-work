"""对话分享会话表。

对标 Trae 分享面板：用户选中对话中的若干条消息 → 生成公开访问链接。

数据流：
  1. 用户在对话界面选中若干消息，点"分享"按钮
  2. 后端创建 ShareSession，存原始 messages JSON + 生成短 token
  3. 返回访问 URL：https://host/share/{token}
  4. 访客访问该 URL，后端渲染静态 HTML（无登录态，公开可读）
  5. 浏览次数统计 + 失效时间控制
"""

from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, String, Text, func
from sqlalchemy.dialects.mysql import JSON
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base


class ShareSession(Base):
    """分享会话：一条记录 = 一个公开分享链接。"""

    __tablename__ = "share_sessions"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    # 分享 token（URL 中使用，10 位以上随机字符串）
    token: Mapped[str] = mapped_column(
        String(32), unique=True, nullable=False, index=True,
        comment="分享 token，作为 URL 路径参数",
    )
    user_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True,
        comment="分享者 user_id",
    )
    # 来源对话 ID（可选，删除对话时不级联删除分享）
    conversation_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("conversations.id", ondelete="SET NULL"), nullable=True,
        comment="来源对话 ID",
    )
    # 分享标题（默认用对话标题，可编辑）
    title: Mapped[str] = mapped_column(String(120), nullable=False, comment="分享标题")
    # 选中的消息 JSON 数组（含 role/content/created_at 等）
    messages: Mapped[list] = mapped_column(JSON, nullable=False, comment="分享的消息列表 JSON")
    # 模型名称（用于展示"由 GPT-4o 生成"等）
    model_name: Mapped[str | None] = mapped_column(String(60), nullable=True, comment="模型名")
    # 模式（work/code/design）
    mode: Mapped[str | None] = mapped_column(String(20), nullable=True, comment="对话模式")
    # 浏览次数
    view_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0", comment="浏览次数")
    # 是否启用（访问者可被分享者关闭）
    enabled: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default="1",
        comment="是否启用（关闭后访问返回 410 Gone）",
    )
    # 失效时间（NULL 表示永久）
    expires_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, comment="失效时间，NULL 永久")
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), comment="创建时间",
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), onupdate=func.now(), comment="更新时间",
    )
