"""客户端-邀请码相关接口。

提供用户邀请码查询和邀请统计查询。
"""

from fastapi import APIRouter, Depends
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.database import get_async_db
from app.models.invite import InviteRelation
from app.models.user import User
from app.utils.invite import encode_invite_code
from app.utils.response import success

router = APIRouter(prefix="/user", tags=["客户端-邀请码"])


@router.get("/invite-code", summary="获取我的邀请码")
async def get_my_invite_code(
    current_user: User = Depends(get_current_user),
) -> dict:
    """获取当前用户的邀请码（基于 user_id 实时生成）。"""
    code = encode_invite_code(current_user.id)
    return success({"code": code, "inviter_user_id": current_user.id})


@router.get("/invite-stats", summary="我的邀请统计")
async def get_my_invite_stats(
    db: AsyncSession = Depends(get_async_db),
    current_user: User = Depends(get_current_user),
) -> dict:
    """获取当前用户的邀请统计信息。"""
    invite_code = encode_invite_code(current_user.id)
    base_stmt = select(InviteRelation).where(InviteRelation.inviter_user_id == current_user.id)

    invited_count = await db.scalar(select(func.count()).select_from(base_stmt.subquery())) or 0
    rewarded_count = await db.scalar(
        select(func.count()).select_from(
            base_stmt.where(InviteRelation.status == "rewarded").subquery()
        )
    ) or 0
    pending_count = await db.scalar(
        select(func.count()).select_from(
            base_stmt.where(InviteRelation.status == "pending").subquery()
        )
    ) or 0
    total_credits = await db.scalar(
        select(func.sum(InviteRelation.credits_granted)).where(
            InviteRelation.inviter_user_id == current_user.id
        )
    ) or 0

    return success({
        "invite_code": invite_code,
        "invited_count": invited_count,
        "rewarded_count": rewarded_count,
        "pending_count": pending_count,
        "total_credits_earned": total_credits,
    })
