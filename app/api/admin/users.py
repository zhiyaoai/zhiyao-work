"""用户管理 CRUD 接口。"""

import csv
import io

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import StreamingResponse
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_admin_user, log_admin_action
from app.core.security import hash_password
from app.database import get_async_db
from app.models.conversation import Conversation, Message
from app.models.credit import CreditLog
from app.models.invite import InviteRelation
from app.models.payment import PaymentOrder
from app.models.redemption import RedemptionCode
from app.models.user import User
from app.schemas.credit import CreditLogOut
from app.schemas.payment import PaymentOrderOut
from app.schemas.user import UserCreate, UserOut, UserUpdate
from app.utils.response import success

router = APIRouter(prefix="/users", tags=["用户管理"])


@router.get("", summary="用户列表")
async def list_users(
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    keyword: str | None = Query(None, description="搜索用户名或邮箱"),
    status_filter: str | None = Query(None, alias="status", description="状态筛选"),
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """分页获取用户列表，支持关键字搜索与状态筛选。"""
    stmt = select(User)
    if keyword:
        stmt = stmt.where(
            or_(User.username.like(f"%{keyword}%"), User.email.like(f"%{keyword}%"))
        )
    if status_filter:
        stmt = stmt.where(User.status == status_filter)

    total = await db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    result = await db.execute(
        stmt.order_by(User.id.desc()).offset((page - 1) * page_size).limit(page_size)
    )
    items = result.scalars().all()
    total_pages = (total + page_size - 1) // page_size if total else 0
    return success(
        {
            "items": [UserOut.model_validate(u).model_dump(mode="json") for u in items],
            "total": total,
            "page": page,
            "page_size": page_size,
            "total_pages": total_pages,
        }
    )


# 注意：/export 必须声明在 /{user_id} 之前，否则 /{user_id} 会先匹配到 "export" 字符串
@router.get("/export", summary="导出用户列表 CSV")
async def export_users(
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> StreamingResponse:
    """导出所有用户为 CSV（流式输出，支持大数据量）。

    使用 csv 模块 + StringIO 生成，StreamingResponse 分批 yield，
    避免一次性把全表载入内存。
    """
    async def gen():
        # CSV 生成器：分批查询 + 流式写出
        buffer = io.StringIO()
        writer = csv.writer(buffer)
        # 表头
        writer.writerow(
            ["ID", "用户名", "邮箱", "手机", "状态", "管理员", "积分", "会员ID", "注册时间"]
        )
        yield buffer.getvalue()
        buffer.seek(0)
        buffer.truncate(0)

        # 按 ID 递增分批查询，避免一次性加载
        batch_size = 500
        last_id = 0
        while True:
            result = await db.execute(
                select(User).where(User.id > last_id).order_by(User.id.asc()).limit(batch_size)
            )
            users = result.scalars().all()
            if not users:
                break
            for u in users:
                writer.writerow(
                    [
                        u.id,
                        u.username,
                        u.email or "",
                        u.phone or "",
                        u.status,
                        "是" if u.is_admin else "否",
                        u.credits,
                        u.membership_id or "",
                        u.created_at.isoformat() if u.created_at else "",
                    ]
                )
            yield buffer.getvalue()
            buffer.seek(0)
            buffer.truncate(0)
            last_id = users[-1].id

    return StreamingResponse(
        gen(),
        media_type="text/csv",
        headers={"Content-Disposition": "attachment; filename=users.csv"},
    )


@router.post("", summary="创建用户")
async def create_user(
    payload: UserCreate,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """管理员创建用户。"""
    if await db.scalar(select(User).where(or_(User.username == payload.username, User.email == payload.email))):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="用户名或邮箱已存在")
    user = User(
        username=payload.username,
        email=payload.email,
        password_hash=hash_password(payload.password),
        avatar=payload.avatar,
        phone=payload.phone,
        is_admin=payload.is_admin,
        status=payload.status,
    )
    db.add(user)
    await db.commit()
    await db.refresh(user)
    return success(UserOut.model_validate(user).model_dump(mode="json"), message="创建成功")


@router.get("/{user_id}", summary="用户详情")
async def get_user(
    user_id: int,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """获取指定用户详情。"""
    user = await db.get(User, user_id)
    if not user:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="用户不存在")
    return success(UserOut.model_validate(user).model_dump(mode="json"))


@router.get("/{user_id}/detail", summary="用户详情聚合数据")
async def get_user_detail(
    user_id: int,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """聚合查询用户详情：基本信息 + 最近 20 条订单 + 最近 50 条积分日志 + 最近 20 条对话 + 邀请关系。

    全部用独立查询组装（避免深嵌套 + 避免 selectinload 触发懒加载 N+1）。
    """
    # 用户基本信息
    user = await db.get(User, user_id)
    if not user:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="用户不存在")
    user_info = UserOut.model_validate(user).model_dump(mode="json")

    # 最近 20 条订单（按 ID 倒序，时间倒序的近似）
    orders_result = await db.execute(
        select(PaymentOrder)
        .where(PaymentOrder.user_id == user_id)
        .order_by(PaymentOrder.id.desc())
        .limit(20)
    )
    orders = [
        PaymentOrderOut.model_validate(o).model_dump(mode="json")
        for o in orders_result.scalars().all()
    ]

    # 最近 50 条积分日志
    logs_result = await db.execute(
        select(CreditLog)
        .where(CreditLog.user_id == user_id)
        .order_by(CreditLog.id.desc())
        .limit(50)
    )
    credit_logs = [
        CreditLogOut.model_validate(l).model_dump(mode="json")
        for l in logs_result.scalars().all()
    ]

    # 最近 20 条对话（含消息数，供详情抽屉展开）
    convs_result = await db.execute(
        select(Conversation, func.count(Message.id))
        .outerjoin(Message, Message.conversation_id == Conversation.id)
        .where(Conversation.user_id == user_id)
        .group_by(Conversation.id)
        .order_by(Conversation.id.desc())
        .limit(20)
    )
    conversations = [
        {
            "id": c.id,
            "title": c.title,
            "model_name": c.model_name,
            "mode": c.mode,
            "message_count": cnt,
            "created_at": c.created_at.isoformat() if c.created_at else None,
            "updated_at": c.updated_at.isoformat() if c.updated_at else None,
        }
        for c, cnt in convs_result.all()
    ]

    # 邀请关系：当前用户作为被邀请人 → 找到其邀请人
    inviter_relation = await db.scalar(
        select(InviteRelation).where(InviteRelation.invited_user_id == user_id)
    )
    inviter_info = None
    if inviter_relation:
        inviter = await db.get(User, inviter_relation.inviter_user_id)
        inviter_info = {
            "user_id": inviter.id if inviter else inviter_relation.inviter_user_id,
            "username": inviter.username if inviter else None,
            "invite_code": inviter_relation.invite_code,
            "status": inviter_relation.status,
            "credits_granted": inviter_relation.credits_granted,
            "created_at": inviter_relation.created_at.isoformat()
            if inviter_relation.created_at
            else None,
            "rewarded_at": inviter_relation.rewarded_at.isoformat()
            if inviter_relation.rewarded_at
            else None,
        }

    # 邀请关系：当前用户作为邀请人 → 邀请的所有人列表
    invited_relations_result = await db.execute(
        select(InviteRelation)
        .where(InviteRelation.inviter_user_id == user_id)
        .order_by(InviteRelation.id.desc())
    )
    invited_list = []
    for rel in invited_relations_result.scalars().all():
        invited_user = await db.get(User, rel.invited_user_id)
        invited_list.append(
            {
                "user_id": rel.invited_user_id,
                "username": invited_user.username if invited_user else None,
                "invite_code": rel.invite_code,
                "status": rel.status,
                "credits_granted": rel.credits_granted,
                "created_at": rel.created_at.isoformat() if rel.created_at else None,
                "rewarded_at": rel.rewarded_at.isoformat() if rel.rewarded_at else None,
            }
        )

    return success(
        {
            "user": user_info,
            "orders": orders,
            "credit_logs": credit_logs,
            "conversations": conversations,
            "invite": {
                "inviter": inviter_info,
                "invited": invited_list,
            },
        }
    )


@router.put("/{user_id}", summary="更新用户")
async def update_user(
    user_id: int,
    payload: UserUpdate,
    db: AsyncSession = Depends(get_async_db),
    _: User = Depends(get_admin_user),
) -> dict:
    """更新指定用户信息。"""
    user = await db.get(User, user_id)
    if not user:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="用户不存在")

    data = payload.model_dump(exclude_unset=True)
    if "password" in data and data["password"]:
        data["password_hash"] = hash_password(data.pop("password"))
    else:
        data.pop("password", None)

    # 唯一性校验
    if "username" in data and data["username"] != user.username:
        if await db.scalar(select(User).where(User.username == data["username"])):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="用户名已存在")
    if "email" in data and data["email"] != user.email:
        if await db.scalar(select(User).where(User.email == data["email"])):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="邮箱已存在")

    for key, value in data.items():
        setattr(user, key, value)
    await db.commit()
    await db.refresh(user)
    return success(UserOut.model_validate(user).model_dump(mode="json"), message="更新成功")


@router.delete("/{user_id}", summary="删除用户")
async def delete_user(
    user_id: int,
    request: Request,
    db: AsyncSession = Depends(get_async_db),
    current_user: User = Depends(get_admin_user),
) -> dict:
    """删除指定用户并级联清理关联数据。

    数据库外键均为 RESTRICT（非 CASCADE），删除用户前需手动清理其关联记录：
    - 兑换码：used_by 引用置空（保留兑换码记录），created_by 关联的删除
    - 邀请关系：作为邀请人或被邀请人的记录
    - 支付订单
    - 积分变动记录
    - 对话（messages 表已配 ondelete=CASCADE，会自动级联删除）

    最后用纯 SQL DELETE 删除用户，避开 ORM relationship 在 flush 时
    尝试将关联记录 user_id 置 NULL（NOT NULL 字段会报错）的问题。

    任务 6：删除用户为敏感操作，写 AdminAuditLog 留痕。
    """
    if user_id == current_user.id:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="不能删除当前登录的管理员账号")

    # 操作前快照（用于审计）
    target_user = await db.get(User, user_id)
    if not target_user:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="用户不存在")
    before_value = {
        "user_id": target_user.id,
        "username": target_user.username,
        "email": target_user.email,
        "credits": target_user.credits,
        "membership_id": target_user.membership_id,
        "is_admin": target_user.is_admin,
    }

    # 1. 兑换码：使用者引用置空（保留兑换码），创建者关联的删除
    await db.execute(
        update(RedemptionCode).where(RedemptionCode.used_by == user_id).values(used_by=None)
    )
    await db.execute(delete(RedemptionCode).where(RedemptionCode.created_by == user_id))
    # 2. 邀请关系：作为邀请人或被邀请人的记录
    await db.execute(
        delete(InviteRelation).where(
            or_(InviteRelation.inviter_user_id == user_id, InviteRelation.invited_user_id == user_id)
        )
    )
    # 3. 支付订单
    await db.execute(delete(PaymentOrder).where(PaymentOrder.user_id == user_id))
    # 4. 积分变动记录
    await db.execute(delete(CreditLog).where(CreditLog.user_id == user_id))
    # 5. 对话（messages 表 ondelete=CASCADE 自动级联）
    await db.execute(delete(Conversation).where(Conversation.user_id == user_id))

    # 6. 删除用户本身（纯 SQL，避开 ORM relationship 处理）
    await db.execute(delete(User).where(User.id == user_id))
    await db.commit()

    # 审计日志：记录删除用户（敏感操作）
    await log_admin_action(
        db=db, admin=current_user, action="delete_user",
        target_type="user", target_id=user_id,
        before_value=before_value, after_value=None,
        request=request,
        message=f"删除用户 {target_user.username} (id={user_id})",
    )

    return success(message="删除成功")
