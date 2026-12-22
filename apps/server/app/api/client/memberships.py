"""客户端会员接口：查看会员等级、购买会员。"""

from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.database import get_async_db
from app.models.membership import Membership
from app.utils.response import success

router = APIRouter(prefix="/memberships", tags=["客户端-会员"])


@router.get("", summary="获取会员等级列表")
async def list_memberships(db: AsyncSession = Depends(get_async_db)) -> dict:
    """获取所有启用的会员等级列表（按 sort_order 排序）。"""
    result = await db.execute(
        select(Membership)
        .where(Membership.status == "active")
        .order_by(Membership.sort_order, Membership.price)
    )
    memberships = result.scalars().all()
    return success([{
        "id": m.id,
        "name": m.name,
        "description": m.description,
        "price": float(m.price),
        "duration_days": m.duration_days,
        "monthly_credits": m.monthly_credits or 0,
        "features": m.features,
    } for m in memberships])
