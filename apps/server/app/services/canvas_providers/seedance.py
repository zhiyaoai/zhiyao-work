"""Seedance 视频网关协议适配器。

面向自建/聚合网关的 /v1/videos 端点（OpenAI Videos API 兼容超集，上游文档定版）：
- 文生视频：POST {base}/videos JSON {model, prompt, seconds, size}
- 图生视频：image 字段传参考图数组——http(s) URL 与网关自家 /v1/files/ 链接
  直传（网关自动写入上游沙箱供引用）；本地图片转 data:image/...;base64
- 音画同步：resolved_inputs.audio_url → audio 字段（音频驱动视频）
- 异步任务：GET {base}/videos/{id} 轮询 queued → in_progress → completed(url) / failed(error)

第三阶段-9：提交/URL 提取/本地转 data URI/尺寸映射改用 base 公共函数，
本文件只保留 Seedance 特有逻辑（尾帧链 return_last_frame + 竞态探测）。
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any

import httpx

from app.config import settings
from .base import (
    ExecutionResult,
    NodeExecutor,
    collect_video_inputs,
    http_error_result,
    local_url_to_data_uri,
    map_duration,
    map_video_size,
    needs_first_frame_renumber,
    poll_task,
    renumber_ref_lines_for_first_frame,
)

logger = logging.getLogger(__name__)


class SeedanceProvider(NodeExecutor):
    """Seedance 网关协议：/v1/videos 任务式视频生成（图生视频 + 音画同步）。"""

    provider_name = "seedance"

    async def execute(self, prompt: str, resolved_inputs: dict[str, Any],
                      node_data: dict[str, Any]) -> ExecutionResult:
        if self.model_type != "video":
            return ExecutionResult(
                status="error", node_type=self.model_type or "video",
                error="seedance 协议仅支持视频生成模型（模型类型须为 video）",
            )
        return await self._gen_video(prompt, resolved_inputs, node_data or {})

    async def _gen_video(self, prompt: str, resolved_inputs: dict[str, Any],
                         nd: dict[str, Any]) -> ExecutionResult:
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }
        base_prompt = (prompt or "").strip() or "生成一段视频"

        # 视频多模态输入（2026-11-04 四协议统一规范，经 base.collect_video_inputs）：
        # 首帧（continuity → image[0]）+ 全桶参考图 + 音频（音画同步）+ 视频（延长/深度参考）
        multimodal = collect_video_inputs(resolved_inputs, prompt)
        imgs = multimodal["images"]
        audio_ref = multimodal["audio"]
        video_ref = multimodal["video"]

        # 尾帧链（PRD §6.2.2 G1）：首帧占位 image[0]；旧格式 prompt（无「图片1为
        # 首帧」声明）走发送副本重编号（v4 显示=发送，prompt 原样）
        if imgs and str(resolved_inputs.get("continuity_url") or "").strip():
            if needs_first_frame_renumber(base_prompt):
                base_prompt = renumber_ref_lines_for_first_frame(base_prompt)
        # 网关可自行拉取 http(s) 链接；本地文件需内联为 data URI
        imgs = [local_url_to_data_uri(u) for u in imgs]
        imgs = [u for u in imgs if u]

        # 音频（音画同步）/ 视频（延长/深度参考）：本地引用转 data URI
        if audio_ref:
            audio_ref = local_url_to_data_uri(audio_ref)
        if video_ref:
            video_ref = local_url_to_data_uri(video_ref)

        payload: dict[str, Any] = {
            "model": self.model_name,
            "prompt": base_prompt,
            "seconds": map_duration(nd),
            "size": map_video_size(nd),
            # 尾帧回传（链式生成）：任务完成后网关抽取尾帧 PNG，
            # 轮询响应带 last_frame_url，下游 continuity 边可取作首帧
            "return_last_frame": True,
        }
        if imgs:
            payload["image"] = imgs
        if audio_ref:
            payload["audio"] = audio_ref
        if video_ref:
            payload["video"] = video_ref

        create_url = f"{self.base_url}/videos"
        try:
            async with httpx.AsyncClient(timeout=settings.CANVAS_SUBMIT_TIMEOUT) as client:
                resp = await client.post(create_url, json=payload, headers=headers)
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
            return http_error_result(e, "video", "/videos", "seedance")
        except Exception as e:
            return ExecutionResult(status="error", node_type="video", error=str(e))

    async def _poll_video_task(self, video_id: str,
                               headers: dict[str, str]) -> ExecutionResult:
        """轮询 /videos/{id}：queued → in_progress → completed(url)/failed(error)。

        Seedance 特有：completed 响应的 last_frame_url 尾帧提取（相对路径挂根
        地址 + 网关竞态兜底探测）。
        """
        poll_url = f"{self.base_url}/videos/{video_id}"
        last_status = "unknown"

        async def extract(data: dict[str, Any]) -> ExecutionResult | None:
            nonlocal last_status
            status = str(data.get("status") or "").lower()
            if status:
                last_status = status
            if status in ("completed", "succeeded"):
                url = data.get("url")
                if url:
                    # 尾帧图（链式生成）：网关 return_last_frame=true 时返回，
                    # 相对路径（/v1/videos/{id}/last_frame）须挂到网关根地址——
                    # base_url 常以 /v1 结尾（创建任务用 {base}/videos），直接拼
                    # 会产生 /v1/v1/... 双重前缀 404；剥掉尾部 /v1 再拼。
                    lf = data.get("last_frame_url")
                    # 网关竞态兜底：任务完成态可能先于尾帧抽取返回——
                    # completed 响应无 last_frame_url 时主动探测尾帧端点重查
                    # （抽帧是网关异步后处理，撞上完成瞬间常拿不到）
                    if not lf:
                        lf = await self._probe_last_frame(video_id, headers)
                    if lf and str(lf).startswith("/"):
                        root = self.base_url
                        if root.endswith("/v1"):
                            root = root[: -len("/v1")]
                        lf = f"{root}{lf}"
                    return ExecutionResult(
                        status="success", node_type="video",
                        output_url=str(url).strip().strip("`"),
                        last_frame_url=(str(lf).strip() if lf else None),
                        raw=data,
                    )
                return ExecutionResult(
                    status="error", node_type="video",
                    error=f"任务完成但未返回 url: {str(data)[:300]}",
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
        if result.error and "任务轮询超时" in result.error:
            # 保留原超时文案（携带任务 id 与最后状态，比通用文案更可诊断）
            return ExecutionResult(
                status="error", node_type="video",
                error=f"视频任务轮询超时({self.max_poll_duration}s)："
                      f"id={video_id}, 最后状态={last_status}",
            )
        return result

    async def _probe_last_frame(self, video_id: str,
                                headers: dict[str, str]) -> str | None:
        """网关竞态兜底：completed 响应缺 last_frame_url 时主动探测尾帧端点。

        网关抽取尾帧是任务完成后的异步后处理，轮询恰好撞上完成瞬间时
        last_frame_url 尚未写入响应体。此处带短重试探测 /videos/{id}/last_frame：
        - 200 → 产物已就绪，返回端点 URL（executor 会下载落盘）
        - 404/超时重试数次 → 放弃（executor 走本地 ffmpeg 抽帧兜底）
        """
        root = self.base_url
        if root.endswith("/v1"):
            root = root[: -len("/v1")]
        probe_url = f"{root}/v1/videos/{video_id}/last_frame"
        async with httpx.AsyncClient(timeout=30) as client:
            for _attempt in range(4):  # 4 次 × 2.5s ≈ 最多多等 10s（含请求耗时）
                try:
                    resp = await client.get(probe_url, headers=headers)
                    if resp.status_code == 200:
                        return probe_url
                except Exception:
                    pass
                await asyncio.sleep(2.5)
        logger.warning("[LastFrame] 尾帧探测未命中（网关抽取延迟或未启用）: id=%s", video_id)
        return None
