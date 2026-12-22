"""兑换码相关的 Pydantic 数据验证模型。"""

from datetime import datetime
from typing import Optional

from pydantic import BaseModel, Field


class RedemptionCodeOut(BaseModel):
    """兑换码输出。"""
    id: int
    code: str
    credits: int
    batch_id: Optional[str] = None
    remark: Optional[str] = None
    status: str
    created_by: int
    used_by: Optional[int] = None
    used_at: Optional[datetime] = None
    # 兑换码过期时间（NULL 表示永不过期）
    expires_at: Optional[datetime] = None
    # 多用户兑换：最大可兑换次数与已兑换次数
    max_uses: int = 1
    used_count: int = 0
    created_at: datetime

    class Config:
        from_attributes = True


class RedemptionCodeCreate(BaseModel):
    """兑换码生成请求。

    过期时间优先级（高 → 低）：
    1. expires_at：显式指定过期时间点
    2. expires_in_days：指定有效天数，过期时间 = 生成时刻 + N 天
    3. 均不传：默认 30 天后过期（运营闭环默认有效期，避免永不过期码长期挂账）

    max_uses：最大可兑换次数
    - 1（默认）：一次性兑换码，使用后立即失效
    - >1：多用户兑换码，不同用户各可兑换一次，共可兑换 max_uses 次
    """
    credits: int = Field(..., gt=0, description="每个兑换码的积分数量")
    count: int = Field(1, ge=1, le=1000, description="生成数量（最多 1000 个）")
    remark: Optional[str] = Field(None, max_length=255, description="备注")
    # 兑换码过期时间，不填则按下方规则推导
    expires_at: Optional[datetime] = Field(None, description="兑换码过期时间（优先级最高）")
    # 批量生成支持指定有效期天数：expires_at 未传时，由天数推导过期时间
    expires_in_days: Optional[int] = Field(
        None, ge=0, le=3650, description="有效期天数（0=永不过期，expires_at 未传时生效，默认 30 天）",
    )
    # 多用户兑换：最大可兑换次数（1=一次性，>1=多用户可兑换）
    max_uses: int = Field(1, ge=1, le=100000, description="最大可兑换次数（1=一次性，>1=多用户可兑换）")


class RedemptionCodeBatchOut(BaseModel):
    """批量生成兑换码响应。"""
    batch_id: str
    count: int
    codes: list[RedemptionCodeOut]


class RedeemRequest(BaseModel):
    """兑换码兑换请求。"""
    code: str = Field(..., min_length=1, max_length=32, description="兑换码")


class RedeemResponse(BaseModel):
    """兑换成功响应。"""
    credits: int = Field(..., description="兑换后的积分余额")
    granted: int = Field(..., description="本次兑换获得的积分")
    code_id: int = Field(..., description="兑换码 ID")
