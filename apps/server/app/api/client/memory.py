"""用户记忆 / 规则引擎 API。

路由：
  GET    /api/client/memory                列出我的记忆（支持 scope / project_path 过滤）
  POST   /api/client/memory                创建记忆
  PATCH  /api/client/memory/{memory_id}    更新记忆
  DELETE /api/client/memory/{memory_id}    删除记忆
  GET    /api/client/memory/rules          获取当前项目/用户的规则拼接文本（供 chat.py 调用）
  POST   /api/client/memory/ai_call        AI 调用 memory 工具的统一入口
"""

import logging

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.database import get_async_db
from app.models.user import User
from app.models.user_memory import UserMemory
from app.schemas.memory import MemoryAICallRequest, MemoryAICallResponse, MemoryCreate, MemoryOut, MemoryUpdate
from app.utils.response import success

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/memory", tags=["客户端-记忆"])


@router.get("", summary="列出我的记忆")
async def list_memories(
    scope: str | None = None,
    project_path: str | None = None,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    stmt = select(UserMemory).where(UserMemory.user_id == user.id)
    if scope:
        stmt = stmt.where(UserMemory.scope == scope)
    if project_path:
        stmt = stmt.where(UserMemory.project_path == project_path)
    stmt = stmt.order_by(UserMemory.weight.desc(), UserMemory.created_at.desc())
    result = await db.execute(stmt)
    memories = result.scalars().all()
    return success({
        "items": [MemoryOut.model_validate(m).model_dump() for m in memories],
        "total": len(memories),
    })


@router.post("", summary="创建记忆")
async def create_memory(
    payload: MemoryCreate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    memory = UserMemory(
        user_id=user.id,
        scope=payload.scope,
        project_path=payload.project_path,
        category=payload.category,
        content=payload.content,
        source=payload.source,
        weight=payload.weight,
        enabled=payload.enabled,
    )
    db.add(memory)
    await db.commit()
    await db.refresh(memory)
    logger.info(f"[Memory] 用户 {user.id} 创建记忆(scope={memory.scope}): {memory.content[:50]}")
    return success(MemoryOut.model_validate(memory).model_dump())


@router.patch("/{memory_id}", summary="更新记忆")
async def update_memory(
    memory_id: int,
    payload: MemoryUpdate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    memory = await db.get(UserMemory, memory_id)
    if not memory or memory.user_id != user.id:
        raise HTTPException(status_code=404, detail="记忆不存在")
    updates = payload.model_dump(exclude_unset=True)
    for k, v in updates.items():
        setattr(memory, k, v)
    await db.commit()
    await db.refresh(memory)
    return success(MemoryOut.model_validate(memory).model_dump())


@router.delete("/{memory_id}", summary="删除记忆")
async def delete_memory(
    memory_id: int,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    memory = await db.get(UserMemory, memory_id)
    if not memory or memory.user_id != user.id:
        raise HTTPException(status_code=404, detail="记忆不存在")
    await db.delete(memory)
    await db.commit()
    return success({"deleted": True})


@router.get("/rules", summary="获取规则拼接文本（供 chat.py 使用）")
async def get_rules_text(
    project_path: str | None = Query(None, description="项目路径（用于项目级规则）"),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    """获取当前用户/项目的规则拼接文本。

    拼接顺序：
      1. scope=rule（硬性规则，权重高的在前）
      2. scope=user（用户级偏好）
      3. scope=project（项目级规则，需匹配 project_path）
    """
    stmt = select(UserMemory).where(
        UserMemory.user_id == user.id,
        UserMemory.enabled == True,  # noqa: E712
    )
    if project_path:
        # 项目级：包含 scope=rule（全局硬规则）+ scope=user（全局偏好）+ scope=project（该项目）
        stmt = stmt.where(
            (UserMemory.scope == "rule")
            | (UserMemory.scope == "user")
            | ((UserMemory.scope == "project") & (UserMemory.project_path == project_path))
        )
    else:
        # 无 project_path：仅 rule + user
        stmt = stmt.where(
            (UserMemory.scope == "rule") | (UserMemory.scope == "user")
        )
    stmt = stmt.order_by(UserMemory.weight.desc(), UserMemory.created_at.desc())
    result = await db.execute(stmt)
    memories = result.scalars().all()

    if not memories:
        return success({"rules_text": "", "count": 0})

    # 拼接为 system prompt 末尾的 rules 段
    sections = {"rule": [], "user": [], "project": []}
    for m in memories:
        sections.setdefault(m.scope, []).append(f"- {m.content}")
    parts = []
    if sections["rule"]:
        parts.append("【硬性规则】\n" + "\n".join(sections["rule"]))
    if sections["user"]:
        parts.append("【用户偏好】\n" + "\n".join(sections["user"]))
    if sections["project"]:
        parts.append("【项目规则】\n" + "\n".join(sections["project"]))
    rules_text = "\n\n".join(parts)
    return success({"rules_text": rules_text, "count": len(memories)})


@router.post("/ai_call", summary="AI 调用 memory 工具")
async def ai_call_memory(
    payload: MemoryAICallRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    """AI 调用 memory 工具的统一入口。

    action 取值：
      - read: 读取记忆（按 scope + project_path + category 过滤）
      - write: 写入记忆
      - list: 列出记忆
      - delete: 删除记忆（需 memory_id）
    """
    action = payload.action
    if action == "read":
        stmt = select(UserMemory).where(
            UserMemory.user_id == user.id,
            UserMemory.enabled == True,  # noqa: E712
        )
        if payload.scope:
            stmt = stmt.where(UserMemory.scope == payload.scope)
        if payload.project_path:
            stmt = stmt.where(UserMemory.project_path == payload.project_path)
        if payload.category:
            stmt = stmt.where(UserMemory.category == payload.category)
        stmt = stmt.order_by(UserMemory.weight.desc()).limit(50)
        result = await db.execute(stmt)
        memories = result.scalars().all()
        return success(MemoryAICallResponse(
            action=action, success=True,
            data={"items": [MemoryOut.model_validate(m).model_dump() for m in memories], "count": len(memories)},
        ).model_dump())

    elif action == "list":
        stmt = select(UserMemory).where(UserMemory.user_id == user.id).order_by(UserMemory.created_at.desc())
        result = await db.execute(stmt)
        memories = result.scalars().all()
        return success(MemoryAICallResponse(
            action=action, success=True,
            data={"items": [MemoryOut.model_validate(m).model_dump() for m in memories], "count": len(memories)},
        ).model_dump())

    elif action == "write":
        if not payload.content:
            raise HTTPException(status_code=400, detail="write 操作需提供 content")
        memory = UserMemory(
            user_id=user.id,
            scope=payload.scope or "user",
            project_path=payload.project_path,
            category=payload.category or "preference",
            content=payload.content,
            source="ai",
            weight=50,
            enabled=True,
        )
        db.add(memory)
        await db.commit()
        await db.refresh(memory)
        logger.info(f"[Memory] AI 写入记忆 user={user.id}: {memory.content[:50]}")
        return success(MemoryAICallResponse(
            action=action, success=True,
            data=MemoryOut.model_validate(memory).model_dump(),
            message="记忆已写入",
        ).model_dump())

    elif action == "delete":
        if not payload.memory_id:
            raise HTTPException(status_code=400, detail="delete 操作需提供 memory_id")
        memory = await db.get(UserMemory, payload.memory_id)
        if not memory or memory.user_id != user.id:
            raise HTTPException(status_code=404, detail="记忆不存在")
        await db.delete(memory)
        await db.commit()
        return success(MemoryAICallResponse(
            action=action, success=True, message="记忆已删除",
        ).model_dump())

    else:
        raise HTTPException(status_code=400, detail=f"不支持的 action: {action}")
