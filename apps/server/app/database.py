"""数据库连接与会话管理模块。

采用同步与异步双引擎策略：
- 同步引擎（engine / SessionLocal）：仅用于启动时建表与 DDL 迁移
- 异步引擎（async_engine / AsyncSessionLocal）：用于请求处理（高并发流式场景）

异步驱动使用 aiomysql，连接 URL 形如 `mysql+aiomysql://...`。
"""

from typing import AsyncGenerator, Generator

from sqlalchemy import create_engine
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from app.config import settings

# ============ 同步引擎（仅用于启动建表与 DDL） ============
engine = create_engine(
    settings.sync_database_url,
    pool_pre_ping=True,
    pool_recycle=3600,
    echo=settings.DEBUG,
)

# 同步会话工厂（仅供 init_db 使用）
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


# ============ 异步引擎（用于请求处理） ============
async_engine: AsyncEngine = create_async_engine(
    settings.async_database_url,
    pool_pre_ping=True,
    pool_recycle=3600,
    echo=settings.DEBUG,
    pool_size=10,
    max_overflow=20,
)

# 异步会话工厂
AsyncSessionLocal = async_sessionmaker(
    bind=async_engine,
    class_=AsyncSession,
    autocommit=False,
    autoflush=False,
    expire_on_commit=False,
)


class Base(DeclarativeBase):
    """所有 ORM 模型的基类。"""

    pass


async def get_async_db() -> AsyncGenerator[AsyncSession, None]:
    """获取异步数据库会话的依赖项。

    用于 FastAPI 依赖注入，请求结束后自动关闭会话。
    expire_on_commit=False 保证提交后对象仍可访问属性（异步必需）。

    Yields:
        AsyncSession: 异步数据库会话实例。
    """
    async with AsyncSessionLocal() as db:
        try:
            yield db
        finally:
            await db.close()
