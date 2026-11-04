"""管理后台积分接口。

提供积分包管理、用户积分调整、消耗统计等功能。
"""

import csv
import io
from datetime import datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.responses import StreamingResponse
from sqlalchemy import select, func
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_admin_user, log_admin_action
from app.core.credits import recharge_credits
from app.database import get_async_db
from app.models.credit import CreditLog, CreditPackage
from app.models.user import User
from app.schemas.credit import (
    AdminAdjustRequest,
    CreditLogOut,
    CreditPackageCreate,
    CreditPackageOut,
    CreditPackageUpdate,
)
from app.utils.response import success

router = APIRouter(prefix="/credits", tags=["管理后台-积分"])

_current_user = Depends(get_admin_user)
_db = Depends(get_async_db)


# ============ 积分包管理 ============

@router.get("/packages", summary="积分包列表")
async def list_packages(
    db: AsyncSession = _db,
    _: User = _current_user,
) -> dict:
    """获取所有积分包（含已下架）。"""
    result = await db.execute(
        select(CreditPackage).order_by(CreditPackage.sort_order.asc(), CreditPackage.id.asc())
    )
    packages = result.scalars().all()
    return success([CreditPackageOut.model_validate(p).model_dump(mode="json") for p in packages])


@router.post("/packages", summary="创建积分包")
async def create_package(
    payload: CreditPackageCreate,
    db: AsyncSession = _db,
    _: User = _current_user,
) -> dict:
    """创建新的积分包。"""
    pkg = CreditPackage(**payload.model_dump())
    db.add(pkg)
    await db.commit()
    await db.refresh(pkg)
    return success(CreditPackageOut.model_validate(pkg).model_dump(mode="json"), message="创建成功")


@router.put("/packages/{pkg_id}", summary="更新积分包")
async def update_package(
    pkg_id: int,
    payload: CreditPackageUpdate,
    db: AsyncSession = _db,
    _: User = _current_user,
) -> dict:
    """更新积分包信息。"""
    pkg = await db.get(CreditPackage, pkg_id)
    if not pkg:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="积分包不存在")
    data = payload.model_dump(exclude_unset=True)
    for key, value in data.items():
        setattr(pkg, key, value)
    await db.commit()
    await db.refresh(pkg)
    return success(CreditPackageOut.model_validate(pkg).model_dump(mode="json"), message="更新成功")


@router.delete("/packages/{pkg_id}", summary="删除积分包")
async def delete_package(
    pkg_id: int,
    db: AsyncSession = _db,
    _: User = _current_user,
) -> dict:
    """删除积分包（软删除，改为 disabled 状态）。"""
    pkg = await db.get(CreditPackage, pkg_id)
    if not pkg:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="积分包不存在")
    pkg.status = "disabled"
    await db.commit()
    return success(message="已下架")


# ============ 用户积分调整 ============

@router.post("/adjust", summary="调整用户积分")
async def adjust_credits(
    payload: AdminAdjustRequest,
    request: Request,
    db: AsyncSession = _db,
    current_user: User = _current_user,
) -> dict:
    """管理员手动调整用户积分（正数增加，负数扣减）。

    任务 6：调整积分为敏感操作，写 AdminAuditLog 留痕。
    """
    user = await db.get(User, payload.user_id)
    if not user:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="用户不存在")

    # 操作前快照（用于审计）
    before_value = {"user_id": user.id, "credits": user.credits}

    source = "admin_adjust"
    if payload.delta >= 0:
        log = await recharge_credits(
            db=db, user=user, credits=payload.delta,
            source=source, remark=payload.remark or "管理员充值",
        )
    else:
        # 扣减：直接修改余额
        user.credits = (user.credits or 0) + payload.delta
        await db.flush()
        log = CreditLog(
            user_id=user.id, delta=payload.delta, balance_after=user.credits,
            source=source, remark=payload.remark or "管理员扣减",
        )
        db.add(log)
        await db.commit()
        await db.refresh(user)

    # 审计日志：记录调整积分（敏感操作）
    await log_admin_action(
        db=db, admin=current_user, action="adjust_credits",
        target_type="user", target_id=user.id,
        before_value=before_value,
        after_value={"user_id": user.id, "credits": user.credits, "delta": payload.delta},
        request=request,
        message=payload.remark or f"管理员调整积分 {payload.delta:+d}",
    )

    return success({
        "user_id": user.id,
        "credits": user.credits,
        "log_id": log.id,
    }, message="调整成功")


# ============ 积分记录查询 ============

@router.get("/logs/export", summary="导出积分记录 CSV")
async def export_credit_logs(
    user_id: int | None = None,
    source: str | None = None,
    db: AsyncSession = _db,
    _: User = _current_user,
) -> StreamingResponse:
    """导出所有积分变动记录为 CSV（流式输出，支持大数据量）。

    使用 csv 模块 + StringIO 生成，StreamingResponse 分批 yield，
    避免一次性把全表载入内存。可按 user_id / source 筛选。
    每批预加载用户名映射，避免逐条 N+1 查询。
    """
    async def gen():
        buffer = io.StringIO()
        writer = csv.writer(buffer)
        # 表头
        writer.writerow(
            [
                "ID", "用户ID", "用户名", "变动量", "变动后余额", "来源",
                "模型名", "对话ID", "输入Token", "输出Token",
                "备注", "时间",
            ]
        )
        yield buffer.getvalue()
        buffer.seek(0)
        buffer.truncate(0)

        # 按 ID 递增分批查询
        batch_size = 500
        last_id = 0
        while True:
            stmt = (
                select(CreditLog)
                .where(CreditLog.id > last_id)
                .order_by(CreditLog.id.asc())
                .limit(batch_size)
            )
            if user_id:
                stmt = stmt.where(CreditLog.user_id == user_id)
            if source:
                stmt = stmt.where(CreditLog.source == source)
            result = await db.execute(stmt)
            logs = result.scalars().all()
            if not logs:
                break
            # 预加载本批涉及的用户名，避免逐条 N+1 查询
            user_ids = {log.user_id for log in logs}
            users_result = await db.execute(
                select(User.id, User.username).where(User.id.in_(user_ids))
            )
            user_map = {uid: uname for uid, uname in users_result.all()}
            for log in logs:
                writer.writerow(
                    [
                        log.id,
                        log.user_id,
                        user_map.get(log.user_id, ""),
                        log.delta,
                        log.balance_after,
                        log.source,
                        log.model_name or "",
                        log.conversation_id or "",
                        log.input_tokens,
                        log.output_tokens,
                        log.remark or "",
                        log.created_at.isoformat() if log.created_at else "",
                    ]
                )
            yield buffer.getvalue()
            buffer.seek(0)
            buffer.truncate(0)
            last_id = logs[-1].id

    return StreamingResponse(
        gen(),
        media_type="text/csv",
        headers={"Content-Disposition": "attachment; filename=credit_logs.csv"},
    )


@router.get("/logs", summary="所有用户积分记录")
async def list_all_logs(
    user_id: int | None = None,
    source: str | None = None,
    page: int = 1,
    page_size: int = 20,
    db: AsyncSession = _db,
    _: User = _current_user,
) -> dict:
    """查询所有用户的积分变动记录（支持筛选）。"""
    page = max(1, page)
    page_size = min(100, max(1, page_size))
    offset = (page - 1) * page_size

    stmt = select(CreditLog)
    if user_id:
        stmt = stmt.where(CreditLog.user_id == user_id)
    if source:
        stmt = stmt.where(CreditLog.source == source)

    total = await db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    result = await db.execute(
        stmt.order_by(CreditLog.created_at.desc())
        .offset(offset).limit(page_size)
    )
    logs = result.scalars().all()

    # 关联用户名
    result_list = []
    for log in logs:
        item = CreditLogOut.model_validate(log).model_dump(mode="json")
        u = await db.get(User, log.user_id)
        item["username"] = u.username if u else None
        result_list.append(item)

    return success({
        "list": result_list, "total": total, "page": page, "page_size": page_size,
    })


# ============ 消耗统计 ============

@router.get("/stats", summary="积分消耗统计")
async def credit_stats(
    db: AsyncSession = _db,
    _: User = _current_user,
) -> dict:
    """获取积分消耗统计数据（仪表盘用）。"""
    # 总消耗、总充值
    total_consumed = await db.scalar(
        select(func.sum(CreditLog.delta)).where(CreditLog.delta < 0)
    ) or 0
    total_recharged = await db.scalar(
        select(func.sum(CreditLog.delta)).where(CreditLog.delta > 0)
    ) or 0

    # 今日消耗
    today_start = datetime.now().replace(hour=0, minute=0, second=0, microsecond=0)
    today_consumed = await db.scalar(
        select(func.sum(CreditLog.delta))
        .where(CreditLog.delta < 0, CreditLog.created_at >= today_start)
    ) or 0

    # 活跃用户数（今日有消耗记录的用户）
    active_users = await db.scalar(
        select(func.count(func.distinct(CreditLog.user_id)))
        .where(CreditLog.created_at >= today_start)
    ) or 0

    # 模型消耗 Top 5
    top_models_result = await db.execute(
        select(
            CreditLog.model_name,
            func.sum(func.abs(CreditLog.delta)).label("consumed"),
        )
        .where(CreditLog.delta < 0, CreditLog.model_name.isnot(None))
        .group_by(CreditLog.model_name)
        .order_by(func.sum(func.abs(CreditLog.delta)).desc())
        .limit(5)
    )
    top_models_rows = top_models_result.all()
    top_models = [
        {"model_name": name, "consumed": int(consumed)}
        for name, consumed in top_models_rows
    ]

    # 最近 10 条记录
    recent_logs_result = await db.execute(
        select(CreditLog).order_by(CreditLog.created_at.desc()).limit(10)
    )
    recent_logs_rows = recent_logs_result.scalars().all()
    recent_logs = []
    for log in recent_logs_rows:
        item = CreditLogOut.model_validate(log).model_dump(mode="json")
        u = await db.get(User, log.user_id)
        item["username"] = u.username if u else None
        recent_logs.append(item)

    return success({
        "total_consumed": abs(int(total_consumed)),
        "total_recharged": int(total_recharged),
        "today_consumed": abs(int(today_consumed)),
        "active_users": int(active_users),
        "top_models": top_models,
        "recent_logs": recent_logs,
    })
