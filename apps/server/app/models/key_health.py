"""Key 池健康监控：调用记录 + 告警规则 + 告警历史。

为管理后台健康仪表盘提供持久化数据支撑：
- KeyCallLog：每次 key 调用（acquire→release 周期）写入一条，聚合后生成调用量曲线与错误率
- AlertRule：管理员配置的告警规则（key 异常 / 可用 key 不足 / 错误率过高）
- AlertRecord：告警触发历史，便于回溯
"""

from datetime import datetime

from sqlalchemy import JSON, Boolean, DateTime, Float, Integer, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base


class KeyCallLog(Base):
    """Key 调用记录：每次 acquire→release 周期写入一条，用于聚合统计。"""

    __tablename__ = "key_call_logs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    model_config_id: Mapped[int] = mapped_column(
        Integer, nullable=False, index=True, comment="模型配置ID"
    )
    key_index: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, comment="Key 在池中的索引"
    )
    key_masked: Mapped[str] = mapped_column(
        String(20), nullable=False, comment="脱敏Key（首尾4位）"
    )
    success: Mapped[bool] = mapped_column(Boolean, nullable=False, comment="是否成功")
    error_type: Mapped[str | None] = mapped_column(
        String(30),
        nullable=True,
        comment="错误类型: 4xx/5xx/timeout/connection",
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), index=True
    )


class AlertRule(Base):
    """告警规则配置。

    类型说明：
    - key_unhealthy: 任意 key 进入 unhealthy 状态时触发
    - low_availability: 可用 key 数 < threshold 时触发
    - high_error_rate: 近 1 小时错误率 > threshold(%) 时触发
    """

    __tablename__ = "alert_rules"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(100), nullable=False, comment="规则名称")
    type: Mapped[str] = mapped_column(
        String(30), nullable=False, comment="告警类型: key_unhealthy/low_availability/high_error_rate"
    )
    threshold: Mapped[float] = mapped_column(
        Float, nullable=False, default=0, comment="阈值含义随 type 变化"
    )
    model_config_id: Mapped[int | None] = mapped_column(
        Integer, nullable=True, comment="关联模型ID, NULL=全局"
    )
    notify_email: Mapped[str | None] = mapped_column(
        String(255), nullable=True, comment="通知邮箱"
    )
    notify_webhook: Mapped[str | None] = mapped_column(
        String(500), nullable=True, comment="Webhook URL"
    )
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    last_triggered: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), onupdate=func.now()
    )


class AlertRecord(Base):
    """告警触发历史。"""

    __tablename__ = "alert_records"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    rule_id: Mapped[int] = mapped_column(
        Integer, nullable=False, index=True, comment="关联规则ID"
    )
    rule_name: Mapped[str] = mapped_column(String(100), nullable=False, comment="规则名称快照")
    message: Mapped[str] = mapped_column(Text, nullable=False, comment="告警消息")
    details: Mapped[dict | None] = mapped_column(JSON, nullable=True, comment="详细信息")
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), index=True
    )
