"""MCP 服务器管理 API。

2026-10-30 本地直连改造：后端降级为纯配置/目录服务——
连接、工具列表、工具调用全部由客户端本地完成（Electron 主进程
electron/ipc/mcp.ts，三传输 SSE / Streamable HTTP / stdio）。

路由（剩余）：
  GET    /api/client/mcp                  列出当前用户的 MCP 服务器（env 解密为明文）
  POST   /api/client/mcp                  创建 MCP 服务器
  PATCH  /api/client/mcp/{server_id}     更新 MCP 服务器
  DELETE /api/client/mcp/{server_id}     删除 MCP 服务器
（连接/工具/调用三接口已删除，详见文末注释块）
"""

import json
import logging

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.database import get_async_db
from app.models.mcp_server import McpServer
from app.models.user import User
from app.schemas.mcp import (
    McpServerCreate,
    McpServerOut,
    McpServerUpdate,
)
from app.utils.crypto import decrypt, encrypt
from app.utils.response import success


def _decrypt_env(raw: str | None) -> dict | None:
    """解密并解析 MCP env 字段，失败时返回 None（兼容历史明文/损坏数据）。"""
    if not raw:
        return None
    try:
        return json.loads(decrypt(raw))
    except (json.JSONDecodeError, ValueError):
        # 密文无效（密钥变更或历史明文）：降级返回 None，避免阻断流程
        return None


def _server_out(server: McpServer) -> dict:
    """序列化 + env 解密为明文（2026-10-30 本地直连改造：客户端要用 env 建本地连接）。

    - 密文解密失败时尝试按明文 JSON 解析（历史数据可能未加密）
    - 都失败则置 None（连接时无环境变量，服务器自行报缺参）
    """
    out = McpServerOut.model_validate(server).model_dump()
    if server.env:
        env_dict = _decrypt_env(server.env)
        if env_dict is None:
            # 兼容历史明文
            try:
                json.loads(server.env)
                out["env"] = server.env
            except (json.JSONDecodeError, ValueError):
                out["env"] = None
        else:
            out["env"] = json.dumps(env_dict, ensure_ascii=False)
    else:
        out["env"] = None
    return out

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/mcp", tags=["客户端-MCP"])


@router.get("", summary="列出当前用户的 MCP 服务器")
async def list_mcp_servers(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    stmt = select(McpServer).where(McpServer.user_id == user.id).order_by(McpServer.created_at.desc())
    result = await db.execute(stmt)
    servers = result.scalars().all()
    return success({
        "items": [_server_out(s) for s in servers],
        "total": len(servers),
    })


@router.post("", summary="创建 MCP 服务器")
async def create_mcp_server(
    payload: McpServerCreate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    """创建 MCP 服务器。

    调用方：
    - 设置页 McpSettingsTab：用户手填 SSE/stdio 配置
    - 右侧面板 MCP 目录（McpCatalogPanel）：用户从预置 10 个常用 Server 一键添加，
      transport 固定为 stdio，args/env 均为 JSON 字符串（与 schema 一致）。

    字段约定（与 McpServerCreate schema 对齐）：
    - transport="stdio" 时 command 必填，args 为 JSON 数组字符串
    - transport="sse" 时 url 必填
    - env 为 JSON 对象字符串，写入前调用 encrypt 加密（P0 已实现，此处不改加密逻辑）
    """
    if payload.transport == "sse":
        if not payload.url:
            raise HTTPException(status_code=400, detail="SSE 模式必须提供 url")
    elif payload.transport == "stdio":
        if not payload.command:
            raise HTTPException(status_code=400, detail="stdio 模式必须提供 command")
    else:
        raise HTTPException(status_code=400, detail="不支持的传输类型")

    server = McpServer(
        user_id=user.id,
        name=payload.name,
        description=payload.description,
        transport=payload.transport,
        url=payload.url,
        command=payload.command,
        args=payload.args,
        # 写入前加密 env：数据库中只存密文，防止凭据泄露
        env=encrypt(payload.env) if payload.env else None,
        enabled=payload.enabled,
    )
    db.add(server)
    await db.commit()
    await db.refresh(server)
    logger.info(f"[MCP] 用户 {user.id} 创建服务器: {server.name} ({server.transport})")
    return success(_server_out(server))


@router.patch("/{server_id}", summary="更新 MCP 服务器")
async def update_mcp_server(
    server_id: int,
    payload: McpServerUpdate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    server = await db.get(McpServer, server_id)
    if not server or server.user_id != user.id:
        raise HTTPException(status_code=404, detail="MCP 服务器不存在")
    updates = payload.model_dump(exclude_unset=True)
    # env 字段写入前加密（仅当显式传入且非 None 时）
    if updates.get("env") is not None:
        updates["env"] = encrypt(updates["env"])
    for k, v in updates.items():
        setattr(server, k, v)
    await db.commit()
    await db.refresh(server)
    # 配置变更：通知客户端关闭本地连接（客户端 PATCH 后自行 mcpClose）
    return success(_server_out(server))


@router.delete("/{server_id}", summary="删除 MCP 服务器")
async def delete_mcp_server(
    server_id: int,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    server = await db.get(McpServer, server_id)
    if not server or server.user_id != user.id:
        raise HTTPException(status_code=404, detail="MCP 服务器不存在")
    await db.delete(server)
    await db.commit()
    logger.info(f"[MCP] 用户 {user.id} 删除服务器: {server.name}")
    return success({"deleted": True})


# ============================================================
# 2026-10-30 本地直连改造：以下三个接口已删除——
#   POST /{server_id}/connect   连接测试   → 客户端本地 mcpConnect（Electron 主进程）
#   GET  /tools                 工具 schema → 客户端本地 mcpListTools
#   POST /call_tool             工具调用   → 客户端本地 mcpCallTool
# 原因：云端代连是单点故障（后端不部署所有用户 MCP 不可用）、本地 stdio 型服务器
# 永远连不上、调用多绕一跳。后端降级为纯目录/配置服务（本文件剩余 CRUD + mcp_catalog）。
# mcp_client.py 已删除（2026-10-30）：连接池逻辑已由客户端本地实现取代
# （apps/desktop/electron/ipc/mcp.ts，三传输 + 连接池 + 自动重连）。
# ============================================================

