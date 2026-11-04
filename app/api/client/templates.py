"""模板库 API。

路由：
  GET    /api/client/templates                列出可用模板（系统预置 + 用户自定义，支持 mode/kind 过滤）
  POST   /api/client/templates                创建用户自定义模板（仅允许 prompt 类型）
  PATCH  /api/client/templates/{template_id}   更新模板（仅限自己创建的非系统模板）
  DELETE /api/client/templates/{template_id}  删除模板（仅限自己创建的非系统模板）
  POST   /api/client/templates/{template_id}/use   使用模板（累加 use_count，返回模板内容含 payload）
  GET    /api/client/templates/{template_id}/asset 下载模板资产（缩略图 / work_doc 模板文件）
"""

import logging
import mimetypes

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.storage import resolve_template_asset
from app.database import get_async_db
from app.models.template import Template
from app.models.user import User
from app.schemas.template import TemplateCreate, TemplateOut, TemplateUpdate
from app.utils.response import success

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/templates", tags=["客户端-模板"])


async def _get_visible_template(
    template_id: int, user: User, db: AsyncSession
) -> Template:
    """取当前用户可见（系统预置或本人创建）且启用的模板。"""
    template = await db.get(Template, template_id)
    if not template or not template.enabled:
        raise HTTPException(status_code=404, detail="模板不存在或已禁用")
    if not template.is_system and template.user_id != user.id:
        raise HTTPException(status_code=404, detail="模板不存在或已禁用")
    return template


@router.get("", summary="列出可用模板")
async def list_templates(
    mode: str | None = None,
    kind: str | None = None,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    """列出系统预置模板 + 当前用户自定义模板。

    Args:
        mode: 可选，按模式过滤（work/code/design）；为空返回所有模式
        kind: 可选，按模板类型过滤（prompt/work_doc/code_repo/design_graph）；
              为空返回全部类型（客户端按 kind 自行分流渲染）
    """
    stmt = select(Template).where(
        or_(
            Template.is_system == True,  # noqa: E712 系统预置
            Template.user_id == user.id,  # 用户自定义
        ),
        Template.enabled == True,  # noqa: E712
    )
    if mode:
        stmt = stmt.where((Template.mode == mode) | (Template.mode.is_(None)))
    if kind:
        stmt = stmt.where(Template.kind == kind)
    stmt = stmt.order_by(Template.sort_order.desc(), Template.use_count.desc(), Template.created_at.desc())
    result = await db.execute(stmt)
    templates = result.scalars().all()
    return success({
        "items": [TemplateOut.model_validate(t).model_dump() for t in templates],
        "total": len(templates),
    })


@router.post("", summary="创建用户自定义模板")
async def create_template(
    payload: TemplateCreate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    """创建用户自定义模板。

    用户侧仅允许 prompt 类型（"保存为模板"入口）；work_doc/code_repo/design_graph
    等内容模板由管理端上传维护，防止用户注入任意 git_url / 模板文件。
    传入的 kind/payload/thumb_url 一律忽略，强制降级为 prompt。
    """
    if payload.kind != "prompt":
        raise HTTPException(status_code=400, detail="用户自定义模板仅支持 prompt 类型")
    template = Template(
        user_id=user.id,
        name=payload.name,
        description=payload.description,
        mode=payload.mode,
        category=payload.category,
        icon=payload.icon,
        kind="prompt",
        prompt=payload.prompt,
        # M1 Agent 模板标签：AI 用法说明（展开注入给 LLM，告知套用场景）
        usage_hint=payload.usage_hint,
        initial_tools=payload.initial_tools,
        is_system=False,
        enabled=True,
    )
    db.add(template)
    await db.commit()
    await db.refresh(template)
    logger.info(f"[Template] 用户 {user.id} 创建模板: {template.name}")
    return success(TemplateOut.model_validate(template).model_dump())


@router.patch("/{template_id}", summary="更新模板")
async def update_template(
    template_id: int,
    payload: TemplateUpdate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    template = await db.get(Template, template_id)
    if not template or template.user_id != user.id:
        raise HTTPException(status_code=404, detail="模板不存在或无权修改")
    if template.is_system:
        raise HTTPException(status_code=403, detail="系统预置模板不可修改")
    # 用户侧模板类型不可变更（只允许编辑 prompt 类型的内容与元信息）
    forbidden = {"kind", "payload", "thumb_url"}
    updates = payload.model_dump(exclude_unset=True, exclude=forbidden)
    for k, v in updates.items():
        setattr(template, k, v)
    await db.commit()
    await db.refresh(template)
    return success(TemplateOut.model_validate(template).model_dump())


@router.delete("/{template_id}", summary="删除模板")
async def delete_template(
    template_id: int,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    template = await db.get(Template, template_id)
    if not template or template.user_id != user.id:
        raise HTTPException(status_code=404, detail="模板不存在或无权删除")
    if template.is_system:
        raise HTTPException(status_code=403, detail="系统预置模板不可删除")
    await db.delete(template)
    await db.commit()
    return success({"deleted": True})


@router.post("/{template_id}/use", summary="使用模板（累加 use_count）")
async def use_template(
    template_id: int,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    """使用模板：累加热度并返回完整模板（含 payload），客户端按 kind 分流执行做同款。"""
    template = await _get_visible_template(template_id, user, db)
    template.use_count = (template.use_count or 0) + 1
    await db.commit()
    await db.refresh(template)
    return success(TemplateOut.model_validate(template).model_dump())


@router.get("/{template_id}/asset", summary="下载模板资产")
async def get_template_asset(
    template_id: int,
    field: str = "thumb",
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> FileResponse:
    """下载模板资产文件（鉴权下载，不做公开静态挂载）。

    Args:
        field: thumb=缩略图（thumb_url）；file=work_doc 模板文件（payload.asset_url）
    """
    template = await _get_visible_template(template_id, user, db)
    if field == "thumb":
        rel = template.thumb_url
    elif field == "file":
        rel = (template.payload or {}).get("asset_url") if template.payload else None
    else:
        raise HTTPException(status_code=400, detail="field 仅支持 thumb / file")

    path = resolve_template_asset(rel)
    if path is None:
        raise HTTPException(status_code=404, detail="模板资产不存在")

    media_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    return FileResponse(
        path=path,
        media_type=media_type,
        filename=path.name,
        headers={"Content-Length": str(path.stat().st_size)},
    )
