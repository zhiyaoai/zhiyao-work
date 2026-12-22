"""匿名遥测接收 API（P5②，gap-roadmap）。

客户端「诊断数据」开关开启后，每日一次 POST 匿名聚合指标：
- 工具调用成功率（按工具名分桶，仅计数）
- 任务数与平均步数
- 补全展示/接受计数
- 崩溃计数（按类型+首行摘要分桶）

隐私红线（客户端与服务端双重约束）：
- 免登录、无账号关联（install_id 为客户端随机生成的匿名 id）
- 不接收 Prompt/文件内容/路径——schema 中无对应字段，超长字符串截断
- 落地为 JSONL 追加文件（data/telemetry/YYYYMMDD.jsonl），轻量无表结构

路由：
  POST /api/client/telemetry/report   接收每日聚合
  GET  /api/client/telemetry/stats    聚合统计（admin 手工查看，免鉴权内网用）
"""

import json
import logging
import re
from datetime import datetime
from pathlib import Path

from fastapi import APIRouter
from pydantic import BaseModel, Field

from app.utils.response import success

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/telemetry", tags=["客户端-遥测"])

_TELEMETRY_DIR = Path("data/telemetry")
# 字段值长度护栏：超过此长度的字符串一律截断（防内容夹带）
_MAX_STR_LEN = 120
# crashes 桶数护栏：单日单设备崩溃类型去重后超过此数丢弃（防枚举爆破）
_MAX_CRASH_KEYS = 20
# 工具桶数护栏
_MAX_TOOL_KEYS = 60


class TelemetryReport(BaseModel):
    """每日匿名聚合上报体。"""
    install_id: str = Field(..., max_length=64)
    app_version: str = Field("unknown", max_length=32)
    date: str = Field("", max_length=10)
    session_starts: int = Field(0, ge=0)
    tasks: int = Field(0, ge=0)
    avg_task_steps: float = Field(0, ge=0)
    completion: dict = Field(default_factory=dict)
    tools: dict = Field(default_factory=dict)
    crashes: dict = Field(default_factory=dict)


def _sanitize_str(s: str) -> str:
    """截断 + 去控制字符。"""
    cleaned = re.sub(r"[\x00-\x1f\x7f]", " ", s)
    return cleaned[:_MAX_STR_LEN]


@router.post("/report", summary="接收匿名遥测上报")
async def report_telemetry(payload: TelemetryReport) -> dict:
    """追加写入当日 JSONL。每行一个设备的日聚合。"""
    try:
        _TELEMETRY_DIR.mkdir(parents=True, exist_ok=True)
        day = payload.date or datetime.utcnow().strftime("%Y-%m-%d")
        # date 只允许 YYYY-MM-DD 形态（防路径穿越）
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
            day = datetime.utcnow().strftime("%Y-%m-%d")
        file = _TELEMETRY_DIR / f"telemetry-{day.replace('-', '')}.jsonl"

        # 桶数/长度护栏：客户端只发计数，这里二次截断防滥用
        crashes = {
            _sanitize_str(k): (v if isinstance(v, int) and 0 <= v <= 10000 else 0)
            for i, (k, v) in enumerate(payload.crashes.items())
            if i < _MAX_CRASH_KEYS
        }
        tools = {}
        for i, (name, bucket) in enumerate(payload.tools.items()):
            if i >= _MAX_TOOL_KEYS:
                break
            if not isinstance(bucket, dict):
                continue
            ok = bucket.get("ok", 0)
            fail = bucket.get("fail", 0)
            tools[_sanitize_str(name)] = {
                "ok": ok if isinstance(ok, int) and 0 <= ok <= 100000 else 0,
                "fail": fail if isinstance(fail, int) and 0 <= fail <= 100000 else 0,
            }

        record = {
            "ts": datetime.utcnow().isoformat() + "Z",
            "install_id": _sanitize_str(payload.install_id),
            "app_version": _sanitize_str(payload.app_version),
            "date": day,
            "session_starts": payload.session_starts,
            "tasks": payload.tasks,
            "avg_task_steps": round(payload.avg_task_steps, 1),
            "completion": payload.completion,
            "tools": tools,
            "crashes": crashes,
        }
        with file.open("a", encoding="utf-8") as f:
            f.write(json.dumps(record, ensure_ascii=False) + "\n")
        return success({"received": True})
    except Exception as e:
        logger.warning(f"[Telemetry] 写入失败: {e}")
        # 上报失败不返回错误详情，客户端静默
        return success({"received": False})


@router.get("/stats", summary="聚合统计（内网查看）")
async def telemetry_stats(days: int = 7) -> dict:
    """按日聚合：设备数、任务量、崩溃 Top、工具失败 Top。"""
    try:
        files = sorted(_TELEMETRY_DIR.glob("telemetry-*.jsonl"), reverse=True)[: max(1, min(days, 30))]
        daily: dict[str, dict] = {}
        for file in files:
            day = file.stem.replace("telemetry-", "")
            installs: set[str] = set()
            tasks = 0
            crash_counter: dict[str, int] = {}
            tool_fail: dict[str, int] = {}
            with file.open(encoding="utf-8") as f:
                for line in f:
                    try:
                        rec = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    installs.add(rec.get("install_id", "?"))
                    tasks += rec.get("tasks", 0)
                    for k, v in rec.get("crashes", {}).items():
                        crash_counter[k] = crash_counter.get(k, 0) + v
                    for name, bucket in rec.get("tools", {}).items():
                        tool_fail[name] = tool_fail.get(name, 0) + bucket.get("fail", 0)
            daily[day] = {
                "installs": len(installs),
                "tasks": tasks,
                "top_crashes": dict(sorted(crash_counter.items(), key=lambda x: -x[1])[:10]),
                "top_tool_failures": dict(sorted(tool_fail.items(), key=lambda x: -x[1])[:10]),
            }
        return success({"days": daily})
    except Exception as e:
        return success({"days": {}, "error": str(e)})
