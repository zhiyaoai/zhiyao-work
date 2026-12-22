"""系统配置模型定义。

存储后台可动态调整的运营配置（KV 结构，value 为 JSON）。
- 登录注册方式配置
- 注册送积分配置
- 邀请好友奖励配置
- 其他运营相关配置
"""

from datetime import datetime
from typing import Any, Dict

from sqlalchemy import DateTime, Integer, String, func
from sqlalchemy.dialects.mysql import JSON
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base


class SystemSetting(Base):
    """系统配置表（key-value 结构）。

    每条记录对应一个配置项，value 字段为 JSON 可存储任意结构化数据。
    """

    __tablename__ = "system_settings"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    key: Mapped[str] = mapped_column(
        String(64), unique=True, nullable=False, index=True, comment="配置键",
    )
    value: Mapped[Dict[str, Any]] = mapped_column(JSON, nullable=False, comment="配置值（JSON）")
    description: Mapped[str | None] = mapped_column(String(255), nullable=True, comment="配置说明")
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), onupdate=func.now(), comment="更新时间",
    )
