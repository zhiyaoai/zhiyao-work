"""会员等级模型定义。"""

from datetime import datetime
from typing import Any, Dict

from sqlalchemy import DateTime, Enum, Integer, Numeric, String, Text, func
from sqlalchemy.dialects.mysql import JSON
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base


class Membership(Base):
    """会员等级表，定义不同等级的会员权益与价格。"""

    __tablename__ = "memberships"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(50), nullable=False, comment="会员等级名称")
    description: Mapped[str | None] = mapped_column(Text, nullable=True, comment="会员描述")
    price: Mapped[float] = mapped_column(Numeric(10, 2), nullable=False, comment="价格")
    duration_days: Mapped[int] = mapped_column(Integer, nullable=False, comment="会员有效天数")
    monthly_credits: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0", comment="每月赠送积分额度"
    )
    features: Mapped[Dict[str, Any] | None] = mapped_column(JSON, nullable=True, comment="功能列表")
    sort_order: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0", comment="排序"
    )
    status: Mapped[str] = mapped_column(
        Enum("active", "disabled", name="membership_status"),
        nullable=False,
        default="active",
        server_default="active",
        comment="状态",
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), comment="创建时间"
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), onupdate=func.now(), comment="更新时间"
    )
