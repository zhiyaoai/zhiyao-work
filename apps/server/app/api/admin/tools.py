"""工具管理（admin）：客户端上报的工具目录读取。

客户端登录后 POST /api/client/tools/catalog-report 上报全量工具目录
（画板模式 schema 派生，definitions.ts getToolCatalog），后端存
data/tool_catalog.json；本路由供 admin 工具管理页拉取展示——
目录与客户端工具定义单源同步，消除前后台双维护遗漏。
"""

import json
import logging
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_admin_user
from app.database import get_async_db
from app.models.user import User
from app.utils.response import success

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/tools", tags=["工具管理"])

TOOL_CATALOG_FILE = Path("data") / "tool_catalog.json"


@router.get("/catalog", summary="获取客户端上报的工具目录")
async def get_tool_catalog(
    db: AsyncSession = Depends(get_async_db),
    admin: User = Depends(get_admin_user),
) -> dict:
    """读取最近一次客户端上报的工具目录快照。

    返回结构：
      {
        "client_version": "1.2.0",
        "reported_at": "2025-...T...Z",
        "total_tools": 48,
        "groups": [{"group": "文件操作", "tools": [{"name": "create_file", "label": "创建文件", "description": "..."}]}]
      }

    无快照（客户端从未上报）时 groups 返回空数组，前端降级到内置静态目录。
    """
    _ = (db, admin)  # 依赖注入即完成鉴权/会话管理，本体只读文件
    if not TOOL_CATALOG_FILE.exists():
        return success({
            "client_version": None,
            "reported_at": None,
            "total_tools": 0,
            "groups": [],
        })
    try:
        data = json.loads(TOOL_CATALOG_FILE.read_text(encoding="utf-8"))
        return success({
            "client_version": data.get("client_version"),
            "reported_at": data.get("reported_at"),
            "total_tools": data.get("total_tools", 0),
            "groups": data.get("groups", []),
        })
    except Exception as e:
        logger.exception("[admin tools] 读取工具目录失败")
        raise HTTPException(status_code=500, detail=f"工具目录读取失败: {e}")
