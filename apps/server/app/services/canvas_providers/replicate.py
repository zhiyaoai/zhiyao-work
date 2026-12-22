"""Replicate Provider —— 图像/视频生成（异步任务 + 轮询）。

Replicate API 约定：
- 创建 prediction：POST https://api.replicate.com/v1/predictions
  body: { version: "xxx", input: { prompt, image, ... } }
- 轮询状态：GET https://api.replicate.com/v1/predictions/{id}
- 完成后 status=succeeded，output 字段为结果 URL（或 URL 数组）

链注入：上游 image_url 作为 input.image 传入。

第三阶段-9：轮询循环改用 base.poll_task（monotonic 计时，修复旧 elapsed
累加不含请求耗时的超时判定偏松）；URL 提取改用 base.extract_output_url。
"""

from __future__ import annotations

from typing import Any

import httpx

from .base import (
    ExecutionResult,
    NodeExecutor,
    collect_video_inputs,
    extract_output_url,
    poll_task,
)

REPLICATE_API = "https://api.replicate.com/v1"


class ReplicateProvider(NodeExecutor):
    """Replicate 图像/视频生成 Provider。"""

    provider_name = "replicate"

    async def execute(self, prompt: str, resolved_inputs: dict[str, Any],
                      node_data: dict[str, Any]) -> ExecutionResult:
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
            "Prefer": "wait",  # 尽量等服务端处理（短任务可能直接返回）
        }

        prompt = prompt or ""

        # input 构造（Replicate 的 input 是扁平结构）
        input_data: dict[str, Any] = {"prompt": prompt or node_data.get("subtitle", "")}

        # P0-1：按 edgeType 分桶的上游资源（对标 Midjourney --cref/--sref）
        character_refs = resolved_inputs.get("character_refs") or []
        style_refs = resolved_inputs.get("style_refs") or []

        # 视频多模态输入（2026-11-04 四协议统一规范，经 base.collect_video_inputs）；
        # Replicate input 是扁平结构：image=首帧/底图（continuity 优先），video=上游视频
        multimodal = collect_video_inputs(resolved_inputs, prompt)
        imgs = multimodal["images"]
        upstream_image = imgs[0] if imgs else None
        upstream_video = multimodal["video"]
        upstream_audio = multimodal["audio"]
        if upstream_image:
            input_data["image"] = upstream_image
        if upstream_video:
            input_data["video"] = upstream_video
        # 音频驱动（音画同步）：此前四协议仅 seedance 支持，统一规范后全协议具备
        if upstream_audio:
            input_data["audio"] = upstream_audio

        # 角色参考（对标 --cref）—— 作为扩展字段透传，具体模型按需识别
        if character_refs and character_refs[0].get("url"):
            input_data["character_image"] = character_refs[0]["url"]
            input_data["character_weight"] = character_refs[0].get("weight", 100)
        # 风格参考（对标 --sref）
        if style_refs and style_refs[0].get("url"):
            input_data["style_image"] = style_refs[0]["url"]
            input_data["style_weight"] = style_refs[0].get("weight", 100)

        # 额外参数透传
        if ar := node_data.get("aspectRatio"):
            input_data["aspect_ratio"] = ar
        if self.model_type == "video" and (dur := node_data.get("duration")):
            input_data["duration"] = dur

        # model_name 格式：owner/model:version 或 owner/model
        model_name = self.model_name
        if ":" in model_name:
            owner_model, version = model_name.rsplit(":", 1)
            payload: dict[str, Any] = {"version": version, "input": input_data}
        else:
            # 无 version 时走官方模型 endpoint
            payload = {"input": input_data}
            url = f"{REPLICATE_API}/models/{model_name}/predictions"
            return await self._submit_and_poll(url, payload, headers)

        url = f"{REPLICATE_API}/predictions"
        return await self._submit_and_poll(url, payload, headers)

    async def _submit_and_poll(self, url: str, payload: dict[str, Any],
                               headers: dict[str, str]) -> ExecutionResult:
        try:
            async with httpx.AsyncClient(timeout=60) as client:
                resp = await client.post(url, json=payload, headers=headers)
                resp.raise_for_status()
                pred = resp.json()

            # Prefer: wait 可能直接返回结果
            if pred.get("status") == "succeeded":
                return self._build_success(pred)

            poll_url = pred.get("urls", {}).get("get") or f"{REPLICATE_API}/predictions/{pred.get('id')}"

            def extract(data: dict[str, Any]) -> ExecutionResult | None:
                status = (data.get("status") or "").lower()
                if status == "succeeded":
                    return self._build_success(data)
                if status in ("failed", "canceled"):
                    return ExecutionResult(
                        status="error", node_type=self.model_type,
                        error=f"Replicate 任务 {status}: {data.get('error', '')}",
                    )
                return None

            return await poll_task(
                poll_url, headers,
                poll_interval=self.poll_interval,
                max_poll_duration=self.max_poll_duration,
                extract=extract,
            )
        except httpx.HTTPStatusError as e:
            return ExecutionResult(
                status="error", node_type=self.model_type,
                error=f"Replicate HTTP {e.response.status_code}: {e.response.text[:200]}",
            )
        except Exception as e:
            return ExecutionResult(status="error", node_type=self.model_type, error=str(e))

    def _build_success(self, pred: dict[str, Any]) -> ExecutionResult:
        output_url = extract_output_url(pred)
        return ExecutionResult(
            status="success", node_type=self.model_type,
            output_url=output_url, raw=pred,
        )
