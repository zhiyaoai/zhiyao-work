"""OpenAI 兼容协议 Provider —— 用于 text/image/video/audio 节点（工作流生成）。

根据 model_type 自动选择 API 端点：
- text → /chat/completions（文本生成）
- image → /images/generations（图像生成）
- video → /chat/completions（视频生成：聚合网关把视频模型包装为 chat 接口）
- audio → /audio/speech（语音合成）
"""

from __future__ import annotations

import re
from typing import Any

import httpx

from app.config import settings
from .base import (
    ExecutionResult,
    NodeExecutor,
    collect_video_inputs,
    local_url_to_data_uri,
    map_duration,
    map_video_size,
    needs_first_frame_renumber,
    poll_task,
    renumber_ref_lines_for_first_frame,
)


class OpenAICompatProvider(NodeExecutor):
    """OpenAI 兼容协议：根据 model_type 选择对应的 API 端点。"""

    provider_name = "openai_compat"

    async def execute(self, prompt: str, resolved_inputs: dict[str, Any],
                      node_data: dict[str, Any]) -> ExecutionResult:
        mt = (self.model_type or "text").lower()

        if mt == "image":
            return await self._gen_image(prompt, resolved_inputs, node_data)
        if mt == "video":
            return await self._gen_video(prompt, resolved_inputs, node_data)
        if mt == "audio":
            return await self._gen_audio(prompt, resolved_inputs, node_data)
        # 默认：文本生成
        return await self._gen_text(prompt, resolved_inputs)

    async def _gen_text(self, prompt: str, resolved_inputs: dict[str, Any]) -> ExecutionResult:
        """文本节点：/chat/completions"""
        upstream_texts = resolved_inputs.get("texts", [])
        full_prompt = "\n".join([t for t in upstream_texts if t]) + ("\n" + prompt if prompt else "")

        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }
        payload: dict[str, Any] = {
            "model": self.model_name,
            "messages": [{"role": "user", "content": full_prompt or "请生成内容"}],
            "stream": False,
        }
        payload = self.merge_extra_params(payload)
        url = f"{self.base_url}/chat/completions"
        try:
            async with httpx.AsyncClient(timeout=120) as client:
                resp = await client.post(url, json=payload, headers=headers)
                resp.raise_for_status()
                data = resp.json()
            text = data.get("choices", [{}])[0].get("message", {}).get("content", "")
            return ExecutionResult(
                status="success",
                node_type="text",
                plain_text=text,
                raw=data,
            )
        except Exception as e:
            return ExecutionResult(status="error", node_type="text", error=str(e))

    async def _gen_image(self, prompt: str, resolved_inputs: dict[str, Any],
                         node_data: dict[str, Any] | None = None) -> ExecutionResult:
        """图像节点

        文生图：POST /images/generations  — 字段 {model, prompt, n, size?}
        单图编辑：POST /images/edits      — 字段 {model, prompt, image(str), n, size?}
        多图融合：POST /images/edits      — 字段 {model, prompt, image(list[str]), n, size?}
                    image 数组顺序对应 prompt 中 reference_notes 的"图1""图2""图3"（最多 3 张）

        注意：OpenAI 标准 /images/edits 不支持 character_image/style_image 等私有扩展字段
        （这些仅 cyberbara/agnes 等私有协议支持）。本 provider 把所有参考图（角色/道具/场景/
        风格/参考）合并进 image 数组，靠 reference_notes 文字说明让模型理解每张图语义。
        """
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }
        nd = node_data or {}

        # P0-1：按 edgeType 分桶的上游图片（对标 Midjourney --cref/--sref）
        character_refs = resolved_inputs.get("character_refs") or []
        style_refs = resolved_inputs.get("style_refs") or []
        # reference_imgs 已由 resolve_node_inputs 合并 prop+scene+reference（按 prop→scene→reference 排序）
        reference_imgs = resolved_inputs.get("reference_imgs") or []

        # OpenAI 标准 /images/edits 不支持 character_image/style_image 等私有扩展字段
        # （这些仅 cyberbara/agnes 等私有协议支持）。本 provider 把所有参考图（角色/道具/场景/
        # 风格/参考）合并进 image 数组，靠 prompt 头部绑定区（「图片N是角色：标题」）
        # 让模型理解每张图语义（即梦/Seedance 官方 @图片N 引用语法，前端 refLines 生成）。
        # 合并顺序：角色 → (道具/场景/参考) → 风格，与 prompt 绑定区「图片N」编号一一对应。
        # 桶内排序：按 title 数值自然序（与前端编号规则一致，消除边遍历顺序的不确定性）
        def _title_key(r: dict[str, Any]) -> str:
            return str(r.get("title") or "")
        def _nat_key(s: str):
            return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", s)]
        for bucket in (character_refs, style_refs):
            bucket.sort(key=lambda r: _nat_key(_title_key(r)))

        # 本地图片转 base64 data URI（上传的图片无法被 API 直接访问）
        edit_images = [local_url_to_data_uri(r["url"]) for r in
                       [r for r in character_refs if r.get("url")]
                       + [r for r in reference_imgs if r.get("url")]
                       + [r for r in style_refs if r.get("url")]]
        is_image_edit = bool(edit_images)

        # 批次 D 简化：引用说明（「图像节点1（角色参考）=图1」）已由前端直接写入 prompt，
        # 后端不再编织 local_notes 前缀；image 数组顺序 = prompt 中「图N」序号（前端已对齐）
        final_prompt = prompt or ""

        # P0-2：变体数量（对标 Midjourney 2×2 网格），默认 1，限制 1-4
        try:
            num_variants = int(nd.get("numVariants", 1))
        except (TypeError, ValueError):
            num_variants = 1
        num_variants = max(1, min(4, num_variants))

        payload: dict[str, Any] = {
            "model": self.model_name,
            "prompt": final_prompt or "请生成图像",
            "n": num_variants,
        }
        payload = self.merge_extra_params(payload)

        # 尺寸映射
        size = self._map_size(nd)
        if size:
            payload["size"] = size

        if is_image_edit:
            # image 字段：单图传 str，多图传 list（最多 3 张，超出按优先级截断：角色>场景/道具>风格）
            if len(edit_images) > 1:
                payload["image"] = edit_images[:3]
            else:
                payload["image"] = edit_images[0]
            endpoint = "/images/edits"
        else:
            endpoint = "/images/generations"

        url = f"{self.base_url}{endpoint}"
        try:
            async with httpx.AsyncClient(timeout=180) as client:
                resp = await client.post(url, json=payload, headers=headers)
                # 图生图降级链：/images/edits 是 OpenAI 标准改图路由，但多数聚合中转池
                # 未实现该路由（404），只在 /images/generations 上支持非标准 image 字段
                # （图生图方言）。edits 404 → 原样带 image 字段重试 generations。
                if resp.status_code == 404 and is_image_edit:
                    fallback_url = f"{self.base_url}/images/generations"
                    resp = await client.post(fallback_url, json=payload, headers=headers)
                    endpoint = "/images/generations (图生图降级)"
                if resp.status_code >= 400:
                    body = resp.text[:500]
                    hint = ""
                    if resp.status_code == 404:
                        # 404 = 上游未注册此路由（非 key/额度问题）。中转池常见：路由挂在 /v1 而
                        # base_url 指向别的前缀（如 /api/v1 只有 chat、images 在 /v1）——提示核对路径
                        hint = "（提示：上游无此路由，非鉴权/额度问题；请核对渠道生图端点路径，OpenAI 兼容生图通常在 {base_url}/v1/images/generations）"
                    return ExecutionResult(
                        status="error", node_type="image",
                        error=f"HTTP {resp.status_code} ({endpoint}){hint}: {body}",
                    )
                data = resp.json()
            # P0-2：解析多变体响应（data 数组可能含多张图，对标 Midjourney 网格）
            items = data.get("data", []) or []
            img_urls: list[str] = []
            for item in items:
                u = (item.get("url") or "").strip().strip("`").strip()
                if not u and item.get("b64_json"):
                    u = f"data:image/png;base64,{item['b64_json']}"
                if u:
                    img_urls.append(u)
            if not img_urls:
                return ExecutionResult(
                    status="error", node_type="image",
                    error=f"API 未返回图片数据: {str(data)[:200]}",
                )
            return ExecutionResult(
                status="success",
                node_type="image",
                output_url=img_urls[0],
                output_urls=img_urls,
                raw=data,
                # 产物下载鉴权（2026-11-02）：网关 /files/ 端点可能要求 Bearer；
                # b64_json 内联数据无 URL 不下载，http 链接在网关侧时需要
                download_headers={"Authorization": f"Bearer {self.api_key}"},
            )
        except Exception as e:
            return ExecutionResult(status="error", node_type="image", error=str(e))

    @staticmethod
    def _map_size(node_data: dict[str, Any]) -> str | None:
        """根据节点 aspectRatio/resolution 映射到 size 字符串（如 '1024x1024'）。

        不同模型对 size 格式要求不同（OpenAI 用 1024x1024，qwen 用 1024*1024）。
        这里统一输出 'WxH'，由服务端兼容处理。
        比例 miss 时按"短边=基数"数学展开兜底（此前 miss 静默丢弃 size——
        后台 capabilities 自定义枚举如 21:9 直接失去尺寸控制）。
        """
        ar = (node_data.get("aspectRatio") or "").strip()
        res = (node_data.get("resolution") or "1024").strip()
        # resolution: 1K→1024, 2K/4K→2048（4K 按最大边 2048 截断，防网关拒收）
        res_map = {"1K": "1024", "1k": "1024", "2K": "2048", "2k": "2048", "4K": "2048", "4k": "2048"}
        base = res_map.get(res, res if res.isdigit() else "1024")
        # aspectRatio: 1:1→正方形, 3:4→竖, 4:3→横, 16:9→宽, 9:16→高
        # 约定：base 是比例中较小的一边（1K 正方形 = 1024x1024）
        ar_map = {
            "1:1": (base, base),
            "3:4": (str(int(int(base) * 3 / 4)), base),
            "4:3": (base, str(int(int(base) * 3 / 4))),
            "9:16": (str(int(int(base) * 9 / 16)), base),
            "16:9": (base, str(int(int(base) * 9 / 16))),
            "2:3": (str(int(int(base) * 2 / 3)), base),
            "3:2": (base, str(int(int(base) * 2 / 3))),
            "21:9": (base, str(int(int(base) * 9 / 21))),
            "9:21": (str(int(int(base) * 9 / 21)), base),
        }
        dims = ar_map.get(ar)
        if dims:
            return f"{dims[0]}x{dims[1]}"
        # 未知比例：按 W:H 数值解析数学展开，仍解析不了才丢弃 size
        m = re.fullmatch(r"(\d+):(\d+)", ar)
        if not m:
            return None
        w, h = int(m.group(1)), int(m.group(2))
        short = int(base)
        if w >= h:
            return f"{short}x{max(1, round(short * h / w))}"
        return f"{max(1, round(short * h / w))}x{short}"

    async def _gen_audio(self, prompt: str, resolved_inputs: dict[str, Any],
                         node_data: dict[str, Any] | None = None) -> ExecutionResult:
        """音频节点：/audio/speech（TTS 语音合成）"""
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }
        nd = node_data or {}
        # 上游文本作为合成内容，fallback 到 prompt
        upstream_texts = resolved_inputs.get("texts", [])
        text_content = "\n".join([t for t in upstream_texts if t]) or prompt or "请生成语音内容"
        payload: dict[str, Any] = {
            "model": self.model_name,
            "input": text_content,
            # 音色可由节点 data.voice 指定（与前端直连 genAudio 对齐）；未指定回退 alloy
            "voice": str(nd.get("voice") or "alloy"),
        }
        payload = self.merge_extra_params(payload)
        url = f"{self.base_url}/audio/speech"
        try:
            async with httpx.AsyncClient(timeout=120) as client:
                resp = await client.post(url, json=payload, headers=headers)
                resp.raise_for_status()
                # 返回的是二进制音频，需要保存后获取 URL
                # 这里返回 base64 让执行器处理，或检查是否有 url 字段
                content_type = resp.headers.get("content-type", "")
                if "application/json" in content_type:
                    data = resp.json()
                    audio_url = data.get("url") or data.get("data", {}).get("url", "")
                    return ExecutionResult(
                        status="success",
                        node_type="audio",
                        output_url=audio_url,
                        raw=data,
                        # 产物下载鉴权（2026-11-02）：同 _gen_image 注释
                        download_headers={"Authorization": f"Bearer {self.api_key}"},
                    )
                # 二进制响应：返回空 url，由执行器保存 resp.content
                # 简化处理：用临时 data uri
                import base64
                b64 = base64.b64encode(resp.content).decode()
                return ExecutionResult(
                    status="success",
                    node_type="audio",
                    output_url=f"data:audio/mpeg;base64,{b64}",
                    raw={"size": len(resp.content)},
                )
        except Exception as e:
            return ExecutionResult(status="error", node_type="audio", error=str(e))

    async def _gen_video(self, prompt: str, resolved_inputs: dict[str, Any],
                         node_data: dict[str, Any] | None = None) -> ExecutionResult:
        """视频节点：优先 OpenAI Videos API（Sora 风格），404 时降级 chat 包装协议。

        协议一（优先）：POST {base}/videos {model, prompt, size, seconds} → 异步任务
        {id, status:"queued"}，轮询 GET {base}/videos/{id} 至 status=completed 取 url。
        部分网关（trae-pool 等聚合池）实现该端点；参数校验失败会返回 404（非 422），
        故以 404 判定"无此路由/参数不完整"并降级。
        图生视频：image 与 image_url 字段同值透传（宽松网关忽略未知字段不报错，
        支持任一字段的网关即可消费）。

        协议二（降级）：chat/completions 多模态消息，网关侧 Agent 调视频工具，
        结果 URL 以 markdown 链接嵌在 message.content 中返回。
        """
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }
        nd = node_data or {}
        base_prompt = (prompt or "").strip() or "生成一段视频"

        # 时间轴感知：生产级 prompt 含 [Xs-Ys] 时间轴分段（如 [0s-15s]），
        # 尾段上限即剧情所需时长。与节点 duration 冲突时以时间轴为准
        # （prompt 写了 15 秒剧情、节点只选 5 秒 → 生成必然崩坏：时间轴被截断、
        # 台词念不完。覆盖 seconds 参数，并以 duration 字段回写节点）。
        m = re.search(r"\[(\d+(?:\.\d+)?)s\s*-\s*(\d+(?:\.\d+)?)s\]", base_prompt)
        timeline_secs: float | None = None
        if m:
            try:
                timeline_secs = float(m.group(2))
            except ValueError:
                timeline_secs = None
        if timeline_secs:
            nd = {**nd, "duration": str(int(timeline_secs)) if timeline_secs == int(timeline_secs) else str(timeline_secs)}

        # 视频多模态输入（2026-11-04 四协议统一规范）：首帧（continuity，image[0]）
        # + 全桶参考图 + 音频（音画同步）+ 视频（视频延长/深度参考）。
        # 此前 _gen_video 只收参考桶——尾帧/音频/视频三通道全丢（四协议中缺得最多）
        multimodal = collect_video_inputs(resolved_inputs, prompt)
        imgs = multimodal["images"]
        audio_ref = multimodal["audio"]
        video_ref = multimodal["video"]

        # 尾帧链首帧：占位 image[0]，旧格式 prompt（无「图片1为首帧」声明）
        # 走发送副本重编号兼容（v4 协议显示=发送，prompt 原样）
        if imgs and multimodal["images"] and str(resolved_inputs.get("continuity_url") or "").strip():
            cf = local_url_to_data_uri(imgs[0])
            if cf:
                imgs[0] = cf
                if needs_first_frame_renumber(base_prompt):
                    base_prompt = renumber_ref_lines_for_first_frame(base_prompt)

        # 音频/视频本地引用转 data URI（字节级送达；http(s) 链接网关可自取）
        if audio_ref:
            audio_ref = local_url_to_data_uri(audio_ref) or audio_ref
        if video_ref:
            video_ref = local_url_to_data_uri(video_ref) or video_ref

        # —— 协议一：OpenAI Videos API（官方标准，修订 12 终稿）——
        # 文生视频：JSON {model, prompt, size, seconds}
        # 图生视频（官方标准流）：① 参考图先 POST /files（multipart, purpose=vision）
        #   上传 → file ID；② input_reference = file ID 字符串（官方唯一合法形态）。
        #   base64/URL 直传均为网关方言——网关若不支持 /files 上传属网关不规范，
        #   由用户改网关（PRD 架构原则：只做标准 OpenAI 协议）。
        # mode（生成方式路由）已删除：官方 API 无此字段（agnes 方言），网关若
        # 必填 mode 属网关不规范，由用户改网关
        params: dict[str, Any] = {
            "model": self.model_name,
            "prompt": base_prompt,
            "size": map_video_size(nd),
            "seconds": map_duration(nd),
        }
        params = self.merge_extra_params(params)

        # 音频/视频（多模态规范）：audio=音画同步、video=视频延长/深度参考。
        # 字段名对齐 Seedance 官方 /videos API（damodel 等网关同款方言）；
        # 不识别的网关忽略未知字段（宽松网关惯例），识别的即消费——与
        # image/image_url 双写透传同策略
        if audio_ref:
            params["audio"] = audio_ref
        if video_ref:
            params["video"] = video_ref

        if imgs:
            transferable = [local_url_to_data_uri(u) for u in imgs]
            transferable = [u for u in transferable if u]
            if not transferable:
                return ExecutionResult(
                    status="error", node_type="video",
                    error=f"参考图读取失败: {imgs[0][:150]}",
                )
            # 标准 /files 上传：data URI 解出 bytes + mime，multipart 表单
            # file + purpose=vision → file ID
            file_ids: list[str] = []
            async with httpx.AsyncClient(timeout=settings.CANVAS_SUBMIT_TIMEOUT) as up_client:
                for i, du in enumerate(transferable):
                    try:
                        up_id = await self._upload_ref_file(du, up_client)
                        if not up_id:
                            return ExecutionResult(
                                status="error", node_type="video",
                                error=f"参考图上传 /files 未返回 id（第{i+1}张）——网关不支持标准文件上传",
                            )
                        file_ids.append(up_id)
                    except Exception as e:
                        return ExecutionResult(
                            status="error", node_type="video",
                            error=f"参考图上传失败（第{i+1}张）: {str(e)[:200]}",
                        )
            params["input_reference"] = (file_ids if len(file_ids) > 1
                                        else file_ids[0])

        create_url = f"{self.base_url}/videos"
        try:
            async with httpx.AsyncClient(timeout=settings.CANVAS_SUBMIT_TIMEOUT) as client:
                resp = await client.post(create_url, json=params, headers=headers)
                if resp.status_code == 404 and not create_url.rstrip("/").endswith("/v1/videos"):
                    # /videos 404 且 base_url 未含 /v1：网关可能把 videos 路由挂在
                    # /v1 前缀下（生图渠道常见形态：{host}/v1/images/* 与 {host}/v1/videos/*）
                    retry_url = f"{self.base_url.rstrip('/')}/v1/videos"
                    resp = await client.post(retry_url, json=params, headers=headers)
            if resp.status_code == 404:
                # 两个前缀都无此路由（或参数校验失败被网关以 404 表达）→ 降级 chat 包装协议
                return await self._gen_video_via_chat(base_prompt, imgs, nd, headers)
            resp.raise_for_status()
            task = resp.json()
            video_id = task.get("id") or task.get("video_id") or task.get("task_id")
            if not video_id:
                return ExecutionResult(
                    status="error", node_type="video",
                    error=f"上游未返回任务 id: {str(task)[:200]}",
                )
            return await self._poll_video_task(str(video_id), headers)
        except httpx.HTTPStatusError as e:
            return ExecutionResult(
                status="error", node_type="video",
                error=f"HTTP {e.response.status_code} (/videos): {e.response.text[:200]}",
            )
        except Exception as e:
            return ExecutionResult(status="error", node_type="video", error=str(e))

    async def _upload_ref_file(self, data_uri: str,
                               client: httpx.AsyncClient) -> str | None:
        """标准文件上传（修订 12 终稿）：POST /files multipart（file + purpose=vision）。

        图生视频参考图经此换取 file ID——OpenAI 官方 Videos API 中
        input_reference 的唯一合法取值。data URI 解出 bytes/mime 后上传，
        失败抛异常（调用方转 ExecutionResult.error 显式报错，不静默丢图）。
        """
        import binascii
        import re as _re

        m = _re.match(r"^data:([^;]+);base64,(.*)$", data_uri, _re.S)
        if not m:
            raise ValueError(f"data URI 无法解析: {data_uri[:60]}")
        mime = m.group(1)
        raw = binascii.a2b_base64(m.group(2))
        ext = (mime.split("/")[1].split(";")[0] if "/" in mime else "png")
        headers = {
            "Authorization": f"Bearer {self.api_key}",
        }  # 不带 Content-Type：httpx files= 自动生成 multipart boundary
        resp = await client.post(
            f"{self.base_url}/files",
            data={"purpose": "vision"},
            files={"file": (f"reference.{ext}", raw, mime)},
            headers=headers,
        )
        resp.raise_for_status()
        payload = resp.json()
        return payload.get("id")

    async def _poll_video_task(self, video_id: str,
                               headers: dict[str, str]) -> ExecutionResult:
        """轮询 OpenAI Videos API 任务至完成，取产物（公共轮询循环 + 本协议状态判定）。

        产物来源优先级（2026-11-02 补标准端点）：
        1. 响应 url 字段——部分网关直接回传（含 302 落地地址）
        2. 标准内容端点 {base}/videos/{id}/content——OpenAI 官方 Videos API 规范：
           轮询 completed 响应不带产物 URL，二进制产物从该端点拉取。此前只认
           url 字段，标准网关（completed + file 名、无 url）被误判为失败。
        """
        poll_url = f"{self.base_url}/videos/{video_id}"
        last_status = "unknown"

        def extract(data: dict[str, Any]) -> ExecutionResult | None:
            nonlocal last_status
            status = str(data.get("status") or "").lower()
            if status:
                last_status = status
            if status in ("completed", "succeeded"):
                # 产物 URL 优先级（2026-11-03 网关补齐 url 字段后定稿）：
                # 1. 网关回传公开/签名 URL（url / download_url / video_url——
                #    damodel 补齐：限时签名 1h，客户端免代理直连）→ 不挂鉴权头，
                #    保持公开链接语义（盲挂 Bearer 对预签名 URL 无意义且可能打挂）
                # 2. 响应无 url → 标准内容端点 {base}/videos/{id}/content
                #    （OpenAI 官方规范形态，鉴权同网关 Bearer——走服务端签名代理）
                url = (data.get("url") or data.get("download_url")
                       or data.get("video_url"))
                if url:
                    return ExecutionResult(
                        status="success", node_type="video",
                        output_url=str(url).strip().strip("`"), raw=data,
                    )
                url = f"{self.base_url}/videos/{video_id}/content"
                return ExecutionResult(
                    status="success", node_type="video",
                    output_url=url, raw=data,
                    # 仅内容端点需要鉴权（官方规范）；网关回传的公开 URL 已在
                    # 上面分支返回（无 download_headers——canvas.py 出口按
                    # fwd_headers 有无决定是否进签名代理，公开 URL 保持直连）
                    download_headers={"Authorization": f"Bearer {self.api_key}"},
                )
            if status in ("failed", "cancelled", "error"):
                err = data.get("error") or data.get("message") or "未知失败原因"
                return ExecutionResult(
                    status="error", node_type="video",
                    error=f"视频任务失败({status}): {str(err)[:200]}",
                )
            return None

        result = await poll_task(
            poll_url, headers,
            poll_interval=self.poll_interval,
            max_poll_duration=self.max_poll_duration,
            extract=extract,
        )
        # 成功结果补下载鉴权头（extract 内已带；此处兜底——poll_task 实现若重建
        # ExecutionResult 会丢失字段，统一在出口补齐）
        if result.status == "success" and not result.download_headers:
            result.download_headers = {"Authorization": f"Bearer {self.api_key}"}
        if result.error and "任务轮询超时" in result.error:
            return ExecutionResult(
                status="error", node_type="video",
                error=f"视频任务轮询超时({self.max_poll_duration}s)："
                      f"id={video_id}, 最后状态={last_status}",
            )
        return result

    async def _gen_video_via_chat(self, base_prompt: str, imgs: list[str],
                                  nd: dict[str, Any],
                                  headers: dict[str, str]) -> ExecutionResult:
        """降级协议：chat/completions 多模态消息（网关侧 Agent 调视频工具）。

        视频参数以自然语言附在 prompt 末尾，结果 URL 从 content 中提取。
        """
        ar = (nd.get("aspectRatio") or "").strip()
        res = (nd.get("resolution") or "").strip()
        dur = (nd.get("duration") or "").strip()
        lines = [base_prompt]
        if ar:
            lines.append(f"画面比例：{ar}")
        if res:
            lines.append(f"分辨率：{res}")
        if dur:
            lines.append(f"时长：{dur} 秒")
        text_content = "\n".join(lines)

        if imgs:
            text_content += f"\n（附带 {len(imgs)} 张图片，作为视频的底图/首帧参考）"
            content: Any = [{"type": "text", "text": text_content}]
            # 关键：上游网关是远程服务，无法访问用户本机的 localhost /asset URL——
            # 必须转 base64 data URI 内嵌进请求（与 _gen_image 的 local_url_to_data_uri 同理），
            # 否则网关侧转译 TraeWork Agent 协议时图片下载失败被静默丢弃（content: []）。
            # 远程 http(s) URL（上游生成的图）原样保留，local_url_to_data_uri 只转本地源。
            for u in imgs:
                data_uri = local_url_to_data_uri(u)
                if data_uri:
                    content.append({"type": "image_url", "image_url": {"url": data_uri }})
            messages: list[dict[str, Any]] = [{"role": "user", "content": content}]
        else:
            messages = [{"role": "user", "content": text_content}]

        payload: dict[str, Any] = {
            "model": self.model_name,
            "messages": messages,
            "stream": False,
        }
        payload = self.merge_extra_params(payload)
        url = f"{self.base_url}/chat/completions"
        try:
            async with httpx.AsyncClient(timeout=600) as client:
                resp = await client.post(url, json=payload, headers=headers)
                resp.raise_for_status()
                data = resp.json()
            msg = (data.get("choices") or [{}])[0].get("message") or {}
            content_str = str(msg.get("content") or "")
            video_url = self._extract_media_url(content_str)
            if not video_url:
                return ExecutionResult(
                    status="error", node_type="video",
                    error=f"上游未返回视频 URL，content 前 300 字：{content_str[:300]}",
                )
            return ExecutionResult(
                status="success", node_type="video",
                output_url=video_url, raw=data,
                # 产物下载鉴权（2026-11-02）：chat 降级链路产出的 /files/ URL 同样
                # 可能要求 Bearer（damodel 网关实测 401）
                download_headers={"Authorization": f"Bearer {self.api_key}"},
            )
        except Exception as e:
            return ExecutionResult(status="error", node_type="video", error=str(e))

    @staticmethod
    def _extract_media_url(text: str) -> str | None:
        """从网关返回的 content 文本中提取媒体 URL。

        提取优先级：
        1. markdown 图片/链接形式：![alt](url) 或 [alt](url)
        2. 裸 URL：仅当含网关文件路径特征（/files/）或 .mp4 后缀时认可
           （避免误把说明文字中的普通链接当视频地址）
        """
        if not text:
            return None
        m = re.search(r"!?\[[^\]]*\]\(\s*(https?://[^)\s]+)\s*\)", text)
        if m:
            return m.group(1).strip().strip("`")
        m = re.search(r"https?://[^\s\)\]<>\"]+", text)
        if m:
            u = m.group(0).rstrip(".,;:!?").strip("`")
            if "/files/" in u or ".mp4" in u.lower():
                return u
        return None
