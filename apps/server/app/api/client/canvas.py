"""工作流画板客户端接口。

2026-10 架构下沉后的云端定位——执行编排与文件操作全部在客户端本地
（localExecutor + ffmpeg IPC + zyfile:// 协议），云端只保留：
- GET  /canvas/templates（/templates/{id}）  模板库（数据同步）
- POST /canvas/script-to-storyboard         LLM 解析剧本→镜头表（模型调用）
- POST /canvas/node-execute                 单节点生成 API 代理（模型调用+计费）

以下端点已删除（依赖"后端与用户文件同机"，云端部署形态下必断）：
- POST /canvas/execute        全工作流执行（assets_dir 白名单拦截+落盘断裂）
- GET  /canvas/assets         素材库扫描（客户端本地目录，服务器不可见）
- POST /canvas/uploads/images 图片上传（应落用户本地 design/assets）
- GET  /canvas/asset          素材 HTTP 读取（展示走客户端 zyfile:// 协议）
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlencode, urlparse

import httpx
from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_async_db, get_current_user
from app.config import settings
from app.core.credits import consume_credits, has_enough_credits
from app.models.template import Template
from app.models.user import User
from app.services.script_to_storyboard import script_to_storyboard
from app.utils.response import success, error

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/canvas", tags=["工作流画板"])


# ============================================================
# 平台模型产物签名代理（2026-11-03 401 死链修复）
#
# 背景：OpenAI 标准 Videos/Files 的 /content 端点要求 Bearer（标准行为），
# 但平台 Key 不能下发客户端（计费防线）——客户端裸 GET 必 401。
# 方案：node-execute 出口把需鉴权的产物 URL 改写为签名代理端点，客户端
# 带登录态访问，服务端持 Key 流式转发。公开 URL（CDN/预签名）不改写。
#
# 安全设计：HMAC 签名（密钥从 JWT_SECRET 独立派生，不混用）+ 1h 时效 +
# 目标 URL 主机必须命中白名单（SSRF 锁——签名泄露也无法打到内网）。
# 转发头不透传签名参数本身（带签 URL 二次分发无意义，1h 即失效）。
# ============================================================

_ASSET_PROXY_TTL = 3600  # 签名时效：1 小时（产物生成后立即下载，足够）


def _asset_proxy_key() -> bytes:
    """代理签名密钥：HMAC-SHA256 派生自 JWT_SECRET（域分隔，用途独立）。"""
    return hashlib.sha256(b"zhiyaow-asset-proxy:" + settings.JWT_SECRET_KEY.encode()).digest()


def _sign_asset_proxy_url(target: str, fwd_headers: dict[str, str]) -> str:
    """需鉴权的网关产物 URL → 签名代理端点。

    签名覆盖 {url, headers, exp}：headers（含平台 Bearer）由服务端侧存进
    签名载荷（base64 JSON），客户端拿到的只是密文+签名——平台 Key 不出明文。
    """
    payload = json.dumps({"u": target, "h": fwd_headers, "e": int(time.time()) + _ASSET_PROXY_TTL},
                         separators=(",", ":"), sort_keys=True)
    import base64
    blob = base64.urlsafe_b64encode(payload.encode()).decode().rstrip("=")
    sig = hmac.new(_asset_proxy_key(), blob.encode(), hashlib.sha256).hexdigest()
    return f"/api/client/canvas/asset-proxy?p={blob}&s={sig}"


def _verify_asset_proxy(blob: str, sig: str) -> tuple[str, dict[str, str]] | None:
    """校验签名与时效，返回 (target_url, fwd_headers)；无效返回 None。"""
    if not hmac.compare_digest(hmac.new(_asset_proxy_key(), blob.encode(), hashlib.sha256).hexdigest(), sig):
        return None
    import base64
    try:
        padded = blob + "=" * (-len(blob) % 4)
        data = json.loads(base64.urlsafe_b64decode(padded))
    except Exception:
        return None
    if int(data.get("e", 0)) < time.time():
        return None
    u, h = data.get("u"), data.get("h")
    if not isinstance(u, str) or not isinstance(h, dict):
        return None
    return u, {str(k): str(v) for k, v in h.items()}


@router.get("/asset-proxy", summary="平台模型产物签名代理下载")
async def asset_proxy(p: str, s: str, request: Request, user: User = Depends(get_current_user)):
    """签名代理下载：登录 + 有效签名 → 服务端持平台 Key 流式转发产物。

    锁死三件事：①必须登录（产物已计费，白嫖防线）；②签名 1h 时效；
    ③目标主机白名单（SSRF）。流式转发（大视频不进内存聚合，一波到客户端）。
    """
    verified = _verify_asset_proxy(p, s)
    if not verified:
        return JSONResponse({"code": 401, "message": "下载链接无效或已过期，请重新生成"}, status_code=401)
    target, fwd_headers = verified

    # SSRF 锁：目标必须是 http(s) 且主机在网关白名单（damodel 等接入过的域名）。
    # 白名单 = 所有 ModelConfig.base_url 的主机并集（动态，含未来新接入的网关）。
    from app.database import AsyncSessionLocal
    from app.models.model_config import ModelConfig
    parsed = urlparse(target)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return JSONResponse({"code": 400, "message": "非法的产物地址"}, status_code=400)
    async with AsyncSessionLocal() as db:
        rows = (await db.execute(select(ModelConfig.base_url).where(ModelConfig.status == "active"))).fetchall()
    allowed_hosts: set[str] = set()
    for (base_url,) in rows:
        host = urlparse(str(base_url)).hostname
        if host:
            allowed_hosts.add(host)
    if parsed.hostname not in allowed_hosts:
        return JSONResponse({"code": 403, "message": "产物地址不在平台网关白名单内"}, status_code=403)

    async def stream():
        async with httpx.AsyncClient(timeout=httpx.Timeout(60, read=300)) as client:
            async with client.stream("GET", target, headers=fwd_headers) as upstream:
                if upstream.status_code >= 400:
                    # 2026-11-06 修复：上游 4xx 时旧实现回 200+错误文本——
                    # 访问日志显示 200 造成"下载成功"假象（实为 404 空产物），
                    # 且错误文本被当图片字节写盘。改为透传真实状态码与 JSON 错误体
                    body = (await upstream.aread())[:300]
                    yield body
                    return
                async for chunk in upstream.aiter_bytes(64 * 1024):
                    yield chunk

    # 预取状态码决定响应码（不再无条件 200）
    async with httpx.AsyncClient(timeout=httpx.Timeout(60, read=300)) as client:
        async with client.stream("GET", target, headers=fwd_headers) as upstream:
            status = upstream.status_code
    if status >= 400:
        return JSONResponse({"code": status, "message": "网关产物拉取失败（文件可能已被清理）"},
                            status_code=status)

    return StreamingResponse(stream(), media_type="application/octet-stream")


# ============================================================
# P5：工作流模板库
# ============================================================
WORKFLOW_TEMPLATES: list[dict[str, Any]] = [
    {
        "id": "tpl_comic_3panel",
        "name": "三格漫画",
        "description": "生成三格连续漫画：角色设计 → 场景1 → 场景2，保持角色一致性",
        "category": "漫画",
        "graph": {
            "nodes": [
                {"id": "n1", "type": "image", "data": {"title": "角色定妆", "prompt": "一个穿红衣的少女，正面半身像，动漫风格", "aspectRatio": "1:1"}},
                {"id": "n2", "type": "image", "data": {"title": "场景1：街道", "prompt": "红衣少女走在雨后街道，全身，动漫风格", "aspectRatio": "16:9"}},
                {"id": "n3", "type": "image", "data": {"title": "场景2：咖啡店", "prompt": "红衣少女坐在咖啡店窗边，半身，动漫风格", "aspectRatio": "16:9"}},
            ],
            "edges": [
                {"source": "n1", "target": "n2", "edgeType": "character", "weight": 100},
                {"source": "n1", "target": "n3", "edgeType": "character", "weight": 100},
            ],
        },
    },
    {
        "id": "tpl_short_drama_5shot",
        "name": "短剧五镜头",
        "description": "短剧分镜：开场 → 角色登场 → 冲突 → 高潮 → 结尾，图片+视频混合",
        "category": "短剧",
        "graph": {
            "nodes": [
                {"id": "n1", "type": "image", "data": {"title": "开场空镜", "prompt": "城市黄昏天际线，电影质感", "aspectRatio": "16:9"}},
                {"id": "n2", "type": "image", "data": {"title": "主角登场", "prompt": "年轻男性，穿黑色风衣，站在天台，电影质感", "aspectRatio": "9:16"}},
                {"id": "n3", "type": "video", "data": {"title": "冲突镜头", "prompt": "两人在雨中对峙，慢动作，电影质感", "aspectRatio": "16:9", "duration": "5"}},
                {"id": "n4", "type": "video", "data": {"title": "高潮镜头", "prompt": "主角奔跑穿过街道，手持镜头感", "aspectRatio": "16:9", "duration": "5"}},
                {"id": "n5", "type": "image", "data": {"title": "结尾", "prompt": "主角背影消失在人群中，暖色调", "aspectRatio": "16:9"}},
            ],
            "edges": [
                {"source": "n2", "target": "n3", "edgeType": "character", "weight": 100},
                {"source": "n3", "target": "n4", "edgeType": "context", "weight": 100},
                {"source": "n4", "target": "n5", "edgeType": "context", "weight": 100},
            ],
        },
    },
    {
        "id": "tpl_product_showcase",
        "name": "产品展示图",
        "description": "电商产品展示：白底主图 → 场景图 → 细节图",
        "category": "电商",
        "graph": {
            "nodes": [
                {"id": "n1", "type": "image", "data": {"title": "白底主图", "prompt": "产品白底图，居中，高清", "aspectRatio": "1:1", "resolution": "2K"}},
                {"id": "n2", "type": "image", "data": {"title": "场景图", "prompt": "产品放在北欧风桌面上，自然光", "aspectRatio": "4:3"}},
                {"id": "n3", "type": "image", "data": {"title": "细节图", "prompt": "产品材质特写，微距", "aspectRatio": "1:1"}},
            ],
            "edges": [
                {"source": "n1", "target": "n2", "edgeType": "reference", "weight": 100},
                {"source": "n1", "target": "n3", "edgeType": "reference", "weight": 100},
            ],
        },
    },
]


@router.get("/templates", summary="获取工作流模板列表")
async def list_templates(
    db: AsyncSession = Depends(get_async_db),
):
    """工作流模板列表：优先读 Template 表（kind='design_graph'，管理端可维护）。

    表中无数据时兜底返回硬编码 WORKFLOW_TEMPLATES（首次启动种子未跑/老库场景）。
    响应结构保持 {id, name, description, category, graph} 兼容旧前端。
    """
    stmt = (
        select(Template)
        .where(
            Template.kind == "design_graph",
            Template.enabled == True,  # noqa: E712
        )
        .order_by(Template.sort_order.desc(), Template.use_count.desc())
    )
    rows = (await db.execute(stmt)).scalars().all()
    templates = [
        {
            "id": str(t.id),
            "name": t.name,
            "description": t.description,
            "category": t.category,
            "graph": (t.payload or {}).get("graph"),
        }
        for t in rows
        if t.payload and t.payload.get("graph")
    ]
    if not templates:
        templates = WORKFLOW_TEMPLATES
    return success({"templates": templates})


@router.get("/templates/{template_id}", summary="获取单个模板详情")
async def get_template(template_id: str,
                       db: AsyncSession = Depends(get_async_db)):
    # 数据库主键为 int；老的硬编码模板 id（tpl_comic_3panel 等）查不到时兜底
    if template_id.isdigit():
        tpl = await db.get(Template, int(template_id))
        if tpl and tpl.kind == "design_graph" and tpl.payload:
            return success({
                "id": str(tpl.id),
                "name": tpl.name,
                "description": tpl.description,
                "category": tpl.category,
                "graph": tpl.payload.get("graph"),
            })
    for t in WORKFLOW_TEMPLATES:
        if t["id"] == template_id:
            return success(t)
    return JSONResponse(status_code=404, content={"detail": "模板不存在"})


# ============================================================
# 脚本转画布（PRD FR-1.1）：LLM 解析剧本 → 结构化镜头表
# ============================================================
class ScriptToStoryboardRequest(BaseModel):
    """脚本转画布请求。"""
    script: str
    style: str | None = "短剧"
    shot_count: int | None = None
    character_lock: bool = True
    default_models: dict[str, str] | None = None
    # 视频模型单镜时长上限（前端按默认 video 模型 capabilities.durations 最大值传入；
    # None 回退 15s）——驱动分镜公式与 duration 规则，适配不同时长能力的模型
    max_shot_seconds: float | None = None
    # P1-B（2026-09）：用户自定义 prompt 模板——有值时 LLM 按模板生成各镜头 prompt，
    # 替代默认导演式六段结构（"生成后再手动改写"的两阶段写入消失）
    prompt_template: str | None = None


@router.post("/script-to-storyboard", summary="脚本转画布：LLM 解析剧本生成镜头表")
async def script_to_storyboard_api(
    body: ScriptToStoryboardRequest,
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> JSONResponse:
    """输入剧本文本 → LLM 拆分镜头表 → 返回结构化 JSON。

    返回的镜头表包含每镜的 shot_id/scene/characters/camera/dialogue/duration/prompt，
    前端 AI 工具 canvas_script_to_storyboard 拿到后调 canvas_add_nodes 批量创建节点。
    角色锁定启用时自动匹配/创建角色资产，返回 character_assets 映射。
    """
    try:
        result = await script_to_storyboard(
            db=db,
            user=user,
            script=body.script,
            style=body.style,
            shot_count=body.shot_count,
            character_lock=body.character_lock,
            max_shot_seconds=body.max_shot_seconds,
            prompt_template=body.prompt_template,
        )
        return success(result)
    except ValueError as e:
        logger.warning("[script_to_storyboard] 业务错误: %s", e)
        return error(message=str(e), http_status=400)
    except Exception as e:
        logger.exception("[script_to_storyboard] 内部错误")
        return error(message=f"脚本解析失败: {e}", http_status=500)


# ============================================================
# 单节点代理执行（2026-10 架构修复：桌面端本地编排 + 云端 API 代理）
# ============================================================
# 背景：/canvas/execute 把文件操作（下载落盘/ffmpeg）放在服务端执行，部署到
# 云端后 assets_dir 指向用户本机路径，服务端文件系统不可达——生图/生视频/
# 成片全链路断裂。修复架构：执行编排与文件操作下沉到客户端（localExecutor），
# 云端只做「查模型 → KeyPool → 调生成 API → 计费 → 返回结果 URL」。
# 本端点是客户端编排器的模型调用代理：单节点粒度、无文件系统依赖。
#
# 输入 resolved_inputs 由客户端构造——本地路径引用已在客户端侧转为
# data URI（base64 内嵌），服务端 provider 拿到的全是自包含数据，
# resolve_local_path 对 data URI 返回 None、原样透传，不触任何本地读取。

class CanvasNodeExecuteRequest(BaseModel):
    """单节点代理执行请求（客户端本地编排器调用）。"""
    node: dict[str, Any]                     # {id, type, position, data}
    resolved_inputs: dict[str, Any]          # 客户端解析的上游注入（data URI / 远程 URL）
    custom_models: dict[str, dict[str, Any]] | None = None  # 自定义模型直连（同 /execute）


@router.post("/node-execute", summary="单节点代理执行（客户端编排，云端只调 API）")
async def node_execute(
    body: CanvasNodeExecuteRequest,
    user: User = Depends(get_current_user),
):
    """执行单个生成节点：查模型库 → 构造 provider → 调生成 API → 返回结果。

    鉴权收紧（2026-10 P1-11 同口径）：消耗平台 Key 池的生成端点必须强制登录，
    原 optional 鉴权且 user 未使用 = 匿名白嫖平台 Key。

    与 /execute 的区别：
    - 单节点粒度（客户端负责拓扑编排、并行调度、SSE 进度回写）
    - 无 assets_dir（不落盘、不 ffmpeg——下载与串接在客户端本地完成）
    - 无 SSE（HTTP JSON 一次返回；长任务的轮询在服务端完成后才返回）

    返回 {status, output_url, output_urls, plain_text, last_frame_url,
    consistency_score, error}——output_url 为网关远程 URL，客户端下载落盘。
    """
    from app.services.canvas_executor import (
        _compute_consistency_score, _get_executor, _release_executor,
        _MAX_RETRIES, _QUALITY_THRESHOLD,
    )

    node = body.node or {}
    node_id = str(node.get("id") or "")
    node_type = str(node.get("type") or "note")
    node_data = node.get("data") or {}
    if not node_id:
        return error(message="缺少 node.id", http_status=400)
    if node_type == "stitch":
        return error(
            message="stitch 成片节点为客户端本地 ffmpeg 串接，不走云端代理",
            http_status=400,
        )

    model_id = node_data.get("modelId")
    if not model_id:
        return error(message="未配置模型", http_status=400)

    executor = await _get_executor(model_id, body.custom_models, node_type)
    if not executor:
        return error(message=f"模型不存在: {model_id}", http_status=404)

    # ── 计费（2026-10 补齐：画板生成此前一直免费裸奔烧平台 Key）──
    # 单次价格从 executor 上下文取（custom 直连模型无 _model_price → 0 不计费）。
    price = int(getattr(executor, "_model_price", 0) or 0)
    if price > 0 and not has_enough_credits(user, price):
        await _release_executor(executor, success=False)
        return error(
            message=f"积分不足：本次生成需 {price} 积分，当前余额 {user.credits or 0}",
            http_status=402,
        )

    resolved = body.resolved_inputs or {}
    prompt = str(node_data.get("prompt") or "")
    if resolved.get("texts"):
        prompt = "\n".join(resolved["texts"]) + "\n" + prompt

    # ── SSE 长连接形态（2026-11-02 修订5）：视频生成是分钟级任务，旧同步 HTTP
    # 单请求挂起（"轮询在服务端完成后才返回"）会被链路代理掐死——nginx
    # proxy_read_timeout 默认 60s、Vite/Node socket ~120s，任务没完成连接先断，
    # 前端 502 且结果丢失。标准做法（对齐自家 /execute）：SSE 持续推送——
    # 每 15s 一条心跳注释行（`: keepalive`）保活代理链，完成时推 data 结果行。
    async def sse_gen():
        try:
            # FR-1.5 对齐：重试 + 质量评分（与 _execute_node_core 同参）
            best_result = None
            best_score = 0.0
            result = None
            for attempt in range(_MAX_RETRIES + 1):
                try:
                    result = await executor.execute(prompt, resolved, node_data)
                except Exception as exc:
                    await _release_executor(executor, success=False)
                    yield f'data: {json.dumps({"code": 502, "message": f"执行异常: {exc}"}, ensure_ascii=False)}\n\n'
                    return

                if result.status != "success":
                    best_result = result
                    break
                score = _compute_consistency_score(result, prompt, resolved)
                if score > best_score:
                    best_score = score
                    best_result = result
                if score >= _QUALITY_THRESHOLD or attempt >= _MAX_RETRIES:
                    break

            final = best_result if best_result is not None else result
            assert final is not None

            await _release_executor(executor, success=(final.status == "success"))

            if final.status != "success":
                yield f'data: {json.dumps({"code": 502, "message": final.error or "生成失败"}, ensure_ascii=False)}\n\n'
                return

            # ── 扣费（成功后）：独立 session 原子扣减 + CreditLog 审计 ──
            if price > 0:
                from app.database import AsyncSessionLocal

                async with AsyncSessionLocal() as charge_db:
                    charge_user = await charge_db.get(User, user.id)
                    if charge_user:
                        await consume_credits(
                            db=charge_db,
                            user=charge_user,
                            credits=price,
                            source="canvas",
                            model_name=str(getattr(executor, "_model_display_name", "") or ""),
                            detail={
                                "node_id": node_id,
                                "node_type": node_type,
                                "model_id": getattr(executor, "_kp_model_id", None),
                            },
                        )
                        user.credits = charge_user.credits

            # download_headers 回传安全闸（2026-11-02 修订4 审计）：仅自定义直连模型
            # （BYOK，客户端自己的 Key）才回传鉴权头。平台模型（KeyPool/config.api_key）
            # 若回传 headers = 平台 Key 下发客户端，计费防线洞穿，禁止。
            # 平台模型需鉴权的产物 URL（网关 /content 端点要 Bearer）改写为服务端
            # 签名代理端点（2026-11-03 401 死链修复）：客户端带登录态访问代理，
            # 服务端持 Key 流式转发——Key 不出服务端、大文件不进 JSON。
            is_custom_direct = getattr(executor, "_kp_model_id", None) is None
            dl_headers = getattr(final, "download_headers", None) if is_custom_direct else None
            fwd_headers = {} if is_custom_direct else dict(getattr(final, "download_headers", None) or {})

            def rewrite(u: str | None) -> str | None:
                """需鉴权的网关产物 URL → 签名代理端点；公开 URL（CDN/预签名）原样。

                同源判定：产物 URL 主机 == 模型 base_url 主机 → 必是网关 /content、
                /files 端点（标准协议要求 Bearer），走代理。跨源主机多为 CDN/
                S3 预签名（带 key 反而打挂），保持客户端裸下载不变。
                """
                if not u or is_custom_direct or not fwd_headers or u.startswith("data:"):
                    return u
                try:
                    if urlparse(u).hostname != urlparse(str(getattr(executor, "base_url", "") or "")).hostname:
                        return u
                except Exception:
                    return u
                return _sign_asset_proxy_url(u, fwd_headers)

            payload = {
                "code": 200,
                "data": {
                    "status": "success",
                    "node_type": node_type,
                    "output_url": rewrite(final.output_url),
                    "output_urls": [rewrite(u) for u in (final.output_urls or ([final.output_url] if final.output_url else []))],
                    "plain_text": final.plain_text,
                    "last_frame_url": rewrite(getattr(final, "last_frame_url", None)),
                    "consistency_score": round(best_score, 2),
                    "credits_consumed": price or None,
                    "credits_balance": user.credits if price > 0 else None,
                    "download_headers": dl_headers or None,
                },
            }
            yield f'data: {json.dumps(payload, ensure_ascii=False)}\n\n'
        except Exception as exc:
            logger.exception("node-execute SSE 异常")
            yield f'data: {json.dumps({"code": 500, "message": f"服务异常: {exc}"}, ensure_ascii=False)}\n\n'

    async def heartbeat_wrap(gen):
        """心跳包装：任务运行期每 15s 发 SSE 注释行保活代理链（nginx/Vite）。

        注释行（冒号开头）是 SSE 规范的心跳形态——客户端 EventSource/fetch
        解析器自动忽略，代理服务器视为活动数据刷新 read timeout。
        """
        import asyncio as _aio
        queue: _aio.Queue = _aio.Queue()

        async def pump():
            try:
                async for chunk in gen:
                    await queue.put(chunk)
            finally:
                await queue.put(None)

        pump_task = _aio.create_task(pump())
        try:
            while True:
                try:
                    item = await _aio.wait_for(queue.get(), timeout=15.0)
                except _aio.TimeoutError:
                    yield ": keepalive\n\n"
                    continue
                if item is None:
                    break
                yield item
        finally:
            pump_task.cancel()

    return StreamingResponse(
        heartbeat_wrap(sse_gen()),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",  # nginx 不缓冲 SSE（否则心跳被攒批，保活失效）
        },
    )
