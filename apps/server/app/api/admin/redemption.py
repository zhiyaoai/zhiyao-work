"""管理后台-兑换码管理接口。

支持批量生成、列表查询、删除、启用/禁用兑换码。
"""

import secrets
import string
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_admin_user, log_admin_action
from app.database import get_async_db
from app.models.redemption import RedemptionCode
from app.models.user import User
from app.schemas.redemption import (
    RedemptionCodeBatchOut,
    RedemptionCodeCreate,
    RedemptionCodeOut,
)
from app.utils.response import success

router = APIRouter(prefix="/redemption-codes", tags=["管理后台-兑换码管理"])

# 兑换码字符集：大写字母+数字，去除易混淆字符（0/O/I/1/L）
_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
_CODE_LENGTH = 16  # 兑换码固定长度

# 兑换码默认有效期：30 天（运营闭环默认，避免永不过期码长期挂账）
_DEFAULT_EXPIRES_IN_DAYS = 30


def _generate_code() -> str:
    """生成一个随机兑换码（16 位，大写字母+数字，去除易混淆字符）。"""
    return "".join(secrets.choice(_CODE_ALPHABET) for _ in range(_CODE_LENGTH))


@router.get("", summary="兑换码列表")
async def list_redemption_codes(
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    status_filter: str | None = Query(None, alias="status", description="状态筛选"),
    batch_id: str | None = Query(None, description="批次 ID 筛选"),
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """分页获取兑换码列表，支持状态与批次筛选。"""
    stmt = select(RedemptionCode)
    if status_filter:
        stmt = stmt.where(RedemptionCode.status == status_filter)
    if batch_id:
        stmt = stmt.where(RedemptionCode.batch_id == batch_id)

    total = await db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    result = await db.execute(
        stmt.order_by(RedemptionCode.id.desc())
        .offset((page - 1) * page_size).limit(page_size)
    )
    items = result.scalars().all()

    return success({
        "items": [RedemptionCodeOut.model_validate(c).model_dump(mode="json") for c in items],
        "total": total,
        "page": page,
        "page_size": page_size,
        "total_pages": (total + page_size - 1) // page_size if total else 0,
    })


@router.post("", summary="批量生成兑换码")
async def create_redemption_codes(
    payload: RedemptionCodeCreate,
    request: Request,
    db: AsyncSession = Depends(get_async_db),
    current_user: User = Depends(get_admin_user),
) -> dict:
    """批量生成兑换码。

    生成 count 个兑换码，每个兑换 credits 积分，归入同一批次。

    过期时间优先级：
    1. payload.expires_at：显式指定过期时间点
    2. payload.expires_in_days：0=永不过期，>0=生成时刻 + N 天
    3. 均不传：默认 30 天后过期（运营闭环默认有效期）
    """
    # 计算过期时间
    if payload.expires_at is not None:
        expires_at = payload.expires_at
    elif payload.expires_in_days is not None:
        # expires_in_days=0 表示永不过期
        expires_at = None if payload.expires_in_days == 0 else (
            datetime.now(timezone.utc) + timedelta(days=payload.expires_in_days)
        )
    else:
        # 默认 30 天后过期（运营闭环默认，避免永不过期码长期挂账）
        expires_at = datetime.now(timezone.utc) + timedelta(days=_DEFAULT_EXPIRES_IN_DAYS)

    batch_id = datetime.now().strftime("%Y%m%d%H%M%S") + f"_{current_user.id}"
    codes: list[RedemptionCode] = []

    # 生成 count 个不重复的兑换码
    seen = set()
    attempts = 0
    max_attempts = payload.count * 3  # 容错次数
    while len(codes) < payload.count and attempts < max_attempts:
        code = _generate_code()
        if code in seen:
            attempts += 1
            continue
        seen.add(code)
        # 检查数据库是否已存在（极小概率冲突）
        existing = await db.scalar(select(RedemptionCode).where(RedemptionCode.code == code))
        if existing:
            attempts += 1
            continue
        codes.append(RedemptionCode(
            code=code,
            credits=payload.credits,
            batch_id=batch_id,
            remark=payload.remark,
            status="unused",
            created_by=current_user.id,
            expires_at=expires_at,
            max_uses=payload.max_uses,
        ))

    if not codes:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="生成兑换码失败，请重试",
        )

    db.add_all(codes)
    await db.commit()
    for c in codes:
        await db.refresh(c)

    # 审计日志：记录生成兑换码操作（任务 6）
    await log_admin_action(
        db=db,
        admin=current_user,
        action="generate_codes",
        target_type="redemption_code",
        target_id=None,
        before_value=None,
        after_value={
            "batch_id": batch_id,
            "count": len(codes),
            "credits_per_code": payload.credits,
            "max_uses": payload.max_uses,
            "expires_at": expires_at.isoformat() if expires_at else None,
            "remark": payload.remark,
        },
        request=request,
    )

    return success(
        RedemptionCodeBatchOut(
            batch_id=batch_id,
            count=len(codes),
            codes=[RedemptionCodeOut.model_validate(c) for c in codes],
        ).model_dump(mode="json"),
        message=f"成功生成 {len(codes)} 个兑换码",
    )


@router.delete("/{code_id}", summary="删除兑换码")
async def delete_redemption_code(
    code_id: int,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """删除兑换码（仅未用尽或已禁用的可删除）。"""
    code = await db.get(RedemptionCode, code_id)
    if not code:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="兑换码不存在")
    # 已用尽的兑换码（status='used'）不可删除，保留审计记录
    if code.status == "used":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="已用尽的兑换码不可删除",
        )
    await db.delete(code)
    await db.commit()
    return success(message="删除成功")


@router.patch("/{code_id}/status", summary="启用/禁用兑换码")
async def toggle_redemption_code_status(
    code_id: int,
    action: str = Query(..., description="操作: enable/disable"),
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """启用或禁用兑换码。

    - 已用尽的兑换码（status='used'）不可变更状态
    - 部分使用的多用户兑换码可禁用（暂停后续兑换），也可重新启用
    """
    code = await db.get(RedemptionCode, code_id)
    if not code:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="兑换码不存在")
    if code.status == "used":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="已用尽的兑换码不可变更状态",
        )
    if action == "disable":
        code.status = "disabled"
    elif action == "enable":
        # 重新启用：如果已有兑换记录（部分使用），恢复为 unused 状态
        # （unused 表示"可继续兑换"，used_count 仍然保留）
        code.status = "unused"
    else:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="action 必须为 enable 或 disable",
        )
    await db.commit()
    await db.refresh(code)
    return success(RedemptionCodeOut.model_validate(code).model_dump(mode="json"), message="状态更新成功")


@router.get("/stats", summary="兑换码统计")
async def redemption_code_stats(
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """获取兑换码统计信息。"""
    total = await db.scalar(select(func.count()).select_from(RedemptionCode)) or 0
    unused = await db.scalar(
        select(func.count()).select_from(RedemptionCode).where(RedemptionCode.status == "unused")
    ) or 0
    used = await db.scalar(
        select(func.count()).select_from(RedemptionCode).where(RedemptionCode.status == "used")
    ) or 0
    disabled = await db.scalar(
        select(func.count()).select_from(RedemptionCode).where(RedemptionCode.status == "disabled")
    ) or 0
    total_credits = await db.scalar(
        select(func.sum(RedemptionCode.credits)).where(RedemptionCode.status == "unused")
    ) or 0
    # 累计已兑换次数（所有兑换码的 used_count 之和）
    total_redeemed = await db.scalar(
        select(func.sum(RedemptionCode.used_count))
    ) or 0

    return success({
        "total": total,
        "unused": unused,
        "used": used,
        "disabled": disabled,
        "unused_credits": total_credits,
        "total_redeemed": total_redeemed,
    })
