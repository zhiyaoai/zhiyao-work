"""运营配置相关的 Pydantic 数据验证模型。

包含登录注册方式、注册送积分、邀请奖励三类运营配置的 schema。
"""

from typing import Any, Dict, Optional

from pydantic import BaseModel, Field


# ============ 登录注册方式配置 ============


class EmailAuthConfig(BaseModel):
    """邮箱验证码注册登录配置。"""
    enabled: bool = Field(True, description="是否启用邮箱注册登录")
    smtp_host: str = Field("", description="SMTP 服务器地址，如 smtp.qq.com")
    smtp_port: int = Field(465, description="SMTP 端口（SSL 通常 465，TLS 通常 587）")
    smtp_username: str = Field("", description="SMTP 登录用户名（通常为发邮邮箱地址）")
    smtp_password: str = Field("", description="SMTP 登录密码或授权码")
    smtp_from_email: str = Field("", description="发件人邮箱地址（不填则用 smtp_username）")
    smtp_use_ssl: bool = Field(True, description="是否使用 SSL（端口 465）；False 时使用 STARTTLS（端口 587）")


class GithubAuthConfig(BaseModel):
    """GitHub OAuth 配置。"""
    enabled: bool = Field(False, description="是否启用 GitHub 登录")
    client_id: str = Field("", description="GitHub OAuth App Client ID")
    client_secret: str = Field("", description="GitHub OAuth App Client Secret")


class PhoneAuthConfig(BaseModel):
    """手机验证码注册登录配置。"""
    enabled: bool = Field(False, description="是否启用手机验证码登录")
    sms_provider: str = Field("", description="短信服务商: aliyun/tencent/...")
    sms_api_key: str = Field("", description="短信 API Key")
    sms_api_secret: str = Field("", description="短信 API Secret")
    sms_sign_name: str = Field("", description="短信签名")
    sms_template_code: str = Field("", description="短信模板代码")


class AuthMethodsConfig(BaseModel):
    """登录注册方式总配置。"""
    email: EmailAuthConfig = Field(default_factory=EmailAuthConfig)
    github: GithubAuthConfig = Field(default_factory=GithubAuthConfig)
    phone: PhoneAuthConfig = Field(default_factory=PhoneAuthConfig)


# ============ 注册送积分配置 ============


class SignupBonusConfig(BaseModel):
    """注册送积分配置。"""
    enabled: bool = Field(False, description="是否启用注册送积分")
    credits: int = Field(100, ge=0, description="赠送的积分数量")


# ============ 邀请好友奖励配置 ============


class InviteRewardConfig(BaseModel):
    """邀请好友送积分配置。

    reward_type:
    - invite_only: 仅邀请即可获得奖励（被邀请人注册成功即发放）
    - invite_and_purchase: 邀请 + 被邀请人完成任意消费后才发放

    多级裂变（二级邀请奖励）：
    - secondary_rate：二级邀请人（邀请人的邀请人）奖励比例，
      二级奖励 = round(credits * secondary_rate)，默认 0.2（即一级奖励的 20%）。
      仅 invite_and_purchase 模式且 InviteRelation.grand_inviter_user_id 存在时发放。
    """
    enabled: bool = Field(False, description="是否启用邀请奖励")
    credits: int = Field(50, ge=0, description="邀请人获得的积分奖励（一级）")
    invited_credits: int = Field(0, ge=0, description="被邀请人获得的积分奖励（可选）")
    reward_type: str = Field("invite_only", description="奖励发放方式")
    secondary_rate: float = Field(
        0.2, ge=0.0, le=1.0,
        description="二级邀请人奖励比例（占一级 credits 的比例，默认 20%）",
    )


# ============ 客户端更新推送配置 ============


class ClientUpdateConfig(BaseModel):
    """客户端更新推送配置（提示型：客户端轮询比较版本 → 引导跳转下载页手动安装）。

    - latest_version: 最新已发布版本号（semver，如 "0.2.0"）
    - download_url: 下载页地址（后台运营可改；空则客户端不显示下载按钮）
    - notes: 更新说明（客户端弹窗正文，支持换行）
    - force: 是否强推（True 时弹窗不可关闭，必须前往下载）
    - enabled: 推送开关（False 时客户端不检查更新）
    """
    enabled: bool = Field(False, description="是否启用更新推送")
    latest_version: str = Field("", description="最新版本号（semver，如 0.2.0）")
    download_url: str = Field("", description="下载页地址（https）")
    notes: str = Field("", description="更新说明（客户端弹窗展示）")
    force: bool = Field(False, description="强推模式（弹窗不可关闭）")


# ============ 通用配置 schema ============


class SystemSettingOut(BaseModel):
    """系统配置输出。"""
    key: str
    value: Dict[str, Any]
    description: Optional[str] = None


class SystemSettingUpdate(BaseModel):
    """系统配置更新。"""
    value: Dict[str, Any] = Field(..., description="配置值（JSON）")
