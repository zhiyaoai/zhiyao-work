"""Provider 适配器基类与公共工具层。

第三阶段-9（2026-09 provider 收敛）：提交/轮询/URL 提取/本地转 data URI/
尺寸映射等能力从 5 个 provider 的重复实现抽取到此处，子类只保留协议特有逻辑
（seedance 尾帧探测、openai_compat chat 降级、agnes 关键帧模式、replicate
version 路由、cyberbara reference_mode 分支）。

计时约定：轮询统一 time.monotonic()（含请求耗时）——旧 replicate/cyberbara
的 elapsed 累加不含请求耗时，超时判定偏松，统一后行为一致。
"""

from __future__ import annotations

import asyncio
import base64
import inspect
import mimetypes
import re
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Literal
from urllib.parse import parse_qs, urlparse

import httpx


@dataclass
class ExecutionResult:
    """节点执行结果（同步或异步轮询完成后的最终结果）。"""
    status: Literal["success", "error"]
    node_type: str
    output_url: str | None = None
    output_urls: list[str] = field(default_factory=list)
    plain_text: str | None = None
    local_path: str | None = None
    error: str | None = None
    raw: dict[str, Any] = field(default_factory=dict)
    consistency_score: float | None = None
    # 尾帧图 URL（视频节点链式生成用）：网关 /v1/videos/{id}/last_frame 产物，
    # 下游 continuity 边取它作首帧实现画面无缝续接（PRD-长视频拼接链路 §6.2.1）
    last_frame_url: str | None = None
    # 尾帧图本地落盘路径（executor 下载到 design/assets/ 后回填）
    last_frame_path: str | None = None
    # 产物下载鉴权头（2026-11-02 修复）：标准 OpenAI 协议产物是公开 CDN 链接免鉴权，
    # 但部分网关（如 damodel 沙箱 /files/ 端点）要求 Bearer——executor 落盘时透传。
    # provider 最清楚自己的鉴权方式，默认空 dict = 裸下载（兼容所有公开链接）。
    download_headers: dict[str, str] = field(default_factory=dict)


class NodeExecutor:
    """Provider 适配器基类。子类需实现 execute 方法。"""

    provider_name: str = "base"

    def __init__(self, base_url: str, api_key: str, model_name: str,
                 model_type: str, async_mode: bool = False,
                 poll_interval: int = 3, max_poll_duration: int = 600,
                 extra_params: dict[str, Any] | None = None,
                 capabilities: dict[str, Any] | None = None) -> None:
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.model_name = model_name
        self.model_type = model_type
        self.async_mode = async_mode
        self.poll_interval = max(1, poll_interval)
        self.max_poll_duration = max(10, max_poll_duration)
        # 附加参数（extra_params 透传，2026-11-03）：后台 ModelConfig.extra_params，
        # 发送请求时浅合并进请求体（透传各家网关非标参数）。model 不可覆盖。
        self.extra_params = extra_params or {}
        # 能力矩阵（2026-11-07 size 钳制）：后台 ModelConfig.capabilities，
        # 含 size_values（size 白名单）/aspect_ratios/durations 等；provider
        # execute 时合入 node_data._capabilities 供 _map_size 等消费
        self.capabilities = capabilities or {}

    def merge_extra_params(self, payload: dict[str, Any]) -> dict[str, Any]:
        """extra_params 浅合并进请求体（用户值优先；model 受保护不可覆盖）。

        对标 OpenAI SDK extra_body / Cherry Studio 自定义参数：
        标准协议字段由产品实现，非标参数由后台配置透传，零代码接入新网关。
        """
        if not self.extra_params:
            return payload
        merged = {**payload, **self.extra_params}
        merged["model"] = payload["model"]  # 寻址字段保护：覆盖 model = 配错模型
        return merged

    async def execute(self, prompt: str, resolved_inputs: dict[str, Any],
                      node_data: dict[str, Any]) -> ExecutionResult:
        """执行节点生成。

        Args:
            prompt: 节点提示词（已合并上游注入的文本）
            resolved_inputs: 链注入解析后的上游输出（含 image_url/video_url/text 等）
            node_data: 节点完整数据（含 aspectRatio/duration/sceneMode 等）
        """
        raise NotImplementedError


# ============ 第三阶段-9 公共工具函数（provider 间收敛，改动需评估 5 个子类） ============

# 提交任务可重试的临时性状态码（服务不可用/过载）——吸收 agnes 原唯一实现
_RETRYABLE_STATUS = {502, 503, 429}


async def submit_task(
    url: str,
    payload: dict[str, Any],
    headers: dict[str, str],
    *,
    timeout: float = 60,
    max_retries: int = 3,
    retry_delay: float = 5,
) -> dict[str, Any]:
    """POST 提交生成任务，502/503/429 自动重试。返回响应 JSON。

    Raises:
        httpx.HTTPStatusError: 非 2xx 且不可重试（或重试耗尽）
        Exception: 网络/解析异常
    """
    async with httpx.AsyncClient(timeout=timeout) as client:
        last_err: httpx.HTTPStatusError | None = None
        for attempt in range(1, max_retries + 1):
            try:
                resp = await client.post(url, json=payload, headers=headers)
                resp.raise_for_status()
                return resp.json()
            except httpx.HTTPStatusError as e:
                last_err = e
                if e.response.status_code in _RETRYABLE_STATUS and attempt < max_retries:
                    await asyncio.sleep(retry_delay)
                    continue
                raise
    assert last_err is not None
    raise last_err


def extract_task_id(data: dict[str, Any]) -> str | None:
    """任务 id 兼容提取：id / video_id / task_id（4 个 provider 的同名兼容链合并）。"""
    v = data.get("id") or data.get("video_id") or data.get("task_id")
    return str(v) if v else None


def extract_output_url(data: dict[str, Any]) -> str | None:
    """完成态结果 URL 兼容提取：url / output / output_url / result / metadata.url，
    容错 list（取首项）与 dict（取 url/image_url/video_url）嵌套。"""
    out = (data.get("url") or data.get("output") or data.get("output_url")
           or data.get("result") or "")
    if isinstance(out, list) and out:
        out = out[0]
    if isinstance(out, dict):
        out = out.get("url") or out.get("image_url") or out.get("video_url") or ""
    if isinstance(out, str) and out.strip():
        return out.strip()
    meta = data.get("metadata")
    if isinstance(meta, dict):
        u = meta.get("url")
        if isinstance(u, str) and u.strip():
            return u.strip()
    return None


def resolve_local_path(url: str) -> str | None:
    """本地引用 URL → 文件系统路径。三种形态（原 3 处重复实现的内核）：
    - file:///C:/Users/...（Windows 前缀修复：剥掉盘符前的 /）
    - zyfile:///C:/Users/...（桌面端本地协议，2026-11-06 修复：此前缺失，
      产物/上传图 zyfile 引用透传网关当 http 拉 → 网关丢弃参考图）
    - /api/client/canvas/asset?path=<URL编码绝对路径>（本地展示端点）
    非 URL 或非本地形态返回 None。
    """
    if not url:
        return None
    if url.startswith(("file:///", "zyfile:///")):
        # 两个协议同构：scheme:///绝对路径。Windows 盘符前的 / 剥掉
        # （urlparse 把 /C:/Users/... 的盘符识别为 path 开头斜杠）
        parsed = urlparse(url)
        lp = parsed.path
        if lp.startswith("/") and len(lp) > 2 and lp[2] == ":":
            lp = lp[1:]
        # zyfile 路径段可能含 URL 编码字符（中文/空格，见 useBoardStore
        # encodeURIComponent），解码还原真实文件系统路径
        from urllib.parse import unquote
        return unquote(lp)
    parsed = urlparse(url)
    if parsed.path and "/api/client/canvas/asset" in parsed.path:
        qs = parse_qs(parsed.query)
        if qs.get("path"):
            return qs["path"][0]
    return None


def local_url_to_data_uri(url: str, *, default_mime: str = "application/octet-stream") -> str:
    """本地引用 URL → base64 data URI（远程网关无法回访本机，须内嵌直传）。

    本地文件读取成功返回 data:{mime};base64,...；http(s) 远程 URL 或读取失败
    原样返回（网关可自行拉取远程图）。
    """
    if not url:
        return url
    local_path = resolve_local_path(url)
    if local_path:
        p = Path(local_path)
        if p.is_file():
            mime = mimetypes.guess_type(str(p))[0] or default_mime
            b64 = base64.b64encode(p.read_bytes()).decode()
            return f"data:{mime};base64,{b64}"
    return url


async def load_media_bytes(url: str) -> tuple[bytes, str] | None:
    """读取媒体二进制，返回 (bytes, mime) 或 None（失败）。

    三种来源：file:/// 本地协议、/asset 本地展示端点、http(s) 远程下载。
    """
    local_path = resolve_local_path(url)
    if local_path:
        p = Path(local_path)
        if p.is_file():
            mime = mimetypes.guess_type(str(p))[0] or "image/png"
            return p.read_bytes(), mime
        return None
    try:
        async with httpx.AsyncClient(timeout=60) as client:
            resp = await client.get(url)
            resp.raise_for_status()
            mime = (resp.headers.get("content-type") or "image/png").split(";")[0]
            return resp.content, mime
    except Exception:
        return None


def collect_ref_images(resolved_inputs: dict[str, Any], prompt: str | None = None) -> list[str]:
    """全桶收集参考图 URL：角色 → (道具/场景/参考) → 风格；URL 清洗（空白/反引号）
    + 去重保序。各 provider 特有的 continuity 首帧/单桶取值逻辑不在本函数。

    编号对齐（2026-09 桶内序错位修复）：传 prompt 时按其头部绑定区
    「图片N是{桶}：{标题}」的声明编号重排数组——前端 refLines 桶内按标题
    拼音序（titleNumericAsc），后端边遍历序是资产创建序，两套规则可能相反
    （实测：标题「快递员」拼音序在「主角」前，但主角资产先创建 → 声明
    图片1=快递员、实际 image_1=主角）。绑定区是模型看到的编号声明，必须
    以它为准重排；标题按「去空格后包含」匹配（前端行格式「图片N是桶：标题」）。
    无绑定区/未命中标题的图保持原相对序垫底（不丢弃参考）。"""
    imgs: list[str] = []
    titles: list[str] = []
    for bucket in ("character_refs", "reference_imgs", "style_refs"):
        for r in (resolved_inputs.get(bucket) or []):
            u = (r.get("url") or "").strip().strip("`").strip() if isinstance(r, dict) else ""
            if u:
                imgs.append(u)
                titles.append(str(r.get("title") or "") if isinstance(r, dict) else "")
    seen: set[str] = set()
    dedup_idx = [i for i, u in enumerate(imgs) if not (u in seen or seen.add(u))]
    imgs = [imgs[i] for i in dedup_idx]
    titles = [titles[i] for i in dedup_idx]

    # 解析绑定区声明：编号 → 标题（只取头部连续绑定区行，正文里的行不采信）。
    # v4：首帧行（「图片1是首帧：…」）不参与对账——它对应尾帧图（由 continuity
    # 通道注入 image[0]），不在参考桶里；若参与会把图片2 的图错配到图片1 声明上
    declared: list[tuple[int, str]] = []
    if prompt:
        for line in (prompt or "").split("\n"):
            if re.match(r"^图片\d+是首帧[：:]", line):
                continue
            m = re.match(r"^图片(\d+)是(?:角色|道具|场景|参考图|风格)(?:（相似度\d+%）)?：(.+)$", line)
            if m:
                declared.append((int(m.group(1)), m.group(2).strip()))
            elif declared:
                # 绑定区是头部连续块，遇首个非绑定行即止（正文再出现同格式行不采信）
                break
    if not declared:
        return imgs

    ordered: list[str] = []
    used = [False] * len(imgs)
    # 匹配两级（2026-09 对账加固）：①精确（去空格全等）②包含。旧单轮匹配在标题
    # 互为子串时（"iPhone" 与 "iPhone 16 Pro Max"）会抢错图且 used 锁死——两级
    # 分遍历让精确命中先行，包含匹配只在无精确时兜底
    for no, title in sorted(declared, key=lambda d: d[0]):
        tt = title.replace(" ", "")
        hit = -1
        # 第一轮：精确匹配
        for i, t in enumerate(titles):
            if not used[i] and t.replace(" ", "") == tt:
                hit = i
                break
        # 第二轮：包含匹配（去空格后双向子串；长度门槛防单字误配）
        if hit < 0:
            for i, t in enumerate(titles):
                if used[i]:
                    continue
                # 绑定区标题是节点 data.title（如「角色定妆·快递员」），桶里的 title 同源；
                # 包含匹配兜底（一边可能带前缀/截断）
                if (len(tt) >= 2 and tt in t.replace(" ", "")) or (len(t) >= 2 and t.replace(" ", "") in tt):
                    hit = i
                    break
        if hit >= 0:
            ordered.append(imgs[hit])
            used[hit] = True
    # 未被声明引用的图（context 兜底图等）保持原相对序垫底，不丢弃
    ordered.extend(u for i, u in enumerate(imgs) if not used[i])
    return ordered


# 绑定区行匹配（与前端 refLines.ts isRefLine 同构——Python 侧副本，用于
# 发送时对 prompt 头部绑定区做编号重排；节点上的 prompt 原文不动）
_REF_LINE_RE = re.compile(r"^(图片(\d+)是(?:角色|道具|场景|参考图|风格)(?:（相似度\d+%）)?：.+|音频\d+：.+|首帧锚定：.+|尾帧链：.+（.+）|延长模式：.+（.+）)$")

# 头部绑定区图片声明行（v4 正则子集；首帧行无编号重排语义，仅声明行需识别）
_REF_DECL_RE = re.compile(r"^图片(\d+)是(?:角色|道具|场景|参考图|风格)(?:（相似度\d+%）)?：.+$")


def _prune_ref_lines(prompt: str, max_refs: int) -> str:
    """超限截断参考图后，同步裁剪发送副本的绑定区声明与正文 @图片N 引用。

    背景（2026-11-09 图生图上限动态化）：参考图超过模型上限被截断后，
    prompt 绑定区若仍声明「图片4是风格：xxx」，模型会按声明去找一张
    未上传的图（显示=发送协议不自洽）。本函数删掉编号 > max_refs 的
    声明行、清洗正文指向被删编号的 @图片N 引用，并补一行截断说明让
    模型知晓（不假装没发生过）。只改发送副本，不动节点 prompt 真源。

    与 renumber_ref_lines_for_first_frame 同族：均为发送侧协议整形。
    """
    lines = (prompt or "").split("\n")
    # 收集超限声明编号（只认头部连续绑定区，正文里的同格式行不动）
    dropped: set[int] = set()
    in_head = True
    out: list[str] = []
    for line in lines:
        if in_head:
            m = _REF_DECL_RE.match(line)
            if m:
                if int(m.group(1)) > max_refs:
                    dropped.add(int(m.group(1)))
                    continue  # 删除该声明行
                out.append(line)
                continue
            if line and not _REF_LINE_RE.match(line):
                in_head = False  # 绑定区结束（空行视为区内行容忍）
        out.append(line)
    if not dropped:
        return prompt or ""
    # 清洗正文指向被删编号的 @引用（避免把正文「@图片4」误留给模型）
    cleaned = []
    for line in out:
        for no in dropped:
            line = re.sub(r"@图片" + str(no) + r"(?!\d)", "", line)
        cleaned.append(line)
    # 头部补一行截断说明（模型可感知，非静默）
    note = f"（提示：参考图超出模型上限 {max_refs} 张，已按优先级保留前 {max_refs} 张）"
    insert_at = 0
    for i, ln in enumerate(cleaned):
        if not _REF_LINE_RE.match(ln):
            insert_at = i
            break
    cleaned.insert(insert_at, note)
    return "\n".join(cleaned)


def renumber_ref_lines_for_first_frame(prompt: str) -> str:
    """尾帧/首帧图插到 image[0] 后，把 prompt 里的 @图片N 引用整体 +1 重编号。

    背景（2026-09 尾帧错位修复）：前端绑定区按「角色→道具→场景→风格」编号
    （图片1..N），continuity 边原本不占编号（单通道注入）。但 seedance 协议
    要求首帧放 image[0] 且「图片1为首帧」——尾帧挤占了图片1，原编号全体后移。
    若不重排，绑定区声明「图片1是角色」而实际 image_1 是尾帧图，模型按声明
    取图必然张冠李戴（实测：@图片2 iPhone 实际收到扫地机器人图）。

    重排规则（只改发送副本，不动节点 prompt）：
    1. 绑定区行「图片N是…」→「图片(N+1)是…」（从大到小替换防串号）
    2. 正文所有「@图片N」→「@图片(N+1)」（同上）
    3. 「尾帧链：xxx（…）」行 →「图片1为首帧：xxx（上段尾帧作本段首帧）」
       ——与即梦官方语法对齐，占图片1 槽位声明
    4. 「首帧锚定：xxx」行（image 上游 continuity）→ 同上占图片1 槽位
    音频编号独立（@音频N），不受图片重排影响。
    """
    lines = (prompt or "").split("\n")
    out_lines: list[str] = []
    max_no = 0
    for line in lines:
        if _REF_LINE_RE.match(line):
            m = re.match(r"^图片(\d+)是", line)
            if m:
                max_no = max(max_no, int(m.group(1)))
    # 从大到小 +1（替换 @图片9 → @图片10 不会污染 @图片1）
    for no in range(max_no, 0, -1):
        _AT_REF_STATIC = re.compile(r"@图片" + str(no) + r"(?!\d)")
        lines = [_AT_REF_STATIC.sub(f"@图片{no + 1}", ln) for ln in lines]
    for line in lines:
        m = re.match(r"^图片(\d+)是((?:角色|道具|场景|参考图|风格)(?:（相似度\d+%）)?：.+)$", line)
        if m:
            out_lines.append(f"图片{int(m.group(1)) + 1}是{m.group(2)}")
            continue
        m2 = re.match(r"^(?:尾帧链|首帧锚定)：(.+?)(?:（.+）)?$", line)
        if m2:
            title = m2.group(1).strip()
            out_lines.append(f"图片1为首帧：{title}（上段尾帧作本段首帧，画面无缝衔接）")
            continue
        out_lines.append(line)
    # 兜底：若原 prompt 没有「尾帧链/首帧锚定」行（如手工连边后未重算），
    # 仍需声明图片1 语义——插到绑定区最前（首行非绑定行之前）
    if not any(ln.startswith("图片1为首帧") for ln in out_lines):
        insert_at = 0
        for i, ln in enumerate(out_lines):
            if not _REF_LINE_RE.match(ln):
                insert_at = i
                break
        out_lines.insert(insert_at, "图片1为首帧（上段尾帧）")
    return "\n".join(out_lines)


# ============ 视频多模态输入（2026-11-04 四协议统一规范） ============
# 背景：视频生视频/音频驱动此前四协议各自为政（cyberbara/replicate 吃 video_url、
# seedance 吃 audio_url、openai_compat 两者都不吃）——用户换模型即换行为，无法预期。
# 规范（对标即梦 Seedance 2.0「多模态自由组合」与行业 2026 共识）：
#   - 首帧 continuity_url → image[0]（已有约定，renumber 配套）
#   - 参考图 collect_ref_images → image[1..N]
#   - 音频 audio_url → payload["audio"]（音画同步/音频驱动）
#   - 视频 video_url → payload["video"]（视频延长/深度参考）
# 字段名以 OpenAI/Seedance 官方 API 为准；私有协议网关按同语义映射自家字段。


def collect_video_inputs(resolved_inputs: dict[str, Any],
                         prompt: str | None = None) -> dict[str, Any]:
    """视频节点统一多模态输入收集（四协议同源调用，消碎片化）。

    返回 {images, audio, video}：
    - images: list[str]——首帧（continuity，若有）+ 全桶参考图，去重保序；
      绑定区编号对齐规则同 collect_ref_images（首帧占图片1）
    - audio: str | None——上游音频节点输出（音画同步）
    - video: str | None——上游视频（视频延长/深度参考语义）
    URL 一律原样返回（本地引用转 data URI 由调用方/provider 自理——
    local_url_to_data_uri 在各协议上下文中的 base_url 语义不同）。
    """
    imgs = collect_ref_images(resolved_inputs, prompt)
    continuity = str(resolved_inputs.get("continuity_url") or "").strip()
    if continuity:
        imgs.insert(0, continuity)
    if not imgs:
        iu = (resolved_inputs.get("image_url") or "").strip()
        if iu:
            imgs.append(iu)
    audio = str(resolved_inputs.get("audio_url") or "").strip().strip("`").strip() or None
    video = str(resolved_inputs.get("video_url") or "").strip().strip("`").strip() or None
    return {"images": imgs, "audio": audio, "video": video}


def needs_first_frame_renumber(prompt: str) -> bool:
    """prompt 是否缺「图片1为首帧」声明（旧格式节点）——供插首帧后判定是否重编号。"""
    return not re.search(r"^图片1为首帧[：:]", prompt or "", re.M)


# 视频 size 查找表（seedance/openai_compat 原两份逐字相同表的唯一副本）
_VIDEO_SIZE_TABLE: dict[tuple[str, str], str] = {
    ("16:9", "480p"): "854x480",
    ("16:9", "720p"): "1280x720",
    ("16:9", "1080p"): "1920x1080",
    ("16:9", "4k"): "3840x2160",
    ("9:16", "720p"): "720x1280",
    ("9:16", "1080p"): "1080x1920",
    ("9:16", "4k"): "2160x3840",
    ("1:1", "720p"): "960x960",
    ("1:1", "1080p"): "1080x1080",
    ("1:1", "4k"): "2160x2160",
    ("4:3", "720p"): "960x720",
    ("4:3", "1080p"): "1440x1080",
    ("3:4", "720p"): "720x960",
    ("3:4", "1080p"): "1080x1440",
}


def map_video_size(nd: dict[str, Any]) -> str:
    """aspectRatio + resolution → 'WxH'。

    查表优先（保证 16 的倍数对齐等厂商习惯值）；miss 时按比例数学展开兜底
    （此前 miss 静默塌缩 1280x720——后台 capabilities 自定义枚举如 21:9/2k
    全部失配，用户选什么都是同一个 size）。resolution 支持数字像素高度
    （如 "720"/1080）与 'NNNp'/'NNNk' 形态；解析彻底失败才回退 1280x720。
    """
    ar = str(nd.get("aspectRatio") or "16:9").strip()
    res = str(nd.get("resolution") or "720p").strip()
    hit = _VIDEO_SIZE_TABLE.get((ar, res))
    if hit:
        return hit
    # 分辨率 → 高度像素：'720p'→720；'2k'→1080、'4k'→2160（行业惯例）
    m = re.fullmatch(r"(\d+)([pk])", res.lower())
    if m:
        n, unit = int(m.group(1)), m.group(2)
        height = n // 2 * 1080 if unit == "k" else n
    elif res.isdigit():
        height = int(res)
    else:
        return "1280x720"
    # 比例 → WxH
    ratios = {
        "16:9": (16, 9), "9:16": (9, 16), "1:1": (1, 1),
        "4:3": (4, 3), "3:4": (3, 4), "21:9": (21, 9), "9:21": (9, 21),
        "2:3": (2, 3), "3:2": (3, 2), "5:4": (5, 4), "4:5": (4, 5),
    }
    rw, rh = ratios.get(ar, (16, 9))
    # 以高度为基准展开宽度；竖版比例（rh>rw）等价处理（高度基准仍正确）
    width = round(height * rw / rh / 16) * 16  # 16 对齐（厂商编解码习惯）
    return f"{width}x{height}"


def map_duration(nd: dict[str, Any], *, lo: int = 1, hi: int = 60, default: str = "5") -> str:
    """duration（秒）→ 正整数字符串（clamp 到 [lo, hi]，解析失败回退 default）。"""
    dur = str(nd.get("duration") or default).strip()
    try:
        return str(max(lo, min(hi, int(float(dur)))))
    except (TypeError, ValueError):
        return default


def http_error_result(e: httpx.HTTPStatusError, node_type: str,
                      context: str, provider: str = "") -> ExecutionResult:
    """HTTP 状态错误 → 统一 ExecutionResult 包装（原 20+ 处重复的三行构造）。"""
    prefix = f"{provider} " if provider else ""
    return ExecutionResult(
        status="error", node_type=node_type,
        error=f"{prefix}HTTP {e.response.status_code} ({context}): {e.response.text[:200]}",
    )


def poll_task(
    poll_url: str,
    headers: dict[str, str],
    *,
    poll_interval: float,
    max_poll_duration: float,
    extract: Callable[[dict[str, Any]], "ExecutionResult | None"],
    on_poll_error: Callable[[Exception], None] | None = None,
) -> Any:
    """通用轮询循环（返回 awaitable）。每轮 GET poll_url：

    - extract(data) 返回 ExecutionResult → 任务终结（成功或明确失败），立即返回
    - extract 返回 None → 任务进行中，sleep 后下一轮
    - 请求异常 → sleep 后重试（不消耗超时预算外的重试）
    - 超时 → 返回超时 error

    extract 内部完成厂商状态→统一结果的判定（各 provider 特有字段如
    seedance 尾帧、agnes 双端点回退在各自 extract 闭包中处理）。
    extract 可为同步函数或 async 函数（尾帧探测等需异步 IO 的场景）。
    """
    async def _run() -> ExecutionResult:
        start = time.monotonic()
        async with httpx.AsyncClient(timeout=30) as client:
            while True:
                if time.monotonic() - start >= max_poll_duration:
                    return ExecutionResult(
                        status="error", node_type="video",
                        error=f"任务轮询超时({max_poll_duration}s)：url={poll_url}",
                    )
                try:
                    resp = await client.get(poll_url, headers=headers)
                    resp.raise_for_status()
                    data = resp.json()
                except Exception as e:
                    if on_poll_error:
                        on_poll_error(e)
                    await asyncio.sleep(poll_interval)
                    continue
                result = extract(data)
                if inspect.isawaitable(result):
                    result = await result
                if result is not None:
                    return result
                await asyncio.sleep(poll_interval)
    return _run()


def natural_sort_key(s: str) -> tuple[str, list[Any]]:
    """自然序排序 key：抽数字段比较（"场次10" > "场次2"）。纯文本退化字典序。"""
    parts = re.split(r"(\d+)", s)
    key: list[Any] = []
    for i, p in enumerate(parts):
        if i % 2 == 1:
            key.append(int(p))
        elif p:
            key.append(p.lower())
    return (parts[0].lower(), key)
