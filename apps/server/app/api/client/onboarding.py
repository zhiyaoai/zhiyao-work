"""客户端 onboarding 任务奖励接口。

引导新用户完成关键动作（首次对话、创建 Agent、绑定 MCP、首次购买、连续签到），
每完成一项发放 20 积分，提升新用户激活率与留存。

任务定义（硬编码 5 项）：
- first_chat：首次对话（查询用户是否有 Conversation 记录）
- create_agent：创建 Agent（查询用户是否有 Agent 记录）
- bind_mcp：绑定 MCP（查询用户是否有 McpServer 记录）
- first_purchase：首次积分购买（查询用户是否有 status=paid 的 PaymentOrder）
- checkin_3days：连续签到 3 天（查询 CheckinRecord 连续 3 天记录）

幂等设计：完成状态通过 CreditLog.detail.onboarding_task 标记查询，
已完成任务再次调用完成接口返回 409。
"""

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.credits import recharge_credits
from app.database import get_async_db
from app.models.agent import Agent
from app.models.checkin import CheckinRecord
from app.models.conversation import Conversation
from app.models.credit import CreditLog
from app.models.mcp_server import McpServer
from app.models.payment import PaymentOrder
from app.models.user import User
from app.utils.response import success

router = APIRouter(prefix="/onboarding", tags=["客户端-新手任务"])

# 每项任务奖励积分
_TASK_REWARD = 20

# onboarding 任务定义（顺序即展示顺序）
# key / 标题 / 描述 / 完成条件描述
_TASK_DEFINITIONS = [
    {
        "key": "first_chat",
        "title": "首次对话",
        "description": "完成一次 AI 对话，体验 Zhiyao Work 编程能力",
        "hint": "在 AI 面板发送一条消息",
    },
    {
        "key": "create_agent",
        "title": "创建 Agent",
        "description": "自定义一个专属 Agent，定义人设与工具集",
        "hint": "前往 Settings → 我的 Agents 创建",
    },
    {
        "key": "bind_mcp",
        "title": "绑定 MCP",
        "description": "注册一个 MCP 服务器，扩展 AI 工具能力",
        "hint": "前往 Settings → MCP 服务器添加",
    },
    {
        "key": "first_purchase",
        "title": "首次积分购买",
        "description": "购买积分包或会员，获取更多对话额度",
        "hint": "前往充值页面购买",
    },
    {
        "key": "checkin_3days",
        "title": "连续签到 3 天",
        "description": "连续 3 天完成每日签到，培养使用习惯",
        "hint": "每天点击签到按钮",
    },
]

# 任务 key 集合（用于校验路径参数）
_TASK_KEYS = {t["key"] for t in _TASK_DEFINITIONS}


async def _is_task_completed(db: AsyncSession, user_id: int, task_key: str) -> bool:
    """查询某项 onboarding 任务是否已完成。

    通过 CreditLog.detail.onboarding_task 标记判断（recharge_credits 写入的 detail）。
    detail 为 JSON 字段，用 MySQL JSON_CONTAINS 函数精确匹配 key/value。
    """
    # MySQL JSON 查询：detail->'$.onboarding_task' = :task_key
    from sqlalchemy import text
    result = await db.execute(
        text(
            "SELECT COUNT(*) FROM credit_logs "
            "WHERE user_id = :uid AND source = 'signup_bonus' "
            "AND JSON_EXTRACT(detail, '$.onboarding_task') = :task_key"
        ),
        {"uid": user_id, "task_key": task_key},
    )
    count = result.scalar() or 0
    return count > 0


async def _check_task_condition(db: AsyncSession, user_id: int, task_key: str) -> bool:
    """根据任务 key 检测用户是否已满足完成条件。

    各任务检测逻辑：
    - first_chat：用户是否有 Conversation 记录
    - create_agent：用户是否有 Agent 记录
    - bind_mcp：用户是否有 McpServer 记录
    - first_purchase：用户是否有 status=paid 的 PaymentOrder
    - checkin_3days：用户是否有连续 3 天的 CheckinRecord
      （判定：今日或昨日为基准，向前回溯有 3 天连续签到）
    """
    if task_key == "first_chat":
        count = await db.scalar(
            select(Conversation).where(Conversation.user_id == user_id).limit(1)
        )
        return count is not None

    if task_key == "create_agent":
        count = await db.scalar(
            select(Agent).where(Agent.user_id == user_id).limit(1)
        )
        return count is not None

    if task_key == "bind_mcp":
        count = await db.scalar(
            select(McpServer).where(McpServer.user_id == user_id).limit(1)
        )
        return count is not None

    if task_key == "first_purchase":
        count = await db.scalar(
            select(PaymentOrder).where(
                PaymentOrder.user_id == user_id,
                PaymentOrder.status == "paid",
            ).limit(1)
        )
        return count is not None

    if task_key == "checkin_3days":
        # 连续 3 天签到：取最近 3 条签到记录，验证日期是否连续（今日/昨日往前回溯）
        from datetime import date, timedelta
        today = date.today()
        # 检查最近 3 天是否每天都签到（以今日为基准，或以昨日为基准，兼容今日尚未签到）
        # 简化判定：今日往前回溯连续 3 天有签到，或昨日往前回溯连续 3 天有签到
        for base_date in (today, today - timedelta(days=1)):
            records = (await db.execute(
                select(CheckinRecord)
                .where(CheckinRecord.user_id == user_id)
                .order_by(CheckinRecord.checkin_date.desc())
                .limit(3)
            )).scalars().all()
            if len(records) >= 3:
                # 检查连续性：第 1 条 = base_date，第 2 条 = base_date - 1，第 3 条 = base_date - 2
                expected = [base_date - timedelta(days=i) for i in range(3)]
                actual = [r.checkin_date for r in records[:3]]
                if actual == expected:
                    return True
        return False

    return False


@router.get("/tasks", summary="onboarding 任务列表")
async def list_onboarding_tasks(
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """返回 onboarding 任务列表及完成状态。

    响应每项任务包含：key / title / description / hint / reward /
    completed（是否已领奖）/ satisfied（是否已满足条件但未领奖）。
    """
    tasks = []
    for defn in _TASK_DEFINITIONS:
        completed = await _is_task_completed(db, user.id, defn["key"])
        satisfied = await _check_task_condition(db, user.id, defn["key"])
        tasks.append({
            "key": defn["key"],
            "title": defn["title"],
            "description": defn["description"],
            "hint": defn["hint"],
            "reward": _TASK_REWARD,
            "completed": completed,
            "satisfied": satisfied or completed,
        })

    completed_count = sum(1 for t in tasks if t["completed"])
    return success({
        "tasks": tasks,
        "total": len(tasks),
        "completed": completed_count,
        "total_reward": _TASK_REWARD * len(tasks),
        "earned_reward": _TASK_REWARD * completed_count,
    })


@router.post("/tasks/{task_key}/complete", summary="标记任务完成并领取奖励")
async def complete_onboarding_task(
    task_key: str,
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """标记指定 onboarding 任务完成并发放积分奖励。

    - 任务 key 不存在 → 404
    - 任务已领奖（已完成）→ 409
    - 任务条件未满足 → 400
    - 否则发放 _TASK_REWARD 积分，通过 detail.onboarding_task 标记来源

    幂等：重复调用已完成任务返回 409，不会重复发放积分。
    """
    if task_key not in _TASK_KEYS:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"任务不存在: {task_key}",
        )

    # 1) 幂等检查：已完成则返回 409
    if await _is_task_completed(db, user.id, task_key):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"任务已完成: {task_key}",
        )

    # 2) 完成条件检查：未满足则返回 400
    if not await _check_task_condition(db, user.id, task_key):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"任务条件未满足，请先完成对应行为: {task_key}",
        )

    # 3) 发放积分：复用 signup_bonus 来源，detail 标记 onboarding_task 便于幂等查询
    task_defn = next(t for t in _TASK_DEFINITIONS if t["key"] == task_key)
    log = await recharge_credits(
        db=db,
        user=user,
        credits=_TASK_REWARD,
        source="signup_bonus",
        remark=f"新手任务奖励: {task_defn['title']}",
        detail={
            "type": "onboarding_reward",
            "onboarding_task": task_key,
            "task_title": task_defn["title"],
        },
    )

    return success(
        {
            "task_key": task_key,
            "task_title": task_defn["title"],
            "granted": _TASK_REWARD,
            "credits": user.credits,
        },
        message=f"任务完成，获得 {_TASK_REWARD} 积分",
    )
