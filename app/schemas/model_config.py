"""模型配置相关的 Pydantic 数据验证模型。"""

from datetime import datetime
from typing import Optional

from pydantic import BaseModel, ConfigDict, Field


class ModelConfigBase(BaseModel):
    """模型配置基础信息。"""

    model_config = ConfigDict(protected_namespaces=())

    name: str = Field(..., max_length=100, description="显示名称")
    model_name: str = Field(..., max_length=100, description="实际模型名，如 gpt-4o")
    provider: str = Field(..., max_length=30, description="提供商类型")
    base_url: str = Field(..., max_length=255, description="API 基础地址")
    api_key: Optional[str] = Field(None, max_length=255, description="API Key")
    api_keys: Optional[list[dict]] = Field(
        None,
        description='多 API Key 池：[{"key":"sk-...","weight":1.0,"max_concurrent":5,"rpm_limit":60}]，为空回退 api_key',
    )
    key_pool_strategy: str = Field("round_robin", description="Key 池选择策略：round_robin/least_used/weighted")
    enable_concurrent: bool = Field(False, description="是否启用多 Key 并发生成（生图/生视频批量并行）")
    protocol: str = Field("openai", description="API 协议：openai/anthropic/google/cyberbara/replicate/agnes/seedance")
    model_type: str = Field("chat", description="模型类型：chat/text/image/video/audio")
    async_mode: bool = Field(False, description="是否异步任务模式（图像/视频生成需轮询）")
    poll_interval: int = Field(3, description="异步任务轮询间隔（秒）")
    max_poll_duration: int = Field(600, description="异步任务最大轮询时长（秒）")
    capabilities: Optional[dict] = Field(
        None,
        description='能力矩阵（image/video 专用）：{"aspect_ratios":["16:9"],"resolutions":["720p"],"durations":["5"],"size_values":["1024x1024"],"max_ref_images":8,"support_audio":false}，null=前端默认枚举；max_ref_images=图生图参考图上限（默认 8）',
    )
    extra_params: Optional[dict] = Field(
        None,
        description='附加参数 JSON（text/image/video/audio 生成模型）：发送时浅合并进请求体，透传非标参数（如 quality/negative_prompt/seed）；model 不可覆盖。示例：{"quality":"high"}',
    )
    is_default: bool = Field(False, description="是否为该模型类型的工作流默认模型（同 model_type 内唯一，用于画板节点执行前预填）")
    is_system_default: bool = Field(False, description="是否为系统默认模型（未登录降级配置）")
    max_tokens: int = Field(16384, description="单次生成最大 token 数（输出上限）")
    context_window: int = Field(128000, description="模型上下文窗口大小（如 128000=128K）")
    temperature: float = Field(0.7, description="温度参数")
    credit_multiplier: float = Field(1.0, description="积分消耗速度倍率：1.0=标准，0.5=半速，2.0=双倍")
    credits_per_call: int = Field(0, ge=0, description="单次调用积分价格（画板生成节点用，0=不计费）")
    supports_fc: bool = Field(True, description="是否支持原生 Function Calling")
    allowed_modes: Optional[list[str]] = Field(
        None, description="允许使用的模式：null=全部模式，['work','code']=仅 work+code 可用",
    )
    status: str = Field("active", description="状态：active/disabled")


class ModelConfigCreate(ModelConfigBase):
    """创建模型配置。"""

    pass


class ModelConfigUpdate(BaseModel):
    """更新模型配置。"""

    model_config = ConfigDict(protected_namespaces=())

    name: Optional[str] = Field(None, max_length=100)
    model_name: Optional[str] = Field(None, max_length=100)
    provider: Optional[str] = Field(None, max_length=30)
    base_url: Optional[str] = Field(None, max_length=255)
    api_key: Optional[str] = Field(None, max_length=255)
    api_keys: Optional[list[dict]] = None
    key_pool_strategy: Optional[str] = None
    enable_concurrent: Optional[bool] = None
    protocol: Optional[str] = None
    model_type: Optional[str] = None
    async_mode: Optional[bool] = None
    poll_interval: Optional[int] = None
    max_poll_duration: Optional[int] = None
    capabilities: Optional[dict] = None
    extra_params: Optional[dict] = None
    is_default: Optional[bool] = None
    is_system_default: Optional[bool] = None
    max_tokens: Optional[int] = None
    context_window: Optional[int] = None
    temperature: Optional[float] = None
    credit_multiplier: Optional[float] = None
    credits_per_call: Optional[int] = Field(None, ge=0)
    supports_fc: Optional[bool] = None
    allowed_modes: Optional[list[str]] = None
    status: Optional[str] = None


class ModelConfigOut(ModelConfigBase):
    """模型配置输出。"""

    model_config = ConfigDict(from_attributes=True, protected_namespaces=())

    id: int
    created_at: datetime
    updated_at: datetime
