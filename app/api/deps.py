"""依赖项模块：认证、权限检查。

全部使用异步数据库会话（AsyncSession），适配高并发流式场景。
"""

import logging
from typing import Any, Dict, Optional

import jwt
from fastapi import Depends, Header, HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import decode_token
from app.database import get_async_db
from app.models.audit import AdminAuditLog
from app.models.user import User

_logger = logging.getLogger(__name__)


async def get_current_user(
    authorization: str | None = Header(default=None),
    db: AsyncSession = Depends(get_async_db),
) -> User:
    """从 Authorization 头解析并返回当前登录用户。

    Args:
        authorization: Bearer token 头。
        db: 异步数据库会话。

    Raises:
        HTTPException: 未提供 token、token 无效或用户不存在。

    Returns:
        当前用户对象。
    """
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="未提供有效的认证凭据",
        )
    token = authorization.split(" ", 1)[1]
    try:
        payload = decode_token(token)
    except jwt.ExpiredSignatureError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="登录已过期，请重新登录",
        )
    except jwt.PyJWTError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="无效的认证凭据",
        )

    user_id = payload.get("sub")
    if not user_id:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="无效的认证凭据",
        )

    user = await db.get(User, int(user_id))
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="用户不存在",
        )
    if user.status != "active":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="账号已被禁用",
        )
    return user


async def get_current_user_optional(
    authorization: str | None = Header(default=None),
    db: AsyncSession = Depends(get_async_db),
) -> User | None:
    """可选认证：有有效 token 返回用户，无 token 或无效返回 None。"""
    if not authorization or not authorization.startswith("Bearer "):
        return None
    token = authorization.split(" ", 1)[1]
    try:
        payload = decode_token(token)
    except Exception:
        return None
    user_id = payload.get("sub")
    if not user_id:
        return None
    user = await db.get(User, int(user_id))
    if not user or user.status != "active":
        return None
    return user


async def get_admin_user(current_user: User = Depends(get_current_user)) -> User:
    """要求当前用户为管理员。

    Raises:
        HTTPException: 非管理员。

    Returns:
        当前管理员用户对象。
    """
    if not current_user.is_admin:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="需要管理员权限",
        )
    return current_user


# ============ 管理员审计日志辅助 ============


def _extract_request_meta(request: Request | None) -> tuple[str | None, str | None]:
    """从 Request 中提取来源 IP 与 User-Agent。

    优先取 X-Forwarded-For 首段（反向代理场景），否则取 client.host。
    """
    if request is None:
        return None, None
    # 来源 IP：优先 X-Forwarded-For 首段（反向代理场景）
    forwarded = request.headers.get("x-forwarded-for", "")
    ip = forwarded.split(",")[0].strip() if forwarded else None
    if not ip and request.client:
        ip = request.client.host
    user_agent = request.headers.get("user-agent")
    return ip, user_agent


async def log_admin_action(
    db: AsyncSession,
    admin: Optional[User],
    action: str,
    target_type: Optional[str] = None,
    target_id: Optional[int] = None,
    before_value: Optional[Dict[str, Any]] = None,
    after_value: Optional[Dict[str, Any]] = None,
    request: Optional[Request] = None,
    result: str = "success",
    message: Optional[str] = None,
) -> AdminAuditLog:
    """记录一条管理员审计日志（任务 6）。

    在敏感操作（删除用户、调整积分、退款、生成兑换码、修改支付配置等）
    后调用本函数留痕。失败留痕不影响主业务流程（内部捕获异常）。

    Args:
        db: 异步数据库会话
        admin: 操作人（管理员）对象；系统自动事件传 None
        action: 操作类型，如 'delete_user' / 'refund' / 'generate_codes'
        target_type: 操作对象类型，如 'user' / 'order' / 'redemption_code'
        target_id: 操作对象 ID
        before_value: 操作前快照（JSON 可序列化）
        after_value: 操作后快照（JSON 可序列化）
        request: FastAPI Request 对象，用于提取 IP 与 User-Agent
        result: 操作结果 'success' / 'failure'
        message: 备注或失败信息

    Returns:
        写入的 AdminAuditLog 记录（失败时返回未持久化的对象）
    """
    ip, user_agent = _extract_request_meta(request)
    log = AdminAuditLog(
        admin_user_id=admin.id if admin else None,
        action=action,
        target_type=target_type,
        target_id=target_id,
        before_value=before_value,
        after_value=after_value,
        ip=ip,
        user_agent=user_agent,
        result=result,
        message=message,
    )
    try:
        db.add(log)
        await db.commit()
        await db.refresh(log)
    except Exception:
        # 审计日志写入失败不应影响主业务流程，仅记录错误日志
        _logger.exception("写入管理员审计日志失败 action=%s target=%s/%s", action, target_type, target_id)
    return log
