"""积分系统模型定义。

包含积分消耗记录与积分包商品两张表。
- CreditLog：记录每次积分变动（消耗/充值/管理员调整）
- CreditPackage：积分包商品，用户可购买充值
"""

from datetime import datetime
from typing import Any, Dict

from sqlalchemy import DateTime, Enum, ForeignKey, Integer, Numeric, String, Text, func
from sqlalchemy.dialects.mysql import JSON
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base


class CreditLog(Base):
    """积分变动记录表。

    每次积分增减都写入一条记录，便于审计与统计。
    delta > 0 表示充值/增加，delta < 0 表示消耗/扣减。
    """

    __tablename__ = "credit_logs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id"), nullable=False, index=True, comment="用户 ID"
    )
    delta: Mapped[int] = mapped_column(Integer, nullable=False, comment="积分变动量（正增负减）")
    balance_after: Mapped[int] = mapped_column(Integer, nullable=False, comment="变动后余额")
    source: Mapped[str] = mapped_column(
        # reward_failure：奖励发放失败的留痕记录（delta=0，不影响余额，仅审计用）
        # signup_bonus / invite / payment / admin 等为业务来源白名单扩展值
        # canvas：画板生成节点按次扣费（2026-10 补齐画板计费）
        Enum(
            "chat", "recharge", "admin_adjust", "package", "system",
            "signup_bonus", "invite", "payment", "admin", "reward_failure",
            "canvas",
            name="credit_source",
        ),
        nullable=False,
        comment="变动来源：对话消耗/充值/管理员调整/积分包/系统赠送/注册赠送/邀请奖励/支付/管理员发放/奖励失败留痕/画板生成",
    )
    model_name: Mapped[str | None] = mapped_column(String(100), nullable=True, comment="消耗时的模型名")
    conversation_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("conversations.id", ondelete="SET NULL"),
        nullable=True, comment="关联对话 ID",
    )
    input_tokens: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0", comment="输入 token 数"
    )
    output_tokens: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0", comment="输出 token 数"
    )
    detail: Mapped[Dict[str, Any] | None] = mapped_column(JSON, nullable=True, comment="附加详情")
    remark: Mapped[str | None] = mapped_column(String(255), nullable=True, comment="备注")
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), comment="创建时间"
    )

    # 关联关系
    user = relationship("User", back_populates="credit_logs")
    conversation = relationship("Conversation", lazy="joined")


class CreditPackage(Base):
    """积分包商品表。

    用户可购买积分包充值余额，bonus 为赠送积分。
    """

    __tablename__ = "credit_packages"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(50), nullable=False, comment="积分包名称")
    credits: Mapped[int] = mapped_column(Integer, nullable=False, comment="基础积分数量")
    bonus: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0", comment="赠送积分"
    )
    price: Mapped[float] = mapped_column(Numeric(10, 2), nullable=False, comment="价格（元）")
    description: Mapped[str | None] = mapped_column(Text, nullable=True, comment="描述")
    sort_order: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0", comment="排序"
    )
    status: Mapped[str] = mapped_column(
        Enum("active", "disabled", name="credit_package_status"),
        nullable=False, default="active", server_default="active", comment="状态",
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), comment="创建时间"
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), onupdate=func.now(), comment="更新时间"
    )
