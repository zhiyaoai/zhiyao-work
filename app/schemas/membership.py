"""会员相关的 Pydantic 数据验证模型。"""

from datetime import datetime
from typing import Any, Dict, Optional

from pydantic import BaseModel, ConfigDict, Field


class MembershipBase(BaseModel):
    """会员等级基础信息。"""

    name: str = Field(..., max_length=50)
    description: Optional[str] = None
    price: float = Field(..., ge=0)
    duration_days: int = Field(..., ge=1)
    monthly_credits: int = Field(0, ge=0)
    features: Optional[Dict[str, Any]] = None
    sort_order: int = 0
    status: str = "active"


class MembershipCreate(MembershipBase):
    """创建会员等级。"""

    pass


class MembershipUpdate(BaseModel):
    """更新会员等级。"""

    name: Optional[str] = Field(None, max_length=50)
    description: Optional[str] = None
    price: Optional[float] = Field(None, ge=0)
    duration_days: Optional[int] = Field(None, ge=1)
    monthly_credits: Optional[int] = Field(None, ge=0)
    features: Optional[Dict[str, Any]] = None
    sort_order: Optional[int] = None
    status: Optional[str] = None


class MembershipOut(MembershipBase):
    """会员等级输出。"""

    model_config = ConfigDict(from_attributes=True)

    id: int
    created_at: datetime
    updated_at: datetime
