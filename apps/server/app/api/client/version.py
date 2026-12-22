"""客户端版本检查接口（提示型更新推送）。

桌面客户端启动时与每 24h 轮询本接口：
- 后台「系统设置 · 更新推送」未启用或版本号为空 → has_update 恒 false
- 启用且 latest_version 高于客户端上报的 current_version → has_update true
- 强推（force）时客户端弹窗不可关闭，引导前往下载页手动安装

免登录（客户端可能在登录前就检查更新），不下发敏感信息。
"""

import re

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.settings import get_client_update
from app.database import get_async_db
from app.utils.response import success

router = APIRouter(prefix="/version", tags=["客户端-版本检查"])


def _parse_semver(v: str) -> tuple | None:
    """解析 semver 主三元组（忽略预发布/构建后缀），非法返回 None。"""
    m = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)(?:-[\w.]+)?", v.strip())
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)))


@router.get("/latest", summary="检查客户端更新")
async def check_latest_version(
    current: str = Query("", description="客户端当前版本号（如 0.1.0）"),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    """比较客户端版本与后台配置的最新版本。

    返回 has_update / latest_version / download_url / notes / force。
    后台未配置或客户端版本已是最新时 has_update=false，其余字段仍带出供展示。
    """
    config = await get_client_update(db)

    # 未启用或未填版本号：视为无更新（客户端据此完全静默）
    if not config.enabled or not config.latest_version.strip():
        return success({
            "has_update": False,
            "latest_version": "",
            "download_url": "",
            "notes": "",
            "force": False,
        })

    latest = _parse_semver(config.latest_version)
    if latest is None:
        # 后台误配了非法版本号：视为无更新，不阻塞客户端
        return success({
            "has_update": False,
            "latest_version": config.latest_version,
            "download_url": config.download_url,
            "notes": config.notes,
            "force": False,
        })

    current_tuple = _parse_semver(current) if current.strip() else (0, 0, 0)
    if current_tuple is None:
        # 客户端版本号不规范（如 dev 构建）：不提示更新，避免误报
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="current 版本号格式非法（需 semver，如 0.1.0）",
        )

    has_update = latest > current_tuple
    return success({
        "has_update": has_update,
        "latest_version": config.latest_version,
        "download_url": config.download_url,
        "notes": config.notes,
        "force": has_update and config.force,
    })
