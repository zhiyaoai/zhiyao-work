"""仪表盘统计接口。"""

from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_admin_user
from app.database import get_async_db
from app.models.credit import CreditLog
from app.models.payment import PaymentOrder
from app.models.user import User
from app.utils.response import success

router = APIRouter(prefix="/dashboard", tags=["仪表盘"])


@router.get("", summary="仪表盘统计数据")
async def dashboard(
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """获取仪表盘统计数据。

    Returns:
        用户总数、今日新增、订单总数、已支付订单数、总收入等。
    """
    # 用户总数
    total_users = await db.scalar(select(func.count(User.id))) or 0

    # 今日新增用户
    today_start = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
    today_new_users = (
        await db.scalar(select(func.count(User.id)).where(User.created_at >= today_start)) or 0
    )

    # 订单统计
    total_orders = await db.scalar(select(func.count(PaymentOrder.id))) or 0
    paid_orders = (
        await db.scalar(select(func.count(PaymentOrder.id)).where(PaymentOrder.status == "paid")) or 0
    )
    pending_orders = (
        await db.scalar(select(func.count(PaymentOrder.id)).where(PaymentOrder.status == "pending")) or 0
    )

    # 总收入（已支付订单金额合计）
    total_revenue = (
        await db.scalar(
            select(func.coalesce(func.sum(PaymentOrder.amount), 0)).where(
                PaymentOrder.status == "paid"
            )
        )
        or 0
    )

    # 近 7 日每日新增用户数（含今日，共 7 天）
    # 按前端图表期望格式返回：[{date: 'YYYY-MM-DD', count: N}, ...]
    # 补全缺失日期（count=0），保证 7 日连续，便于前端图表直接渲染
    seven_days_ago = datetime.now(timezone.utc) - timedelta(days=6)
    daily_users_result = await db.execute(
        select(
            func.date(User.created_at).label("date"),
            func.count(User.id).label("count"),
        )
        .where(User.created_at >= seven_days_ago)
        .group_by(func.date(User.created_at))
        .order_by(func.date(User.created_at).asc())
    )
    # 以日期字符串为键建立映射，便于补全缺失日
    daily_map = {str(r.date): r.count for r in daily_users_result.all()}
    daily_users_data = []
    for i in range(7):
        day = (datetime.now(timezone.utc) - timedelta(days=6 - i)).date()
        daily_users_data.append({"date": day.isoformat(), "count": daily_map.get(day.isoformat(), 0)})

    return success(
        {
            # 原始字段（向后兼容旧调用方）
            "total_users": total_users,
            "today_new_users": today_new_users,
            "total_orders": total_orders,
            "paid_orders": paid_orders,
            "pending_orders": pending_orders,
            "total_revenue": float(total_revenue),
            "daily_new_users": daily_users_data,
            # 前端期望字段别名（对齐 Zy-code-admin/src/views/dashboard/index.vue）
            "user_count": total_users,
            "new_users_today": today_new_users,
            "order_count": total_orders,
        }
    )


@router.get("/advanced", summary="高级运营指标")
async def dashboard_advanced(
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """获取高级运营指标：DAU/MAU、留存率、ARPU/ARPPU、付费转化、积分消耗趋势。

    指标定义：
    - DAU：当日活跃用户数。User 表无 last_login_at 字段，改用 CreditLog 当日有记录的用户去重
      （充值、消耗、管理员调整均视为活跃）。
    - MAU：当月活跃用户数，同上口径，按当月 CreditLog 去重。
    - 留存率：按注册日队列算，队列 = N 天前注册的用户，留存 = 队列中今日仍活跃的比例。
    - ARPU：总收入 / 总用户数；ARPPU：总收入 / 付费用户数。
    - 付费转化率：付费用户数 / 总用户数。
    - 积分消耗：CreditLog.delta < 0 的绝对值之和。

    全部用 SQL 聚合查询，避免 N+1。
    """
    now = datetime.now(timezone.utc)
    # 当日 0 点（UTC）
    today_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    # 当月 1 号 0 点（UTC）
    month_start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)

    # ============ DAU / MAU ============
    # User 表无 last_login_at，使用 CreditLog 当日/当月去重用户数作为活跃口径
    dau = (
        await db.scalar(
            select(func.count(func.distinct(CreditLog.user_id)))
            .where(CreditLog.created_at >= today_start)
        )
        or 0
    )
    mau = (
        await db.scalar(
            select(func.count(func.distinct(CreditLog.user_id)))
            .where(CreditLog.created_at >= month_start)
        )
        or 0
    )

    # ============ 留存率（按注册日队列算） ============
    async def _retention(days: int) -> float:
        """计算 N 日留存率（百分比）。

        队列：N 天前当日（0:00 - 次日 0:00）注册的用户。
        留存：队列中今日有 CreditLog 记录的用户数 / 队列总人数。
        用子查询 `User.id IN (SELECT user_id FROM credit_logs WHERE created_at >= today_start)`
        一次聚合得到，避免 N+1。
        """
        cohort_start = (now - timedelta(days=days)).replace(
            hour=0, minute=0, second=0, microsecond=0
        )
        cohort_end = cohort_start + timedelta(days=1)
        # 队列大小
        cohort_size = (
            await db.scalar(
                select(func.count(User.id)).where(
                    User.created_at >= cohort_start,
                    User.created_at < cohort_end,
                )
            )
            or 0
        )
        if cohort_size == 0:
            return 0.0
        # 留存用户：队列中今日有 CreditLog 记录的（子查询，避免 N+1）
        retained = (
            await db.scalar(
                select(func.count(func.distinct(User.id))).where(
                    User.created_at >= cohort_start,
                    User.created_at < cohort_end,
                    User.id.in_(
                        select(CreditLog.user_id).where(
                            CreditLog.created_at >= today_start
                        )
                    ),
                )
            )
            or 0
        )
        return round(retained / cohort_size * 100, 2)

    retention_1d = await _retention(1)
    retention_7d = await _retention(7)
    retention_30d = await _retention(30)

    # ============ ARPU / ARPPU / 付费转化率 ============
    # 总收入（已支付订单金额合计）
    total_revenue = (
        await db.scalar(
            select(func.coalesce(func.sum(PaymentOrder.amount), 0)).where(
                PaymentOrder.status == "paid"
            )
        )
        or 0
    )
    # 总用户数
    total_users = await db.scalar(select(func.count(User.id))) or 0
    # 付费用户数（去重）
    paid_users = (
        await db.scalar(
            select(func.count(func.distinct(PaymentOrder.user_id))).where(
                PaymentOrder.status == "paid"
            )
        )
        or 0
    )

    # ARPU：平均每用户收入
    arpu = round(float(total_revenue) / total_users, 2) if total_users else 0.0
    # ARPPU：平均每付费用户收入
    arppu = round(float(total_revenue) / paid_users, 2) if paid_users else 0.0
    # 付费转化率（百分比）
    paid_conversion_rate = (
        round(paid_users / total_users * 100, 2) if total_users else 0.0
    )

    # ============ 积分消耗 ============
    # 当日积分消耗（仅负 delta，取绝对值求和）
    credits_consumed_today = (
        await db.scalar(
            select(func.coalesce(func.sum(func.abs(CreditLog.delta)), 0)).where(
                CreditLog.delta < 0,
                CreditLog.created_at >= today_start,
            )
        )
        or 0
    )

    # 7 日积分消耗趋势 [{date, count}]：补全缺失日期
    seven_days_ago = now - timedelta(days=6)
    daily_credits_result = await db.execute(
        select(
            func.date(CreditLog.created_at).label("date"),
            func.sum(func.abs(CreditLog.delta)).label("count"),
        )
        .where(CreditLog.delta < 0, CreditLog.created_at >= seven_days_ago)
        .group_by(func.date(CreditLog.created_at))
        .order_by(func.date(CreditLog.created_at).asc())
    )
    daily_map = {str(r.date): int(r.count) for r in daily_credits_result.all()}
    credits_consumed_7d = []
    for i in range(7):
        day = (now - timedelta(days=6 - i)).date()
        credits_consumed_7d.append(
            {"date": day.isoformat(), "count": daily_map.get(day.isoformat(), 0)}
        )

    return success(
        {
            "dau": int(dau),
            "mau": int(mau),
            "retention_1d": retention_1d,
            "retention_7d": retention_7d,
            "retention_30d": retention_30d,
            "arpu": float(arpu),
            "arppu": float(arppu),
            "paid_conversion_rate": float(paid_conversion_rate),
            "credits_consumed_today": int(credits_consumed_today),
            "credits_consumed_7d": credits_consumed_7d,
        }
    )
