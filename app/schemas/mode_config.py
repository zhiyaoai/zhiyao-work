"""模式配置的 Pydantic 数据验证模型。"""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field


class ModeConfigBase(BaseModel):
    """模式配置基础字段。"""
    # canvas 唯一模式；legacy 值仅存量 DB 记录兼容（读取/展示），不允许新建
    mode: Literal["canvas"] = Field(..., description="模式标识（canvas=画板模式，唯一模式）")
    display_name: str = Field(..., max_length=50, description="显示名称")
    system_prompt: str = Field(..., description="系统提示词")
    enabled_tools: list[str] | None = Field(None, description="启用的工具白名单；null=全部启用")
    default_model_id: int | None = Field(None, description="默认模型 ID")
    status: Literal["active", "disabled"] = Field("active", description="状态")


class ModeConfigCreate(ModeConfigBase):
    """创建模式配置。"""
    pass


class ModeConfigUpdate(BaseModel):
    """更新模式配置（所有字段可选）。"""
    display_name: str | None = Field(None, max_length=50)
    system_prompt: str | None = None
    enabled_tools: list[str] | None = None
    default_model_id: int | None = None
    status: Literal["active", "disabled"] | None = None


class ModeConfigOut(ModeConfigBase):
    """模式配置输出。"""
    id: int
    created_at: datetime
    updated_at: datetime

    class Config:
        from_attributes = True
