"""客户端公告接口。

登录用户拉取系统公告：
- 仅返回已发布（published）且未过期的公告
- 置顶（pinned）优先，其余按发布时间倒序
- limit 控制返回条数（默认 10，避免长列表）
"""

from datetime import datetime

from fastapi import APIRouter, Depends, Query
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.database import get_async_db
from app.models.announcement import Announcement
from app.models.user import User
from app.schemas.announcement import AnnouncementClientOut
from app.utils.response import success

router = APIRouter(prefix="/announcements", tags=["客户端-公告"])


@router.get("", summary="拉取公告列表")
async def list_client_announcements(
    limit: int = Query(10, ge=1, le=50, description="返回条数上限"),
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_current_user),
) -> dict:
    """拉取当前可见的系统公告（已发布且未过期，置顶优先）。

    排序规则：置顶在前（pinned desc），同组内按发布时间倒序。
    过期判断与 credits/share 的兑换码过期口径一致（datetime.now()）。
    """
    now = datetime.now()
    stmt = (
        select(Announcement)
        .where(
            Announcement.status == "published",
            or_(Announcement.expires_at.is_(None), Announcement.expires_at > now),
        )
        .order_by(Announcement.pinned.desc(), Announcement.published_at.desc())
        .limit(limit)
    )
    result = await db.execute(stmt)
    items = result.scalars().all()

    return success({
        "items": [AnnouncementClientOut.model_validate(a).model_dump(mode="json") for a in items],
    })
