"""支付配置与订单模型定义。"""

from datetime import datetime
from decimal import Decimal
from typing import Any, Dict

from sqlalchemy import DateTime, Enum, ForeignKey, Integer, Numeric, String, func
from sqlalchemy.dialects.mysql import JSON
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base


class PaymentConfig(Base):
    """支付配置表，存储第三方支付渠道的参数。"""

    __tablename__ = "payment_configs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    method: Mapped[str] = mapped_column(
        Enum("alipay", "wechat", "epay", name="payment_method"),
        nullable=False,
        comment="支付方式",
    )
    name: Mapped[str] = mapped_column(String(50), nullable=False, comment="支付名称")
    config: Mapped[Dict[str, Any]] = mapped_column(JSON, nullable=False, comment="支付配置参数")
    status: Mapped[str] = mapped_column(
        Enum("active", "disabled", name="payment_config_status"),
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


class PaymentOrder(Base):
    """支付订单表，记录用户的支付订单。"""

    __tablename__ = "payment_orders"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    order_no: Mapped[str] = mapped_column(
        String(64), unique=True, nullable=False, index=True, comment="订单号"
    )
    user_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id"), nullable=False, index=True, comment="用户 ID"
    )
    membership_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("memberships.id"), nullable=True, comment="会员等级 ID"
    )
    package_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("credit_packages.id"), nullable=True, comment="积分包 ID"
    )
    amount: Mapped[Decimal] = mapped_column(Numeric(10, 2), nullable=False, comment="订单金额")
    method: Mapped[str | None] = mapped_column(
        Enum("alipay", "wechat", "epay", name="order_payment_method"),
        nullable=True,
        comment="支付方式",
    )
    status: Mapped[str] = mapped_column(
        # expired：超时未支付的订单（创建后 30 分钟内未支付），由定时任务标记，
        # 与 failed 区分：failed 为主动失败/支付网关返回失败，expired 为超时未支付
        Enum("pending", "paid", "failed", "expired", "refunded", name="order_status"),
        nullable=False,
        default="pending",
        server_default="pending",
        comment="订单状态",
    )
    trade_no: Mapped[str | None] = mapped_column(String(100), nullable=True, comment="第三方交易号")
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), comment="创建时间"
    )
    paid_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, comment="支付时间")

    # 关联关系
    user = relationship("User", back_populates="orders", lazy="joined")
    membership = relationship("Membership", lazy="joined")
    package = relationship("CreditPackage", lazy="joined")
