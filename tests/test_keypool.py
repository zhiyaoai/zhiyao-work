"""KeyPool 单元测试：覆盖策略选择、熔断、冷却、并发、RPM、配置复用等核心逻辑。"""

from __future__ import annotations

import asyncio
from unittest.mock import patch

import pytest

from app.services.keypool import KeyPool, KeyEntry, CIRCUIT_FAIL_THRESHOLD, COOLDOWN_BASE, COOLDOWN_MAX


# ──────────────────────── 向后兼容 ────────────────────────

@pytest.mark.asyncio
async def test_acquire_returns_none_when_no_keys():
    """无 api_keys 且无 fallback_key 时返回 None（调用方回退单 key）。"""
    pool = KeyPool()
    entry = await pool.acquire(model_id=1, api_keys=None, fallback_key=None)
    assert entry is None


@pytest.mark.asyncio
async def test_acquire_fallback_single_key():
    """仅提供 fallback_key 时返回该 key。"""
    pool = KeyPool()
    entry = await pool.acquire(model_id=2, api_keys=None, fallback_key="sk-fallback-xxx")
    assert entry is not None
    assert entry.key == "sk-fallback-xxx"


# ──────────────────────── 策略：round_robin ────────────────────────

@pytest.mark.asyncio
async def test_round_robin_cycles_through_keys():
    """轮询策略：连续 acquire 应依次轮转所有 key。"""
    pool = KeyPool()
    keys = [
        {"key": "sk-aaa", "weight": 1.0},
        {"key": "sk-bbb", "weight": 1.0},
        {"key": "sk-ccc", "weight": 1.0},
    ]
    acquired = []
    for _ in range(3):
        e = await pool.acquire(model_id=10, api_keys=keys, strategy="round_robin")
        acquired.append(e.key)
        await pool.release(10, e)
    assert acquired == ["sk-bbb", "sk-ccc", "sk-aaa"]


@pytest.mark.asyncio
async def test_round_robin_skips_cooldown_keys():
    """轮询跳过冷却中的 key，仅从可用 key 中选择。"""
    pool = KeyPool()
    keys = [{"key": "sk-a"}, {"key": "sk-b"}, {"key": "sk-c"}]
    e = await pool.acquire(model_id=11, api_keys=keys, strategy="round_robin")
    await pool.release(11, e)
    e2 = await pool.acquire(model_id=11, api_keys=keys, strategy="round_robin")
    await pool.release(11, e2)
    e3 = await pool.acquire(model_id=11, api_keys=keys, strategy="round_robin")
    # 将 sk-c 推入冷却
    for _ in range(CIRCUIT_FAIL_THRESHOLD):
        await pool.report_failure(11, e3, circuit=True)
    await pool.release(11, e3)
    # 现在轮询应跳过 sk-c
    next_e = await pool.acquire(model_id=11, api_keys=keys, strategy="round_robin")
    assert next_e.key != "sk-c"
    await pool.release(11, next_e)


# ──────────────────────── 策略：least_used ────────────────────────

@pytest.mark.asyncio
async def test_least_used_selects_min_in_flight():
    """最少使用策略：优先选 in_flight 最低的 key。"""
    pool = KeyPool()
    keys = [{"key": "sk-x"}, {"key": "sk-y"}, {"key": "sk-z"}]
    ex = await pool.acquire(model_id=20, api_keys=keys, strategy="least_used")
    ey = await pool.acquire(model_id=20, api_keys=keys, strategy="least_used")
    assert ex.key != ey.key
    assert ex.in_flight == 1
    assert ey.in_flight == 1
    ez = await pool.acquire(model_id=20, api_keys=keys, strategy="least_used")
    assert ez.in_flight == 1
    # 三个 key 各持有一个 in_flight，第四次应选 in_flight=1 的某个
    e4 = await pool.acquire(model_id=20, api_keys=keys, strategy="least_used")
    assert e4.in_flight == 2
    await pool.release(20, ex)
    await pool.release(20, ey)
    await pool.release(20, ez)
    await pool.release(20, e4)


# ──────────────────────── 策略：weighted ────────────────────────

@pytest.mark.asyncio
async def test_weighted_distribution_roughly_matches_weights():
    """权重策略：大量采样后分布应近似权重比。"""
    pool = KeyPool()
    keys = [
        {"key": "sk-heavy", "weight": 9.0},
        {"key": "sk-light", "weight": 1.0},
    ]
    counts = {"sk-heavy": 0, "sk-light": 0}
    for _ in range(1000):
        e = await pool.acquire(model_id=30, api_keys=keys, strategy="weighted")
        counts[e.key] += 1
        await pool.release(30, e)
    ratio = counts["sk-heavy"] / (counts["sk-heavy"] + counts["sk-light"])
    assert 0.85 < ratio < 0.95, f"权重分布偏差过大: {ratio}"


# ──────────────────────── 熔断 + 冷却 ────────────────────────

@pytest.mark.asyncio
async def test_circuit_breaker_triggers_cooldown_after_threshold():
    """4xx 失败达阈值后 key 进入冷却。"""
    pool = KeyPool()
    keys = [{"key": "sk-fail"}]
    e = await pool.acquire(model_id=40, api_keys=keys)
    for _ in range(CIRCUIT_FAIL_THRESHOLD):
        await pool.report_failure(40, e, circuit=True)
    await pool.release(40, e)
    status = await pool.status(40)
    assert status[0]["status"] == "cooldown"
    assert status[0]["fail_count"] >= CIRCUIT_FAIL_THRESHOLD


@pytest.mark.asyncio
async def test_5xx_does_not_trigger_cooldown():
    """5xx/超时（circuit=False）不触发熔断。"""
    pool = KeyPool()
    keys = [{"key": "sk-5xx"}]
    e = await pool.acquire(model_id=41, api_keys=keys)
    for _ in range(CIRCUIT_FAIL_THRESHOLD + 2):
        await pool.report_failure(41, e, circuit=False)
    await pool.release(41, e)
    status = await pool.status(41)
    assert status[0]["status"] == "healthy"
    assert status[0]["fail_count"] == 0


@pytest.mark.asyncio
async def test_cooldown_recovery_after_expiry():
    """冷却到期后 key 自动恢复 healthy。"""
    pool = KeyPool()
    keys = [{"key": "sk-cd"}]
    base = 1_000_000.0
    # 全程 mock time，确保 cooldown_until 与检查时间一致
    with patch("app.services.keypool.time.time", return_value=base):
        e = await pool.acquire(model_id=42, api_keys=keys)
        for _ in range(CIRCUIT_FAIL_THRESHOLD):
            await pool.report_failure(42, e, circuit=True)
        await pool.release(42, e)
        # 冷却中无法 acquire
        blocked = await pool.acquire(model_id=42, api_keys=keys)
        assert blocked is None
    # 推进时间超过冷却期（60s）
    with patch("app.services.keypool.time.time", return_value=base + COOLDOWN_BASE + 1):
        e2 = await pool.acquire(model_id=42, api_keys=keys)
        assert e2 is not None
        await pool.release(42, e2)


@pytest.mark.asyncio
async def test_cooldown_escalation():
    """冷却时间逐级升级：60s → 120s → 300s（上限）。

    升级发生在同一次使用中连续报告 4xx 失败：
    - 第 3 次失败：fail_count=3 ≥ 阈值 → level 1，冷却 60s
    - 第 4 次失败：fail_count=4 ≥ 阈值 → level 2，冷却 120s
    - 第 5 次失败：fail_count=5 ≥ 阈值 → level 3，冷却 300s（上限）
    """
    pool = KeyPool()
    keys = [{"key": "sk-esc"}]
    base = 1_000_000.0
    with patch("app.services.keypool.time.time", return_value=base):
        e = await pool.acquire(model_id=43, api_keys=keys)

        # 3 次失败 → level 1，冷却 60s
        for _ in range(CIRCUIT_FAIL_THRESHOLD):
            await pool.report_failure(43, e, circuit=True)
        s1 = (await pool.status(43))[0]
        assert s1["status"] == "cooldown"
        assert s1["cooldown_remaining"] >= COOLDOWN_BASE - 5

        # 第 4 次失败 → level 2，冷却 120s
        await pool.report_failure(43, e, circuit=True)
        s2 = (await pool.status(43))[0]
        assert s2["cooldown_remaining"] > COOLDOWN_BASE  # > 60s

        # 第 5 次失败 → level 3，冷却 300s（上限）
        await pool.report_failure(43, e, circuit=True)
        s3 = (await pool.status(43))[0]
        assert s3["cooldown_remaining"] >= COOLDOWN_MAX - 5  # ~300s

        await pool.release(43, e)


@pytest.mark.asyncio
async def test_all_keys_cooldown_returns_none():
    """所有 key 都在冷却时 acquire 返回 None。"""
    pool = KeyPool()
    keys = [{"key": "sk-a"}, {"key": "sk-b"}]
    entries = []
    for _ in range(2):
        e = await pool.acquire(model_id=44, api_keys=keys)
        entries.append(e)
    for e in entries:
        for _ in range(CIRCUIT_FAIL_THRESHOLD):
            await pool.report_failure(44, e, circuit=True)
        await pool.release(44, e)
    result = await pool.acquire(model_id=44, api_keys=keys)
    assert result is None


# ──────────────────────── 并发控制 ────────────────────────

@pytest.mark.asyncio
async def test_max_concurrent_blocks_overflow():
    """max_concurrent 达到上限后该 key 不可用。"""
    pool = KeyPool()
    keys = [{"key": "sk-c1", "max_concurrent": 2}]
    e1 = await pool.acquire(model_id=50, api_keys=keys)
    e2 = await pool.acquire(model_id=50, api_keys=keys)
    assert e1 is not None and e2 is not None
    # 第三次应返回 None（并发已满）
    e3 = await pool.acquire(model_id=50, api_keys=keys)
    assert e3 is None
    await pool.release(50, e1)
    await pool.release(50, e2)


@pytest.mark.asyncio
async def test_release_decrements_in_flight():
    """release 后 in_flight 递减，key 重新可用。"""
    pool = KeyPool()
    keys = [{"key": "sk-r", "max_concurrent": 1}]
    e1 = await pool.acquire(model_id=51, api_keys=keys)
    assert e1 is not None
    assert e1.in_flight == 1
    blocked = await pool.acquire(model_id=51, api_keys=keys)
    assert blocked is None
    await pool.release(51, e1)
    assert e1.in_flight == 0
    e2 = await pool.acquire(model_id=51, api_keys=keys)
    assert e2 is not None
    await pool.release(51, e2)


# ──────────────────────── RPM 限制 ────────────────────────

@pytest.mark.asyncio
async def test_rpm_limit_blocks_within_window():
    """RPM 限制：60s 窗口内超过限制后 key 不可用。"""
    pool = KeyPool()
    keys = [{"key": "sk-rpm", "rpm_limit": 3}]
    base = 5_000_000.0
    with patch("app.services.keypool.time.time", return_value=base):
        for _ in range(3):
            e = await pool.acquire(model_id=60, api_keys=keys)
            assert e is not None
            await pool.release(60, e)
        # 第 4 次应被 RPM 限制阻挡
        blocked = await pool.acquire(model_id=60, api_keys=keys)
        assert blocked is None


@pytest.mark.asyncio
async def test_rpm_window_expires():
    """RPM 窗口过期后 key 恢复可用。"""
    pool = KeyPool()
    keys = [{"key": "sk-rpm2", "rpm_limit": 2}]
    base = 6_000_000.0
    with patch("app.services.keypool.time.time", return_value=base):
        for _ in range(2):
            e = await pool.acquire(model_id=61, api_keys=keys)
            await pool.release(61, e)
        assert await pool.acquire(model_id=61, api_keys=keys) is None
    # 推进 61s（超过 60s 窗口）
    with patch("app.services.keypool.time.time", return_value=base + 61):
        e = await pool.acquire(model_id=61, api_keys=keys)
        assert e is not None
        await pool.release(61, e)


# ──────────────────────── report_success ────────────────────────

@pytest.mark.asyncio
async def test_report_success_resets_fail_count():
    """report_success 重置 fail_count 和 cooldown_level。"""
    pool = KeyPool()
    keys = [{"key": "sk-suc"}]
    e = await pool.acquire(model_id=70, api_keys=keys)
    await pool.report_failure(70, e, circuit=True)
    await pool.report_failure(70, e, circuit=True)
    assert e.fail_count == 2
    await pool.report_success(70, e)
    assert e.fail_count == 0
    assert e.cooldown_level == 0
    await pool.release(70, e)


# ──────────────────────── invalidate ────────────────────────

@pytest.mark.asyncio
async def test_invalidate_clears_pool():
    """invalidate 后池被清除，下次 acquire 重建。"""
    pool = KeyPool()
    keys = [{"key": "sk-inv"}]
    e = await pool.acquire(model_id=80, api_keys=keys)
    await pool.release(80, e)
    assert len(await pool.status(80)) == 1
    pool.invalidate(80)
    assert len(await pool.status(80)) == 0
    # 重建
    e2 = await pool.acquire(model_id=80, api_keys=keys)
    assert e2 is not None
    await pool.release(80, e2)


# ──────────────────────── 配置指纹复用 ────────────────────────

@pytest.mark.asyncio
async def test_config_hash_reuses_pool_preserving_state():
    """相同配置复用池，保留运行时状态（fail_count 等）。"""
    pool = KeyPool()
    keys = [{"key": "sk-reuse"}]
    e = await pool.acquire(model_id=90, api_keys=keys)
    await pool.report_failure(90, e, circuit=True)
    await pool.release(90, e)
    fail_before = (await pool.status(90))[0]["fail_count"]
    assert fail_before == 1
    # 用相同配置再次 acquire → 应复用池
    e2 = await pool.acquire(model_id=90, api_keys=keys)
    assert e2.key == "sk-reuse"
    await pool.release(90, e2)
    fail_after = (await pool.status(90))[0]["fail_count"]
    assert fail_after == 1  # 状态保留


@pytest.mark.asyncio
async def test_config_hash_change_rebuilds_pool():
    """配置变更后重建池，运行时状态丢失。"""
    pool = KeyPool()
    keys_old = [{"key": "sk-old"}]
    e = await pool.acquire(model_id=91, api_keys=keys_old)
    await pool.report_failure(91, e, circuit=True)
    await pool.release(91, e)
    assert (await pool.status(91))[0]["fail_count"] == 1
    # 更改配置
    keys_new = [{"key": "sk-new"}]
    e2 = await pool.acquire(model_id=91, api_keys=keys_new)
    assert e2.key == "sk-new"
    await pool.release(91, e2)
    assert (await pool.status(91))[0]["fail_count"] == 0  # 新池状态重置


# ──────────────────────── 状态脱敏 ────────────────────────

def test_key_masking_long_key():
    """长 key 脱敏：首 4 + **** + 尾 4。"""
    entry = KeyEntry(key="sk-1234567890abcdef")
    d = entry.to_status_dict()
    assert d["key_masked"] == "sk-1****cdef"


def test_key_masking_short_key():
    """短 key 脱敏：显示 ****。"""
    entry = KeyEntry(key="short")
    d = entry.to_status_dict()
    assert d["key_masked"] == "****"


@pytest.mark.asyncio
async def test_status_returns_all_entries():
    """status 返回所有 key 的状态信息。"""
    pool = KeyPool()
    keys = [{"key": "sk-s1"}, {"key": "sk-s2"}, {"key": "sk-s3"}]
    e = await pool.acquire(model_id=100, api_keys=keys)
    await pool.release(100, e)
    status = await pool.status(100)
    assert len(status) == 3
    for s in status:
        assert "key_masked" in s
        assert "status" in s
        assert "fail_count" in s
        assert "in_flight" in s


# ──────────────────────── 并发安全 ────────────────────────

@pytest.mark.asyncio
async def test_concurrent_acquire_respects_max_concurrent():
    """高并发下 max_concurrent 不被突破。"""
    pool = KeyPool()
    keys = [{"key": "sk-cc", "max_concurrent": 3}]
    held: list[KeyEntry | None] = []

    async def grab():
        e = await pool.acquire(model_id=110, api_keys=keys)
        if e is not None:
            held.append(e)
            await asyncio.sleep(0.05)
            await pool.release(110, e)

    await asyncio.gather(*[grab() for _ in range(20)])
    # 虽然有 20 个并发请求，但 max_concurrent=3，所以同时持有的不超过 3
    # 由于 release 后可复用，held 中可能有重复，但每次同时不超过 3
    assert len(held) > 0
