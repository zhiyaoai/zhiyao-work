"""认证服务：注册/登录共享业务逻辑。

将邮箱注册的联动逻辑（邮箱开关校验、注册送积分、邀请奖励）集中在此，
供客户端接口（client/auth.py）与管理接口（auth.py）复用，避免逻辑分叉。
GitHub OAuth 与手机验证码注册同样复用 apply_signup_benefits。
"""

# 时区统一策略：全量使用 UTC（aware）。DB 中 datetime 字段为 naive 列，
# 写入 aware UTC 值后，读取侧（如 credits.py）会按 UTC 补时区再比较。
import logging
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException, status
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.agent_seed import ensure_default_agents
from app.core.credits import recharge_credits
from app.core.security import hash_password
from app.core.settings import get_auth_methods, get_invite_reward, get_signup_bonus
from app.models.invite import InviteRelation
from app.models.membership import Membership
from app.models.user import User
from app.utils.invite import decode_invite_code

logger = logging.getLogger(__name__)


async def apply_signup_benefits(
    db: AsyncSession,
    user: User,
    invite_code: str | None = None,
) -> None:
    """对新注册用户发放注册送积分与邀请奖励（通用，供邮箱/GitHub/手机注册复用）。

    流程：
    1. 注册送积分：signup_bonus.enabled 时发放 signup_bonus.credits。
    2. 邀请奖励：invite_code 有效且 invite_reward.enabled 时记录邀请关系，
       invite_only 模式立即发奖，invite_and_purchase 模式待消费触发。

    调用方需已 flush/commit 拿到 user.id。本函数内部 flush 邀请关系，
    但不 commit（由调用方统一 commit）。
    """
    # 1. 注册送积分：仅当 signup_bonus 配置开启时发放（读取 SystemSetting）
    # 使用 source='signup_bonus' 白名单来源，替代旧版重启时 _grant_initial_credits 的批量发放
    signup_bonus = await get_signup_bonus(db)
    if signup_bonus.enabled and signup_bonus.credits > 0:
        await recharge_credits(
            db=db,
            user=user,
            credits=signup_bonus.credits,
            source="signup_bonus",
            remark="注册赠送积分",
            detail={"type": "signup_bonus"},
        )

    # 绑定免费版会员：新用户默认 membership_id=NULL，免费版 price=0 无法走支付流程激活，
    # 故注册时直接绑定 price=0 的会员档位；到期时间设为 365 天后（按年续期，
    # 到期自动续可由后续定时任务实现）
    free_membership = await db.scalar(
        select(Membership).where(Membership.price == 0, Membership.status == "active")
    )
    if free_membership:
        user.membership_id = free_membership.id
        # 时区统一为 UTC：到期时间以 aware UTC 写入
        user.membership_expire_at = datetime.now(timezone.utc) + timedelta(days=365)
        await db.flush()

    # 2. 邀请奖励
    invite_reward = await get_invite_reward(db)
    if invite_code and invite_reward.enabled:
        inviter_user_id = decode_invite_code(invite_code.strip())
        if inviter_user_id is not None:
            inviter = await db.get(User, inviter_user_id)
            if inviter and inviter.id != user.id:
                # 防重复：被邀请人唯一
                existed = await db.scalar(
                    select(InviteRelation).where(InviteRelation.invited_user_id == user.id)
                )
                if not existed:
                    # 多级邀请裂变：查询邀请人自己的上级邀请人（二级邀请人）
                    # 若邀请人本身也是被邀请注册的，则其 InviteRelation.inviter_user_id
                    # 即为当前被邀请人的二级邀请人；否则无二级裂变奖励
                    grand_inviter_user_id = None
                    inviter_relation = await db.scalar(
                        select(InviteRelation).where(
                            InviteRelation.invited_user_id == inviter.id
                        )
                    )
                    if inviter_relation and inviter_relation.inviter_user_id:
                        grand_inviter_user_id = inviter_relation.inviter_user_id

                    relation = InviteRelation(
                        inviter_user_id=inviter.id,
                        invited_user_id=user.id,
                        invite_code=invite_code.strip().upper(),
                        status="pending",
                        credits_granted=0,
                        # 多级裂变：填充二级邀请人（可能为 None）
                        grand_inviter_user_id=grand_inviter_user_id,
                        # 邀请关系失效时间：注册后 30 天内未完成消费触发则过期
                        # （仅 invite_and_purchase 模式有意义，invite_only 立即发奖不受影响）
                        expires_at=datetime.now(timezone.utc) + timedelta(days=30),
                    )
                    db.add(relation)
                    await db.flush()

                    if invite_reward.reward_type == "invite_only":
                        # 立即发放奖励
                        if invite_reward.credits > 0:
                            await recharge_credits(
                                db=db,
                                user=inviter,
                                credits=invite_reward.credits,
                                source="system",
                                remark=f"邀请好友奖励: {user.username}",
                                detail={"type": "invite_reward", "invited_user_id": user.id},
                            )
                        if invite_reward.invited_credits > 0:
                            await recharge_credits(
                                db=db,
                                user=user,
                                credits=invite_reward.invited_credits,
                                source="system",
                                remark="被邀请注册奖励",
                                detail={"type": "invited_bonus", "inviter_user_id": inviter.id},
                            )
                        relation.status = "rewarded"
                        # credits_granted 仅记录邀请人获得的积分，被邀请人获得的积分
                        # 通过 CreditLog 单独记录，不归入邀请人的「已得积分」统计
                        relation.credits_granted = invite_reward.credits
                        # 时区统一为 UTC：奖励发放时间用 aware UTC
                        relation.rewarded_at = datetime.now(timezone.utc)
                    # invite_and_purchase 模式保持 pending，等待消费触发

    # P0 修复：标记初始积分已发放，替代旧版重启时 _grant_initial_credits 批量发放逻辑
    # 无论是否实际发放（取决于 signup_bonus 是否启用），都标记为已处理，
    # 避免任何重启批量发放逻辑再次触发。
    user.initial_credits_granted = True

    # 3. 默认智能体发放（2026-09 服务端蓝本化）：按 admin 维护的 agent_blueprints
    # 批量复制 agents+templates 到新用户名下。失败不阻塞注册（下次客户端拉列表兜底）
    try:
        await ensure_default_agents(db, user)
    except Exception as e:  # noqa: BLE001
        logger.warning(f"[AgentSeed] 用户 {user.id} 默认智能体发放失败（不阻塞注册）: {e}")


async def register_email_user(
    db: AsyncSession,
    username: str,
    email: str,
    password: str,
    invite_code: str | None = None,
) -> User:
    """邮箱注册：校验开关与唯一性，创建用户并发放注册权益。

    Args:
        db: 异步数据库会话
        username: 用户名
        email: 邮箱
        password: 明文密码
        invite_code: 邀请码（可选）

    Returns:
        创建后的 User 对象（已 commit + refresh）
    """
    # 1. 校验邮箱注册是否启用
    auth_methods = await get_auth_methods(db)
    if not auth_methods.email.enabled:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="当前已关闭邮箱注册，请使用其他登录方式",
        )

    # 2. 校验唯一性
    existing = await db.scalar(
        select(User).where(or_(User.username == username, User.email == email))
    )
    if existing:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="用户名或邮箱已被注册",
        )

    # 3. 创建用户
    user = User(
        username=username,
        email=email,
        password_hash=hash_password(password),
        status="active",
        is_admin=False,
    )
    db.add(user)
    await db.flush()  # 拿到 user.id

    # 4. 发放注册权益（注册送积分 + 邀请奖励）
    await apply_signup_benefits(db, user, invite_code)

    await db.commit()
    await db.refresh(user)
    return user


async def login_or_register_email_code_user(
    db: AsyncSession,
    email: str,
    invite_code: str | None = None,
) -> User:
    """邮箱验证码登录/注册（去除密码与用户名）。

    统一流程：验证码已由调用方校验，本函数仅处理用户查找/创建。
    1. 按邮箱查找用户：
       - 找到 → 登录（校验账号状态）
       - 未找到 → 进入注册流程
    2. 注册：从邮箱前缀自动生成用户名（唯一性冲突时追加随机后缀），
       创建用户（随机密码），发放注册权益。

    Args:
        db: 异步数据库会话
        email: 邮箱
        invite_code: 邀请码（可选）

    Returns:
        User 对象（已 commit + refresh）
    """
    # 1. 校验邮箱登录是否启用
    auth_methods = await get_auth_methods(db)
    if not auth_methods.email.enabled:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="当前已关闭邮箱登录，请使用其他登录方式",
        )

    # 2. 按邮箱查找用户
    user = await db.scalar(select(User).where(User.email == email))
    if user:
        # 已有账号 → 登录
        if user.status != "active":
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="账号已被禁用",
            )
        return user

    # 3. 未找到 → 注册新用户
    # 从邮箱前缀生成用户名，冲突时追加随机后缀
    import secrets as _secrets

    base_username = email.split("@", 1)[0][:40] or "user"
    username = base_username
    while True:
        existing = await db.scalar(select(User).where(User.username == username))
        if not existing:
            break
        username = f"{base_username[:30]}_{_secrets.token_hex(3)}"

    user = User(
        username=username,
        email=email,
        password_hash=hash_password(_secrets.token_hex(32)),  # 随机密码，仅验证码登录
        status="active",
        is_admin=False,
    )
    db.add(user)
    await db.flush()

    # 发放注册权益（注册送积分 + 邀请奖励）
    await apply_signup_benefits(db, user, invite_code)

    await db.commit()
    await db.refresh(user)
    return user
