"""支付配置与订单管理接口。"""

import logging

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_admin_user, log_admin_action
from app.database import get_async_db
from app.models.credit import CreditLog, CreditPackage
from app.models.membership import Membership
from app.models.payment import PaymentConfig, PaymentOrder
from app.models.user import User
from app.schemas.payment import (
    PaymentConfigCreate,
    PaymentConfigOut,
    PaymentConfigUpdate,
    PaymentOrderOut,
)
from app.utils.response import success

router = APIRouter(prefix="/payments", tags=["支付管理"])

_logger = logging.getLogger(__name__)


# ---------------- 支付网关退款（占位实现，任务 5）----------------


async def _request_epay_refund(order: PaymentOrder, amount: float) -> dict:
    """调用支付网关退款 API（占位 stub，任务 5）。

    当前为占位实现：仅记录日志并返回成功，不真正调用第三方退款接口。
    接入真实网关时替换此函数实现，按易支付/支付宝/微信的退款协议发起请求，
    并校验返回签名。

    Args:
        order: 待退款的支付订单
        amount: 退款金额（元）

    Returns:
        {"success": bool, "refund_no": str, "message": str}
        success=True 表示退款已受理（实际到账异步）
    """
    # 占位：记录退款请求日志，返回成功
    _logger.info(
        "退款请求（占位）order_no=%s amount=%.2f trade_no=%s",
        order.order_no, amount, order.trade_no,
    )
    return {
        "success": True,
        "refund_no": f"RF{order.order_no}",
        "message": "退款已受理（占位实现，未真正调用网关）",
    }


# ---------------- 支付配置 ----------------


@router.get("/config", summary="支付配置列表")
async def list_payment_configs(
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """获取所有支付配置。"""
    result = await db.execute(select(PaymentConfig).order_by(PaymentConfig.id.asc()))
    items = result.scalars().all()
    return success([PaymentConfigOut.model_validate(c).model_dump(mode="json") for c in items])


@router.post("/config", summary="创建支付配置")
async def create_payment_config(
    payload: PaymentConfigCreate,
    request: Request,
    db: AsyncSession = Depends(get_async_db),
    current_user: User = Depends(get_admin_user),
) -> dict:
    """创建支付配置。"""
    config = PaymentConfig(**payload.model_dump())
    db.add(config)
    await db.commit()
    await db.refresh(config)
    # 审计日志（任务 6）
    await log_admin_action(
        db=db, admin=current_user, action="create_payment_config",
        target_type="payment_config", target_id=config.id,
        before_value=None,
        after_value=PaymentConfigOut.model_validate(config).model_dump(mode="json"),
        request=request,
    )
    return success(PaymentConfigOut.model_validate(config).model_dump(mode="json"), message="创建成功")


@router.put("/config/{config_id}", summary="更新支付配置")
async def update_payment_config(
    config_id: int,
    payload: PaymentConfigUpdate,
    request: Request,
    db: AsyncSession = Depends(get_async_db),
    current_user: User = Depends(get_admin_user),
) -> dict:
    """更新支付配置。"""
    config = await db.get(PaymentConfig, config_id)
    if not config:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="支付配置不存在")
    # 操作前快照（任务 6）
    before = PaymentConfigOut.model_validate(config).model_dump(mode="json")
    for key, value in payload.model_dump(exclude_unset=True).items():
        setattr(config, key, value)
    await db.commit()
    await db.refresh(config)
    # 审计日志：记录修改支付配置（敏感操作）
    await log_admin_action(
        db=db, admin=current_user, action="update_payment_config",
        target_type="payment_config", target_id=config.id,
        before_value=before,
        after_value=PaymentConfigOut.model_validate(config).model_dump(mode="json"),
        request=request,
    )
    return success(PaymentConfigOut.model_validate(config).model_dump(mode="json"), message="更新成功")


@router.delete("/config/{config_id}", summary="删除支付配置")
async def delete_payment_config(
    config_id: int,
    request: Request,
    db: AsyncSession = Depends(get_async_db),
    current_user: User = Depends(get_admin_user),
) -> dict:
    """删除支付配置。"""
    config = await db.get(PaymentConfig, config_id)
    if not config:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="支付配置不存在")
    # 操作前快照（任务 6）
    before = PaymentConfigOut.model_validate(config).model_dump(mode="json")
    await db.delete(config)
    await db.commit()
    # 审计日志：记录删除支付配置（敏感操作）
    await log_admin_action(
        db=db, admin=current_user, action="delete_payment_config",
        target_type="payment_config", target_id=config_id,
        before_value=before, after_value=None,
        request=request,
    )
    return success(message="删除成功")


# ---------------- 订单管理 ----------------


@router.get("/orders", summary="订单列表")
async def list_orders(
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    status_filter: str | None = Query(None, alias="status", description="订单状态筛选"),
    user_id: int | None = Query(None, description="用户 ID 筛选"),
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """分页获取订单列表，支持状态与用户筛选。"""
    stmt = select(PaymentOrder)
    if status_filter:
        stmt = stmt.where(PaymentOrder.status == status_filter)
    if user_id:
        stmt = stmt.where(PaymentOrder.user_id == user_id)

    total = await db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    result = await db.execute(
        stmt.order_by(PaymentOrder.id.desc()).offset((page - 1) * page_size).limit(page_size)
    )
    items = result.scalars().all()
    total_pages = (total + page_size - 1) // page_size if total else 0

    # 序列化订单，附带订单类型与标的名称、用户名
    # PaymentOrder 的 user/membership/package 关系均为 lazy="joined"，查询时已自动 JOIN
    result_items = []
    for o in items:
        item = PaymentOrderOut.model_validate(o).model_dump(mode="json")
        # 订单类型：membership / package
        if o.membership_id:
            item["order_type"] = "membership"
            item["subject_name"] = o.membership.name if o.membership else f"会员#{o.membership_id}"
        elif o.package_id:
            item["order_type"] = "package"
            item["subject_name"] = o.package.name if o.package else f"积分包#{o.package_id}"
        else:
            item["order_type"] = "unknown"
            item["subject_name"] = "-"
        # 用户名
        item["username"] = o.user.username if o.user else f"用户#{o.user_id}"
        result_items.append(item)

    return success(
        {
            "items": result_items,
            "total": total,
            "page": page,
            "page_size": page_size,
            "total_pages": total_pages,
        }
    )


# ---------------- 退款（任务 5）----------------


@router.post("/orders/{order_id}/refund", summary="订单退款")
async def refund_order(
    order_id: int,
    request: Request,
    db: AsyncSession = Depends(get_async_db),
    current_user: User = Depends(get_admin_user),
) -> dict:
    """对已支付订单发起退款（任务 5）。

    流程：
    1. 校验 order.status == 'paid'（仅已支付订单可退款）
    2. 调用支付网关退款 API（当前为 _request_epay_refund 占位实现）
    3. 逆向扣减已发放积分（按订单履约时发放的积分量，可至负数并记 CreditLog）
    4. 清空会员权益（如该订单激活了会员，清 membership_id/expire_at）
    5. 更新 order.status = 'refunded'
    6. 写 AdminAuditLog（任务 6）

    逆向扣减规则：
    - 会员订单：扣减 membership.monthly_credits（履约时发放的首月积分）
    - 积分包订单：扣减 credits + bonus（履约时发放的积分包总额）
    - 会员权益清空：仅当用户当前 membership_id 仍为本订单激活的会员时清空，
      避免误清用户后续升级的会员
    """
    order = await db.get(PaymentOrder, order_id)
    if not order:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="订单不存在")
    if order.status != "paid":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"仅已支付订单可退款，当前状态：{order.status}",
        )

    user = await db.get(User, order.user_id)
    if not user:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="订单关联用户不存在，无法退款",
        )

    # 操作前快照（用于审计）
    before_order = PaymentOrderOut.model_validate(order).model_dump(mode="json")
    before_user = {
        "user_id": user.id,
        "credits": user.credits,
        "membership_id": user.membership_id,
        "membership_expire_at": user.membership_expire_at.isoformat() if user.membership_expire_at else None,
    }

    # 1. 计算需逆向扣减的积分（按订单履约时发放的积分量）
    reverse_credits = 0
    membership_cleared = False
    if order.membership_id:
        # 会员订单：履约时发放的首月积分 = membership.monthly_credits
        membership = await db.get(Membership, order.membership_id)
        if membership:
            reverse_credits = membership.monthly_credits or 0
        # 清空会员权益：仅当用户当前会员仍为本订单激活的会员时清空
        # （用户可能后续升级了会员，此时不应清空其当前会员）
        if user.membership_id == order.membership_id:
            user.membership_id = None
            user.membership_expire_at = None
            membership_cleared = True
    elif order.package_id:
        # 积分包订单：履约时发放的积分 = credits + bonus
        pkg = await db.get(CreditPackage, order.package_id)
        if pkg:
            reverse_credits = (pkg.credits or 0) + (pkg.bonus or 0)

    # 2. 逆向扣减积分（允许至负数，不校验余额，与正向发放对称）
    if reverse_credits > 0:
        # 原子 UPDATE：不校验余额（退款允许透支至负数）
        await db.execute(
            text("UPDATE users SET credits = credits - :amt WHERE id = :uid"),
            {"amt": reverse_credits, "uid": user.id},
        )
        # 查询扣减后的真实余额，同步到 ORM 对象与 CreditLog
        new_balance = await db.scalar(select(User.credits).where(User.id == user.id))
        if new_balance is not None:
            user.credits = new_balance
        # 写 CreditLog：负值扣减，留痕便于审计
        log = CreditLog(
            user_id=user.id,
            delta=-reverse_credits,
            balance_after=new_balance if new_balance is not None else user.credits,
            source="admin_adjust",
            remark=f"退款扣减积分: 订单 {order.order_no}",
            detail={
                "type": "refund_reverse",
                "order_id": order.id,
                "order_no": order.order_no,
                "membership_cleared": membership_cleared,
            },
        )
        db.add(log)
    await db.flush()

    # 3. 调用支付网关退款（占位实现，当前总是成功）
    refund_result = await _request_epay_refund(order, float(order.amount))
    if not refund_result.get("success"):
        # 网关退款失败：回滚本次事务（扣减与状态变更均不生效）
        await db.rollback()
        await log_admin_action(
            db=db, admin=current_user, action="refund",
            target_type="order", target_id=order.id,
            before_value=before_order, after_value=None,
            request=request, result="failure",
            message=f"网关退款失败: {refund_result.get('message', '')}",
        )
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"网关退款失败：{refund_result.get('message', '未知错误')}",
        )

    # 4. 更新订单状态为 refunded
    order.status = "refunded"
    await db.commit()
    await db.refresh(order)
    await db.refresh(user)

    # 5. 审计日志：记录退款操作（敏感操作）
    after_order = PaymentOrderOut.model_validate(order).model_dump(mode="json")
    after_user = {
        "user_id": user.id,
        "credits": user.credits,
        "membership_id": user.membership_id,
        "membership_expire_at": user.membership_expire_at.isoformat() if user.membership_expire_at else None,
    }
    await log_admin_action(
        db=db, admin=current_user, action="refund",
        target_type="order", target_id=order.id,
        before_value={"order": before_order, "user": before_user},
        after_value={
            "order": after_order,
            "user": after_user,
            "reverse_credits": reverse_credits,
            "membership_cleared": membership_cleared,
            "refund_no": refund_result.get("refund_no"),
        },
        request=request,
        message=f"退款订单 {order.order_no}，扣减积分 {reverse_credits}，会员清空 {membership_cleared}",
    )

    return success(
        {
            "order_id": order.id,
            "order_no": order.order_no,
            "status": order.status,
            "refund_no": refund_result.get("refund_no"),
            "reverse_credits": reverse_credits,
            "membership_cleared": membership_cleared,
            "user_credits_after": user.credits,
        },
        message="退款成功",
    )
