"""兑换码模型定义。

后台生成的积分兑换码，前台用户输入后增加对应积分。
- 支持单个或批量生成
- 16 位随机字符串（大写字母+数字，去除易混淆字符）
- 支持多用户兑换：max_uses > 1 时同一兑换码可被多个不同用户兑换
- 支持有效时长：expires_at 控制过期时间
- RedemptionCodeUse 记录每次兑换明细，防止同一用户重复兑换
"""

from datetime import datetime

from sqlalchemy import DateTime, Enum, ForeignKey, Integer, String, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base


class RedemptionCode(Base):
    """兑换码表。

    status:
    - unused: 未使用（used_count == 0）
    - used: 已用尽（used_count >= max_uses，不可再兑换）
    - disabled: 已禁用（管理员停用，不可兑换）

    max_uses: 最大可兑换次数（1=一次性，>1=多用户可兑换）
    used_count: 已兑换次数
    """

    __tablename__ = "redemption_codes"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    code: Mapped[str] = mapped_column(
        String(32), unique=True, nullable=False, index=True, comment="兑换码字符串",
    )
    credits: Mapped[int] = mapped_column(Integer, nullable=False, comment="兑换的积分数量")
    batch_id: Mapped[str | None] = mapped_column(
        String(64), nullable=True, index=True, comment="批次 ID（批量生成时标识）",
    )
    remark: Mapped[str | None] = mapped_column(String(255), nullable=True, comment="备注")
    status: Mapped[str] = mapped_column(
        Enum("unused", "used", "disabled", name="redemption_status"),
        nullable=False, default="unused", server_default="unused", comment="状态",
    )
    created_by: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id"), nullable=False, comment="创建者（管理员）ID",
    )
    used_by: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("users.id"), nullable=True, comment="最后使用者用户 ID",
    )
    used_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, comment="最后使用时间")
    # 兑换码过期时间（NULL 表示永不过期），兑换时校验过期
    expires_at: Mapped[datetime | None] = mapped_column(
        DateTime, nullable=True, comment="兑换码过期时间（NULL 表示永不过期）",
    )
    # 多用户兑换：最大可兑换次数（1=一次性，>1=多用户可兑换）
    max_uses: Mapped[int] = mapped_column(
        Integer, nullable=False, default=1, server_default="1", comment="最大可兑换次数",
    )
    # 已兑换次数（used_count >= max_uses 时标记为 used）
    used_count: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0", comment="已兑换次数",
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), comment="创建时间",
    )

    # 关联关系
    creator = relationship("User", foreign_keys=[created_by], lazy="joined")
    consumer = relationship("User", foreign_keys=[used_by], lazy="joined")
    # 每次兑换明细（多用户兑换时一个码对应多条记录）
    redemptions = relationship(
        "RedemptionCodeUse", back_populates="code", cascade="all, delete-orphan", lazy="select",
    )


class RedemptionCodeUse(Base):
    """兑换码使用明细表。

    记录每次兑换的用户、时间和获得积分。
    (code_id, user_id) 唯一约束防止同一用户重复兑换同一兑换码。
    """

    __tablename__ = "redemption_code_uses"
    __table_args__ = (
        UniqueConstraint("code_id", "user_id", name="uq_redemption_code_user"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    code_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("redemption_codes.id", ondelete="CASCADE"),
        nullable=False, index=True, comment="兑换码 ID",
    )
    user_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="CASCADE"),
        nullable=False, index=True, comment="兑换用户 ID",
    )
    credits_granted: Mapped[int] = mapped_column(Integer, nullable=False, comment="本次获得积分")
    redeemed_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), comment="兑换时间",
    )

    # 关联关系
    code = relationship("RedemptionCode", back_populates="redemptions")
    user = relationship("User", foreign_keys=[user_id], lazy="joined")
