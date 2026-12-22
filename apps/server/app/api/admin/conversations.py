"""后台管理 - 对话记录管理接口。

管理员可查看所有用户的对话历史和消息详情，并可删除任意对话。
"""

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import desc, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.api.deps import get_admin_user
from app.database import get_async_db
from app.models.conversation import Conversation, Message
from app.models.user import User
from app.utils.response import success

router = APIRouter(prefix="/conversations", tags=["后台-对话记录"])


@router.get("", summary="对话列表")
async def list_conversations(
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    user_id: int | None = Query(None, description="按用户 ID 筛选"),
    username: str | None = Query(None, description="按用户名关键词筛选"),
    keyword: str | None = Query(None, description="按对话标题关键词搜索"),
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """分页获取对话列表，支持按用户筛选与标题关键词搜索。

    返回每个对话的 id、user_id、username、title、message_count、created_at、updated_at。
    """
    # 消息数子查询
    msg_count_sub = (
        select(func.count(Message.id))
        .where(Message.conversation_id == Conversation.id)
        .correlate(Conversation)
        .scalar_subquery()
    )

    stmt = select(
        Conversation.id,
        Conversation.user_id,
        User.username,
        Conversation.title,
        msg_count_sub.label("message_count"),
        Conversation.created_at,
        Conversation.updated_at,
    ).outerjoin(User, User.id == Conversation.user_id)

    if user_id is not None:
        stmt = stmt.where(Conversation.user_id == user_id)
    if username:
        stmt = stmt.where(User.username.like(f"%{username}%"))
    if keyword:
        stmt = stmt.where(Conversation.title.like(f"%{keyword}%"))

    total = await db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    result = await db.execute(
        stmt.order_by(desc(Conversation.id)).offset((page - 1) * page_size).limit(page_size)
    )
    rows = result.all()
    total_pages = (total + page_size - 1) // page_size if total else 0

    items = []
    for row in rows:
        items.append(
            {
                "id": row.id,
                "user_id": row.user_id,
                "username": row.username,
                "title": row.title,
                "message_count": row.message_count or 0,
                "created_at": row.created_at.isoformat() if row.created_at else None,
                "updated_at": row.updated_at.isoformat() if row.updated_at else None,
            }
        )

    return success(
        {
            "items": items,
            "total": total,
            "page": page,
            "page_size": page_size,
            "total_pages": total_pages,
        }
    )


@router.get("/{conversation_id}", summary="对话详情")
async def get_conversation(
    conversation_id: int,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """获取指定对话详情，含全部消息。

    返回对话信息（id、user_id、username、title、model_name、created_at、updated_at）
    与 messages 数组（id、role、content、thinking、created_at）。
    """
    conv = await db.get(Conversation, conversation_id, options=[selectinload(Conversation.messages)])
    if not conv:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="对话不存在")

    username = await db.scalar(select(User.username).where(User.id == conv.user_id))

    return success(
        {
            "id": conv.id,
            "user_id": conv.user_id,
            "username": username,
            "title": conv.title,
            "model_name": conv.model_name,
            "created_at": conv.created_at.isoformat() if conv.created_at else None,
            "updated_at": conv.updated_at.isoformat() if conv.updated_at else None,
            "messages": [
                {
                    "id": m.id,
                    "role": m.role,
                    "content": m.content,
                    # 当前 Message 模型未存储思考过程，统一返回 None
                    "thinking": None,
                    "created_at": m.created_at.isoformat() if m.created_at else None,
                }
                for m in conv.messages
            ],
        }
    )


@router.delete("/{conversation_id}", summary="删除对话")
async def delete_conversation(
    conversation_id: int,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """删除指定对话及其所有消息（管理员可删除任意用户的对话）。"""
    conv = await db.get(Conversation, conversation_id)
    if not conv:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="对话不存在")
    await db.delete(conv)
    await db.commit()
    return success(message="删除成功")
