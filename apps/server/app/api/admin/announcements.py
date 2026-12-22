"""管理后台-公告管理接口。

支持创建、编辑、发布/归档、删除、查询公告。
状态生命周期：draft（草稿）→ published（已发布）→ archived（已归档）。
"""

from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_admin_user, log_admin_action
from app.database import get_async_db
from app.models.announcement import Announcement
from app.models.user import User
from app.schemas.announcement import (
    AnnouncementCreate,
    AnnouncementOut,
    AnnouncementUpdate,
)
from app.utils.response import success

router = APIRouter(prefix="/announcements", tags=["管理后台-公告管理"])

# 合法公告类型 / 状态（与 schema 重复定义，避免跨层引用）
_ANNOUNCEMENT_TYPES = ("notice", "update", "activity")
_ANNOUNCEMENT_STATUSES = ("draft", "published", "archived")


@router.get("", summary="公告列表")
async def list_announcements(
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    status_filter: str | None = Query(None, alias="status", description="状态筛选：draft/published/archived"),
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """分页获取公告列表（管理后台完整视图，含草稿/归档），支持状态筛选。"""
    stmt = select(Announcement)
    if status_filter:
        stmt = stmt.where(Announcement.status == status_filter)

    total = await db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    result = await db.execute(
        stmt.order_by(Announcement.id.desc())
        .offset((page - 1) * page_size).limit(page_size)
    )
    items = result.scalars().all()

    return success({
        "items": [AnnouncementOut.model_validate(a).model_dump(mode="json") for a in items],
        "total": total,
        "page": page,
        "page_size": page_size,
        "total_pages": (total + page_size - 1) // page_size if total else 0,
    })


@router.post("", summary="创建公告")
async def create_announcement(
    payload: AnnouncementCreate,
    request: Request,
    db: AsyncSession = Depends(get_async_db),
    current_user: User = Depends(get_admin_user),
) -> dict:
    """创建公告（draft=保存草稿，published=创建并立即发布）。"""
    if payload.type not in _ANNOUNCEMENT_TYPES:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="type 必须为 notice/update/activity")
    if payload.status not in ("draft", "published"):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="status 必须为 draft 或 published")

    now = datetime.now(timezone.utc)
    announcement = Announcement(
        title=payload.title,
        content=payload.content,
        type=payload.type,
        status=payload.status,
        pinned=payload.pinned,
        created_by=current_user.id,
        # 创建即发布：写入发布时间
        published_at=now if payload.status == "published" else None,
        expires_at=payload.expires_at,
    )
    db.add(announcement)
    await db.commit()
    await db.refresh(announcement)

    # 审计日志：创建公告
    await log_admin_action(
        db=db,
        admin=current_user,
        action="create_announcement",
        target_type="announcement",
        target_id=announcement.id,
        before_value=None,
        after_value={"title": announcement.title, "status": announcement.status, "type": announcement.type},
        request=request,
    )

    return success(
        AnnouncementOut.model_validate(announcement).model_dump(mode="json"),
        message="创建成功" if payload.status == "draft" else "创建并发布成功",
    )


@router.put("/{announcement_id}", summary="更新公告")
async def update_announcement(
    announcement_id: int,
    payload: AnnouncementUpdate,
    request: Request,
    db: AsyncSession = Depends(get_async_db),
    current_user: User = Depends(get_admin_user),
) -> dict:
    """更新公告（所有字段可选，仅更新传入字段；发布/归档状态流转同步处理 published_at）。"""
    announcement = await db.get(Announcement, announcement_id)
    if not announcement:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="公告不存在")

    before = AnnouncementOut.model_validate(announcement).model_dump(mode="json")

    # 状态流转处理
    if payload.status is not None:
        if payload.status not in _ANNOUNCEMENT_STATUSES:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="status 必须为 draft/published/archived")
        old_status = announcement.status
        announcement.status = payload.status
        # 首次发布写入发布时间；重新发布（archived→published）保留首次发布时间
        if payload.status == "published" and old_status != "published" and not announcement.published_at:
            announcement.published_at = datetime.now(timezone.utc)

    if payload.type is not None:
        if payload.type not in _ANNOUNCEMENT_TYPES:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="type 必须为 notice/update/activity")
        announcement.type = payload.type
    if payload.title is not None:
        announcement.title = payload.title
    if payload.content is not None:
        announcement.content = payload.content
    if payload.pinned is not None:
        announcement.pinned = payload.pinned
    if payload.expires_at is not None:
        announcement.expires_at = payload.expires_at

    await db.commit()
    await db.refresh(announcement)

    # 审计日志：更新公告
    await log_admin_action(
        db=db,
        admin=current_user,
        action="update_announcement",
        target_type="announcement",
        target_id=announcement.id,
        before_value=before,
        after_value=AnnouncementOut.model_validate(announcement).model_dump(mode="json"),
        request=request,
    )

    return success(AnnouncementOut.model_validate(announcement).model_dump(mode="json"), message="更新成功")


@router.patch("/{announcement_id}/status", summary="发布/归档/撤回公告")
async def toggle_announcement_status(
    announcement_id: int,
    action: str = Query(..., description="操作: publish（发布）/ archive（归档下线）/ revert（撤回为草稿）"),
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """快速切换公告状态。

    - publish：发布（草稿/归档 → 已发布，首次发布写入 published_at）
    - archive：归档下线（已发布 → 已归档，客户端不再展示）
    - revert：撤回为草稿（已发布 → 草稿，客户端不再展示，可编辑后再发布）
    """
    announcement = await db.get(Announcement, announcement_id)
    if not announcement:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="公告不存在")

    if action == "publish":
        if announcement.status == "published":
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="公告已处于发布状态")
        announcement.status = "published"
        if not announcement.published_at:
            announcement.published_at = datetime.now(timezone.utc)
    elif action == "archive":
        if announcement.status == "archived":
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="公告已归档")
        announcement.status = "archived"
    elif action == "revert":
        if announcement.status != "published":
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="仅已发布的公告可撤回为草稿")
        announcement.status = "draft"
    else:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="action 必须为 publish/archive/revert")

    await db.commit()
    await db.refresh(announcement)
    return success(AnnouncementOut.model_validate(announcement).model_dump(mode="json"), message="状态更新成功")


@router.delete("/{announcement_id}", summary="删除公告")
async def delete_announcement(
    announcement_id: int,
    request: Request,
    db: AsyncSession = Depends(get_async_db),
    current_user: User = Depends(get_admin_user),
) -> dict:
    """删除公告（物理删除，归档公告建议保留归档而非删除）。"""
    announcement = await db.get(Announcement, announcement_id)
    if not announcement:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="公告不存在")

    before = AnnouncementOut.model_validate(announcement).model_dump(mode="json")
    await db.delete(announcement)
    await db.commit()

    # 审计日志：删除公告
    await log_admin_action(
        db=db,
        admin=current_user,
        action="delete_announcement",
        target_type="announcement",
        target_id=announcement_id,
        before_value=before,
        after_value=None,
        request=request,
    )

    return success(message="删除成功")
