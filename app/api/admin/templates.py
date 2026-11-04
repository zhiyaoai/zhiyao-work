"""模板管理接口（管理后台）。

管理端可查看全部模板（系统预置 + 用户自定义），支持搜索、编辑、删除、
创建系统预置模板（is_system=True，用户不可改不可删）。
内容模板（work_doc/code_repo/design_graph）的 payload / 缩略图 / 模板文件
均由本接口上传维护；work_doc 模板文件上传走 /upload 落盘 data/template_assets/。
普通用户的增删改走 /api/client/templates（仅能操作自己创建的非系统模板）。
"""

import re

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_admin_user
from app.core.storage import (
    ALLOWED_TEMPLATE_EXTS,
    MAX_TEMPLATE_ASSET_SIZE,
    save_template_asset,
)
from app.database import get_async_db
from app.models.template import Template
from app.models.user import User
from app.schemas.template import (
    TemplateAdminOut,
    TemplateBase,
    TemplateCreate,
    TemplateUpdate,
)
from app.utils.response import success

router = APIRouter(prefix="/templates", tags=["模板管理"])

# git 仓库地址白名单格式：https 明文仓库（防 shell 注入与本地协议走私）
_GIT_URL_PATTERN = re.compile(r"^https://[\w.-]+(:\d+)?/[\w./~-]+(\.git)?/?$")


def _validate_final_state(tpl: Template) -> None:
    """按最终状态跑 kind/payload 交叉校验（更新是部分提交，需合并后校验）。"""
    try:
        TemplateBase.model_validate({
            "name": tpl.name,
            "description": tpl.description,
            "mode": tpl.mode,
            "category": tpl.category,
            "icon": tpl.icon,
            "kind": tpl.kind,
            "prompt": tpl.prompt,
            "payload": tpl.payload,
            "thumb_url": tpl.thumb_url,
            "initial_tools": tpl.initial_tools,
        })
    except Exception as e:  # noqa: BLE001 统一转 400
        raise HTTPException(status_code=400, detail=f"模板内容校验失败: {e}") from e
    if tpl.kind == "code_repo":
        git_url = (tpl.payload or {}).get("git_url", "")
        if not _GIT_URL_PATTERN.match(str(git_url)):
            raise HTTPException(
                status_code=400,
                detail=f"git_url 非法（仅支持 https 仓库地址）: {git_url}",
            )


class VerifyBody(BaseModel):
    """code_repo 模板验证标记请求体。"""
    verified: bool = Field(True, description="是否标记为已验证（可信白名单）")


@router.get("", summary="模板列表（全部，支持关键字 / 归属用户过滤）")
async def list_templates(
    keyword: str | None = None,
    is_system: bool | None = None,
    kind: str | None = None,
    user_id: int | None = None,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """列出全部模板（系统预置 + 用户自定义），LEFT JOIN 用户表附创建者信息。"""
    stmt = select(Template, User.username, User.email).outerjoin(
        User, Template.user_id == User.id
    )
    if keyword:
        like = f"%{keyword}%"
        stmt = stmt.where(Template.name.like(like) | Template.description.like(like))
    if is_system is not None:
        stmt = stmt.where(Template.is_system == is_system)
    if kind:
        stmt = stmt.where(Template.kind == kind)
    if user_id is not None:
        stmt = stmt.where(Template.user_id == user_id)
    stmt = stmt.order_by(Template.is_system.desc(), Template.use_count.desc(), Template.created_at.desc())
    result = await db.execute(stmt)
    rows = result.all()
    items = []
    for tpl, username, email in rows:
        out = TemplateAdminOut.model_validate(tpl)
        out.username = username
        out.email = email
        items.append(out.model_dump(mode="json"))
    return success({"items": items, "total": len(items)})


@router.post("/upload", summary="上传模板资产文件")
async def upload_asset(
    file: UploadFile = File(...),
    _: User = Depends(get_admin_user),
) -> dict:
    """上传模板缩略图 / work_doc 模板文件，落盘 data/template_assets/。

    返回相对路径（如 "template_assets/tpl_a1b2c3d4.docx"），
    创建/编辑模板时填入 thumb_url 或 payload.asset_url。
    """
    orig_name = file.filename or "asset.bin"
    ext = "." + orig_name.rsplit(".", 1)[-1].lower() if "." in orig_name else ""
    if ext not in ALLOWED_TEMPLATE_EXTS:
        raise HTTPException(
            status_code=400,
            detail=f"不支持的文件格式: {ext}，仅支持 {', '.join(sorted(ALLOWED_TEMPLATE_EXTS))}",
        )
    content = await file.read()
    if len(content) > MAX_TEMPLATE_ASSET_SIZE:
        raise HTTPException(status_code=400, detail="文件大小不能超过 50MB")
    rel_url = save_template_asset(content, orig_name)
    return success({
        "url": rel_url,
        "filename": orig_name,
        "size": len(content),
        "mime_type": file.content_type or "application/octet-stream",
    }, message="上传成功")


@router.post("", summary="创建模板（默认系统预置，可指定归属用户）")
async def create_template(
    payload: TemplateCreate,
    user_id: int | None = None,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """管理员创建模板。

    - user_id=None：系统预置模板（is_system=True，用户不可改不可删）
    - user_id=N：以该用户身份代建自定义模板（is_system=False，等同用户自建）

    支持四种 kind：prompt（对话模板）/ work_doc（文档内容模板）/
    code_repo（git 项目模板）/ design_graph（画板工作流模板），
    内容载体由 TemplateCreate 的 kind/payload 交叉校验保证。
    """
    owner_id: int | None = None
    is_system = True
    if user_id is not None:
        target = await db.get(User, user_id)
        if not target:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="目标用户不存在")
        owner_id = user_id
        is_system = False
    tpl = Template(
        user_id=owner_id,
        name=payload.name,
        description=payload.description,
        mode=payload.mode,
        category=payload.category,
        icon=payload.icon,
        kind=payload.kind,
        prompt=payload.prompt,
        usage_hint=payload.usage_hint,
        payload=payload.payload,
        thumb_url=payload.thumb_url,
        initial_tools=payload.initial_tools,
        is_system=is_system,
        enabled=True,
    )
    _validate_final_state(tpl)
    db.add(tpl)
    await db.commit()
    await db.refresh(tpl)
    return success(TemplateAdminOut.model_validate(tpl).model_dump(mode="json"), message="创建成功")


@router.put("/{template_id}", summary="更新模板")
async def update_template(
    template_id: int,
    payload: TemplateUpdate,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    tpl = await db.get(Template, template_id)
    if not tpl:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="模板不存在")
    data = payload.model_dump(exclude_unset=True)
    for key, value in data.items():
        setattr(tpl, key, value)
    _validate_final_state(tpl)
    await db.commit()
    await db.refresh(tpl)
    return success(TemplateAdminOut.model_validate(tpl).model_dump(mode="json"), message="更新成功")


@router.post("/{template_id}/verify", summary="验证 code_repo 模板（可信白名单标记）")
async def verify_template(
    template_id: int,
    body: VerifyBody,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """把 code_repo 模板标记为已验证（verified=True），客户端仅对已验证仓库展示可执行。"""
    tpl = await db.get(Template, template_id)
    if not tpl:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="模板不存在")
    if tpl.kind != "code_repo":
        raise HTTPException(status_code=400, detail="仅 code_repo 模板支持验证操作")
    payload_dict = dict(tpl.payload or {})
    payload_dict["verified"] = body.verified
    tpl.payload = payload_dict
    await db.commit()
    await db.refresh(tpl)
    return success(TemplateAdminOut.model_validate(tpl).model_dump(mode="json"), message="操作成功")


@router.delete("/{template_id}", summary="删除模板")
async def delete_template(
    template_id: int,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    tpl = await db.get(Template, template_id)
    if not tpl:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="模板不存在")
    await db.delete(tpl)
    await db.commit()
    return success(message="删除成功")
