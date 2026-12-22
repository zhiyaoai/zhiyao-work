"""AI 对话转发与对话历史管理接口。

前端所有 LLM 请求通过此接口转发，彻底解决浏览器 CORS/CSRF 限制。
同时自动保存对话历史。
全异步实现：AsyncSession + httpx.AsyncClient，适配高并发流式场景。
"""

import asyncio
import json
import logging
import re
from collections.abc import AsyncGenerator
from datetime import datetime
from uuid import uuid4

import httpx  # noqa: F401 —— 保留模块级导出兼容潜在的外部引用（本模块内已无直接使用）
from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from sqlalchemy import delete, func, select, update as sa_update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.api.deps import get_current_user
from app.core.credits import calc_credits, calc_credits_from_float, consume_credits, has_enough_credits, try_fulfill_invite_reward_on_purchase
from app.database import get_async_db
from app.models.conversation import Conversation, Message
from app.models.mode_config import ModeConfig
from app.models.model_config import ModelConfig
from app.models.user import User
from app.services.http_shared import BROWSER_UA, _extract_origin, _get_httpx_client
from app.services.keypool import keypool, KeyEntry
from app.services.llm_stream import StreamAdapter, StreamResult, stream_chat
from app.schemas.conversation import (
    ChatMessage,
    ChatStreamRequest,
    CodeCompletionRequest,
    ConversationDetail,
    ConversationOut,
    CreateConversationRequest,
    MessageOut,
    SwitchBranchRequest,
    UpdateConversationRequest,
)
from app.utils.response import success

# 模块级日志器：流式异常脱敏时记录详细堆栈
logger = logging.getLogger(__name__)

router = APIRouter(prefix="/chat", tags=["客户端-AI对话"])

# P2-3: SSE 心跳间隔（秒）。在等待 LLM 首 token 期间发送注释行保持连接
KEEPALIVE_INTERVAL = 15

# P2-11 依赖倒置：BROWSER_UA / _extract_origin / _get_httpx_client（含连接池与锁）
# 已搬到 app/services/http_shared.py（service 层不再反向依赖 api 层），
# 上方 import 保持本模块原符号名可用，存量引用零改动。


# tiktoken 编码器实例（模块级缓存，懒加载）
# 中文约 1.5 字符/token，英文约 4 字符/token，原 len//3 估算误差 2-3 倍
_tiktoken_encoder = None
# P1-3：按模型映射的 encoding 缓存（o200k 家族 vs cl100k），key = encoding 名
_tiktoken_model_encoders: dict[str, object] = {}


def _pick_encoding_name(model_name: str | None) -> str:
    """P1-3（2026-11-01）：按模型名选择 tiktoken encoding。

    与客户端 lib/llm/index.ts getEncoderForModel 保持同一映射：
    gpt-4o/o 系/gpt-5/claude → o200k_base（claude 近似，官方未公开 BPE）；
    其余（deepseek/glm/qwen 等）→ cl100k_base。
    """
    if model_name and re.search(r"o200k|gpt-4o|gpt-4\.1|^o[134]|gpt-5|claude", model_name, re.IGNORECASE):
        return "o200k_base"
    return "cl100k_base"


def _get_model_encoder(encoding_name: str):
    """P1-3：获取（并缓存）指定 encoding 的 tiktoken 编码器。"""
    if encoding_name in _tiktoken_model_encoders:
        return _tiktoken_model_encoders[encoding_name]
    try:
        import tiktoken
        enc = tiktoken.get_encoding(encoding_name)
    except ImportError:
        enc = None
    except Exception:
        # 未知 encoding 名等异常：回退 cl100k 再试一次；再失败则 None（走 len//3）
        try:
            import tiktoken
            enc = tiktoken.get_encoding("cl100k_base")
        except Exception:
            enc = None
    _tiktoken_model_encoders[encoding_name] = enc
    return enc


def _estimate_tokens(text: str, model_name: str | None = None) -> int:
    """估算文本的 token 数。

    P1-3（2026-11-01）：按模型映射 encoding（o200k/cl100k，同客户端映射），
    与前端 estimateTokens 口径一致——预检/扣费估算误差从 2-3 倍收敛到 <5%。
    tiktoken 未安装时回退到 len(text)//3 粗略估算。
    """
    global _tiktoken_encoder
    if not text:
        return 0
    enc = _get_model_encoder(_pick_encoding_name(model_name))
    if enc is not None:
        return len(enc.encode(text))
    # 回退：旧单例 encoder（兼容曾经的模块级缓存）
    if _tiktoken_encoder is None:
        try:
            import tiktoken
            _tiktoken_encoder = tiktoken.get_encoding("cl100k_base")
        except ImportError:
            _tiktoken_encoder = False
    if _tiktoken_encoder:
        return len(_tiktoken_encoder.encode(text))
    # 回退：粗略估算（中文约 1.5 字符/token，英文约 4 字符/token，取折中）
    return max(1, len(text) // 3)


# w3-3 多模态：单张图片的输入 token 估算（vision tile 的简化常量）。
# 各家 API 对图片计费规则不同（OpenAI 按 tile、Anthropic 按 w*h），
# 统一按 800 估算——目的只是让积分预检/流后扣费对图片有感知，不做精确计费
_IMAGE_TOKENS_EACH = 800


def _split_data_url(data_url: str) -> tuple[str, str]:
    """w3-3 多模态：把 dataUrl 拆为 (mime, base64_data)。

    Anthropic/Google 协议不接受 dataUrl，需要拆开填 source/inline_data。
    非法输入（无 data: 前缀）按 image/jpeg 兜底，让上游 API 报错而非后端崩溃。
    """
    if data_url.startswith("data:") and "," in data_url:
        header, _, data = data_url.partition(",")
        mime = header[5:].split(";", 1)[0] or "image/jpeg"
        return mime, data
    return "image/jpeg", data_url


def _extract_cached_tokens(usage: dict) -> int:
    """缓存命中 token 数——三协议字段映射（规范层，见 PRD 20261102 §3.A1）。

    - OpenAI / GLM / 多数 OpenAI 兼容网关：usage.prompt_tokens_details.cached_tokens
    - DeepSeek 官方：usage.prompt_cache_hit_tokens（专有字段）
    - Anthropic：usage.cache_read_input_tokens
    - 部分中转网关的简化字段：usage.cache_hit_tokens
    - 全缺失 = 0（网关不透传，链路降级为无缓存，计费不折算——行为与旧版一致）
    """
    if not isinstance(usage, dict):
        return 0
    details = usage.get("prompt_tokens_details") or {}
    candidates = (
        usage.get("cache_read_input_tokens"),        # Anthropic
        details.get("cached_tokens") if isinstance(details, dict) else None,  # OpenAI/GLM
        usage.get("prompt_cache_hit_tokens"),        # DeepSeek 官方
        usage.get("cache_hit_tokens"),               # 部分中转网关的简化字段
    )
    for v in candidates:
        if isinstance(v, (int, float)) and v > 0:
            return int(v)
    return 0


async def _charge_after_stream(
    user: User,
    config: ModelConfig,
    conv_id: int | None,
    payload: ChatStreamRequest,
    full_content: str,
    input_tokens: int = 0,
    output_tokens: int = 0,
    usage_cached: int = 0,
) -> tuple[int, int | None, bool]:
    """流式结束后扣费（异步）。

    如果 LLM 返回了 usage，使用真实值；否则用估算。
    扣费失败不阻塞流程，只记录日志。

    使用独立的异步 db session，避免 async generator 上下文中
    请求级 session 的对象过期/懒加载问题导致 UPDATE 不生效。

    P12.3 缓存折算：网关粘性路由（conversation_id）与 Anthropic
    cache_control 使上游 prompt cache 命中，命中部分按 0.1 折算等效
    成本再计费（对齐 DeepSeek cache hit 定价口径），避免用户为命中
    付全价。usage_cached=0（网关无缓存信息）时与旧行为完全一致。

    Returns:
        (消耗积分, 新余额, 扣费是否失败)。无需扣费时返回 (0, None, False)；
        扣费失败时返回 (0, None, True)，调用方据此在 done 事件中带上
        credits_warning 提醒用户（P1 修复 2026-09）。
    """
    # 估算输入 token（如果 LLM 没返回 usage）
    # P1-3：按模型映射 encoding（与前端 estimateTokens 同一口径）
    model_name = config.model_name if config else None
    if input_tokens == 0:
        for m in payload.messages:
            input_tokens += _estimate_tokens(m.content or "", model_name)
            if hasattr(m, "tool_calls") and m.tool_calls:
                for tc in m.tool_calls:
                    input_tokens += _estimate_tokens(getattr(tc.function.arguments, "value", "") if hasattr(tc.function.arguments, "value") else str(tc.function.arguments), model_name)

    if output_tokens == 0:
        output_tokens = _estimate_tokens(full_content, model_name)

    # 计算消耗积分
    # 倍率 None 回退 1.0；显式 0.0 = 免费模型（自定义模型直连）——不可用 or 1.0（0.0 是 falsy 会回退成 1.0）
    multiplier = float(config.credit_multiplier) if config.credit_multiplier is not None else 1.0
    # P12.3 缓存折算：命中部分按 0.1 折算等效成本（对齐 DeepSeek cache hit 定价口径）。
    # cached 不超过 input（上游异常数据防御性钳制），估算路径（input=0 估算值）无缓存信息
    # usage_cached 自然为 0，行为与旧版一致。
    cached = min(max(usage_cached, 0), input_tokens)
    billable_input = (input_tokens - cached) + cached * 0.1
    credits = calc_credits_from_float(billable_input, output_tokens, multiplier)

    if credits <= 0:
        return 0, None, False

    # 使用独立的异步 session 扣费，避免 async 上下文中请求级 session 的状态问题
    from app.database import AsyncSessionLocal

    async with AsyncSessionLocal() as charge_db:
        try:
            # 在独立 session 中重新查询 user，确保对象状态正确
            charge_user = await charge_db.get(User, user.id)
            if not charge_user:
                return 0, None, False

            charge_log = await consume_credits(
                db=charge_db,
                user=charge_user,
                credits=credits,
                source="chat",
                model_name=config.name,
                conversation_id=conv_id,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                detail={
                    "model_id": config.id,
                    "multiplier": multiplier,
                    # P12.3：缓存命中审计字段（0=无缓存信息/未命中）
                    "cached_tokens": cached,
                },
            )
            if charge_log is None:
                # 扣费未发生（credits<=0 已在上游挡掉，此处为用户不存在等异常路径）：
                # 必须返回 (0, None)——旧实现无视失败仍返回 (credits, 余额)，
                # done 消息虚报 credits_consumed 但余额实际未变，误导前端与审计
                return 0, None, False
            new_balance = charge_user.credits
            # 扣费成功后，尝试触发"邀请+消费"模式的邀请奖励
            await try_fulfill_invite_reward_on_purchase(db=charge_db, user=charge_user)
            # 同步更新请求级 session 中的 user 对象，供后续读取
            user.credits = new_balance
            return credits, new_balance, False
        except Exception as e:
            # 扣费失败不影响对话，但记录错误日志便于排查
            # P1 修复（2026-09）：除日志外向上返回 charge_failed=True，
            # 由调用方在 done 事件中透传 credits_warning 提醒用户刷新查看余额
            import logging
            logging.getLogger(__name__).error(
                "扣费失败: %s (user_id=%s, conversation_id=%s)", e, user.id, conv_id,
                exc_info=True,
            )
            return 0, None, True


async def _merge_with_keepalive(
    primary: AsyncGenerator[str, None],
) -> AsyncGenerator[str, None]:
    """P2-3: 合并主数据流和心跳流。

    在 LLM 思考期间（未产生 token 时），定期发送 SSE 注释行（: keepalive\\n\\n），
    防止 nginx/代理/浏览器因长时间无数据而断开连接。
    SSE 注释行以冒号开头，前端 EventSource 解析器会自动忽略。
    """
    import asyncio as _asyncio

    queue: _asyncio.Queue = _asyncio.Queue()
    SENTINEL = object()

    async def producer() -> None:
        try:
            async for chunk in primary:
                await queue.put(chunk)
        except Exception as e:
            await queue.put(e)
        finally:
            await queue.put(SENTINEL)

    producer_task = _asyncio.ensure_future(producer())

    try:
        while True:
            try:
                item = await _asyncio.wait_for(queue.get(), timeout=KEEPALIVE_INTERVAL)
            except _asyncio.TimeoutError:
                # 超时无数据，发送心跳注释行（字符串类型，与其他 yield 一致）
                yield ": keepalive\n\n"
                continue

            if item is SENTINEL:
                break
            if isinstance(item, Exception):
                # 把异常重新抛出给外层 try/except 处理
                raise item
            yield item
    finally:
        producer_task.cancel()
        try:
            await producer_task
        except _asyncio.CancelledError:
            pass


# ============ 对话历史 CRUD ============


async def _save_assistant_and_charge(
    conv_id: int | None,
    full_content: str,
    save: bool,
    user: User | None,
    config: ModelConfig | None,
    payload: ChatStreamRequest,
    usage_input: int,
    usage_output: int,
    thinking: str = "",
    tool_calls: list | None = None,
    usage_cached: int = 0,
    status: str = "",
    parent_id: int | None = None,
) -> tuple[int, int | None, bool]:
    """流式结束后保存 AI 回复并扣费（使用独立异步 session）。

    StreamingResponse 的 async generator 在请求级 session 关闭后才执行，
    因此保存与扣费必须使用独立的 AsyncSessionLocal，不能依赖请求级 db。

    Args:
        thinking: AI 思考过程（reasoning_content），保存到 metadata
        tool_calls: 原生 FC 工具调用列表，保存到 metadata
        usage_cached: P12.3 缓存命中输入 token 数（计费折算用）
        status: P0-3 流结束状态。"interrupted"=前端中止/断连的尽力保存，
            写入 metadata.aborted=true（历史加载可区分完整回复与中止残篇）
        parent_id: P1-4 消息树——本条 assistant 的父消息 ID（user 链尾）。
            None=链尾断（不应出现，防孤儿兜底写 NULL）

    Returns:
        (消耗积分, 新余额, 扣费是否失败)。无需扣费时返回 (0, None, False)；
        扣费失败时返回 (0, None, True)——P1 修复（2026-09）：调用方在
        done 事件中带上 credits_warning 字段提醒用户刷新查看余额。
    """
    # 计费扣费先行（独立 session，内部自管理）——P0-3：顺序反转。
    # 旧顺序（保存→扣费）下 credits_consumed 在保存发生之后才产生，
    # metadata["credits_consumed"] 永远无值可写（字段有 schema 无赋值的根因）。
    credits_consumed = 0
    new_balance: int | None = None
    charge_failed = False
    if user and config:
        # P1 修复（2026-09）：三元组解包，扣费失败标志透传给 done 事件
        credits_consumed, new_balance, charge_failed = await _charge_after_stream(
            user, config, conv_id, payload, full_content, usage_input, usage_output,
            usage_cached=usage_cached,
        )

    from app.database import AsyncSessionLocal

    async with AsyncSessionLocal() as save_db:
        # P1-4：parent 兜底回查——ReAct 后续轮（skip_user_save=True）闭包拿不到
        # 本轮 user id；从 conversation.active_leaf_id 回溯最近一条 user/assistant
        # 作为父节点（普通链：user→assistant→tool 链尾即挂载点，语义正确）
        if parent_id is None and conv_id:
            try:
                conv_row = await save_db.get(Conversation, conv_id)
                leaf = conv_row.active_leaf_id if conv_row else None
                if leaf:
                    parent_id = leaf
            except Exception:
                parent_id = None

        # 保存 AI 回复（仅在 save=True 时）
        # P0-3 修复：条件从 full_content 放宽为 (full_content or tool_calls)——
        # FC 模式下模型"纯工具调用轮"（content 为空、只有 tool_calls）此前整轮
        # 不入库，历史里工具调用发起方（assistant + fcToolCalls）与结果（tool）
        # 双双丢失。中止残篇同理（partial 非空即可存）。
        if save and conv_id and (full_content or tool_calls):
            # 构建 metadata：存储 thinking、tool_calls、credits_consumed
            # 加载历史时前端可恢复思考过程和工具调用展示
            # 注意：仅在有实际内容时设置 metadata_，避免 SQLAlchemy JSON 类型
            # 将 Python None 序列化为字符串 'null'（应存储 SQL NULL）
            msg_kwargs: dict = {
                "conversation_id": conv_id,
                "role": "assistant",
                "content": full_content,
            }
            # P0-3：metadata 统一构建（credits_consumed / aborted 与 thinking/tool_calls
            # 同槽位——任一存在才写 metadata_，保持 SQL NULL 语义）
            msg_metadata: dict = {}
            if thinking:
                msg_metadata["thinking"] = thinking
            if tool_calls:
                msg_metadata["fcToolCalls"] = tool_calls
            # credits_consumed 落库（0 不写——免费模型/无扣费场景与旧行为一致）
            if credits_consumed > 0:
                msg_metadata["creditsConsumed"] = credits_consumed
            # 中止标记：前端历史加载时渲染"已中止"样式而非误当完整回复
            if status == "interrupted":
                msg_metadata["aborted"] = True
            if msg_metadata:
                msg_kwargs["metadata_"] = msg_metadata
            # P1-4 消息树：assistant 挂到本轮 user 消息（parent_id）之下
            if parent_id:
                msg_kwargs["parent_id"] = parent_id

            save_db.add(Message(**msg_kwargs))
            # P0-3 工具轮入库：本轮 role=tool 结果（ReAct 循环执行完工具后回传的
            # 尾部 tool 块）作为独立 Message 落库。判重天然正确——客户端每轮
            # 请求携带完整历史，尾部新增块 = 本轮刚执行的结果；上一轮的 tool 块
            # 在上一轮请求时已入库。截断 4000 字符/条防大结果爆库（全文已进
            # conversation.context 与客户端上下文，历史展示只需摘要）。
            # P1-4：工具块沿链串联——assistant 刚入库拿到新 id（flush 后），
            # tool 块依次挂 assistant → tool → tool…（同轮多工具为链式兄弟排列，
            # 沿链回溯顺序与线性时间线一致）
            await save_db.flush()  # 取得 assistant 的自增 id
            new_assistant_id: int | None = None
            # 从 session identity map 取刚插入的 Message 对象（含自增 id）
            for inst in save_db.new:
                if isinstance(inst, Message) and inst.role == "assistant" and inst.conversation_id == conv_id:
                    new_assistant_id = inst.id
                    break
            _persist_tail_tool_messages(save_db, conv_id, payload.messages, parent_id=new_assistant_id)
            # P1-4：链尾指针推进——本轮所有新消息（assistant+tool）落完后，
            # 把会话 active_leaf_id 更新为最后的 tool 块或 assistant
            leaf_id = new_assistant_id
            for inst in save_db.new:
                if isinstance(inst, Message) and inst.conversation_id == conv_id and inst.id is not None:
                    if leaf_id is None or inst.id > leaf_id:
                        leaf_id = inst.id
            if leaf_id:
                await save_db.execute(
                    sa_update(Conversation).where(Conversation.id == conv_id).values(active_leaf_id=leaf_id)
                )
            await save_db.commit()

    return credits_consumed, new_balance, charge_failed


# P0-3 工具轮入库：单条 tool 结果的截断上限（字符）
_TOOL_RESULT_PERSIST_LIMIT = 4000


def _persist_tail_tool_messages(save_db, conv_id: int, messages: list, parent_id: int | None = None) -> int:
    """P0-3 持久化（2026-11-01）：把本轮新增的 role=tool 消息块落库。

    定位"本轮新增"：ReAct 循环中客户端每轮全量重发 messages，尾部连续的
    tool 块（最后一条非 tool 消息之后的所有 tool 消息）即本轮刚执行、
    待回传给模型的工具结果——上一轮的 tool 块已在上轮请求时入库。

    存储形态：Message(role='tool')，metadata 存
    {tool_call_id, tool_name, success}；content 截断到 4000 字符（防大结果
    爆库——read_file 全文等大结果同时进 conversation.context，历史只需摘要）。
    判重兜底：请求内相同 tool_call_id 只落一条。

    P1-4 消息树：工具块沿链串联——第一条 tool 挂到本轮 assistant
    （parent_id），后续 tool 块依次挂前一条（链式），沿链回溯顺序与
    线性时间线一致；parent_id=None（中止残篇无 assistant 落库）时挂 NULL。

    Returns:
        落库条数（0=本轮无工具结果或 conv_id 无效）。
    """
    if not conv_id:
        return 0
    # 尾部 tool 块定位：从消息列表末尾向前找连续的 role=tool
    tail_start = len(messages)
    for i in range(len(messages) - 1, -1, -1):
        if getattr(messages[i], "role", None) == "tool":
            tail_start = i
        else:
            break
    if tail_start >= len(messages):
        return 0

    seen_ids: set[str] = set()
    count = 0
    prev_id = parent_id  # P1-4：链式串联游标
    for m in messages[tail_start:]:
        tcid = m.tool_call_id or ""
        # 无 tool_call_id 的孤立结果不入库（FC 协议下无法关联 assistant 的调用）
        if not tcid or tcid in seen_ids:
            continue
        seen_ids.add(tcid)
        content = (m.content or "").strip()
        if not content:
            continue
        truncated = content[:_TOOL_RESULT_PERSIST_LIMIT] + (
            f"\n…(已截断，原文 {len(content)} 字符)" if len(content) > _TOOL_RESULT_PERSIST_LIMIT else ""
        )
        msg = Message(
            conversation_id=conv_id,
            role="tool",
            content=truncated,
            metadata_={
                "tool_call_id": tcid,
                "tool_name": m.name or "",
                # 从结果 JSON 提取 success 标志（客户端 formatToolResultsForFC 输出）
                "success": _tool_result_success(content),
            },
        )
        if prev_id:
            msg.parent_id = prev_id
        save_db.add(msg)
        # flush 取自增 id 供下一条串联
        save_db.flush()
        prev_id = msg.id
        count += 1
    return count


def _tool_result_success(content: str) -> bool:
    """从工具结果文本尽力提取 success 字段（前端格式 JSON 头部），失败默认 True。"""
    try:
        obj = json.loads(content)
        if isinstance(obj, dict) and "success" in obj:
            return bool(obj["success"])
    except (json.JSONDecodeError, ValueError):
        pass
    return True


@router.post("/conversations", summary="创建对话")
async def create_conversation(
    payload: CreateConversationRequest,
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """创建新的对话。"""
    conv = Conversation(
        user_id=user.id,
        title=payload.title,
        model_name=payload.model_name,
        mode=payload.mode or "code",
    )
    db.add(conv)
    await db.commit()
    await db.refresh(conv)
    return success(ConversationOut.model_validate(conv).model_dump(mode="json"), message="创建成功")


@router.get("/conversations", summary="对话列表")
async def list_conversations(
    mode: str | None = None,
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """获取当前用户的对话列表，支持按模式过滤（对标 Trae Work 模式隔离）。"""
    # N+1 修复：用相关子查询计算每个对话的消息数，避免 selectinload 加载全部消息。
    # 原实现仅为算 message_count 却把所有消息内容拉进内存，对话多时内存与延迟急剧增长。
    msg_count_sq = (
        select(func.count(Message.id))
        .where(Message.conversation_id == Conversation.id)
        .correlate(Conversation)
        .scalar_subquery()
    )
    stmt = (
        select(Conversation, msg_count_sq.label("message_count"))
        .where(Conversation.user_id == user.id)
    )
    # SQL 层按 mode 过滤（mode 列已通过 _migrate_add_columns 添加）
    if mode:
        stmt = stmt.where(Conversation.mode == mode)
    result = await db.execute(stmt.order_by(Conversation.updated_at.desc()))
    rows = result.all()

    result_list = []
    for conv, msg_count in rows:
        item = ConversationOut.model_validate(conv).model_dump(mode="json")
        # 子查询对无消息的对话返回 NULL，统一兜底为 0
        item["message_count"] = msg_count or 0
        result_list.append(item)
    return success(result_list)


@router.get("/conversations/{conv_id}", summary="对话详情（含消息）")
async def get_conversation(
    conv_id: int,
    limit: int = 100,
    offset: int = 0,
    before_id: int | None = None,
    tail: int | None = None,
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """获取对话详情，包含消息（分页加载，避免长对话 OOM）。

    P0-3 游标分页（2026-11-01，对标 ChatGPT/Chatbot UI 的尾部优先加载）：
    - 旧行为（limit/offset，头部优先）保留不动——长会话打开要拉全量才能看到
      最新消息，300+ 消息时首屏秒级白屏；
    - tail=N：返回最近 N 条（id 倒序查询后正序返回）——首屏快开；
    - before_id=X：返回 id < X 的最近 N 条（向上滚动补拉历史）；
    - 响应新增 has_more：id 正序最早一条之前还有更早消息时为 True，
      前端据此决定是否继续触发补拉。

    P1-4 消息树（2026-11-01）：激活分支模式。有 active_leaf_id 的会话沿
    parent 链回溯（叶子→根）后正序返回——只返回当前分支的消息，旧分支
    （regenerate/edit 前的历史）不出现在时间线。每条消息带 sibling_count
    （同父兄弟数，含自身），>1 时前端渲染 ‹k/n› 切换器。回溯上限 500
    （防脏数据成环 OOM）；无 active_leaf_id 的存量会话退回旧行为（全量）。

    Args:
        limit: 返回消息数上限（默认 100，最大 500；head 模式）
        offset: 消息偏移量（head 模式，从第 offset 条开始）
        before_id: 游标——返回 id 严格小于该值的消息（tail 模式）
        tail: 尾部优先：返回最近 N 条（1-500；与 limit 互斥，优先于 offset）
    """
    conv = await db.get(Conversation, conv_id)
    if not conv or conv.user_id != user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="对话不存在")

    messages: list[Message] = []
    has_more = False
    if tail is not None or before_id is not None:
        # 尾部优先模式（P0-3）：游标分页
        page_size = min(max(1, tail if tail is not None else limit), 500)
        stmt = (
            select(Message)
            .where(Message.conversation_id == conv_id)
        )
        if before_id is not None:
            stmt = stmt.where(Message.id < before_id)
        msg_result = await db.execute(
            stmt.order_by(Message.id.desc()).limit(page_size)
        )
        messages = list(msg_result.scalars().all())
        messages.reverse()  # 返回正序（时间线一致）
        # has_more：本页最早一条之前还有更早的消息
        if messages:
            earliest_id = messages[0].id
            older_result = await db.execute(
                select(func.count(Message.id)).where(
                    Message.conversation_id == conv_id,
                    Message.id < earliest_id,
                )
            )
            has_more = (older_result.scalar() or 0) > 0
    elif conv.active_leaf_id:
        # P1-4 激活分支模式：从叶子沿 parent 链回溯（上限 500 防环/防脏数据）
        leaf = await db.get(Message, conv.active_leaf_id)
        seen_ids: set[int] = set()
        while leaf is not None and leaf.id not in seen_ids and len(messages) < 500:
            seen_ids.add(leaf.id)
            messages.append(leaf)
            leaf = await db.get(Message, leaf.parent_id) if leaf.parent_id else None
        messages.reverse()  # 根→叶正序
    else:
        # 头部模式（旧行为零变更；无 active_leaf 的存量会话也走此路径）
        limit = min(max(1, limit), 500)
        offset = max(0, offset)
        msg_result = await db.execute(
            select(Message)
            .where(Message.conversation_id == conv_id)
            .order_by(Message.id.asc())
            .limit(limit)
            .offset(offset)
        )
        messages = list(msg_result.scalars().all())
        has_more = False
        if messages:
            latest_id = messages[-1].id
            newer_result = await db.execute(
                select(func.count(Message.id)).where(
                    Message.conversation_id == conv_id,
                    Message.id > latest_id,
                )
            )
            has_more = (newer_result.scalar() or 0) > 0

    # P1-4：sibling_count/index 批量计算——按 parent_id 拉全部兄弟 id，
    # 一次查询同时算 count 与 1-based 序号（‹k/n› 切换器数据源）
    sibling_map: dict[int, int] = {}
    sibling_index_map: dict[int, int] = {}
    parent_ids = {m.parent_id for m in messages if m.parent_id}
    if parent_ids:
        sib_result = await db.execute(
            select(Message.parent_id, Message.id)
            .where(
                Message.conversation_id == conv_id,
                Message.parent_id.in_(parent_ids),
            )
            .order_by(Message.id.asc())
        )
        groups: dict[int, list[int]] = {}
        for pid, mid in sib_result.all():
            groups.setdefault(pid, []).append(mid)
        for pid, ids in groups.items():
            sibling_map[pid] = len(ids)
            for i, mid in enumerate(ids, start=1):
                sibling_index_map[mid] = i

    # 不能直接 ConversationDetail.model_validate(conv)：
    # ConversationDetail 含 messages 字段，from_attributes 会触发 conv.messages
    # 这个 lazy relationship 的隐式 IO，在 async session 下抛 MissingGreenlet → 500。
    # 改用 ConversationOut（不含 messages）跑基础字段，再手动补 messages/context/message_count。
    detail = ConversationOut.model_validate(conv).model_dump(mode="json")
    detail["message_count"] = len(messages)
    detail["context"] = conv.context
    msg_outs: list[dict] = []
    for m in messages:
        out = MessageOut.model_validate(m).model_dump(mode="json", by_alias=True)
        out["sibling_count"] = sibling_map.get(m.parent_id, 1) if m.parent_id else 1
        out["sibling_index"] = sibling_index_map.get(m.id, 1)
        msg_outs.append(out)
    detail["messages"] = msg_outs
    # P0-3：游标分页元数据（head 模式也带上——offset 翻页时可据此判断拉全）
    detail["has_more"] = has_more
    return success(detail)


@router.patch("/conversations/{conv_id}", summary="更新对话标题")
async def update_conversation(
    conv_id: int,
    payload: UpdateConversationRequest,
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """更新对话标题。"""
    conv = await db.get(Conversation, conv_id)
    if not conv or conv.user_id != user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="对话不存在")
    if payload.title is not None:
        conv.title = payload.title
    await db.commit()
    await db.refresh(conv)
    return success(ConversationOut.model_validate(conv).model_dump(mode="json"), message="更新成功")


@router.post("/conversations/{conv_id}/switch-branch", summary="切换消息分支（P1-4 消息树）")
async def switch_conversation_branch(
    conv_id: int,
    payload: SwitchBranchRequest,
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """P1-4 消息树（2026-11-01）：切换当前激活分支。

    仅更新 conversations.active_leaf_id（逻辑切换，零删除零改写）——
    旧分支的全部消息保留在库，切换回去只是换指针。前端切换后按新链
    重新拉取对话详情。

    Args:
        payload.leaf_message_id: 目标分支上的任一消息 ID（‹k/n› 切换器传选中
            分支的代表消息，通常是切换器所在位置的兄弟消息）。必须属于该会话。
            后端从该消息向下沿子树走到最深叶子（多孩子取 id 最大——最新分支），
            以真叶子设 active_leaf_id——保证切换后整条分支（含 tool 块/后续轮）可见。
    """
    conv = await db.get(Conversation, conv_id)
    if not conv or conv.user_id != user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="对话不存在")
    leaf = await db.get(Message, payload.leaf_message_id)
    if not leaf or leaf.conversation_id != conv_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="目标消息不存在或不属于该会话")
    # 沿子树向下走最深叶子（环保护：上限 1000 层）
    depth = 0
    while depth < 1000:
        child_result = await db.execute(
            select(func.max(Message.id)).where(
                Message.conversation_id == conv_id,
                Message.parent_id == leaf.id,
            )
        )
        child_id = child_result.scalar()
        if child_id is None:
            break
        leaf = await db.get(Message, child_id)
        if leaf is None:
            break
        depth += 1
    conv.active_leaf_id = leaf.id
    await db.commit()
    return success(
        {"active_leaf_id": leaf.id},
        message="已切换分支",
    )


@router.delete("/conversations/{conv_id}/messages", summary="按消息截断对话（物理删除，慎用）")
async def truncate_conversation_messages(
    conv_id: int,
    after_message_id: int,
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """P7 修复（2026-10）：删除对话中 id >= after_message_id 的所有消息。

    P1-4 变更（2026-11-01）：regenerate/edit 的常规路径已改走消息树
    （switch-branch + parent_message_id 建兄弟分支，旧分支保留）。
    本端点保留为管理性物理删除（清空会话等场景），常规分支操作不再调用。
    截断后同步修正 active_leaf_id（若它指向被删区间则回退到剩余链尾）。

    Args:
        after_message_id: 起始消息 id（含该条本身一并删除）。传 0 = 清空全部。
    """
    conv = await db.get(Conversation, conv_id)
    if not conv or conv.user_id != user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="对话不存在")
    result = await db.execute(
        delete(Message).where(
            Message.conversation_id == conv_id,
            Message.id >= after_message_id,
        )
    )
    # P1-4：链尾指针修正——active_leaf 被删时回退到剩余最大 id（空则 NULL）
    remaining = await db.execute(
        select(func.max(Message.id)).where(Message.conversation_id == conv_id)
    )
    conv.active_leaf_id = remaining.scalar()
    await db.commit()
    deleted = result.rowcount or 0
    return success({"deleted": deleted}, message=f"已截断 {deleted} 条消息")


@router.delete("/conversations/{conv_id}", summary="删除对话")
async def delete_conversation(
    conv_id: int,
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """删除对话及其所有消息。"""
    conv = await db.get(Conversation, conv_id)
    if not conv or conv.user_id != user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="对话不存在")
    await db.delete(conv)
    await db.commit()
    return success(message="删除成功")


# ============ P1 直连链路（2026-11-02 架构改造）：后端职责收敛为鉴权+计费+历史收集 ============
# 自定义模型（BYOK）已改客户端主进程直连（Key 不出本机、不经后端转发）。
# 后端为直连链路保留两个端点：
#   platform-config —— 下发注入素材（平台底色提示词/工具白名单/用户规则），客户端拼接
#   direct-report  —— 收集直连对话历史（鉴权+落库，不计费——用户自己的 Key 自己付）

@router.get("/platform-config", summary="直连链路注入素材下发")
async def get_platform_chat_config(
    project_path: str | None = None,
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """下发直连对话所需的注入素材（免计费纯配置读取，带客户端 5 分钟缓存）。

    与 chat_stream 注入链同源（同样的查询逻辑，前端拿到后在客户端拼接）：
    - system_prompt：mode_configs canvas 行的平台底色提示词
    - enabled_tools：平台工具白名单（None = 不限制；mcp__ 前缀前端独立处理）
    - rules_text：用户/项目规则（P1-8 Memory：硬性规则/用户偏好/项目规则）
    """
    mode_config = None
    mc_result = await db.execute(select(ModeConfig).where(ModeConfig.mode == "canvas"))
    mode_config = mc_result.scalar_one_or_none()
    system_prompt = ""
    enabled_tools = None
    if mode_config and mode_config.status == "active":
        system_prompt = mode_config.system_prompt or ""
        if mode_config.enabled_tools is not None:
            enabled_tools = mode_config.enabled_tools
    rules_text = await _load_rules_text(db, user.id, project_path or None)
    return success({
        "system_prompt": system_prompt,
        "enabled_tools": enabled_tools,
        "rules_text": rules_text,
    })


class DirectReportRequest(BaseModel):
    """直连对话历史上报（一轮一条：user 消息或 assistant 回复）"""
    conversation_id: int | None = None
    parent_message_id: int | None = None
    role: str  # 'user' | 'assistant'
    content: str = ""
    raw_user_content: str | None = None
    thinking: str | None = None
    tool_calls: list | None = None
    usage: dict | None = None
    finish_reason: str | None = None
    context: dict | None = None


@router.post("/direct-report", summary="直连对话历史上报（鉴权+收集，不计费）")
async def report_direct_turn(
    payload: DirectReportRequest,
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """收集直连（BYOK）对话历史：消息落库 + 会话指针维护。

    - user 消息 + conversation_id=None：创建新会话（返回 conversation_id）
    - user 消息 + conversation_id：追加（含 context 持久化——已读文件跨对话保留）
    - assistant 回复：追加 + active_leaf 指针推进
    不计费：用户自己的 Key，平台零成本；仅做历史收集（用户跨设备可恢复会话）。
    """
    if payload.role not in ("user", "assistant"):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="role 必须为 user/assistant")

    conv: Conversation | None = None
    if payload.conversation_id:
        conv = await db.get(Conversation, payload.conversation_id)
        if not conv or conv.user_id != user.id:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="对话不存在")
        if payload.context is not None:
            conv.context = payload.context
    elif payload.role == "user":
        # 首轮：创建会话（标题取原始标记版；剥离易变上下文尾注）
        title_src = payload.raw_user_content or payload.content or ""
        title = (title_src or "新对话")[:30]
        conv = Conversation(
            user_id=user.id, title=title, model_name="自定义模型（直连）",
            mode="canvas", context=payload.context,
        )
        db.add(conv)
        await db.commit()
        await db.refresh(conv)

    if conv is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="assistant 上报缺少 conversation_id")

    # 父节点解析（P1-4 消息树语义同 chat_stream）：显式锚点 > active_leaf 尾延伸
    parent_id: int | None = None
    if payload.parent_message_id is not None:
        parent_msg = await db.get(Message, payload.parent_message_id)
        if parent_msg and parent_msg.conversation_id == conv.id:
            parent_id = parent_msg.id
        else:
            parent_id = conv.active_leaf_id
    else:
        parent_id = conv.active_leaf_id

    metadata_: dict = {}
    if payload.thinking:
        metadata_["thinking"] = payload.thinking
    if payload.tool_calls:
        metadata_["tool_calls"] = payload.tool_calls
    if payload.usage:
        metadata_["usage"] = payload.usage
    if payload.finish_reason:
        metadata_["finish_reason"] = payload.finish_reason

    msg = Message(
        conversation_id=conv.id,
        role=payload.role,
        content=payload.content,
        parent_id=parent_id,
        metadata_=metadata_,
    )
    db.add(msg)
    await db.flush()
    conv.active_leaf_id = msg.id
    conv.updated_at = datetime.now()
    await db.commit()
    return success({"conversation_id": conv.id, "message_id": msg.id})


# ============ AI 对话流式转发 ============

@router.post("/stream", summary="流式 AI 对话")
async def chat_stream(
    payload: ChatStreamRequest,
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> StreamingResponse:
    """流式转发 AI 对话请求。

    1. 从数据库读取模型配置（base_url、api_key、protocol）
    2. 根据 protocol 调用对应的 LLM API
    3. 流式返回 SSE 响应
    """
    # 调试日志：确认请求到达后端及参数
    import logging
    logger = logging.getLogger(__name__)
    logger.info(f"[chat_stream] 收到请求: user_id={user.id}, mode={payload.mode}, save={payload.save}, conv_id={payload.conversation_id}, msgs={len(payload.messages)}, custom={'yes' if payload.custom_model else 'no'}")
    # 用户自定义模型直连：绕过后台模型库（不查 model_id、不进 KeyPool、不计费）。
    # 构造临时 ModelConfig 走既有 OpenAI 转发管线（协议/流式/FC 全兼容），
    # credit_multiplier=0 → 预检 required=0 放行、流后 calc_credits=0 不扣费。
    if payload.custom_model:
        cm = payload.custom_model
        if not cm.model or not cm.base_url:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="自定义模型缺少 model 或 base_url")
        config = ModelConfig(
            name="自定义模型",
            model_name=cm.model,
            provider="custom",
            protocol="openai",
            base_url=cm.base_url,
            api_key=cm.api_key or "",
            max_tokens=cm.max_tokens or 16384,
            context_window=128000,
            credit_multiplier=0.0,
            supports_fc=True,
            status="active",
        )
        payload.model_id = 0  # 占位：仅日志用途，不参与任何查找
    else:
        # 查找模型配置
        config = await db.get(ModelConfig, payload.model_id)
        if not config or config.status != "active":
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="模型配置不存在或已禁用")

    # 模型不支持 FC 时清空 tools 参数（LLM 不会收到 tools，前端自动走 Text 标签模式）
    if not config.supports_fc and payload.tools:
        payload.tools = None

    # ===== 平台级系统提示词（mode_configs，历史名"模式配置"）=====
    # 产品结构（2026-09 语义清理）：只有画板工作台一个外壳、只有 Agent 没有"模式"。
    # 本表 canvas 行实质是「平台级底色提示词」：对所有 Agent 生效，与 Agent 人设叠加
    # （Agent 管个性，这段管平台基调与工具能力声明）。前端 mode 恒 'canvas'；
    # 为兼容存量老客户端（仍发 work/code/design），未知/legacy mode 宽松归一到 canvas。
    if payload.mode and payload.mode != "canvas":
        payload.mode = "canvas"
    # 读取 canvas 配置：注入平台底色提示词并应用工具白名单（若管理员配置了）
    mode_config = None
    if payload.mode:
        mc_result = await db.execute(select(ModeConfig).where(ModeConfig.mode == payload.mode))
        mode_config = mc_result.scalar_one_or_none()
        if mode_config and mode_config.status == "active":
            # 注入平台底色提示词：覆盖 messages 中第一条 system 消息
            if mode_config.system_prompt:
                _inject_mode_system_prompt(payload.messages, mode_config.system_prompt)
            # 工具白名单过滤：enabled_tools 为空列表则清空工具；非空则只保留白名单内工具
            # MCP 工具（前缀 mcp__）由用户独立配置，不受模式白名单限制
            if mode_config.enabled_tools is not None and payload.tools:
                kept = [
                    t for t in payload.tools
                    if t.function.get("name") in mode_config.enabled_tools
                    or t.function.get("name", "").startswith("mcp__")
                ]
                payload.tools = kept if kept else None

    # ===== P1-5 Agent：注入 Agent system prompt + 工具白名单收紧 =====
    agent_config = None
    if payload.agent_id:
        from app.models.agent import Agent
        agent_result = await db.execute(
            select(Agent).where(
                Agent.id == payload.agent_id,
                Agent.user_id == user.id,
                Agent.enabled == True,  # noqa: E712
            )
        )
        agent_config = agent_result.scalar_one_or_none()
        if agent_config:
            # 在 system 消息之前插入 Agent 人设（不覆盖模式提示词，叠加生效）
            _inject_agent_system_prompt(payload.messages, agent_config.name, agent_config.system_prompt)
            # Agent 工具白名单：与当前 tools 取交集；MCP 工具按 allowed_mcp 过滤
            if payload.tools:
                agent_tools = set(agent_config.enabled_tools or [])
                agent_mcp = set(agent_config.allowed_mcp or [])
                kept = []
                for t in payload.tools:
                    name = t.function.get("name", "")
                    if name.startswith("mcp__"):
                        # mcp__{server}__{tool}：检查 server 是否在 allowed_mcp
                        parts = name.split("__")
                        if len(parts) >= 2 and (not agent_mcp or parts[1] in agent_mcp):
                            kept.append(t)
                    else:
                        if not agent_tools or name in agent_tools:
                            kept.append(t)
                payload.tools = kept if kept else None
            # 累加调用次数（原子 UPDATE 防并发竞态，对比 consume_credits 的原子写法）
            from sqlalchemy import text as sa_text
            await db.execute(
                sa_text("UPDATE agents SET call_count = COALESCE(call_count, 0) + 1 WHERE id = :aid"),
                {"aid": agent_config.id},
            )
            await db.commit()
        else:
            logger.warning(f"[chat_stream] agent_id={payload.agent_id} 不存在或已禁用，忽略")

    # ===== P1-8 Memory：自动拼接用户/项目规则到 system prompt 末尾 =====
    rules_text = await _load_rules_text(db, user.id, payload.project_path)
    if rules_text:
        _append_rules_to_system_prompt(payload.messages, rules_text)

    # ===== Plan/Spec 双档工作流：按 workflow_mode 注入专属提示词 =====
    # - plan: 规划模式，AI 输出结构化规划文档（目标/步骤/工具），不直接执行，等待用户批准
    # - spec: 规格模式，AI 生成三阶段文档（spec.md/tasks.md/checklist.md），不直接执行，等待用户批准
    # - chat: 普通对话模式，不追加提示词（由前端 phase 状态机控制）
    if payload.workflow_mode == "plan":
        _inject_workflow_system_prompt(
            payload.messages,
            "你正在 Plan 模式。请先分析任务，输出结构化规划：目标、步骤（编号列表）、每步所需工具、预估难度。"
            "不要直接执行，等用户批准。"
            "输出格式示例：\n## 目标\n<任务目标>\n\n## 步骤\n1. <步骤1>\n2. <步骤2>\n\n## 工具\n- <工具1>\n- <工具2>",
        )
    elif payload.workflow_mode == "spec":
        _inject_workflow_system_prompt(
            payload.messages,
            "你正在 Spec 模式。请生成三阶段文档：1) spec.md（需求规格：目标、约束、接口定义）"
            "2) tasks.md（任务拆解：编号任务列表，含依赖关系）3) checklist.md（验收清单：每项任务的完成标准）。"
            "不要直接执行代码修改，等用户批准。"
            "输出格式示例：\n## spec.md\n<需求规格内容>\n\n## tasks.md\n1. <任务1>\n2. <任务2>\n\n## checklist.md\n- [ ] <验收项1>\n- [ ] <验收项2>",
        )

    # 积分预检（P1 修复：接上 has_enough_credits——该函数自 P0 起从未被调用，
    # 旧预检只拦"负余额"，与扣费侧"余额不足静默跳过"组合成免费死区：
    # 0 < 余额 < 单次成本的用户可无限对话且余额永不变化）。
    # 预检按输入 token 估算最低消耗（输出无法预知不计入，超支由流后扣费兜底，
    # 允许扣到负数，负余额由下一次预检拦截——透支上限 = 单次输出成本）。
    # 免费模型（倍率 0 → required 0）自然放行。
    est_input = 0
    # P1-3：预检同样按模型映射 encoding（口径统一）
    _est_model = config.model_name
    for m in payload.messages:
        est_input += _estimate_tokens(m.content or "", _est_model)
        # w3-3 多模态：图片按张估算 token，让预检对图片有感知
        if m.images:
            est_input += len(m.images) * _IMAGE_TOKENS_EACH
        if hasattr(m, "tool_calls") and m.tool_calls:
            for tc in m.tool_calls:
                est_input += _estimate_tokens(
                    getattr(tc.function.arguments, "value", "") if hasattr(tc.function.arguments, "value") else str(tc.function.arguments),
                    _est_model,
                )
    # 倍率 None 回退 1.0；显式 0.0 = 免费模型（自定义模型直连）——不可用 or 1.0（0.0 是 falsy 会回退成 1.0）
    multiplier = float(config.credit_multiplier) if config.credit_multiplier is not None else 1.0
    required = calc_credits(est_input, 0, multiplier)
    if not has_enough_credits(user, required):
        raise HTTPException(
            status_code=status.HTTP_402_PAYMENT_REQUIRED,
            detail=f"积分余额不足，本次请求预估需 {required} 积分，请充值后再试",
        )

    # 获取或创建对话
    conv = None
    if payload.conversation_id:
        conv = await db.get(Conversation, payload.conversation_id)
        if not conv or conv.user_id != user.id:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="对话不存在")
        # 对标 Trae：持久化前端维护的 context（已读文件内容）
        # 独立于 messages 流，避免被消息级老化压缩导致 AI 失忆重复读
        if payload.context is not None:
            conv.context = payload.context
    elif payload.save:
        # 仅在需要保存时创建新对话
        # M1 模板标签：标题优先用标记版原文（{{tpl:id}} 未展开）——展开版首 30 字
        # 会被模板全文占据（"【模板 · 定妆模版】一张高精度…"），历史列表无法辨识
        # P0-1（2026-11-01）：排除易变上下文尾注块——新架构下最后一条 user 消息可能
        # 带 <volatile_context> 前缀（客户端每轮组装的易变上下文），标题/保存不得取到它
        user_msgs = [m for m in payload.messages if m.role == "user" and not (m.content or "").lstrip().startswith("<volatile_context>")]
        title = (payload.raw_user_content or (user_msgs[-1].content if user_msgs else ""))[:30] or "新对话"
        conv = Conversation(
            user_id=user.id, title=title, model_name=config.name,
            mode=payload.mode or "code",
            context=payload.context,  # 对标 Trae：新建对话时一并保存 context
        )
        db.add(conv)
        await db.commit()
        await db.refresh(conv)

    # 仅在 save=True 且未跳过用户消息保存时保存用户消息
    # ReAct 循环后续轮次 skip_user_save=True，避免重复保存用户问题
    branch_parent_id: int | None = None  # P1-4：本轮 user/assistant 的树锚点
    if payload.save and not payload.skip_user_save and conv:
        # P0-1：排除易变上下文尾注（同上——独立尾注消息与前置尾注块都不落库）
        user_msgs = [
            m for m in payload.messages
            if m.role == "user" and not (m.content or "").lstrip().startswith("<volatile_context>")
        ]
        if user_msgs:
            # w3-3 多模态：images 存入 metadata_（JSON 列，无需迁移），
            # 历史加载时前端从 metadata.images 恢复缩略图
            last_user = user_msgs[-1]
            # M1 模板标签持久化断层修复：content 存标记版（{{tpl:id}} 未展开），
            # 历史加载后前端 TemplateTaggedText 重新渲染为胶囊标签；
            # 展开版仅进 messages 转发给 LLM。raw_user_content 不传时
            # （旧客户端/无模板）回落展开版，行为与修复前一致
            # P0-1：回落路径剥离 <volatile_context> 前置块（每轮重组装的易变上下文不落库）
            fallback_content = last_user.content or ""
            vc_match = re.match(r"\s*<volatile_context>[\s\S]*?</volatile_context>\s*", fallback_content)
            if vc_match:
                fallback_content = fallback_content[vc_match.end():]
            saved_content = payload.raw_user_content or fallback_content
            msg_kwargs: dict = {"conversation_id": conv.id, "role": "user", "content": saved_content}
            # P1-4 消息树：分支锚点解析。
            # - 客户端显式传 parent_message_id（regenerate/edit 建分支）：校验
            #   该消息属于本会话后作为父节点——新 user 成为其子节点（兄弟分支）；
            # - 未传（普通追加）：父节点 = 当前 active_leaf_id（线性链尾延伸）；
            # - 二者皆空（空会话）：NULL=根节点
            if payload.parent_message_id is not None:
                parent_msg = await db.get(Message, payload.parent_message_id)
                if parent_msg and parent_msg.conversation_id == conv.id:
                    msg_kwargs["parent_id"] = parent_msg.id
                else:
                    # 非法锚点（跨会话/不存在）：退回 active_leaf_id，不 500
                    msg_kwargs["parent_id"] = conv.active_leaf_id
            else:
                msg_kwargs["parent_id"] = conv.active_leaf_id
            if last_user.images:
                msg_kwargs["metadata_"] = {"images": last_user.images}
            user_msg = Message(**msg_kwargs)
            db.add(user_msg)
            await db.flush()  # P1-4：取自增 id 作 assistant 的父节点
            branch_parent_id = user_msg.id
            # P1-4：链尾推进——user 消息即新链尾（assistant 落库时再次推进）
            await db.execute(
                sa_update(Conversation).where(Conversation.id == conv.id).values(active_leaf_id=user_msg.id)
            )
            await db.commit()

    # 构建转发请求
    base_url = config.base_url.rstrip("/")
    # 多 Key 池：acquire 一个可用 key（未配置 api_keys 时返回 None，回退 config.api_key）。
    # 自定义模型跳过 KeyPool（临时 config 无稳定 id，避免多用户落同一 "None" 池互相顶替）
    if payload.custom_model:
        key_entry = None
        api_key = config.api_key or ""
    else:
        key_entry = await keypool.acquire(
            config.id, config.api_keys, config.key_pool_strategy, config.api_key
        )
        api_key = key_entry.key if key_entry else (config.api_key or "")
    protocol = config.protocol
    model_name = config.model_name

    # conv_id 为 None 时表示不保存
    conv_id = conv.id if conv else None
    # P1-4 消息树：assistant 落库时的父节点（本轮 user 消息 id）。
    # skip_user_save=True（ReAct 后续轮）不新建 user，链锚点沿用本轮已存的
    # user id——但闭包里拿不到，改在 _save_assistant_and_charge 内回查：
    # 传 None 时由其从 conversation.active_leaf_id 兜底回溯（见实现）。
    # 此处传首轮已知的 branch_parent_id；后续轮 parent 由 active_leaf 回查补全。
    assistant_parent_id = branch_parent_id

    # 根据 protocol 选择转发方式
    # P2-3: 所有流都用 _merge_with_keepalive 包裹，防止长推理断连
    # 注意：stream 函数内保存 AI 回复与扣费使用独立 AsyncSessionLocal，
    # 不依赖请求级 db（StreamingResponse 返回后请求级 session 已关闭）
    if protocol == "anthropic":
        return StreamingResponse(
            _merge_with_keepalive(
                _stream_anthropic(base_url, api_key, model_name, payload, conv_id, payload.save, user, config, model_id=config.id, key_entry=key_entry, parent_id=assistant_parent_id)
            ),
            media_type="text/event-stream",
        )
    elif protocol == "google":
        return StreamingResponse(
            _merge_with_keepalive(
                _stream_google(base_url, api_key, model_name, payload, conv_id, payload.save, user, config, model_id=config.id, key_entry=key_entry, parent_id=assistant_parent_id)
            ),
            media_type="text/event-stream",
        )
    else:
        # openai 兼容协议（默认）
        return StreamingResponse(
            _merge_with_keepalive(
                _stream_openai(base_url, api_key, model_name, payload, conv_id, payload.save, user, config, model_id=config.id, key_entry=key_entry, parent_id=assistant_parent_id)
            ),
            media_type="text/event-stream",
        )


def _inject_mode_system_prompt(messages: list, system_prompt: str) -> None:
    """注入模式专属系统提示词（对标 Trae Work 模式分流）。

    策略：替换 messages 中第一条 system 消息的 content；若无 system 消息则在头部插入。
    保留前端构造的其他上下文（如项目信息、计划模式指令），追加在模式提示词之后。
    """
    for m in messages:
        if m.role == "system":
            # 已有系统消息：在其内容前追加模式专属提示词（模式提示词优先级最高）
            m.content = f"{system_prompt}\n\n{m.content}" if m.content else system_prompt
            return
    # 无 system 消息：在头部插入
    messages.insert(0, ChatMessage(role="system", content=system_prompt))


def _inject_agent_system_prompt(messages: list, agent_name: str, agent_prompt: str) -> None:
    """P1-5 Agent：在 system 消息开头插入 Agent 人设。

    与平台底色提示词（mode_configs canvas 行）叠加：Agent 人设 → 平台底色 → 用户上下文。
    Agent 人设前缀标识身份，便于 LLM 自我认知。
    """
    agent_block = f"【Agent: {agent_name}】\n{agent_prompt}"
    for m in messages:
        if m.role == "system":
            m.content = f"{agent_block}\n\n---\n\n{m.content}" if m.content else agent_block
            return
    messages.insert(0, ChatMessage(role="system", content=agent_block))


async def _load_rules_text(db: AsyncSession, user_id: int, project_path: str | None) -> str:
    """P1-8 Memory：加载并拼接用户/项目级规则文本（供 chat.py 注入到 system prompt 末尾）。

    拼接顺序：硬性规则 → 用户偏好 → 项目规则。
    """
    from app.models.user_memory import UserMemory
    stmt = select(UserMemory).where(
        UserMemory.user_id == user_id,
        UserMemory.enabled == True,  # noqa: E712
    )
    if project_path:
        stmt = stmt.where(
            (UserMemory.scope == "rule")
            | (UserMemory.scope == "user")
            | ((UserMemory.scope == "project") & (UserMemory.project_path == project_path))
        )
    else:
        stmt = stmt.where(
            (UserMemory.scope == "rule") | (UserMemory.scope == "user")
        )
    stmt = stmt.order_by(UserMemory.weight.desc(), UserMemory.created_at.asc())
    result = await db.execute(stmt)
    memories = result.scalars().all()

    if not memories:
        return ""
    sections: dict[str, list[str]] = {"rule": [], "user": [], "project": []}
    for m in memories:
        sections.setdefault(m.scope, []).append(f"- {m.content}")
    parts = []
    if sections["rule"]:
        parts.append("【硬性规则】\n" + "\n".join(sections["rule"]))
    if sections["user"]:
        parts.append("【用户偏好】\n" + "\n".join(sections["user"]))
    if sections["project"]:
        parts.append("【项目规则】\n" + "\n".join(sections["project"]))
    return "\n\n".join(parts)


def _append_rules_to_system_prompt(messages: list, rules_text: str) -> None:
    """把规则文本追加到 system prompt 末尾（不覆盖原 system 内容）。"""
    if not rules_text:
        return
    for m in messages:
        if m.role == "system":
            m.content = f"{m.content}\n\n---\n\n{rules_text}" if m.content else rules_text
            return
    messages.insert(0, ChatMessage(role="system", content=rules_text))


def _inject_workflow_system_prompt(messages: list, workflow_prompt: str) -> None:
    """Plan/Spec 双档工作流：把工作流专属指令追加到 system prompt 末尾。

    与模式/Agent/Rules 提示词叠加生效，不覆盖已有内容。
    策略：找到第一条 system 消息，在末尾追加工作流指令；若无 system 消息则头部插入。
    """
    for m in messages:
        if m.role == "system":
            m.content = f"{m.content}\n\n---\n\n{workflow_prompt}" if m.content else workflow_prompt
            return
    messages.insert(0, ChatMessage(role="system", content=workflow_prompt))


def _serialize_openai_messages(messages: list) -> list[dict]:
    """将 ChatMessage 列表序列化为 OpenAI API 格式。

    支持原生 function calling：
    - assistant 消息可携带 tool_calls
    - tool 消息携带 tool_call_id 和 name

    防御性清理（修复 "Assistant tool call arguments must be valid JSON" 报错）：
    1. arguments 非合法 JSON（流式中断/空字符串/残缺）→ 替换为 "{}"
    2. assistant 有 tool_calls 但缺对应 tool 结果 → 补一个空 tool 结果
    3. 孤立的 tool 结果（无对应 assistant tool_calls）→ 丢弃
    """
    # 第一遍：序列化 + 修正非法 arguments
    # 空兜底队列：部分 OpenAI 兼容服务（Ollama / LM Studio 等）不返回 tool_call id，
    # 前端已生成；此处兜底历史数据，按 assistant→tool 顺序配对生成 id，避免 tool 结果被当作孤立消息丢弃。
    pending_empty_ids: list[str] = []
    pending_assistant_tool_calls: list[set[str]] = []  # 每个 assistant 消息待回应的 tool_call_id 集合
    raw: list[dict] = []
    for m in messages:
        msg = {"role": m.role, "content": m.content}
        # w3-3 多模态：携带图片的 user 消息，content 从字符串升级为
        # [text, image_url] 数组（OpenAI Vision 格式）。图片仅出现在首轮
        # user 消息，与 tool_calls/tool_call_id 分支天然互斥
        if m.images:
            parts: list[dict] = [{"type": "text", "text": m.content or ""}]
            for img in m.images:
                parts.append({"type": "image_url", "image_url": {"url": img}})
            msg["content"] = parts
        if m.tool_calls:
            normalized_calls = []
            ids_for_this_msg: set[str] = set()
            for tc in m.tool_calls:
                # 校验 arguments 必须是合法 JSON，否则替换为 "{}"
                args_str = tc.function.arguments
                try:
                    json.loads(args_str) if args_str else None
                    if not args_str:
                        args_str = "{}"
                except (json.JSONDecodeError, TypeError):
                    args_str = "{}"
                raw_id = tc.id or ""
                if raw_id:
                    tc_id = raw_id
                else:
                    # 空 id 兜底：生成唯一 id 并入队，供后续 tool 消息按顺序取用
                    tc_id = f"call_gen_{uuid4().hex[:12]}"
                    pending_empty_ids.append(tc_id)
                ids_for_this_msg.add(tc_id)
                normalized_calls.append({
                    "id": tc_id,
                    "type": tc.type or "function",
                    "function": {"name": tc.function.name, "arguments": args_str},
                })
            msg["tool_calls"] = normalized_calls
            pending_assistant_tool_calls.append(ids_for_this_msg)
        else:
            pending_assistant_tool_calls.append(set())
        if m.tool_call_id:
            msg["tool_call_id"] = m.tool_call_id
        elif msg["role"] == "tool" and pending_empty_ids:
            # tool 消息缺 tool_call_id，从队列按顺序取一个（与前面 assistant 的空 id 配对）
            msg["tool_call_id"] = pending_empty_ids.pop(0)
        if m.name:
            msg["name"] = m.name
        raw.append(msg)

    # 第二遍：tool_calls ↔ tool 结果配对修复
    # 收集所有 tool 结果对应的 tool_call_id
    answered_ids: set[str] = set()
    for msg in raw:
        if msg["role"] == "tool" and msg.get("tool_call_id"):
            answered_ids.add(msg["tool_call_id"])

    result: list[dict] = []
    for i, msg in enumerate(raw):
        # 跳过孤立的 tool 结果（没有对应 assistant tool_calls 的）
        if msg["role"] == "tool":
            tcid = msg.get("tool_call_id")
            # 查找之前任一 assistant 是否声明了此 id
            declared = any(tcid in s for s in pending_assistant_tool_calls[:i]) if tcid else False
            if not declared:
                continue

        result.append(msg)

        # 如果此 assistant 有 tool_calls，补齐缺失的 tool 结果
        if msg["role"] == "assistant" and msg.get("tool_calls"):
            for tc in msg["tool_calls"]:
                tcid = tc.get("id")
                if tcid and tcid not in answered_ids:
                    # 补一个空 tool 结果，避免 OpenAI 报 "missing tool_result"
                    result.append({
                        "role": "tool",
                        "content": "",
                        "tool_call_id": tcid,
                        "name": tc.get("function", {}).get("name", ""),
                    })
                    answered_ids.add(tcid)

    return result


def _convert_tools_to_openai(tools: list) -> list[dict]:
    """将 ToolDefinition 列表转为 OpenAI tools 格式（直接透传）。"""
    return [{"type": t.type, "function": t.function} for t in tools]


def _convert_tools_with_schema_key(tools: list, schema_key: str) -> list[dict]:
    """将 OpenAI 格式工具定义转为「name/description/JSON Schema」结构。

    Anthropic（input_schema）与 Google（parameters）两个目标格式仅 schema
    字段名不同，表驱动收敛为单实现；OpenAI 格式差异大，独立保留。
    """
    result = []
    for t in tools:
        fn = t.function
        result.append({
            "name": fn.get("name"),
            "description": fn.get("description", ""),
            schema_key: fn.get("parameters", {"type": "object", "properties": {}}),
        })
    return result


def _convert_tools_to_anthropic(tools: list) -> list[dict]:
    """将 OpenAI 格式工具定义转为 Anthropic 格式。"""
    return _convert_tools_with_schema_key(tools, "input_schema")


def _convert_tools_to_google(tools: list) -> list[dict]:
    """将 OpenAI 格式工具定义转为 Google functionDeclarations 格式。"""
    return _convert_tools_with_schema_key(tools, "parameters")


class _OpenAIStreamAdapter(StreamAdapter):
    """OpenAI 兼容协议适配器：原生 function calling + thinking 双流 + [DONE] 哨兵。"""

    label = "OpenAI"
    stop_on_done = True

    def __init__(
        self,
        base_url: str,
        api_key: str,
        model: str,
        payload: ChatStreamRequest,
        config: ModelConfig | None,
        conv_id: int | None,
    ):
        self._url = f"{base_url}/chat/completions"
        origin = _extract_origin(base_url)
        self._headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
            "Origin": origin,
            "Referer": origin + "/",
            "User-Agent": BROWSER_UA,
            "Accept": "text/event-stream",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        }

        # 构建请求体：当 payload.tools 存在时走原生 function calling
        # 生成上限：前端 max_tokens → 后台模型配置 max_tokens cap → 默认 16384
        gen_limit = min(payload.max_tokens or 16384, config.max_tokens if config else 16384) if config else (payload.max_tokens or 16384)
        # P1 修复（2026-09）降级警告透传：tool_choice 强制调用名不在最终工具集时，
        # 降级为 auto 的告警消息（未降级时保持 None）。在下方请求体构造阶段赋值，
        # 流开始时以 warning 事件发送给前端
        self._downgrade_warning: str | None = None
        request_body: dict = {
            "model": model,
            "messages": _serialize_openai_messages(payload.messages),
            "stream": True,
            "stream_options": {"include_usage": True},  # 请求 usage 统计
            "temperature": payload.temperature,
            "max_tokens": gen_limit,
        }
        # 会话亲和性透传 (prompt cache 保活): 网关按 conversation_id 把同一对话
        # 钉在同一账号上 (服务端缓存按账号隔离, 换号即 miss)。conv_id 为 None
        # (不保存的请求) 不传, 网关回退 messages 头部指纹。厂商直连时此字段
        # 被忽略 (OpenAI 兼容端点普遍容忍未知字段; 不容忍的网关会因 extra=ignore 丢弃)。
        if conv_id is not None:
            request_body["conversation_id"] = str(conv_id)
            # 20261102 A3：OpenAI extended prompt caching 的会话亲和键——
            # 同组织内不同 key 也按它命中缓存（keypool 多 key 均衡下不丢缓存）。
            # GLM/DeepSeek 隐式缓存忽略未知字段，无副作用。
            request_body["prompt_cache_key"] = f"conv-{conv_id}"
        if payload.tools:
            request_body["tools"] = _convert_tools_to_openai(payload.tools)
            # 第四十七轮：透传前端 tool_choice——此前硬编码 "auto"，前端检测到并行批次参数
            # 骨架化后发出的强制单调用降级被静默丢弃（模型继续并行发射丢参批次，循环往复）。
            # None 时保持 "auto"（原行为不变）
            # 第四十八轮防御校验：tool_choice 引用的函数名必须存在于**最终**工具集（此处已
            # 经过 ModeConfig 白名单 / Agent 白名单 / 非 design 剔除 canvas_* / supports_fc
            # 清空四道过滤）。错位场景：前端按发起模式选定 forcedTool，但本请求的 mode 配置
            # （或模型幻觉调用了 tools 之外的工具名）导致该名不在最终 tools —— 强制透传会触发
            # 上游 400（Invalid value for 'tool_choice'），整个请求被阻断，比无防线更糟。
            # 兜底：降级 auto + 告警日志（含最终工具数与 mode，便于定位是哪道过滤造成的错位）
            if payload.tool_choice is not None:
                forced_name = None
                if isinstance(payload.tool_choice, dict):
                    forced_name = (payload.tool_choice.get("function") or {}).get("name")
                final_tool_names = {
                    t.function.get("name") for t in payload.tools if t.function
                }
                if forced_name and forced_name in final_tool_names:
                    request_body["tool_choice"] = payload.tool_choice
                else:
                    # P1 修复（2026-09）降级警告透传：降级仅记日志对用户不可见，
                    # 用户以为强制单工具生效，实际模型自动选择——行为偏差无感知。
                    # 记录到局部变量，流开始时以 warning 事件透传给前端（见下方
                    # conversation_id 事件之后的首个 yield）
                    self._downgrade_warning = (
                        f"强制单工具调用 {forced_name} 未通过白名单过滤，已降级为自动选择"
                    )
                    logger.warning(
                        "[chat_stream] tool_choice 引用的函数 %r 不在最终工具集（%d 个工具，mode=%s），"
                        "降级为 auto——常见原因：ModeConfig/Agent 白名单过滤、模型幻觉调用 tools 之外的工具",
                        forced_name, len(final_tool_names), payload.mode,
                    )
                    request_body["tool_choice"] = "auto"
            else:
                request_body["tool_choice"] = "auto"
            # 并行工具调用保持默认开启（业内标准：OpenAI 默认 true，LLMCompiler 实测 3.7x
            # 延迟加速且准确率不降）。曾因「多调用整批失败」禁用（parallel_tool_calls=False），
            # 但事后根因分析：多调用失败的主体是长参数 JSON 损坏（全角标点/裸换行）——
            # 已由前端 repairJsonRaw 修复层解决，禁用属于用协议层一刀切对冲解析层问题，
            # 造成 40-70% 延迟回归。若实测 GLM 并行时参数骨架化复现（特征：多调用 +
            # 低 completion tokens + 整批 E_MISSING_ARG），改用对话层动态降级
            # （整批失败时回传提示引导逐个调用），不再协议层静态禁用。
            # → 第四十七轮落地动态降级：前端检测到丢参批次后经 tool_choice 强制下一轮单调用；
            #   parallel_tool_calls 仅在前端显式传值时透传（None=不传，上游默认并行开启）
            if payload.parallel_tool_calls is not None:
                request_body["parallel_tool_calls"] = payload.parallel_tool_calls
        # 思考模式：GLM-5.x / GLM-4.5+ 使用 thinking.type=enabled，其他模型会忽略此参数
        if payload.enable_thinking:
            request_body["thinking"] = {"type": "enabled"}

        self._body = json.dumps(request_body)

        # 流式累积状态
        self.full_content = ""
        # 累积 thinking（reasoning_content），用于保存到 metadata
        self.full_thinking = ""
        # tool_calls 流式分块缓冲：{index: {"id":..., "name":..., "arguments": "..."}}
        self.tool_calls_buffer: dict[int, dict] = {}
        # tool_progress 进度限频：{index: 上次已上报的 args 长度}——大参数（论文 sections 数千字）
        # 生成期间若不透传，前端在整个参数累积阶段零字节到达（转圈无反馈），每 512 字符推一次进度
        self.tc_progress_len: dict[int, int] = {}
        # usage 统计（从 LLM 响应中提取）
        self.usage_input = 0
        self.usage_output = 0
        # P12.3：缓存命中 token 数（parse_chunk 中从 usage 提取，result() 带给计费折算）
        self.usage_cached = 0
        # finish_reason：检测 max_tokens 截断（"length" = 被截断，"stop" = 正常结束）
        self.finish_reason = None

    def build(self) -> tuple[str, dict, str]:
        return self._url, self._headers, self._body

    def initial_events(self) -> list[dict]:
        # P1 修复（2026-09）降级警告透传：tool_choice 强制单工具调用未通过白名单
        # 过滤被降级为 auto 时，在流首以 warning 事件告知前端（用户可感知行为偏差），
        # 而非仅记录服务端日志
        if self._downgrade_warning:
            return [{'type': 'warning', 'message': self._downgrade_warning}]
        return []

    def parse_chunk(self, data: str) -> list[dict]:
        events: list[dict] = []
        chunk = json.loads(data)
        choices = chunk.get("choices", [])

        # 提取 usage（OpenAI 在最后一个 chunk 返回 usage）
        usage = chunk.get("usage")
        if usage:
            self.usage_input = usage.get("prompt_tokens", 0)
            self.usage_output = usage.get("completion_tokens", 0)
            # P12.3 缓存计费折算：缓存命中 token 数存到适配器状态（result() 带给计费）。
            # 20261102 A1：三协议字段统一走 _extract_cached_tokens 映射
            # （prompt_tokens_details.cached_tokens / prompt_cache_hit_tokens /
            # cache_hit_tokens 全覆盖），命中部分按缓存价计费（_charge_after_stream
            # 折算），避免用户为命中付全价。
            self.usage_cached = _extract_cached_tokens(usage)

        if not choices:
            return events
        delta = choices[0].get("delta", {})
        # 捕获 finish_reason（最后一个 chunk 携带，用于检测 max_tokens 截断）
        fr = choices[0].get("finish_reason")
        if fr:
            self.finish_reason = fr

        # 1. 文本内容
        content_delta = delta.get("content", "")
        if content_delta:
            self.full_content += content_delta
            events.append({'content': content_delta})

        # 1b. 思考内容（GLM-5.x 的 reasoning_content，与 content 分开流式返回）
        reasoning_delta = delta.get("reasoning_content", "")
        if reasoning_delta:
            self.full_thinking += reasoning_delta
            events.append({'thinking': reasoning_delta})

        # 2. 工具调用分块（按 index 累积拼接 arguments）
        for tc in delta.get("tool_calls", []):
            idx = tc.get("index", 0)
            if idx not in self.tool_calls_buffer:
                self.tool_calls_buffer[idx] = {
                    "id": tc.get("id", ""),
                    "type": "function",
                    "function": {"name": "", "arguments": ""},
                }
            buf = self.tool_calls_buffer[idx]
            if tc.get("id"):
                buf["id"] = tc["id"]
            fn = tc.get("function", {})
            if fn.get("name"):
                buf["function"]["name"] = fn["name"]
            if fn.get("arguments"):
                buf["function"]["arguments"] += fn["arguments"]
                # 进度透传（每 512 字符一次）：前端显示「正在生成 {tool} 调用 · N 字」
                args_len = len(buf["function"]["arguments"])
                if args_len - self.tc_progress_len.get(idx, 0) >= 512:
                    self.tc_progress_len[idx] = args_len
                    events.append({'tool_progress': {'index': idx, 'name': buf['function']['name'], 'args_len': args_len}})

        return events

    def finish_events(self) -> list[dict]:
        # 流结束后：如果有 tool_calls，一次性发送给前端（arguments 已拼接完整）
        if self.tool_calls_buffer:
            return [{'tool_calls': self._final_tool_calls()}]
        return []

    def done_extras(self) -> dict:
        # 回传 finish_reason：前端据此检测 max_tokens 截断并提示用户"继续生成"
        if self.finish_reason:
            return {'finish_reason': self.finish_reason}
        return {}

    def _final_tool_calls(self) -> list[dict]:
        return [self.tool_calls_buffer[i] for i in sorted(self.tool_calls_buffer)]

    def result(self) -> StreamResult:
        final_tool_calls = self._final_tool_calls() if self.tool_calls_buffer else None
        return StreamResult(
            self.full_content, self.full_thinking, final_tool_calls,
            self.usage_input, self.usage_output, self.usage_cached,
        )

    def full_content_so_far(self) -> str:
        # P1.4：中止时已累积正文（含 thinking 不算——用户看到的只有 content）
        return self.full_content


async def _stream_openai(
    base_url: str,
    api_key: str,
    model: str,
    payload: ChatStreamRequest,
    conv_id: int | None,
    save: bool = True,
    user: User | None = None,
    config: ModelConfig | None = None,
    model_id: int | None = None,
    key_entry: KeyEntry | None = None,
    parent_id: int | None = None,
) -> AsyncGenerator[bytes, None]:
    """转发 OpenAI 兼容协议的流式请求（支持原生 function calling）。

    parent_id: P1-4 消息树——本条 assistant 的父消息 ID（本轮 user 链尾）。
    None 时 _save_assistant_and_charge 内从 active_leaf_id 兜底回溯。
    """
    adapter = _OpenAIStreamAdapter(base_url, api_key, model, payload, config, conv_id)

    async def _save(result: StreamResult) -> tuple[int, int | None, bool]:
        return await _save_assistant_and_charge(
            conv_id, result.full_content, save, user, config, payload,
            result.usage_input, result.usage_output,
            thinking=result.thinking, tool_calls=result.tool_calls,
            usage_cached=result.usage_cached, status=result.status,
            parent_id=parent_id,
        )

    async for event in stream_chat(
        adapter, conv_id=conv_id, model_id=model_id, key_entry=key_entry,
        save_result=_save, log=logger,
    ):
        yield event


def _serialize_anthropic_messages(messages: list) -> tuple[str | None, list[dict]]:
    """将 ChatMessage 列表序列化为 Anthropic Messages API 格式。

    Anthropic 和 OpenAI 的 FC 差异：
    - assistant 的 tool_calls → content blocks (type=tool_use)
    - role=tool 的结果 → user 消息的 content blocks (type=tool_result)
    返回 (system_text, messages)
    """
    system = None
    msgs: list[dict] = []
    system_parts: list[str] = []
    for m in messages:
        if m.role == "system":
            # P0-1 修复（2026-11-01）：多条 system 合并而非覆盖。客户端新架构发两条
            # system（主提示词 + 稳定上下文），旧代码 `system = m.content` 只留最后一条，
            # 主提示词（角色基座/安全红线/工具语义）被静默丢弃——模型只剩裸上下文。
            if m.content:
                system_parts.append(m.content)
            continue

        if m.role == "tool":
            # OpenAI 的 tool 结果 → Anthropic 的 user + tool_result content block
            msgs.append({
                "role": "user",
                "content": [{
                    "type": "tool_result",
                    "tool_use_id": m.tool_call_id or "",
                    "content": m.content or "",
                }],
            })
            continue

        if m.role == "assistant" and m.tool_calls:
            # assistant + tool_calls → content blocks (text + tool_use)
            content_blocks = []
            if m.content:
                content_blocks.append({"type": "text", "text": m.content})
            for tc in m.tool_calls:
                try:
                    input_obj = json.loads(tc.function.arguments) if tc.function.arguments else {}
                except json.JSONDecodeError:
                    input_obj = {}
                content_blocks.append({
                    "type": "tool_use",
                    "id": tc.id,
                    "name": tc.function.name,
                    "input": input_obj,
                })
            msgs.append({"role": "assistant", "content": content_blocks})
            continue

        # w3-3 多模态：携带图片的 user 消息 → [text, image] content blocks
        # （Anthropic 协议：image source 为 base64 拆分格式，不走 dataUrl）
        if m.images:
            content_blocks = []
            if m.content:
                content_blocks.append({"type": "text", "text": m.content})
            for img in m.images:
                mime, data = _split_data_url(img)
                content_blocks.append({
                    "type": "image",
                    "source": {"type": "base64", "media_type": mime, "data": data},
                })
            msgs.append({"role": "user", "content": content_blocks})
            continue

        # 普通消息
        msgs.append({"role": m.role, "content": m.content or ""})

    # P0-1 历史缓存断点链（2026-11-01，对标 Anthropic 官方 cache_control 最佳实践）：
    # 旧版仅 system+tools 两个断点，历史消息零断点——ReAct 每轮全量重发时，
    # 历史前缀（对话中段）无法命中 prompt cache，整段每轮按全价计费。
    # 断点预算：Anthropic 每请求最多 4 个 ephemeral 断点（system/tools 各占 1 个，
    # 本函数再加 2 个）：首条 user（长青锚——前缀到会话开头，全生命期每轮命中）
    # + 末条 user（滚动锚——轮 N 写轮 N+1 读，写一读一零浪费）。断点位置取
    # "该 user 消息所有 content blocks 中的最后一个 block"（Anthropic 约束：
    # cache_control 不能加在 tool_result block 上；user 消息的 text block 可以）。
    # 效果：轮次 N+1 的前缀（截至上一轮末 user 消息处）命中轮次 N 写入的缓存，
    # 命中部分按 0.1× 折算计费（_charge_credits 的 P12.3 逻辑）。
    # P3-3（20261102 二阶）旧"倒数第 1+第 3"改"首+末"——旧断点 2 写多读少。
    user_msg_indices = [
        i for i, mm in enumerate(msgs)
        if mm.get("role") == "user"
        and isinstance(mm.get("content"), list)
        and any(b.get("type") == "text" for b in mm["content"])
    ]
    # P3-3（20261102 二阶 PRD，对标 Roo Code 写一读一策略）断点精简：
    # 旧"倒数第 1 + 第 3"双断点在 ReAct 长任务下有两问题：①断点 2（倒数第 3 个
    # user）每轮写入的缓存前缀在下一轮即被断点 1 覆盖前失效——写多于读，浪费
    # 25% 断点预算；②相邻断点间隔可能只有 2 条消息，缓存段太短命中价值低。
    # Roo 实证策略：只保"倒数第 1 个 user 消息"断点（轮 N 写 → 轮 N+1 读，
    # 读写比 1:1 零浪费），system/tools 两断点不变。首条 user 消息加一个
    # 长青断点（会话级锚，全生命期每轮命中）——Anthropic 4 断点预算内
    # system/tools/首user/末user 的布局读写比最优。
    breakpoint_indices = set()
    if user_msg_indices:
        # 长青锚：首个含 text 的 user 消息（前缀从会话开始到此处永不变化）
        breakpoint_indices.add(user_msg_indices[0])
        # 滚动锚：最后一个含 text 的 user 消息（轮次间滚动命中）
        # 首末同一条时（会话首轮）只保留一个
        breakpoint_indices.add(user_msg_indices[-1])
    for idx in breakpoint_indices:
        blocks = msgs[idx]["content"]
        # 找该消息最后一个非 tool_result 的 block（优先 text；image block 也合法）
        for b in reversed(blocks):
            if b.get("type") != "tool_result":
                b["cache_control"] = {"type": "ephemeral"}
                break

    system = "\n\n".join(system_parts) if system_parts else None
    return system, msgs


class _AnthropicStreamAdapter(StreamAdapter):
    """Anthropic Messages API 适配器：content block 事件流 + tool_use 缓冲。"""

    label = "Anthropic"

    def __init__(
        self,
        base_url: str,
        api_key: str,
        model: str,
        payload: ChatStreamRequest,
        config: ModelConfig | None,
    ):
        self._url = f"{base_url}/v1/messages"
        origin = _extract_origin(base_url)
        self._headers = {
            "Content-Type": "application/json",
            "x-api-key": api_key,
            "anthropic-version": "2023-06-01",
            "Origin": origin,
            "Referer": origin + "/",
            "User-Agent": BROWSER_UA,
            "Accept": "text/event-stream",
        }

        system, msgs = _serialize_anthropic_messages(payload.messages)

        # 生成上限：前端 max_tokens → 后台模型配置 max_tokens cap → 默认 16384
        # P10.4 修复：三协议默认输出上限统一 16384（旧 OpenAI 16384 / Anthropic、Google 8192
        # 不一致——管理员未配置 max_tokens 时 Anthropic/Google 长回复被静默截半）
        gen_limit = min(payload.max_tokens or 16384, config.max_tokens if config else 16384) if config else (payload.max_tokens or 16384)
        request_body: dict = {
            "model": model,
            "messages": msgs,
            "stream": True,
            "max_tokens": gen_limit,
        }
        if system:
            # 对标 Trae Prompt Caching：在 system message 上添加 cache_control
            # Anthropic 会缓存 system prompt，后续请求重用缓存降低成本和延迟
            request_body["system"] = [
                {"type": "text", "text": system, "cache_control": {"type": "ephemeral"}}
            ]
        if payload.tools:
            tools = _convert_tools_to_anthropic(payload.tools)
            # 在最后一个工具定义上添加 cache_control，缓存工具定义
            if tools:
                tools[-1]["cache_control"] = {"type": "ephemeral"}
            request_body["tools"] = tools
            # 并行工具调用保持默认开启：同 OpenAI 适配器的回滚决策（多调用失败根因
            # 是 JSON 损坏，已由前端修复层解决；静态禁并行 = 40-70% 延迟回归）
            request_body["tool_choice"] = {"type": "auto"}

        self._body = json.dumps(request_body)

        # 流式累积状态
        self.full_content = ""
        # tool_use 累积缓冲：{content_block_index: {"id":..., "name":..., "arguments": "..."}}
        self.tool_use_buffer: dict[int, dict] = {}
        # tool_progress 进度限频（同 OpenAI 适配器：每 512 字符推一次参数生成进度）
        self.tu_progress_len: dict[int, int] = {}
        # usage 统计
        self.usage_input = 0
        self.usage_output = 0
        # P12.3：缓存命中 token 数（message_start 的 usage.cache_read_input_tokens）
        self.usage_cached = 0

    def build(self) -> tuple[str, dict, str]:
        return self._url, self._headers, self._body

    def parse_chunk(self, data: str) -> list[dict]:
        events: list[dict] = []
        chunk = json.loads(data)
        evt_type = chunk.get("type", "")

        # 提取 usage（message_start 有 input_tokens，message_delta 有 output_tokens）
        if evt_type == "message_start":
            msg = chunk.get("message", {})
            usage = msg.get("usage", {})
            self.usage_input = usage.get("input_tokens", 0)
            # P12.3：Anthropic prompt cache 命中数（system/tools 上的 cache_control ephemeral）
            # 20261102 A1：统一走 _extract_cached_tokens 映射（Anthropic 主字段
            # cache_read_input_tokens 在候选序首位，行为不变；中转网关替换层注入
            # OpenAI 风格字段时也能命中）
            self.usage_cached = _extract_cached_tokens(usage)
        elif evt_type == "message_delta":
            usage = chunk.get("usage", {})
            if usage.get("output_tokens"):
                self.usage_output = usage.get("output_tokens", 0)

        # 文本内容
        if evt_type == "content_block_delta":
            delta = chunk.get("delta", {})
            if delta.get("type") == "text_delta" and delta.get("text"):
                text = delta["text"]
                self.full_content += text
                events.append({'content': text})
            # tool_use 输入分块
            elif delta.get("type") == "input_json_delta" and delta.get("partial_json"):
                idx = chunk.get("index", 0)
                if idx in self.tool_use_buffer:
                    # 2026-10 修复存量 bug：arguments 嵌在 function 下（见 content_block_start
                    # 的 buffer 结构），原代码顶层访问 ["arguments"] 必抛 KeyError，
                    # 导致 Anthropic 流式工具调用参数从未拼接成功、整个流被兜底为 error
                    self.tool_use_buffer[idx]["function"]["arguments"] += delta["partial_json"]
                    # 进度透传（每 512 字符一次，同 OpenAI 适配器）
                    args_len = len(self.tool_use_buffer[idx]["function"]["arguments"])
                    if args_len - self.tu_progress_len.get(idx, 0) >= 512:
                        self.tu_progress_len[idx] = args_len
                        events.append({'tool_progress': {'index': idx, 'name': self.tool_use_buffer[idx]['function']['name'], 'args_len': args_len}})

        # tool_use 开始：记录 id 和 name
        elif evt_type == "content_block_start":
            block = chunk.get("content_block", {})
            if block.get("type") == "tool_use":
                idx = chunk.get("index", 0)
                self.tool_use_buffer[idx] = {
                    "id": block.get("id", ""),
                    "type": "function",
                    "function": {"name": block.get("name", ""), "arguments": ""},
                }

        return events

    def finish_events(self) -> list[dict]:
        # 流结束后：发送 tool_calls（统一 OpenAI 格式给前端）
        if self.tool_use_buffer:
            return [{'tool_calls': self._final_tool_calls()}]
        return []

    def _final_tool_calls(self) -> list[dict]:
        return [self.tool_use_buffer[i] for i in sorted(self.tool_use_buffer)]

    def result(self) -> StreamResult:
        final_tool_calls = self._final_tool_calls() if self.tool_use_buffer else None
        # Anthropic 无 reasoning_content，thinking 为空
        return StreamResult(
            self.full_content, "", final_tool_calls,
            self.usage_input, self.usage_output, self.usage_cached,
        )

    def full_content_so_far(self) -> str:
        # P1.4：中止时已累积正文
        return self.full_content


async def _stream_anthropic(
    base_url: str,
    api_key: str,
    model: str,
    payload: ChatStreamRequest,
    conv_id: int | None,
    save: bool = True,
    user: User | None = None,
    config: ModelConfig | None = None,
    model_id: int | None = None,
    key_entry: KeyEntry | None = None,
    parent_id: int | None = None,
) -> AsyncGenerator[bytes, None]:
    """转发 Anthropic Messages API 的流式请求（支持原生 function calling）。

    parent_id: P1-4 消息树——本条 assistant 的父消息 ID（本轮 user 链尾）。
    None 时 _save_assistant_and_charge 内从 active_leaf_id 兜底回溯。
    """
    adapter = _AnthropicStreamAdapter(base_url, api_key, model, payload, config)

    async def _save(result: StreamResult) -> tuple[int, int | None, bool]:
        return await _save_assistant_and_charge(
            conv_id, result.full_content, save, user, config, payload,
            result.usage_input, result.usage_output,
            thinking=result.thinking, tool_calls=result.tool_calls,
            usage_cached=result.usage_cached, status=result.status,
            parent_id=parent_id,
        )

    async for event in stream_chat(
        adapter, conv_id=conv_id, model_id=model_id, key_entry=key_entry,
        save_result=_save, log=logger,
    ):
        yield event


class _GoogleStreamAdapter(StreamAdapter):
    """Google Generative Language API 适配器：candidates/parts 事件流（无原生 FC）。"""

    label = "Google"

    def __init__(
        self,
        base_url: str,
        api_key: str,
        model: str,
        payload: ChatStreamRequest,
        config: ModelConfig | None,
    ):
        self._url = f"{base_url}/models/{model}:streamGenerateContent?alt=sse&key={api_key}"
        origin = _extract_origin(base_url)
        self._headers = {
            "Content-Type": "application/json",
            "User-Agent": BROWSER_UA,
            "Origin": origin,
            "Referer": origin + "/",
        }

        system = next((m.content for m in payload.messages if m.role == "system"), None)
        # w3-3 多模态：带图 user 消息 parts 追加 inline_data（base64 拆分格式）；
        # 无图消息保持单 text part 不变（零行为变化）
        contents = []
        for m in payload.messages:
            if m.role == "system":
                continue
            parts: list[dict] = [{"text": m.content}]
            if m.images:
                for img in m.images:
                    mime, data = _split_data_url(img)
                    parts.append({"inline_data": {"mime_type": mime, "data": data}})
            contents.append({"role": "model" if m.role == "assistant" else "user", "parts": parts})

        # 生成上限：前端 max_tokens → 后台模型配置 max_tokens cap → 默认 16384
        # P10.4 修复：与 OpenAI/Anthropic 适配器统一默认 16384（旧 8192 静默截半长回复）
        gen_limit = min(payload.max_tokens or 16384, config.max_tokens if config else 16384) if config else (payload.max_tokens or 16384)
        self._body = json.dumps({
            "contents": contents,
            **({"systemInstruction": {"parts": [{"text": system}]}} if system else {}),
            "generationConfig": {"temperature": payload.temperature, "maxOutputTokens": gen_limit},
        })

        # 流式累积状态
        self.full_content = ""
        self.usage_input = 0
        self.usage_output = 0
        # P12.3：Google 协议无 prompt cache 计费字段，恒为 0
        self.usage_cached = 0

    def build(self) -> tuple[str, dict, str]:
        return self._url, self._headers, self._body

    def parse_chunk(self, data: str) -> list[dict]:
        events: list[dict] = []
        chunk = json.loads(data)
        # 提取 usageMetadata
        usage_meta = chunk.get("usageMetadata")
        if usage_meta:
            self.usage_input = usage_meta.get("promptTokenCount", 0)
            self.usage_output = usage_meta.get("candidatesTokenCount", 0)
            # 20261102 A1：统一走 _extract_cached_tokens（Google 原生协议无缓存字段，
            # 恒 0；中转网关注入 OpenAI 风格字段时能命中——规范层三协议同构）
            self.usage_cached = _extract_cached_tokens(usage_meta)

        candidates = chunk.get("candidates", [])
        if candidates:
            parts = candidates[0].get("content", {}).get("parts", [])
            for part in parts:
                if "text" in part:
                    delta = part["text"]
                    self.full_content += delta
                    events.append({'content': delta})
        return events

    def result(self) -> StreamResult:
        # Google 不支持 thinking 和原生 FC，均传空
        return StreamResult(
            self.full_content, "", None,
            self.usage_input, self.usage_output, self.usage_cached,
        )

    def full_content_so_far(self) -> str:
        # P1.4：中止时已累积正文
        return self.full_content


async def _stream_google(
    base_url: str,
    api_key: str,
    model: str,
    payload: ChatStreamRequest,
    conv_id: int | None,
    save: bool = True,
    user: User | None = None,
    config: ModelConfig | None = None,
    model_id: int | None = None,
    key_entry: KeyEntry | None = None,
    parent_id: int | None = None,
) -> AsyncGenerator[bytes, None]:
    """转发 Google Generative Language API 的流式请求。

    parent_id: P1-4 消息树——本条 assistant 的父消息 ID（本轮 user 链尾）。
    None 时 _save_assistant_and_charge 内从 active_leaf_id 兜底回溯。
    """
    adapter = _GoogleStreamAdapter(base_url, api_key, model, payload, config)

    async def _save(result: StreamResult) -> tuple[int, int | None, bool]:
        return await _save_assistant_and_charge(
            conv_id, result.full_content, save, user, config, payload,
            result.usage_input, result.usage_output,
            thinking=result.thinking, tool_calls=result.tool_calls,
            usage_cached=result.usage_cached, status=result.status,
            parent_id=parent_id,
        )

    async for event in stream_chat(
        adapter, conv_id=conv_id, model_id=model_id, key_entry=key_entry,
        save_result=_save, log=logger,
    ):
        yield event


# ============ AI 代码补全（CUE · 对标 Trae） ============


@router.post("/completion", summary="AI 代码补全")
async def code_completion(
    payload: CodeCompletionRequest,
    db: AsyncSession = Depends(get_async_db),
    user: User = Depends(get_current_user),
) -> dict:
    """AI 代码补全（非流式，低延迟优先）。

    对标 Trae CUE：编辑器光标停顿时发送光标前后代码，
    后端调用 LLM 生成补全文本返回。非流式一次性返回，max_tokens 低（128），
    跳过对话历史保存与积分扣费（补全消耗极小，按对话流统一计费）。

    设计决策：
    - 非流式：补全需低延迟，流式首 token 仍有 ~200ms 延迟，不如一次性返回
    - 不保存对话：补全是编辑器辅助，不属于对话流
    - 不扣积分：补全 token 消耗极小（通常 <50 tokens），统一由对话流计费覆盖
    - 低 max_tokens：128 足够补全一行或一个代码块，避免 LLM 续写过多
    """
    # P1 修复（2026-09）负余额拦截：补全不扣积分，但负余额意味着该用户已被
    # 计费链路标记为透支（对话流预检已 402），若放行补全则形成"负余额下
    # 免计费路径无成本使用"的漏洞——此处与 chat/stream 的预检口径对齐，
    # 余额 < 0 直接 402，堵住零成本刷补全的旁路
    if (user.credits or 0) < 0:
        raise HTTPException(
            status_code=status.HTTP_402_PAYMENT_REQUIRED,
            detail=f"积分余额不足（当前 {user.credits}），请充值后再试",
        )

    config = await db.get(ModelConfig, payload.model_id)
    if not config or config.status != "active":
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="模型配置不存在或已禁用")

    # 截断上下文：补全只需光标附近代码，避免发送整个文件
    prefix = payload.prefix[-4000:]  # 光标前最多 4000 字符
    suffix = payload.suffix[:2000]   # 光标后最多 2000 字符
    language = payload.language or "text"

    # 补全专用提示词：要求只输出补全文本，不输出任何解释
    system_prompt = (
        f"You are a code completion engine. The user is editing a {language} file. "
        "Complete the code at the cursor position. "
        "Output ONLY the completion text that should be inserted at <CURSOR>. "
        "Do not repeat the code before the cursor. Do not add markdown code fences. "
        "Do not add explanations. Keep it concise (1-3 lines typically)."
    )

    # P0 跨文件上下文（gap-roadmap）：related 片段是项目内相关定义（BM25 检索命中），
    # 以 <related_files> 块注入——补全时优先保持与项目内已有签名/命名一致
    related_block = ""
    if payload.related:
        parts = []
        for item in payload.related[:8]:
            rp = str(item.get("path", "")).strip()
            snippet = str(item.get("snippet", "")).strip()
            if rp and snippet:
                parts.append(f"--- {rp} ---\n{snippet}")
        if parts:
            related_block = (
                "<related_files>\n"
                + "\n".join(parts)
                + "\n</related_files>\n"
                + "Snippets above are related definitions from this project. "
                "Prefer consistency with existing signatures and naming.\n"
            )

    user_prompt = (
        f"{related_block}```{language}\n{prefix}<CURSOR>{suffix}\n```\n"
        "Complete the code at <CURSOR>."
    )

    base_url = config.base_url.rstrip("/")
    # 多 Key 池：补全也走 Key 池（并发控制 + RPM 限制）
    _ke = await keypool.acquire(
        config.id, config.api_keys, config.key_pool_strategy, config.api_key
    )
    api_key = _ke.key if _ke else (config.api_key or "")
    protocol = config.protocol
    model_name = config.model_name

    completion_text = ""
    try:
        if protocol == "anthropic":
            completion_text = await _complete_anthropic(base_url, api_key, model_name, system_prompt, user_prompt)
        elif protocol == "google":
            completion_text = await _complete_google(base_url, api_key, model_name, system_prompt, user_prompt)
        else:
            completion_text = await _complete_openai(base_url, api_key, model_name, system_prompt, user_prompt)
        # 非空结果视为成功，清零 fail_count（best-effort，空补全不一定是失败）
        if completion_text and config.id is not None and _ke is not None:
            await keypool.report_success(config.id, _ke)
    except Exception:
        logger.exception("[code_completion] LLM 调用失败 user=%s", user.id)
        return success({"completion": "", "error": "补全服务暂时不可用"})
    finally:
        if config.id is not None and _ke is not None:
            await keypool.release(config.id, _ke)

    # 清理：移除可能的 markdown 代码围栏和多余空白
    completion_text = _clean_completion(completion_text)

    return success({"completion": completion_text})


def _clean_completion(text: str) -> str:
    """清理 LLM 返回的补全文本。

    - 移除 markdown 代码围栏（```language ... ```）
    - 移除首尾多余空白
    - 截断到合理长度（最多 500 字符，避免 LLM 续写整段代码）
    """
    if not text:
        return ""
    # 移除代码围栏
    text = text.strip()
    if text.startswith("```"):
        lines = text.split("\n")
        # 移除首行（```language）和末行（```）
        if len(lines) >= 2:
            lines = lines[1:]
            if lines and lines[-1].strip() == "```":
                lines = lines[:-1]
            text = "\n".join(lines)
    # 截断到 500 字符
    if len(text) > 500:
        text = text[:500]
    return text.strip()


async def _post_completion(url: str, headers: dict, body: str, log_tag: str) -> dict | None:
    """非流式补全公共壳：复用连接池发请求，非 200 记日志脱敏并返回 None。"""
    client = await _get_httpx_client(url)
    resp = await client.post(url, headers=headers, content=body)
    if resp.status_code != 200:
        logger.error("[%s] status=%s body=%s", log_tag, resp.status_code, resp.text[:200])
        return None
    return resp.json()


async def _complete_openai(
    base_url: str, api_key: str, model: str, system: str, user: str,
) -> str:
    """OpenAI 兼容协议的非流式补全。"""
    url = f"{base_url}/chat/completions"
    origin = _extract_origin(base_url)
    headers = {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {api_key}",
        "Origin": origin,
        "Referer": origin + "/",
        "User-Agent": BROWSER_UA,
    }
    body = json.dumps({
        "model": model,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ],
        "stream": False,
        "max_tokens": 128,
        "temperature": 0.3,
    })
    data = await _post_completion(url, headers, body, "_complete_openai")
    if data is None:
        return ""
    return data.get("choices", [{}])[0].get("message", {}).get("content", "")


async def _complete_anthropic(
    base_url: str, api_key: str, model: str, system: str, user: str,
) -> str:
    """Anthropic Messages API 的非流式补全。"""
    url = f"{base_url}/v1/messages"
    origin = _extract_origin(base_url)
    headers = {
        "Content-Type": "application/json",
        "x-api-key": api_key,
        "anthropic-version": "2023-06-01",
        "Origin": origin,
        "Referer": origin + "/",
        "User-Agent": BROWSER_UA,
    }
    body = json.dumps({
        "model": model,
        "system": system,
        "messages": [{"role": "user", "content": user}],
        "stream": False,
        "max_tokens": 128,
    })
    data = await _post_completion(url, headers, body, "_complete_anthropic")
    if data is None:
        return ""
    # Anthropic 返回 content 数组，取第一个 text block
    for block in data.get("content", []):
        if block.get("type") == "text":
            return block.get("text", "")
    return ""


async def _complete_google(
    base_url: str, api_key: str, model: str, system: str, user: str,
) -> str:
    """Google Generative Language API 的非流式补全。"""
    url = f"{base_url}/models/{model}:generateContent?key={api_key}"
    origin = _extract_origin(base_url)
    headers = {
        "Content-Type": "application/json",
        "Origin": origin,
        "Referer": origin + "/",
        "User-Agent": BROWSER_UA,
    }
    body = json.dumps({
        "systemInstruction": {"parts": [{"text": system}]},
        "contents": [{"role": "user", "parts": [{"text": user}]}],
        "generationConfig": {"maxOutputTokens": 128, "temperature": 0.3},
    })
    data = await _post_completion(url, headers, body, "_complete_google")
    if data is None:
        return ""
    candidates = data.get("candidates", [])
    if candidates:
        parts = candidates[0].get("content", {}).get("parts", [])
        return "".join(p.get("text", "") for p in parts)
    return ""
