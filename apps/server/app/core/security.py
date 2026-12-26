"""安全模块：JWT 生成/验证与密码哈希。"""

from datetime import datetime, timedelta, timezone
from typing import Any, Optional

import bcrypt
import jwt

from app.config import settings

# 已知的弱密钥/占位符：启动时若 JWT_SECRET_KEY 命中这些值则拒绝启动
# 这些是 .env 模板里的占位提示串或历史弱默认值，绝不能在生产环境使用
_WEAK_JWT_SECRETS = frozenset(
    {
        "请用 python -c \"import secrets;print(secrets.token_urlsafe(64))\" 生成",
        "zycode-secret-key-change-in-production",
        "change-in-production",
        "change-me",
        "change-me-to-a-random-64-byte-string",
        "secret",
    }
)


def _validate_jwt_secret() -> None:
    """启动期校验 JWT 密钥强度：过短或仍为占位串则拒绝启动。

    生产环境必须使用高熵随机密钥（建议 secrets.token_urlsafe(64) 生成），
    弱密钥会导致 JWT 可被离线爆破，进而冒充任意用户。
    """
    key = settings.JWT_SECRET_KEY.strip()
    # 长度门槛 32 字节（HS256 推荐 ≥ 256 bit = 32 字节）
    if len(key) < 32:
        raise RuntimeError(
            "JWT_SECRET_KEY 长度不足 32 字节，存在被爆破风险，拒绝启动。"
            "请用 python -c \"import secrets;print(secrets.token_urlsafe(64))\" 生成强随机值。"
        )
    # 命中占位串/已知弱值同样拒绝启动
    if key in _WEAK_JWT_SECRETS:
        raise RuntimeError(
            "JWT_SECRET_KEY 仍为 .env 模板占位串或已知弱默认值，拒绝启动。"
            "请替换为 secrets.token_urlsafe(64) 生成的真实随机密钥。"
        )


# 已知的弱密码/占位符：启动时若管理员密码或数据库密码命中这些值则拒绝启动
_WEAK_PASSWORDS = frozenset(
    {
        "admin123",
        "admin",
        "password",
        "123456",
        "zycode",
        "root",
        "change-me",
        "change-me-please",
        "change-this-strong-password",
    }
)


def _validate_admin_password() -> None:
    """启动期校验管理员密码强度：过短或命中已知弱密码则拒绝启动。

    弱密码会导致管理员账号被暴力破解，进而完全控制系统。
    生产环境必须使用 ≥10 字符且非已知弱值的密码。
    """
    pwd = settings.ADMIN_PASSWORD
    if len(pwd) < 10:
        raise RuntimeError(
            "ADMIN_PASSWORD 长度不足 10 字符，存在被爆破风险，拒绝启动。"
            "请设置更长的强密码（建议含大小写字母+数字+符号）。"
        )
    if pwd in _WEAK_PASSWORDS:
        raise RuntimeError(
            "ADMIN_PASSWORD 仍为已知弱密码（如 admin123），拒绝启动。"
            "请替换为强密码。"
        )


def _validate_db_password() -> None:
    """启动期校验数据库密码强度：过短或命中已知弱密码则拒绝启动。

    弱数据库密码可被爆破后直接拖库，泄露全部用户数据。
    """
    pwd = settings.DB_PASSWORD
    if len(pwd) < 8:
        raise RuntimeError(
            "DB_PASSWORD 长度不足 8 字符，存在被爆破风险，拒绝启动。"
            "请使用更强的数据库密码。"
        )
    if pwd in _WEAK_PASSWORDS:
        raise RuntimeError(
            "DB_PASSWORD 仍为已知弱密码，拒绝启动。请替换为强密码。"
        )


def _validate_cors_config() -> None:
    """启动期校验 CORS 配置：生产环境禁止开启 CORS_ALLOW_LAN。

    P1 修复（2026-09）：CORS_ALLOW_LAN 会放行所有私有网段 Origin（局域网内
    任意页面均可携带跨域请求），仅是开发辅助开关。生产环境（DEBUG=False）
    若误开启，攻击者部署在局域网的页面即可对已登录用户发起跨域读写，
    等价于完全放开 CSRF 防线。启动期硬校验，配置错误直接拒绝启动。
    """
    if settings.DEBUG is False and settings.CORS_ALLOW_LAN is True:
        raise RuntimeError(
            "生产环境（DEBUG=False）禁止开启 CORS_ALLOW_LAN，"
            "请改为 False 并使用 CORS_ORIGINS 显式列表。"
        )


# 模块加载时立即校验：保证应用启动阶段就失败，而非延迟到首个请求
_validate_jwt_secret()
_validate_admin_password()
_validate_db_password()
_validate_cors_config()


def hash_password(password: str) -> str:
    """对明文密码进行 bcrypt 哈希。

    Args:
        password: 明文密码。

    Returns:
        哈希后的密码字符串。
    """
    # bcrypt 限制密码最长 72 字节，此处截断以避免异常
    password_bytes = password.encode("utf-8")[:72]
    salt = bcrypt.gensalt()
    return bcrypt.hashpw(password_bytes, salt).decode("utf-8")


def verify_password(plain_password: str, hashed_password: str) -> bool:
    """验证明文密码与哈希是否匹配。

    Args:
        plain_password: 明文密码。
        hashed_password: 哈希密码。

    Returns:
        是否匹配。
    """
    password_bytes = plain_password.encode("utf-8")[:72]
    hashed_bytes = hashed_password.encode("utf-8")
    return bcrypt.checkpw(password_bytes, hashed_bytes)


def create_access_token(subject: str | int, extra: Optional[dict[str, Any]] = None) -> str:
    """生成 JWT access token。

    Args:
        subject: 主题（通常为用户 ID）。
        extra: 附加载荷数据。

    Returns:
        编码后的 JWT 字符串。
    """
    expire = datetime.now(timezone.utc) + timedelta(
        minutes=settings.JWT_ACCESS_TOKEN_EXPIRE_MINUTES
    )
    payload: dict[str, Any] = {
        "sub": str(subject),
        "exp": expire,
        "iat": datetime.now(timezone.utc),
    }
    if extra:
        payload.update(extra)
    return jwt.encode(payload, settings.JWT_SECRET_KEY, algorithm=settings.JWT_ALGORITHM)


def decode_token(token: str) -> dict[str, Any]:
    """解码并验证 JWT token。

    Args:
        token: JWT 字符串。

    Returns:
        解码后的载荷字典。

    Raises:
        jwt.PyJWTError: token 无效或已过期。
    """
    return jwt.decode(token, settings.JWT_SECRET_KEY, algorithms=[settings.JWT_ALGORITHM])


def decode_token_with_grace(token: str, grace_seconds: int = 7 * 24 * 3600) -> dict[str, Any]:
    """解码 JWT token（带过期宽限期）——仅用于 /auth/refresh 续期场景。

    语义：token 签名合法且过期不超过 grace_seconds → 仍可换取新 token。
    等价于 refresh token 的实质（无独立 refresh token 的轻量实现）：
    过期 24h 内宽限 7 天，"只要 7 天内用过 app 就不掉登录"。
    其余校验（签名/格式）与 decode_token 同样严格。

    Args:
        token: JWT 字符串。
        grace_seconds: 过期宽限秒数，默认 7 天。

    Returns:
        解码后的载荷字典。

    Raises:
        jwt.PyJWTError: token 无效或超过宽限期。
    """
    # 两段式：先正常校验；ExpiredSignatureError 时用 verify_exp=False 手工比对宽限窗
    try:
        return jwt.decode(token, settings.JWT_SECRET_KEY, algorithms=[settings.JWT_ALGORITHM])
    except jwt.ExpiredSignatureError:
        payload = jwt.decode(
            token, settings.JWT_SECRET_KEY,
            algorithms=[settings.JWT_ALGORITHM],
            options={"verify_exp": False},  # 过期校验关闭，签名校验保留
        )
        exp = payload.get("exp")
        if exp is None:
            raise
        age = datetime.now(timezone.utc).timestamp() - float(exp)
        if age > grace_seconds:
            raise
        return payload
