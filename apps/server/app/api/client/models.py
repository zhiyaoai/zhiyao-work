"""客户端模型配置接口（供 Zhiyao Work 前端调用）。

- GET /default         需认证，返回所有可用模型列表 + 默认模型
- GET /system-default  无需认证，返回系统默认模型（供未登录用户降级使用）
"""

from fastapi import APIRouter, Depends, Query
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user, get_current_user_optional
from app.database import get_async_db
from app.models.model_config import ModelConfig
from app.models.mode_config import ModeConfig
from app.models.user import User
from app.utils.response import success

router = APIRouter(prefix="/models", tags=["客户端-模型配置"])

OUTPUT_FIELDS = (
    "id", "name", "model_name", "provider", "base_url",
    "protocol", "model_type", "async_mode", "poll_interval", "max_poll_duration",
    "is_default", "is_system_default",
    "max_tokens", "context_window", "temperature", "credit_multiplier", "supports_fc",
    "allowed_modes", "capabilities",
)


def _config_to_dict(cfg: ModelConfig) -> dict:
    """将 ModelConfig 转为前端所需的字典格式。"""
    return {f: getattr(cfg, f) for f in OUTPUT_FIELDS}


def _filter_by_mode(models: list[dict], mode: str | None) -> list[dict]:
    """按模式过滤模型列表。allowed_modes 为 None/空表示全模式可用。"""
    if not mode:
        return models
    return [m for m in models if not m.get("allowed_modes") or mode in m["allowed_modes"]]


async def _get_mode_default_models(db: AsyncSession) -> dict[str, int | None]:
    """查询各模式（work/code/design）的默认模型 ID 映射。

    admin 后台「模式配置」页可为每个模式指定 default_model_id，
    此映射下发给客户端，前端初始化时据此为各模式预选模型
    （用户未自定义时回退到此配置，再回退到全局默认模型）。
    """
    result = await db.execute(
        select(ModeConfig).where(ModeConfig.status == "active")
    )
    configs = result.scalars().all()
    return {c.mode: c.default_model_id for c in configs}


@router.get("/default", summary="获取可用模型列表与默认模型")
async def get_default_models(
    mode: str | None = Query(None, description="当前模式：work/code/design，按 allowed_modes 过滤"),
    db: AsyncSession = Depends(get_async_db),
    user: User | None = Depends(get_current_user_optional),
) -> dict:
    """获取所有活跃的模型配置列表 + 默认模型。

    已登录用户返回全部活跃模型；未登录用户仅返回系统默认模型。
    可通过 mode 参数按 allowed_modes 过滤（null/空=全模式可用）。
    """
    if user is None:
        return success(await _get_system_default(db, mode))

    # 已登录：返回所有活跃模型
    result = await db.execute(
        select(ModelConfig).where(ModelConfig.status == "active").order_by(ModelConfig.id.asc())
    )
    configs = result.scalars().all()
    models = [_config_to_dict(c) for c in configs]
    # 按 mode 过滤（allowed_modes 为 None/空表示全模式可用）
    models = _filter_by_mode(models, mode)
    # 对话默认模型：is_default 是按 model_type 分组的唯一（chat/text/image/video/audio
    # 各有一个默认行），对话入口必须选 chat 类型的默认，不能盲取第一个 is_default
    default_model = next(
        (m for m in models if m["is_default"] and m["model_type"] == "chat"),
        None,
    )
    # 没有类型默认时回退：第一个 chat 模型，再回退第一个模型
    if not default_model:
        default_model = next((m for m in models if m["model_type"] == "chat"), None)
    if not default_model and models:
        default_model = models[0]
    # 各模式的默认模型映射（admin 后台「模式配置」页配置，前端据此为各模式预选模型）
    mode_default_models = await _get_mode_default_models(db)
    return success({
        "models": models,
        "default_model": default_model,
        "mode_default_models": mode_default_models,
    })


@router.get("/system-default", summary="获取系统默认模型配置（无需登录）")
async def get_system_default_models(
    mode: str | None = Query(None, description="当前模式：work/code/design，按 allowed_modes 过滤"),
    db: AsyncSession = Depends(get_async_db),
) -> dict:
    """获取系统默认模型，供未登录用户使用。"""
    return success(await _get_system_default(db, mode))


async def _get_system_default(db: AsyncSession, mode: str | None = None) -> dict:
    """查询系统默认模型。"""
    result = await db.execute(
        select(ModelConfig).where(
            ModelConfig.is_system_default.is_(True),
            ModelConfig.status == "active",
        )
    )
    configs = result.scalars().all()
    models = [_config_to_dict(c) for c in configs]
    # 按 mode 过滤（allowed_modes 为 None/空表示全模式可用）
    models = _filter_by_mode(models, mode)
    default_model = next((m for m in models if m["is_default"]), None)
    if not default_model and models:
        default_model = models[0]
    # 同步下发模式默认模型映射（未登录用户前端初始化时同样据此为各模式预选模型）
    mode_default_models = await _get_mode_default_models(db)
    return {
        "models": models,
        "default_model": default_model,
        "mode_default_models": mode_default_models,
    }


@router.get("/by-type", summary="按模型类型获取可用模型列表（工作流节点下拉用）")
async def get_models_by_type(
    type: str = Query(..., description="模型类型：chat/text/image/video/audio"),
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """按 model_type 过滤返回可用模型列表，供 Design 工作流节点的模型下拉选择。

    返回该类型的所有活跃模型 + 该类型的默认模型 id（admin 后台
    is_default=true 的组内默认，供前端执行前预填）。
    api_key 不会返回（安全）。

    鉴权（2026-10 收紧）：原注释"工作流画板仅在桌面端使用（localhost），
    模型元数据非敏感"的前提随云端部署失效——现在任何未登录者可枚举
    平台模型清单。改为必须登录（get_current_user），与模型库其他端点对齐。
    """
    valid_types = {"chat", "text", "image", "video", "audio"}
    if type not in valid_types:
        return success({"models": [], "default_model_id": None})

    result = await db.execute(
        select(ModelConfig).where(
            ModelConfig.status == "active",
            ModelConfig.model_type == type,
        ).order_by(ModelConfig.id.asc())
    )
    configs = result.scalars().all()
    models = [_config_to_dict(c) for c in configs]
    default_model = next((m for m in models if m["is_default"]), None)
    return success({
        "models": models,
        "default_model_id": default_model["id"] if default_model else None,
    })
