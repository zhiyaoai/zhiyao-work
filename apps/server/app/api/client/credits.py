"""客户端积分接口。

提供积分余额查询、消耗记录、积分包列表、购买积分包等功能。
"""

import time
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import func, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.credits import check_and_grant_monthly_credits, get_user_stats, recharge_credits
from app.database import get_async_db
from app.models.credit import CreditLog, CreditPackage
from app.models.redemption import RedemptionCode, RedemptionCodeUse
from app.models.user import User
from app.schemas.credit import (
    CreditBalanceOut,
    CreditLogOut,
    CreditPackageOut,
    RechargeRequest,
)
from app.schemas.redemption import RedeemRequest
from app.utils.response import success

router = APIRouter(prefix="/credits", tags=["客户端-积分"])

# P0 修复：兑换码尝试频率限制（单用户每分钟最多 5 次）
# 使用内存滑动窗口，适用于单实例部署；多实例可改为 Redis
_REDEEM_WINDOW_SECONDS = 60.0
_REDEEM_MAX_ATTEMPTS = 5
_redeem_attempts: dict[int, list[float]] = {}


def _check_redeem_rate_limit(user_id: int) -> bool:
    """检查用户兑换码尝试频率（每分钟最多 5 次）。

    返回 True 表示允许尝试，False 表示触发限流。
    """
    now = time.time()
    attempts = _redeem_attempts.get(user_id, [])
    # 清理过期记录（滑动窗口）
    attempts = [t for t in attempts if now - t < _REDEEM_WINDOW_SECONDS]
    if len(attempts) >= _REDEEM_MAX_ATTEMPTS:
        _redeem_attempts[user_id] = attempts
        return False
    attempts.append(now)
    _redeem_attempts[user_id] = attempts
    return True


@router.get("/balance", summary="查询积分余额")
async def get_balance(
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """获取当前用户积分余额与累计统计。

    同时触发会员月度积分发放检查（懒触发）。
    """
    # 懒触发：检查是否需要补发本月积分
    await check_and_grant_monthly_credits(db, user)
    stats = await get_user_stats(db, user.id)
    data = CreditBalanceOut(
        credits=user.credits or 0,
        total_consumed=stats["total_consumed"],
        total_recharged=stats["total_recharged"],
    ).model_dump(mode="json")
    return success(data)


@router.get("/logs", summary="积分变动记录")
async def list_logs(
    page: int = 1,
    page_size: int = 20,
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """获取当前用户的积分变动记录（分页）。"""
    page = max(1, page)
    page_size = min(50, max(1, page_size))
    offset = (page - 1) * page_size

    total = await db.scalar(
        select(func.count(CreditLog.id)).where(CreditLog.user_id == user.id)
    ) or 0
    result = await db.execute(
        select(CreditLog)
        .where(CreditLog.user_id == user.id)
        .order_by(CreditLog.created_at.desc())
        .offset(offset)
        .limit(page_size)
    )
    logs = result.scalars().all()

    return success({
        "list": [CreditLogOut.model_validate(l).model_dump(mode="json") for l in logs],
        "total": total,
        "page": page,
        "page_size": page_size,
    })


@router.get("/packages", summary="积分包列表")
async def list_packages(
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """获取可购买的积分包列表。"""
    result = await db.execute(
        select(CreditPackage)
        .where(CreditPackage.status == "active")
        .order_by(CreditPackage.sort_order.asc(), CreditPackage.price.asc())
    )
    packages = result.scalars().all()
    return success([CreditPackageOut.model_validate(p).model_dump(mode="json") for p in packages])


@router.post("/recharge", summary="购买积分包（已下线）")
async def recharge(
    payload: RechargeRequest,
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """购买积分包充值接口（已下线）。

    P0 修复：该接口原直接调用 recharge_credits 发放积分，绕过支付流程，
    存在资金安全漏洞。现已下线，请通过 /api/client/payments/orders 创建支付订单购买积分包。

    返回 410 Gone 表示资源已永久移除。
    """
    raise HTTPException(
        status_code=status.HTTP_410_GONE,
        detail="该充值接口已下线，请通过购买积分包下单支付（/api/client/payments/orders）",
    )


@router.get("/warning", summary="积分余额预警")
async def get_credits_warning(
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """查询积分余额预警状态。

    返回低余额标记、阈值、当前余额与按 10 积分/次估算的可对话次数。
    前端可据此在低余额时展示 banner 提示用户充值/签到。
    """
    # 低余额阈值：50 积分（约 5 次对话的余量，触达后引导用户充值）
    _LOW_BALANCE_THRESHOLD = 50
    # 单次对话预估消耗积分（用于估算可对话次数，仅用于展示）
    _CREDITS_PER_CHAT = 10

    current_balance = user.credits or 0
    # 估算可对话次数：向下取整，避免高估
    estimated_chats = max(0, current_balance // _CREDITS_PER_CHAT)

    return success({
        "low_balance": current_balance < _LOW_BALANCE_THRESHOLD,
        "threshold": _LOW_BALANCE_THRESHOLD,
        "current_balance": current_balance,
        "estimated_chats": estimated_chats,
        "credits_per_chat": _CREDITS_PER_CHAT,
    })


@router.post("/redeem", summary="兑换码兑换积分")
async def redeem_code(
    payload: RedeemRequest,
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """使用兑换码兑换积分。

    支持多用户兑换：
    - max_uses=1：一次性兑换码，兑换后 status 变为 used
    - max_uses>1：多用户兑换码，不同用户各可兑换一次，used_count 达到 max_uses 后标记 used
    - RedemptionCodeUse 表 (code_id, user_id) 唯一约束防止同一用户重复兑换

    安全保障：
    - 原子递增：UPDATE ... WHERE used_count < max_uses 防止并发超额兑换
    - 频率限制：单用户每分钟最多 5 次尝试
    - 过期校验：expires_at 已过期则拒绝
    """
    # 频率限制：每分钟最多 5 次尝试
    if not _check_redeem_rate_limit(user.id):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="兑换尝试过于频繁，请稍后再试（每分钟最多 5 次）",
        )

    code_str = payload.code.strip().upper()
    # 查找兑换码（不区分大小写）
    code = await db.scalar(
        select(RedemptionCode).where(
            (RedemptionCode.code == code_str) | (RedemptionCode.code == payload.code.strip())
        )
    )
    if not code:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="兑换码不存在")

    if code.status == "disabled":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="兑换码已被禁用")
    if code.status == "used":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="兑换码已被用尽")

    # 过期校验：expires_at 非 NULL 且已过期则拒绝
    if code.expires_at and code.expires_at < datetime.now():
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="兑换码已过期")

    # 重复兑换校验：同一用户不可重复兑换同一兑换码
    existing_use = await db.scalar(
        select(RedemptionCodeUse).where(
            RedemptionCodeUse.code_id == code.id,
            RedemptionCodeUse.user_id == user.id,
        )
    )
    if existing_use:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="您已兑换过此兑换码")

    # 原子递增：UPDATE ... WHERE used_count < max_uses 防止并发超额兑换
    # 同时在 used_count + 1 >= max_uses 时将 status 置为 used（用尽）
    result = await db.execute(
        text(
            "UPDATE redemption_codes "
            "SET used_count = used_count + 1, used_by = :uid, used_at = NOW(), "
            "    status = CASE WHEN used_count + 1 >= max_uses THEN 'used' ELSE status END "
            "WHERE id = :cid AND used_count < max_uses AND status != 'disabled'"
        ),
        {"uid": user.id, "cid": code.id},
    )
    if result.rowcount == 0:
        # 并发场景：兑换码已被用尽或被禁用
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="兑换码已被用尽",
        )

    # 插入兑换明细记录（唯一约束兜底防并发重复兑换）
    try:
        db.add(RedemptionCodeUse(
            code_id=code.id,
            user_id=user.id,
            credits_granted=code.credits,
        ))
        await db.flush()
    except IntegrityError:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="您已兑换过此兑换码",
        )

    # 核销成功后发放积分（recharge_credits 内部会 commit，同时提交 UPDATE + INSERT）
    log = await recharge_credits(
        db=db,
        user=user,
        credits=code.credits,
        source="package",
        remark=f"兑换码充值: {code.code}",
        detail={"redemption_code_id": code.id, "code": code.code},
    )

    return success({
        "credits": user.credits,
        "granted": code.credits,
        "code_id": code.id,
    }, message=f"兑换成功，获得 {code.credits} 积分")
