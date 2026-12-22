"""积分系统相关的 Pydantic 数据验证模型。"""

from datetime import datetime
from typing import Any, Dict, Optional

from pydantic import BaseModel, ConfigDict, Field


# ============ 积分包 ============

class CreditPackageOut(BaseModel):
    """积分包输出。"""

    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    credits: int
    bonus: int
    price: float
    description: Optional[str] = None
    sort_order: int
    status: str
    created_at: datetime
    updated_at: datetime


class CreditPackageCreate(BaseModel):
    """创建积分包请求。"""

    name: str = Field(..., min_length=1, max_length=50)
    credits: int = Field(..., gt=0)
    bonus: int = Field(0, ge=0)
    # P0 修复：价格必须 > 0，禁止 0 元积分包（0 元订单绕过支付直接发放积分）
    price: float = Field(..., gt=0)
    description: Optional[str] = None
    sort_order: int = 0
    status: str = "active"


class CreditPackageUpdate(BaseModel):
    """更新积分包请求。"""

    name: Optional[str] = Field(None, min_length=1, max_length=50)
    credits: Optional[int] = Field(None, gt=0)
    bonus: Optional[int] = Field(0, ge=0)
    # P0 修复：更新时价格也必须 > 0
    price: Optional[float] = Field(None, gt=0)
    description: Optional[str] = None
    sort_order: Optional[int] = None
    status: Optional[str] = None


# ============ 积分记录 ============

class CreditLogOut(BaseModel):
    """积分变动记录输出。"""

    model_config = ConfigDict(from_attributes=True, protected_namespaces=())

    id: int
    user_id: int
    delta: int
    balance_after: int
    source: str
    model_name: Optional[str] = None
    conversation_id: Optional[int] = None
    input_tokens: int
    output_tokens: int
    detail: Optional[Dict[str, Any]] = None
    remark: Optional[str] = None
    created_at: datetime


# ============ 客户端接口 ============

class CreditBalanceOut(BaseModel):
    """积分余额输出。"""

    credits: int
    total_consumed: int
    total_recharged: int


class RechargeRequest(BaseModel):
    """购买积分包请求。"""

    package_id: int


# ============ 管理员接口 ============

class AdminAdjustRequest(BaseModel):
    """管理员调整用户积分请求。"""

    user_id: int
    delta: int
    remark: Optional[str] = None


class CreditStatsOut(BaseModel):
    """积分消耗统计。"""

    total_consumed: int
    total_recharged: int
    today_consumed: int
    active_users: int
    top_models: list
    recent_logs: list
