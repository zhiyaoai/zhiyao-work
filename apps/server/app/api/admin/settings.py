"""管理后台-运营配置接口。

提供登录注册方式、注册送积分、邀请好友奖励、客户端更新推送四类运营配置的读取与更新。
"""

import re

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_admin_user
from app.core.settings import (
    get_auth_methods,
    get_client_update,
    get_invite_reward,
    get_signup_bonus,
    set_setting,
)
from app.database import get_async_db
from app.models.user import User
from app.schemas.system_setting import (
    AuthMethodsConfig,
    ClientUpdateConfig,
    InviteRewardConfig,
    SignupBonusConfig,
)
from app.utils.response import success

router = APIRouter(prefix="/settings", tags=["管理后台-运营配置"])


@router.get("/auth", summary="获取登录注册方式配置")
async def get_auth_settings(
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """获取登录注册方式配置（邮箱/GitHub/手机验证码）。"""
    config = await get_auth_methods(db)
    return success(config.model_dump(), message="获取成功")


@router.put("/auth", summary="更新登录注册方式配置")
async def update_auth_settings(
    payload: AuthMethodsConfig,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """更新登录注册方式配置。"""
    await set_setting(db, "auth_methods", payload.model_dump())
    return success(payload.model_dump(), message="更新成功")


@router.get("/signup-bonus", summary="获取注册送积分配置")
async def get_signup_bonus_settings(
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """获取注册送积分配置。"""
    config = await get_signup_bonus(db)
    return success(config.model_dump(), message="获取成功")


@router.put("/signup-bonus", summary="更新注册送积分配置")
async def update_signup_bonus_settings(
    payload: SignupBonusConfig,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """更新注册送积分配置。"""
    await set_setting(db, "signup_bonus", payload.model_dump())
    return success(payload.model_dump(), message="更新成功")


@router.get("/invite-reward", summary="获取邀请好友奖励配置")
async def get_invite_reward_settings(
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """获取邀请好友奖励配置。"""
    config = await get_invite_reward(db)
    return success(config.model_dump(), message="获取成功")


@router.put("/invite-reward", summary="更新邀请好友奖励配置")
async def update_invite_reward_settings(
    payload: InviteRewardConfig,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """更新邀请好友奖励配置。"""
    await set_setting(db, "invite_reward", payload.model_dump())
    return success(payload.model_dump(), message="更新成功")


@router.get("/client-update", summary="获取客户端更新推送配置")
async def get_client_update_settings(
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """获取客户端更新推送配置（版本号/下载地址/更新说明/强推）。"""
    config = await get_client_update(db)
    return success(config.model_dump(), message="获取成功")


@router.put("/client-update", summary="更新客户端更新推送配置")
async def update_client_update_settings(
    payload: ClientUpdateConfig,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """更新客户端更新推送配置。

    版本号需符合 semver（如 0.2.0）；下载地址需 http(s)；
    强推模式下客户端弹窗不可关闭，仅提示已发布版本时谨慎使用。
    """
    if payload.latest_version and not re.fullmatch(r"\d+\.\d+\.\d+(-[\w.]+)?", payload.latest_version):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="版本号需符合 semver 格式，如 0.2.0")
    if payload.download_url and not payload.download_url.startswith(("http://", "https://")):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="下载地址必须以 http:// 或 https:// 开头")
    if payload.enabled and not payload.latest_version:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="启用推送前需填写最新版本号")
    await set_setting(db, "client_update", payload.model_dump())
    return success(payload.model_dump(), message="更新成功")
