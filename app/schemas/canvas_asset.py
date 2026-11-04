"""画板资产库相关 Pydantic schema。"""

from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field


class CanvasAssetBase(BaseModel):
    """资产基础字段。"""
    asset_type: str = Field(..., description="资产类型：character/scene/prop/style")
    name: str = Field(..., max_length=100, description="资产名称")
    description: str | None = Field(None, description="资产描述（一致性约束）")
    reference_url: str | None = Field(None, description="参考图 URL")
    lora_id: str | None = Field(None, description="绑定 LoRA ID")
    ip_adapter_config: dict[str, Any] | None = Field(None, description="IP-Adapter 配置 JSON")
    metadata: dict[str, Any] | None = Field(None, description="附加元数据 JSON")


class CanvasAssetCreate(CanvasAssetBase):
    """创建资产。"""


class CanvasAssetUpdate(BaseModel):
    """更新资产（所有字段可选）。"""
    asset_type: str | None = None
    name: str | None = None
    description: str | None = None
    reference_url: str | None = None
    lora_id: str | None = None
    ip_adapter_config: dict[str, Any] | None = None
    metadata: dict[str, Any] | None = None


class CanvasAssetOut(CanvasAssetBase):
    """资产输出（含 id 与时间戳）。"""
    id: int
    user_id: int
    created_at: datetime
    updated_at: datetime

    class Config:
        from_attributes = True


class ShotItem(BaseModel):
    """单个镜头表项（脚本转画布 LLM 输出结构）。"""
    shot_id: int = Field(..., description="镜头序号")
    scene: str | None = Field(None, description="场景描述")
    characters: list[str] = Field(default_factory=list, description="出场角色名列表")
    camera: str | None = Field(None, description="景别+运镜（如「特写 推镜」）")
    dialogue: str | None = Field(None, description="对白/旁白")
    duration: float | None = Field(None, description="预计时长（秒）")
    prompt: str = Field(..., description="生成 prompt（运镜+景别+对白+参考注入描述）")


class ScriptToStoryboardRequest(BaseModel):
    """脚本转画布请求。"""
    script: str = Field(..., min_length=10, description="剧本文本")
    style: str | None = Field("短剧", description="风格：短剧/漫剧/电影/电商/口播/MV")
    shot_count: int | None = Field(None, ge=1, le=50, description="目标镜头数（可选，LLM 自动估算）")
    character_lock: bool = Field(True, description="是否启用角色锁定（默认 true）")
    default_models: dict[str, str] | None = Field(None, description="节点默认模型 {image,video,audio}")


class ScriptToStoryboardResponse(BaseModel):
    """脚本转画布响应：返回镜头表预览 + 已生成的节点/边 ID。"""
    shots: list[ShotItem] = Field(default_factory=list, description="镜头表")
    node_ids: list[str] = Field(default_factory=list, description="生成的画布节点 ID 列表")
    edge_ids: list[str] = Field(default_factory=list, description="生成的边 ID 列表")
    character_assets: dict[str, int] = Field(
        default_factory=dict,
        description="角色名→资产 ID 映射（角色锁定时自动匹配/创建的资产）",
    )
