"""Agnes Provider —— Agnes Video V2.0 视频生成（异步任务 + 轮询）。

Agnes API 约定（base_url 默认 https://api.agnes-ai.cn）：
- 创建任务：POST {base_url}/v1/videos  → 返回 video_id / task_id / id
- 获取结果：GET  {base_url}/agnesapi?video_id={video_id}（推荐，优先使用）
           GET  {base_url}/v1/videos/{task_id}（兼容旧版回退）
- 任务完成后 status=completed，结果 URL 位于 metadata.url
- 失败状态：failed；进行中：queued / in_progress

支持三种生成模式（由链注入的上游图片数量自动判断）：
- 文生视频：无上游图
- 图生视频：单张上游图 → image 字段，mode=ti2vid
- 关键帧动画：多张上游图 → extra_body.image 数组 + extra_body.mode=keyframes

参数映射（节点数据 → Agnes 参数）：
- aspectRatio + resolution → width / height（对齐 Agnes 标准规格）
- duration（秒）→ num_frames + frame_rate（遵循 8n+1 规则，≤441）
"""

from __future__ import annotations

import asyncio
import time
from typing import Any

import httpx

from .base import (
    ExecutionResult,
    NodeExecutor,
    extract_task_id,
    submit_task,
)

# 宽高比 + 分辨率 → 推荐尺寸（对齐 Agnes 标准规格档位 480p/720p/1080p）
_ASPECT_SIZE: dict[tuple[str, str], tuple[int, int]] = {
    ("16:9", "720p"): (1152, 768),
    ("16:9", "1080p"): (1920, 1080),
    ("9:16", "720p"): (768, 1152),
    ("9:16", "1080p"): (1080, 1920),
    ("1:1", "720p"): (768, 768),
    ("1:1", "1080p"): (1080, 1080),
    ("4:3", "720p"): (1024, 768),
    ("4:3", "1080p"): (1440, 1080),
    ("3:4", "720p"): (768, 1024),
    ("3:4", "1080p"): (1080, 1440),
}

_FRAME_RATE = 24  # 默认帧率（文档推荐 24 或 30）


def _duration_to_num_frames(duration: float | str | None) -> int:
    """时长（秒）→ num_frames，遵循 8n+1 规则且 ≤441。

    seconds = num_frames / frame_rate，故 num_frames = seconds * frame_rate。
    再就近落到 8n+1 序列（1, 9, 17, ..., 441）。
    """
    try:
        secs = float(duration) if duration not in (None, "") else 5.0
    except (TypeError, ValueError):
        secs = 5.0
    raw = secs * _FRAME_RATE
    n = max(1, round((raw - 1) / 8))
    return min(441, n * 8 + 1)


class AgnesProvider(NodeExecutor):
    """Agnes Video V2.0 视频生成 Provider。"""

    provider_name = "agnes"

    def _normalize_base_url(self) -> str:
        """规范化 base_url：去除用户可能误填的 /v1/videos、/agnesapi 路径后缀。

        用户在后台配置 base_url 时可能填入完整 API 端点（如
        https://api.agnes-ai.cn/v1/videos），导致代码再次拼接 /v1/videos
        时产生路径重复（/v1/videos/v1/videos）引发 404。
        """
        url = self.base_url.rstrip("/")
        for suffix in ("/v1/videos", "/agnesapi"):
            if url.endswith(suffix):
                url = url[: -len(suffix)]
                break
        return url.rstrip("/")

    async def execute(self, prompt: str, resolved_inputs: dict[str, Any],
                      node_data: dict[str, Any]) -> ExecutionResult:
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }

        prompt = prompt or ""

        # 基础 payload
        payload: dict[str, Any] = {
            "model": self.model_name,
            "prompt": prompt or node_data.get("subtitle", ""),
        }

        # 尺寸映射：aspectRatio + resolution → width / height
        ar = node_data.get("aspectRatio") or "16:9"
        res = node_data.get("resolution") or "720p"
        size = _ASPECT_SIZE.get((str(ar), str(res)))
        if size:
            payload["width"], payload["height"] = size

        # 时长 → 帧数 + 帧率（Agnes 用 num_frames/frame_rate 控制时长）
        payload["num_frames"] = _duration_to_num_frames(node_data.get("duration"))
        payload["frame_rate"] = _FRAME_RATE

        # P0-1：按 edgeType 分桶的上游图片（对标 Midjourney --cref/--sref）
        character_refs = resolved_inputs.get("character_refs") or []
        style_refs = resolved_inputs.get("style_refs") or []
        reference_imgs = resolved_inputs.get("reference_imgs") or []

        # 链注入：通用参考图(reference)优先，context 兜底，按数量判断生成模式
        upstream_images: list[str] = [r["url"] for r in reference_imgs if r.get("url")]
        if not upstream_images:
            img_url = resolved_inputs.get("image_url")
            if img_url:
                upstream_images.append(img_url)
            # 多图关键帧（向后兼容：无此字段时为空）
            for u in (resolved_inputs.get("image_urls") or []):
                if u and u not in upstream_images:
                    upstream_images.append(u)

        if len(upstream_images) >= 2:
            # 关键帧动画：多张图作为关键帧
            payload["extra_body"] = {
                "image": upstream_images,
                "mode": "keyframes",
            }
        elif len(upstream_images) == 1:
            # 图生视频：单张图
            payload["image"] = upstream_images[0]
            payload["mode"] = "ti2vid"
        # 无上游图 → 纯文生视频，不设 mode

        # 角色参考（对标 --cref，保持人物一致）—— 作为扩展字段透传
        if character_refs and character_refs[0].get("url"):
            payload["character_image"] = character_refs[0]["url"]
            payload["character_weight"] = character_refs[0].get("weight", 100)
        # 风格参考（对标 --sref，保持画风一致）
        if style_refs and style_refs[0].get("url"):
            payload["style_image"] = style_refs[0]["url"]
            payload["style_weight"] = style_refs[0].get("weight", 100)

        # 可选参数透传
        if neg := node_data.get("negativePrompt"):
            payload["negative_prompt"] = neg
        if seed := node_data.get("seed"):
            try:
                payload["seed"] = int(seed)
            except (TypeError, ValueError):
                pass

        create_url = f"{self._normalize_base_url()}/v1/videos"
        # 503/502/429 临时性错误自动重试（base.submit_task 公共实现）
        try:
            task_data = await submit_task(create_url, payload, headers)

            # 优先用 video_id（文档推荐），回退 task_id / id
            video_id = extract_task_id(task_data)
            if not video_id:
                return ExecutionResult(
                    status="error", node_type=self.model_type,
                    error=f"Agnes 未返回 video_id: {task_data}",
                )

            # 轮询结果
            result_url, poll_error = await self._poll_result(str(video_id), headers)
            if not result_url:
                return ExecutionResult(
                    status="error", node_type=self.model_type,
                    error=poll_error or f"Agnes 任务轮询超时或失败: video_id={video_id}",
                )
            return ExecutionResult(
                status="success", node_type=self.model_type,
                output_url=result_url,
                raw={"video_id": video_id, "output_url": result_url},
            )
        except httpx.HTTPStatusError as e:
            return ExecutionResult(
                status="error", node_type=self.model_type,
                error=f"Agnes HTTP {e.response.status_code}: {e.response.text[:200]}",
            )
        except Exception as e:
            return ExecutionResult(status="error", node_type=self.model_type, error=str(e))

    async def _poll_result(self, video_id: str, headers: dict[str, str]) -> tuple[str | None, str | None]:
        """轮询任务状态，返回 (result_url, error_message)。

        优先用推荐接口 /agnesapi?video_id=，失败回退兼容接口 /v1/videos/{id}。
        成功：返回 (url, None)
        失败/超时：返回 (None, error_description)

        Agnes 特有（不抽 base）：双端点回退 + data 嵌套容错——保持原逻辑，
        仅计时统一 monotonic。
        """
        base = self._normalize_base_url()
        poll_url = f"{base}/agnesapi?video_id={video_id}"
        fallback_url = f"{base}/v1/videos/{video_id}"
        start = time.monotonic()
        last_status = "unknown"
        last_error_detail = ""
        async with httpx.AsyncClient(timeout=30) as client:
            while True:
                elapsed = time.monotonic() - start
                if elapsed >= self.max_poll_duration:
                    return None, (f"Agnes 轮询超时({self.max_poll_duration}s)："
                                  f"video_id={video_id}, 最后状态={last_status}"
                                  f"{f', 详情={last_error_detail}' if last_error_detail else ''}")

                data: dict[str, Any] | None = None
                for url in (poll_url, fallback_url):
                    try:
                        resp = await client.get(url, headers=headers)
                        resp.raise_for_status()
                        data = resp.json()
                        break
                    except Exception as e:
                        last_error_detail = str(e)[:120]
                        continue

                if data:
                    # 兼容嵌套结构：有些 API 返回 {"data": {...}}
                    inner = data.get("data") if isinstance(data.get("data"), dict) else data
                    status = ((inner.get("status") or data.get("status") or "")).lower()
                    if status:
                        last_status = status

                    if status == "completed":
                        meta = inner.get("metadata") or data.get("metadata") or {}
                        out = (meta.get("url")
                               or inner.get("url") or data.get("url")
                               or inner.get("output_url") or data.get("output_url"))
                        if out and isinstance(out, str):
                            return out, None
                        return None, f"Agnes 任务完成但未返回结果 URL: video_id={video_id}, resp={str(data)[:200]}"
                    if status == "failed":
                        err_msg = (inner.get("error") or data.get("error")
                                   or inner.get("message") or data.get("message")
                                   or "未知失败原因")
                        return None, f"Agnes 任务失败: video_id={video_id}, error={err_msg}"

                await asyncio.sleep(self.poll_interval)
        # 理论上不会到达（while True 循环内 return），但类型安全需要
        return None, f"Agnes 轮询异常退出: video_id={video_id}"
