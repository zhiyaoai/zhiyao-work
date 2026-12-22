"""会员等级管理 CRUD 接口。"""

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_admin_user
from app.database import get_async_db
from app.models.membership import Membership
from app.models.user import User
from app.schemas.membership import MembershipCreate, MembershipOut, MembershipUpdate
from app.utils.response import success

router = APIRouter(prefix="/memberships", tags=["会员管理"])


@router.get("", summary="会员等级列表")
async def list_memberships(
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """获取所有会员等级。"""
    result = await db.execute(select(Membership).order_by(Membership.sort_order.asc()))
    items = result.scalars().all()
    return success([MembershipOut.model_validate(m).model_dump(mode="json") for m in items])


@router.post("", summary="创建会员等级")
async def create_membership(
    payload: MembershipCreate,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """创建会员等级。"""
    membership = Membership(**payload.model_dump())
    db.add(membership)
    await db.commit()
    await db.refresh(membership)
    return success(MembershipOut.model_validate(membership).model_dump(mode="json"), message="创建成功")


@router.put("/{membership_id}", summary="更新会员等级")
async def update_membership(
    membership_id: int,
    payload: MembershipUpdate,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """更新会员等级。"""
    membership = await db.get(Membership, membership_id)
    if not membership:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="会员等级不存在")
    for key, value in payload.model_dump(exclude_unset=True).items():
        setattr(membership, key, value)
    await db.commit()
    await db.refresh(membership)
    return success(MembershipOut.model_validate(membership).model_dump(mode="json"), message="更新成功")


@router.delete("/{membership_id}", summary="删除会员等级")
async def delete_membership(
    membership_id: int,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """删除会员等级。"""
    membership = await db.get(Membership, membership_id)
    if not membership:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="会员等级不存在")
    await db.delete(membership)
    await db.commit()
    return success(message="删除成功")
