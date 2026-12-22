"""运营配置读取工具。

从 SystemSetting 表读取配置，并提供默认值兜底。
所有运营相关业务逻辑统一通过本模块读取配置，避免散落各处。
"""

from typing import Any, Dict

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.system_setting import SystemSetting
from app.schemas.system_setting import (
    AuthMethodsConfig,
    ClientUpdateConfig,
    InviteRewardConfig,
    SignupBonusConfig,
)

# 默认配置（数据库无记录时使用）
_DEFAULTS: Dict[str, Dict[str, Any]] = {
    "auth_methods": {
        "email": {
            "enabled": True,
            "smtp_host": "", "smtp_port": 465, "smtp_username": "", "smtp_password": "",
            "smtp_from_email": "", "smtp_use_ssl": True,
        },
        "github": {"enabled": False, "client_id": "", "client_secret": ""},
        "phone": {
            "enabled": False, "sms_provider": "", "sms_api_key": "",
            "sms_api_secret": "", "sms_sign_name": "", "sms_template_code": "",
        },
    },
    "signup_bonus": {"enabled": False, "credits": 100},
    "invite_reward": {
        "enabled": False, "credits": 50, "invited_credits": 0,
        "reward_type": "invite_only", "secondary_rate": 0.2,
    },
    # 客户端更新推送（默认关闭；下载地址由运营在后台填写，不设默认值）
    "client_update": {
        "enabled": False, "latest_version": "", "download_url": "", "notes": "", "force": False,
    },
}

# 配置项的中文说明
_DESCRIPTIONS = {
    "auth_methods": "登录注册方式配置（邮箱/GitHub/手机验证码）",
    "signup_bonus": "注册送积分配置",
    "invite_reward": "邀请好友送积分配置",
    "client_update": "客户端更新推送配置（版本号/下载地址/更新说明/强推）",
}


async def get_setting(db: AsyncSession, key: str) -> Dict[str, Any]:
    """读取一项配置，无记录时返回默认值。

    Args:
        db: 异步数据库会话
        key: 配置键

    Returns:
        配置值（dict）
    """
    setting = await db.scalar(select(SystemSetting).where(SystemSetting.key == key))
    if setting:
        return setting.value
    return _DEFAULTS.get(key, {}).copy()


async def set_setting(db: AsyncSession, key: str, value: Dict[str, Any]) -> SystemSetting:
    """写入一项配置（存在则更新，不存在则创建）。

    Args:
        db: 异步数据库会话
        key: 配置键
        value: 配置值

    Returns:
        SystemSetting 记录
    """
    setting = await db.scalar(select(SystemSetting).where(SystemSetting.key == key))
    if setting:
        setting.value = value
    else:
        setting = SystemSetting(
            key=key, value=value, description=_DESCRIPTIONS.get(key),
        )
        db.add(setting)
    await db.commit()
    await db.refresh(setting)
    return setting


async def get_auth_methods(db: AsyncSession) -> AuthMethodsConfig:
    """读取登录注册方式配置。"""
    value = await get_setting(db, "auth_methods")
    return AuthMethodsConfig(**value)


async def get_signup_bonus(db: AsyncSession) -> SignupBonusConfig:
    """读取注册送积分配置。"""
    value = await get_setting(db, "signup_bonus")
    return SignupBonusConfig(**value)


async def get_invite_reward(db: AsyncSession) -> InviteRewardConfig:
    """读取邀请奖励配置。"""
    value = await get_setting(db, "invite_reward")
    return InviteRewardConfig(**value)


async def get_client_update(db: AsyncSession) -> ClientUpdateConfig:
    """读取客户端更新推送配置。"""
    value = await get_setting(db, "client_update")
    return ClientUpdateConfig(**value)


def get_default_setting(key: str) -> Dict[str, Any]:
    """获取某项配置的默认值（同步，用于未建表时兜底）。"""
    return _DEFAULTS.get(key, {}).copy()
