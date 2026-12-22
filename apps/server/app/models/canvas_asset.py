"""画板资产库表。

全局角色/场景/道具/风格资产库，可跨 board 复用，绑定一致性配置。
对标 PRD FR-1.2：资产库系统（智能 + 准确）。

数据流：
  1. 用户在右侧面板「资产库」创建资产（character/scene/prop/style）
  2. 资产卡片可拖入画布 → 自动生成带 character/style 边的引用节点
  3. 画板执行时，resolve_node_inputs 按 edgeType 分桶注入资产参考图
  4. 一致性引擎：character 边注入时，后端根据资产 lora_id/ip_adapter_config 自动加载对应模型
"""

from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Integer, String, Text, func
from sqlalchemy.dialects.mysql import JSON
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base


class CanvasAsset(Base):
    """画板资产：一条记录 = 一个可复用的角色/场景/道具/风格资产。"""

    __tablename__ = "canvas_assets"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True,
        comment="所属用户",
    )
    # 资产类型：character=角色 / scene=场景 / prop=道具 / style=风格
    asset_type: Mapped[str] = mapped_column(
        String(20), nullable=False, index=True,
        comment="资产类型：character/scene/prop/style",
    )
    name: Mapped[str] = mapped_column(String(100), nullable=False, comment="资产名称（如角色名、场景名）")
    # 角色外貌/场景描述（一致性约束：生成时注入 prompt 保持一致）
    description: Mapped[str | None] = mapped_column(Text, nullable=True, comment="资产描述（一致性约束）")
    # 参考图 URL（生成时作为 character_ref/style_ref 注入）
    reference_url: Mapped[str | None] = mapped_column(String(500), nullable=True, comment="参考图 URL")
    # 绑定 LoRA ID（可选，一致性引擎加载对应模型）
    lora_id: Mapped[str | None] = mapped_column(String(100), nullable=True, comment="绑定 LoRA ID")
    # IP-Adapter 配置（可选）：{ "model": "...", "weight": 0.8, "image": "..." }
    ip_adapter_config: Mapped[dict | None] = mapped_column(
        JSON, nullable=True, comment="IP-Adapter 配置 JSON",
    )
    # 附加元数据（如角色属性、标签、缩略图等）
    metadata_: Mapped[dict | None] = mapped_column(
        "metadata", JSON, nullable=True, comment="附加元数据 JSON",
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), comment="创建时间",
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), onupdate=func.now(), comment="更新时间",
    )
