"""LLM 流式转发统一执行壳（P1-7 + P2-11 样板收敛）。

chat.py 的 _stream_openai / _stream_anthropic / _stream_google 三份同构实现
（连接池获取、非 200 脱敏、SSE 行循环、异常兜底、KeyPool 回收、done 事件构造）
收敛为本模块的 stream_chat 统一壳；协议差异（请求构造、chunk 解析、事件转换）
由调用方注入的 StreamAdapter 适配器封装。

红线约束（逐字保留，零行为变更）：
- SSE 事件格式统一为 `data: {json.dumps(event)}\n\n`
- 错误事件脱敏：对外仅暴露 status_code / 通用提示，详细错误记入日志
- KeyPool 回收在所有路径（含异常/前端断连）都执行；仅成功时 report_success
- 流超时语义由 http_shared._get_httpx_client 的 timeout=300 / 连接池配置保持
- 事件顺序：conversation_id → 前置事件 → 流中事件 → 汇总事件 → 保存计费 → done
"""

import asyncio
import json
import logging
from collections.abc import AsyncGenerator, Awaitable, Callable
from typing import NamedTuple

import httpx

from app.services.http_shared import _get_httpx_client
from app.services.keypool import KeyEntry, keypool


class StreamResult(NamedTuple):
    """流式累积结果：保存 AI 回复与计费所需的协议无关摘要。"""

    full_content: str
    thinking: str
    tool_calls: list | None
    usage_input: int
    usage_output: int
    # P12.3 缓存计费折算：上游 prompt cache 命中的输入 token 数（OpenAI
    # cache_read_input_tokens / prompt_tokens_details.cached_tokens、Anthropic
    # cache_read_input_tokens）。0=网关无缓存信息，按全价计费（向后兼容）。
    usage_cached: int = 0
    # P0-3 持久化（2026-11-01）：流结束状态。空串=正常完成；
    # "interrupted"=前端中止/断连的尽力保存——保存路径据此写 metadata.aborted，
    # 历史加载时前端可区分"完整回复"与"中止残篇"
    status: str = ""


class StreamAdapter:
    """协议适配器基类：封装 OpenAI / Anthropic / Google 的协议差异。

    子类职责（均为同步纯计算，无 IO）：
    - build：构造 (url, headers, body)
    - initial_events：流首前置事件（如 tool_choice 降级 warning 事件）
    - parse_chunk：解析一行 SSE data，返回要发给前端的事件列表并更新累积状态
    - finish_events：上游流结束后的汇总事件（如拼接完整的 tool_calls）
    - done_extras：done 事件的协议专属附加字段（如 OpenAI 的 finish_reason）
    - result：保存/计费所需的累积结果
    """

    # 异常日志标签（"OpenAI"/"Anthropic"/"Google"），决定 logger.exception 文案
    label: str = "LLM"
    # OpenAI 协议以 data: [DONE] 哨兵行终止；Anthropic/Google 流无此哨兵
    stop_on_done: bool = False

    def build(self) -> tuple[str, dict, str]:
        """返回 (url, headers, body_json_str)。"""
        raise NotImplementedError

    def initial_events(self) -> list[dict]:
        """流首前置事件（conversation_id 事件之后发送）。"""
        return []

    def parse_chunk(self, data: str) -> list[dict]:
        """解析一行 SSE data 载荷，返回要透传给前端的事件列表。"""
        raise NotImplementedError

    def finish_events(self) -> list[dict]:
        """上游流结束后、保存计费前的汇总事件。"""
        return []

    def done_extras(self) -> dict:
        """done 事件的协议专属附加字段（插在 usage 之后、credits 之前）。"""
        return {}

    def result(self) -> StreamResult:
        """返回保存 AI 回复与计费所需的累积结果。"""
        raise NotImplementedError

    def full_content_so_far(self) -> str:
        """P1.4：中止时已累积的正文（子类从流解析状态返回；基类默认空串=不保存）。"""
        return ""

    def result_with_status(self, status: str) -> StreamResult:
        """P0-3 持久化（2026-11-01 升级 P1.4）：中止时的保存用结果，携带 status。

        旧版（P1.4）status 只到 save_result 闭包为止——chat.py 的
        _save_assistant_and_charge 无 status 参数，metadata 里没有 aborted 标记，
        历史加载后"中止残篇"与"完整回复"无法区分（P0-3 验收要求补齐）。
        现把 status 编入 StreamResult 本体，保存路径统一读取。"""
        r = self.result()
        return r._replace(status=status)


def _sse(event: dict) -> str:
    """统一 SSE 事件序列化：与原三份实现逐字一致的 `data: ...\\n\\n` 格式。"""
    return f"data: {json.dumps(event)}\n\n"


async def stream_chat(
    adapter: StreamAdapter,
    *,
    conv_id: int | None,
    model_id: int | None,
    key_entry: KeyEntry | None,
    save_result: Callable[[StreamResult], Awaitable[tuple[int, int | None, bool]]],
    log: logging.Logger,
) -> AsyncGenerator[bytes, None]:
    """统一的 LLM 流式执行壳。

    参数 save_result：由调用方注入的保存+计费回调（闭包捕获 conv_id/save/user/
    config/payload），返回 (credits_consumed, new_balance, charge_failed)——
    壳不感知持久化细节，避免 service 层反向依赖 api 层。
    参数 log：调用方模块的 logger，异常堆栈日志的记录器名与收敛前保持一致。
    """
    url, headers, body = adapter.build()

    # 发送对话 ID（前端需要用来更新当前对话）
    if conv_id:
        yield f"data: {json.dumps({'conversation_id': conv_id})}\n\n"
    for event in adapter.initial_events():
        yield _sse(event)

    # 前端断连时 StreamingResponse 会取消 async generator，触发 asyncio.CancelledError；
    # 显式捕获并重新抛出，在 finally 中主动关闭上游 httpx 客户端，
    # 中止尚未完成的 LLM 请求，避免继续消耗 token 额度。
    _stream_ok = False
    try:
        # 复用模块级 httpx 连接池（按 origin 分组），降低 TLS 握手开销
        client = await _get_httpx_client(url)
        async with client.stream("POST", url, headers=headers, content=body) as resp:
            if resp.status_code != 200:
                error_text = await resp.aread()
                error_msg = error_text.decode("utf-8", errors="replace")
                # 脱敏：对外只暴露 status_code 和简短提示，详细错误记入日志
                log.error("上游 LLM 返回非 200: status=%s body=%s", resp.status_code, error_msg)
                # 4xx（key 失效/额度耗尽）触发熔断计数；5xx（供应商问题）不熔断
                if model_id is not None and key_entry is not None:
                    await keypool.report_failure(model_id, key_entry, circuit=(400 <= resp.status_code < 500))
                yield f"data: {json.dumps({'error': f'请求失败 {resp.status_code}，请稍后重试'})}\n\n"
                return

            async for line in resp.aiter_lines():
                if not line.startswith("data: "):
                    continue
                data = line[6:]
                if adapter.stop_on_done and data.strip() == "[DONE]":
                    break
                try:
                    events = adapter.parse_chunk(data)
                except json.JSONDecodeError:
                    continue
                for event in events:
                    yield _sse(event)

        for event in adapter.finish_events():
            yield _sse(event)

        # 保存 AI 回复 + 计费扣费（使用独立异步 session，不依赖请求级 db）
        stream_result = adapter.result()
        credits_consumed, new_balance, charge_failed = await save_result(stream_result)

        # 流结束标记（包含最新积分余额，前端实时更新）
        done_data: dict = {'done': True}
        # 对标 Trae chat_turn.token_usage：回传真实 usage 供前端预算追踪（估算仅回退）
        # 20261102 A2：透传 cached_tokens——此前计费已按 0.1× 折算（_charge_after_stream）
        # 但前端拿不到命中数，无法显示缓存命中率/归因节省（断点修复）
        done_data['usage'] = {
            'prompt_tokens': stream_result.usage_input,
            'completion_tokens': stream_result.usage_output,
            'cached_tokens': stream_result.usage_cached,
        }
        # 协议专属附加字段（OpenAI 的 finish_reason：前端据此检测 max_tokens 截断）
        done_data.update(adapter.done_extras())
        if new_balance is not None:
            done_data['credits'] = new_balance
            done_data['credits_consumed'] = credits_consumed
        # P1 修复（2026-09）扣费失败上报：done 事件透传 credits_warning，
        # 提醒用户本次对话积分未成功扣除，请刷新查看余额（避免静默失败）
        if charge_failed:
            done_data['credits_warning'] = "本次对话积分扣除失败，请刷新查看余额"
        # C2（20261102）：余额低位提醒——任务级 token 预算线已退役（唯一硬边界=
        # 扣费失败终止），余额 <50 时非阻塞提醒一次（复用 credits_warning 消息链路，
        # 不终止任务，对齐 WorkBuddy"决定权在用户"口径）
        elif new_balance is not None and 0 < new_balance < 50:
            done_data['credits_warning'] = f"余额剩余 {new_balance} 积分，即将耗尽——任务将继续运行，请及时充值"
        yield f"data: {json.dumps(done_data)}\n\n"
        _stream_ok = True

    except asyncio.CancelledError:
        # P1.4 修复（对标 Claude Code /rewind 不丢已产出内容）：前端点停止/断连时，
        # 此前直接 raise 不保存——用户已看到 AI 生成了几千字，重开对话后该轮回复
        # 在后端为空（"问题在、回答无"的根因）。现中止时若已有实质内容，做一次
        # 尽力保存（save_result 内部自带异常兜底不会反向抛出），再向上终止响应。
        # 上游流由 client.stream 的 async with 自动关闭，足以中止尚未完成的 LLM 请求。
        if not _stream_ok and adapter.full_content_so_far().strip():
            try:
                await save_result(adapter.result_with_status("interrupted"))
            except Exception:
                # 尽力保存失败不阻断取消路径——宁可丢这一轮也不让取消流程异常
                log.warning("中止时保存部分回复失败（已忽略）")
        raise
    except httpx.ConnectError:
        yield f"data: {json.dumps({'error': '无法连接到 API 服务，请检查 base_url 配置'})}\n\n"
    except Exception:
        # 异常细节脱敏：前端只返回通用提示，详细堆栈记入日志
        log.exception("%s 流式对话异常", adapter.label)
        yield f"data: {json.dumps({'error': '服务暂时不可用，请稍后重试'})}\n\n"
    finally:
        # httpx 客户端为模块级连接池复用，不在单次请求结束时 aclose，
        # 由模块退出时统一清理；上游流通过 client.stream 的 async with 自动关闭
        # Key 池回收：成功 report_success（清零 fail_count），异常/断连仅 release
        if model_id is not None and key_entry is not None:
            if _stream_ok:
                await keypool.report_success(model_id, key_entry)
            await keypool.release(model_id, key_entry)
