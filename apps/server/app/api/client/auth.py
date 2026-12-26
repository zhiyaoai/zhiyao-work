"""客户端认证接口：邮箱验证码、GitHub OAuth、手机验证码。

登录方式由后台「注册登录管理」配置动态控制：
- 邮箱验证码：/auth/email/{send,login}（受 auth_methods.email.enabled 控制）
- GitHub OAuth：/auth/github/{login,callback,poll}（受 auth_methods.github.enabled 控制）
- 手机验证码：/auth/sms/{send,login}（受 auth_methods.phone.enabled 控制）

可用登录方式公开查询：GET /auth/methods（免登录）。
"""

import asyncio
import secrets
import time
from collections import defaultdict, deque
from typing import Any, Dict

import httpx
from fastapi import APIRouter, Depends, Header, HTTPException, Request, status
from fastapi.responses import HTMLResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.core.auth_service import apply_signup_benefits, login_or_register_email_code_user
from app.core.credits import check_and_grant_monthly_credits
from app.core.security import create_access_token, decode_token_with_grace, hash_password, verify_password
from app.core.settings import get_auth_methods
from app.core.sms import send_sms_code, verify_sms_code
from app.core.email import send_email_code, verify_email_code
from app.database import get_async_db
from app.models.user import User
from app.schemas.auth import (
    AuthMethodsPublic,
    EmailCodeLoginRequest,
    EmailCodeSendRequest,
    GithubLoginOut,
    SmsLoginRequest,
    SmsSendRequest,
)
from app.schemas.user import UserOut
from app.utils.response import success

router = APIRouter(tags=["客户端-认证"])


@router.post("/auth/refresh", summary="刷新 Token（客户端，带 7 天宽限）")
async def refresh_token(
    authorization: str = Header(..., description="Bearer token"),
) -> dict:
    """客户端 access_token 续期：过期 ≤7 天仍可换新（refresh token 的轻量实现）。

    用户体感：只要 7 天内开过 app 就不掉登录；连续 7 天未活动才要求重新登录。
    admin 侧同款端点在 /api/auth/refresh（本端点为客户端统一前缀 /api/client/*）。
    """
    import jwt as _jwt

    try:
        token = authorization.replace("Bearer ", "")
        payload = decode_token_with_grace(token)
    except _jwt.PyJWTError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Token 已过期或无效",
        )
    user_id = payload.get("sub")
    if not user_id:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="无效的 Token")
    new_token = create_access_token(str(user_id), {"is_admin": bool(payload.get("is_admin", False))})
    return success({"access_token": new_token, "token_type": "bearer"}, message="刷新成功")

# ============ GitHub OAuth 会话存储（进程内存）============
# state -> {status: pending|ok|error, token?, user?, invite_code?, created}
_GITHUB_STATES: Dict[str, Dict[str, Any]] = {}
_STATE_TTL = 600  # 10 分钟


def _gen_state() -> str:
    return secrets.token_hex(16)


# ============ 邀请码防刷：内存滑动窗口限流器（任务 1）============
# 进程级内存限流，重启清空，适合轻量防刷（多进程部署时各 worker 独立计数，
# 阈值需按 worker 数折算或改用 Redis；当前单进程部署足够）


class _SlidingWindowLimiter:
    """内存滑动窗口限流器：同 key 在 window_seconds 内最多 max_count 次。

    实现：每个 key 维护一个时间戳 deque，每次访问先清理过期时间戳，
    再判断当前窗口内请求数是否已达上限。达上限拒绝，否则追加时间戳通过。
    """

    def __init__(self) -> None:
        self._buckets: Dict[str, "deque[float]"] = defaultdict(deque)
        # 异步锁：防并发下 deque 操作竞态导致超发
        self._lock = asyncio.Lock()

    async def check(self, key: str, max_count: int, window_seconds: int) -> bool:
        """检查是否允许通过。True 允许（未超限），False 拒绝（超限）。"""
        async with self._lock:
            now = time.monotonic()
            bucket = self._buckets[key]
            # 清理窗口外的时间戳
            cutoff = now - window_seconds
            while bucket and bucket[0] < cutoff:
                bucket.popleft()
            if len(bucket) >= max_count:
                return False
            bucket.append(now)
            return True


# 注册接口限流：同 IP 每小时最多 5 次注册请求
_REGISTER_LIMITER = _SlidingWindowLimiter()
_REGISTER_LIMIT_MAX = 5
_REGISTER_LIMIT_WINDOW = 3600  # 1 小时

# 验证码请求限流：同邮箱每分钟最多 1 次验证码请求
_EMAIL_CODE_LIMITER = _SlidingWindowLimiter()
_EMAIL_CODE_LIMIT_MAX = 1
_EMAIL_CODE_LIMIT_WINDOW = 60  # 1 分钟


def _get_client_ip(request: Request) -> str:
    """从 Request 提取客户端 IP（优先 X-Forwarded-For 首段，反向代理场景）。"""
    forwarded = request.headers.get("x-forwarded-for", "")
    if forwarded:
        # X-Forwarded-For 可能有多个，取首个（最原始客户端）
        return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


# ============ 邮箱验证码登录/注册 ============


@router.post("/auth/email/send", summary="发送邮箱验证码")
async def email_send(
    payload: EmailCodeSendRequest,
    request: Request,
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    """向邮箱发送验证码（5 分钟有效）。

    开发环境（未配置 SMTP 主机）时，验证码直接返回在响应中供测试。

    任务 1 防刷：同邮箱每分钟最多 1 次验证码请求，超阈值返回 429。
    """
    cfg = await get_auth_methods(db)
    if not cfg.email.enabled:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="邮箱登录未启用")

    # 防刷：同邮箱每分钟最多 1 次（按邮箱限流，防止对同一邮箱轰炸）
    allowed = await _EMAIL_CODE_LIMITER.check(
        payload.email.lower(), _EMAIL_CODE_LIMIT_MAX, _EMAIL_CODE_LIMIT_WINDOW
    )
    if not allowed:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="验证码请求过于频繁，请稍后再试（每分钟最多 1 次）",
        )

    result = await send_email_code(db, payload.email)
    data = {"sent": result["sent"]}
    if result.get("dev_code"):
        data["dev_code"] = result["dev_code"]
    return success(data, message="验证码已发送" if result["sent"] else "验证码已生成（开发模式）")


@router.post("/auth/email/login", summary="邮箱验证码注册/登录")
async def email_login(
    payload: EmailCodeLoginRequest,
    request: Request,
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    """邮箱 + 验证码登录；若邮箱未注册则自动注册新用户。

    新用户发放注册送积分与邀请奖励（若 invite_code 有效）。
    用户名由邮箱前缀自动生成。

    任务 1 防刷：同 IP 每小时最多 5 次注册/登录请求，超阈值返回 429。
    """
    cfg = await get_auth_methods(db)
    if not cfg.email.enabled:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="邮箱登录未启用")

    # 防刷：同 IP 每小时最多 5 次（按 IP 限流，防止同一 IP 批量注册刷邀请奖励）
    client_ip = _get_client_ip(request)
    allowed = await _REGISTER_LIMITER.check(
        client_ip, _REGISTER_LIMIT_MAX, _REGISTER_LIMIT_WINDOW
    )
    if not allowed:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="注册请求过于频繁，请稍后再试（每小时最多 5 次）",
        )

    if not verify_email_code(payload.email, payload.code):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="验证码错误或已过期")

    # 查找或创建用户（验证码已校验）
    user = await login_or_register_email_code_user(
        db,
        email=payload.email,
        invite_code=payload.invite_code,
    )

    # 懒触发：检查是否需要补发本月积分
    await check_and_grant_monthly_credits(db, user)

    token = create_access_token(
        user.id, extra={"username": user.username, "is_admin": user.is_admin}
    )
    return success(
        {
            "access_token": token,
            "token_type": "bearer",
            "user": UserOut.model_validate(user).model_dump(mode="json"),
        },
        message="登录成功",
    )


# ============ 公开：可用登录方式（免登录）============


@router.get("/auth/methods", summary="获取可用登录方式（公开）")
async def get_public_auth_methods(db: AsyncSession = Depends(get_async_db)) -> dict:
    """返回当前启用的登录方式（脱敏，不含密钥），供前台动态渲染登录 UI。"""
    cfg = await get_auth_methods(db)
    data = AuthMethodsPublic(
        email={"enabled": cfg.email.enabled},
        github={"enabled": cfg.github.enabled},
        phone={"enabled": cfg.phone.enabled},
    )
    return success(data.model_dump(), message="获取成功")


# ============ GitHub OAuth ============


@router.post("/auth/github/login", summary="启动 GitHub 登录")
async def github_login(
    db: AsyncSession = Depends(get_async_db),
    invite_code: str | None = None,
) -> dict:
    """生成 GitHub 授权 URL 与 state，前台用系统浏览器打开 auth_url 后轮询 poll 接口。

    可选 invite_code：若提供，回调创建新用户时记录邀请关系。
    """
    cfg = await get_auth_methods(db)
    if not cfg.github.enabled or not cfg.github.client_id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="GitHub 登录未启用")

    state = _gen_state()
    _GITHUB_STATES[state] = {
        "status": "pending",
        "invite_code": invite_code,
        "created": time.time(),
    }

    redirect_uri = f"{settings.SERVER_URL}/api/client/auth/github/callback"
    auth_url = (
        "https://github.com/login/oauth/authorize"
        f"?client_id={cfg.github.client_id}"
        f"&redirect_uri={redirect_uri}"
        "&scope=user:email"
        f"&state={state}"
    )
    return success(GithubLoginOut(auth_url=auth_url, state=state).model_dump(), message="请前往 GitHub 授权")


@router.get("/auth/github/callback", summary="GitHub 授权回调")
async def github_callback(
    code: str,
    state: str,
    db: AsyncSession = Depends(get_async_db),
) -> HTMLResponse:
    """GitHub 授权后回调：换 token、获取用户信息、创建/登录用户，结果存入 state 供轮询。"""
    record = _GITHUB_STATES.get(state)
    if not record or time.time() - record.get("created", 0) > _STATE_TTL:
        _GITHUB_STATES.pop(state, None)
        return _render_callback_html(False, "授权会话已过期，请重新登录")

    if not code:
        record["status"] = "error"
        record["error"] = "未收到授权码"
        return _render_callback_html(False, "未收到授权码")

    try:
        cfg = await get_auth_methods(db)
        # 1. 用 code 换 access_token
        async with httpx.AsyncClient(timeout=15) as client:
            token_resp = await client.post(
                "https://github.com/login/oauth/access_token",
                json={
                    "client_id": cfg.github.client_id,
                    "client_secret": cfg.github.client_secret,
                    "code": code,
                    "redirect_uri": f"{settings.SERVER_URL}/api/client/auth/github/callback",
                },
                headers={"Accept": "application/json"},
            )
            token_data = token_resp.json()
            access_token = token_data.get("access_token")
            if not access_token:
                raise RuntimeError(token_data.get("error_description", "换取 token 失败"))

            # 2. 获取 GitHub 用户信息
            user_resp = await client.get(
                "https://api.github.com/user",
                headers={"Authorization": f"Bearer {access_token}"},
            )
            gh_user = user_resp.json()

            # 3. email 可能私有，取主邮箱
            gh_email = gh_user.get("email")
            if not gh_email:
                emails_resp = await client.get(
                    "https://api.github.com/user/emails",
                    headers={"Authorization": f"Bearer {access_token}"},
                )
                emails = emails_resp.json()
                if isinstance(emails, list):
                    gh_email = next(
                        (e["email"] for e in emails if e.get("primary") and e.get("verified")),
                        None,
                    )

        # 4. 创建或登录用户
        user = await _create_or_login_github_user(
            db, gh_user, gh_email, record.get("invite_code")
        )
        token = create_access_token(
            user.id, extra={"username": user.username, "is_admin": user.is_admin}
        )
        record["status"] = "ok"
        record["token"] = token
        record["user"] = UserOut.model_validate(user).model_dump(mode="json")
        return _render_callback_html(True, "登录成功，请返回 Zhiyao Work 应用")
    except Exception as e:
        record["status"] = "error"
        record["error"] = str(e)
        return _render_callback_html(False, f"登录失败：{e}")


@router.get("/auth/github/poll", summary="轮询 GitHub 登录结果")
async def github_poll(state: str) -> dict:
    """前台轮询 GitHub 登录结果。

    返回：
    - status=pending：用户仍在授权中
    - status=ok：登录成功，附带 access_token 与 user
    - status=error：登录失败，附带 error
    """
    record = _GITHUB_STATES.get(state)
    if not record or time.time() - record.get("created", 0) > _STATE_TTL:
        _GITHUB_STATES.pop(state, None)
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="授权会话不存在或已过期")

    if record["status"] == "ok":
        # 取出后清理
        _GITHUB_STATES.pop(state, None)
        return success(
            {
                "status": "ok",
                "access_token": record["token"],
                "token_type": "bearer",
                "user": record["user"],
            },
            message="GitHub 登录成功",
        )
    if record["status"] == "error":
        _GITHUB_STATES.pop(state, None)
        return success({"status": "error", "error": record.get("error", "未知错误")})
    return success({"status": "pending"})


async def _create_or_login_github_user(
    db: AsyncSession,
    gh_user: dict,
    gh_email: str | None,
    invite_code: str | None,
) -> User:
    """根据 GitHub 用户信息创建或登录本地用户。

    1. 按 github_id 查找，存在则直接登录。
    2. 按 email 查找，存在则绑定 github_id。
    3. 都不存在则创建新用户（username 取 GitHub login，冲突时加后缀）。
    新用户发放注册送积分与邀请奖励。
    """
    gh_id = str(gh_user.get("id", ""))
    gh_login = gh_user.get("login") or f"github_{gh_id}"
    gh_avatar = gh_user.get("avatar_url")

    # 1. 按 github_id 查找
    user = await db.scalar(select(User).where(User.github_id == gh_id))
    if user:
        if user.status != "active":
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="账号已被禁用")
        return user

    # 2. 按 email 查找并绑定
    if gh_email:
        user = await db.scalar(select(User).where(User.email == gh_email))
        if user:
            user.github_id = gh_id
            if gh_avatar and not user.avatar:
                user.avatar = gh_avatar
            await db.commit()
            await db.refresh(user)
            return user

    # 3. 创建新用户（username 冲突时加后缀）
    username = gh_login
    existing = await db.scalar(select(User).where(User.username == username))
    if existing:
        username = f"{gh_login}_gh{gh_id[-4:] if len(gh_id) >= 4 else gh_id}"

    user = User(
        username=username,
        email=gh_email,
        password_hash=hash_password(secrets.token_hex(32)),  # 随机密码，仅 GitHub 登录
        avatar=gh_avatar,
        github_id=gh_id,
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


def _render_callback_html(ok: bool, message: str) -> HTMLResponse:
    """渲染 GitHub 回调结果页（提示用户返回应用）。"""
    color = "#10b981" if ok else "#ef4444"
    title = "登录成功" if ok else "登录失败"
    return HTMLResponse(
        content=f"""<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>{title}</title>
<style>body{{font-family:-apple-system,system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#f9fafb}}
.card{{background:#fff;padding:48px 56px;border-radius:16px;box-shadow:0 4px 12px rgba(0,0,0,.08);text-align:center}}
.icon{{width:56px;height:56px;border-radius:50%;background:{color};color:#fff;display:flex;align-items:center;justify-content:center;font-size:28px;margin:0 auto 16px}}
h1{{font-size:20px;margin:0 0 8px;color:#111827}}p{{color:#6b7280;margin:0}}</style></head>
<body><div class="card"><div class="icon">{('✓') if ok else ('×')}</div>
<h1>{title}</h1><p>{message}</p>
<p style="margin-top:16px;font-size:13px;color:#9ca3af">现在可以关闭此页面，返回 Zhiyao Work 应用</p>
</div></body></html>"""
    )


# ============ 手机验证码 ============


@router.post("/auth/sms/send", summary="发送短信验证码")
async def sms_send(
    payload: SmsSendRequest,
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    """向手机号发送验证码（5 分钟有效）。

    开发环境（未配置短信服务商/API Key）时，验证码会直接返回在响应中供测试。
    """
    cfg = await get_auth_methods(db)
    if not cfg.phone.enabled:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="手机验证码登录未启用")

    result = await send_sms_code(db, payload.phone)
    data = {"sent": result["sent"]}
    if result.get("dev_code"):
        data["dev_code"] = result["dev_code"]
    return success(data, message="验证码已发送" if result["sent"] else "验证码已生成（开发模式）")


@router.post("/auth/sms/login", summary="手机验证码注册/登录")
async def sms_login(
    payload: SmsLoginRequest,
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    """手机号 + 验证码登录；若手机号未注册则自动注册新用户。

    新用户发放注册送积分与邀请奖励（若 invite_code 有效）。
    """
    cfg = await get_auth_methods(db)
    if not cfg.phone.enabled:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="手机验证码登录未启用")

    if not verify_sms_code(payload.phone, payload.code):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="验证码错误或已过期")

    # 查找手机号用户
    user = await db.scalar(select(User).where(User.phone == payload.phone))
    if not user:
        # 自动注册新用户
        username = payload.username or f"user_{payload.phone[-4:]}"
        existing = await db.scalar(select(User).where(User.username == username))
        if existing:
            username = f"user_{payload.phone[-4:]}_{secrets.token_hex(3)}"

        user = User(
            username=username,
            email=None,  # 手机注册用户无邮箱
            password_hash=hash_password(secrets.token_hex(32)),
            phone=payload.phone,
            status="active",
            is_admin=False,
        )
        db.add(user)
        await db.flush()
        await apply_signup_benefits(db, user, payload.invite_code)
        await db.commit()
        await db.refresh(user)
    else:
        if user.status != "active":
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="账号已被禁用")
        await db.commit()

    # 懒触发：检查是否需要补发本月积分
    await check_and_grant_monthly_credits(db, user)

    token = create_access_token(
        user.id, extra={"username": user.username, "is_admin": user.is_admin}
    )
    return success(
        {
            "access_token": token,
            "token_type": "bearer",
            "user": UserOut.model_validate(user).model_dump(mode="json"),
        },
        message="登录成功",
    )
