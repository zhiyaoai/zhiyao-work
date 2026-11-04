"""签到记录模型定义。

记录用户每日签到信息，用于：
- 防止同一天重复签到（唯一索引 user_id + checkin_date）
- 计算连续签到天数（决定递增奖励档位与 7 天循环额外奖励）
- 审计签到发放的积分（与 CreditLog 互为印证）

设计要点：
- checkin_date 存纯日期（DATE 类型），与 created_at 时间戳区分，
  避免"同一天不同时刻"因时区差异导致重复签到
- consecutive_days 由调用方在签到时根据昨日记录推算后写入，
  避免查询时再次反推
- credits_granted 记录本次签到发放的总积分（含 7 天额外奖励），
  便于统计签到活动的总成本
"""

from datetime import date, datetime

from sqlalchemy import Date, DateTime, ForeignKey, Integer, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base


class CheckinRecord(Base):
    """用户签到记录表。

    一条记录 = 一次签到。同用户同一天只能有一条记录（唯一索引保证）。
    """

    __tablename__ = "checkin_records"
    __table_args__ = (
        # 唯一索引：(user_id, checkin_date) 防止同一天重复签到
        # 命名遵循 MySQL 约定 uk_<table>_<cols>
        UniqueConstraint("user_id", "checkin_date", name="uk_checkin_user_date"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True,
        comment="用户 ID",
    )
    # 签到日期（纯日期，不含时间）：避免同一天不同时刻因时区导致重复签到
    checkin_date: Mapped[date] = mapped_column(
        Date, nullable=False, comment="签到日期（纯日期）",
    )
    # 连续签到天数：由调用方推算后写入（昨日连续天数 + 1，或重置为 1）
    consecutive_days: Mapped[int] = mapped_column(
        Integer, nullable=False, comment="本次签到后的连续签到天数",
    )
    # 本次签到发放的积分（含 7 天循环额外奖励，便于统计签到总成本）
    credits_granted: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0",
        comment="本次签到发放的积分（含额外奖励）",
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), comment="创建时间",
    )

    # 关联关系：单向引用 User，不为 User 增加 back_populates 字段
    # （避免修改本任务清单外的 user.py 模型）
    user = relationship("User")
