"""Agent 管理 API。

路由：
  GET    /api/client/agents                          列出当前用户的 Agent
  POST   /api/client/agents                          创建 Agent
  PATCH  /api/client/agents/{agent_id}               更新 Agent
  DELETE /api/client/agents/{agent_id}               删除 Agent
  POST   /api/client/agents/{agent_id}/call          子代理调用（主 Agent 委派子任务）
  POST   /api/client/agents/{agent_id}/share          生成分享码并标记为已分享
  GET    /api/client/agents/{agent_id}/share-link     查询当前 Agent 的分享码与链接
  GET    /api/client/agents/import/{share_code}       按分享码预览公开 Agent（不含创建者隐私）
  POST   /api/client/agents/import/{share_code}       把分享的 Agent 导入为当前用户副本
"""

import logging
import mimetypes
import secrets
import string

import httpx
from fastapi import APIRouter, Depends, File, Header, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.security import decode_token
from app.core.storage import (
    ALLOWED_AGENT_AVATAR_EXTS,
    MAX_AGENT_AVATAR_SIZE,
    resolve_agent_avatar,
    save_agent_avatar,
)
from app.database import get_async_db
from app.models.agent import Agent
from app.models.model_config import ModelConfig
from app.models.user import User
from app.schemas.agent import (
    AgentCallRequest,
    AgentCallResponse,
    AgentCreate,
    AgentImportOut,
    AgentOut,
    AgentShareOut,
    AgentUpdate,
)
from app.utils.response import success

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/agents", tags=["客户端-Agent"])

# 分享码字符集：去掉易混字符（0/O、1/I/l），降低手输错误率
_SHARE_CODE_ALPHABET = string.ascii_uppercase.replace("O", "").replace("I", "") + string.digits.replace("0", "").replace("1", "")
# 分享码长度：6 位（任务规范要求）
_SHARE_CODE_LENGTH = 6


def _gen_share_code() -> str:
    """生成 6 位随机分享码（大小写字母+数字，去除易混字符）。"""
    return "".join(secrets.choice(_SHARE_CODE_ALPHABET) for _ in range(_SHARE_CODE_LENGTH))


@router.post("/upload", summary="上传智能体头像")
async def upload_agent_avatar(
    file: UploadFile = File(...),
    user: User = Depends(get_current_user),
) -> dict:
    """当前用户上传智能体头像图片，落盘 data/agent_avatars/。

    返回相对路径（如 "agent_avatars/av_a1b2c3d4.png"），编辑智能体时填入
    icon/avatar 字段；<img> 经 /api/client/agents/asset?token= 取图。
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


@router.get("/asset", summary="下载 Agent 头像资产")
async def get_agent_avatar_asset(
    path: str = Query(..., description="头像相对路径（agent_avatars/xxx.png）"),
    token: str | None = Query(None, description="访问令牌（<img> 标签无法携带 Authorization 头时的备选通道，仅本端点支持）"),
    authorization: str | None = Header(default=None),
    db: AsyncSession = Depends(get_async_db),
) -> FileResponse:
    """鉴权下载 Agent 头像（后台管理上传的默认头像，不做公开静态挂载）。

    支持 query token：头像由 <img src> 直接加载，无法携带自定义 header，
    故除 Authorization 头外额外接受 ?token= 参数（仅此低敏感资源端点开放）。
    """
    raw = token
    if not raw and authorization and authorization.startswith("Bearer "):
        raw = authorization.split(" ", 1)[1]
    if not raw:
        raise HTTPException(status_code=401, detail="未提供有效的认证凭据")
    try:
        payload = decode_token(raw)
    except Exception:
        raise HTTPException(status_code=401, detail="无效的认证凭据")
    user_id = payload.get("sub")
    user = await db.get(User, int(user_id)) if user_id else None
    if not user or user.status != "active":
        raise HTTPException(status_code=401, detail="无效的认证凭据")

    resolved = resolve_agent_avatar(path)
    if resolved is None:
        raise HTTPException(status_code=404, detail="头像资产不存在")
    media_type = mimetypes.guess_type(resolved.name)[0] or "application/octet-stream"
    return FileResponse(path=resolved, media_type=media_type, filename=resolved.name)


@router.get("", summary="列出当前用户的 Agent")
async def list_agents(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    # 兜底发放默认智能体（2026-09 服务端蓝本化）：注册时发放失败、或前端硬编码
    # seed 时代注册的老用户（default_agents_seeded=False 且已有 agent 判重跳过），
    # 拉列表时补发。幂等：已置位直接跳过；同名 agent/模板不重复创建
    try:
        from app.core.agent_seed import ensure_default_agents
        await ensure_default_agents(db, user)
        await db.commit()
        await db.refresh(user)
    except Exception:  # noqa: BLE001 失败不阻塞列表返回
        await db.rollback()

    stmt = select(Agent).where(Agent.user_id == user.id).order_by(Agent.created_at.desc())
    result = await db.execute(stmt)
    agents = result.scalars().all()
    return success({
        "items": [AgentOut.model_validate(a).model_dump() for a in agents],
        "total": len(agents),
    })


@router.post("", summary="创建 Agent")
async def create_agent(
    payload: AgentCreate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    # 检查同名
    existing = await db.execute(
        select(Agent).where(Agent.user_id == user.id, Agent.name == payload.name)
    )
    if existing.scalar_one_or_none():
        raise HTTPException(status_code=400, detail="Agent 名称已存在")

    agent = Agent(
        user_id=user.id,
        name=payload.name,
        job_title=payload.job_title,
        description=payload.description,
        trigger=payload.trigger or payload.name,
        system_prompt=payload.system_prompt,
        enabled_tools=payload.enabled_tools,
        allowed_mcp=payload.allowed_mcp,
        # 新增字段透传：MCP 服务器 ID 列表 / 图标 / 推荐模型 / 模式
        mcp_server_ids=payload.mcp_server_ids,
        avatar=payload.avatar,
        icon=payload.icon,
        model_id=payload.model_id,
        mode=payload.mode,
        enabled=payload.enabled,
    )
    db.add(agent)
    await db.commit()
    await db.refresh(agent)
    logger.info(f"[Agent] 用户 {user.id} 创建 Agent: {agent.name}")
    return success(AgentOut.model_validate(agent).model_dump())


@router.patch("/{agent_id}", summary="更新 Agent")
async def update_agent(
    agent_id: int,
    payload: AgentUpdate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    agent = await db.get(Agent, agent_id)
    if not agent or agent.user_id != user.id:
        raise HTTPException(status_code=404, detail="Agent 不存在")
    updates = payload.model_dump(exclude_unset=True)
    for k, v in updates.items():
        setattr(agent, k, v)
    await db.commit()
    await db.refresh(agent)
    return success(AgentOut.model_validate(agent).model_dump())


@router.delete("/{agent_id}", summary="删除 Agent")
async def delete_agent(
    agent_id: int,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    agent = await db.get(Agent, agent_id)
    if not agent or agent.user_id != user.id:
        raise HTTPException(status_code=404, detail="Agent 不存在")
    await db.delete(agent)
    await db.commit()
    logger.info(f"[Agent] 用户 {user.id} 删除 Agent: {agent.name}")
    return success({"deleted": True})


@router.post("/{agent_id}/call", summary="子代理调用（真子推理）")
async def call_agent(
    agent_id: int,
    payload: AgentCallRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    """子代理调用（主 Agent 委派子任务，多 agent 编排的最小单元）。

    P2 真子推理（第六十七轮）：按 agent 的推荐模型（无则回退默认 chat 模型）发起
    独立 LLM 请求——system=agent 人设、user=委派 prompt，返回真实推理结果文本。
    子推理为纯文本轮（无工具循环），保持委派轻量；主 Agent 拿到结果自行整合。
    """
    agent = await db.get(Agent, agent_id)
    if not agent or agent.user_id != user.id:
        raise HTTPException(status_code=404, detail="Agent 不存在")
    if not agent.enabled:
        raise HTTPException(status_code=400, detail="Agent 已禁用")

    # 累加调用次数（原子 UPDATE 防并发竞态）
    from sqlalchemy import text as sa_text
    await db.execute(
        sa_text("UPDATE agents SET call_count = COALESCE(call_count, 0) + 1 WHERE id = :aid"),
        {"aid": agent.id},
    )
    await db.commit()

    # 解析模型：agent.model_id 优先，否则回退默认/首个可用 chat 模型
    config = None
    if agent.model_id:
        result = await db.execute(select(ModelConfig).where(ModelConfig.id == agent.model_id))
        config = result.scalar_one_or_none()
    if config is None:
        result = await db.execute(
            select(ModelConfig)
            .where(ModelConfig.model_type == "chat", ModelConfig.status == "active")
            .order_by(ModelConfig.is_default.desc(), ModelConfig.id)
            .limit(1)
        )
        config = result.scalar_one_or_none()
    if config is None or not config.base_url:
        raise HTTPException(status_code=400, detail="无可用对话模型：请先在后台配置启用 chat 模型，或给该 Agent 指定模型")

    api_key = config.api_key or ""
    if not api_key and config.api_keys:
        first = config.api_keys[0] if isinstance(config.api_keys, list) else None
        if isinstance(first, dict):
            api_key = str(first.get("key") or "")

    messages: list[dict] = [{"role": "system", "content": agent.system_prompt}]
    if payload.context:
        context_text = (
            payload.context if isinstance(payload.context, str)
            else str(payload.context)
        )
        # context 上限 48000（2026-10 调研员改造放宽，原 4000）：
        # 调研员（researcher）是纯文本轮，无法自读文件——调用端把委派 prompt 涉及的
        # 项目文件内容内联进 context（客户端封顶 48000 字符），此处须同口径放行，
        # 否则内联文件内容在 4000 处被截断、调研员拿到的仍是残缺原文。
        # 48000 字符 ≈ 24K-32K token，对 128K+ 窗口的 chat 模型安全。
        messages.append({"role": "user", "content": f"上下文参考：\n{context_text[:48000]}"})
    messages.append({"role": "user", "content": payload.prompt})

    upstream_payload = {
        "model": config.model_name,
        "messages": messages,
        "stream": False,
    }
    url = f"{config.base_url.rstrip('/')}/chat/completions"
    try:
        async with httpx.AsyncClient(timeout=180) as client:
            resp = await client.post(
                url,
                json=upstream_payload,
                headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            )
        resp.raise_for_status()
        data = resp.json()
    except httpx.HTTPStatusError as e:
        raise HTTPException(
            status_code=502,
            detail=f"子 Agent 上游调用失败 HTTP {e.response.status_code}: {e.response.text[:200]}",
        )
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"子 Agent 调用异常: {e}")

    choices = data.get("choices") or []
    message = (choices[0].get("message") or {}) if choices else {}
    result_text = str(message.get("content") or "").strip()
    if not result_text:
        raise HTTPException(status_code=502, detail=f"子 Agent 未返回内容: {str(data)[:300]}")

    logger.info(f"[Agent] 子代理真推理: user={user.id} agent={agent.name} model={config.model_name} tokens={data.get('usage', {}).get('total_tokens')}")

    return success({
        "agent_id": agent.id,
        "agent_name": agent.name,
        "model": config.model_name,
        "result_text": result_text,
        "usage": data.get("usage") or {},
    })


# ============ 分享 / 导入 ============


@router.post("/{agent_id}/share", summary="生成分享码并标记为已分享")
async def share_agent(
    agent_id: int,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    """生成 6 位随机 shareCode，标记 isShared=True，返回 { shareCode, expiresAt }。

    若已分享则沿用旧 share_code（保持链接稳定，避免每次分享都失效旧链接）。
    冲突处理：极小概率生成的 share_code 与他人重复，循环重试至唯一。
    """
    agent = await db.get(Agent, agent_id)
    if not agent or agent.user_id != user.id:
        raise HTTPException(status_code=404, detail="Agent 不存在")

    # 已分享且 share_code 仍在：直接返回，保持链接稳定
    if agent.is_shared and agent.share_code:
        return success(AgentShareOut(
            share_code=agent.share_code,
            share_url=f"/agents/import/{agent.share_code}",
            expires_at=None,
        ).model_dump())

    # 生成全局唯一的 6 位分享码（极小概率冲突时循环重试）
    for _ in range(8):
        code = _gen_share_code()
        exist = await db.execute(select(Agent).where(Agent.share_code == code))
        if not exist.scalar_one_or_none():
            break
    else:
        # 8 次仍冲突（理论上不会发生）：返回 500 提示重试
        raise HTTPException(status_code=500, detail="生成分享码失败，请重试")

    agent.is_shared = True
    agent.share_code = code
    await db.commit()
    logger.info(f"[Agent] 用户 {user.id} 分享 Agent {agent.name}: code={code}")
    return success(AgentShareOut(
        share_code=code,
        share_url=f"/agents/import/{code}",
        expires_at=None,
    ).model_dump())


@router.get("/{agent_id}/share-link", summary="返回当前 Agent 的分享码和链接")
async def get_share_link(
    agent_id: int,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    """返回当前 Agent 的分享码和链接。

    未分享时返回 404 提示用户先调用 POST /share 生成分享码。
    """
    agent = await db.get(Agent, agent_id)
    if not agent or agent.user_id != user.id:
        raise HTTPException(status_code=404, detail="Agent 不存在")
    if not agent.is_shared or not agent.share_code:
        raise HTTPException(status_code=404, detail="Agent 未分享，请先调用分享接口生成分享码")
    return success(AgentShareOut(
        share_code=agent.share_code,
        share_url=f"/agents/import/{agent.share_code}",
        expires_at=None,
    ).model_dump())


@router.get("/import/{share_code}", summary="按分享码预览公开 Agent")
async def preview_shared_agent(
    share_code: str,
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    """按 shareCode 查询共享的 Agent，返回详情（不含创建者隐私）。

    仅暴露对外公开字段（name/description/system_prompt/icon/model_id/mode/mcp_server_ids 等），
    user_id 等隐私字段不返回。前端拿到后展示预览，确认后 POST 同 URL 完成导入。
    """
    result = await db.execute(
        select(Agent).where(Agent.share_code == share_code, Agent.is_shared.is_(True))
    )
    agent = result.scalar_one_or_none()
    if not agent:
        raise HTTPException(status_code=404, detail="分享码无效或已失效")

    # 仅返回对外公开字段，剥离 user_id 等隐私
    return success(AgentImportOut(
        code=share_code,
        name=agent.name,
        description=agent.description,
        system_prompt=agent.system_prompt,
        icon=agent.icon or agent.avatar,
        model_id=agent.model_id,
        mode=agent.mode,
        mcp_server_ids=agent.mcp_server_ids,
        enabled_tools=agent.enabled_tools,
        allowed_mcp=agent.allowed_mcp,
        expires_at=None,
    ).model_dump())


@router.post("/import/{share_code}", summary="把共享 Agent 导入到当前用户")
async def import_shared_agent(
    share_code: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    """把共享 Agent 导入到当前用户（创建副本，isShared=False）。

    - 创建者为当前用户（user_id = 当前用户）
    - 副本 is_shared = False、share_code = NULL（不连带分享权限）
    - 名称冲突时自动加后缀（如 `FrontendAgent (导入副本)` / `FrontendAgent (导入副本 2)`）
    """
    result = await db.execute(
        select(Agent).where(Agent.share_code == share_code, Agent.is_shared.is_(True))
    )
    src = result.scalar_one_or_none()
    if not src:
        raise HTTPException(status_code=404, detail="分享码无效或已失效")

    # 名称冲突处理：自动追加后缀
    base_name = src.name
    new_name = f"{base_name} (导入副本)"
    seq = 2
    while True:
        exist = await db.execute(
            select(Agent).where(Agent.user_id == user.id, Agent.name == new_name)
        )
        if not exist.scalar_one_or_none():
            break
        new_name = f"{base_name} (导入副本 {seq})"
        seq += 1
        if seq > 99:
            # 防止极端死循环
            raise HTTPException(status_code=409, detail="同名 Agent 过多，请重命名后重试")

    # 创建副本：复制全部内容字段，但重置分享状态与统计
    clone = Agent(
        user_id=user.id,
        name=new_name,
        job_title=src.job_title,
        description=src.description,
        trigger=new_name,
        system_prompt=src.system_prompt,
        enabled_tools=src.enabled_tools,
        allowed_mcp=src.allowed_mcp,
        mcp_server_ids=src.mcp_server_ids,
        avatar=src.avatar,
        icon=src.icon or src.avatar,
        model_id=src.model_id,
        mode=src.mode,
        enabled=True,
        # 副本不连带分享权限：导入者若想分享需自己重新生成
        is_shared=False,
        share_code=None,
        call_count=0,
    )
    db.add(clone)
    await db.commit()
    await db.refresh(clone)
    logger.info(f"[Agent] 用户 {user.id} 通过分享码 {share_code} 导入 Agent 副本: {clone.name}")
    return success(AgentOut.model_validate(clone).model_dump())
