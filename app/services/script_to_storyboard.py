"""脚本转画布服务：LLM 解析剧本 → 结构化镜头表。

对标 PRD FR-1.1：脚本→画布一键生成。
后端职责：接收剧本文本 → 调 LLM 解析 → 返回结构化镜头表 JSON。
节点创建/连线由前端 AI 工具 canvas_add_nodes / canvas_connect 完成（画布操作是前端能力）。

术语口径镜像（2026-09 术语统一轮）：本文件的"视频段/子镜"两层术语是前端
src/lib/prompts.ts TERM_VIDEO_SEGMENT 常量的跨语言镜像副本，改动必须双向同步。
口径：视频段=一个 video 节点=一次模型生成（时长由模型能力决定，见 max_shot_seconds）；
子镜=段内【子镜NN】时间轴的机位/景别切换，不是独立生成单元。
"""

from __future__ import annotations

import json
import logging
import math
from typing import Any

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.services.http_shared import BROWSER_UA, _extract_origin, _get_httpx_client
from app.models.canvas_asset import CanvasAsset
from app.models.model_config import ModelConfig
from app.models.user import User
from app.services.keypool import keypool

logger = logging.getLogger(__name__)

# 脚本解析系统提示词模板：{max_sec}/{min_sec}/{duration_rule} 按视频模型单镜
# 时长上限注入（换模型不改代码）；其余结构为生产级分镜规范，静态不变
_SYSTEM_PROMPT_TEMPLATE = """你是一位专业的漫剧/短剧导演。用户会给你一段剧本文本，你需要将其拆分为结构化镜头表。

输出要求：严格输出 JSON 对象（顶层含 assets 和 shots 两个数组），格式如下：
{
  "assets": [
    {
      "asset_type": "character|scene|prop|style",
      "name": "资产名（与镜头表中引用严格一致，如：主角/出租屋内景/旧布艺沙发）",
      "prompt": "该资产单独一张定妆图提示词：外观/材质/配色等本质特征描述，不含剧情动作（生成一张干净的白底设定板）",
      "props_in_scene": ["道具A", "道具B"]  // 仅 scene 类资产：该场景中出现的道具资产名（引用 assets 中的 prop 名；无则空数组）
    }
  ],
  "shots": [
    {
      "shot_id": 1,
      "scene": "场景描述（如：咖啡馆内景-白天）",
      "scene_group": "场次名（同一场景连续叙事归为一场，如：咖啡馆-日；跨场景切换则新开一场）",
      "characters": ["角色A", "角色B"],
      "props": ["道具A"],  // 该镜头出场的重要道具资产名（引用 assets 中的 prop 名；无则空数组）——前端据此把道具定妆图连到该镜头
      "camera": "景别+运镜（如：中景 固定 / 特写 推镜 / 全景 摇镜 / 近景 Dolly-in）",
      "dialogue": "该镜头的对白或旁白（台词一字不落，标注说话人）",
      "duration": 5.0,
      "prompt": "完整的生成提示词（导演式六段结构，见下方规范）"
    }
  ]
}

assets 编写规范（资产定妆图，前端会据此自动铺建）：
- character：每个出场角色一条，prompt 写外貌/服装/体型/气质（不写剧情动作）
- scene：每个场景一条，prompt 写空间结构/材质/光照；场景中出现重要道具时 props_in_scene 列出道具名（与 prop 资产 name 一致）——前端会把道具定妆图作为参考连进场景定妆，保证道具在场景中外观一致。核心道具 ≤3 个进 props_in_scene（参考图配额约束），次要道具写进 scene prompt 文字即可
- prop：剧情中承担叙事功能的道具各一条（纯背景陈设不建，除非用户点名）；prompt 写外观/材质/尺寸比例
- style：最多一条（仅当剧本暗示统一画风时），prompt 写画风/渲染质感/光影基调
- 道具定妆/角色定妆按"白底设定板、三视图、同一对象多角度"的思路写 prompt（一图锁定外观）

prompt 字段的导演式六段结构规范（对标生产级漫剧脚本写法，缺一不可）：
**关键：每个镜头对象 = 一个独立 video 节点 = 一个视频段 = 一次模型生成**。镜头 prompt 内的【子镜NN】时间轴是**该视频段内部**的子镜切换规划（同一次生成内的机位/景别变化，如段内从全景切到特写），不是把多个独立镜头塞进一个 prompt。**拆分原则（按总时长分流，唯一规则）**：**第一步·节拍估算（必做）**——把剧本拆成动作/对话节拍，逐拍标物理时长（单一动作 ~1-3s，一句对话按字数÷4字/秒+停顿反应 0.5s，复杂走位/情绪转折 2-4s），求和×1.15 裕量得总时长。**估算结果必须在输出开头显式写出**（如"【时长估算】21 拍 ≈ 47s ×1.15 ≈ 54s → 4 段×15s"）——不写出来就会被模板/示例里的具体数字锚定；**模板里的固定时长数字（严格15s 等）都是示例占位，不是约束**。总时长 ≤ 单镜上限 {MAX_SEC}s → **只输出 1 个镜头对象**，duration=总时长，全部内容用子镜时间轴表达；总时长 > {MAX_SEC}s → 按上限整除分段（各镜 duration 吃满 {MAX_SEC}s，60 秒剧本 = 4 镜 × 15s），段间切割点选在叙事转折/场景切换处；例外：叙事跨越大场景且段内无法表达（实景转场/跨天跨地）才提前断段。不要为"每镜一个空间焦点"拆段——同一地点内的位置移动用站位移动路径+子镜表达。**子镜时间轴硬约束：每个镜头内所有子镜时长相加 = 该镜头 duration**（时间轴连续无缝，写完核对）。**冲突裁决（内容量是事实，duration 是结论）**：某子镜内容量（台词字数÷4字/秒+动作物理时长+反应停顿）装不进分配时长 → 调大该子镜时长并相应增 duration/重新分段——禁止压语速、砍动作、删节拍硬凑（删内容=篡改剧本）；仅当内容真的冗余（同一信息重复表达）才精简。**素材适配**：用户剧本/模板里的镜头写法可能五花八门（【镜头A】【镜头一】或纯自然语言甚至无镜头划分），不要要求用户改写——按拆分原则归组转写为系统口径，输出统一用【子镜NN】；缺失字段按六段结构补齐，不存在的字段不硬造。多个镜头对象由成片串接。
【资产图】一行映射上游参考图（"图2是主角；图3是扫地机器人；图4是会议室"），编号顺序=前端连线顺序：首帧（continuity，如有）占图片1，其后角色 → 道具 → 场景 → 风格。正文一律用 @图片N 引用（有首帧时从 @图片2 起），不重复描述外观；只引用 assets 中真实登记的资产，未建定妆图的一次性人物/物件用文字描述。
【全局画面风格】视觉宪法，五层：①渲染风格与品质（风格链+技术约束，如"3A游戏CG写实渲染，虚幻引擎5级画面质感，HDR高动态范围成像"）②光照策略（"整体明亮通透、清晰锐利；高光保留层次，不死白；夜景维持充足偏高曝光"）③皮肤/材质规则（"皮肤可见毛孔、自然纹理，避免光滑塑料质感"）④音轨规则（"讲中文，自然口型精准同步；无自动字幕、无背景音乐，有与实际动作匹配的必要音效；每次原文发声仅一次，不重复、不回读、不补词，未发声人物不做说话口型"）⑤一致性禁令+负面清单（"人物身份、外观、服装与道具状态一致，动作衔接丝滑；禁止凭空增人、人物分身、镜像复制、重影拖尾、重复脸部、肢体复制、穿模、无关屏幕文字或水印"）。
【环境与氛围】本段剧情一句话摘要+场景照明沿用+人物情绪走向。只讲事件与氛围。
【角色站位关系及物理障碍物描述】空间几何：每个角色固定位置、摄影机位与轴线（"摄影机位于XX，拍A时背景为前墙，镜头不无故跳轴"）、障碍物方位（大屏幕/出口/过道）、移动路径（"沿过道到门内，不穿桌不穿人；召回后沿原路回原位"）。
【出场人物】登记表每人一行："角色名：入场时机｜首次使用子镜NN｜身份与外观锚定（同一面容/发型/衣着）｜本段任务"。入场时机：开镜在场（首镜开拍即在画面）/按本段子镜时点入镜。群像单列一行："人数、衣着、坐席固定，不复制某成员"。
【子镜NN】格式：【子镜01】0.0-1.5秒（时长1.5秒）｜景别，主体 + 运镜；各子镜时间连续无缝（上一子镜结束秒 = 下一子镜开始秒，精确到0.1秒）。每子镜七字段：
- 运镜动机：这一镜为什么这样拍（叙事目的）
- 结束落点：末帧状态，衔接下一镜开镜静态
- 构图（开镜静态）：开拍瞬间的画面布局（前景/背景/关键道具位置）
- 画面进程：镜头内随时间发生什么
- 表演与互动：表演细节+物理规则（实际路径、不瞬移不复制）
- 声音与台词：配音指令：角色｜声线类型｜情绪｜重音落点｜约X字/秒 + 【台词】角色对XX开口说："……"（台词从剧本逐字搬运，禁止概括改写）；无台词时写"无。+必要音效"（如"一次叮咚信息提示声"）

**运镜字段必须写到电影执行级**（这是画面质量的分水岭，对标真实分镜脚本）：
- 运镜动作精确：写清"从哪里到哪里、什么速度、何时停"——如"镜头从司夜爵手中转动的钢笔沿直线缓慢推近到他的脸，略低机位仰拍"，而不是只写"推镜"
- 机位三要素：机位角度（齐眼平视/略低仰拍/俯拍）、视角（正面/四分之三侧/侧面）、镜头类型（标准/中长焦浅景深/广角）
- 起幅落幅：起幅（开拍时取景）与落幅（停机时取景）各写一句，如"起幅为钢笔在指间旋转的半身画面，推近到眼睛特写停住"
- 稳定性约束：固定镜写"机位锁定不动"；移动镜写"画面平稳无抖动无闪烁"
- 焦点设计：有焦点转移的写"焦点从A移到B"；全程单点写"焦点始终在XX上"

**每镜头补充四个承接字段（叙事连贯的关键，不可省略）**：
- 组接：与上一镜如何衔接（"承接上一镜XX的句尾；以XX的反应切入"）；本段第一镜写"本视频段独立起始"
- 位置承接：角色/道具/空间位置延续（"XX仍坐在桌后，手机由右手持有，空间不变"）——与站位字段的几何一致
- 光线：本镜光源方向与照亮对象（"顶部白光照亮XX的眼睛和文件，眉骨下保留冷硬阴影"）
- 音效：独立于台词的环境音登记（"钢笔转动轻响、电话底噪、办公室设备低鸣"）

注意：@图片N 引用编号由前端连线后自动维护（prompt 头部绑定区「图片N是角色：XX」），不需要自己写绑定行。**编号规则（严格对齐前端连线顺序，不可凭感觉编号）**：**上游镜头连了 continuity 边时，图片1 固定为首帧（上段尾帧），角色/道具/场景/风格从图片2 起编号**——正文引用从 @图片2 开始；无 continuity 时从 @图片1 开始。编号顺序：角色定妆图在前（按出场主次），其后道具、场景，风格图最后——例：1 个角色+2 个道具+1 个场景+1 个风格（无首帧）→ 图片1=角色、图片2/3=道具、图片4=场景、图片5=风格；有首帧时全部 +1。**正文 @图片N 只能引用 assets 中真实存在的资产**（characters/props 里登记过的名字）——未建定妆图的人物/物件（如路人、快递员等一次性配角）禁止用 @图片N 引用，用文字描述外貌即可；引用不存在的图片编号会导致模型取错参考图（实测：@图片3 快递员，实际 image_3 是道具图，人脸画成道具）。

规则：
1. 每个镜头 prompt 必须完整自洽，六段结构齐全（短镜头≤2秒可精简镜头字段，但【资产图】【全局画面风格】负面清单不可省）
2. characters 提取出场角色名，无角色则为空数组
2a. props 列出该镜头出场的重要道具资产名（必须与 assets 中 prop 资产的 name 完全一致，无则空数组）——不要把纯背景陈设算进来
3. duration 为预估秒数：**每镜优先 {DURATION_RULE}**（单镜长镜头充分利用模型 {MAX_SEC}s 上限，减少镜头数与拼接点，成片更连贯）；仅节奏需要（快切蒙太奇/情绪转折）才用 {MIN_SEC}~{HALF_SEC} 秒短镜。镜头数由总时长决定（总时长 ÷ {MIN_SEC}~{MAX_SEC} 秒），禁止为凑镜头数把单一场景拆碎
4. 风格统一：风格链全部 prompt 逐字相同——风格措辞漂移=画风漂移
5. 连续叙事镜头之间保持角色外貌、服装、场景一致；同一角色在相邻镜头的位置（画面左/右）保持连贯，符合站位字段的几何关系
6. scene_group 归组规则：同一地点+同一时段的连续镜头归同一场；场景/时段切换则新开一场。场次名简短（≤8字）
7. 只输出 JSON 对象（{"assets": [...], "shots": [...]}），不要任何解释文字、不要 markdown 代码块标记"""

_STYLE_SUFFIX = {
    "短剧": "竖屏短剧风格，电影级层次光影，写实质感",
    "漫剧": "日系2D动漫风格，赛璐璐上色，高饱和色彩，干净线条",
    "3D国漫": "3D国漫风格，虚幻引擎渲染，高饱和色彩，电影级层次光影",
    "玄幻漫剧": "东方玄幻国漫风格，高饱和色彩，仙气光影，电影级质感",
    "电影": "电影级画面，宽银幕构图，自然光影，写实质感",
    "电商": "电商产品展示风格，明亮光线，简洁背景",
    "口播": "口播视频风格，人物居中，简洁背景",
    "MV": "MV 风格，梦幻光影，艺术构图",
}


async def _get_text_model(db: AsyncSession, user: User) -> ModelConfig:
    """获取用户可用的文本模型：优先 chat 类型的工作流默认，其次第一个 active 的 chat 模型。

    注意 is_default 是"按 model_type 分组的唯一"（工作流默认语义：chat/text/image/
    video/audio 各有一个默认行），查询必须带 model_type 过滤——否则多行命中
    scalar_one_or_none() 抛 MultipleResultsFound → 500。
    """
    stmt = select(ModelConfig).where(
        ModelConfig.is_default == True,  # noqa: E712
        ModelConfig.model_type == "chat",
        ModelConfig.status == "active",
    )
    config = (await db.execute(stmt)).scalar_one_or_none()
    if config:
        return config

    # 回退：取第一个 active 的 chat 模型
    stmt = select(ModelConfig).where(
        ModelConfig.model_type == "chat",
        ModelConfig.status == "active",
    ).order_by(ModelConfig.id.asc())
    config = (await db.execute(stmt)).scalars().first()
    if not config:
        raise ValueError("没有可用的文本模型，请联系管理员配置模型")
    return config


async def _call_llm(
    config: ModelConfig, system: str, user_content: str, max_tokens: int = 32768,
) -> str:
    """调用 LLM（OpenAI 兼容协议）非流式生成。复用 chat.py 的 httpx 连接池与 keypool。

    max_tokens 默认 32768：导演式十一字段 prompt（运镜执行级+四个承接字段）
    单镜 500-900 字，20 镜 JSON 输出可达 20k+ tokens，16384 会截断 JSON
    （截断自动丢弃末镜，镜头表静默缺尾）。
    """
    base_url = config.base_url.rstrip("/")
    url = f"{base_url}/chat/completions"
    origin = _extract_origin(base_url)

    # 从 keypool 获取 API Key
    ke = await keypool.acquire(config.id, config.api_keys, config.key_pool_strategy, config.api_key)
    api_key = ke.key if ke else (config.api_key or "")

    headers = {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {api_key}",
        "Origin": origin,
        "Referer": origin + "/",
        "User-Agent": BROWSER_UA,
    }
    body = json.dumps({
        "model": config.model_name,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user_content},
        ],
        "stream": False,
        "max_tokens": max_tokens,
        "temperature": 0.4,
    })

    client = await _get_httpx_client(url)
    try:
        resp = await client.post(url, headers=headers, content=body)
        if ke:
            if resp.status_code == 200:
                await keypool.report_success(config.id, ke)
            else:
                await keypool.report_failure(config.id, ke, circuit=(400 <= resp.status_code < 500))
        if resp.status_code != 200:
            logger.error("[script_to_storyboard] LLM 调用失败 status=%s body=%s", resp.status_code, resp.text[:300])
            raise ValueError(f"LLM 调用失败（{resp.status_code}）")
        data = resp.json()
        return data.get("choices", [{}])[0].get("message", {}).get("content", "")
    finally:
        if ke:
            await keypool.release(config.id, ke)


def _parse_shots(raw: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """从 LLM 输出中解析镜头表 JSON（容错处理 markdown 代码块包裹 + 截断修复）。

    返回 (shots, assets)：
    - 新格式（2026-09 资产定妆扩展）：顶层 JSON 对象 {"assets": [...], "shots": [...]}
    - 旧格式兼容：顶层 JSON 数组 = 纯镜头表（assets 为空——旧 LLM 输出无资产段）
    """
    text = raw.strip()
    # 去除可能的 markdown 代码块标记
    if text.startswith("```"):
        lines = text.split("\n")
        # 去首行 ```json 和末行 ```
        lines = [l for l in lines if not l.strip().startswith("```")]
        text = "\n".join(lines)

    assets: list[dict[str, Any]] = []

    def _normalize_shots(obj: Any) -> list[dict[str, Any]] | None:
        """对象 → 取 assets/shots；数组 → 直接返回 shots。非法返回 None。"""
        nonlocal assets
        if isinstance(obj, dict):
            raw_assets = obj.get("assets")
            if isinstance(raw_assets, list):
                assets = [a for a in raw_assets if isinstance(a, dict)]
            shots = obj.get("shots")
            return shots if isinstance(shots, list) else None
        if isinstance(obj, list):
            return obj
        return None

    # 对象格式优先：找最外层 {（assets+shots 包裹）
    obj_start = text.find("{")
    obj_end = text.rfind("}")
    if obj_start != -1 and obj_end > obj_start:
        try:
            obj = json.loads(text[obj_start:obj_end + 1])
            shots = _normalize_shots(obj)
            if shots is not None:
                return shots, assets
            # 对象解析成功但结构不对（无 shots）——落到数组路径重试
            assets = []
        except json.JSONDecodeError:
            pass  # 不是完整对象——按旧数组路径继续

    # 尝试找到 JSON 数组起止（旧格式/降级路径）
    start = text.find("[")
    end = text.rfind("]")
    if start == -1:
        raise ValueError("LLM 输出中未找到 JSON 数组或对象")
    if end == -1:
        # 截断修复：max_tokens 不足时 JSON 在数组中间被截断（无闭合 ]}）。
        # 策略：丢弃最后一个不完整对象（找最后一个完整的 "},"），补齐闭合符号。
        last_complete = text.rfind("},")
        if last_complete == -1:
            raise ValueError("LLM 输出 JSON 严重截断（无完整镜头对象），请减少镜头数重试")
        fixed = text[start:last_complete + 1] + "]"
        try:
            shots = json.loads(fixed)
            logger.warning(
                "[script_to_storyboard] JSON 截断，已丢弃末尾不完整镜头，保留 %d 镜", len(shots)
            )
            return shots, assets
        except json.JSONDecodeError:
            raise ValueError("LLM 输出 JSON 截断且无法自动修复，请减少镜头数重试")
    json_str = text[start:end + 1]
    try:
        parsed = json.loads(json_str)
    except json.JSONDecodeError as e:
        # rfind("]") 命中的是嵌套对象里的 ] 而非数组尾——回退到截断修复路径
        last_complete = text.rfind("},")
        if last_complete != -1 and last_complete > start:
            try:
                shots = json.loads(text[start:last_complete + 1] + "]")
                logger.warning(
                    "[script_to_storyboard] JSON 解析失败后截断修复成功，保留 %d 镜", len(shots)
                )
                return shots, assets
            except json.JSONDecodeError:
                pass
        raise ValueError(f"LLM 输出 JSON 解析失败: {e}（前 200 字: {json_str[:200]}）")
    normalized = _normalize_shots(parsed)
    if normalized is None:
        raise ValueError("LLM 输出不是 JSON 数组/对象")
    return normalized, assets


async def script_to_storyboard(
    db: AsyncSession,
    user: User,
    script: str,
    style: str | None = "短剧",
    shot_count: int | None = None,
    character_lock: bool = True,
    max_shot_seconds: float | None = None,
    prompt_template: str | None = None,
) -> dict[str, Any]:
    """脚本转画布主流程。

    max_shot_seconds：视频模型单镜时长上限（由前端按默认 video 模型的
    capabilities.durations 最大值传入；None 回退 15s）。分镜公式与
    duration 规则全部由此驱动——换 20s/60s 模型或 10s 短镜模型无需改代码。

    prompt_template（2026-09 P1-B）：用户自定义模板。有值时 LLM 按模板生成
    各镜头 prompt，替代导演式六段结构——"生成后手动改写"两阶段写入整个消失
    （150 万 token 事故的釜底抽薪：storyboard 预填六段 → 用户要模板 → 25 轮
    死锁改写）。模板与六段规范并存时以模板为准。

    返回：
        {
            "shots": [...],           # 镜头表
            "character_assets": {...} # 角色名→资产ID（角色锁定时匹配/创建）
        }
    """
    config = await _get_text_model(db, user)

    # 单镜时长区间：吃满模型上限（85%~100%，避免贴边被供应商截断），
    # 下限取上限的 60%（节奏快切用短镜）；上限值即镜头数公式分母
    max_sec = max(4.0, float(max_shot_seconds or 15))
    min_sec = round(max_sec * 0.6, 1)

    style_hint = _STYLE_SUFFIX.get(style or "短剧", _STYLE_SUFFIX["短剧"])
    # P0 修复：镜头数必须由时长驱动（总时长 ÷ 单镜时长），不得给固定区间暗示——
    # 旧文案"通常 8-20 个"诱导 LLM 把 1 分钟剧本拆成十几个 5s 短镜（节点数失控）
    count_hint = (
        f"目标镜头数约 {shot_count} 个"
        if shot_count
        else (
            "镜头数由剧本总时长决定：先估算剧本总时长，再按 "
            f"镜头数 = 总时长 ÷ {min_sec:.0f}~{max_sec:.0f} 秒 取整"
            f"（如 60 秒剧本约 {math.ceil(60 / max_sec)}-{math.ceil(60 / min_sec)} 镜，"
            f"120 秒约 {math.ceil(120 / max_sec)}-{math.ceil(120 / min_sec)} 镜）。"
            "禁止为凑镜头数把单一场景拆碎"
        )
    )

    user_content = f"""请将以下剧本拆分为结构化镜头表。

风格要求：{style}。**风格链（每个 prompt 的【全局画面风格】逐字复用，一字不差）**："{style_hint}"
{count_hint}

剧本内容：
---
{script}
---

请输出 JSON 对象格式（{{"assets": [...], "shots": [...]}}）：assets 为资产定妆表（character/scene/prop/style，scene 需含 props_in_scene），shots 为镜头表（每个 prompt 严格按导演式六段结构：【资产图】/【全局画面风格】含风格链与音轨规则/【环境与氛围】/【角色站位关系及物理障碍物描述】/【出场人物】/【子镜NN】七字段含逐字台词与配音指令）。"""

    # 系统提示词渲染：模板含 JSON 示例的字面花括号，不能用 str.format（会把
    # {"shot_id": 1} 当占位符抛 KeyError）——改用占位符链式 replace。
    # 占位符全大写命名与字面内容零冲突，且 replace 无匹配时静默保留原样（可肉眼自检）。
    system_prompt = (
        _SYSTEM_PROMPT_TEMPLATE
        .replace("{DURATION_RULE}", f"{min_sec:.0f}~{max_sec:.0f} 秒")
        .replace("{MAX_SEC}", f"{max_sec:.0f}")
        .replace("{MIN_SEC}", f"{min_sec:.0f}")
        .replace("{HALF_SEC}", f"{max_sec * 0.5:.0f}")
    )

    # P1-B：用户自定义模板注入——有值时覆盖六段结构规范（模板为准），
    # 时长/拆分/资产规整/编号规则仍由系统侧约束（这些是工程硬约束不是文风）
    if prompt_template:
        tpl = prompt_template.strip()[:3000]
        system_prompt += f"""

【用户自定义模板（最高优先级，覆盖上方导演式六段结构）】
用户为每个镜头 prompt 提供了自定义模板，所有 shots[].prompt 必须严格按此模板生成：
---
{tpl}
---
模板使用规则：
- 模板中的占位含义按其自身标注理解（如【标题】/【全局画面风格】等段落名）；剧本内容按模板结构逐段填充
- 模板未覆盖的工程硬约束仍然有效：时长估算与分段规则、【资产图】@图片N 编号规则、风格链逐字一致、台词逐字搬运、@图片N 只引用真实登记资产
- 模板与六段结构冲突时，以模板为准
"""

    raw = await _call_llm(
        config,
        system_prompt,
        user_content,
    )
    shots, raw_assets = _parse_shots(raw)

    # 资产定妆表规整（2026-09 资产定妆扩展）：类型白名单过滤 + 字段归一化 +
    # props_in_scene 只保留指向已有 prop 资产名的引用（防 LLM 编造不存在的道具名）
    valid_types = {"character", "scene", "prop", "style"}
    asset_names = {
        str(a.get("name", "")).strip()
        for a in raw_assets
        if str(a.get("asset_type", "")).strip() in valid_types and str(a.get("name", "")).strip()
    }
    assets: list[dict[str, Any]] = []
    for a in raw_assets:
        atype = str(a.get("asset_type", "")).strip()
        name = str(a.get("name", "")).strip()
        prompt = str(a.get("prompt", "")).strip()
        if atype not in valid_types or not name or not prompt:
            continue
        entry: dict[str, Any] = {
            "asset_type": atype,
            "name": name[:50],
            "prompt": prompt,
        }
        if atype == "scene":
            raw_pis = a.get("props_in_scene")
            pis = [
                str(p).strip()
                for p in (raw_pis if isinstance(raw_pis, list) else [])
                if str(p).strip() in asset_names and str(p).strip() != name
            ]
            entry["props_in_scene"] = pis[:3]  # 参考图配额：核心道具 ≤3
        assets.append(entry)

    # R72 镜头序列语义：补 shotIndex（场次内序号，从 1 起）与 shotGroup——
    # 成片节点按 (shotGroup, shotIndex) 排序串接；LLM 的 shot_id 是全局序不作数
    group_counter: dict[str, int] = {}
    for i, s in enumerate(shots):
        group = str(s.get("scene_group") or s.get("scene") or f"场次{i + 1}").strip()[:8] or f"场次{i + 1}"
        s["shotGroup"] = group
        group_counter[group] = group_counter.get(group, 0) + 1
        s["shotIndex"] = group_counter[group]
        if not s.get("shot_id"):
            s["shot_id"] = i + 1
        # props 白名单过滤（2026-09 连线完整性）：镜头 props 只保留指向已有 prop 资产名
        # 的引用（防 LLM 编造不存在的道具名导致前端挂边落空）——口径同 assets 的
        # props_in_scene 过滤
        raw_shot_props = s.get("props")
        s["props"] = [
            str(p).strip()
            for p in (raw_shot_props if isinstance(raw_shot_props, list) else [])
            if str(p).strip() in asset_names
        ][:3]  # 参考图配额约束：单镜头核心道具 ≤3，次要道具靠 prompt 文字

    # 角色锁定：为镜头表中出现的角色自动匹配/创建资产
    character_assets: dict[str, int] = {}
    if character_lock:
        all_chars: set[str] = set()
        for s in shots:
            for c in s.get("characters", []):
                if c:
                    all_chars.add(c.strip())

        for char_name in all_chars:
            # 查找用户已有的同名角色资产
            stmt = select(CanvasAsset).where(
                CanvasAsset.user_id == user.id,
                CanvasAsset.asset_type == "character",
                CanvasAsset.name == char_name,
            )
            existing = (await db.execute(stmt)).scalar_one_or_none()
            if existing:
                character_assets[char_name] = existing.id
            else:
                # 自动创建角色资产（描述待用户补充，reference_url 留空）
                asset = CanvasAsset(
                    user_id=user.id,
                    asset_type="character",
                    name=char_name,
                    description=f"由脚本转画布自动创建的角色资产（{char_name}），请补充外貌描述和参考图",
                )
                db.add(asset)
                await db.flush()
                character_assets[char_name] = asset.id
        await db.commit()

    return {"shots": shots, "assets": assets, "character_assets": character_assets}
