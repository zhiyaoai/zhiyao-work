"""用户自建 Agent 管理接口（管理后台）。

管理端可查看全部用户的智能体（附创建者信息），支持搜索、启停、编辑、删除、
强制下线分享（清除 is_shared/share_code，防止不当内容继续传播）。
普通用户的增删改走 /api/client/agents（仅能操作自己的）。
"""

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_admin_user
from app.core.storage import (
    ALLOWED_AGENT_AVATAR_EXTS,
    MAX_AGENT_AVATAR_SIZE,
    save_agent_avatar,
)
from app.database import get_async_db
from app.models.agent import Agent
from app.models.user import User
from app.schemas.agent import AgentAdminOut, AgentCreate, AgentUpdate
from app.utils.response import success

router = APIRouter(prefix="/agents", tags=["智能体管理"])


@router.post("/upload", summary="上传智能体头像")
async def upload_agent_avatar(
    file: UploadFile = File(...),
    _: User = Depends(get_admin_user),
) -> dict:
    """上传智能体头像图片，落盘 data/agent_avatars/。

    返回相对路径（如 "agent_avatars/av_a1b2c3d4.png"），创建/编辑智能体时
    填入 avatar 字段；客户端经 /api/client/agents/asset 鉴权取图展示。
    """
    orig_name = file.filename or "avatar.png"
    ext = "." + orig_name.rsplit(".", 1)[-1].lower() if "." in orig_name else ""
    if ext not in ALLOWED_AGENT_AVATAR_EXTS:
        raise HTTPException(
            status_code=400,
            detail=f"不支持的图片格式: {ext or '(无扩展名)'}，仅支持 {', '.join(sorted(ALLOWED_AGENT_AVATAR_EXTS))}",
        )
    content = await file.read()
    if len(content) > MAX_AGENT_AVATAR_SIZE:
        raise HTTPException(status_code=400, detail="头像图片不能超过 2MB")
    rel_url = save_agent_avatar(content, orig_name)
    return success({
        "url": rel_url,
        "filename": orig_name,
        "size": len(content),
        "mime_type": file.content_type or "application/octet-stream",
    }, message="上传成功")


@router.post("", summary="创建智能体（管理员代建，归属指定用户）")
async def create_agent(
    payload: AgentCreate,
    user_id: int,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    target = await db.get(User, user_id)
    if not target:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="目标用户不存在")
    agent = Agent(user_id=user_id, **payload.model_dump())
    db.add(agent)
    await db.commit()
    await db.refresh(agent)
    return success(AgentAdminOut.model_validate(agent).model_dump(mode="json"), message="创建成功")


@router.get("", summary="智能体列表（全部用户，支持关键字 / 归属用户过滤）")
async def list_agents(
    keyword: str | None = None,
    user_id: int | None = None,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    stmt = select(Agent, User.username, User.email).join(User, Agent.user_id == User.id)
    if keyword:
        like = f"%{keyword}%"
        stmt = stmt.where(
            Agent.name.like(like) | Agent.job_title.like(like) | Agent.description.like(like)
        )
    if user_id is not None:
        stmt = stmt.where(Agent.user_id == user_id)
    stmt = stmt.order_by(Agent.created_at.desc())
    result = await db.execute(stmt)
    rows = result.all()
    items = []
    for agent, username, email in rows:
        out = AgentAdminOut.model_validate(agent)
        out.username = username
        out.email = email
        items.append(out.model_dump(mode="json"))
    return success({"items": items, "total": len(items)})


@router.put("/{agent_id}", summary="更新智能体")
async def update_agent(
    agent_id: int,
    payload: AgentUpdate,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    agent = await db.get(Agent, agent_id)
    if not agent:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="智能体不存在")
    data = payload.model_dump(exclude_unset=True)
    for key, value in data.items():
        setattr(agent, key, value)
    await db.commit()
    await db.refresh(agent)
    return success(AgentAdminOut.model_validate(agent).model_dump(mode="json"), message="更新成功")


@router.delete("/{agent_id}", summary="删除智能体")
async def delete_agent(
    agent_id: int,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    agent = await db.get(Agent, agent_id)
    if not agent:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="智能体不存在")
    await db.delete(agent)
    await db.commit()
    return success(message="删除成功")


@router.post("/{agent_id}/unshare", summary="强制下线分享（清除分享码）")
async def force_unshare(
    agent_id: int,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """管理员强制下线：清除 is_shared + share_code，已分享的链接立即失效。"""
    agent = await db.get(Agent, agent_id)
    if not agent:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="智能体不存在")
    agent.is_shared = False
    agent.share_code = None
    await db.commit()
    return success(message="已强制下线分享")
