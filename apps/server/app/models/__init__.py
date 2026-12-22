"""SQLAlchemy 模型包。

汇总导出所有 ORM 模型，便于数据库初始化与导入。
"""

from app.models.agent import Agent
# 系统公告：管理后台发布，客户端登录后拉取（w3-4 公告推送）
from app.models.announcement import Announcement
from app.models.audit import AdminAuditLog
# 画板资产库：全局角色/场景/道具/风格资产，跨 board 复用，绑定一致性配置
from app.models.canvas_asset import CanvasAsset
# P3 增长闭环：签到记录模型，供 checkin API 与 onboarding 检测引用
from app.models.checkin import CheckinRecord
from app.models.conversation import Conversation, Message
from app.models.credit import CreditLog, CreditPackage
from app.models.invite import InviteRelation
# Key 池健康监控：调用记录 + 告警规则 + 告警历史
from app.models.key_health import AlertRecord, AlertRule, KeyCallLog
from app.models.mcp_server import McpServer
from app.models.membership import Membership
from app.models.mode_config import ModeConfig
from app.models.model_config import ModelConfig
from app.models.payment import PaymentConfig, PaymentOrder
from app.models.redemption import RedemptionCode, RedemptionCodeUse
from app.models.share_session import ShareSession
from app.models.system_setting import SystemSetting
from app.models.template import Template
from app.models.user import User
from app.models.user_memory import UserMemory

__all__ = [
    "User",
    "Membership",
    "Announcement",
    "PaymentConfig",
    "PaymentOrder",
    "ModelConfig",
    "ModeConfig",
    "Conversation",
    "Message",
    "CreditLog",
    "CreditPackage",
    "SystemSetting",
    "InviteRelation",
    "RedemptionCode",
    "RedemptionCodeUse",
    "McpServer",
    "Agent",
    "ShareSession",
    "Template",
    "UserMemory",
    "AdminAuditLog",
    # 画板资产库
    "CanvasAsset",
    # P3 增长闭环
    "CheckinRecord",
    # Key 池健康监控
    "KeyCallLog",
    "AlertRule",
    "AlertRecord",
]
