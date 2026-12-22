"""模型多 API Key 池：负载均衡 + 熔断 + 冷却 + 并发控制 + RPM 限制。

接入点：
- chat.py: 对话流式转发前 acquire，stream 结束/异常时 release/report
- canvas_executor.py: _get_executor 构造 Provider 前 acquire，节点执行后 release

向后兼容：模型未配置 api_keys（为空）时，acquire 返回 None，调用方回退到 config.api_key。

熔断策略：
- 4xx（key 失效/额度耗尽）：fail_count += 1，达阈值 → 冷却（升级退避 60s→120s→300s）
- 5xx / 超时 / 连接错误：不计熔断（供应商问题），可 failover 到其他 key 重试
- 冷却到期自动恢复 healthy，fail_count 清零
"""

from __future__ import annotations

import asyncio
import random
import time
from dataclasses import dataclass, field
from typing import Literal

from app.database import AsyncSessionLocal
from app.models.key_health import KeyCallLog

KeyStatus = Literal["healthy", "unhealthy", "cooldown"]

CIRCUIT_FAIL_THRESHOLD = 3
COOLDOWN_BASE = 60
COOLDOWN_MAX = 300
COOLDOWN_STEPS = (COOLDOWN_BASE, COOLDOWN_BASE * 2, COOLDOWN_MAX)  # 升级退避：60s → 120s → 300s
RPM_WINDOW = 60


@dataclass
class KeyEntry:
    """单个 API Key 的运行时状态。"""

    key: str
    weight: float = 1.0
    max_concurrent: int | None = None
    rpm_limit: int | None = None
    index: int = 0
    status: KeyStatus = "healthy"
    fail_count: int = 0
    cooldown_until: float = 0.0
    cooldown_level: int = 0
    in_flight: int = 0
    _request_times: list[float] = field(default_factory=list)

    def is_available(self, now: float) -> bool:
        """是否可用：健康 + 未冷却 + 未超并发 + 未超 RPM。冷却到期自动恢复。"""
        if self.status == "cooldown":
            if now >= self.cooldown_until:
                self.status = "healthy"
                self.fail_count = 0
                self.cooldown_level = 0
            else:
                return False
        if self.status == "unhealthy":
            return False
        if self.max_concurrent is not None and self.in_flight >= self.max_concurrent:
            return False
        if self.rpm_limit is not None:
            self._prune_rpm(now)
            if len(self._request_times) >= self.rpm_limit:
                return False
        return True

    def _prune_rpm(self, now: float) -> None:
        cutoff = now - RPM_WINDOW
        self._request_times = [t for t in self._request_times if t > cutoff]

    def mark_used(self, now: float) -> None:
        if self.rpm_limit is not None:
            self._prune_rpm(now)
            self._request_times.append(now)

    def to_status_dict(self) -> dict:
        """供 admin 仪表盘查看（脱敏 key，仅显示首尾 4 位）。"""
        now = time.time()
        if len(self.key) > 8:
            masked = self.key[:4] + "****" + self.key[-4:]
        else:
            masked = "****"
        return {
            "key_masked": masked,
            "weight": self.weight,
            "max_concurrent": self.max_concurrent,
            "rpm_limit": self.rpm_limit,
            "index": self.index,
            "status": self.status,
            "fail_count": self.fail_count,
            "cooldown_remaining": max(0, int(self.cooldown_until - now)) if self.status == "cooldown" else 0,
            "in_flight": self.in_flight,
            "rpm_used": len(self._request_times),
        }


class _ModelKeyPool:
    """单个模型的 Key 池（内部类）。"""

    def __init__(self, model_id: int | str, strategy: str, entries: list[KeyEntry]) -> None:
        self.model_id = model_id
        self.strategy = strategy
        self.entries = entries
        self._rr_cursor = 0
        self._lock = asyncio.Lock()
        self.config_hash: int = 0

    async def acquire(self) -> KeyEntry | None:
        """选择一个可用 key。返回 None 表示无可用 key（调用方回退单 key）。"""
        async with self._lock:
            now = time.time()
            available = [e for e in self.entries if e.is_available(now)]
            if not available:
                return None
            entry = self._select(available)
            entry.in_flight += 1
            entry.mark_used(now)
            return entry

    def _select(self, available: list[KeyEntry]) -> KeyEntry:
        if self.strategy == "least_used":
            return min(available, key=lambda e: e.in_flight)
        if self.strategy == "weighted":
            total = sum(e.weight for e in available)
            r = random.uniform(0, total)
            upto = 0.0
            for e in available:
                upto += e.weight
                if upto >= r:
                    return e
            return available[-1]
        n = len(self.entries)
        for _ in range(n):
            self._rr_cursor = (self._rr_cursor + 1) % n
            if self.entries[self._rr_cursor] in available:
                return self.entries[self._rr_cursor]
        return available[0]

    async def release(self, entry: KeyEntry | None) -> None:
        if entry is None:
            return
        async with self._lock:
            entry.in_flight = max(0, entry.in_flight - 1)

    async def report_failure(self, entry: KeyEntry | None, circuit: bool) -> None:
        """报告失败。circuit=True（4xx key 问题）触发熔断计数；False（5xx/超时）不熔断。"""
        if entry is None:
            return
        async with self._lock:
            if circuit:
                entry.fail_count += 1
                if entry.fail_count >= CIRCUIT_FAIL_THRESHOLD:
                    entry.cooldown_level = min(entry.cooldown_level + 1, len(COOLDOWN_STEPS))
                    cooldown = COOLDOWN_STEPS[entry.cooldown_level - 1]
                    entry.cooldown_until = time.time() + cooldown
                    entry.status = "cooldown"

    async def report_success(self, entry: KeyEntry | None) -> None:
        if entry is None:
            return
        async with self._lock:
            entry.fail_count = 0
            entry.cooldown_level = 0

    def status(self) -> list[dict]:
        return [e.to_status_dict() for e in self.entries]


def _hash_config(api_keys: list[dict] | None, strategy: str, fallback_key: str | None) -> int:
    """计算配置指纹：配置未变则复用已有池（保留运行时状态），变更则重建。"""
    parts: list[str] = []
    if api_keys:
        for k in sorted(api_keys, key=lambda x: x.get("key", "")):
            parts.append(f"{k.get('key')}|{k.get('weight', 1.0)}|{k.get('max_concurrent')}|{k.get('rpm_limit')}")
    elif fallback_key:
        parts.append(fallback_key)
    parts.append(strategy or "round_robin")
    return hash(tuple(parts))


async def _record_call(
    model_id: int | str,
    entry: KeyEntry,
    success: bool,
    error_type: str | None = None,
) -> None:
    """异步记录 Key 调用日志（fire-and-forget，异常不阻塞主流程）。"""
    try:
        mid = int(model_id) if str(model_id).isdigit() else 0
        masked = entry.to_status_dict()["key_masked"]
        async with AsyncSessionLocal() as db:
            db.add(KeyCallLog(
                model_config_id=mid,
                key_index=entry.index,
                key_masked=masked,
                success=success,
                error_type=error_type,
            ))
            await db.commit()
    except Exception:
        pass


class KeyPool:
    """全局 Key 池管理器（单例）。按 model_id 维护各模型的 Key 池。"""

    def __init__(self) -> None:
        self._pools: dict[str, _ModelKeyPool] = {}
        self._lock = asyncio.Lock()

    async def acquire(
        self,
        model_id: int | str,
        api_keys: list[dict] | None = None,
        strategy: str = "round_robin",
        fallback_key: str | None = None,
    ) -> KeyEntry | None:
        """获取一个可用 key。返回 None 时调用方回退到 config.api_key 单 key。"""
        pool = await self._get_or_build(model_id, api_keys, strategy, fallback_key)
        if pool is None:
            return None
        return await pool.acquire()

    async def release(self, model_id: int | str, entry: KeyEntry | None) -> None:
        pool = self._pools.get(str(model_id))
        if pool:
            await pool.release(entry)

    async def report_failure(
        self, model_id: int | str, entry: KeyEntry | None, circuit: bool
    ) -> None:
        pool = self._pools.get(str(model_id))
        if pool:
            await pool.report_failure(entry, circuit)
        if entry is not None:
            await _record_call(model_id, entry, False, "4xx" if circuit else "5xx")

    async def report_success(self, model_id: int | str, entry: KeyEntry | None) -> None:
        pool = self._pools.get(str(model_id))
        if pool:
            await pool.report_success(entry)
        if entry is not None:
            await _record_call(model_id, entry, True)

    async def status(self, model_id: int | str) -> list[dict]:
        """获取某模型所有 key 的健康状态（供 admin 仪表盘）。"""
        pool = self._pools.get(str(model_id))
        return pool.status() if pool else []

    def invalidate(self, model_id: int | str) -> None:
        """配置变更后使缓存的池失效，下次 acquire 重建。"""
        self._pools.pop(str(model_id), None)

    async def _get_or_build(
        self,
        model_id: int | str,
        api_keys: list[dict] | None,
        strategy: str,
        fallback_key: str | None,
    ) -> _ModelKeyPool | None:
        key = str(model_id)
        config_hash = _hash_config(api_keys, strategy, fallback_key)
        async with self._lock:
            pool = self._pools.get(key)
            if pool is not None and pool.config_hash == config_hash:
                return pool
            entries = self._build_entries(api_keys, fallback_key)
            if not entries:
                return None
            pool = _ModelKeyPool(model_id, strategy or "round_robin", entries)
            pool.config_hash = config_hash
            self._pools[key] = pool
            return pool

    @staticmethod
    def _build_entries(
        api_keys: list[dict] | None, fallback_key: str | None
    ) -> list[KeyEntry]:
        if api_keys:
            entries = []
            for i, k in enumerate(api_keys):
                if not k.get("key"):
                    continue
                entries.append(
                    KeyEntry(
                        key=k["key"],
                        weight=float(k.get("weight", 1.0)),
                        max_concurrent=k.get("max_concurrent"),
                        rpm_limit=k.get("rpm_limit"),
                        index=i,
                    )
                )
            return entries
        if fallback_key:
            return [KeyEntry(key=fallback_key, index=0)]
        return []


keypool = KeyPool()
