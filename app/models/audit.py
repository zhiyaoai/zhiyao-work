"""管理员审计日志模型定义。

记录管理员在后台执行的敏感操作（删除用户、调整积分、退款、生成兑换码、
修改支付配置等），便于事后追溯与合规审计。

设计要点：
- admin_user_id 可空：系统自动触发的事件（如定时任务、奖励发放失败留痕）
  无对应管理员，置 NULL。
- before_value / after_value 用 JSON 存储操作前后的关键字段快照，
  便于 diff 复盘。
- ip / user_agent 取自请求头，定位操作来源。
"""

from datetime import datetime
from typing import Any, Dict, Optional

from sqlalchemy import DateTime, Enum, ForeignKey, Integer, String, Text, func
from sqlalchemy.dialects.mysql import JSON
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base


class AdminAuditLog(Base):
    """管理员审计日志表。

    每条记录对应一次敏感操作，包含操作人、操作类型、操作对象、
    操作前后的快照、来源 IP 与 User-Agent，用于安全审计与合规追溯。
    """

    __tablename__ = "admin_audit_logs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    # 操作人 ID：可空（系统自动事件如定时任务、奖励发放失败留痕时为 NULL）
    admin_user_id: Mapped[Optional[int]] = mapped_column(
        Integer, ForeignKey("users.id"), nullable=True, index=True,
        comment="操作人 ID（系统事件为 NULL）",
    )
    # 操作类型：字符串而非枚举，便于扩展新操作类型无需迁移
    # 典型值：delete_user / adjust_credits / refund / generate_codes / update_payment_config 等
    action: Mapped[str] = mapped_column(
        String(64), nullable=False, index=True, comment="操作类型",
    )
    # 操作对象类型与 ID：如 user / order / redemption_code / payment_config
    target_type: Mapped[Optional[str]] = mapped_column(
        String(32), nullable=True, comment="操作对象类型",
    )
    target_id: Mapped[Optional[int]] = mapped_column(
        Integer, nullable=True, index=True, comment="操作对象 ID",
    )
    # 操作前后的关键字段快照（JSON），便于 diff 复盘
    before_value: Mapped[Optional[Dict[str, Any]]] = mapped_column(
        JSON, nullable=True, comment="操作前快照",
    )
    after_value: Mapped[Optional[Dict[str, Any]]] = mapped_column(
        JSON, nullable=True, comment="操作后快照",
    )
    ip: Mapped[Optional[str]] = mapped_column(
        String(64), nullable=True, comment="操作来源 IP",
    )
    user_agent: Mapped[Optional[str]] = mapped_column(
        String(255), nullable=True, comment="User-Agent",
    )
    # 操作结果：success / failure，便于筛选失败操作复盘
    result: Mapped[str] = mapped_column(
        Enum("success", "failure", name="audit_result"),
        nullable=False, default="success", server_default="success",
        comment="操作结果",
    )
    # 失败或备注信息（如异常摘要）
    message: Mapped[Optional[str]] = mapped_column(
        Text, nullable=True, comment="备注或失败信息",
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), index=True,
        comment="操作时间",
    )

    # 关联关系
    admin = relationship("User", foreign_keys=[admin_user_id], lazy="joined")
