"""简单令牌桶限流中间件。

按 user_id（已认证）或客户端 IP（未认证）维度限流：
  - chat/stream 流式接口：每用户最多 3 个并发流，每秒最多 2 次新请求
  - 其他接口：每分钟 60 次
不依赖第三方限流库，仅用 asyncio.Lock + dict 实现（单进程内有效）。
"""

from __future__ import annotations

import asyncio
import json
import time

import jwt

from app.config import settings

# 流式接口路径后缀（完整路径形如 /api/client/chat/stream）
_STREAM_PATH_SUFFIX = "/chat/stream"
# 限流参数
_MAX_CONCURRENT_STREAMS = 3
_MAX_STREAM_PER_SECOND = 2
_MAX_REQUESTS_PER_MINUTE = 60
# 时间窗口（秒）
_SECOND_WINDOW = 1.0
_MINUTE_WINDOW = 60.0


def _new_bucket() -> dict:
    """新建一个限流桶：concurrent 记录当前并发流数，sec/min 记录时间戳。"""
    return {"concurrent": 0, "sec": [], "min": []}


def _prune(bucket: dict, now: float) -> None:
    """剔除超过时间窗口的过期时间戳，控制桶体积。"""
    bucket["sec"] = [t for t in bucket["sec"] if now - t < _SECOND_WINDOW]
    bucket["min"] = [t for t in bucket["min"] if now - t < _MINUTE_WINDOW]


def _is_bucket_idle(bucket: dict) -> bool:
    """判断桶是否空闲（可安全删除以回收内存）。

    空闲条件：无并发流 + 秒级窗口为空 + 分钟窗口为空。
    在 _prune 之后调用，确保过期时间戳已清理。
    """
    return bucket["concurrent"] == 0 and not bucket["sec"] and not bucket["min"]


def _get_header(scope: dict, name: bytes) -> bytes | None:
    """从 ASGI scope 读取指定请求头（大小写不敏感）。"""
    try:
        raw = scope.get("headers") or []
        for k, v in raw:
            if k.lower() == name:
                return v
    except Exception:
        return None
    return None


def _identify(scope: dict) -> str:
    """识别限流桶键：优先用 JWT 中的 user_id（验签），未认证或解析失败回退 IP。"""
    # 客户端 IP（scope["client"] = (host, port)）
    client = scope.get("client") or ("", 0)
    ip = client[0] or "unknown"

    auth = _get_header(scope, b"authorization")
    if auth and auth.startswith(b"Bearer "):
        token = auth[7:].decode("utf-8", errors="ignore")
        try:
            # 验签解码：伪造 token 无法通过，避免限流被绕过
            payload = jwt.decode(
                token,
                settings.JWT_SECRET_KEY,
                algorithms=[settings.JWT_ALGORITHM],
            )
            sub = payload.get("sub")
            if sub:
                return f"user:{sub}"
        except Exception:
            # token 无效/过期：按未认证处理，下游 get_current_user 会进一步拒绝
            pass
    return f"ip:{ip}"


class RateLimitMiddleware:
    """ASGI 限流中间件（纯 ASGI，避免 BaseHTTPMiddleware 对流式响应的缓冲）。"""

    def __init__(self, app) -> None:
        self.app = app
        # 单把异步锁：临界区极短（仅 dict 读写），单锁即可
        self._lock = asyncio.Lock()
        # 桶键 -> 桶状态字典
        self._buckets: dict[str, dict] = {}

    async def __call__(self, scope: dict, receive, send) -> None:
        # 非 HTTP 请求（如 WebSocket / lifespan）直接放行
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        path = scope.get("path", "") or ""
        is_stream = path.endswith(_STREAM_PATH_SUFFIX)
        key = _identify(scope)
        now = time.monotonic()

        # ---- 临界区：判定并更新计数（仅持锁做 dict 操作，不阻塞 app 调用）----
        decision = "ok"
        async with self._lock:
            bucket = self._buckets.get(key)
            if bucket is None:
                bucket = _new_bucket()
                self._buckets[key] = bucket
            _prune(bucket, now)

            if is_stream:
                # 流式：并发流数 + 每秒新建数双限制
                if bucket["concurrent"] >= _MAX_CONCURRENT_STREAMS:
                    decision = "并发流数超限（每用户最多 3 个）"
                elif len(bucket["sec"]) >= _MAX_STREAM_PER_SECOND:
                    decision = "新建流频率超限（每秒最多 2 次）"
                else:
                    bucket["concurrent"] += 1
                    bucket["sec"].append(now)
                    bucket["min"].append(now)
            else:
                # 普通接口：每分钟 60 次
                if len(bucket["min"]) >= _MAX_REQUESTS_PER_MINUTE:
                    decision = "请求频率超限（每分钟最多 60 次）"
                else:
                    bucket["min"].append(now)

            # 清理空闲桶：_prune 后若桶完全空闲则从字典移除，防止长期运行内存泄漏
            if _is_bucket_idle(bucket):
                self._buckets.pop(key, None)

        if decision != "ok":
            await self._reject(send, decision)
            return

        # ---- 调用下游应用；流式请求结束后回收并发计数 ----
        try:
            await self.app(scope, receive, send)
        finally:
            if is_stream:
                async with self._lock:
                    b = self._buckets.get(key)
                    if b and b["concurrent"] > 0:
                        b["concurrent"] -= 1
                    # 回收并发计数后清理空闲桶，防止长期运行内存泄漏
                    if b and _is_bucket_idle(b):
                        self._buckets.pop(key, None)

    async def _reject(self, send, reason: str) -> None:
        """构造 429 JSON 响应并返回。"""
        body = json.dumps(
            {"code": 429, "message": f"请求过于频繁：{reason}"},
            ensure_ascii=False,
        ).encode("utf-8")
        await send(
            {
                "type": "http.response.start",
                "status": 429,
                "headers": [
                    (b"content-type", b"application/json; charset=utf-8"),
                    (b"cache-control", b"no-store"),
                ],
            }
        )
        await send({"type": "http.response.body", "body": body})
