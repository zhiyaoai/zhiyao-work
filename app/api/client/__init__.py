"""客户端接口包。

供 ZyWork 前端调用。
"""

from fastapi import APIRouter

from app.api.client import (
    agents,
    # 系统公告拉取（w3-4 公告推送）
    announcements,
    assets,
    auth,
    canvas,
    chat,
    # P3 增长闭环：每日签到接口
    checkin,
    credits,
    invite,
    mcp,
    # P5① MCP 市场目录（内置精选服务器元数据）
    mcp_catalog,
    memberships,
    memory,
    models,
    # P3 增长闭环：onboarding 新手任务奖励
    onboarding,
    payments,
    share,
    templates,
    tools,
    user,
    # 客户端版本检查（提示型更新推送）
    version,
    # P5② 匿名遥测接收（每日聚合指标）
    telemetry,
)

router = APIRouter(prefix="/client", tags=["客户端"])

router.include_router(auth.router)
router.include_router(user.router)
router.include_router(models.router)
router.include_router(chat.router)
router.include_router(memberships.router)
router.include_router(payments.router)
router.include_router(credits.router)
router.include_router(invite.router)
router.include_router(tools.router)
router.include_router(mcp.router)
router.include_router(mcp_catalog.router)
# P1 增强功能
router.include_router(agents.router)
router.include_router(share.router)
router.include_router(templates.router)
router.include_router(memory.router)
# P3 增长闭环：签到 + onboarding 任务（用户增长闭环核心）
router.include_router(checkin.router)
router.include_router(onboarding.router)
# Design 工作流画板执行层
router.include_router(canvas.router)
# 画板资产库（角色/场景/道具/风格，跨 board 复用）
router.include_router(assets.router)
# 系统公告拉取（w3-4 公告推送）
router.include_router(announcements.router)
# 客户端版本检查（提示型更新推送；免登录）
router.include_router(version.router)
# P5② 匿名遥测接收（免登录，无账号关联）
router.include_router(telemetry.router)
