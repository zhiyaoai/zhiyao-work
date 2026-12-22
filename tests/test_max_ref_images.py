"""参考图上限动态化回归测试（2026-11-09）。

背景：图生图 image 数组上限原硬编码 3（edit_images[:3] 静默截断，绑定区
声明与实际上传不一致——模型按声明找未上传的图）。现改为
capabilities.max_ref_images 动态配置（默认 8），超限时同步裁剪发送副本
的绑定区声明与正文 @图片N 引用（_prune_ref_lines，只改发送副本不动真源）。

被测：
- app/services/canvas_providers/base.py::_prune_ref_lines
- app/services/canvas_providers/openai_compat.py 间接（截断时机与顺序：
  collect_ref_images 对账在前——注意本测试直接测 _gen_image 的截断层
  需 mock httpx，此处聚焦纯函数 _prune_ref_lines 与默认值解析）

运行：python -m pytest tests/test_max_ref_images.py -v
      或 python tests/test_max_ref_images.py（直跑逐用例打印 PASS）
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.services.canvas_providers.base import _prune_ref_lines


PROMPT_5REFS = (
    "图片1是角色：主角\n"
    "图片2是道具（相似度80%）：iPhone 16 Pro Max\n"
    "图片3是场景：雨夜街头\n"
    "图片4是参考图：构图参考\n"
    "图片5是风格：赛博朋克霓虹\n"
    "正文：@图片1 站在 @图片3 的街道上，手持 @图片2，画风参考 @图片5，"
    "布局参考 @图片4，氛围压抑。"
)


def test_prune_drops_over_limit_decls():
    """超限声明行被删，限内声明保留"""
    out = _prune_ref_lines(PROMPT_5REFS, 3)
    assert "图片1是角色" in out
    assert "图片3是场景" in out
    assert "图片4是参考图" not in out
    assert "图片5是风格" not in out


def test_prune_cleans_dangling_refs():
    """正文指向被删编号的 @引用被清洗，限内引用保留"""
    out = _prune_ref_lines(PROMPT_5REFS, 3)
    assert "@图片1" in out
    assert "@图片3" in out
    assert "@图片2" in out
    assert "@图片4" not in out
    assert "@图片5" not in out


def test_prune_note_inserted():
    """绑定区尾部（首条正文行之前）插入截断提示行（模型可感知，非静默）"""
    out = _prune_ref_lines(PROMPT_5REFS, 3)
    assert "超出模型上限" in out
    lines = out.split("\n")
    note_idx = [i for i, ln in enumerate(lines) if ln.startswith("（提示：参考图超出")]
    body_idx = [i for i, ln in enumerate(lines) if ln.startswith("正文：")]
    assert note_idx, "提示行缺失"
    assert body_idx, "正文行缺失"
    # 提示行紧跟保留的绑定区之后、正文之前
    assert note_idx[0] < body_idx[0]
    assert lines[note_idx[0] - 1].startswith("图片3是场景")


def test_prune_noop_within_limit():
    """未超限：原样返回（幂等）"""
    assert _prune_ref_lines(PROMPT_5REFS, 8) == PROMPT_5REFS
    assert _prune_ref_lines(PROMPT_5REFS, 5) == PROMPT_5REFS


def test_prune_boundaries():
    """恰好等于上限不截断；上限=1 只留图片1"""
    out = _prune_ref_lines(PROMPT_5REFS, 1)
    assert "图片1是角色" in out
    assert "图片2是道具" not in out
    assert "@图片1" in out
    assert "@图片2" not in out


def test_prune_body_only_lines_untouched():
    """正文里同格式的行不误删（只认头部连续绑定区）"""
    prompt = (
        "图片1是角色：主角\n"
        "图片2是风格：赛博朋克\n"
        "\n"
        "剧情设定：\n"
        "图片3是参考图：这是用户正文里手写的一行（非绑定区）\n"
    )
    out = _prune_ref_lines(prompt, 1)
    # 头部图片2 被删；正文里的“图片3是参考图”行不是 @引用也不是头部声明，原样保留
    assert "图片2是风格" not in out
    assert "这是用户正文里手写的一行" in out


def test_prune_numeric_no_not_digital_confused():
    r"""删 @图片5 不误伤 @图片5x / @图片50（(?!\d) 边界）"""
    prompt = (
        "图片1是角色：主角\n"
        "图片5是风格：霓虹\n"
        "正文：参考 @图片50 和 @图片5 的风格。"
    )
    out = _prune_ref_lines(prompt, 1)
    assert "@图片50" in out   # 未被误删
    assert "@图片5 " not in out  # 精确删（后随空格已并入删除）


def test_prune_empty_prompt():
    """空 prompt 容错"""
    assert _prune_ref_lines("", 3) == ""
    assert _prune_ref_lines(None, 3) == ""


# ─────────── 直跑入口（python tests/test_max_ref_images.py） ───────────
if __name__ == "__main__":
    fns = [v for k, v in sorted(globals().items()) if k.startswith("test_") and callable(v)]
    failed = 0
    for fn in fns:
        try:
            fn()
            print(f"PASS {fn.__name__}")
        except AssertionError as e:
            failed += 1
            print(f"FAIL {fn.__name__}: {e}")
    print(f"\n{len(fns) - failed}/{len(fns)} passed")
    sys.exit(1 if failed else 0)
