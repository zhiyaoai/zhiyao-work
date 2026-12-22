"""管理后台接口包。

聚合所有管理后台子路由。
"""

from fastapi import APIRouter

from app.api.admin import (
    agent_blueprints,
    agents,
    # 系统公告管理（w3-4 公告推送）
    announcements,
    conversations,
    credits,
    dashboard,
    invites,
    key_health,
    memberships,
    mode_config,
    models,
    payments,
    redemption,
    settings,
    templates,
    tools,
    users,
)

router = APIRouter(prefix="/admin", tags=["管理后台"])

router.include_router(users.router)
router.include_router(memberships.router)
router.include_router(payments.router)
router.include_router(models.router)
router.include_router(dashboard.router)
router.include_router(conversations.router)
router.include_router(credits.router)
# 新增运营相关路由
router.include_router(settings.router)
router.include_router(redemption.router)
router.include_router(invites.router)
router.include_router(mode_config.router)
# 智能体管理 + 模板管理 + 默认智能体蓝本（注册种子）
router.include_router(agents.router)
router.include_router(templates.router)
router.include_router(agent_blueprints.router)
# Key 池健康监控：调用曲线 + 错误率 + 告警配置
router.include_router(key_health.router)
# 系统公告管理（w3-4 公告推送）
router.include_router(announcements.router)
# 工具管理：客户端上报的工具目录（画板模式全量 schema 单源派生）
router.include_router(tools.router)
