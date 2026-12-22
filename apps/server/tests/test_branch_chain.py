"""P1-4 消息树分支链回归测试（PRD §9，P2-2）。

覆盖（aiosqlite 内存库 + 依赖覆盖，不依赖 MySQL）：
1. 链回溯：get_conversation 沿 active_leaf_id → parent 链返回当前分支（旧分支不可见）
2. sibling_count/sibling_index：同父兄弟批量计算（regenerate 三分支 = 3/3）
3. 缺省 parent 兼容：无 parent_id 的存量线性会话走 head 模式（旧行为零变更）
4. switch-branch：沿子树走最深叶子更新 active_leaf_id，零删除（DB 行数不变）
5. 跨会话消息锚点拒绝（404）
"""

from __future__ import annotations

import asyncio
from typing import AsyncGenerator

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.database import Base, get_async_db
from app.main import app  # noqa: F401 —— ASGI 应用入口（依赖覆盖挂它）
from app.models.conversation import Conversation, Message
from app.models.user import User


# ──────────────────────── 测试夹具：内存 SQLite ────────────────────────

@pytest_asyncio.fixture
async def db_session() -> AsyncGenerator[AsyncSession, None]:
    engine = create_async_engine("sqlite+aiosqlite://")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    maker = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)
    async with maker() as session:
        # 用户 + 会话 + 消息树（见各用例内构造）
        yield session
    await engine.dispose()


@pytest_asyncio.fixture
async def client(db_session: AsyncSession) -> AsyncGenerator[AsyncClient, None]:
    """覆盖 DB 与认证依赖的 httpx 客户端（认证用户每次用例现场建）。"""

    async def _get_db_override() -> AsyncGenerator[AsyncSession, None]:
        yield db_session

    async def _get_user_override() -> User:
        # 用户由用例先建好（username=tester）；此处按名取（无则补建）
        from sqlalchemy import select

        result = await db_session.execute(select(User).where(User.username == "tester"))
        user = result.scalar_one_or_none()
        if user is None:
            user = User(username="tester", password_hash="x", credits=100)
            db_session.add(user)
            await db_session.commit()
            await db_session.refresh(user)
        return user

    app.dependency_overrides[get_async_db] = _get_db_override
    from app.api.deps import get_current_user

    app.dependency_overrides[get_current_user] = _get_user_override
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as c:
        yield c
    app.dependency_overrides.clear()


async def seed_tree(db: AsyncSession) -> tuple[int, list[int]]:
    """构造消息树：

    u1 ── a1 ── t4          （分支1：a1 → tool 结果）
       ├─ a2                （分支2：regenerate）
       └─ a3 ── t5 ── a6    （分支3：a3 → tool → 追加 assistant）

    active_leaf = a6（分支3 激活）。返回 (conv_id, [u1,a1,t4,a2,a3,t5,a6])
    """
    from sqlalchemy import select

    result = await db.execute(select(User).where(User.username == "tester"))
    user = result.scalar_one_or_none()
    if user is None:
        user = User(username="tester", password_hash="x", credits=100)
        db.add(user)
        await db.commit()
        await db.refresh(user)

    conv = Conversation(user_id=user.id, title="分支链测试")
    db.add(conv)
    await db.commit()
    await db.refresh(conv)

    def msg(role: str, content: str, parent: Message | None) -> Message:
        return Message(
            conversation_id=conv.id,
            role=role,
            content=content,
            parent_id=parent.id if parent else None,
        )

    u1 = msg("user", "任务", None); db.add(u1); await db.commit(); await db.refresh(u1)
    a1 = msg("assistant", "分支1回复", u1); db.add(a1); await db.commit(); await db.refresh(a1)
    t4 = msg("tool", "分支1工具结果", a1); db.add(t4); await db.commit(); await db.refresh(t4)
    a2 = msg("assistant", "分支2回复", u1); db.add(a2); await db.commit(); await db.refresh(a2)
    a3 = msg("assistant", "分支3回复", u1); db.add(a3); await db.commit(); await db.refresh(a3)
    t5 = msg("tool", "分支3工具结果", a3); db.add(t5); await db.commit(); await db.refresh(t5)
    a6 = msg("assistant", "分支3收尾", t5); db.add(a6); await db.commit(); await db.refresh(a6)

    conv.active_leaf_id = a6.id
    await db.commit()
    return conv.id, [u1.id, a1.id, t4.id, a2.id, a3.id, t5.id, a6.id]


def msg_ids(data: dict) -> list[int]:
    return [m["id"] for m in data["data"]["messages"]]


# ──────────────────────── 用例 ────────────────────────


@pytest.mark.asyncio
async def test_chain_walk_returns_active_branch_only(db_session: AsyncSession, client: AsyncClient):
    """链回溯：详情只返回激活分支（u1→a3→t5→a6），旧分支 a1/t4/a2 不可见。"""
    conv_id, ids = await seed_tree(db_session)
    resp = await client.get(f"/api/client/chat/conversations/{conv_id}")
    assert resp.status_code == 200
    data = resp.json()
    assert data["code"] == 200
    got = msg_ids(data)
    u1, a1, t4, a2, a3, t5, a6 = ids
    assert got == [u1, a3, t5, a6]
    # 旧分支消息仍在 DB（零删除），只是不在当前链
    from sqlalchemy import select

    total = len((await db_session.execute(select(Message).where(Message.conversation_id == conv_id))).scalars().all())
    assert total == 7


@pytest.mark.asyncio
async def test_sibling_count_and_index(db_session: AsyncSession, client: AsyncClient):
    """sibling 计数：u1 下三个 assistant 兄弟（a1/a2/a3）→ 各自 sibling_count=3。"""
    conv_id, ids = await seed_tree(db_session)
    u1, a1, t4, a2, a3, t5, a6 = ids
    resp = await client.get(f"/api/client/chat/conversations/{conv_id}")
    assert resp.status_code == 200
    msgs = {m["id"]: m for m in resp.json()["data"]["messages"]}
    # 当前链上 a3 的兄弟计数 = 3（a1/a2/a3 同 parent=u1），序号 = 3（id 最大）
    assert msgs[a3]["sibling_count"] == 3
    assert msgs[a3]["sibling_index"] == 3
    # u1 是根（parent NULL）→ sibling_count 缺省 1
    assert msgs[u1]["sibling_count"] == 1
    # t5 是唯一子（parent=a3）→ 1/1
    assert msgs[t5]["sibling_count"] == 1
    assert msgs[t5]["sibling_index"] == 1


@pytest.mark.asyncio
async def test_legacy_conversation_without_parent_chain(db_session: AsyncSession, client: AsyncClient):
    """缺省 parent 兼容：无 active_leaf_id 的存量会话退回 head 模式全量返回。"""
    from sqlalchemy import select

    result = await db_session.execute(select(User).where(User.username == "tester"))
    user = result.scalar_one_or_none()
    if user is None:  # client fixture 已建（依赖解析顺序），兜底自建
        user = User(username="tester", password_hash="x", credits=100)
        db_session.add(user)
        await db_session.commit()
        await db_session.refresh(user)
    conv = Conversation(user_id=user.id, title="存量会话")
    db_session.add(conv)
    await db_session.commit()
    await db_session.refresh(conv)
    for i in range(5):
        db_session.add(Message(conversation_id=conv.id, role="user" if i % 2 == 0 else "assistant", content=f"m{i}"))
    await db_session.commit()

    resp = await client.get(f"/api/client/chat/conversations/{conv.id}")
    assert resp.status_code == 200
    msgs = resp.json()["data"]["messages"]
    assert len(msgs) == 5
    # 无 parent_id → sibling_count 全部缺省 1（无切换器）
    assert all(m["sibling_count"] == 1 for m in msgs)


@pytest.mark.asyncio
async def test_switch_branch_moves_leaf_and_keeps_rows(db_session: AsyncSession, client: AsyncClient):
    """switch-branch：切到分支1（传 a1）→ 沿子树走到 t4 为叶子；DB 行数不变。"""
    conv_id, ids = await seed_tree(db_session)
    u1, a1, t4, a2, a3, t5, a6 = ids
    # 切到分支1：传中间节点 a1（非叶子）——端点应沿子树走到真叶子 t4
    resp = await client.post(
        f"/api/client/chat/conversations/{conv_id}/switch-branch",
        json={"leaf_message_id": a1},
    )
    assert resp.status_code == 200
    assert resp.json()["data"]["active_leaf_id"] == t4

    # 详情现在返回分支1（u1→a1→t4）
    detail = await client.get(f"/api/client/chat/conversations/{conv_id}")
    assert msg_ids(detail.json()) == [u1, a1, t4]

    # 零删除：全部 7 条仍在
    from sqlalchemy import select

    total = len((await db_session.execute(select(Message).where(Message.conversation_id == conv_id))).scalars().all())
    assert total == 7

    # 切回分支3（传 t5 中间节点 → 深叶子 a6）
    resp = await client.post(
        f"/api/client/chat/conversations/{conv_id}/switch-branch",
        json={"leaf_message_id": t5},
    )
    assert resp.json()["data"]["active_leaf_id"] == a6
    detail = await client.get(f"/api/client/chat/conversations/{conv_id}")
    assert msg_ids(detail.json()) == [u1, a3, t5, a6]


@pytest.mark.asyncio
async def test_switch_branch_rejects_foreign_message(db_session: AsyncSession, client: AsyncClient):
    """跨会话锚点拒绝：目标消息不属于该会话 → 404。"""
    conv_id, ids = await seed_tree(db_session)
    from sqlalchemy import select

    result = await db_session.execute(select(User).where(User.username == "tester"))
    user = result.scalar_one()
    other = Conversation(user_id=user.id, title="别的会话")
    db_session.add(other)
    await db_session.commit()
    await db_session.refresh(other)
    foreign = Message(conversation_id=other.id, role="user", content="别家消息", parent_id=None)
    db_session.add(foreign)
    await db_session.commit()
    await db_session.refresh(foreign)

    resp = await client.post(
        f"/api/client/chat/conversations/{conv_id}/switch-branch",
        json={"leaf_message_id": foreign.id},
    )
    assert resp.status_code == 404
