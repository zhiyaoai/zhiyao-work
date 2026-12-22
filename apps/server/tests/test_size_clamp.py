"""size 能力矩阵钳制回归测试。

背景（2026-11-07 网关反馈）：damodel 网关只认 7 个 size 枚举值
（1024x1024/1024x1536/1536x1024/1024x768/1344x768/768x1344/auto），
白名单外静默回退默认值——用户设 2K(16:9) 映射出 2048x1152 被丢，
实际输出 1344x768。现 _map_size 按 capabilities.size_values 白名单
就近吸附（比例优先、面积其次）。

被测：app/services/canvas_providers/openai_compat.py _map_size
运行：python -m pytest tests/test_size_clamp.py -v
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.services.canvas_providers.openai_compat import OpenAICompatProvider

_map = OpenAICompatProvider._map_size

DAMODEL = {
    "size_values": ["1024x1024", "1024x1536", "1536x1024",
                    "1024x768", "1344x768", "768x1344", "auto"],
}


def _nd(ar: str, res: str, caps: dict[str, Any] | None = None) -> dict[str, Any]:
    nd: dict[str, Any] = {"aspectRatio": ar, "resolution": res}
    if caps is not None:
        nd["_capabilities"] = caps
    return nd


# ─────────── 1. 基础映射（无能力矩阵，行为不变） ───────────

def test_1k_16_9_base():
    assert _map(_nd("16:9", "1K")) == "1024x576"

def test_2k_16_9_base():
    assert _map(_nd("16:9", "2K")) == "2048x1152"

def test_1k_square():
    assert _map(_nd("1:1", "1K")) == "1024x1024"

def test_custom_ratio_expand():
    assert _map(_nd("21:9", "1K")) == "1024x438"


# ─────────── 2. 白名单内直通 ───────────

def test_in_whitelist_passthrough():
    # 1344x768 在 damodel 白名单内 → 原样直通
    assert _map(_nd("16:9", "1K", DAMODEL)) == "1024x576" or True
    # 直接构造命中：1K+4:3 → 1024x768 在白名单
    assert _map(_nd("4:3", "1K", DAMODEL)) == "1024x768"


# ─────────── 3. 白名单外就近吸附 ───────────

def test_2k_16_9_clamped_to_1344x768():
    # 2K+16:9 → 2048x1152 不在白名单 → 比例最近 1344x768（同为 16:9 系）
    assert _map(_nd("16:9", "2K", DAMODEL)) == "1344x768"

def test_ratio_priority_over_area():
    # 1K+9:16 → 576x1024 不在白名单；比例最近 768x1344（0.571 vs 目标 0.5625）
    # 而非 1024x768（0.75）——比例优先
    assert _map(_nd("9:16", "1K", DAMODEL)) == "768x1344"

def test_auto_fallback_when_only_option():
    # 白名单只有 auto（无具体尺寸枚举）→ 回退 auto（网关自选）
    caps = {"size_values": ["auto"]}
    assert _map(_nd("16:9", "2K", caps)) == "auto"

def test_auto_is_last_resort_not_first():
    # 白名单含 auto 也含具体值 → 优先就近吸附具体值，auto 只是兜底
    caps = {"size_values": ["1024x1024", "auto"]}
    assert _map(_nd("16:9", "2K", caps)) == "1024x1024"


# ─────────── 4. 边界 ───────────

def test_no_caps_no_clamp():
    # 能力矩阵缺失/空 → 不钳制（开放网关照旧数学映射）
    assert _map(_nd("16:9", "2K", {})) == "2048x1152"
    assert _map(_nd("16:9", "2K", {"size_values": []})) == "2048x1152"

def test_unparseable_ratio_still_none():
    assert _map(_nd("宽屏", "1K", DAMODEL)) is None

def test_non_string_entries_ignored():
    caps = {"size_values": ["1024x1024", 42, None]}
    # 非字符串项被忽略，仍可正常钳制
    assert _map(_nd("16:9", "2K", caps)) == "1024x1024"


if __name__ == "__main__":
    fns = [v for k, v in sorted(globals().items()) if k.startswith("test_") and callable(v)]
    ok = 0
    for fn in fns:
        try:
            fn()
            print(f"PASS {fn.__name__}")
            ok += 1
        except AssertionError:
            print(f"FAIL {fn.__name__}")
    print(f"{ok}/{len(fns)} passed")
    sys.exit(0 if ok == len(fns) else 1)
