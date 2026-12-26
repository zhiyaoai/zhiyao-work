"""对话分享管理 API。

路由：
  GET    /api/client/share                列出我的分享
  POST   /api/client/share                创建分享
  DELETE /api/client/share/{share_id}     删除分享
  PATCH  /api/client/share/{share_id}     更新分享（关闭/修改标题）
  GET    /api/client/share/{token}        公开访问分享内容（免登录）
  GET    /api/share/{token}               公开访问分享的静态 HTML（免登录，子路径）
"""

import logging
import secrets

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import HTMLResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.database import AsyncSessionLocal, get_async_db
from app.models.share_session import ShareSession
from app.models.user import User
from app.schemas.share import ShareCreate, ShareOut, SharePublic, ShareUpdate
from app.utils.response import success

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/share", tags=["客户端-分享"])


def _generate_token() -> str:
    """生成 16 位 URL-safe token。"""
    return secrets.token_urlsafe(12)[:16]


@router.get("", summary="列出我的分享")
async def list_shares(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    stmt = select(ShareSession).where(ShareSession.user_id == user.id).order_by(
        ShareSession.created_at.desc()
    )
    result = await db.execute(stmt)
    shares = result.scalars().all()
    return success({
        "items": [ShareOut.model_validate(s).model_dump() for s in shares],
        "total": len(shares),
    })


@router.post("", summary="创建分享")
async def create_share(
    payload: ShareCreate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    if not payload.messages:
        raise HTTPException(status_code=400, detail="消息列表不能为空")

    share = ShareSession(
        token=_generate_token(),
        user_id=user.id,
        conversation_id=payload.conversation_id,
        title=payload.title[:120],
        messages=payload.messages,
        model_name=payload.model_name,
        mode=payload.mode,
        expires_at=payload.expires_at,
    )
    db.add(share)
    await db.commit()
    await db.refresh(share)
    logger.info(f"[Share] 用户 {user.id} 创建分享: {share.token}")
    return success(ShareOut.model_validate(share).model_dump())


@router.delete("/{share_id}", summary="删除分享")
async def delete_share(
    share_id: int,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    share = await db.get(ShareSession, share_id)
    if not share or share.user_id != user.id:
        raise HTTPException(status_code=404, detail="分享不存在")
    await db.delete(share)
    await db.commit()
    return success({"deleted": True})


@router.patch("/{share_id}", summary="更新分享")
async def update_share(
    share_id: int,
    payload: ShareUpdate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    share = await db.get(ShareSession, share_id)
    if not share or share.user_id != user.id:
        raise HTTPException(status_code=404, detail="分享不存在")
    updates = payload.model_dump(exclude_unset=True)
    for k, v in updates.items():
        setattr(share, k, v)
    await db.commit()
    await db.refresh(share)
    return success(ShareOut.model_validate(share).model_dump())


@router.get("/{token}", summary="公开访问分享内容（JSON）")
async def get_share_public(token: str) -> dict:
    """公开访问分享内容（免登录，返回 JSON）。

    前端用此端点拿数据自行渲染；如需 SEO 友好的 HTML，访问 /api/share/{token}/html。
    """
    async with AsyncSessionLocal() as db:
        result = await db.execute(select(ShareSession).where(ShareSession.token == token))
        share = result.scalar_one_or_none()
        if not share or not share.enabled:
            raise HTTPException(status_code=404, detail="分享不存在或已关闭")
        # 检查失效时间
        from datetime import datetime
        if share.expires_at and share.expires_at < datetime.now():
            raise HTTPException(status_code=410, detail="分享已过期")

        # 累加浏览次数
        share.view_count = (share.view_count or 0) + 1
        await db.commit()

        return success(SharePublic(
            token=share.token,
            title=share.title,
            messages=share.messages,
            model_name=share.model_name,
            mode=share.mode,
            view_count=share.view_count,
            created_at=share.created_at,
        ).model_dump())


@router.get("/{token}/html", summary="公开访问分享的静态 HTML", response_class=HTMLResponse)
async def get_share_html(token: str) -> str:
    """渲染分享内容为静态 HTML（免登录，可用于 SEO 和朋友圈转发）。"""
    async with AsyncSessionLocal() as db:
        result = await db.execute(select(ShareSession).where(ShareSession.token == token))
        share = result.scalar_one_or_none()
        if not share or not share.enabled:
            return "<h1>分享不存在或已关闭</h1>"
        from datetime import datetime
        if share.expires_at and share.expires_at < datetime.now():
            return "<h1>分享已过期</h1>"

        # 累加浏览次数
        share.view_count = (share.view_count or 0) + 1
        await db.commit()

        # 渲染为简单 HTML
        msgs_html = []
        for m in share.messages:
            role = m.get("role", "user")
            content = (m.get("content") or "").replace("<", "&lt;").replace(">", "&gt;").replace("\n", "<br>")
            role_label = {"user": "用户", "assistant": "AI", "system": "系统"}.get(role, role)
            bg = "#f5f5f5" if role == "user" else "#e8f4ff"
            msgs_html.append(
                f'<div style="background:{bg};padding:12px;margin:8px 0;border-radius:8px;">'
                f'<div style="font-size:12px;color:#888;margin-bottom:4px;">{role_label}</div>'
                f'<div>{content}</div>'
                f'</div>'
            )
        return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>{share.title}</title>
<style>
body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
       max-width: 800px; margin: 0 auto; padding: 20px; background: #fafafa; }}
h1 {{ font-size: 20px; color: #333; }}
.meta {{ font-size: 12px; color: #999; margin-bottom: 20px; }}
</style>
</head>
<body>
<h1>{share.title}</h1>
<div class="meta">
  {'由 ' + share.model_name + ' 生成' if share.model_name else ''}
  {' · ' + share.mode + ' 模式' if share.mode else ''}
  · 浏览 {share.view_count} 次
  · 创建于 {share.created_at.strftime('%Y-%m-%d')}
</div>
{''.join(msgs_html)}
<div style="text-align:center;margin-top:40px;color:#999;font-size:12px;">
  由 Zhiyao Work 生成 · <a href="/">立即体验</a>
</div>
</body>
</html>"""
