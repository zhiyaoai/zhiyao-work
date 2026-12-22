"""用户模型定义。"""

from datetime import datetime

from sqlalchemy import Boolean, DateTime, Enum, ForeignKey, Integer, String, func
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base


class User(Base):
    """用户表，存储账号信息与会员关联。"""

    __tablename__ = "users"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    username: Mapped[str] = mapped_column(String(50), unique=True, nullable=False, index=True, comment="用户名")
    email: Mapped[str | None] = mapped_column(String(100), unique=True, nullable=True, index=True, comment="邮箱")
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False, comment="密码哈希")
    avatar: Mapped[str | None] = mapped_column(String(255), nullable=True, comment="头像 URL")
    phone: Mapped[str | None] = mapped_column(String(20), nullable=True, comment="手机号")
    github_id: Mapped[str | None] = mapped_column(String(64), unique=True, nullable=True, index=True, comment="GitHub 用户 ID（OAuth 登录关联）")
    status: Mapped[str] = mapped_column(
        Enum("active", "disabled", name="user_status"),
        nullable=False,
        default="active",
        server_default="active",
        comment="账号状态",
    )
    is_admin: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="0", comment="是否管理员"
    )
    membership_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("memberships.id"), nullable=True, comment="会员等级 ID"
    )
    membership_expire_at: Mapped[datetime | None] = mapped_column(
        DateTime, nullable=True, comment="会员到期时间"
    )
    last_credit_grant_at: Mapped[datetime | None] = mapped_column(
        DateTime, nullable=True, comment="上次月度积分发放时间"
    )
    credits: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0", comment="积分余额"
    )
    # P0 修复：标记是否已发放初始积分，替代重启时的批量发放逻辑，
    # 避免每次重启都给 credits=0 的用户发 100 积分（可被刷量）
    initial_credits_granted: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="0",
        comment="是否已发放初始积分（注册流程发放后置 True，防止重启重复发放）",
    )
    # 默认智能体已发放标记（2026-09 默认智能体服务端化）：注册/首拉时按
    # agent_blueprints 蓝本批量复制 agents+templates，成功后置 True。
    # 老用户（前端硬编码 seed 时代注册）保持 False——首次拉列表时兜底补发，
    # 已有同名 agent 的按 slug 判重跳过，不会重复
    default_agents_seeded: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="0",
        comment="是否已发放默认智能体（按蓝本复制，True=不再发放）",
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), comment="创建时间"
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), onupdate=func.now(), comment="更新时间"
    )

    # 关联关系
    membership = relationship("Membership", lazy="joined")
    orders = relationship("PaymentOrder", back_populates="user", lazy="select")
    credit_logs = relationship("CreditLog", back_populates="user", lazy="dynamic")
