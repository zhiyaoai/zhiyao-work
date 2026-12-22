"""支付相关的 Pydantic 数据验证模型。"""

from datetime import datetime
from decimal import Decimal
from typing import Any, Dict, Optional

from pydantic import BaseModel, ConfigDict, Field


class PaymentConfigBase(BaseModel):
    """支付配置基础信息。"""

    method: str = Field(..., description="支付方式: alipay/wechat/epay")
    name: str = Field(..., max_length=50)
    config: Dict[str, Any] = Field(..., description="支付配置参数")
    status: str = "active"


class PaymentConfigCreate(PaymentConfigBase):
    """创建支付配置。"""

    pass


class PaymentConfigUpdate(BaseModel):
    """更新支付配置。"""

    method: Optional[str] = None
    name: Optional[str] = Field(None, max_length=50)
    config: Optional[Dict[str, Any]] = None
    status: Optional[str] = None


class PaymentConfigOut(PaymentConfigBase):
    """支付配置输出。"""

    model_config = ConfigDict(from_attributes=True)

    id: int
    created_at: datetime
    updated_at: datetime


class PaymentOrderOut(BaseModel):
    """支付订单输出。"""

    model_config = ConfigDict(from_attributes=True)

    id: int
    order_no: str
    user_id: int
    membership_id: Optional[int] = None
    package_id: Optional[int] = None
    amount: Decimal
    method: Optional[str] = None
    status: str
    trade_no: Optional[str] = None
    created_at: datetime
    paid_at: Optional[datetime] = None
