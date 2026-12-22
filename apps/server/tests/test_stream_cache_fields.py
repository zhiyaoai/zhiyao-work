"""缓存字段链路单测（PRD 20261102 A1-A3）。

覆盖：
- _extract_cached_tokens 三协议字段映射（OpenAI/GLM、DeepSeek 专有、Anthropic、
  中转网关简化字段）+ 全缺失降级 0 + 非法输入防御
- 三适配器 parse_chunk → usage_cached 累积（OpenAI usage chunk / Anthropic
  message_start / Google usageMetadata）
- OpenAI 请求体 prompt_cache_key 会话亲和键（conv_id 有/无两分支）
- done 事件 usage 透传 cached_tokens（stream_chat 壳）
"""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from app.api.client.chat import (
    _extract_cached_tokens,
    _GoogleStreamAdapter,
    _OpenAIStreamAdapter,
    _AnthropicStreamAdapter,
)
from app.services.llm_stream import StreamResult


# ──────────────────────── A1: _extract_cached_tokens 字段映射 ────────────────────────

def test_extract_openai_style_cached_tokens():
    """OpenAI / GLM 官方口径：prompt_tokens_details.cached_tokens。"""
    usage = {"prompt_tokens": 59699, "completion_tokens": 1105,
             "prompt_tokens_details": {"cached_tokens": 43210}}
    assert _extract_cached_tokens(usage) == 43210


def test_extract_deepseek_proprietary_field():
    """DeepSeek 官方专有字段：prompt_cache_hit_tokens。"""
    usage = {"prompt_tokens": 30000, "prompt_cache_hit_tokens": 28000,
             "prompt_cache_miss_tokens": 2000}
    assert _extract_cached_tokens(usage) == 28000


def test_extract_anthropic_field():
    """Anthropic：cache_read_input_tokens。"""
    usage = {"input_tokens": 1000, "output_tokens": 50,
             "cache_read_input_tokens": 800, "cache_creation_input_tokens": 200}
    assert _extract_cached_tokens(usage) == 800


def test_extract_gateway_simplified_field():
    """部分中转网关的简化字段：cache_hit_tokens。"""
    usage = {"prompt_tokens": 9000, "cache_hit_tokens": 7000}
    assert _extract_cached_tokens(usage) == 7000


def test_extract_priority_anthropic_first():
    """多字段同现时按候选序取第一个非零值（Anthropic 主字段优先）。"""
    usage = {"cache_read_input_tokens": 100,
             "prompt_tokens_details": {"cached_tokens": 200},
             "prompt_cache_hit_tokens": 300}
    assert _extract_cached_tokens(usage) == 100


def test_extract_missing_all_fields_returns_zero():
    """全缺失 = 0（网关不透传，链路降级为无缓存——行为与旧版一致）。"""
    assert _extract_cached_tokens({"prompt_tokens": 100, "completion_tokens": 5}) == 0
    assert _extract_cached_tokens({}) == 0


def test_extract_defensive_inputs():
    """非法输入防御：非 dict / None 值 / 零值 / 负数 / 非数值全返回 0。"""
    assert _extract_cached_tokens(None) == 0
    assert _extract_cached_tokens("not-a-dict") == 0
    # prompt_tokens_details 非 dict（网关异常数据）
    assert _extract_cached_tokens({"prompt_tokens_details": "bad"}) == 0
    # 0 与 None 与字符串与负数都不是有效命中
    assert _extract_cached_tokens({"prompt_cache_hit_tokens": 0}) == 0
    assert _extract_cached_tokens({"prompt_cache_hit_tokens": None}) == 0
    assert _extract_cached_tokens({"prompt_cache_hit_tokens": "500"}) == 0
    assert _extract_cached_tokens({"prompt_cache_hit_tokens": -5}) == 0


def test_extract_accepts_float():
    """浮点命中数转 int（部分网关回传 float）。"""
    assert _extract_cached_tokens({"cache_hit_tokens": 123.9}) == 123


# ──────────────────────── A1: 适配器接入统一映射 ────────────────────────

def _make_openai_adapter(conv_id: int | None = 42) -> _OpenAIStreamAdapter:
    """构造 OpenAI 适配器（payload/config 最小 stub——适配器只读固定属性）。"""
    payload = SimpleNamespace(
        tools=None, tool_choice=None, enable_thinking=False,
        temperature=0.7, max_tokens=None, parallel_tool_calls=None,
        messages=[],
    )
    config = SimpleNamespace(max_tokens=16384)
    return _OpenAIStreamAdapter("https://api.example.com", "sk-test", "gpt-test",
                                payload, config, conv_id)


def test_openai_adapter_usage_chunk_accumulates_cached():
    """OpenAI 适配器：usage chunk 的 DeepSeek 专有字段经统一映射累积。"""
    adapter = _make_openai_adapter()
    chunk = json.dumps({"choices": [], "usage": {
        "prompt_tokens": 30000, "completion_tokens": 100,
        "prompt_cache_hit_tokens": 28000,
    }})
    adapter.parse_chunk(chunk)
    assert adapter.usage_input == 30000
    assert adapter.usage_output == 100
    assert adapter.usage_cached == 28000
    result = adapter.result()
    assert result.usage_cached == 28000


def _make_anthropic_adapter() -> _AnthropicStreamAdapter:
    payload = SimpleNamespace(
        messages=[SimpleNamespace(role="user", content="hi", images=None,
                                  tool_calls=None)],
        tools=None, max_tokens=None, temperature=0.7,
    )
    config = SimpleNamespace(max_tokens=16384)
    return _AnthropicStreamAdapter("https://api.example.com", "sk-test",
                                   "claude-test", payload, config)


def test_anthropic_adapter_message_start_cached():
    """Anthropic 适配器：message_start 的 cache_read_input_tokens 经统一映射累积。"""
    adapter = _make_anthropic_adapter()
    chunk = json.dumps({
        "type": "message_start",
        "message": {"usage": {"input_tokens": 1000,
                              "cache_read_input_tokens": 800}},
    })
    adapter.parse_chunk(chunk)
    assert adapter.usage_input == 1000
    assert adapter.usage_cached == 800
    assert adapter.result().usage_cached == 800


def test_anthropic_adapter_openai_style_field_via_gateway():
    """Anthropic 适配器：中转网关注入 OpenAI 风格字段也能命中（统一映射收益）。"""
    adapter = _make_anthropic_adapter()
    chunk = json.dumps({
        "type": "message_start",
        "message": {"usage": {"input_tokens": 1000,
                              "prompt_tokens_details": {"cached_tokens": 600}}},
    })
    adapter.parse_chunk(chunk)
    assert adapter.usage_cached == 600


def _make_google_adapter() -> _GoogleStreamAdapter:
    payload = SimpleNamespace(
        messages=[SimpleNamespace(role="user", content="hi", images=None)],
        max_tokens=None, temperature=0.7,
    )
    config = SimpleNamespace(max_tokens=16384)
    return _GoogleStreamAdapter("https://api.example.com", "sk-test",
                                "gemini-test", payload, config)


def test_google_adapter_native_protocol_zero_cached():
    """Google 原生协议无缓存字段 → usage_cached 恒 0（降级行为）。"""
    adapter = _make_google_adapter()
    chunk = json.dumps({
        "usageMetadata": {"promptTokenCount": 500, "candidatesTokenCount": 20},
        "candidates": [],
    })
    adapter.parse_chunk(chunk)
    assert adapter.usage_cached == 0
    assert adapter.result().usage_cached == 0


def test_google_adapter_gateway_injected_openai_field():
    """Google 适配器：中转网关注入 OpenAI 风格缓存字段也能命中（规范层统一）。"""
    adapter = _make_google_adapter()
    chunk = json.dumps({
        "usageMetadata": {"promptTokenCount": 500,
                          "prompt_tokens_details": {"cached_tokens": 400}},
        "candidates": [],
    })
    adapter.parse_chunk(chunk)
    assert adapter.usage_cached == 400


# ──────────────────────── A3: prompt_cache_key 会话亲和键 ────────────────────────

def test_openai_request_body_has_prompt_cache_key():
    """conv_id 存在时请求体携带 prompt_cache_key（OpenAI extended caching 亲和键）。"""
    adapter = _make_openai_adapter(conv_id=42)
    _, _, body = adapter.build()
    data = json.loads(body)
    assert data["prompt_cache_key"] == "conv-42"
    assert data["conversation_id"] == "42"


def test_openai_request_body_no_cache_key_without_conv():
    """conv_id=None（不保存的请求）不携带 prompt_cache_key/conversation_id。"""
    adapter = _make_openai_adapter(conv_id=None)
    _, _, body = adapter.build()
    data = json.loads(body)
    assert "prompt_cache_key" not in data
    assert "conversation_id" not in data


# ──────────────────────── A2: done 事件透传 cached_tokens ────────────────────────

class _FakeResponse:
    """httpx 流式响应替身：回放固定 SSE 行，恒 200。"""

    status_code = 200

    def __init__(self, lines: list[str]):
        self._lines = lines

    async def aread(self) -> bytes:
        return b""

    async def aiter_lines(self):
        for line in self._lines:
            yield line


class _FakeStreamCtx:
    def __init__(self, response: _FakeResponse):
        self._response = response

    async def __aenter__(self):
        return self._response

    async def __aexit__(self, *exc):
        return False


class _FakeHttpClient:
    def __init__(self, lines: list[str]):
        self._lines = lines

    def stream(self, method, url, headers=None, content=None):
        return _FakeStreamCtx(_FakeResponse(self._lines))


@pytest.mark.asyncio
async def test_done_event_carries_cached_tokens(monkeypatch):
    """端到端：stream_chat 壳消费 fake SSE 流，done 事件 usage 三字段齐全。

    A2 断点修复的核心断言——此前服务端已从网关解析出缓存命中数并折算计费，
    但 done 事件 usage 只带 prompt/completion，前端永远拿不到 cached_tokens。
    """
    import logging

    from app.services import llm_stream

    # OpenAI 流：两个内容 chunk + 一个带 DeepSeek 专有缓存字段的 usage chunk
    lines = [
        'data: {"choices":[{"delta":{"content":"he"}}]}',
        'data: {"choices":[{"delta":{"content":"llo"}}]}',
        'data: {"choices":[],"usage":{"prompt_tokens":30000,'
        '"completion_tokens":100,"prompt_cache_hit_tokens":28000}}',
        'data: [DONE]',
    ]
    async def _fake_client(url):
        return _FakeHttpClient(lines)

    monkeypatch.setattr(llm_stream, "_get_httpx_client", _fake_client)

    adapter = _make_openai_adapter(conv_id=1)
    adapter.stop_on_done = True

    async def _save(result):
        return 1, 999, False

    events = []
    async for raw in llm_stream.stream_chat(
        adapter, conv_id=1, model_id=None, key_entry=None,
        save_result=_save, log=logging.getLogger("test"),
    ):
        text = raw.decode("utf-8") if isinstance(raw, bytes) else raw
        for line in text.strip().split("\n"):
            if line.startswith("data: "):
                events.append(json.loads(line[6:]))

    # StopIteration 不能跨 async 边界（PEP 479），用循环找 done 事件
    done = None
    for e in events:
        if e.get("done") is True:
            done = e
            break
    assert done is not None, f"未捕获 done 事件，events={events}"
    assert done["usage"]["prompt_tokens"] == 30000
    assert done["usage"]["completion_tokens"] == 100
    # A2 核心断言：cached_tokens 透传给前端
    assert done["usage"]["cached_tokens"] == 28000
    assert done["credits"] == 999
