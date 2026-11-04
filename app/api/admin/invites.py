"""管理后台-邀请关系查询接口。

提供邀请关系列表查询，供运营审计用。
"""

from fastapi import APIRouter, Depends, Query
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_admin_user
from app.database import get_async_db
from app.models.invite import InviteRelation
from app.models.user import User
from app.utils.response import success

router = APIRouter(prefix="/invites", tags=["管理后台-邀请关系"])


@router.get("", summary="邀请关系列表")
async def list_invite_relations(
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    inviter_user_id: int | None = Query(None, description="邀请人 ID 筛选"),
    status_filter: str | None = Query(None, alias="status", description="状态筛选"),
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """分页获取邀请关系列表。"""
    stmt = select(InviteRelation)
    if inviter_user_id:
        stmt = stmt.where(InviteRelation.inviter_user_id == inviter_user_id)
    if status_filter:
        stmt = stmt.where(InviteRelation.status == status_filter)

    total = await db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    result = await db.execute(
        stmt.order_by(InviteRelation.id.desc())
        .offset((page - 1) * page_size).limit(page_size)
    )
    items = result.scalars().all()

    # 查询关联用户名
    inviter_ids = {r.inviter_user_id for r in items}
    invited_ids = {r.invited_user_id for r in items}
    user_ids = inviter_ids | invited_ids
    users_map: dict[int, str] = {}
    if user_ids:
        users_result = await db.execute(select(User).where(User.id.in_(user_ids)))
        for u in users_result.scalars().all():
            users_map[u.id] = u.username

    return success({
        "items": [
            {
                "id": r.id,
                "inviter_user_id": r.inviter_user_id,
                "inviter_username": users_map.get(r.inviter_user_id, f"用户#{r.inviter_user_id}"),
                "invited_user_id": r.invited_user_id,
                "invited_username": users_map.get(r.invited_user_id, f"用户#{r.invited_user_id}"),
                "invite_code": r.invite_code,
                "status": r.status,
                "credits_granted": r.credits_granted,
                "created_at": r.created_at.isoformat() if r.created_at else None,
                "rewarded_at": r.rewarded_at.isoformat() if r.rewarded_at else None,
            }
            for r in items
        ],
        "total": total,
        "page": page,
        "page_size": page_size,
        "total_pages": (total + page_size - 1) // page_size if total else 0,
    })


@router.get("/stats", summary="邀请统计")
async def invite_stats(
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """获取邀请统计信息。"""
    total = await db.scalar(select(func.count()).select_from(InviteRelation)) or 0
    rewarded = await db.scalar(
        select(func.count()).select_from(InviteRelation).where(InviteRelation.status == "rewarded")
    ) or 0
    pending = await db.scalar(
        select(func.count()).select_from(InviteRelation).where(InviteRelation.status == "pending")
    ) or 0
    total_credits = await db.scalar(
        select(func.sum(InviteRelation.credits_granted))
    ) or 0

    return success({
        "total_relations": total,
        "rewarded": rewarded,
        "pending": pending,
        "total_credits_granted": total_credits,
    })
