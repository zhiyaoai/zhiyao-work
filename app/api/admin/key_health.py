"""Key 池健康监控接口：调用量曲线 + 错误率 + 告警配置。

端点分组：
- /stats: 调用量统计聚合（按小时维度，供前端曲线图渲染）
- /alerts: 告警规则 CRUD
- /alerts/records: 告警历史
- /alerts/check: 手动触发告警检查
"""

from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy import case, delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_admin_user
from app.database import get_async_db
from app.models.key_health import AlertRecord, AlertRule, KeyCallLog
from app.models.model_config import ModelConfig
from app.models.user import User
from app.services.keypool import keypool
from app.utils.response import error, success

router = APIRouter(prefix="/key-health", tags=["Key池健康监控"])


# ============================================================
# Pydantic 请求模型
# ============================================================

class AlertRuleCreate(BaseModel):
    name: str = Field(..., max_length=100, description="规则名称")
    type: str = Field(..., description="告警类型: key_unhealthy/low_availability/high_error_rate")
    threshold: float = Field(0, description="阈值（low_availability=key数, high_error_rate=百分比）")
    model_config_id: int | None = Field(None, description="关联模型ID, NULL=全局")
    notify_email: str | None = Field(None, max_length=255)
    notify_webhook: str | None = Field(None, max_length=500)
    enabled: bool = Field(True)


class AlertRuleUpdate(BaseModel):
    name: str | None = Field(None, max_length=100)
    type: str | None = None
    threshold: float | None = None
    model_config_id: int | None = None
    notify_email: str | None = Field(None, max_length=255)
    notify_webhook: str | None = Field(None, max_length=500)
    enabled: bool | None = None


VALID_ALERT_TYPES = {"key_unhealthy", "low_availability", "high_error_rate"}


# ============================================================
# 调用量统计
# ============================================================

@router.get("/stats", summary="Key 调用量统计（按小时聚合）")
async def call_stats(
    hours: int = Query(24, ge=1, le=168, description="统计时间范围（小时），默认24h，最大7天"),
    model_config_id: int | None = Query(None, description="按模型过滤，NULL=全部"),
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """获取 Key 调用量统计，按小时聚合。

    返回数据结构：
    - timeline: [{hour: '2025-01-01T00:00:00', total: N, success: N, failure: N, error_rate: float}, ...]
      按小时补全缺失时段，便于前端直接渲染曲线图。
    - by_key: [{key_masked, key_index, total, success, failure, error_rate}, ...]
      按 key 维度汇总（统计时间范围内）。
    - summary: {total_calls, total_success, total_failure, overall_error_rate}
    """
    now = datetime.now(timezone.utc)
    start = now - timedelta(hours=hours)

    query = (
        select(
            func.date_format(KeyCallLog.created_at, "%Y-%m-%dT%H:00:00").label("hour"),
            func.count(KeyCallLog.id).label("total"),
            func.sum(
                case((KeyCallLog.success == True, 1), else_=0)
            ).label("success_count"),
        )
        .where(KeyCallLog.created_at >= start)
        .group_by("hour")
        .order_by("hour")
    )
    if model_config_id is not None:
        query = query.where(KeyCallLog.model_config_id == model_config_id)

    result = await db.execute(query)
    rows = result.all()

    # 构建小时映射，补全缺失时段
    hour_map: dict[str, dict] = {}
    for r in rows:
        total = int(r.total)
        success = int(r.success_count)
        failure = total - success
        hour_map[r.hour] = {
            "hour": r.hour,
            "total": total,
            "success": success,
            "failure": failure,
            "error_rate": round(failure / total * 100, 2) if total else 0.0,
        }

    timeline = []
    for i in range(hours):
        h = (now - timedelta(hours=hours - 1 - i)).replace(minute=0, second=0, microsecond=0)
        key = h.strftime("%Y-%m-%dT%H:00:00")
        timeline.append(hour_map.get(key, {
            "hour": key,
            "total": 0,
            "success": 0,
            "failure": 0,
            "error_rate": 0.0,
        }))

    # 按 key 维度聚合
    key_query = (
        select(
            KeyCallLog.key_masked,
            KeyCallLog.key_index,
            func.count(KeyCallLog.id).label("total"),
            func.sum(case((KeyCallLog.success == True, 1), else_=0)).label("success_count"),
        )
        .where(KeyCallLog.created_at >= start)
        .group_by(KeyCallLog.key_masked, KeyCallLog.key_index)
        .order_by(KeyCallLog.key_index)
    )
    if model_config_id is not None:
        key_query = key_query.where(KeyCallLog.model_config_id == model_config_id)
    key_result = await db.execute(key_query)
    by_key = []
    total_calls = total_success = 0
    for r in key_result.all():
        t = int(r.total)
        s = int(r.success_count)
        f = t - s
        by_key.append({
            "key_masked": r.key_masked,
            "key_index": r.key_index,
            "total": t,
            "success": s,
            "failure": f,
            "error_rate": round(f / t * 100, 2) if t else 0.0,
        })
        total_calls += t
        total_success += s

    total_failure = total_calls - total_success

    return success({
        "timeline": timeline,
        "by_key": by_key,
        "summary": {
            "total_calls": total_calls,
            "total_success": total_success,
            "total_failure": total_failure,
            "overall_error_rate": round(total_failure / total_calls * 100, 2) if total_calls else 0.0,
        },
    })


# ============================================================
# 告警规则 CRUD
# ============================================================

@router.get("/alerts", summary="告警规则列表")
async def list_alerts(
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """获取全部告警规则。"""
    result = await db.execute(select(AlertRule).order_by(AlertRule.id.asc()))
    rules = result.scalars().all()
    return success([_rule_to_dict(r) for r in rules])


@router.post("/alerts", summary="创建告警规则")
async def create_alert(
    body: AlertRuleCreate,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """创建告警规则。"""
    if body.type not in VALID_ALERT_TYPES:
        return error(f"无效的告警类型: {body.type}，可选: {', '.join(VALID_ALERT_TYPES)}")
    rule = AlertRule(
        name=body.name,
        type=body.type,
        threshold=body.threshold,
        model_config_id=body.model_config_id,
        notify_email=body.notify_email,
        notify_webhook=body.notify_webhook,
        enabled=body.enabled,
    )
    db.add(rule)
    await db.commit()
    await db.refresh(rule)
    return success(_rule_to_dict(rule), message="创建成功")


@router.put("/alerts/{rule_id}", summary="更新告警规则")
async def update_alert(
    rule_id: int,
    body: AlertRuleUpdate,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """更新告警规则（部分更新）。"""
    rule = await db.get(AlertRule, rule_id)
    if not rule:
        return error("告警规则不存在", code=404)

    update_data = body.model_dump(exclude_unset=True)
    if "type" in update_data and update_data["type"] not in VALID_ALERT_TYPES:
        return error(f"无效的告警类型: {update_data['type']}")
    for field, value in update_data.items():
        setattr(rule, field, value)
    await db.commit()
    await db.refresh(rule)
    return success(_rule_to_dict(rule), message="更新成功")


@router.delete("/alerts/{rule_id}", summary="删除告警规则")
async def delete_alert(
    rule_id: int,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """删除告警规则（同时删除关联的告警记录）。"""
    rule = await db.get(AlertRule, rule_id)
    if not rule:
        return error("告警规则不存在", code=404)
    await db.execute(delete(AlertRecord).where(AlertRecord.rule_id == rule_id))
    await db.delete(rule)
    await db.commit()
    return success(message="删除成功")


# ============================================================
# 告警历史
# ============================================================

@router.get("/alerts/records", summary="告警历史记录")
async def alert_records(
    limit: int = Query(50, ge=1, le=500),
    rule_id: int | None = Query(None, description="按规则过滤"),
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """获取告警触发历史，按时间倒序。"""
    query = select(AlertRecord).order_by(AlertRecord.created_at.desc()).limit(limit)
    if rule_id is not None:
        query = query.where(AlertRecord.rule_id == rule_id)
    result = await db.execute(query)
    records = result.scalars().all()
    return success([
        {
            "id": r.id,
            "rule_id": r.rule_id,
            "rule_name": r.rule_name,
            "message": r.message,
            "details": r.details,
            "created_at": r.created_at.isoformat() if r.created_at else None,
        }
        for r in records
    ])


# ============================================================
# 告警检查（手动触发）
# ============================================================

@router.post("/alerts/check", summary="手动触发告警检查")
async def check_alerts(
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """评估所有启用的告警规则，触发满足条件的告警。

    规则类型评估逻辑：
    - key_unhealthy: 检查 keypool 中是否有 key 处于 unhealthy/cooldown 状态
    - low_availability: 检查可用 key 数是否 < threshold
    - high_error_rate: 检查近 1 小时错误率是否 > threshold(%)
    """
    result = await db.execute(select(AlertRule).where(AlertRule.enabled == True))
    rules = result.scalars().all()

    # 获取所有模型配置
    cfg_result = await db.execute(select(ModelConfig).order_by(ModelConfig.id.asc()))
    configs = cfg_result.scalars().all()

    # 预取所有模型的 keypool 状态
    pool_status: dict[int, list[dict]] = {}
    for cfg in configs:
        keys = await keypool.status(cfg.id)
        if keys:
            pool_status[cfg.id] = keys

    triggered: list[dict] = []
    now = datetime.now(timezone.utc)
    one_hour_ago = now - timedelta(hours=1)

    for rule in rules:
        should_trigger = False
        message = ""
        details: dict = {}

        if rule.type == "key_unhealthy":
            # 检查是否有 key 处于异常状态
            target_configs = [rule.model_config_id] if rule.model_config_id else list(pool_status.keys())
            unhealthy_keys: list[dict] = []
            for mid in target_configs:
                if mid is None or mid not in pool_status:
                    continue
                for k in pool_status[mid]:
                    if k.get("status") in ("unhealthy", "cooldown"):
                        unhealthy_keys.append({
                            "model_id": mid,
                            "key_masked": k.get("key_masked"),
                            "status": k.get("status"),
                            "cooldown_remaining": k.get("cooldown_remaining", 0),
                        })
            if unhealthy_keys:
                should_trigger = True
                message = f"检测到 {len(unhealthy_keys)} 个 Key 处于异常状态"
                details = {"unhealthy_keys": unhealthy_keys}

        elif rule.type == "low_availability":
            # 检查可用 key 数是否低于阈值
            target_configs = [rule.model_config_id] if rule.model_config_id else list(pool_status.keys())
            low_models: list[dict] = []
            for mid in target_configs:
                if mid is None or mid not in pool_status:
                    continue
                available = sum(1 for k in pool_status[mid] if k.get("status") == "healthy")
                if available < rule.threshold:
                    low_models.append({
                        "model_id": mid,
                        "available": available,
                        "threshold": rule.threshold,
                        "total": len(pool_status[mid]),
                    })
            if low_models:
                should_trigger = True
                message = f"可用 Key 数低于阈值 {rule.threshold}"
                details = {"low_models": low_models}

        elif rule.type == "high_error_rate":
            # 检查近 1 小时错误率
            err_query = (
                select(
                    KeyCallLog.model_config_id,
                    func.count(KeyCallLog.id).label("total"),
                    func.sum(case((KeyCallLog.success == False, 1), else_=0)).label("failures"),
                )
                .where(KeyCallLog.created_at >= one_hour_ago)
                .group_by(KeyCallLog.model_config_id)
            )
            if rule.model_config_id is not None:
                err_query = err_query.where(KeyCallLog.model_config_id == rule.model_config_id)
            err_result = await db.execute(err_query)
            high_models: list[dict] = []
            for r in err_result.all():
                total = int(r.total)
                failures = int(r.failures)
                rate = round(failures / total * 100, 2) if total else 0.0
                if rate > rule.threshold:
                    high_models.append({
                        "model_id": r.model_config_id,
                        "error_rate": rate,
                        "threshold": rule.threshold,
                        "total": total,
                        "failures": failures,
                    })
            if high_models:
                should_trigger = True
                message = f"错误率超过阈值 {rule.threshold}%"
                details = {"high_models": high_models}

        if should_trigger:
            # 写入告警记录
            record = AlertRecord(
                rule_id=rule.id,
                rule_name=rule.name,
                message=message,
                details=details,
            )
            db.add(record)
            rule.last_triggered = now
            triggered.append({
                "rule_id": rule.id,
                "rule_name": rule.name,
                "type": rule.type,
                "message": message,
            })

    await db.commit()
    return success({
        "triggered_count": len(triggered),
        "triggered": triggered,
    }, message=f"检查完成，触发 {len(triggered)} 条告警")


# ============================================================
# 辅助函数
# ============================================================

def _rule_to_dict(rule: AlertRule) -> dict:
    """将 AlertRule ORM 对象转为字典。"""
    return {
        "id": rule.id,
        "name": rule.name,
        "type": rule.type,
        "threshold": rule.threshold,
        "model_config_id": rule.model_config_id,
        "notify_email": rule.notify_email,
        "notify_webhook": rule.notify_webhook,
        "enabled": rule.enabled,
        "last_triggered": rule.last_triggered.isoformat() if rule.last_triggered else None,
        "created_at": rule.created_at.isoformat() if rule.created_at else None,
        "updated_at": rule.updated_at.isoformat() if rule.updated_at else None,
    }
