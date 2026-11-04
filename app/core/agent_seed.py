"""默认智能体发放服务（注册种子，服务端蓝本架构）。

职责：
- 用户注册时（auth_service.apply_signup_benefits 调用）按 agent_blueprints 蓝本
  批量复制 agents + templates 记录到该用户名下
- 老用户兜底：客户端 GET /api/client/agents 列表为空且 default_agents_seeded=False
  时调 ensure_default_agents 补发（覆盖前端硬编码 seed 时代注册的用户）
- 幂等策略：
  - user.default_agents_seeded=True → 整体跳过（成功后置位，失败可重试）
  - 单条按 name 判重（用户已有同名 agent 则跳过，用户删除过的不复活但同名
    自建的也不覆盖——粒度到"姓名冲突即跳过"，与前端旧逻辑一致）
  - 模板按 name+category 判重（跨用户模板名可重复，因为模板归属各用户）

发放语义（与产品原则一致）：
- 蓝本修改只影响「之后的注册用户」，已发放用户手里的 agent/模板是用户自己的
  副本，admin 不越权改动用户数据（要在用户维度调整请走用户管理的智能体抽屉）
"""

import logging

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.agent import Agent
from app.models.agent_blueprint import AgentBlueprint
from app.models.template import Template
from app.models.user import User

logger = logging.getLogger(__name__)


async def ensure_default_agents(db: AsyncSession, user: User) -> tuple[int, int]:
    """给用户发放默认智能体（幂等，可安全重试）。

    Args:
        db: 异步数据库会话
        user: 目标用户（需已 flush 拿到 id）

    Returns:
        (新建 agent 数, 新建模板数)——补发场景下 agent 已存在但模板有新增时，
        agent 数为 0 而模板数 > 0

    调用方负责 commit；本函数只 flush。

    补发语义（admin 改蓝本后对存量用户 reseed）：
    - agent 已存在：蓝本携带的模板仍按 name+category 判重发放（缺失的补建），
      新模板 id 合并进 default_template_ids（只加不删，不动用户手动加的关联）
    - agent 不存在：模板 + agent 一起创建并关联
    """
    if user.default_agents_seeded:
        return 0, 0

    # 拉全部启用蓝本（按发放顺序）
    result = await db.execute(
        select(AgentBlueprint)
        .where(AgentBlueprint.enabled.is_(True))
        .order_by(AgentBlueprint.sort_order.asc(), AgentBlueprint.id.asc())
    )
    blueprints = result.scalars().all()
    if not blueprints:
        # 无启用蓝本也置位——避免每次请求都查库；后续新增蓝本后新注册用户生效，
        # 老用户不会自动补发（如需补发可在 admin 用户管理里手工触发）
        user.default_agents_seeded = True
        return 0, 0

    # 该用户已有的 agent：name → Agent 对象（补发时同名 agent 仍要补模板关联）
    existing_agents_res = await db.execute(
        select(Agent).where(Agent.user_id == user.id)
    )
    existing_agent_by_name = {a.name: a for a in existing_agents_res.scalars().all()}

    # 该用户已有的模板：(name, category) → id（判重 + 已存在模板的关联补齐）
    existing_tpls = await db.execute(
        select(Template.id, Template.name, Template.category).where(Template.user_id == user.id)
    )
    existing_tpl_ids: dict[tuple[str, str | None], int] = {
        (name, cat): tid for (tid, name, cat) in existing_tpls.all()
    }

    granted_agents = 0
    granted_tpls = 0
    for bp in blueprints:
        # 1. 模板发放（agent 已存在也执行——补发核心：admin 改蓝本加模板后，
        #    存量用户的同名 agent 也要拿到新模板）
        tpl_ids: list[int] = []
        for tpl in bp.templates or []:
            key = (tpl["name"], tpl.get("category"))
            if key in existing_tpl_ids:
                tpl_ids.append(existing_tpl_ids[key])  # 已存在 → 复用 id 供关联补齐
                continue
            t = Template(
                user_id=user.id,
                name=tpl["name"],
                description=tpl.get("description"),
                mode=None,
                category=tpl.get("category"),
                icon=bp.icon,  # 模板图标沿用所属 agent 的形象
                kind="prompt",
                prompt=tpl["prompt"],
                usage_hint=tpl.get("usage_hint"),
                is_system=False,
                enabled=True,
            )
            db.add(t)
            await db.flush()
            tpl_ids.append(t.id)
            existing_tpl_ids[key] = t.id
            granted_tpls += 1

        existing_agent = existing_agent_by_name.get(bp.name)
        if existing_agent is not None:
            # 2a. agent 已存在：合并蓝本模板关联（只加不删；去重保序）
            if tpl_ids:
                merged = list(dict.fromkeys([
                    *(existing_agent.default_template_ids or []),
                    *tpl_ids,
                ]))
                if merged != (existing_agent.default_template_ids or []):
                    existing_agent.default_template_ids = merged
            continue

        # 2b. agent 不存在：创建本体并关联模板
        agent = Agent(
            user_id=user.id,
            name=bp.name,
            job_title=bp.job_title,
            description=bp.description,
            trigger=bp.name,
            system_prompt=bp.system_prompt,
            enabled_tools=bp.enabled_tools,
            avatar=bp.icon,
            icon=bp.icon,
            mode="canvas",
            enabled=True,
            default_template_ids=tpl_ids if tpl_ids else None,
        )
        db.add(agent)
        await db.flush()
        existing_agent_by_name[bp.name] = agent
        granted_agents += 1

    # 3. 置位标记（成功后置位——即使部分跳过也算完成；失败抛异常由调用方回滚，
    #    下次重试时已 flush 的记录因判重不会重复）
    user.default_agents_seeded = True
    if granted_agents > 0 or granted_tpls > 0:
        logger.info(
            f"[AgentSeed] 用户 {user.id} 发放 {granted_agents} 个智能体、"
            f"{granted_tpls} 个模板（蓝本 {len(blueprints)} 个）"
        )
    return granted_agents, granted_tpls
