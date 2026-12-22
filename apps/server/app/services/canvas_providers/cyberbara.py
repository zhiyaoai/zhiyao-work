"""Cyberbara Provider —— 图像/视频生成（异步任务 + 轮询）。

Cyberbara API 约定（参考 open-canvas 适配逻辑）：
- 创建任务：POST {base_url}/v1/tasks  → 返回 task_id
- 轮询状态：GET  {base_url}/v1/tasks/{task_id}
- 任务完成后 status=succeeded，output 字段含生成结果 URL

支持链注入：若有上游 image_url，自动作为 image_input 传入（image-to-image / video 首帧）。

第三阶段-9：轮询循环改用 base.poll_task（monotonic 计时，修复旧 elapsed
累加不含请求耗时的超时判定偏松）；URL 提取改用 base.extract_output_url
（覆盖 output/output_url/result + list/dict 容错，与原逻辑等价）。
"""

from __future__ import annotations

from typing import Any

import httpx

from app.config import settings
from .base import (
    ExecutionResult,
    NodeExecutor,
    collect_video_inputs,
    extract_output_url,
    poll_task,
)


class CyberbaraProvider(NodeExecutor):
    """Cyberbara 图像/视频生成 Provider。"""

    provider_name = "cyberbara"

    async def execute(self, prompt: str, resolved_inputs: dict[str, Any],
                      node_data: dict[str, Any]) -> ExecutionResult:
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }

        prompt = prompt or ""

        # 构造生成参数
        payload: dict[str, Any] = {
            "model": self.model_name,
            "prompt": prompt or node_data.get("subtitle", ""),
        }

        # 链注入：上游图片作为参考输入（视频节点走统一多模态收集，2026-11-04
        # 四协议规范——图像节点保持原 image_url 取值）
        upstream_image = resolved_inputs.get("image_url")
        upstream_video = resolved_inputs.get("video_url")
        continuity_url = resolved_inputs.get("continuity_url")
        # 统一多模态收集（video 用；image 分支不消费，空字典防引用未定义）
        multimodal = (collect_video_inputs(resolved_inputs, prompt)
                      if self.model_type == "video" else {})

        # 视频多模态：首帧（continuity 优先）+ 视频（延长/续写）；音频在
        # 下方 video 分支注入（audio_input，网关私有方言字段）
        if self.model_type == "video":
            if multimodal["images"]:
                upstream_image = multimodal["images"][0]
            if multimodal["video"]:
                upstream_video = multimodal["video"]

        if self.model_type == "image":
            character_refs = resolved_inputs.get("character_refs", [])
            style_refs = resolved_inputs.get("style_refs", [])
            reference_imgs = resolved_inputs.get("reference_imgs", [])
            # 角色参考（对标 --cref，保持人物一致）
            if character_refs:
                payload["character_image"] = character_refs[0]["url"]
                payload["character_weight"] = character_refs[0].get("weight", 100)
            # 风格参考（对标 --sref，保持画风一致）
            if style_refs:
                payload["style_image"] = style_refs[0]["url"]
                payload["style_weight"] = style_refs[0].get("weight", 100)
            # 连续性锚定优先（首帧/底图，保持镜头衔接），其次显式 reference，最后 context 兜底
            if continuity_url:
                payload["image_input"] = continuity_url
                payload.setdefault("scene_mode", "image-to-image")
            else:
                ref_img = reference_imgs[0]["url"] if reference_imgs else upstream_image
                if ref_img:
                    payload["image_input"] = ref_img
                    payload.setdefault("scene_mode", "image-to-image")
                else:
                    payload.setdefault("scene_mode", "text-to-image")
            if ar := node_data.get("aspectRatio"):
                payload["aspect_ratio"] = ar
            if res := node_data.get("resolution"):
                payload["resolution"] = res

        elif self.model_type == "video":
            # 连续性锚定优先作为首帧（保持镜头衔接），其次 context 图片首帧，最后视频续写
            if continuity_url:
                payload["image_input"] = continuity_url
                payload.setdefault("reference_mode", "first_frame")
            elif upstream_image:
                payload["image_input"] = upstream_image
                payload.setdefault("reference_mode", "first_frame")
            elif upstream_video:
                payload["video_input"] = upstream_video
                payload.setdefault("reference_mode", "video-to-video")
            else:
                payload.setdefault("reference_mode", "text-to-video")
            # 音频驱动（音画同步，2026-11-04 四协议统一规范补齐）：
            # 与首帧/视频续写可共存（首帧+配音、续写+配音）
            if multimodal.get("audio"):
                payload["audio_input"] = multimodal["audio"]
            if ar := node_data.get("aspectRatio"):
                payload["aspect_ratio"] = ar
            if dur := node_data.get("duration"):
                payload["duration"] = dur

        url = f"{self.base_url}/v1/tasks"
        try:
            async with httpx.AsyncClient(timeout=settings.CANVAS_SUBMIT_TIMEOUT) as client:
                resp = await client.post(url, json=payload, headers=headers)
                resp.raise_for_status()
                task_data = resp.json()
            task_id = task_data.get("task_id") or task_data.get("id")
            if not task_id:
                return ExecutionResult(
                    status="error", node_type=self.model_type,
                    error=f"Cyberbara 未返回 task_id: {task_data}",
                )

            # 轮询任务状态
            result_url = await self._poll_task(task_id, headers)
            if not result_url:
                return ExecutionResult(
                    status="error", node_type=self.model_type,
                    error=f"任务轮询超时或失败: task_id={task_id}",
                )
            return ExecutionResult(
                status="success", node_type=self.model_type,
                output_url=result_url, raw={"task_id": task_id, "output_url": result_url},
            )
        except httpx.HTTPStatusError as e:
            return ExecutionResult(
                status="error", node_type=self.model_type,
                error=f"Cyberbara HTTP {e.response.status_code}: {e.response.text[:200]}",
            )
        except Exception as e:
            return ExecutionResult(status="error", node_type=self.model_type, error=str(e))

    async def _poll_task(self, task_id: str, headers: dict[str, str]) -> str | None:
        """轮询任务状态直到完成或超时。返回结果 URL 或 None。

        完成态 URL 走 base.extract_output_url（output/output_url/result，
        list 取首项、dict 取 url/image_url/video_url，与原实现等价）。
        """

        def extract(data: dict[str, Any]) -> ExecutionResult | None:
            status = (data.get("status") or "").lower()
            if status in ("succeeded", "completed", "success"):
                out = extract_output_url(data)
                if out:
                    return ExecutionResult(
                        status="success", node_type=self.model_type,
                        output_url=out, raw=data,
                    )
                # 完成但无 URL：按原逻辑返回 None 终止（上层报"任务轮询超时或失败"）
                return ExecutionResult(
                    status="error", node_type=self.model_type,
                    error=f"任务完成但未返回结果 URL: {str(data)[:200]}",
                )
            if status in ("failed", "error", "canceled"):
                return ExecutionResult(
                    status="error", node_type=self.model_type,
                    error=f"Cyberbara 任务 {status}: {str(data.get('error') or data.get('message') or '')[:200]}",
                )
            return None

        poll_url = f"{self.base_url}/v1/tasks/{task_id}"
        result = await poll_task(
            poll_url, headers,
            poll_interval=self.poll_interval,
            max_poll_duration=self.max_poll_duration,
            extract=extract,
        )
        # 兼容旧签名（返回 str | None）：成功取 URL，其余视为轮询失败
        if result.status == "success" and result.output_url:
            return result.output_url
        return None
