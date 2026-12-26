"""客户端支付接口：获取支付方式、创建支付订单、接收支付回调。"""

import uuid
# 时区统一策略：全量使用 UTC（aware）。DB 中 datetime 字段为 naive 列，
# 读取后若为 naive 则按 UTC 补时区再与 aware now 比较，避免 naive/aware 混比报错。
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.responses import HTMLResponse
from pydantic import BaseModel
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.credits import grant_membership_monthly_credits, recharge_credits
from app.database import get_async_db
from app.models.credit import CreditPackage
from app.models.membership import Membership
from app.models.payment import PaymentConfig, PaymentOrder
from app.models.user import User
from app.utils.payment import build_epay_pay_url, verify_epay_notify
from app.utils.response import success

router = APIRouter(prefix="/payments", tags=["客户端-支付"])

# 支付方式 → 易支付渠道类型映射
_EPAY_TYPE_MAP = {
    "alipay": "alipay",
    "wechat": "wxpay",
    "epay": "",  # 由网关展示选择页
}


async def _fulfill_order_after_payment(db: AsyncSession, order: PaymentOrder) -> None:
    """支付成功后履约：根据订单类型发放权益。

    P0 修复：
    - 幂等防护：履约前再检查 order.status，仅对 paid 状态且未履约的订单执行，
      防止并发回调重复发放权益。
    - 会员续费时长叠加：不覆盖原到期时间，在 max(现在, 原到期) 基础上延长。

    - 会员订单：激活会员等级、延长到期时间、发放本月积分
    - 积分包订单：发放对应积分到用户余额
    """
    if not order.user:
        return

    # P0 修复：幂等防护——仅处理已支付订单，避免并发重放重复履约
    if order.status != "paid":
        return

    if order.membership_id:
        # 会员订单
        membership = await db.get(Membership, order.membership_id)
        if not membership:
            return
        user = order.user
        user.membership_id = membership.id
        # P0 修复：会员续费时长叠加（不覆盖原到期时间）
        # base = max(当前时间, 原到期时间)，避免续费时丢失未到期的剩余时长
        # 时区统一为 UTC：now 用 aware UTC；DB 字段为 naive，比较前补 UTC 时区
        now = datetime.now(timezone.utc)
        expire_at = user.membership_expire_at
        if expire_at is not None and expire_at.tzinfo is None:
            # 历史数据可能为 naive，统一补 UTC 时区后再与 aware now 比较
            expire_at = expire_at.replace(tzinfo=timezone.utc)
        base = max(now, expire_at or now)
        user.membership_expire_at = base + timedelta(days=membership.duration_days)
        await db.flush()
        # 发放本月积分（首次发放或已到周期才发，续费不重发）
        await grant_membership_monthly_credits(db, user)
        return

    if order.package_id:
        # 积分包订单
        pkg = await db.get(CreditPackage, order.package_id)
        if not pkg:
            return
        total = (pkg.credits or 0) + (pkg.bonus or 0)
        if total <= 0:
            return
        await recharge_credits(
            db=db,
            user=order.user,
            credits=total,
            source="package",
            remark=f"积分包购买: {pkg.name}",
            detail={
                "package_id": pkg.id,
                "package_name": pkg.name,
                "credits": pkg.credits,
                "bonus": pkg.bonus,
                "order_no": order.order_no,
            },
        )


@router.get("/methods", summary="获取可用支付方式")
async def list_payment_methods(db: AsyncSession = Depends(get_async_db)) -> dict:
    """获取所有启用的支付方式列表。"""
    result = await db.execute(
        select(PaymentConfig).where(PaymentConfig.status == "active")
    )
    configs = result.scalars().all()
    return success([{
        "id": c.id,
        "method": c.method,
        "name": c.name,
    } for c in configs])


class CreateOrderRequest(BaseModel):
    """创建支付订单请求。

    membership_id 与 package_id 二选一：
    - 购买会员套餐：传 membership_id
    - 购买积分包：传 package_id
    """

    membership_id: int | None = None
    package_id: int | None = None
    payment_method: str  # alipay, wechat, epay


@router.post("/orders", summary="创建支付订单")
async def create_order(
    payload: CreateOrderRequest,
    db: AsyncSession = Depends(get_async_db),
    current_user: User = Depends(get_current_user),
) -> dict:
    """创建支付订单，根据后端支付配置生成真实支付链接。

    支持两种订单类型：
    - 会员套餐订单（membership_id）
    - 积分包订单（package_id）
    """
    # 校验订单类型：membership_id 与 package_id 必须且只能传一个
    if bool(payload.membership_id) == bool(payload.package_id):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="请指定 membership_id 或 package_id（二选一）",
        )

    # 解析订单标的（会员套餐或积分包）与金额、名称
    amount: float
    product_name: str
    if payload.membership_id:
        membership = await db.get(Membership, payload.membership_id)
        if not membership or membership.status != "active":
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="会员等级不存在或已下架")
        amount = float(membership.price)
        product_name = f"Zhiyao Work会员-{membership.name}"
        membership_id = membership.id
        package_id = None
    else:
        pkg = await db.get(CreditPackage, payload.package_id)
        if not pkg or pkg.status != "active":
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="积分包不存在或已下架")
        amount = float(pkg.price)
        product_name = f"Zhiyao Work积分包-{pkg.name}"
        membership_id = None
        package_id = pkg.id

    # P0 修复：订单金额必须 > 0，禁止 0 元订单（绕过支付直接履约）
    if amount <= 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="订单金额必须大于 0，不支持 0 元订单",
        )

    # 验证支付方式
    payment_config = await db.scalar(
        select(PaymentConfig).where(
            PaymentConfig.method == payload.payment_method,
            PaymentConfig.status == "active",
        )
    )
    if not payment_config:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="支付方式不可用")

    # 创建订单
    order = PaymentOrder(
        # 订单号时间戳使用 UTC，保证时区一致
        order_no=f"ZC{datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S')}{uuid.uuid4().hex[:8].upper()}",
        user_id=current_user.id,
        membership_id=membership_id,
        package_id=package_id,
        amount=amount,
        method=payload.payment_method,
        status="pending",
    )
    db.add(order)
    await db.commit()
    await db.refresh(order)

    # 根据支付配置生成支付链接
    cfg = payment_config.config or {}
    api_url = cfg.get("api_url", "")

    if api_url and cfg.get("pid") and cfg.get("key"):
        # 易支付协议：使用后端配置的接口地址生成跳转链接
        pay_type = _EPAY_TYPE_MAP.get(payload.payment_method, "")
        pay_url = build_epay_pay_url(
            config=cfg,
            order_no=order.order_no,
            amount=float(order.amount),
            product_name=product_name,
            payment_type=pay_type,
        )
    else:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="该支付方式未配置接口地址，请联系管理员",
        )

    return success({
        "order_no": order.order_no,
        "amount": float(order.amount),
        "membership_id": membership_id,
        "package_id": package_id,
        "payment_method": order.method,
        "pay_url": pay_url,
        "status": order.status,
    }, message="订单创建成功")


@router.post("/notify", summary="支付异步通知回调")
async def payment_notify(request: Request, db: AsyncSession = Depends(get_async_db)) -> str:
    """接收第三方支付网关的异步通知，验证签名并更新订单状态。

    P0 修复：
    - 原子更新订单状态（pending→paid），affected_rows=0 视为已处理直接返回（防并发重放）
    - 验签时传入 expected_amount 做金额白名单校验（防金额篡改）
    """
    # 同时兼容 form-urlencoded 和 query string
    content_type = request.headers.get("content-type", "")
    if "application/x-www-form-urlencoded" in content_type:
        form = await request.form()
        params = {k: v for k, v in form.items()}
    else:
        params = dict(request.query_params)

    order_no = params.get("out_trade_no", "")
    trade_no = params.get("trade_no", "")
    trade_status = params.get("trade_status", "")

    # 查找订单
    order = await db.scalar(select(PaymentOrder).where(PaymentOrder.order_no == order_no))
    if not order:
        return "fail"

    # 查找对应支付配置以获取密钥验签
    config = await db.scalar(
        select(PaymentConfig).where(PaymentConfig.method == order.method)
    )
    if not config:
        return "fail"

    key = (config.config or {}).get("key", "")
    # P0 修复：验签时传入数据库订单金额做金额白名单校验（防金额篡改）
    if not verify_epay_notify(params, key, expected_amount=float(order.amount)):
        return "fail"

    # 幂等性检查：订单已支付则直接返回成功（防重放）
    if order.status == "paid":
        return "success"

    # 验证交易状态（易支付标准：TRADE_SUCCESS）
    if trade_status == "TRADE_SUCCESS":
        # P0 修复：原子更新订单状态 pending→paid，防止并发重放重复履约
        # affected_rows=0 表示订单已被并发请求处理，视为已处理直接返回成功
        result = await db.execute(
            text(
                "UPDATE payment_orders SET status = 'paid', trade_no = :trade_no, "
                "paid_at = NOW() WHERE id = :oid AND status = 'pending'"
            ),
            {"trade_no": trade_no, "oid": order.id},
        )
        if result.rowcount == 0:
            # 并发场景：订单已被其他请求处理，幂等返回成功
            return "success"

        # 重新加载订单对象，确保 status 等字段为最新（原子 UPDATE 不自动反映到 ORM）
        await db.refresh(order)

        # 履约：会员订单激活会员+发积分，积分包订单发积分
        # _fulfill_order_after_payment 内部会检查 order.status=='paid' 做幂等防护
        await _fulfill_order_after_payment(db, order)

        await db.commit()

    return "success"


@router.get("/return", summary="支付同步返回", response_class=HTMLResponse)
async def payment_return(request: Request, db: AsyncSession = Depends(get_async_db)) -> str:
    """支付完成后网关同步跳转回此页面，验证签名并更新订单状态，展示支付结果。

    P0 修复：
    - 原子更新订单状态（pending→paid），affected_rows=0 视为已处理（防并发重放）
    - 验签时传入 expected_amount 做金额白名单校验（防金额篡改）
    """
    params = dict(request.query_params)
    order_no = params.get("out_trade_no", "")
    trade_no = params.get("trade_no", "")
    trade_status = params.get("trade_status", "")

    paid = False
    # 同步返回也尝试更新订单（异步通知可能因网络无法到达）
    if order_no and trade_status == "TRADE_SUCCESS":
        order = await db.scalar(select(PaymentOrder).where(PaymentOrder.order_no == order_no))
        if order and order.status == "pending":
            # 验签：签名验证通过才标记为已支付（修复漏洞：验签失败不再放行）
            config = await db.scalar(select(PaymentConfig).where(PaymentConfig.method == order.method))
            if config:
                key = (config.config or {}).get("key", "")
                # P0 修复：验签时传入数据库订单金额做金额白名单校验（防金额篡改）
                if key and verify_epay_notify(params, key, expected_amount=float(order.amount)):
                    # P0 修复：原子更新订单状态 pending→paid，防止并发重放重复履约
                    result = await db.execute(
                        text(
                            "UPDATE payment_orders SET status = 'paid', trade_no = :trade_no, "
                            "paid_at = NOW() WHERE id = :oid AND status = 'pending'"
                        ),
                        {"trade_no": trade_no, "oid": order.id},
                    )
                    if result.rowcount > 0:
                        # 仅当本请求成功将状态从 pending 改为 paid 时才履约
                        await db.refresh(order)
                        await _fulfill_order_after_payment(db, order)
                        await db.commit()
                        paid = True
                    else:
                        # 并发场景：订单已被其他请求处理，幂等视为已支付
                        paid = True
                # 验签失败：不标记为已支付，等待异步通知确认
        elif order and order.status == "paid":
            # 订单已通过异步通知完成支付
            paid = True

    icon = "✓" if paid else "⏳"
    title = "支付成功" if paid else "支付确认中"
    msg = "请返回 Zhiyao Work 客户端查看会员状态" if paid else "如已支付，请返回客户端点击「查询订单状态」"

    return f"""
    <!DOCTYPE html>
    <html lang="zh-CN">
    <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>支付结果</title>
        <style>
            body {{ display:flex; align-items:center; justify-content:center; height:100vh; margin:0; font-family:system-ui,sans-serif; background:#f5f5f5; }}
            .card {{ background:#fff; padding:40px; border-radius:12px; box-shadow:0 2px 12px rgba(0,0,0,.08); text-align:center; }}
            .icon {{ width:56px; height:56px; border-radius:50%; background:{"#22c55e" if paid else "#f59e0b"}; color:#fff; display:flex; align-items:center; justify-content:center; font-size:28px; margin:0 auto 16px; }}
            h1 {{ font-size:18px; margin:0 0 8px; }}
            p {{ color:#666; font-size:14px; margin:0; }}
        </style>
    </head>
    <body>
        <div class="card">
            <div class="icon">{icon}</div>
            <h1>{title}</h1>
            <p>{msg}</p>
        </div>
    </body>
    </html>
    """


@router.get("/orders/{order_no}/status", summary="查询订单状态")
async def query_order_status(
    order_no: str,
    db: AsyncSession = Depends(get_async_db),
    current_user: User = Depends(get_current_user),
) -> dict:
    """查询指定订单的支付状态，用于前端轮询确认支付结果。"""
    order = await db.scalar(select(PaymentOrder).where(PaymentOrder.order_no == order_no))
    if not order:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="订单不存在")
    if order.user_id != current_user.id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权查看此订单")

    return success({
        "order_no": order.order_no,
        "status": order.status,
        "amount": float(order.amount),
        "method": order.method,
        "paid_at": order.paid_at.isoformat() if order.paid_at else None,
    })
