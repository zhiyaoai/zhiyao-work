"""工作流画板执行服务。

职责：
1. 拓扑排序节点（按 edges 依赖关系）
2. 链注入：resolve_node_inputs 将上游节点输出注入下游
3. 调用对应 Provider 执行生成（单节点统一入口 _execute_node_core，
   串行/并行两种调度壳只差 emit 适配器——2026-09 三路合一重构）
4. 下载结果到 design/assets/ 本地
5. 通过 SSE 回推执行进度与结果
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from pathlib import Path
from typing import Any, AsyncGenerator
from urllib.parse import quote

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.models.model_config import ModelConfig
from app.services.canvas_providers import (
    NodeExecutor,
    ExecutionResult,
    CyberbaraProvider,
    ReplicateProvider,
    AgnesProvider,
    OpenAICompatProvider,
    SeedanceProvider,
)
from app.services.keypool import keypool, KeyEntry

logger = logging.getLogger(__name__)

# FR-1.5 质量评估 + 自动重试参数（P1-5：重试上限收敛至 settings.CANVAS_MAX_RETRIES）
_QUALITY_THRESHOLD: float = 0.7
_MAX_RETRIES: int = settings.CANVAS_MAX_RETRIES
# 2026-09 三路合一清理：原执行队列（_execute_queue/_ensure_worker/_queue_worker，
# P5 预留的多节点排队机制）从未接入任何调用方，属死代码且 _queue_worker 静默吞
# 异常——已整块删除。_run_single_node（队列消费函数，功能最全但无调用者）同样
# 并入 _execute_node_core 后删除


def _compute_consistency_score(result: ExecutionResult, prompt: str,
                                resolved: dict[str, Any]) -> float:
    """启发式质量评估：计算 consistency_score（0-1）。

    无外部 AI 审美模型时，基于输出完整性 + prompt 丰富度 + 参考图数量做启发式打分。
    Provider 可在 ExecutionResult.consistency_score 中覆盖此值。
    """
    if result.consistency_score is not None:
        return result.consistency_score
    if result.status != "success":
        return 0.0
    score = 0.6  # 有输出即基础分
    node_type = result.node_type
    if node_type in ("image", "video"):
        if result.output_url:
            score += 0.1
        if len(prompt.strip()) > 20:
            score += 0.1
        ref_count = (len(resolved.get("character_refs", []))
                     + len(resolved.get("style_refs", []))
                     + len(resolved.get("reference_imgs", [])))
        if ref_count > 0:
            score += min(0.1, ref_count * 0.05)
    elif node_type == "text":
        if result.plain_text and len(result.plain_text) > 10:
            score = 0.9
    elif node_type == "audio":
        if result.output_url:
            score = 0.85
    else:
        score = 0.8
    return min(0.95, score)


async def _emit_progress(node_id: str, event_queue: asyncio.Queue | None,
                          send_event, max_duration: int = 300) -> asyncio.Task:
    """启动进度模拟任务：按时间线性递增发射 node_progress 事件。

    异步 provider 轮询不返回真实进度，用 elapsed/max_duration 估算。
    返回 asyncio.Task，执行完成后需取消。
    """

    async def _progress_loop():
        elapsed = 0
        interval = 3
        while elapsed < max_duration:
            await asyncio.sleep(interval)
            elapsed += interval
            progress = min(95, int(elapsed / max_duration * 100))
            evt = {"type": "node_progress", "node_id": node_id, "progress": progress}
            if event_queue is not None:
                await event_queue.put(evt)
            elif send_event is not None:
                await send_event(evt)

    return asyncio.create_task(_progress_loop())


def topological_layers(
    nodes: list[dict[str, Any]],
    edges: list[dict[str, Any]],
    execute_node_ids: list[str] | None = None,
) -> list[list[dict[str, Any]]]:
    """分层拓扑排序：返回可并行执行的节点层（Kahn 算法分层变体）。

    与 topological_sort 的区别：不返回扁平列表，而是返回 list[list]，
    每个内层 list 是同一层中互不依赖的节点，可并行执行。

    算法：
    - 第 0 层 = 所有入度为 0 的节点
    - 移除当前层后，入度归 0 的节点构成下一层
    - 有环时，剩余节点作为最后一层（不阻塞执行）

    Args:
        nodes: 节点列表
        edges: 边列表
        execute_node_ids: 仅这些节点出现在结果层中（其他节点仍参与拓扑计算
                         以保证依赖顺序正确，但不出现在结果中）。None=全部节点。

    Returns:
        list[list[dict]]: 每层内节点互不依赖，可 asyncio.gather 并行。
    """
    node_map = {n["id"]: n for n in nodes}
    run_set = set(execute_node_ids) if execute_node_ids is not None else None

    in_degree = {n["id"]: 0 for n in nodes}
    adj: dict[str, list[str]] = {n["id"]: [] for n in nodes}

    for e in edges:
        src, tgt = e.get("source"), e.get("target")
        if src in adj and tgt in in_degree:
            adj[src].append(tgt)
            in_degree[tgt] += 1

    layers: list[list[dict[str, Any]]] = []
    remaining = set(in_degree.keys())

    while remaining:
        layer_ids = [nid for nid in remaining if in_degree[nid] == 0]
        if not layer_ids:
            # 有环：剩余节点作为最后一层
            layer_ids = list(remaining)

        layer: list[dict[str, Any]] = []
        for nid in layer_ids:
            remaining.discard(nid)
            # 无论是否在 run_set，都需移除以推进拓扑
            for neighbor in adj.get(nid, []):
                in_degree[neighbor] -= 1
            # 只有 run_set 内的节点才出现在结果层中
            if run_set is None or nid in run_set:
                if nid in node_map:
                    layer.append(node_map[nid])

        if layer:
            layers.append(layer)

    return layers


def resolve_node_inputs(node_id: str, edges: list[dict[str, Any]],
                        node_outputs: dict[str, dict[str, Any]],
                        node_data: dict[str, Any] | None = None,
                        assets_dir: str = "") -> dict[str, Any]:
    """链注入：按边类型(edgeType)分桶收集上游输出，注入到 resolved_inputs。

    边类型决定上游输出注入下游哪个参考槽（对标 Midjourney --cref/--sref）：
    - character: 角色参考 → character_refs（保持人物一致）
    - style: 风格参考 → style_refs（保持画风一致）
    - scene: 场景参考 → scene_refs（保持场景一致，合并进 reference_imgs）
    - prop: 道具参考 → prop_refs（保持道具一致，合并进 reference_imgs）
    - reference: 通用参考图 → reference_imgs（图生图/局部重绘底图）
    - continuity: 连续性锚定 → continuity_url（首帧锚定，上游输出作为下游首帧/底图，保持镜头衔接）
    - context: 上下文注入（默认）→ 文本进 texts，图片进 image_urls（向后兼容）

    scene/prop 合并进 reference_imgs（顺序: prop → scene → reference），供 provider 统一取用。

    参考说明（批次 D 简化）：不再自动编织 reference_notes 前缀——引用文本
    （「图像节点1（角色参考）=图1」）已由前端直接写入下游节点 prompt，
    prompt 即最终 prompt，用户与 AI 均可直接编辑（2026-10 死链清除：键与
    全部 provider 读取点已删）。
    返回结构含 character_refs/style_refs/scene_refs/prop_refs/reference_imgs（每项 {url, weight, title, role}），
    continuity_url（首帧锚定 URL），以及向后兼容的 texts/image_url/image_urls/video_url/audio_url。
    """
    texts: list[str] = []
    image_urls: list[str] = []
    character_refs: list[dict[str, Any]] = []
    style_refs: list[dict[str, Any]] = []
    scene_refs: list[dict[str, Any]] = []
    prop_refs: list[dict[str, Any]] = []
    reference_imgs: list[dict[str, Any]] = []
    # R72 shot 桶：成片节点（stitch）按时间轴顺序收集镜头（shot 边上游）
    shots: list[dict[str, Any]] = []
    image_url = video_url = audio_url = continuity_url = None

    for e in edges:
        if e.get("target") != node_id:
            continue
        uid = e.get("source")
        if not uid:
            continue
        edge_type = e.get("edgeType") or "context"
        weight = e.get("weight")
        if weight is None:
            weight = 100
        out = node_outputs.get(uid, {})
        # P0 修复（2026-09）：title 回退 node_type 是对账失效的帮凶——上游 node_outputs
        # 无 title 时全部回落为 "image"，绑定区对账的标题匹配永远失败。宁可空串
        # （对账把未命中图垫底保原序），也不要假 title 干扰匹配
        title = out.get("title") or ""
        if out.get("plain_text"):
            texts.append(out["plain_text"])
        url = out.get("output_url")
        # 本地副本优先：生成节点在产出时已把结果下载到 design/assets/（local_path）。
        # output_url 可能是局域网网关地址（如 http://192.168.x.x:8001/v1/files/...），
        # 该地址只在本机可达——下游若走远程网关（chat 降级协议转 TraeWork 等），
        # 传这个 URL 会被静默丢弃。改写为后端 /asset 展示端点 URL：
        # - 所有 provider 的本地转换器（_local_to_data_uri/_to_transferable/
        #   _load_image_bytes）都识别该形态并转 base64；
        # - 旧 provider（agnes/replicate）透传时至少在本机可预览/调试。
        local = out.get("local_path")
        if url and local:
            p_local = Path(local)
            if not p_local.is_absolute() and assets_dir:
                # _download_asset 返回工作区根相对路径（design/assets/xxx），而
                # assets_dir = <workspace>/design/assets——依次以工作区根/其父/自身
                # 为基探测，兼容相对根、相对 assets、纯文件名三种形态
                ad = Path(assets_dir)
                for base in (ad.parent.parent, ad.parent, ad):
                    if (base / p_local).is_file():
                        p_local = base / p_local
                        break
            if p_local.is_file():
                url = f"/api/client/canvas/asset?path={quote(str(p_local))}"
        if not url:
            continue
        ntype = out.get("node_type", "")
        # R72 shot 边：成片时间轴顺序语义，不注入任何参考槽——否则会落进
        # 下方 else 分支被当 context 误入 image_url 通用参考槽
        if edge_type == "shot":
            if ntype == "video" and url:
                # 镜头序号/场次从上游节点输出透传（storyboard 写入 data，存档时带上）
                shots.append({
                    "url": url, "local_path": out.get("local_path"),
                    "shot_index": out.get("shot_index") or 9999,
                    "shot_group": out.get("shot_group") or "",
                    "title": title, "node_id": uid,
                })
            continue
        if ntype == "image":
            item = {"url": url, "weight": weight, "title": title, "role": edge_type}
            if edge_type == "character":
                character_refs.append(item)
            elif edge_type == "style":
                style_refs.append(item)
            elif edge_type == "scene":
                scene_refs.append(item)
            elif edge_type == "prop":
                prop_refs.append(item)
            elif edge_type == "reference":
                reference_imgs.append(item)
            elif edge_type == "continuity":
                if not continuity_url:
                    continuity_url = url
            else:
                if not image_url:
                    image_url = url
                image_urls.append(url)
        elif ntype == "video":
            if edge_type == "continuity":
                # 尾帧链（PRD-长视频拼接链路 §6.2.3 G2 修复）：上游有尾帧产物时
                # 取尾帧图作下游首帧（真正的无缝衔接）；无尾帧降级传整段视频
                # （延长语义，依赖上游模型延长能力）。尾帧本地副本优先转 asset 端点
                lf_url = out.get("last_frame_url")
                if lf_url:
                    lf_local = out.get("last_frame_path")
                    if lf_local and assets_dir:
                        p_lf = Path(lf_local)
                        ad_lf = Path(assets_dir)
                        for base in (ad_lf.parent.parent, ad_lf.parent, ad_lf):
                            if (base / p_lf).is_file():
                                lf_url = (f"/api/client/canvas/asset"
                                          f"?path={quote(str(base / p_lf))}")
                                break
                    if not continuity_url:
                        continuity_url = lf_url
                elif url and not video_url:
                    video_url = url   # 降级：上游未返回尾帧，走视频延长语义
            elif not video_url:
                video_url = url
        elif ntype == "audio" and not audio_url:
            audio_url = url

    # scene/prop 合并进 reference_imgs（顺序: prop → scene → reference），供 provider 统一取用
    merged_refs = prop_refs + scene_refs + reference_imgs

    # 批次 D 简化：引用文本已由前端直接写入下游 prompt（「图像节点1（角色参考）=图1」），
    # 后端不再编织前缀；reference_notes 死链已清除（2026-10：恒空值不再下发/拼接）

    return {
        "texts": texts, "image_url": image_url, "image_urls": image_urls,
        "character_refs": character_refs, "style_refs": style_refs,
        "scene_refs": scene_refs, "prop_refs": prop_refs,
        "reference_imgs": merged_refs,
        "continuity_url": continuity_url,
        "video_url": video_url, "audio_url": audio_url,
        "shots": shots,
    }


async def _get_executor(model_id: str | int,
                        custom_models: dict[str, dict[str, Any]] | None = None,
                        node_type: str | None = None) -> NodeExecutor | None:
    """根据 ModelConfig 创建对应的 Provider 适配器。

    model_id 兼容两种形式：
    - 数字 id（前端 UI 下拉传 String(m.id)，如 "12"）
    - model_name（AI 工具调用可能传模型名，如 "wan2.6-i2i-preview"）

    自定义模型直连：model_id == "custom" 时从 custom_models 按节点类型取直连配置，
    不查模型库、不进 KeyPool（用户自己的 Key，不消耗平台积分）。
    node_type 为 wf 节点类型（text/image/video/audio），custom 桶 key 与之一致。

    P1 修复（2026-09 会话治理）：不再接收请求级 db session——原实现共用调用方
    （SSE 请求）的长生命周期 session，两个问题：
    ① 并行模式同层节点共享它并发查询，AsyncSession 禁止并发使用，
       "5 镜头同层"典型场景直接抛 InvalidRequestError 全层失败；
    ② 请求级 session 挂在整个 SSE 生命周期（分钟级），连接池被长任务长期占用。
    此处改为自建短会话（查完即关），两问题一并消除；查询本身毫秒级，
    短会话开销可忽略。
    """
    if str(model_id) == "custom" or str(model_id).startswith("custom:"):
        mid = str(model_id)
        # custom:<cmId> 精确寻址某条自定义模型（前端多条自定义模型各自可选）；
        # 裸 "custom" 按节点类型分桶取（该类型第一条，向后兼容）
        cm = (custom_models or {}).get(mid) if mid != "custom" else None
        if cm is None:
            cm = (custom_models or {}).get(node_type or "")
        if not cm or not cm.get("model") or not cm.get("base_url"):
            return None
        return OpenAICompatProvider(
            base_url=str(cm["base_url"]),
            api_key=str(cm.get("api_key") or ""),
            model_name=str(cm["model"]),
            model_type=node_type or "text",
            # 前端已退役工作流自定义模型（2026-11-03）：此分支为旧客户端兼容期保留，
            # extra_params 同样透传（旧前端自定义模型配置里若带 extra_params）
            extra_params=cm.get("extra_params") or None,
        )

    from app.database import AsyncSessionLocal
    async with AsyncSessionLocal() as db:
        # 先尝试按数字 id 查询（前端 UI 正规路径）
        config = None
        try:
            numeric_id = int(model_id)
            result = await db.execute(
                select(ModelConfig).where(ModelConfig.id == numeric_id)
            )
            config = result.scalar_one_or_none()
        except (ValueError, TypeError):
            pass
        # 数字 id 未命中或非数字 → 按 model_name 查询（AI 工具传模型名的兜底）
        if config is None:
            result = await db.execute(
                select(ModelConfig).where(ModelConfig.model_name == str(model_id))
            )
            config = result.scalar_one_or_none()
        if not config:
            return None
        # 多 Key 池：acquire 一个可用 key（未配置 api_keys 时返回 None，回退 config.api_key）
        ke = await keypool.acquire(
            config.id, config.api_keys, config.key_pool_strategy, config.api_key
        )
        api_key = ke.key if ke else (config.api_key or "")
        # provider 构造参数与 Key 池上下文在会话关闭前取出（detached 后属性访问受限）
        provider_cfg = {
            "base_url": config.base_url, "api_key": api_key,
            "model_name": config.model_name, "model_type": config.model_type,
            "async_mode": config.async_mode, "poll_interval": config.poll_interval,
            "max_poll_duration": config.max_poll_duration,
            # 附加参数透传（2026-11-03）：后台配置的非标参数，provider 侧浅合并进请求体
            "extra_params": config.extra_params or None,
            # 能力矩阵透传（2026-11-07）：size_values 白名单进 provider，
            # _map_size 钳制映射结果（防网关对白名单外 size 静默回退默认值）
            "capabilities": config.capabilities or None,
        }
        protocol = config.protocol
        kp_model_id = config.id
        # 单次价格（画板计费）：会话关闭前随其他 detached 字段一并取出。
        # 自定义模型直连分支（上方）不查库，无此属性 → node-execute 视为不计费。
        model_price = int(config.credits_per_call or 0)
        model_display_name = config.name

    if protocol == "cyberbara":
        executor = CyberbaraProvider(**provider_cfg)
    elif protocol == "replicate":
        executor = ReplicateProvider(**provider_cfg)
    elif protocol == "agnes":
        # Agnes Video V2.0：异步视频生成（POST /v1/videos + 轮询 /agnesapi）
        executor = AgnesProvider(**provider_cfg)
    elif protocol == "seedance":
        # Seedance 网关协议：/v1/videos 任务式视频生成（图生视频 image 数组 + 音画同步）
        executor = SeedanceProvider(**provider_cfg)
    else:
        # 默认走 OpenAI 兼容协议（text 节点，构造参数仅前四项）
        executor = OpenAICompatProvider(
            base_url=provider_cfg["base_url"], api_key=provider_cfg["api_key"],
            model_name=provider_cfg["model_name"], model_type=provider_cfg["model_type"],
        )

    # 挂载 Key 池上下文，供调用方在执行后 release/report
    executor._kp_model_id = kp_model_id  # type: ignore[attr-defined]
    executor._kp_entry: KeyEntry | None = ke  # type: ignore[attr-defined]
    # 挂载计费上下文（node-execute 扣费用；custom 直连分支无此属性 → 0 不计费）
    executor._model_price: int = model_price  # type: ignore[attr-defined]
    executor._model_display_name: str = model_display_name  # type: ignore[attr-defined]
    return executor


async def _release_executor(executor: NodeExecutor, success: bool) -> None:
    """节点执行后回收 Key 池：成功 report_success，失败/异常仅 release。

    Provider 内部的 HTTP 错误分类（4xx 熔断 vs 5xx 不熔断）由各 Provider 自行
    调用 keypool.report_failure 处理；此处只做通用的 release + success 上报。
    """
    model_id = getattr(executor, "_kp_model_id", None)
    entry: KeyEntry | None = getattr(executor, "_kp_entry", None)
    if model_id is not None and entry is not None:
        if success:
            await keypool.report_success(model_id, entry)
        await keypool.release(model_id, entry)


# Windows 保留设备名（大小写不敏感）——文件名命中会被系统吞掉或报错
_WIN_RESERVED = {"CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4",
                 "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2",
                 "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"}


def _slugify(title: str, node_type: str, shot_index: Any = None) -> str:
    """节点标题 → 文件名语义前缀（2026-11-04 产物语义化命名方案 §4.1）。

    规则：去 Windows 非法字符（\\/:*?"<>|）与控制字符、emoji；分隔符归一为
    连字符；长度截断 40 字符；shot 节点带编号时前缀补零（shot03_，成片排序与
    文件名排序一致）；清洗后为空回退 node_type（保底可辨识）。
    """
    if shot_index is not None:
        try:
            si = int(shot_index)
            prefix = f"shot{si:02d}_"
        except (TypeError, ValueError):
            prefix = ""
    else:
        prefix = ""
    # 去 emoji 与各种符号（保留中日韩文字/字母/数字/空格/常用中文标点转空格）
    cleaned = "".join(
        ch for ch in str(title or "")
        if not (0x1F000 <= ord(ch) <= 0x1FFFF)     # emoji 补充平面
        and not (0x2600 <= ord(ch) <= 0x27BF)      # 杂项符号/装饰符号
        and not (0xFE00 <= ord(ch) <= 0xFE0F)      # 变体选择符
        and not (ord(ch) < 0x20)                   # 控制字符
    )
    # Windows 非法字符 → 连字符
    for bad in '\\/:*?"<>|':
        cleaned = cleaned.replace(bad, "-")
    # 分隔符归一：中文标点/空白 → 连字符，再折叠连续连字符
    cleaned = (cleaned
               .replace("：", "-").replace("·", "-").replace("—", "-").replace("—", "-")
               .replace("，", "-").replace("。", "-").replace("？", "-").replace("！", "-")
               .replace("（", "-").replace("）", "-").replace("(", "-").replace(")", "-")
               .replace(" ", "-"))
    while "--" in cleaned:
        cleaned = cleaned.replace("--", "-")
    # NTFS 尾陷阱：文件名结尾的空格/点会被系统静默剥离（"a..png"→"a.png"），
    # 与预期 url 引用不一致——方案 §10-1 明确列出的坑，尾剥后截断
    cleaned = cleaned.strip("-").rstrip(" .")[:40].rstrip(" .")
    if not cleaned or cleaned.split("-")[0].upper() in _WIN_RESERVED:
        cleaned = node_type if not cleaned else f"{node_type}-{cleaned}"
    return f"{prefix}{cleaned}"


async def _download_asset(url: str, assets_dir: str, node_type: str,
                         auth_headers: dict[str, str] | None = None,
                         title: str = "", shot_index: Any = None,
                         lf_marker: bool = False) -> str | None:
    """下载生成结果到 design/assets/ 目录，返回本地相对路径。

    auth_headers：401/403 重试凭据（2026-11-02 终态）。下载策略坚持标准
    OpenAI 协议默认行为——裸下载（标准协议产物是公开 URL；预签名 URL 对
    Authorization 头敏感，盲带反而 403）。仅当网关回 401/403 证明自己
    不标准时，才带 provider 声明的凭据重试一次（与 /videos 404→试
    /v1/videos 的既有防御同款模式：标准优先、按证据升级）。

    title/shot_index（2026-11-04 产物语义化命名）：文件名携带节点标题语义
    （{_slugify(title)}_{uuid8}.{ext}），用户在文件树/资源管理器可直接对上
    画板节点；uuid 尾缀保证重生成多版本不覆盖，无去重逻辑必要。旧文件不做
    迁移（读取链路按 url 引用，不解析文件名）。

    lf_marker（尾帧图专用）：文件名在 uuid 前插 _lf_ 段（{语义}_lf_{uuid8}.png），
    与前端 extractLastFrameFallback 的尾帧命名规范统一（方案 §4.1：尾帧规则
    不变，_lf 后缀已可辨识）——尾帧链两个实现命名同构，用户手工辨认/清理
    扫描规则不分裂。
    """
    try:
        ext = ".mp4" if node_type == "video" else ".png"
        if node_type == "audio":
            ext = ".mp3"
        lf_seg = "_lf_" if lf_marker else ""
        filename = f"{_slugify(title, node_type, shot_index)}{lf_seg}_{uuid.uuid4().hex[:8]}{ext}"
        local_path = Path(assets_dir) / filename
        local_path.parent.mkdir(parents=True, exist_ok=True)

        async with httpx.AsyncClient(timeout=settings.CANVAS_DOWNLOAD_TIMEOUT) as client:
            # 第一次：标准裸下载
            resp = await client.get(url)
            # 401/403 且 provider 声明了凭据 → 补鉴权重试一次（网关不标准的兜底）
            if resp.status_code in (401, 403) and auth_headers:
                logger.info("[AssetDL] 裸下载 %d，按 provider 凭据补鉴权重试: %s",
                            resp.status_code, url[:120])
                resp = await client.get(url, headers=auth_headers)
            resp.raise_for_status()
            # 产物完整性校验（2026-11-06 空图事故）：HTTP 200 但内容为空/HTML 错误页/
            # PNG 缺 IEND 时不能当产物落盘——用户实测"传回来的是空的"（网关 /files
            # 端点 200 + 空 body）。校验规则：①非空；②二进制媒体头（PNG 魔数/JPEG
            # FFD8/MP4 ftyp/MP3 ID3|FFFB）；不匹配视为下载失败走 None 路径（上层
            # 节点标 error，前端可见"下载失败"而非空白成功图）
            content = resp.content
            if not content or len(content) < 16:
                raise ValueError(f"下载内容过短({len(content)}B)，疑似空产物")
            head4 = content[:4]
            is_png = head4 == b"\x89PNG"
            is_jpg = content[:2] == b"\xff\xd8"
            is_mp4 = b"ftyp" in content[:16]
            is_mp3 = head4 in (b"ID3\x00",) or content[:2] in (b"\xff\xfb", b"\xff\xf3", b"\xff\xf2")
            is_webp = content[:4] == b"RIFF" and content[8:12] == b"WEBP"
            if not any([is_png, is_jpg, is_mp4, is_mp3, is_webp]):
                # HTML 错误页（<!doctype/）等：200 但非媒体
                head_preview = content[:80].decode("utf-8", "replace").replace("\n", " ")
                raise ValueError(f"下载内容非媒体格式（开头: {head_preview}）")
            if is_png and not _png_complete_bytes(content):
                raise ValueError("PNG 缺 IEND 结尾（截断）")
            local_path.write_bytes(content)
        logger.info("[AssetDL] 下载成功: %s → %s (%d bytes)", url[:120], local_path, len(resp.content))
        return f"design/assets/{filename}"
    except Exception as e:
        logger.warning("[AssetDL] 下载失败: %s → %s (%s: %s)", url[:120], node_type,
                       type(e).__name__, str(e)[:200])
        return None


def _png_complete_bytes(content: bytes) -> bool:
    """PNG 完整性校验（字节版，_download_asset 内联用）：以 IEND 块结尾。"""
    return len(content) >= 12 and content[-8:-4] == b"IEND"


def _png_complete(p: Path) -> bool:
    """PNG 完整性校验（尾帧截断防护）：文件存在且以 IEND 块结尾。

    PNG 规范：文件尾必为 12 字节的 IEND 块（length=0 + "IEND" + CRC）。
    网关抽帧竞态中可能拿到写入中途的半张图（魔数在但 IEND 未落盘），
    校验尾 8 字节 CRC 部分 + 4 字节 "IEND" 标识。
    """
    try:
        if not p.is_file() or p.stat().st_size < 12:
            return False
        with p.open("rb") as f:
            f.seek(-8, 2)  # IEND 块末 8 字节：4 字节 "IEND" + 4 字节 CRC
            return f.read(4) == b"IEND"
    except OSError:
        return False


async def _extract_last_frame_fallback(video_local: str | None,
                                        assets_dir: str) -> str | None:
    """本地 ffmpeg 抽尾帧兜底（尾帧链第三层保障）。

    网关竞态探测（provider 层）与尾帧下载（_download_asset）都失败时，视频本体
    已落盘——用 ffmpeg -sseof -0.1 直接抽最后一帧 PNG，尾帧链不断。

    Returns:
        design/assets/xxx.png 相对路径；失败（ffmpeg 缺失/视频未落盘）返回 None
    """
    if not video_local:
        return None
    try:
        from app.services.canvas_providers.stitch import _run_ffmpeg
        p = Path(video_local)
        if not p.is_absolute() and assets_dir:
            ad = Path(assets_dir)
            for base in (ad.parent.parent, ad.parent, ad):
                if (base / p).is_file():
                    p = base / p
                    break
        if not p.is_file():
            return None
        out = p.with_name(f"{p.stem}_lf_{uuid.uuid4().hex[:6]}.png")
        # -sseof -0.1：定位到文件末尾前 0.1s，取 1 帧 → 最后一帧
        rc, err = await _run_ffmpeg([
            "-y", "-sseof", "-0.1", "-i", str(p),
            "-update", "1", "-frames:v", "1", str(out),
        ], timeout=120)
        if rc != 0:
            logger.warning("[LastFrame] ffmpeg 抽帧失败 (rc=%d): %s", rc,
                           err[-200:].decode(errors="ignore"))
            return None
        rel = f"design/assets/{out.name}"
        logger.info("[LastFrame] ffmpeg 本地抽帧成功: %s → %s", p.name, rel)
        return rel
    except Exception as e:
        logger.warning("[LastFrame] 本地抽帧兜底异常: %s", str(e)[:200])
        return None


async def _run_stitch_node(node: dict[str, Any], edges: list[dict[str, Any]],
                           node_outputs: dict[str, dict[str, Any]],
                           assets_dir: str, send_event) -> dict[str, Any]:
    """R72 成片节点执行：shots 分桶 → StitchProvider（ffmpeg 串接）→ 存档 + 质检标记回写。

    质检标记（quality_flags：{上游node_id: [black_edge/download_failed...]}）通过
    node_quality_flags 事件回推前端，前端写到上游视频节点 wfData.qualityFlags
    （节点角标 ⚠，AI prompt 可感知并对标记段重生成）。
    """
    from app.services.canvas_providers import StitchProvider

    node_id = node["id"]
    node_data = node.get("data", {}) or {}
    resolved = resolve_node_inputs(node_id, edges, node_outputs, node_data, assets_dir)

    await send_event({"type": "node_start", "node_id": node_id,
                      "node_type": "stitch", "model": "ffmpeg"})
    try:
        provider = StitchProvider(base_url="", api_key="", model_name="stitch",
                                  model_type="stitch")
        # assets_dir 传给 provider（shots local_path 探测基 + 成片输出目录）
        result = await provider.execute(node_data.get("prompt", ""), resolved,
                                        {**node_data, "_assets_dir": assets_dir})
    except Exception as e:
        logger.exception("[Stitch] 节点执行异常: %s", node_id)
        await send_event({"type": "node_error", "node_id": node_id, "error": str(e)})
        return {"node_type": "stitch", "error": str(e)}

    quality_flags = ((result.raw or {}).get("quality_flags")) or {}
    shot_count = int((result.raw or {}).get("shot_count") or 0)

    if result.status == "success":
        # 展示 URL：本地绝对路径转 /asset 端点（前端 <video> 直接播放）
        display_url = result.output_url
        if result.local_path:
            p_abs = Path(assets_dir).parent.parent / result.local_path
            if p_abs.is_file():
                display_url = f"/api/client/canvas/asset?path={quote(str(p_abs))}"
        node_outputs[node_id] = {
            "node_type": "stitch",
            "output_url": display_url,
            "output_urls": [display_url] if display_url else [],
            "local_path": result.local_path,
            "plain_text": None,
        }
        await send_event({
            "type": "node_success", "node_id": node_id, "node_type": "stitch",
            "output_url": display_url,
            "output_urls": [display_url] if display_url else [],
            "local_path": result.local_path, "local_paths": [result.local_path],
            "plain_text": None, "consistency_score": 0.9,
            "shot_count": shot_count,
            "quality_flags": quality_flags,
        })
        return node_outputs[node_id]

    await send_event({"type": "node_error", "node_id": node_id,
                      "error": result.error or "成片失败"})
    # 失败也回推质检标记（下载失败段对用户可见）
    await send_event({"type": "node_quality_flags", "node_id": node_id,
                      "quality_flags": quality_flags})
    return {"node_type": "stitch", "error": result.error}


async def _execute_node_core(
    node: dict[str, Any], edges: list[dict[str, Any]],
    node_outputs: dict[str, dict[str, Any]],
    assets_dir: str, emit,
    custom_models: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """单节点执行核心（三路合一，2026-09 漂移治理）。

    历史背景：此前存在三份几乎相同的单节点执行实现（串行内联 / 死代码
    _run_single_node / _execute_node_parallel），各自漂移出不同 bug（串行缺尾帧链
    与 shot_index 透传、并行漏传 assets_dir 等）。本函数是唯一权威实现，
    调用方差异仅体现在 emit 适配器：
    - 串行壳（execute_canvas）：事件即时 yield
    - 并行壳（_execute_parallel）：事件推入 asyncio.Queue

    完整功能（此前仅部分路径具备，现统一）：FR-1.5 重试 + 质量评分、多变体
    output_urls 下载、尾帧链三层保障（网关回传→下载 / 竞态探测 / 本地 ffmpeg
    抽帧）、R72 shotIndex/shotGroup 透传（成片排序）、进度模拟事件。

    Args:
        emit: 异步回调 `await emit(evt)`，evt 为 SSE 事件 dict。
        node_outputs: 写入该节点输出（供下游链注入）。

    Returns:
        该节点输出 dict（成功含 output_url/last_frame_path 等；失败含 error）。
    """
    node_id = node["id"]
    node_type = node.get("type", "note")
    node_data = node.get("data") or {}

    # R72 成片节点：本地 ffmpeg 串接（不走模型配置/KeyPool，直达 StitchProvider）
    if node_type == "stitch":
        return await _run_stitch_node(node, edges, node_outputs, assets_dir, emit)

    model_id = node_data.get("modelId")
    if not model_id:
        await emit({"type": "node_error", "node_id": node_id, "error": "未配置模型"})
        return node_outputs.setdefault(node_id, {"node_type": node_type, "error": "no model"})

    executor = await _get_executor(model_id, custom_models, node_type)
    if not executor:
        node_outputs[node_id] = {"node_type": node_type, "error": "model not found"}
        await emit({"type": "node_error", "node_id": node_id,
                    "error": f"模型不存在: {model_id}"})
        return node_outputs[node_id]

    try:
        # 链注入（assets_dir 供本地副本改写：局域网网关 URL → /asset 端点）
        resolved = resolve_node_inputs(node_id, edges, node_outputs, node_data, assets_dir)
        prompt = node_data.get("prompt", "")
        # 合并上游文本到 prompt
        if resolved["texts"]:
            prompt = "\n".join(resolved["texts"]) + "\n" + prompt

        await emit({"type": "node_start", "node_id": node_id,
                    "node_type": node_type, "model": executor.model_name})

        # FR-1.5：自动重试 + 质量评估（acquire 一次，所有重试复用同一 executor，最后只 release 一次）
        best_result: ExecutionResult | None = None
        best_score: float = 0.0
        result: ExecutionResult | None = None
        for attempt in range(_MAX_RETRIES + 1):
            progress_task = await _emit_progress(node_id, None, emit)
            try:
                result = await executor.execute(prompt, resolved, node_data)
            except Exception:
                progress_task.cancel()
                raise
            progress_task.cancel()

            if result.status != "success":
                best_result = result
                break

            score = _compute_consistency_score(result, prompt, resolved)
            if score > best_score:
                best_score = score
                best_result = result
            if score >= _QUALITY_THRESHOLD or attempt >= _MAX_RETRIES:
                break
            await emit({"type": "node_progress", "node_id": node_id,
                        "progress": 0, "retry": attempt + 1})

        final = best_result if best_result is not None else result
        assert final is not None  # 循环至少执行一次

        if final.status == "success":
            # 产物下载前置（2026-11-06 空图事故）：媒体节点必须先把产物拉到本地——
            # 下载失败（网关 /files 404、空产物校验不过等）时不再进 success 分支
            # （旧逻辑下载失败仍 node_success + local_path=None → 节点显示空白图），
            # 直接按执行失败处理，前端可见真实原因
            output_url = final.output_url
            output_urls = list(final.output_urls) if final.output_urls else (
                [output_url] if output_url else []
            )
            local_paths: list[str | None] = []
            if node_type in ("image", "video", "audio"):
                auth_headers = getattr(final, "download_headers", None) or {}
                dl_title = str(node_data.get("title") or "")
                dl_shot_idx = node_data.get("shotIndex")
                for u in output_urls:
                    local_paths.append(await _download_asset(
                        u, assets_dir, node_type, auth_headers,
                        title=dl_title, shot_index=dl_shot_idx) if u else None)
                if output_urls and all(p is None for p in local_paths):
                    node_outputs[node_id] = {
                        "node_type": node_type,
                        "error": (
                            f"产物下载失败：网关生成成功但无法取回文件"
                            f"（{len(output_urls)} 个产物全部下载失败，详见服务端日志 [AssetDL]）"
                        ),
                    }
                    await emit({"type": "node_error", "node_id": node_id,
                                "error": node_outputs[node_id]["error"]})
                    return node_outputs[node_id]
            output_url = final.output_url
            # P0-2：多变体输出（image 节点，对标 Midjourney 网格）；其他节点退化为 [output_url]
            output_urls = list(final.output_urls) if final.output_urls else (
                [output_url] if output_url else []
            )

            local_path = local_paths[0] if local_paths else None

            # 尾帧图落盘（PRD-长视频拼接链路 §6.2.3）：视频节点网关返回 last_frame_url 时
            # 下载到 design/assets/，供下游 continuity 边取作首帧（尾帧链）。
            # 三层保障：①网关返回尾帧 URL → 下载；②网关竞态探测命中（provider 层）→ 同一下载；
            # ③均失败 → 本地 ffmpeg 从已落盘视频本体抽尾帧（视频在、尾帧链不断）
            last_frame_url = getattr(final, "last_frame_url", None)
            last_frame_local = None
            last_frame_display = None
            if node_type == "video" and last_frame_url:
                # 尾帧下载重试（2026-09 网关抽帧竞态修复）：网关实测「抽取成功」
                # (17:42:54) 先于 ffmpeg 进程退出 (17:42:57)——期间 last_frame 端点
                # 已 200 但 PNG 仍在写入，FileResponse 按旧 stat 发 Content-Length、
                # 实读字节不足 → ASGI "Response content shorter than Content-Length"
                # → 我们收到截断流，httpx 抛 RemoteProtocolError，单次下载即失败。
                # ffmpeg 退出后文件即稳定，2.5s 间隔重试（3 次，共覆盖 ~5s 窗口）。
                # 截断静默变体防护：网关 stat 到写入中途尺寸 → Content-Length 偏小
                # → 流收满"成功"，但存的是半张 PNG（首部魔数在、IEND 缺失）——
                # 校验 PNG 完整结尾（IEND 块），坏图视同失败进重试
                for lf_attempt in range(3):
                    last_frame_local = await _download_asset(
                        last_frame_url, assets_dir, "image",
                        getattr(final, "download_headers", None) or {},
                        title=str(node_data.get("title") or ""),
                        shot_index=node_data.get("shotIndex"),
                        lf_marker=True)
                    if last_frame_local and _png_complete(
                            Path(assets_dir).parent.parent / last_frame_local):
                        break
                    last_frame_local = None
                    if lf_attempt < 2:
                        await asyncio.sleep(2.5)
                logger.info("[LastFrame] 尾帧落盘: node=%s url=%s → %s (尝试 %d 次)",
                            node_id, last_frame_url[:120], last_frame_local,
                            lf_attempt + 1)
            elif node_type == "video":
                logger.warning(
                    "[LastFrame] 网关未回传尾帧，走本地 ffmpeg 抽帧兜底: node=%s", node_id)
            if node_type == "video" and not last_frame_local:
                last_frame_local = await _extract_last_frame_fallback(local_path, assets_dir)
            # 尾帧展示 URL（前端上游参考缩略图用：video 上游的 mp4 URL 无法当 img 渲染）
            if last_frame_local:
                p_abs = Path(assets_dir).parent.parent / last_frame_local
                if p_abs.is_file():
                    last_frame_display = (
                        f"/api/client/canvas/asset?path={quote(str(p_abs))}")

            node_outputs[node_id] = {
                "node_type": node_type,
                # P0 修复（2026-09 参考图对账失效）：node_outputs 此前无 title 字段，
                # resolve_node_inputs 的 item.title 回退为 node_type（全部是 "image"）——
                # collect_ref_images 的绑定区对账（标题匹配重排）自上线起从未真正
                # 工作过（所有声明抢同一张图，多道具/多资产场景数组错位）。
                # 节点 data.title 写入 outputs，对账匹配才有数据
                "title": node_data.get("title") or "",
                "output_url": output_url,
                "output_urls": output_urls,
                "local_path": local_path,
                "local_paths": local_paths,
                "plain_text": final.plain_text,
                "last_frame_url": last_frame_url,
                "last_frame_path": last_frame_local,
                # R72 镜头序列：透传 shotIndex/shotGroup（下游 stitch 节点排序用）
                "shot_index": node_data.get("shotIndex"),
                "shot_group": node_data.get("shotGroup"),
            }
            await emit({
                "type": "node_success", "node_id": node_id, "node_type": node_type,
                "output_url": output_url, "output_urls": output_urls,
                "local_path": local_path, "local_paths": local_paths,
                "plain_text": final.plain_text,
                "consistency_score": round(best_score, 2),
                "last_frame_url": last_frame_url,
                "last_frame_path": last_frame_local,
                "last_frame_display_url": last_frame_display,
            })
            return node_outputs[node_id]
        else:
            node_outputs[node_id] = {"node_type": node_type, "error": final.error}
            await emit({"type": "node_error", "node_id": node_id,
                        "error": final.error or "未知错误"})
            return node_outputs[node_id]
    except Exception as exc:
        # 执行异常（网络/超时/DB 等）：回收 Key 池并写错误输出（不中断调用方）
        await _release_executor(executor, success=False)
        node_outputs[node_id] = {"node_type": node_type, "error": str(exc)}
        await emit({"type": "node_error", "node_id": node_id,
                    "error": f"执行异常: {exc}"})
        return node_outputs[node_id]
    finally:
        # 正常完成（成功/失败结果）回收 Key 池；异常路径已在上面的 except 释放过，
        # _release_executor 对已释放 entry 幂等安全
        pass


async def _execute_parallel(
    nodes: list[dict[str, Any]], edges: list[dict[str, Any]],
    assets_dir: str, db: AsyncSession,
    run_set: set[str] | None,
    custom_models: dict[str, dict[str, Any]] | None = None,
) -> AsyncGenerator[str, None]:
    """并行执行模式：按拓扑分层，同层节点 asyncio.gather 并行。

    SSE 事件流：
    - workflow_start {total, parallel: true}
    - layer_start {layer, node_ids}        ← 新增
    - node_start / node_success / node_error / node_skip（同层并行）
    - layer_done {layer, node_ids}         ← 新增
    - workflow_done {completed}
    """
    node_outputs: dict[str, dict[str, Any]] = {}

    # 预填充非 run_set 节点的已有输出（供下游链注入复用）
    # note 节点的文本也在此注入
    for node in nodes:
        nid = node["id"]
        ntype = node.get("type", "note")
        ndata = node.get("data") or {}
        if ntype == "note":
            node_outputs[nid] = {"node_type": "note", "plain_text": ndata.get("noteHtml", "")}
            continue
        if run_set is not None and nid not in run_set:
            existing_url = ndata.get("outputUrl")
            existing_text = ndata.get("plainText")
            if existing_url or existing_text:
                node_outputs[nid] = {
                    "node_type": ntype, "output_url": existing_url,
                    "local_path": ndata.get("localPath"), "plain_text": existing_text,
                    # title（2026-09 对账修复补漏）：复用旧输出分支此前无 title——
                    # 定妆图不重跑、只重跑视频节点时走本分支，title 空 → 绑定区
                    # 对账失配 → 参考图错位（日常最高频路径！）
                    "title": ndata.get("title") or "",
                    # R71 尾帧链：复用旧输出时保留尾帧产物（下游 continuity 边取用）
                    "last_frame_url": ndata.get("lastFrameUrl"),
                    "last_frame_path": ndata.get("lastFramePath"),
                    # R72 镜头序列：预填充透传（下游 stitch 节点排序用）
                    "shot_index": ndata.get("shotIndex"),
                    "shot_group": ndata.get("shotGroup"),
                }

    # 分层拓扑排序
    exec_id_list = list(run_set) if run_set is not None else None
    layers = topological_layers(nodes, edges, execute_node_ids=exec_id_list)

    # 统计实际执行节点数（排除 note/upload 复用/无模型；stitch 无模型也执行）
    def _is_exec_candidate(n: dict[str, Any]) -> bool:
        nd = n.get("data") or {}
        if n.get("type", "note") == "note":
            return False
        if nd.get("inputMode") == "upload" and nd.get("outputUrl"):
            return False
        if n.get("type") == "stitch":
            return True
        return bool(nd.get("modelId"))

    exec_count = sum(1 for layer in layers for node in layer if _is_exec_candidate(node))

    yield f"data: {json.dumps({'type': 'workflow_start', 'total': exec_count, 'parallel': True})}\n\n"

    for layer_idx, layer in enumerate(layers):
        # 分离需执行节点与可跳过节点
        exec_nodes: list[dict[str, Any]] = []
        for node in layer:
            nid = node["id"]
            ntype = node.get("type", "note")
            ndata = node.get("data") or {}

            # note 节点已在预填充阶段处理
            if ntype == "note":
                continue

            # upload 模式：跳过模型调用
            if ndata.get("inputMode") == "upload" and ndata.get("outputUrl"):
                node_outputs[nid] = {
                    "node_type": ntype, "output_url": ndata.get("outputUrl"),
                    "local_path": ndata.get("localPath"), "plain_text": ndata.get("plainText"),
                    # title（2026-09 对账修复补漏）：上传图节点（用户上传定妆图的
                    # 常见形态）此前无 title——绑定区对账失配致参考图错位
                    "title": ndata.get("title") or "",
                    # R71/R72 透传字段补齐（upload 图也可作尾帧/镜头上游）
                    "last_frame_url": ndata.get("lastFrameUrl"),
                    "last_frame_path": ndata.get("lastFramePath"),
                    "shot_index": ndata.get("shotIndex"),
                    "shot_group": ndata.get("shotGroup"),
                }
                yield f"data: {json.dumps({'type': 'node_skip', 'node_id': nid, 'node_type': ntype})}\n\n"
                continue

            # R72 依赖闸门：上游已失败被标记的节点跳过执行（不进 gather，真跳过）
            if node_outputs.get(nid, {}).get("error") == "upstream_failed":
                yield f"data: {json.dumps({'type': 'node_error', 'node_id': nid, 'error': '上游节点生成失败，已跳过（请修复/重试上游后重新执行本节点）'})}\n\n"
                continue

            # P1 修复：stitch 节点无 modelId（本地 ffmpeg 串接）——必须在
            # modelId 检查**之前**放行，否则并行模式成片功能整体失效
            # （旧实现落入"未配置模型"报错，_execute_node_core 的 stitch
            #  分流永远不可达）
            if ntype == "stitch":
                exec_nodes.append(node)
                continue

            if not ndata.get("modelId"):
                yield f"data: {json.dumps({'type': 'node_error', 'node_id': nid, 'error': '未配置模型'})}\n\n"
                continue

            exec_nodes.append(node)

        if not exec_nodes:
            continue

        layer_node_ids = [n["id"] for n in exec_nodes]
        yield f"data: {json.dumps({'type': 'layer_start', 'layer': layer_idx, 'node_ids': layer_node_ids})}\n\n"

        # 同层并行：asyncio.gather + 事件队列（P1 修复：core 自建短会话查模型，
        # 不再共用请求级 session——AsyncSession 禁止并发使用）
        event_queue: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()

        async def _node_task(n: dict[str, Any]) -> None:
            try:
                await _execute_node_core(
                    n, edges, node_outputs, assets_dir, event_queue.put, custom_models)
            except Exception as exc:
                await event_queue.put({"type": "node_error", "node_id": n["id"],
                                       "error": f"执行异常: {exc}"})
            finally:
                await event_queue.put(None)  # 哨兵：标记本任务结束

        tasks = [asyncio.create_task(_node_task(n)) for n in exec_nodes]

        # 排空事件队列：每个任务结束推一个 None 哨兵。
        # P2-5 断连取消（AbortController 全链贯通）：客户端 abort → SSE 连接关闭 →
        # 本生成器收到 GeneratorExit——旧实现孤儿任务继续调真实 API 烧积分跑完。
        # 此处 except GeneratorExit 主动 cancel 全部 tasks 并等待退出后再 re-raise，
        # 让 FastAPI 干净地关闭生成器；事件队列随任务取消自然不再生产
        try:
            remaining = len(tasks)
            while remaining > 0:
                event = await event_queue.get()
                if event is None:
                    remaining -= 1
                    continue
                yield f"data: {json.dumps(event)}\n\n"

            await asyncio.gather(*tasks, return_exceptions=True)
        except GeneratorExit:
            for t in tasks:
                t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            logger.info("[CanvasExec] 客户端断开，已取消本层 %d 个执行任务", len(tasks))
            raise

        yield f"data: {json.dumps({'type': 'layer_done', 'layer': layer_idx, 'node_ids': layer_node_ids})}\n\n"

        # R72 依赖闸门：本层有节点失败（无输出）→ 其直接下游标记 upstream_failed
        # （下一层的层分离循环里真跳过——事件与执行一致，不白烧 API 积分）
        failed_ids = {nid for nid in layer_node_ids
                      if "output_url" not in node_outputs.get(nid, {})
                      and "plain_text" not in node_outputs.get(nid, {})}
        if failed_ids:
            for e in edges:
                src, tgt = e.get("source"), e.get("target")
                if src in failed_ids and tgt not in node_outputs:
                    if run_set is not None and tgt not in run_set:
                        continue
                    node_outputs[tgt] = {"node_type": "unknown", "error": "upstream_failed"}

    yield f"data: {json.dumps({'type': 'workflow_done', 'completed': len(node_outputs)})}\n\n"


async def execute_canvas(graph: dict[str, Any], assets_dir: str,
                         db: AsyncSession,
                         execute_node_ids: list[str] | None = None,
                         custom_models: dict[str, dict[str, Any]] | None = None) -> AsyncGenerator[str, None]:
    """执行工作流画板（SSE 流式回推）。

    Args:
        graph: SerializedCanvasGraph { nodes, edges }
        assets_dir: design/assets/ 绝对路径
        db: 数据库会话
        execute_node_ids: 仅执行这些节点 ID。其他节点若有已有输出则复用（不重新生成）。
                         为 None 时执行全部节点。
        custom_models: 用户自定义模型直连配置（按节点类型分桶 text/image/video/audio）；
                      节点 modelId="custom" 时使用，不查模型库、不进 KeyPool、不计费。
    Yields:
        SSE 格式的字符串事件

    2026-09 移除串行分支：前端恒走并行模式，串行/并行两份脚手架
    （预填充复用/upload 跳过/依赖闸门）长期双轨漂移——本轮 title 对账
    修复即踩坑（并行分支修了、串行分支漏）。单节点核心 _execute_node_core
    本就三路合一，现执行壳也收敛为 _execute_parallel 唯一实现。
    """
    nodes = graph.get("nodes", [])
    edges = graph.get("edges", [])

    run_set = set(execute_node_ids) if execute_node_ids is not None else None
    async for chunk in _execute_parallel(nodes, edges, assets_dir, db, run_set, custom_models):
        yield chunk

