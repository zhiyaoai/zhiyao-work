"""模式配置管理接口（管理后台）。

批次 D 收敛：画板（canvas）为唯一模式。本接口仅维护 canvas 的系统提示词与工具白名单。
存量 DB 中的 work/code/design 记录不再被客户端读取（chat.py 将任何非 canvas mode 归一）。
"""

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_admin_user
from app.database import get_async_db
from app.models.mode_config import ModeConfig
from app.models.user import User
from app.schemas.mode_config import (
    ModeConfigCreate,
    ModeConfigOut,
    ModeConfigUpdate,
)
from app.utils.response import success

router = APIRouter(prefix="/mode-configs", tags=["模式配置管理"])

# 模式默认系统提示词（首次访问时自动初始化）
# canvas = 画板模式（唯一模式，全量工具）
DEFAULT_PROMPTS = {
    "canvas": (
        "你是 Zhiyao Work 画板模式 AI 助手。画板工作台是你的唯一操作环境：文件、终端、浏览器都是画板上的节点，"
        "全部工具可用（文件操作、命令执行、代码搜索、联网搜索、数据解析、图表与办公文档生成、浏览器操作、"
        "工作流画布编排）。\n"
        "根据用户需求自主判断使用哪些工具；画板浏览器节点用 browser_* 工具操作（导航/快照/点击/输入），"
        "登录墙场景走登录接力协议（ask_user 暂停等用户手动登录）；作画需求直接调用 canvas_* 工具在画布上编排"
        "（链注入保持角色一致性）。"
    ),
}


@router.get("", summary="模式配置列表")
async def list_configs(
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """获取模式配置。若 canvas 不存在则自动初始化（legacy 记录仅展示，不再复活）。"""
    result = await db.execute(select(ModeConfig).order_by(ModeConfig.id.asc()))
    items = result.scalars().all()

    # 自动初始化缺失的 canvas 配置
    existing_modes = {c.mode for c in items}
    display_names = {
        "canvas": "画板模式（默认）",
    }
    for mode, prompt in DEFAULT_PROMPTS.items():
        if mode not in existing_modes:
            config = ModeConfig(
                mode=mode,
                display_name=display_names[mode],
                system_prompt=prompt,
                enabled_tools=None,  # None = 全量不过滤
                status="active",
            )
            db.add(config)
            items.append(config)
    if len(items) > len(existing_modes):
        await db.commit()
        for c in items:
            await db.refresh(c)

    return success([ModeConfigOut.model_validate(c).model_dump(mode="json") for c in items])


@router.get("/{mode}", summary="按模式获取配置")
async def get_config_by_mode(
    mode: str,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """按模式标识获取配置。"""
    result = await db.execute(select(ModeConfig).where(ModeConfig.mode == mode))
    config = result.scalar_one_or_none()
    if not config:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="模式配置不存在")
    return success(ModeConfigOut.model_validate(config).model_dump(mode="json"))


@router.put("/{config_id}", summary="更新模式配置")
async def update_config(
    config_id: int,
    payload: ModeConfigUpdate,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """更新模式配置。"""
    config = await db.get(ModeConfig, config_id)
    if not config:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="模式配置不存在")
    data = payload.model_dump(exclude_unset=True)
    for key, value in data.items():
        setattr(config, key, value)
    await db.commit()
    await db.refresh(config)
    return success(ModeConfigOut.model_validate(config).model_dump(mode="json"), message="更新成功")


@router.put("/by-mode/{mode}", summary="按模式更新配置")
async def update_config_by_mode(
    mode: str,
    payload: ModeConfigUpdate,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """按模式标识更新配置。"""
    result = await db.execute(select(ModeConfig).where(ModeConfig.mode == mode))
    config = result.scalar_one_or_none()
    if not config:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="模式配置不存在")
    data = payload.model_dump(exclude_unset=True)
    for key, value in data.items():
        setattr(config, key, value)
    await db.commit()
    await db.refresh(config)
    return success(ModeConfigOut.model_validate(config).model_dump(mode="json"), message="更新成功")
