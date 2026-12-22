"""模型配置管理接口（管理后台）。

一条记录即一个完整模型配置，包含提供商信息和模型参数。
is_default 为「工作流默认」语义：同 model_type 分组内唯一，
画板节点执行前按类型预填该默认模型。
"""

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_admin_user
from app.database import get_async_db
from app.models.model_config import ModelConfig
from app.models.user import User
from app.schemas.model_config import (
    ModelConfigCreate,
    ModelConfigOut,
    ModelConfigUpdate,
)
from app.services.keypool import keypool
from app.utils.response import success

router = APIRouter(prefix="/models", tags=["模型配置管理"])


@router.get("", summary="模型配置列表")
async def list_configs(
    provider: str | None = None,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """获取模型配置列表，支持按提供商筛选。"""
    stmt = select(ModelConfig)
    if provider:
        stmt = stmt.where(ModelConfig.provider == provider)
    result = await db.execute(stmt.order_by(ModelConfig.id.asc()))
    items = result.scalars().all()
    return success([ModelConfigOut.model_validate(c).model_dump(mode="json") for c in items])


@router.post("", summary="创建模型配置")
async def create_config(
    payload: ModelConfigCreate,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """创建模型配置。"""
    # 若设为工作流默认：取消同类型其他默认（组内唯一）
    if payload.is_default:
        await _unset_default(db, None, payload.model_type)
    if payload.is_system_default:
        await _unset_system_default(db, None)
    config = ModelConfig(**payload.model_dump())
    db.add(config)
    await db.commit()
    await db.refresh(config)
    return success(ModelConfigOut.model_validate(config).model_dump(mode="json"), message="创建成功")


@router.put("/{config_id}", summary="更新模型配置")
async def update_config(
    config_id: int,
    payload: ModelConfigUpdate,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """更新模型配置。"""
    config = await db.get(ModelConfig, config_id)
    if not config:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="模型配置不存在")
    data = payload.model_dump(exclude_unset=True)
    # 若设为工作流默认：取消同类型其他默认（组内唯一；类型变更时按新类型分组）
    if data.get("is_default"):
        mt = data.get("model_type") or config.model_type
        await _unset_default(db, config_id, mt)
    if data.get("is_system_default"):
        await _unset_system_default(db, config_id)
    for key, value in data.items():
        setattr(config, key, value)
    await db.commit()
    await db.refresh(config)
    # 配置变更后使 Key 池缓存失效，下次 acquire 重建（应用新的 api_keys/strategy）
    keypool.invalidate(config_id)
    return success(ModelConfigOut.model_validate(config).model_dump(mode="json"), message="更新成功")


@router.delete("/{config_id}", summary="删除模型配置")
async def delete_config(
    config_id: int,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """删除模型配置。"""
    config = await db.get(ModelConfig, config_id)
    if not config:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="模型配置不存在")
    await db.delete(config)
    await db.commit()
    # 清理 Key 池缓存，释放内存
    keypool.invalidate(config_id)
    return success(message="删除成功")


async def _unset_default(db: AsyncSession, config_id: int | None, model_type: str) -> None:
    """取消同 model_type 分组内其他记录的默认标记（组内唯一）。"""
    stmt = select(ModelConfig).where(
        ModelConfig.is_default.is_(True),
        ModelConfig.model_type == model_type,
    )
    if config_id is not None:
        stmt = stmt.where(ModelConfig.id != config_id)
    result = await db.execute(stmt)
    for c in result.scalars().all():
        c.is_default = False


async def _unset_system_default(db: AsyncSession, exclude_id: int | None) -> None:
    """取消其他记录的系统默认标记（全局唯一，未登录降级配置用）。"""
    stmt = select(ModelConfig).where(ModelConfig.is_system_default.is_(True))
    if exclude_id is not None:
        stmt = stmt.where(ModelConfig.id != exclude_id)
    result = await db.execute(stmt)
    for c in result.scalars().all():
        c.is_system_default = False


@router.get("/keypool-health", summary="全局 Key 池健康总览")
async def keypool_health(
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """聚合所有模型的 Key 池健康状态，供管理后台仪表盘展示。

    返回全局汇总（total/healthy/unhealthy/cooldown/in_flight）+ 每个模型的 Key 明细。
    """
    result = await db.execute(select(ModelConfig).order_by(ModelConfig.id.asc()))
    configs = result.scalars().all()
    models_status: list[dict] = []
    total_keys = healthy = unhealthy = cooldown = in_flight = 0
    for cfg in configs:
        keys = await keypool.status(cfg.id)
        if not keys:
            continue
        for k in keys:
            total_keys += 1
            in_flight += k.get("in_flight", 0)
            s = k.get("status", "healthy")
            if s == "healthy":
                healthy += 1
            elif s == "cooldown":
                cooldown += 1
            else:
                unhealthy += 1
        models_status.append({
            "model_id": cfg.id,
            "model_name": cfg.model_name,
            "name": cfg.name,
            "provider": cfg.provider,
            "protocol": cfg.protocol,
            "model_type": cfg.model_type,
            "keys": keys,
        })
    return success({
        "summary": {
            "total_keys": total_keys,
            "healthy": healthy,
            "unhealthy": unhealthy,
            "cooldown": cooldown,
            "in_flight": in_flight,
            "total_models": len(models_status),
        },
        "models": models_status,
    })


@router.get("/{config_id}/keypool-status", summary="查看模型 Key 池实时状态")
async def keypool_status(
    config_id: int,
    _: User = Depends(get_admin_user),
) -> dict:
    """获取某模型所有 API Key 的实时健康状态（脱敏）。

    供管理后台仪表盘展示：每个 key 的状态/失败数/冷却剩余/in-flight/RPM 用量。
    未配置多 Key 池时返回空列表。
    """
    return success(await keypool.status(config_id))
