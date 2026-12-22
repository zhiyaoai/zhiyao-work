"""配置模块。

定义应用所需的配置项类型与读取逻辑。
所有配置值均来自 `.env` 文件，本模块不包含任何默认值。
"""

import os
from typing import List

from dotenv import load_dotenv
from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

# 加载 .env 文件（位于项目根目录）
load_dotenv()


class Settings(BaseSettings):
    """应用配置类型定义。

    所有字段均从环境变量读取，不提供默认值，
    若 `.env` 中缺失某项，将抛出校验错误。
    """

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
    )

    # 数据库配置
    DB_HOST: str = Field(...)
    DB_PORT: int = Field(...)
    DB_USER: str = Field(...)
    DB_PASSWORD: str = Field(...)
    DB_NAME: str = Field(...)

    # JWT 配置
    JWT_SECRET_KEY: str = Field(...)
    JWT_ALGORITHM: str = Field(...)
    JWT_ACCESS_TOKEN_EXPIRE_MINUTES: int = Field(...)

    # 管理员初始账号
    ADMIN_USERNAME: str = Field(...)
    ADMIN_PASSWORD: str = Field(...)
    ADMIN_EMAIL: str = Field(...)

    # CORS（逗号分隔的来源列表）
    CORS_ORIGINS: str = Field(...)

    # CORS 开发辅助开关：开启后自动放行所有私有网段 Origin（localhost / 127.0.0.1 /
    # 192.168.x / 10.x / 172.16-31.x，任意端口），免于局域网 IP 变化时反复改白名单。
    # 默认 False：生产环境必须关闭，仅用上方显式列表。
    CORS_ALLOW_LAN: bool = Field(default=False)

    # 服务端地址（用于支付回调地址拼接）
    SERVER_URL: str = Field(...)

    # 应用配置
    APP_NAME: str = Field(...)
    APP_VERSION: str = Field(...)
    DEBUG: bool = Field(...)

    # 内置默认 LLM 配置（用于初始化系统默认模型）
    DEFAULT_LLM_BASE_URL: str = Field(...)
    DEFAULT_LLM_MODEL: str = Field(...)
    DEFAULT_LLM_API_KEY: str = Field(...)

    # ── P1-5（2026-10）：画布生成链超时/重试集中配置 ──
    # 原先散落在 canvas_executor / canvas_providers 的 httpx timeout 魔法数字
    # （同语义不同值：提交 30-120s、下载 120s 各自为政），收敛到单一定义点，
    # 环境变量可覆盖。值取原散落值的众数，接线处行为不变。
    CANVAS_SUBMIT_TIMEOUT: int = Field(default=60)     # 提交生成任务（provider create）
    CANVAS_DOWNLOAD_TIMEOUT: int = Field(default=120)  # 生成结果文件下载
    CANVAS_MAX_RETRIES: int = Field(default=3)         # 单节点质量评估驱动重试上限

    @property
    def cors_origins_list(self) -> List[str]:
        """将 CORS_ORIGINS 字符串拆分为列表。"""
        return [origin.strip() for origin in self.CORS_ORIGINS.split(",") if origin.strip()]

    @property
    def database_url(self) -> str:
        """构建 MySQL 数据库连接字符串（PyMySQL 同步驱动）。

        兼容旧代码引用，等同于 sync_database_url。
        """
        return self.sync_database_url

    @property
    def sync_database_url(self) -> str:
        """构建同步 MySQL 连接字符串（PyMySQL 驱动，仅用于启动建表）。"""
        return (
            f"mysql+pymysql://{self.DB_USER}:{self.DB_PASSWORD}"
            f"@{self.DB_HOST}:{self.DB_PORT}/{self.DB_NAME}?charset=utf8mb4"
        )

    @property
    def async_database_url(self) -> str:
        """构建异步 MySQL 连接字符串（aiomysql 驱动，用于请求处理）。"""
        return (
            f"mysql+aiomysql://{self.DB_USER}:{self.DB_PASSWORD}"
            f"@{self.DB_HOST}:{self.DB_PORT}/{self.DB_NAME}?charset=utf8mb4"
        )


# 全局配置单例
settings = Settings()
