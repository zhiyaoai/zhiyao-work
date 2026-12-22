"""客户端用户信息接口。"""

from datetime import datetime

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.credits import check_and_grant_monthly_credits
from app.database import get_async_db
from app.models.user import User
from app.schemas.user import UserProfileOut, UserProfileUpdate
from app.utils.response import success

router = APIRouter(prefix="/user", tags=["客户端-用户"])


@router.get("/profile", summary="获取用户信息")
async def get_profile(
    db: AsyncSession = Depends(get_async_db),
    current_user: User = Depends(get_current_user),
) -> dict:
    """获取当前登录用户的个人信息。

    同时触发会员月度积分发放检查（懒触发）。

    P0 修复：返回 is_membership_valid 布尔字段，前端据此区分会员是否过期，
    而非仅依赖 membership_id 是否为空（过期后 membership_id 会被清理）。
    """
    # 懒触发：检查是否需要补发本月积分（会员过期时也会清理状态）
    await check_and_grant_monthly_credits(db, current_user)
    data = UserProfileOut.model_validate(current_user).model_dump(mode="json")
    data["membership_name"] = current_user.membership.name if current_user.membership else None
    # P0 修复：返回会员是否有效（未过期），前端据此区分过期会员
    is_membership_valid = bool(
        current_user.membership_id
        and current_user.membership_expire_at
        and current_user.membership_expire_at > datetime.now()
    )
    data["is_membership_valid"] = is_membership_valid
    return success(data)


@router.put("/profile", summary="更新用户信息")
async def update_profile(
    payload: UserProfileUpdate,
    db: AsyncSession = Depends(get_async_db),
    current_user: User = Depends(get_current_user),
) -> dict:
    """更新当前登录用户的个人信息（头像、手机号）。"""
    data = payload.model_dump(exclude_unset=True)
    for key, value in data.items():
        setattr(current_user, key, value)
    await db.commit()
    await db.refresh(current_user)
    return success(
        UserProfileOut.model_validate(current_user).model_dump(mode="json"),
        message="更新成功",
    )
