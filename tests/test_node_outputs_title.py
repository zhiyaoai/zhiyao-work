"""_execute_parallel node_outputs 四条构造路径的 title 完整性回归测试。

历史事故（2026-09 参考图对账失效）：node_outputs 此前只有主执行路径带
title，复用旧输出 / upload 跳过两条路径漏——resolve_node_inputs 的
item.title 回退空串，collect_ref_images 绑定区对账失配 → 参考图错位。
日常最高频路径：定妆图不重跑、只重跑视频节点时走「复用旧输出」分支；
用户上传定妆图节点走「upload 跳过」分支。修复后各路径 title 补齐。

被测：app/services/canvas_executor.py::_execute_parallel
覆盖四条构造路径：
  ① 主执行路径（_execute_node_core 成功写入）
  ② upload 模式跳过分支
  ③ 非 run_set 复用旧输出分支（预填充）
  ④ 依赖闸门（上游失败标记 upstream_failed）
另断言 title 真实传导到下游注入（character_refs/reference_imgs 的
item.title）——这是对账消费方。

运行：python -m pytest tests/test_node_outputs_title.py -v
      或 python tests/test_node_outputs_title.py（直跑打印 PASS）
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import pytest

import app.services.canvas_executor as canvas_executor
from app.services.canvas_providers.base import ExecutionResult


# ─────────── 直跑模式极简 monkeypatch（与 pytest fixture 鸭子兼容） ───────────

class _MiniMonkeyPatch:
    def __init__(self) -> None:
        self._undo: list[tuple[Any, str, Any]] = []

    def setattr(self, obj: Any, name: str, value: Any) -> None:
        self._undo.append((obj, name, getattr(obj, name)))
        setattr(obj, name, value)

    def undo(self) -> None:
        for obj, name, old in reversed(self._undo):
            setattr(obj, name, old)
        self._undo.clear()


class FakeExecutor:
    """假 Provider：execute 返回预置结果并捕获链注入的 resolved（对账消费方）。"""

    model_name = "fake-model"

    def __init__(self, result: ExecutionResult) -> None:
        self._result = result
        self.captured_resolved: dict[str, Any] | None = None

    async def execute(self, prompt: str, resolved_inputs: dict[str, Any],
                      node_data: dict[str, Any]) -> ExecutionResult:
        self.captured_resolved = resolved_inputs
        return self._result


def _mk_node(nid: str, ntype: str = "image", **data: Any) -> dict[str, Any]:
    return {"id": nid, "type": ntype, "data": data, "position": {"x": 0, "y": 0}}


async def _drain_stream(gen) -> list[dict[str, Any]]:
    """收集 SSE 生成器全部 chunk 并解析为事件 dict 列表。"""
    events: list[dict[str, Any]] = []
    async for chunk in gen:
        assert chunk.startswith("data: "), f"非 SSE chunk: {chunk[:50]}"
        events.append(json.loads(chunk[len("data: "):].strip()))
    return events


@pytest.mark.asyncio
async def test_all_four_construction_paths_carry_title(monkeypatch=None):
    """四条构造路径的 title 完整性（2026-09 对账修复回归）。

    画板：n_upload（upload 分支）+ n_reuse（复用旧输出）+ n_fail（执行
    失败）→ 下游 n_gen（主路径执行成功）与 n_gate（依赖闸门标记）。
    断言：node_outputs 每个成功条目 title == 节点 data.title，且 title
    传导到 n_gen 的链注入 resolved（绑定区对账的真实消费方）。
    """
    mp = monkeypatch or _MiniMonkeyPatch()
    ok_exec = FakeExecutor(ExecutionResult(
        status="success", node_type="image",
        output_url="http://fake/gen.png", output_urls=["http://fake/gen.png"],
        consistency_score=0.95))  # ≥ 质量阈值，第一轮即命中不重试
    fail_exec = FakeExecutor(ExecutionResult(
        status="error", node_type="image", error="网关超时"))
    executors = {"m-ok": ok_exec, "m-fail": fail_exec}

    async def fake_get_executor(model_id, custom_models=None, node_type=None):
        return executors.get(str(model_id))

    async def fake_download_asset(url, assets_dir, node_type, auth_headers=None,
                                  title="", shot_index=None):
        # 2026-11-04 语义化命名：_download_asset 增 title/shot_index 可选参，
        # mock 同步兼容新签名（返回值形态不变——本地相对路径）
        return "design/assets/fake.png"

    captured: dict[str, Any] = {}
    real_resolve = canvas_executor.resolve_node_inputs

    def spy_resolve(node_id, edges, node_outputs, node_data, assets_dir):
        """捕获 node_outputs 引用与各节点注入结果（不改变行为）。"""
        captured["node_outputs"] = node_outputs
        resolved = real_resolve(node_id, edges, node_outputs, node_data, assets_dir)
        captured.setdefault("resolved", {})[node_id] = resolved
        return resolved

    mp.setattr(canvas_executor, "_get_executor", fake_get_executor)
    mp.setattr(canvas_executor, "_download_asset", fake_download_asset)
    mp.setattr(canvas_executor, "resolve_node_inputs", spy_resolve)
    try:
        nodes = [
            # ② upload 分支：用户上传定妆图节点（在 run_set，层内跳过模型调用）
            _mk_node("n_upload", inputMode="upload",
                     outputUrl="http://cdn/upload.png", title="上传定妆图"),
            # ③ 复用旧输出分支：不在 run_set，预填充已有 outputUrl（最高频事故路径）
            _mk_node("n_reuse", outputUrl="http://cdn/reuse.png",
                     title="复用旧输出图"),
            # 上游失败节点：触发 ④ 依赖闸门
            _mk_node("n_fail", modelId="m-fail", title="失败节点", prompt="x"),
            # ① 主执行路径
            _mk_node("n_gen", modelId="m-ok", title="新生成图", prompt="生成一张图"),
            # ④ 依赖闸门目标：上游 n_fail 失败 → upstream_failed
            _mk_node("n_gate", modelId="m-ok", title="闸门下游", prompt="y"),
        ]
        edges = [
            {"source": "n_upload", "target": "n_gen", "edgeType": "character"},
            {"source": "n_reuse", "target": "n_gen", "edgeType": "prop"},
            {"source": "n_fail", "target": "n_gate", "edgeType": "context"},
        ]
        run_set = {"n_upload", "n_fail", "n_gen", "n_gate"}
        events = await _drain_stream(canvas_executor._execute_parallel(
            nodes, edges, "design/assets", None, run_set))  # type: ignore[arg-type]
    finally:
        if monkeypatch is None:
            mp.undo()

    # ── node_outputs 各路径 title 断言（核心：对账数据源） ──
    node_outputs = captured["node_outputs"]
    assert node_outputs["n_upload"]["title"] == "上传定妆图", "upload 跳过分支漏 title（历史事故）"
    assert node_outputs["n_upload"]["output_url"] == "http://cdn/upload.png"
    assert node_outputs["n_reuse"]["title"] == "复用旧输出图", "复用旧输出分支漏 title（日常最高频事故路径）"
    assert node_outputs["n_reuse"]["output_url"] == "http://cdn/reuse.png"
    assert node_outputs["n_gen"]["title"] == "新生成图", "主执行路径 title"
    assert node_outputs["n_gen"]["output_url"] == "http://fake/gen.png"
    assert node_outputs["n_fail"]["error"] == "网关超时"
    # ④ 依赖闸门：error 占位条目（不参与参考图注入，无 title 语义）
    assert node_outputs["n_gate"].get("error") == "upstream_failed"

    # ── title 传导到下游链注入（对账真实消费方，事故的下游表现） ──
    resolved_gen = captured["resolved"]["n_gen"]
    char_titles = [r["title"] for r in resolved_gen["character_refs"]]
    ref_titles = [r["title"] for r in resolved_gen["reference_imgs"]]
    assert char_titles == ["上传定妆图"], "upload 图注入下游时 title 丢失 → 对账失配"
    assert ref_titles == ["复用旧输出图"], "复用旧输出注入下游时 title 丢失 → 对账失配"

    # ── SSE 事件流形态 ──
    kinds = [(e["type"], e.get("node_id")) for e in events]
    assert kinds[0] == ("workflow_start", None)
    assert ("node_skip", "n_upload") in kinds, "upload 节点应发 node_skip"
    assert ("node_error", "n_fail") in kinds, "失败节点应发 node_error"
    assert ("node_success", "n_gen") in kinds, "主路径节点应发 node_success"
    gate_evt = next(e for e in events if e.get("node_id") == "n_gate")
    assert gate_evt["type"] == "node_error"
    assert "上游节点生成失败" in gate_evt["error"], "依赖闸门应跳过执行并说明原因"
    done = [e for e in events if e["type"] == "workflow_done"]
    assert done and done[0]["completed"] == 5, "五个节点均应有 node_outputs 条目"


@pytest.mark.asyncio
async def test_upload_node_without_run_set_reuses_prefilled_title(monkeypatch=None):
    """upload 节点不在 run_set 时同样必须带 title（预填充路径的 upload 形态）。

    同一 upload 节点两种调度形态（在/不在 run_set）都写 node_outputs——
    修复覆盖两条分支，本用例锁定不在 run_set 的形态。
    """
    mp = monkeypatch or _MiniMonkeyPatch()
    ok_exec = FakeExecutor(ExecutionResult(
        status="success", node_type="image",
        output_url="http://fake/run.png", output_urls=["http://fake/run.png"],
        consistency_score=0.95))

    async def fake_get_executor(model_id, custom_models=None, node_type=None):
        return ok_exec

    async def fake_download_asset(url, assets_dir, node_type, auth_headers=None,
                                  title="", shot_index=None):
        return "design/assets/fake.png"

    captured: dict[str, Any] = {}
    real_resolve = canvas_executor.resolve_node_inputs

    def spy_resolve(node_id, edges, node_outputs, node_data, assets_dir):
        captured["node_outputs"] = node_outputs
        return real_resolve(node_id, edges, node_outputs, node_data, assets_dir)

    mp.setattr(canvas_executor, "_get_executor", fake_get_executor)
    mp.setattr(canvas_executor, "_download_asset", fake_download_asset)
    mp.setattr(canvas_executor, "resolve_node_inputs", spy_resolve)
    try:
        nodes = [
            # upload 节点本身（不在 run_set，也无下游——只走预填充形态）
            _mk_node("n_up", inputMode="upload",
                     outputUrl="http://cdn/up.png", title="上传图-不在执行集"),
            # 一个执行节点用于捕获 node_outputs 引用
            _mk_node("n_run", modelId="m-ok", title="执行图", prompt="z"),
        ]
        edges: list[dict[str, Any]] = []
        run_set = {"n_run"}
        events = await _drain_stream(canvas_executor._execute_parallel(
            nodes, edges, "design/assets", None, run_set))  # type: ignore[arg-type]
    finally:
        if monkeypatch is None:
            mp.undo()

    node_outputs = captured["node_outputs"]
    # upload 节点不在 run_set：inputMode=upload + outputUrl → 预填充写入且带 title
    assert node_outputs["n_up"]["title"] == "上传图-不在执行集"
    assert node_outputs["n_up"]["output_url"] == "http://cdn/up.png"
    assert node_outputs["n_run"]["title"] == "执行图"
    assert ("node_success", "n_run") in [(e["type"], e.get("node_id")) for e in events]


# ─────────── 直跑入口（python tests/test_node_outputs_title.py） ───────────

if __name__ == "__main__":
    asyncio.run(test_all_four_construction_paths_carry_title(
        monkeypatch=_MiniMonkeyPatch()))
    print("PASS test_all_four_construction_paths_carry_title")
    asyncio.run(test_upload_node_without_run_set_reuses_prefilled_title(
        monkeypatch=_MiniMonkeyPatch()))
    print("PASS test_upload_node_without_run_set_reuses_prefilled_title")
