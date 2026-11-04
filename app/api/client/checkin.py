"""客户端签到接口。

提供每日签到功能，递增奖励鼓励用户每日活跃：
- 第 1 天 5 积分，逐日递增，第 7 天 30 积分，7 天一循环
- 连续签到满 7 天（每 7 天的最后一次）额外奖励 50 积分
- 同一天重复签到返回 409"今日已签到"
- 中断（昨日未签）则重置为第 1 天

积分发放复用 recharge_credits(user, amount, source='signup_bonus')，
避免新增 CreditLog.source 枚举值（任务约束）。
"""

from datetime import date, timedelta

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.credits import recharge_credits
from app.database import get_async_db
from app.models.checkin import CheckinRecord
from app.models.user import User
from app.utils.response import success

router = APIRouter(prefix="/checkin", tags=["客户端-签到"])

# 7 天循环奖励表：第 1 天 5 积分 → 第 7 天 30 积分，逐日递增
# 7 天为一个完整循环，第 8 天回到第 1 天档位
_DAY_REWARDS = [5, 8, 12, 15, 18, 22, 30]

# 连续签到满 7 天（即第 7 天签到时）额外奖励 50 积分
_SEVEN_DAY_BONUS = 50


@router.post("", summary="每日签到")
async def daily_checkin(
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """每日签到：发放递增积分奖励。

    - 同一天重复签到返回 409"今日已签到"
    - 连续签到中断（昨日未签）则重置为第 1 天
    - 第 7 天额外发放 50 积分（连续签到奖励）

    积分发放复用 recharge_credits(user, amount, source='signup_bonus')，
    通过 detail 标记来源为签到，便于事后审计与统计。
    """
    today = date.today()
    yesterday = today - timedelta(days=1)

    # 1) 同一天重复签到检查（唯一索引也会兜底，但提前检查可给出清晰错误）
    existing_today = await db.scalar(
        select(CheckinRecord).where(
            CheckinRecord.user_id == user.id,
            CheckinRecord.checkin_date == today,
        )
    )
    if existing_today:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="今日已签到",
        )

    # 2) 推算连续签到天数：昨日有记录则 +1，否则重置为第 1 天
    yesterday_record = await db.scalar(
        select(CheckinRecord).where(
            CheckinRecord.user_id == user.id,
            CheckinRecord.checkin_date == yesterday,
        )
    )
    if yesterday_record:
        consecutive_days = yesterday_record.consecutive_days + 1
    else:
        consecutive_days = 1

    # 3) 计算今日基础奖励（7 天循环：取模映射到 0..6）
    #    consecutive_days 从 1 开始计数，索引取 (consecutive_days - 1) % 7
    day_index = (consecutive_days - 1) % len(_DAY_REWARDS)
    base_reward = _DAY_REWARDS[day_index]

    # 4) 满 7 天的额外奖励：每 7 天的最后一天（即 consecutive_days 是 7 的倍数）发放
    bonus_reward = _SEVEN_DAY_BONUS if consecutive_days % 7 == 0 else 0
    total_reward = base_reward + bonus_reward

    # 5) 写入签到记录（先写记录，便于失败时回滚不发积分）
    record = CheckinRecord(
        user_id=user.id,
        checkin_date=today,
        consecutive_days=consecutive_days,
        credits_granted=total_reward,
    )
    db.add(record)
    await db.flush()

    # 6) 发放积分：复用 signup_bonus 来源（白名单内，无需新增枚举值）
    #    detail 标记来源为签到 + 连续天数，便于审计与统计
    log = await recharge_credits(
        db=db,
        user=user,
        credits=total_reward,
        source="signup_bonus",
        remark=f"每日签到奖励: 连续第 {consecutive_days} 天",
        detail={
            "type": "checkin_reward",
            "consecutive_days": consecutive_days,
            "base_reward": base_reward,
            "bonus_reward": bonus_reward,
            "checkin_date": today.isoformat(),
        },
    )

    return success(
        {
            "checkin_date": today.isoformat(),
            "consecutive_days": consecutive_days,
            "base_reward": base_reward,
            "bonus_reward": bonus_reward,
            "total_granted": total_reward,
            "credits": user.credits,
            "next_day_reward": _DAY_REWARDS[(consecutive_days) % len(_DAY_REWARDS)],
        },
        message=f"签到成功，获得 {total_reward} 积分",
    )


@router.get("/status", summary="查询签到状态")
async def checkin_status(
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """查询当前用户的签到状态：今日是否已签到、连续天数、下次奖励档位。

    前端可据此渲染签到日历与奖励预览。
    """
    today = date.today()
    yesterday = today - timedelta(days=1)

    # 今日是否已签到
    today_record = await db.scalar(
        select(CheckinRecord).where(
            CheckinRecord.user_id == user.id,
            CheckinRecord.checkin_date == today,
        )
    )

    # 昨日是否签到（决定今日若签到将进入第几天）
    yesterday_record = await db.scalar(
        select(CheckinRecord).where(
            CheckinRecord.user_id == user.id,
            CheckinRecord.checkin_date == yesterday,
        )
    )

    if today_record:
        # 今日已签到：返回今日连续天数与明日奖励档位
        consecutive = today_record.consecutive_days
        already_checked_in = True
    else:
        # 今日未签到：若昨日签了则今日是连续 +1，否则今日是第 1 天
        consecutive = (yesterday_record.consecutive_days + 1) if yesterday_record else 1
        already_checked_in = False

    # 计算下次签到奖励档位（基于今日若签到的连续天数）
    # 今日已签到时展示"明日"档位，否则展示"今日"档位
    preview_consecutive = consecutive if already_checked_in else consecutive
    day_index = (preview_consecutive - 1) % len(_DAY_REWARDS)
    next_reward = _DAY_REWARDS[day_index if not already_checked_in else (preview_consecutive) % len(_DAY_REWARDS)]

    return success(
        {
            "already_checked_in": already_checked_in,
            "consecutive_days": consecutive if already_checked_in else (consecutive - 1 if yesterday_record else 0),
            "today_consecutive_if_checkin": consecutive,
            "next_reward": next_reward,
            "reward_table": _DAY_REWARDS,
            "seven_day_bonus": _SEVEN_DAY_BONUS,
        }
    )
