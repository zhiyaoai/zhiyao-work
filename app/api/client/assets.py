"""画板资产库管理 API。

路由：
  GET    /api/client/assets                  列出当前用户的资产（支持 type 过滤）
  POST   /api/client/assets                  创建资产
  PATCH  /api/client/assets/{asset_id}       更新资产
  DELETE /api/client/assets/{asset_id}       删除资产
"""

import logging

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.database import get_async_db
from app.models.canvas_asset import CanvasAsset
from app.models.user import User
from app.schemas.canvas_asset import (
    CanvasAssetCreate,
    CanvasAssetOut,
    CanvasAssetUpdate,
)
from app.utils.response import success

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/assets", tags=["客户端-资产库"])

_VALID_TYPES = {"character", "scene", "prop", "style"}


def _to_out(asset: CanvasAsset) -> dict:
    """ORM → 输出 dict（metadata_ 列映射回 metadata 字段名）。"""
    data = CanvasAssetOut.model_validate(asset).model_dump(mode="json")
    return data


@router.get("", summary="列出当前用户的资产")
async def list_assets(
    asset_type: str | None = None,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    stmt = select(CanvasAsset).where(CanvasAsset.user_id == user.id)
    if asset_type and asset_type in _VALID_TYPES:
        stmt = stmt.where(CanvasAsset.asset_type == asset_type)
    stmt = stmt.order_by(CanvasAsset.created_at.desc())
    result = await db.execute(stmt)
    assets = result.scalars().all()
    return success({
        "items": [_to_out(a) for a in assets],
        "total": len(assets),
    })


@router.post("", summary="创建资产")
async def create_asset(
    payload: CanvasAssetCreate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    if payload.asset_type not in _VALID_TYPES:
        raise HTTPException(status_code=400, detail=f"资产类型无效，可选：{', '.join(sorted(_VALID_TYPES))}")

    asset = CanvasAsset(
        user_id=user.id,
        asset_type=payload.asset_type,
        name=payload.name,
        description=payload.description,
        reference_url=payload.reference_url,
        lora_id=payload.lora_id,
        ip_adapter_config=payload.ip_adapter_config,
        metadata_=payload.metadata,
    )
    db.add(asset)
    await db.commit()
    await db.refresh(asset)
    return success(_to_out(asset))


@router.patch("/{asset_id}", summary="更新资产")
async def update_asset(
    asset_id: int,
    payload: CanvasAssetUpdate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    stmt = select(CanvasAsset).where(CanvasAsset.id == asset_id, CanvasAsset.user_id == user.id)
    asset = (await db.execute(stmt)).scalar_one_or_none()
    if not asset:
        raise HTTPException(status_code=404, detail="资产不存在")

    updates = payload.model_dump(exclude_unset=True)
    if "asset_type" in updates and updates["asset_type"] not in _VALID_TYPES:
        raise HTTPException(status_code=400, detail="资产类型无效")
    # metadata 字段映射到 ORM 的 metadata_ 列
    if "metadata" in updates:
        asset.metadata_ = updates.pop("metadata")
    for k, v in updates.items():
        setattr(asset, k, v)

    await db.commit()
    await db.refresh(asset)
    return success(_to_out(asset))


@router.delete("/{asset_id}", summary="删除资产")
async def delete_asset(
    asset_id: int,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    stmt = select(CanvasAsset).where(CanvasAsset.id == asset_id, CanvasAsset.user_id == user.id)
    asset = (await db.execute(stmt)).scalar_one_or_none()
    if not asset:
        raise HTTPException(status_code=404, detail="资产不存在")

    await db.delete(asset)
    await db.commit()
    return success({"id": asset_id})
