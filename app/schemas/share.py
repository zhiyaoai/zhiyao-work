"""分享会话相关 Pydantic schema。"""

from datetime import datetime

from pydantic import BaseModel, Field


class ShareCreate(BaseModel):
    """创建分享。"""
    title: str = Field(..., description="分享标题")
    conversation_id: int | None = Field(None, description="来源对话 ID")
    messages: list[dict] = Field(..., description="分享的消息列表 JSON")
    model_name: str | None = Field(None, description="模型名")
    mode: str | None = Field(None, description="对话模式")
    expires_at: datetime | None = Field(None, description="失效时间，NULL 永久")


class ShareOut(BaseModel):
    """分享输出（含 token 与统计）。"""
    id: int
    token: str
    user_id: int
    conversation_id: int | None
    title: str
    messages: list[dict]
    model_name: str | None
    mode: str | None
    view_count: int
    enabled: bool
    expires_at: datetime | None
    created_at: datetime
    updated_at: datetime

    class Config:
        from_attributes = True


class ShareUpdate(BaseModel):
    """更新分享。"""
    title: str | None = None
    enabled: bool | None = None
    expires_at: datetime | None = None


class SharePublic(BaseModel):
    """公开访问的分享内容（不含 user_id 等敏感字段）。"""
    token: str
    title: str
    messages: list[dict]
    model_name: str | None
    mode: str | None
    view_count: int
    created_at: datetime
