"""用户相关的 Pydantic 数据验证模型。"""

from datetime import datetime
from typing import Optional

from pydantic import BaseModel, ConfigDict, EmailStr, Field, field_validator


class UserBase(BaseModel):
    """用户基础信息。"""

    username: str = Field(..., min_length=3, max_length=50)
    email: EmailStr
    avatar: Optional[str] = None
    phone: Optional[str] = None


class UserOut(UserBase):
    """用户输出信息。"""

    model_config = ConfigDict(from_attributes=True)

    # email 可空：GitHub/手机注册用户可能无邮箱；输出用 str 避免对保留域名做严格校验
    email: Optional[str] = None
    id: int
    status: str
    is_admin: bool
    credits: int = 0
    membership_id: Optional[int] = None
    membership_expire_at: Optional[datetime] = None
    created_at: datetime
    updated_at: datetime


class UserCreate(BaseModel):
    """管理员创建用户请求。"""

    username: str = Field(..., min_length=3, max_length=50)
    email: EmailStr
    password: str = Field(..., min_length=6, max_length=64)
    avatar: Optional[str] = None
    phone: Optional[str] = None
    is_admin: bool = False
    status: str = "active"


class UserUpdate(BaseModel):
    """管理员更新用户请求。"""

    username: Optional[str] = Field(None, min_length=3, max_length=50)
    email: Optional[EmailStr] = None
    avatar: Optional[str] = None
    phone: Optional[str] = None
    password: Optional[str] = Field(None, min_length=6, max_length=64)
    is_admin: Optional[bool] = None
    status: Optional[str] = None
    membership_id: Optional[int] = None
    membership_expire_at: Optional[datetime] = None

    @field_validator('membership_expire_at', mode='before')
    @classmethod
    def empty_str_to_none(cls, v):
        """空字符串视为 None，避免前端传 '' 触发 datetime 解析 422。"""
        if v in ('', None):
            return None
        return v


class UserProfileUpdate(BaseModel):
    """客户端用户更新自身信息。"""

    avatar: Optional[str] = None
    phone: Optional[str] = None


class UserProfileOut(BaseModel):
    """客户端用户信息输出。"""

    model_config = ConfigDict(from_attributes=True)

    id: int
    username: str
    email: Optional[str] = None
    avatar: Optional[str] = None
    phone: Optional[str] = None
    status: str
    is_admin: bool
    credits: int = 0
    membership_id: Optional[int] = None
    membership_name: Optional[str] = None
    membership_expire_at: Optional[datetime] = None
    created_at: datetime
