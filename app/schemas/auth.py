"""认证相关的 Pydantic 数据验证模型。"""

from typing import Optional

from pydantic import BaseModel, EmailStr, Field


class RegisterRequest(BaseModel):
    """注册请求（管理员创建用户用，保留密码字段）。"""

    username: str = Field(..., min_length=3, max_length=50, description="用户名")
    email: EmailStr = Field(..., description="邮箱")
    password: str = Field(..., min_length=6, max_length=64, description="密码")
    invite_code: str | None = Field(None, max_length=32, description="邀请码（可选）")


class LoginRequest(BaseModel):
    """管理员登录请求（用户名 + 密码）。"""

    username: str = Field(..., description="用户名")
    password: str = Field(..., description="密码")


class TokenResponse(BaseModel):
    """登录成功返回的 Token 信息。"""

    access_token: str
    token_type: str = "bearer"


class RefreshTokenRequest(BaseModel):
    """刷新 Token 请求。"""

    token: str = Field(..., description="有效的 access_token")


# ============ 登录方式公开查询 ============


class AuthMethodStatus(BaseModel):
    """单个登录方式的启用状态（脱敏，不含密钥）。"""

    enabled: bool = False


class AuthMethodsPublic(BaseModel):
    """对外公开的可用登录方式（免登录接口返回）。"""

    email: AuthMethodStatus = Field(default_factory=AuthMethodStatus)
    github: AuthMethodStatus = Field(default_factory=AuthMethodStatus)
    phone: AuthMethodStatus = Field(default_factory=AuthMethodStatus)


# ============ GitHub OAuth ============


class GithubLoginOut(BaseModel):
    """GitHub 登录启动响应：返回授权 URL 与 state。"""

    auth_url: str = Field(..., description="GitHub 授权页 URL")
    state: str = Field(..., description="会话标识，用于轮询回调结果")


# ============ 手机验证码 ============


class SmsSendRequest(BaseModel):
    """发送短信验证码请求。"""

    phone: str = Field(..., min_length=8, max_length=20, description="手机号")


class SmsLoginRequest(BaseModel):
    """手机验证码注册/登录请求。"""

    phone: str = Field(..., min_length=8, max_length=20, description="手机号")
    code: str = Field(..., min_length=4, max_length=8, description="短信验证码")
    username: Optional[str] = Field(None, max_length=50, description="用户名（可选，新用户注册时使用）")
    invite_code: Optional[str] = Field(None, max_length=32, description="邀请码（可选）")


# ============ 邮箱验证码 ============


class EmailCodeSendRequest(BaseModel):
    """发送邮箱验证码请求。"""

    email: EmailStr = Field(..., description="目标邮箱地址")


class EmailCodeLoginRequest(BaseModel):
    """邮箱验证码注册/登录请求（邮箱 + 验证码，去除密码与用户名）。"""

    email: EmailStr = Field(..., description="邮箱地址")
    code: str = Field(..., min_length=4, max_length=8, description="邮箱验证码")
    invite_code: Optional[str] = Field(None, max_length=32, description="邀请码（可选）")

