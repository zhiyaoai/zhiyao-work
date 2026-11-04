"""认证接口：注册、登录、刷新 token、获取当前用户。

注册与登录的联动逻辑（邮箱开关、注册送积分、邀请奖励）统一由
app.core.auth_service 提供，本模块仅负责 HTTP 层。
admin 管理后台的登录/注册/me/refresh 均走本模块（/api/auth/*）；
客户端（Electron 前端）统一走 /api/client/auth/*（功能更全：邮箱验证码/短信/OAuth）。
"""

import jwt
from fastapi import APIRouter, Depends, Header, HTTPException, status
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.auth_service import register_email_user
from app.core.security import create_access_token, decode_token_with_grace, verify_password
from app.database import get_async_db
from app.models.user import User
from app.schemas.auth import LoginRequest, RegisterRequest
from app.schemas.user import UserOut
from app.utils.response import success

router = APIRouter(prefix="/auth", tags=["认证"])


@router.post("/register", summary="用户注册")
async def register(payload: RegisterRequest, db: AsyncSession = Depends(get_async_db)) -> dict:
    """用户注册（邮箱）：校验邮箱注册开关、唯一性，创建用户并联动注册送积分与邀请奖励。"""
    user = await register_email_user(
        db,
        username=payload.username,
        email=payload.email,
        password=payload.password,
        invite_code=payload.invite_code,
    )
    return success(UserOut.model_validate(user).model_dump(mode="json"), message="注册成功")


@router.post("/login", summary="用户登录")
async def login(payload: LoginRequest, db: AsyncSession = Depends(get_async_db)) -> dict:
    """登录获取 access_token。

    支持用户名或邮箱登录。
    """
    user = await db.scalar(
        select(User).where(or_(User.username == payload.username, User.email == payload.username))
    )
    if not user or not verify_password(payload.password, user.password_hash):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="用户名或密码错误",
        )
    access_token = create_access_token(str(user.id), {"is_admin": user.is_admin})
    return success(
        {
            "access_token": access_token,
            "token_type": "bearer",
            "user": UserOut.model_validate(user).model_dump(mode="json"),
        },
        message="登录成功",
    )


@router.post("/refresh", summary="刷新 Token")
async def refresh_token(
    authorization: str = Header(..., description="Bearer token"),
) -> dict:
    """刷新 access_token（带 7 天过期宽限期）。

    宽限语义（2026-11-03 掉登录修复）：token 过期 ≤7 天仍可续期——等价于
    refresh token 的实质。用户体感：只要 7 天内开过 app 就不会掉登录；
    超过 7 天未活动才要求重新登录（安全窗口约束）。
    """
    try:
        token = authorization.replace("Bearer ", "")
        payload = decode_token_with_grace(token)
        user_id = payload.get("sub")
        if not user_id:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="无效的 Token",
            )
        # 刷新时无法直接查库（本接口无 db 依赖），保留 is_admin 声明由 get_current_user 兜底校验
        new_token = create_access_token(str(user_id), {"is_admin": bool(payload.get("is_admin", False))})
        return success({"access_token": new_token, "token_type": "bearer"}, message="刷新成功")
    except jwt.PyJWTError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Token 已过期或无效",
        )


@router.get("/me", summary="获取当前用户信息")
async def get_me(current_user: User = Depends(get_current_user)) -> dict:
    """获取当前登录用户信息。"""
    return success(UserOut.model_validate(current_user).model_dump(mode="json"))
