"""邮箱验证码服务：生成、存储、发送、校验。

验证码存储在进程内存中（5 分钟过期），适用于单实例部署。
多实例部署应替换为 Redis 等共享存储。

邮件发送使用 Python 内置 smtplib（通过 asyncio.to_thread 异步化），
无需第三方依赖。若未配置有效的 SMTP 主机（开发环境），则不真正发送，
验证码直接返回给调用方用于测试。
"""

import asyncio
import secrets
import smtplib
import time
from email.mime.text import MIMEText
from email.utils import formataddr
from typing import Any, Dict

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.settings import get_auth_methods

# 邮箱 -> {code, expire_at}
_EMAIL_CODES: Dict[str, Dict[str, Any]] = {}
_EMAIL_TTL = 300  # 5 分钟


def _generate_code() -> str:
    """生成 6 位数字验证码。"""
    return f"{secrets.randbelow(1000000):06d}"


def _now() -> float:
    return time.time()


async def send_email_code(db: AsyncSession, email: str) -> Dict[str, Any]:
    """生成并发送邮箱验证码。

    Args:
        db: 异步数据库会话（读取 SMTP 配置）
        email: 目标邮箱地址

    Returns:
        {"sent": bool, "dev_code": str | None}
        - sent: 是否真实发送邮件
        - dev_code: 开发模式下返回的验证码（仅供测试，生产为 None）
    """
    code = _generate_code()
    _EMAIL_CODES[email] = {"code": code, "expire_at": _now() + _EMAIL_TTL}

    config = await get_auth_methods(db)
    email_cfg = config.email

    # 开发模式：未配置 SMTP 主机，直接返回验证码（不真正发送）
    if not email_cfg.smtp_host or not email_cfg.smtp_username:
        return {"sent": False, "dev_code": code}

    # 通过 SMTP 发送邮件
    try:
        await _send_smtp(
            host=email_cfg.smtp_host,
            port=email_cfg.smtp_port,
            username=email_cfg.smtp_username,
            password=email_cfg.smtp_password,
            from_email=email_cfg.smtp_from_email or email_cfg.smtp_username,
            to_email=email,
            code=code,
            use_ssl=email_cfg.smtp_use_ssl,
        )
        return {"sent": True, "dev_code": None}
    except Exception:
        # 发送失败：清除验证码，避免验证码存在但用户未收到
        _EMAIL_CODES.pop(email, None)
        raise


def verify_email_code(email: str, code: str) -> bool:
    """校验验证码（成功后自动删除，一次性使用）。

    Args:
        email: 邮箱地址
        code: 用户输入的验证码

    Returns:
        是否校验通过
    """
    record = _EMAIL_CODES.get(email)
    if not record:
        return False
    if _now() > record["expire_at"]:
        _EMAIL_CODES.pop(email, None)
        return False
    if record["code"] != code:
        return False
    _EMAIL_CODES.pop(email, None)
    return True


async def _send_smtp(
    host: str,
    port: int,
    username: str,
    password: str,
    from_email: str,
    to_email: str,
    code: str,
    use_ssl: bool,
) -> None:
    """通过 SMTP 发送验证码邮件（在线程池中执行，避免阻塞事件循环）。"""

    def _send():
        subject = "知钥验证码"
        body = (
            f"您正在登录 Zhiyao Work，验证码为：{code}\n\n"
            f"验证码 5 分钟内有效，请勿泄露给他人。\n"
            f"如非本人操作，请忽略此邮件。"
        )

        msg = MIMEText(body, "plain", "utf-8")
        msg["Subject"] = subject
        msg["From"] = formataddr(("知钥", from_email))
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

    await asyncio.to_thread(_send)
