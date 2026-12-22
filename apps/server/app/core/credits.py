"""积分计费工具（异步版本）。

提供积分计算、扣费、充值、记录等核心能力。
计费规则：
- 1 积分 = 1000 tokens（基础倍率 1.0）
- 不同模型可配置 credit_multiplier 倍率（在 ModelConfig 表中）
- 公式：消耗积分 = ceil((input_tokens + output_tokens) / 1000 * multiplier)

会员每月积分发放：
- 用户购买/续费会员后，立即发放首月积分
- 后续每月（按 last_credit_grant_at 推算）懒触发补发
- 触发时机：登录、查询积分余额、查询用户信息

邀请奖励发放（invite_and_purchase 模式）：
- 被邀请人首次消费成功后，触发邀请人奖励发放
"""

import logging
import math
# 时区统一策略：全量使用 UTC（aware）。DB 中 datetime 字段为 naive 列，
# 读取后若为 naive 则按 UTC 补时区再与 aware now 比较，避免 naive/aware 混比报错。
from datetime import datetime, timedelta, timezone
from typing import Optional

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.settings import get_invite_reward
from app.models.credit import CreditLog
from app.models.invite import InviteRelation
from app.models.membership import Membership
from app.models.user import User

_logger = logging.getLogger(__name__)


async def _record_reward_failure(
    db: AsyncSession,
    user: User,
    stage: str,
    exc: BaseException,
) -> None:
    """将奖励发放失败记录到 CreditLog（留痕，不影响余额）。

    任务 7 修复：奖励发放失败不再静默吞掉，先 logger.exception 记录完整堆栈，
    再写一笔 source='reward_failure' 的 CreditLog（delta=0）作为审计留痕，
    便于运营事后定位失败原因与受影响用户。

    Args:
        db: 异步数据库会话
        user: 受影响的用户（被邀请人 / 会员）
        stage: 失败阶段标识，如 'invite_reward' / 'monthly_credits'
        exc: 捕获的异常实例（用于摘要写入 remark）
    """
    try:
        _logger.exception("奖励发放失败 stage=%s user_id=%s", stage, user.id, exc_info=exc)
    except Exception:
        pass
    try:
        # delta=0：不影响余额，仅留痕；balance_after 取当前余额便于核对
        log = CreditLog(
            user_id=user.id,
            delta=0,
            balance_after=user.credits or 0,
            source="reward_failure",
            remark=f"[{stage}] 奖励发放失败: {type(exc).__name__}: {exc}",
            detail={"stage": stage, "error_type": type(exc).__name__},
        )
        db.add(log)
        await db.commit()
    except Exception:
        # 留痕本身失败不再向上抛，避免影响主流程
        _logger.exception("记录奖励失败留痕失败 stage=%s user_id=%s", stage, user.id)


# 每月积分发放的周期：30 天
MONTHLY_GRANT_INTERVAL = timedelta(days=30)

# recharge_credits 允许的积分来源白名单
# - 新规范来源（任务要求）：payment / admin / signup_bonus / invite
# - 历史兼容来源（外部调用者不改，需保留）：system / package / recharge / admin_adjust
_ALLOWED_RECHARGE_SOURCES = frozenset({
    "payment", "admin", "signup_bonus", "invite",
    "system", "package", "recharge", "admin_adjust",
})


def calc_credits_from_float(
    billable_input: float,
    output_tokens: float,
    multiplier: float = 1.0,
) -> int:
    """计算本次对话消耗的积分（等效 token 数支持小数）。

    P12.3 缓存折算专用：上游 prompt cache 命中部分按 0.1 折算等效成本，
    折算后 billable_input 是小数，旧 calc_credits 的整数参数签名无法表达
    （类型注解虽宽松，但语义上承载不了"等效 token"），故独立函数。
    公式与 calc_credits 完全一致：ceil(总等效 token / 1000 * multiplier)。

    Args:
        billable_input: 输入侧等效 token 数（未命中 + 命中×0.1）
        output_tokens: 输出 token 数
        multiplier: 模型倍率（1.0 = 基础，2.0 = 双倍消耗）

    Returns:
        消耗的积分数量（正整数）
    """
    total = billable_input + output_tokens
    if total <= 0:
        return 0
    # 向上取整，避免小额消耗累积逃费
    return math.ceil(total / 1000 * multiplier)


def calc_credits(
    input_tokens: int,
    output_tokens: int,
    multiplier: float = 1.0,
) -> int:
    """计算本次对话消耗的积分。

    Args:
        input_tokens: 输入 token 数
        output_tokens: 输出 token 数
        multiplier: 模型倍率（1.0 = 基础，2.0 = 双倍消耗）

    Returns:
        消耗的积分数量（正整数）
    """
    return calc_credits_from_float(input_tokens, output_tokens, multiplier)


def has_enough_credits(user: User, required: int) -> bool:
    """检查用户积分是否充足（P0 修复：流式前预估 token 后做严格校验）。

    安全策略：
    - 流式开始前：按预估消耗积分做严格校验，余额 < 预估则拒绝发起请求，
      避免无限制透支。
    - 流式期间：不中断已开始的流（扣费在流结束后由 consume_credits 原子完成），
      因此"流式中不中断"自然得到保证。
    - 累计透支不超过单次输出成本：预检按输入 token 估算（输出无法预知），
      实际成本超出余额时 consume_credits 允许扣到负数，负余额由下一次
      预检拦截。透支上限 = 单次请求的输出成本，可收敛、不累积。
    """
    if required <= 0:
        return True
    return (user.credits or 0) >= required


async def consume_credits(
    db: AsyncSession,
    user: User,
    credits: int,
    source: str = "chat",
    model_name: Optional[str] = None,
    conversation_id: Optional[int] = None,
    input_tokens: int = 0,
    output_tokens: int = 0,
    detail: Optional[dict] = None,
    remark: Optional[str] = None,
) -> CreditLog | None:
    """扣减用户积分并写入记录（P0 修复：原子行锁防并发超额消耗）。

    安全策略：
    - 使用原子 UPDATE credits = credits - X（行级原子），并发扣费不会丢失更新。
    - P1 修复：允许透支到负数。旧实现 WHERE credits >= abs_delta 在余额不足时
      静默跳过扣减（rowcount=0 无任何日志），与预检只拦"负余额"组合成免费死区：
      0 < 余额 < 单次成本的用户可无限对话且余额永不变化。允许单次透支后，
      负余额由下一次请求的预检（has_enough_credits）拦截，透支上限 = 单次成本。
    - CreditLog 与扣减在同一事务内写入，保证审计记录与余额变更一致。
    - 仍保持独立 session 模式（由调用方传入 AsyncSessionLocal 创建的会话）。

    Args:
        db: 异步数据库会话
        user: 用户对象（会就地同步 credits 字段为扣减后的真实值）
        credits: 扣减量（正数）
        source: 变动来源
        model_name: 模型名
        conversation_id: 对话 ID
        input_tokens: 输入 token
        output_tokens: 输出 token
        detail: 附加详情
        remark: 备注

    Returns:
        CreditLog 记录；无需扣费（credits<=0）或用户不存在时返回 None。
        注意：余额不足不再导致返回 None——允许透支扣到负数（见上方安全策略）。
    """
    if credits <= 0:
        # 无需扣费，直接返回
        return None

    delta = -abs(credits)
    abs_delta = abs(delta)

    # 原子扣费：UPDATE credits = credits - X（允许透支到负数，见函数文档）
    # rowcount=0 仅在用户不存在时发生（防御性兜底）
    result = await db.execute(
        text(
            "UPDATE users SET credits = credits - :abs_delta "
            "WHERE id = :uid"
        ),
        {"abs_delta": abs_delta, "uid": user.id},
    )

    if result.rowcount == 0:
        logging.getLogger(__name__).error("扣费失败: 用户 %s 不存在", user.id)
        return None

    # 查询扣减后的真实余额，用于 CreditLog.balance_after 与同步内存对象
    # （原子 UPDATE 不会自动反映到 ORM 对象，需手动同步）
    new_balance = await db.scalar(select(User.credits).where(User.id == user.id))
    if new_balance is not None and new_balance < 0:
        # 透支可观测：预检按输入 token 估算放行，长输出导致实际成本超出余额。
        # 负余额由下一次请求预检拦截；此处 warning 便于运营监控透支规模
        logging.getLogger(__name__).warning(
            "用户 %s 积分透支: 余额 %s（本次扣减 %s，source=%s）",
            user.id, new_balance, abs_delta, source,
        )
    if new_balance is not None:
        user.credits = new_balance

    log = CreditLog(
        user_id=user.id,
        delta=delta,
        balance_after=new_balance if new_balance is not None else user.credits,
        source=source,
        model_name=model_name,
        conversation_id=conversation_id,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        detail=detail,
        remark=remark,
    )
    db.add(log)
    await db.commit()
    # 不再 db.refresh(user)：原子 UPDATE 后内存值已手动同步，
    # 避免与原子 UPDATE 产生重复查询冲突
    return log


async def recharge_credits(
    db: AsyncSession,
    user: User,
    credits: int,
    source: str = "recharge",
    remark: Optional[str] = None,
    detail: Optional[dict] = None,
) -> CreditLog:
    """增加用户积分并写入记录。

    P0 修复：增加 source 白名单校验，仅允许已知来源发放积分，
    防止非法来源（如下线后的客户端直接充值接口）绕过支付发放积分。

    Args:
        db: 异步数据库会话
        user: 用户对象
        credits: 增加量（正数）
        source: 来源（必须属于 _ALLOWED_RECHARGE_SOURCES 白名单）
        remark: 备注
        detail: 附加详情

    Returns:
        CreditLog 记录

    Raises:
        ValueError: source 不在白名单内
    """
    # source 白名单校验：仅允许已知来源，防止非法充值
    if source not in _ALLOWED_RECHARGE_SOURCES:
        raise ValueError(f"非法的积分充值来源: {source}，仅允许 {sorted(_ALLOWED_RECHARGE_SOURCES)}")

    credits = abs(credits)
    user.credits = (user.credits or 0) + credits
    await db.flush()

    log = CreditLog(
        user_id=user.id,
        delta=credits,
        balance_after=user.credits,
        source=source,
        remark=remark,
        detail=detail,
    )
    db.add(log)
    await db.flush()
    # P1-12 修复：不自行 commit，由调用方统一提交事务
    # 避免 register_email_user 的"用户创建+权益发放"事务被提前提交
    # await db.refresh(user)  # flush 后 credits 已更新，无需 refresh
    return log


async def get_user_stats(db: AsyncSession, user_id: int) -> dict:
    """获取用户的积分统计：总消耗、总充值。"""
    result = await db.execute(
        select(CreditLog).where(CreditLog.user_id == user_id)
    )
    logs = result.scalars().all()

    total_consumed = sum(abs(l.delta) for l in logs if l.delta < 0)
    total_recharged = sum(l.delta for l in logs if l.delta > 0)
    return {
        "total_consumed": total_consumed,
        "total_recharged": total_recharged,
    }


async def grant_membership_monthly_credits(
    db: AsyncSession,
    user: User,
) -> CreditLog | None:
    """发放会员月度积分（懒触发）。

    判断规则：
    - 用户必须有有效会员（membership_id 非空、未过期）
    - 距上次发放 >= 30 天，或从未发放过
    - 满足条件则发放 membership.monthly_credits 积分，并更新 last_credit_grant_at

    续费场景：若本月已发放过，则仅延期不重发（避免重复）。

    Args:
        db: 异步数据库会话
        user: 用户对象

    Returns:
        CreditLog 记录；若无需发放则返回 None
    """
    if not user.membership_id:
        return None

    membership = await db.get(Membership, user.membership_id)
    if not membership or membership.status != "active":
        return None
    if (membership.monthly_credits or 0) <= 0:
        return None

    # 检查会员是否过期
    # 时区统一为 UTC：now 用 aware UTC；DB 字段为 naive，比较前补 UTC 时区
    now = datetime.now(timezone.utc)
    if user.membership_expire_at:
        expire_at = user.membership_expire_at
        # 历史数据可能为 naive，统一补 UTC 时区后再与 aware now 比较
        if expire_at.tzinfo is None:
            expire_at = expire_at.replace(tzinfo=timezone.utc)
        if expire_at < now:
            # P0 修复：会员过期时清理状态，避免前端展示过期会员等级
            user.membership_id = None
            user.membership_expire_at = None
            await db.flush()
            await db.commit()
            return None

    # 检查是否到发放时间（从未发放过，或距上次 >= 30 天）
    if user.last_credit_grant_at:
        # 历史数据可能为 naive（DB 字段），统一补 UTC 时区后再与 aware now 相减
        # （服务器日志报 TypeError: can't subtract offset-naive and offset-aware
        #  datetimes——last_credit_grant_at 为 naive 时直接相减即崩）
        last_grant = user.last_credit_grant_at
        if last_grant.tzinfo is None:
            last_grant = last_grant.replace(tzinfo=timezone.utc)
        elapsed = now - last_grant
        if elapsed < MONTHLY_GRANT_INTERVAL:
            return None

    # 发放积分
    credits = membership.monthly_credits
    user.credits = (user.credits or 0) + credits
    await db.flush()

    log = CreditLog(
        user_id=user.id,
        delta=credits,
        balance_after=user.credits,
        source="system",
        remark=f"会员月度积分发放: {membership.name}",
        detail={
            "membership_id": membership.id,
            "membership_name": membership.name,
            "monthly_credits": credits,
        },
    )
    db.add(log)
    user.last_credit_grant_at = now
    await db.commit()
    await db.refresh(user)
    return log


async def check_and_grant_monthly_credits(db: AsyncSession, user: User) -> CreditLog | None:
    """检查并发放会员月度积分（供登录/查询接口调用）。

    安全的懒触发入口：在用户活跃时检查是否需要补发。

    任务 7 修复：发放失败不再静默吞掉，调用 _record_reward_failure 记录
    异常堆栈与留痕 CreditLog，便于运营定位失败原因；主流程不受影响。
    """
    try:
        return await grant_membership_monthly_credits(db, user)
    except Exception as exc:
        # 发放失败不影响主流程，但留痕便于审计
        await _record_reward_failure(db, user, "monthly_credits", exc)
        return None


async def try_fulfill_invite_reward_on_purchase(
    db: AsyncSession,
    user: User,
) -> tuple[InviteRelation, CreditLog, CreditLog] | None:
    """消费成功后尝试完成邀请奖励（invite_and_purchase 模式）。

    调用时机：被邀请人完成一次有效消费后调用本函数。
    触发条件：
    - 用户存在 pending 的邀请关系
    - 当前运营配置为 invite_reward.enabled 且 reward_type=invite_and_purchase

    发放：
    - 一级邀请人获得 invite_reward.credits
    - 被邀请人获得 invite_reward.invited_credits（若 > 0）
    - 多级裂变：若 InviteRelation.grand_inviter_user_id 存在，
      二级邀请人按 invite_reward.secondary_rate 比例发放二级奖励
      （secondary_credits = round(credits * secondary_rate)，默认 20%）
    - 邀请关系标记为 rewarded，记录奖励总额与时间

    Args:
        db: 异步数据库会话（与扣费同一 session，扣费回滚则本函数也回滚）
        user: 被邀请人对象

    Returns:
        (邀请关系, 邀请人积分日志, 被邀请人积分日志) 或 None（未触发）
    """
    try:
        reward_cfg = await get_invite_reward(db)
        if not reward_cfg.enabled or reward_cfg.reward_type != "invite_and_purchase":
            return None

        # 仅处理当前用户的 pending 邀请关系（一对一，唯一）
        relation = await db.scalar(
            select(InviteRelation).where(
                InviteRelation.invited_user_id == user.id,
                InviteRelation.status == "pending",
            )
        )
        if not relation:
            return None

        inviter = await db.get(User, relation.inviter_user_id)
        if not inviter:
            return None

        inviter_log = None
        invited_log = None
        total_granted = 0

        # 一级邀请奖励
        if reward_cfg.credits > 0:
            inviter_log = await recharge_credits(
                db=db,
                user=inviter,
                credits=reward_cfg.credits,
                source="system",
                remark=f"邀请好友消费奖励: {user.username}",
                detail={"type": "invite_reward_purchase", "invited_user_id": user.id},
            )
            total_granted += reward_cfg.credits

        # 被邀请人奖励
        if reward_cfg.invited_credits > 0:
            invited_log = await recharge_credits(
                db=db,
                user=user,
                credits=reward_cfg.invited_credits,
                source="system",
                remark="被邀请消费奖励",
                detail={"type": "invited_bonus_purchase", "inviter_user_id": inviter.id},
            )
            total_granted += reward_cfg.invited_credits

        # 多级裂变：二级邀请奖励（grand_inviter 存在且配置比例 > 0 时发放）
        if relation.grand_inviter_user_id and reward_cfg.secondary_rate > 0:
            grand_inviter = await db.get(User, relation.grand_inviter_user_id)
            if grand_inviter:
                # 二级奖励 = 一级 credits × secondary_rate，向下取整避免发超
                secondary_credits = int(math.floor(reward_cfg.credits * reward_cfg.secondary_rate))
                if secondary_credits > 0:
                    await recharge_credits(
                        db=db,
                        user=grand_inviter,
                        credits=secondary_credits,
                        source="system",
                        remark=f"二级邀请好友消费奖励: {user.username}",
                        detail={
                            "type": "invite_reward_secondary_purchase",
                            "invited_user_id": user.id,
                            "inviter_user_id": inviter.id,
                            "secondary_rate": reward_cfg.secondary_rate,
                        },
                    )
                    total_granted += secondary_credits

        relation.status = "rewarded"
        relation.credits_granted = total_granted
        # 时区统一为 UTC：奖励发放时间用 aware UTC
        relation.rewarded_at = datetime.now(timezone.utc)
        await db.commit()
        await db.refresh(relation)
        return relation, inviter_log, invited_log
    except Exception as exc:
        # 任务 7 修复：奖励发放失败不再静默吞掉，记录堆栈与留痕 CreditLog
        await _record_reward_failure(db, user, "invite_reward", exc)
        return None
