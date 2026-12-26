"""FastAPI 应用入口。

创建应用实例、注册路由、配置 CORS，并在启动时初始化数据库与种子数据。
"""

import sys

# Windows 控制台默认 GBK 编码，强制 stdout/stderr 为 UTF-8，
# 防止 emoji/中文（如工具调用日志、ReAct 流式输出）触发 UnicodeEncodeError 写入 server_err.log
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')

import logging
import re
from contextlib import asynccontextmanager
from typing import AsyncIterator

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api.admin import router as admin_router
from app.api.auth import router as auth_router
from app.api.client import router as client_router
from app.config import settings
from app.core.init_db import init_database
from app.database import async_engine, engine
from app.middleware.rate_limit import RateLimitMiddleware
from app.utils.crypto import init_crypto
from app.utils.response import error

logger = logging.getLogger(__name__)

# 私有网段 + localhost 的 Origin 正则（用于 CORS_ALLOW_LAN 开发模式）。
# Starlette CORSMiddleware 的 allow_origin_regex 使用 re.fullmatch 全串匹配，
# 故正则锚定整个 origin。覆盖 localhost、127.0.0.1、10/8、172.16-31/12、192.168/16。
_LAN_ORIGIN_REGEX = (
    r"^https?://("
    r"localhost"
    r"|127\.0\.0\.1"
    r"|10\.\d{1,3}\.\d{1,3}\.\d{1,3}"
    r"|192\.168\.\d{1,3}\.\d{1,3}"
    r"|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}"
    r")"
    # 端口：dev server 5173/5174、后端 8000、Electron 等可能任意
    r"(:\d+)?$"
)


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    """应用生命周期：启动时同步初始化数据库，关闭时释放引擎连接。"""
    # 启动期初始化 MCP env 加密模块：缺失密钥在启动阶段即暴露
    init_crypto()
    # 启动：同步建表与种子数据（DDL 必须同步执行）
    init_database()
    # 建表完成后释放同步引擎连接池（后续请求全部走异步引擎）
    engine.dispose()

    # 启动后台定时任务调度器：订单超时关闭 + 邀请关系过期清理
    # 必须在 init_database 之后启动（依赖表结构已就绪）
    from app.utils.scheduler import start_scheduler
    await start_scheduler()

    yield

    # 关闭：释放异步引擎连接池
    await async_engine.dispose()


def create_app() -> FastAPI:
    """创建并配置 FastAPI 应用实例。"""
    app = FastAPI(
        title=settings.APP_NAME,
        version=settings.APP_VERSION,
        description="Zhiyao Work 后端服务 - 用户认证、会员管理、支付配置与模型配置",
        docs_url="/docs",
        redoc_url="/redoc",
        lifespan=lifespan,
    )

    # 限流中间件：按 user_id 或 IP 限流，流式接口限制并发与频率
    # 先注册（位于内层），使 CORS 成为外层，可对 429 响应补 CORS 头
    # 注意：FastAPI 中间件为 LIFO 栈，后 add 的在外层
    app.add_middleware(RateLimitMiddleware)

    # CORS 配置（后注册 → 外层，先于限流处理 OPTIONS 预检）
    # 优先级：CORS_ALLOW_LAN > CORS_ORIGINS=="*" > 显式列表
    cors_origins = settings.cors_origins_list
    if settings.CORS_ALLOW_LAN:
        # 开发模式：正则放行所有私有网段 Origin（任意端口），免于反复改白名单
        app.add_middleware(
            CORSMiddleware,
            allow_origin_regex=_LAN_ORIGIN_REGEX,
            allow_credentials=True,
            allow_methods=["*"],
            allow_headers=["*"],
        )
    elif cors_origins == ["*"]:
        # 通配符模式（不支持 credentials）
        app.add_middleware(
            CORSMiddleware,
            allow_origins=["*"],
            allow_credentials=False,
            allow_methods=["*"],
            allow_headers=["*"],
        )
    else:
        # 显式列表（支持 credentials）
        app.add_middleware(
            CORSMiddleware,
            allow_origins=cors_origins,
            allow_credentials=True,
            allow_methods=["*"],
            allow_headers=["*"],
        )

    # 注册路由（/api/auth/* 为 admin 管理后台认证；客户端统一走 /api/client/auth/*）
    app.include_router(auth_router, prefix="/api")
    app.include_router(admin_router, prefix="/api")
    app.include_router(client_router, prefix="/api")

    # 全局异常处理：脱敏对外信息，详细堆栈仅写日志
    @app.exception_handler(Exception)
    async def global_exception_handler(request: Request, exc: Exception):
        """全局未捕获异常处理。

        安全策略：对外只返回通用提示，避免向客户端泄露内部异常细节
        （如 SQL/文件路径/库堆栈），详细异常用 logger.exception 记录。
        """
        logger.exception("未捕获异常 path=%s", request.url.path)
        return error(
            message="服务器内部错误",
            code=500,
            http_status=500,
        )

    @app.get("/", summary="健康检查")
    def root() -> dict:
        """根路径健康检查。"""
        return {"code": 200, "message": "success", "data": {"name": settings.APP_NAME, "version": settings.APP_VERSION}}

    return app


app = create_app()
