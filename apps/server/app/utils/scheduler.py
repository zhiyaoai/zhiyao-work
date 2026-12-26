"""轻量定时任务调度器（基于 asyncio，不引入 Celery/APScheduler）。

设计要点：
- 仅用 asyncio.Task 实现周期任务，部署简单、无外部依赖
- 每个作业一个独立的 asyncio task，互相隔离，单个作业异常不影响其他
- 作业内部 while True + sleep，异常捕获后继续下一轮（永不退出）
- 通过 start_scheduler() 在 FastAPI lifespan 启动时调用一次

当前作业：
1. 订单超时关闭：每 5 分钟扫描 pending 订单，创建时间早于 30 分钟的
   标记为 expired（与 failed 区分：failed 为主动失败，expired 为超时未支付）
2. 邀请关系过期清理：每天 0 点（UTC）扫描 pending 且 expires_at 已过期的
   邀请关系，标记为 expired（防止长期挂账）
3. 流失用户召回：每天 0 点（UTC）扫描最近 30 天无积分变动的活跃用户，
   为每个流失用户生成专属 50 积分兑换码（7 天有效），并尝试邮件召回。
   邮件未配置则跳过发送（不阻断兑换码生成）。
"""

import asyncio
import logging
import secrets
import smtplib
import string
from datetime import datetime, timedelta, timezone
from email.mime.text import MIMEText
from email.utils import formataddr

from sqlalchemy import text

from app.core.settings import get_auth_methods
from app.database import AsyncSessionLocal

_logger = logging.getLogger(__name__)

# 订单超时阈值：创建后 30 分钟未支付则关闭
_ORDER_PENDING_TIMEOUT = timedelta(minutes=30)
# 订单超时扫描周期
_ORDER_SCAN_INTERVAL = 300  # 5 分钟

# 流失用户判定阈值：30 天无积分变动视为流失
_CHURN_THRESHOLD_DAYS = 30
# 流失召回兑换码参数：50 积分，7 天有效
_CHURN_RECALL_CREDITS = 50
_CHURN_RECALL_VALID_DAYS = 7
# 召回兑换码字符集：与 admin 兑换码一致，去除易混字符
_CHURN_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
_CHURN_CODE_LENGTH = 16
# 召回兑换码 remark 标识前缀，用于幂等检查避免重复生成
_CHURN_REMARK_PREFIX = "churn_recall:user:"

# 已启动调度器标记，防止重复启动
_started = False
_started_lock = asyncio.Lock()


async def _expire_pending_orders() -> int:
    """扫描超时未支付订单，标记为 expired。

    Returns:
        本轮标记为 expired 的订单数
    """
    # 时区统一为 UTC：阈值用 aware UTC 计算，DB datetime 为 naive 列，
    # Python 侧算好阈值后去 tzinfo 以 naive 形式绑定参数比较
    # P1 修复（2026-09）时区漂移：原 SQL 用 DATE_SUB(NOW(), INTERVAL 30 MINUTE)
    # 在 DB 侧取时间，隐含假设 DB 会话时区与 UTC 一致——若 DB 为其他时区
    # （如 CST +8），订单会在 30 分钟 ± 时区偏移处被错误关闭/延迟关闭。
    # 改为 Python UTC 计算阈值后绑定参数，消除对 DB 时区的依赖
    cutoff = (
        datetime.now(timezone.utc) - _ORDER_PENDING_TIMEOUT
    ).replace(tzinfo=None)  # naive 绑定，与 DB naive 列对齐
    async with AsyncSessionLocal() as db:
        try:
            # 原子更新：pending 且创建时间早于阈值 → expired，affected_rows 即关闭数
            result = await db.execute(
                text(
                    "UPDATE payment_orders SET status = 'expired' "
                    "WHERE status = 'pending' "
                    "AND created_at < :cutoff"
                ),
                {"cutoff": cutoff},
            )
            affected = result.rowcount or 0
            if affected > 0:
                await db.commit()
                _logger.info("订单超时关闭：%d 个 pending 订单标记为 expired", affected)
            else:
                # 无需提交（无变更），但 commit 幂等
                await db.commit()
            return affected
        except Exception:
            await db.rollback()
            raise


async def _expire_invite_relations() -> int:
    """清理过期邀请关系，标记为 expired。

    扫描 status='pending' 且 expires_at < now 的邀请关系，
    标记为 expired，防止 invite_and_purchase 模式下长期未消费的邀请挂账。

    Returns:
        本轮标记为 expired 的邀请关系数
    """
    async with AsyncSessionLocal() as db:
        try:
            # expires_at 为 aware UTC 写入，DB 列为 naive
            # P1 修复（2026-09）时区漂移：原 SQL 用 NOW() 在 DB 侧取时间，
            # 隐含假设 DB 会话时区与 UTC 一致——若 DB 为其他时区，过期判定
            # 会偏移对应时差（邀请关系提前/延后过期）。改为 Python UTC 计算
            # now 后去 tzinfo 以 naive 绑定参数比较，消除对 DB 时区的依赖
            now_naive = datetime.now(timezone.utc).replace(tzinfo=None)
            # 仅处理 pending 状态，已 rewarded 的不变更
            result = await db.execute(
                text(
                    "UPDATE invite_relations SET status = 'expired' "
                    "WHERE status = 'pending' "
                    "AND expires_at IS NOT NULL AND expires_at < :now"
                ),
                {"now": now_naive},
            )
            affected = result.rowcount or 0
            if affected > 0:
                await db.commit()
                _logger.info("邀请关系过期清理：%d 个 pending 邀请关系标记为 expired", affected)
            else:
                await db.commit()
            return affected
        except Exception:
            await db.rollback()
            raise


def _seconds_until_next_midnight_utc() -> float:
    """计算距离下一个 UTC 0 点的秒数。

    用于邀请关系过期清理作业的调度：每天 UTC 0 点执行一次。
    """
    now = datetime.now(timezone.utc)
    # 明天 0 点（UTC）
    next_midnight = (now + timedelta(days=1)).replace(
        hour=0, minute=0, second=0, microsecond=0
    )
    delta = (next_midnight - now).total_seconds()
    # 至少 1 秒，避免边界 0 值导致忙等
    return max(1.0, delta)


async def _run_order_expiry_job() -> None:
    """订单超时关闭作业：每 5 分钟执行一次，永不退出。"""
    _logger.info("订单超时关闭作业已启动，间隔 %d 秒", _ORDER_SCAN_INTERVAL)
    while True:
        try:
            await _expire_pending_orders()
        except Exception:
            # 单轮失败不影响后续轮次，记录堆栈后继续
            _logger.exception("订单超时关闭作业执行失败")
        await asyncio.sleep(_ORDER_SCAN_INTERVAL)


async def _run_invite_expiry_job() -> None:
    """邀请关系过期清理作业：每天 UTC 0 点执行一次，永不退出。

    首次启动立即跑一轮（清理启动前积压的过期数据），随后睡到下一个 UTC 0 点。
    """
    _logger.info("邀请关系过期清理作业已启动，每日 UTC 0 点执行")
    while True:
        try:
            await _expire_invite_relations()
        except Exception:
            _logger.exception("邀请关系过期清理作业执行失败")
        # 睡到下一个 UTC 0 点
        await asyncio.sleep(_seconds_until_next_midnight_utc())


def _generate_churn_recall_code() -> str:
    """生成流失召回兑换码字符串（16 位，大写字母+数字，去除易混字符）。"""
    return "".join(secrets.choice(_CHURN_CODE_ALPHABET) for _ in range(_CHURN_CODE_LENGTH))


def _send_recall_email(
    host: str,
    port: int,
    username: str,
    password: str,
    from_email: str,
    to_email: str,
    code: str,
    use_ssl: bool,
) -> None:
    """通过 SMTP 发送流失召回邮件（在线程池中调用避免阻塞事件循环）。

    邮件内容包含专属兑换码，引导流失用户回访兑换积分。
    """
    subject = "Zhiyao Work 想你了 - 专属积分礼包已到账"
    body = (
        f"Hi，好久不见！\n\n"
        f"我们为您准备了一份专属回归礼包：兑换码 {code}\n"
        f"凭此兑换码可在 Zhiyao Work 兑换 {_CHURN_RECALL_CREDITS} 积分，"
        f"有效期 {_CHURN_RECALL_VALID_DAYS} 天。\n\n"
        f"登录 Zhiyao Work 后在积分页面粘贴兑换码即可领取。\n\n"
        f"如非本人操作或已不需要，请忽略此邮件。\n"
        f"— Zhiyao Work 团队"
    )
    msg = MIMEText(body, "plain", "utf-8")
    msg["Subject"] = subject
    msg["From"] = formataddr(("Zhiyao Work", from_email))
    msg["To"] = to_email

    if use_ssl:
        server = smtplib.SMTP_SSL(host, port, timeout=15)
    else:
        server = smtplib.SMTP(host, port, timeout=15)
        server.starttls()
    try:
        server.login(username, password)
        server.sendmail(from_email, [to_email], msg.as_string())
    finally:
        server.quit()


async def _run_churn_recall_job() -> int:
    """流失用户召回作业：扫描流失用户并生成专属兑换码 + 邮件召回。

    判定逻辑：用户无 last_login_at 字段，回退使用 last CreditLog.created_at。
    - 最近一次 CreditLog.created_at < now - 30 天，或无 CreditLog 记录 → 视为流失
    - 跳过管理员账号与禁用账号
    - 幂等：通过 redemption_codes.remark 前缀 `churn_recall:user:{user_id}` 检查是否已生成
      未过期的召回码（同用户在 7 天有效期内只生成一次）

    邮件发送：若 SMTP 未配置则跳过（不阻断兑换码生成）；
    发送失败仅记录日志，不影响兑换码入库。

    Returns:
        本轮生成召回码的数量
    """
    # 复用 admin 兑换码创建者字段（redemption_codes.created_by NOT NULL）：
    # 取首个管理员账号作为 created_by（系统自动事件）
    async with AsyncSessionLocal() as db:
        try:
            admin_row = await db.execute(
                text("SELECT id FROM users WHERE is_admin = 1 LIMIT 1")
            )
            admin_id = admin_row.scalar()
            if not admin_id:
                # 无管理员账号，跳过召回码生成（无法满足 NOT NULL 约束）
                _logger.warning("流失召回作业跳过：未找到管理员账号作为 created_by")
                return 0

            # 扫描流失用户：最近 30 天无积分变动的活跃非管理员用户
            # 通过 LEFT JOIN 子查询取每个用户最近一次 CreditLog.created_at，
            # 为 NULL（无积分记录）或 < 阈值的，视为流失
            # P1 修复（2026-09）时区漂移：原 SQL 用 DATE_SUB(NOW(), INTERVAL :days DAY)
            # 在 DB 侧取时间，隐含假设 DB 会话时区与 UTC 一致——若 DB 为其他时区，
            # 流失判定窗口会整体偏移对应时差。改为 Python UTC 计算阈值后绑定参数
            churn_cutoff = (
                datetime.now(timezone.utc) - timedelta(days=_CHURN_THRESHOLD_DAYS)
            ).replace(tzinfo=None)  # naive 绑定，与 DB naive 列对齐
            churned = await db.execute(
                text(
                    "SELECT u.id, u.email FROM users u "
                    "LEFT JOIN ("
                    "  SELECT user_id, MAX(created_at) AS last_at "
                    "  FROM credit_logs GROUP BY user_id"
                    ") cl ON cl.user_id = u.id "
                    "WHERE u.status = 'active' AND u.is_admin = 0 "
                    "AND (cl.last_at IS NULL OR cl.last_at < :cutoff)"
                ),
                {"cutoff": churn_cutoff},
            )
            churned_users = churned.fetchall()
        except Exception:
            await db.rollback()
            raise

        if not churned_users:
            await db.commit()
            return 0

        # 取 SMTP 配置（一次性读出，避免每个用户重复查询）
        try:
            auth_cfg = await get_auth_methods(db)
            smtp_host = auth_cfg.email.smtp_host
            smtp_port = auth_cfg.email.smtp_port
            smtp_username = auth_cfg.email.smtp_username
            smtp_password = auth_cfg.email.smtp_password
            smtp_from = auth_cfg.email.smtp_from_email or auth_cfg.email.smtp_username
            smtp_use_ssl = auth_cfg.email.smtp_use_ssl
            smtp_configured = bool(smtp_host and smtp_username)
        except Exception:
            # 配置读取失败按"未配置"处理，仅生成兑换码不发邮件
            smtp_configured = False
            _logger.exception("流失召回作业读取 SMTP 配置失败，跳过邮件发送")

        # 过期时间：7 天后（aware UTC，DB 列 naive，由 MySQL 自动转换）
        expires_at = datetime.now(timezone.utc) + timedelta(days=_CHURN_RECALL_VALID_DAYS)
        created_count = 0

        for (user_id, user_email) in churned_users:
            remark = f"{_CHURN_REMARK_PREFIX}{user_id}"
            try:
                # 幂等检查：若该用户已有未使用且未过期的召回码则跳过
                # P1 修复（2026-09）时区漂移：原 SQL 用 NOW() 在 DB 侧取时间，
                # 隐含假设 DB 会话时区与 UTC 一致。改为 Python UTC naive 绑定参数
                now_naive = datetime.now(timezone.utc).replace(tzinfo=None)
                existing = await db.execute(
                    text(
                        "SELECT id FROM redemption_codes "
                        "WHERE remark = :remark AND status = 'unused' "
                        "AND (expires_at IS NULL OR expires_at > :now) LIMIT 1"
                    ),
                    {"remark": remark, "now": now_naive},
                )
                if existing.scalar() is not None:
                    continue

                # 生成不重复兑换码（重试 3 次应对极小概率冲突）
                code = None
                for _ in range(3):
                    candidate = _generate_churn_recall_code()
                    conflict = await db.execute(
                        text("SELECT id FROM redemption_codes WHERE code = :c LIMIT 1"),
                        {"c": candidate},
                    )
                    if conflict.scalar() is None:
                        code = candidate
                        break
                if not code:
                    _logger.warning("流失召回：用户 %s 生成兑换码失败（冲突），跳过", user_id)
                    continue

                await db.execute(
                    text(
                        "INSERT INTO redemption_codes "
                        "(code, credits, batch_id, remark, status, created_by, expires_at) "
                        "VALUES (:code, :credits, :batch_id, :remark, 'unused', :created_by, :expires_at)"
                    ),
                    {
                        "code": code,
                        "credits": _CHURN_RECALL_CREDITS,
                        "batch_id": f"churn_recall_{datetime.now().strftime('%Y%m%d')}",
                        "remark": remark,
                        "created_by": admin_id,
                        "expires_at": expires_at.replace(tzinfo=None),  # naive 写入 DB
                    },
                )
                await db.commit()
                created_count += 1

                # 邮件召回：未配置 SMTP 则跳过；有邮箱才发送
                if smtp_configured and user_email:
                    try:
                        await asyncio.to_thread(
                            _send_recall_email,
                            smtp_host, smtp_port, smtp_username, smtp_password,
                            smtp_from, user_email, code, smtp_use_ssl,
                        )
                    except Exception:
                        # 邮件发送失败不阻断，仅记日志（兑换码已入库用户可在前端看到）
                        _logger.exception(
                            "流失召回邮件发送失败 user_id=%s email=%s", user_id, user_email
                        )
            except Exception:
                # 单个用户处理失败不影响其他用户
                await db.rollback()
                _logger.exception("流失召回处理用户 %s 失败", user_id)

        _logger.info("流失召回作业完成：扫描 %d 个流失用户，生成 %d 个召回码",
                     len(churned_users), created_count)
        return created_count


async def _run_churn_recall_loop() -> None:
    """流失召回作业循环：每天 UTC 0 点执行一次，永不退出。

    首次启动立即跑一轮（处理启动前积压的流失用户），随后睡到下一个 UTC 0 点。
    """
    _logger.info("流失召回作业已启动，每日 UTC 0 点执行")
    while True:
        try:
            await _run_churn_recall_job()
        except Exception:
            _logger.exception("流失召回作业执行失败")
        await asyncio.sleep(_seconds_until_next_midnight_utc())


async def start_scheduler() -> None:
    """启动后台定时任务调度器（在 FastAPI lifespan 中调用一次）。

    幂等：重复调用不会重复启动作业（由 _started 标记 + 锁保护）。
    作业异常各自捕获，单个作业失败不影响其他作业。
    """
    global _started
    async with _started_lock:
        if _started:
            _logger.info("调度器已启动，跳过重复启动")
            return
        _started = True

    # 每个作业一个独立 task，互相隔离
    asyncio.create_task(_run_order_expiry_job(), name="order_expiry_job")
    asyncio.create_task(_run_invite_expiry_job(), name="invite_expiry_job")
    # P3 增长闭环：流失用户召回（生成专属兑换码 + 邮件召回）
    asyncio.create_task(_run_churn_recall_loop(), name="churn_recall_job")
    _logger.info("调度器已启动：订单超时关闭 + 邀请关系过期清理 + 流失用户召回")


# ============ 同步迁移：邀请关系 expires_at 回填 ============
# 旧数据无 expires_at（迁移加列后为 NULL），定时任务只处理非 NULL 的记录，
# 故旧 pending 邀请关系不会被自动过期。运营如需对齐新策略，可手动执行：
#   UPDATE invite_relations SET expires_at = DATE_ADD(created_at, INTERVAL 30 DAY)
#   WHERE expires_at IS NULL AND status = 'pending';
# 此处不自动回填，避免误改历史数据。
