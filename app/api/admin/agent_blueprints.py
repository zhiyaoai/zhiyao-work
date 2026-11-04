"""默认智能体蓝本管理接口（管理后台）。

admin 维护 agent_blueprints 表：注册时给新用户发放哪些默认智能体及其默认模板。
- 蓝本修改只影响之后的注册用户；已发放用户手里的副本归用户所有，不回收不改写
- 老用户兜底：GET /admin/agent-defaults/reseed?user_id=N 可给指定用户重跑幂等发放
  （按 agent name / 模板 name+category 判重，已有同名不重复创建）
"""

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_admin_user
from app.core.agent_seed import ensure_default_agents
from app.database import get_async_db
from app.models.agent_blueprint import AgentBlueprint
from app.models.user import User
from app.schemas.agent import AgentBlueprintCreate, AgentBlueprintOut, AgentBlueprintUpdate
from app.utils.response import success

router = APIRouter(prefix="/agent-defaults", tags=["默认智能体蓝本"])


@router.get("", summary="蓝本列表（全部，含停用）")
async def list_blueprints(
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    result = await db.execute(
        select(AgentBlueprint).order_by(AgentBlueprint.sort_order.asc(), AgentBlueprint.id.asc())
    )
    items = [AgentBlueprintOut.model_validate(b).model_dump(mode="json") for b in result.scalars().all()]
    return success({"items": items, "total": len(items)})


@router.post("", summary="创建蓝本")
async def create_blueprint(
    payload: AgentBlueprintCreate,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    dup = await db.scalar(select(AgentBlueprint).where(AgentBlueprint.slug == payload.slug))
    if dup:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, detail=f"蓝本 slug 已存在: {payload.slug}")
    bp = AgentBlueprint(**payload.model_dump())
    db.add(bp)
    await db.commit()
    await db.refresh(bp)
    return success(AgentBlueprintOut.model_validate(bp).model_dump(mode="json"), message="创建成功")


@router.put("/{bp_id}", summary="更新蓝本")
async def update_blueprint(
    bp_id: int,
    payload: AgentBlueprintUpdate,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    bp = await db.get(AgentBlueprint, bp_id)
    if not bp:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="蓝本不存在")
    data = payload.model_dump(exclude_unset=True)
    if "slug" in data and data["slug"] != bp.slug:
        dup = await db.scalar(select(AgentBlueprint).where(AgentBlueprint.slug == data["slug"]))
        if dup:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, detail=f"蓝本 slug 已存在: {data['slug']}")
    for k, v in data.items():
        setattr(bp, k, v)
    await db.commit()
    await db.refresh(bp)
    return success(AgentBlueprintOut.model_validate(bp).model_dump(mode="json"), message="更新成功")


@router.delete("/{bp_id}", summary="删除蓝本")
async def delete_blueprint(
    bp_id: int,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    bp = await db.get(AgentBlueprint, bp_id)
    if not bp:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="蓝本不存在")
    await db.delete(bp)
    await db.commit()
    return success(message="删除成功")


@router.post("/reseed", summary="给指定用户重跑默认智能体发放（幂等补发）")
async def reseed_user(
    user_id: int,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """手动给用户补发默认智能体（新蓝本上线后对存量用户生效的入口）。

    先重置 default_agents_seeded 再跑幂等发放——已存在的同名 agent/模板自动跳过，
    只补新增的。admin 用户管理抽屉的「补发默认智能体」按钮调用此接口。
    """
    user = await db.get(User, user_id)
    if not user:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="目标用户不存在")
    user.default_agents_seeded = False
    granted_agents, granted_tpls = await ensure_default_agents(db, user)
    await db.commit()
    return success(
        {"granted": granted_agents, "granted_templates": granted_tpls},
        message=(
            f"补发完成：{granted_agents} 个智能体、{granted_tpls} 个模板"
            if (granted_agents or granted_tpls)
            else "无新增（已齐或无启用蓝本）"
        ),
    )
