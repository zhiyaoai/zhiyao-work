"""邀请关系模型定义。

记录邀请人与被邀请人之间的关系，用于邀请奖励发放。
- 邀请码基于 user.id 实时生成（无需独立存储），见 app.utils.invite
- 本表仅记录已发生的邀请关系（被邀请人注册时写入）
"""

from datetime import datetime

from sqlalchemy import DateTime, Enum, ForeignKey, Integer, String, func
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base


class InviteRelation(Base):
    """邀请关系表。

    被邀请人注册时若提供了邀请码，写入一条记录。
    status:
    - pending: 已注册但尚未发放奖励（等待被邀请人完成消费，仅 reward_type=invite_and_purchase 时）
    - rewarded: 奖励已发放（含仅邀请奖励与消费后奖励）
    - expired: 邀请关系已过期（注册后 30 天内未完成消费触发，由定时任务标记）
    """

    __tablename__ = "invite_relations"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    inviter_user_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id"), nullable=False, index=True, comment="邀请人 ID（一级）",
    )
    invited_user_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id"), nullable=False, unique=True, comment="被邀请人 ID（唯一）",
    )
    invite_code: Mapped[str] = mapped_column(
        String(32), nullable=False, comment="注册时使用的邀请码",
    )
    # 多级邀请裂变：二级邀请人（邀请人的邀请人），用于二级裂变奖励
    # 为 None 表示邀请人本身没有上级邀请人（即无二级裂变奖励可发）
    grand_inviter_user_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("users.id"), nullable=True, index=True,
        comment="二级邀请人 ID（邀请人的邀请人，多级裂变用）",
    )
    status: Mapped[str] = mapped_column(
        Enum("pending", "rewarded", "expired", name="invite_status"),
        nullable=False, default="pending", server_default="pending",
        comment="奖励发放状态",
    )
    credits_granted: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0", comment="已发放的奖励积分（一级邀请人所得）",
    )
    # 邀请关系失效时间：注册后 30 天内未完成消费触发（仅 invite_and_purchase 模式），
    # 由定时任务将过期未发奖的 pending 记录标记为 expired，防止长期挂账
    expires_at: Mapped[datetime | None] = mapped_column(
        DateTime, nullable=True, index=True, comment="邀请关系失效时间（注册后 30 天）",
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), comment="邀请发生时间（注册时间）",
    )
    rewarded_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, comment="奖励发放时间")

    # 关联关系
    inviter = relationship("User", foreign_keys=[inviter_user_id], lazy="joined")
    invited = relationship("User", foreign_keys=[invited_user_id], lazy="joined")
    # 二级邀请人关联（多级裂变）
    grand_inviter = relationship("User", foreign_keys=[grand_inviter_user_id], lazy="joined")
