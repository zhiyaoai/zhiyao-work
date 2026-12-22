"""用户记忆 / 规则相关 Pydantic schema。"""

from datetime import datetime

from pydantic import BaseModel, Field


class MemoryBase(BaseModel):
    """记忆基础字段。"""
    scope: str = Field("user", description="作用域：user/project/rule")
    project_path: str | None = Field(None, description="项目路径（仅 scope=project）")
    category: str = Field("preference", description="记忆分类")
    content: str = Field(..., description="记忆内容")
    source: str = Field("user", description="来源：user/ai")
    weight: int = Field(50, description="权重 0-100")
    enabled: bool = Field(True, description="是否启用")


class MemoryCreate(MemoryBase):
    """创建记忆。"""


class MemoryUpdate(BaseModel):
    """更新记忆。"""
    scope: str | None = None
    project_path: str | None = None
    category: str | None = None
    content: str | None = None
    source: str | None = None
    weight: int | None = None
    enabled: bool | None = None


class MemoryOut(MemoryBase):
    """记忆输出。"""
    id: int
    user_id: int
    created_at: datetime
    updated_at: datetime

    class Config:
        from_attributes = True


class MemoryAICallRequest(BaseModel):
    """AI 调用 memory 工具的请求。"""
    action: str = Field(..., description="操作：read/write/list/delete")
    scope: str = Field("user", description="作用域")
    project_path: str | None = Field(None, description="项目路径")
    category: str | None = Field(None, description="分类")
    content: str | None = Field(None, description="记忆内容（write 时必填）")
    memory_id: int | None = Field(None, description="记忆 ID（delete 时必填）")


class MemoryAICallResponse(BaseModel):
    """AI 调用 memory 工具的响应。"""
    action: str
    success: bool
    data: dict | None = None
    message: str | None = None
