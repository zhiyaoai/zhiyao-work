"""collect_ref_images 参考图对账回归测试。

历史事故（2026-09 上传图片顺序与 prompt 声明不一致）：前端 refLines 绑定区
按标题拼音序给「图片N」编号，后端桶内收集序是资产创建序——两套规则可能相反
（实测：标题「快递员」拼音序在「主角」前，但主角资产先创建 → 声明
图片1=快递员、实际 image_1=主角），模型按声明取图张冠李戴。

修复：collect_ref_images 解析 prompt 头部绑定区「图片N是{桶}：{标题}」
声明并按编号重排参考数组；首帧行（图片1是首帧）占位跳过；无绑定区的
旧格式回退原序；未命中声明的图垫底保序；标题两级匹配（精确优先→包含）。

被测：app/services/canvas_providers/base.py::collect_ref_images
运行：python -m pytest tests/test_collect_ref_images.py -v
      或 python tests/test_collect_ref_images.py（直跑逐用例打印 PASS）
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.services.canvas_providers.base import collect_ref_images


def _ref(url: str, title: str) -> dict[str, Any]:
    """桶内参考项（与 resolve_node_inputs 注入结构一致：url + title）。"""
    return {"url": url, "title": title}


# ─────────── 1. 声明序 = 桶收集序（正常路径，重排无感） ───────────

def test_declared_order_matches_collection_order_kept_as_is():
    """正常路径：绑定区编号与桶收集顺序一致时，数组序 = 声明序（原序不变）。"""
    resolved = {
        "character_refs": [
            _ref("https://cdn/hero.png", "主角定妆"),
            _ref("https://cdn/courier.png", "快递员定妆"),
        ],
        "reference_imgs": [_ref("https://cdn/phone.png", "智能手机")],
    }
    prompt = (
        "图片1是角色：主角定妆\n"
        "图片2是角色：快递员定妆\n"
        "图片3是道具：智能手机\n"
        "请生成快递员敲门送包裹的画面"
    )
    assert collect_ref_images(resolved, prompt) == [
        "https://cdn/hero.png", "https://cdn/courier.png", "https://cdn/phone.png",
    ]


# ─────────── 2. 桶序与声明序颠倒（2026-09 快递员/主角拼音序事故） ───────────

def test_bucket_order_reversed_vs_declared_reordered_by_binding():
    """历史事故场景：桶收集序（资产创建序）与绑定区声明序（拼音序）相反。

    收集序 = [快递员, 主角, 道具]（快递员资产先创建）；绑定区按拼音序声明
    图片2=主角 / 图片3=道具 / 图片4=快递员（图片1 被首帧占位）。
    修复后数组必须按声明序重排为 [主角, 道具, 快递员]，否则模型按声明
    取图时主角/快递员互换（张冠李戴）。
    """
    resolved = {
        # 角色桶收集序：快递员资产先创建 → 收集序乱（与拼音序相反）
        "character_refs": [
            _ref("https://cdn/courier.png", "快递员定妆"),
            _ref("https://cdn/hero.png", "主角定妆"),
        ],
        "reference_imgs": [_ref("https://cdn/phone.png", "智能手机")],
    }
    prompt = (
        "图片1是首帧：上段尾帧\n"
        "图片2是角色：主角定妆\n"
        "图片3是道具：智能手机\n"
        "图片4是角色：快递员定妆\n"
        "主角接过快递员递来的智能手机"
    )
    assert collect_ref_images(resolved, prompt) == [
        "https://cdn/hero.png", "https://cdn/phone.png", "https://cdn/courier.png",
    ]


# ─────────── 3. 首帧行占位跳过（不是参考图桶） ───────────

def test_first_frame_line_skipped_not_truncating_binding_zone():
    """「图片1是首帧：xxx」必须跳过：首帧对应尾帧图（continuity 通道注入
    image[0]），不在参考桶里。且首帧行夹在绑定区中间时不得截断绑定区——
    若被当成非绑定行提前 break，后续声明丢失，数组退化为收集序。
    """
    resolved = {
        "character_refs": [_ref("https://cdn/hero.png", "主角定妆")],
        # 收集序（创建序）：智能手机 在前、扫地机器人 在后
        "reference_imgs": [
            _ref("https://cdn/phone.png", "智能手机"),
            _ref("https://cdn/robot.png", "扫地机器人"),
        ],
    }
    prompt = (
        "图片1是角色：主角定妆\n"
        "图片2是首帧：上段尾帧\n"
        "图片3是道具：扫地机器人\n"
        "图片4是道具：智能手机\n"
        "主角绕过扫地机器人"
    )
    # 声明序：主角 → 扫地机器人 → 智能手机（与收集序相反，证明图片3/4
    # 声明在首帧行之后仍被采信）
    assert collect_ref_images(resolved, prompt) == [
        "https://cdn/hero.png", "https://cdn/robot.png", "https://cdn/phone.png",
    ]


# ─────────── 4. 裸标题旧格式（无「图片N是」前缀）→ 回退 ───────────

def test_legacy_prompt_without_binding_prefix_keeps_collection_order():
    """旧格式 prompt 头部无绑定区行（裸标题正文）：无法对账，回退为
    保持桶收集原序返回（不丢弃、不重排）。prompt 缺省（None）同理。
    """
    resolved = {
        "character_refs": [_ref("https://cdn/hero.png", "主角定妆")],
        "reference_imgs": [_ref("https://cdn/phone.png", "智能手机")],
    }
    legacy_prompt = "参考图：智能手机\n请生成主角使用智能手机的画面"
    assert collect_ref_images(resolved, legacy_prompt) == [
        "https://cdn/hero.png", "https://cdn/phone.png",
    ]
    # 完全无 prompt：同样原序回退
    assert collect_ref_images(resolved, None) == [
        "https://cdn/hero.png", "https://cdn/phone.png",
    ]


# ─────────── 5. 声明未命中任何桶 → 垫底保序 ───────────

def test_unmatched_declaration_images_kept_at_tail_in_original_order():
    """声明标题在桶内找不到（如节点已删除/改名）：不消费任何图，
    全部参考图按收集原序垫底（context 兜底图不丢弃）。
    """
    resolved = {
        "character_refs": [
            _ref("https://cdn/hero.png", "主角定妆"),
            _ref("https://cdn/courier.png", "快递员定妆"),
        ],
    }
    prompt = (
        "图片1是角色：早已删除的角色\n"
        "图片2是道具：不存在的道具\n"
        "主角独白"
    )
    assert collect_ref_images(resolved, prompt) == [
        "https://cdn/hero.png", "https://cdn/courier.png",
    ]


# ─────────── 6. 标题两级匹配：精确优先 → 包含兜底 ───────────

def test_exact_title_match_preferred_over_substring():
    """两级匹配第一轮（精确）：「iPhone 16 Pro Max」声明必须精确命中
    同名图，不能被单遍历包含匹配抢先配到「iPhone」图（历史加固：标题
    互为子串时抢错图且 used 锁死）。
    """
    resolved = {
        "reference_imgs": [
            _ref("https://cdn/iphone.png", "iPhone"),
            _ref("https://cdn/iphone16pm.png", "iPhone 16 Pro Max"),
        ],
    }
    prompt = (
        "图片1是道具：iPhone 16 Pro Max\n"
        "图片2是道具：iPhone\n"
        "两台手机对比"
    )
    assert collect_ref_images(resolved, prompt) == [
        "https://cdn/iphone16pm.png", "https://cdn/iphone.png",
    ]


def test_substring_title_match_fallback():
    """两级匹配第二轮（包含）：声明「智能手机」匹配桶内标题
    「智能手机在桌上」（去空格后包含，长度门槛防单字误配）。
    """
    resolved = {
        "reference_imgs": [_ref("https://cdn/phone.png", "智能手机在桌上")],
    }
    prompt = "图片1是道具：智能手机\n主角拿起手机"
    assert collect_ref_images(resolved, prompt) == ["https://cdn/phone.png"]


# ─────────── 直跑入口（python tests/test_collect_ref_images.py） ───────────

if __name__ == "__main__":
    for fn in [
        test_declared_order_matches_collection_order_kept_as_is,
        test_bucket_order_reversed_vs_declared_reordered_by_binding,
        test_first_frame_line_skipped_not_truncating_binding_zone,
        test_legacy_prompt_without_binding_prefix_keeps_collection_order,
        test_unmatched_declaration_images_kept_at_tail_in_original_order,
        test_exact_title_match_preferred_over_substring,
        test_substring_title_match_fallback,
    ]:
        fn()
        print(f"PASS {fn.__name__}")
