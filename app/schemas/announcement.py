"""公告相关的 Pydantic 数据验证模型。"""

from datetime import datetime
from typing import Optional

from pydantic import BaseModel, Field

# 合法公告类型 / 状态（与 ORM Enum 对齐）
_ANNOUNCEMENT_TYPES = ("notice", "update", "activity")
_ANNOUNCEMENT_STATUSES = ("draft", "published", "archived")


class AnnouncementOut(BaseModel):
    """公告输出（管理后台完整视图，含草稿/归档）。"""

    id: int
    title: str
    content: str
    type: str
    status: str
    pinned: bool
    created_by: int
    published_at: Optional[datetime] = None
    expires_at: Optional[datetime] = None
    created_at: datetime
    updated_at: datetime

    class Config:
        from_attributes = True


class AnnouncementClientOut(BaseModel):
    """公告输出（客户端视图，仅已发布且未过期的公告）。"""

    id: int
    title: str
    content: str
    type: str
    pinned: bool
    published_at: Optional[datetime] = None

    class Config:
        from_attributes = True


class AnnouncementCreate(BaseModel):
    """公告创建请求。

    status:
    - draft（默认）：保存为草稿，稍后发布
    - published：创建并立即发布
    """
    title: str = Field(..., min_length=1, max_length=200, description="公告标题")
    content: str = Field(..., min_length=1, description="公告正文（纯文本/markdown）")
    type: str = Field("notice", description="公告类型：notice/update/activity")
    status: str = Field("draft", description="状态：draft（草稿）/ published（立即发布）")
    pinned: bool = Field(False, description="是否置顶")
    expires_at: Optional[datetime] = Field(None, description="过期时间（NULL 表示长期有效）")


class AnnouncementUpdate(BaseModel):
    """公告更新请求（所有字段可选，仅更新传入字段）。

    status 状态流转：
    - draft → published：发布（写入 published_at）
    - published → archived：归档下线
    - archived → published：重新上线（published_at 保留首次发布时间）
    """
    title: Optional[str] = Field(None, min_length=1, max_length=200, description="公告标题")
    content: Optional[str] = Field(None, min_length=1, description="公告正文")
    type: Optional[str] = Field(None, description="公告类型：notice/update/activity")
    status: Optional[str] = Field(None, description="状态：draft/published/archived")
    pinned: Optional[bool] = Field(None, description="是否置顶")
    expires_at: Optional[datetime] = Field(None, description="过期时间（NULL 表示长期有效）")
