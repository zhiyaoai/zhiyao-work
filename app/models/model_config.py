"""模型配置定义。

一条记录即一个完整可用的模型配置，包含提供商信息和模型参数。
无工作流槽位概念，通过 is_default 设置全局默认模型。
"""

from datetime import datetime

from sqlalchemy import JSON, Boolean, DateTime, Float, Integer, String, func
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base


class ModelConfig(Base):
    """模型配置表：一条记录 = 一个完整可用的模型配置。"""

    __tablename__ = "model_configs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(100), nullable=False, comment="显示名称")
    model_name: Mapped[str] = mapped_column(String(100), nullable=False, comment="实际模型名，如 gpt-4o")
    provider: Mapped[str] = mapped_column(
        String(30), nullable=False, index=True,
        comment="提供商类型：openai/anthropic/deepseek/google/mistral/ollama/lmstudio/custom/cyberbara/replicate/openrouter",
    )
    base_url: Mapped[str] = mapped_column(String(255), nullable=False, comment="API 基础地址")
    api_key: Mapped[str | None] = mapped_column(String(255), nullable=True, comment="API Key")
    # 多 API Key 池：[{"key":"sk-...","weight":1.0,"max_concurrent":5,"rpm_limit":60}]
    # 为空时回退到 api_key 字段（向后兼容）
    api_keys: Mapped[list | None] = mapped_column(
        JSON, nullable=True, default=None,
        comment='多 API Key 池：[{"key":"sk-...","weight":1.0,"max_concurrent":5,"rpm_limit":60}]，为空回退 api_key',
    )
    key_pool_strategy: Mapped[str] = mapped_column(
        String(20), nullable=False, default="round_robin", server_default="round_robin",
        comment="Key 池选择策略：round_robin/least_used/weighted",
    )
    enable_concurrent: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="0",
        comment="是否启用多 Key 并发生成（生图/生视频批量并行）",
    )
    protocol: Mapped[str] = mapped_column(
        String(20), nullable=False, default="openai", server_default="openai",
        comment="API 协议：openai/anthropic/google/cyberbara/replicate/agnes",
    )
    # 模型类型：chat=对话LLM / text=工作流文本节点 / image=文生图 / video=文生视频 / audio=音频生成
    model_type: Mapped[str] = mapped_column(
        String(10), nullable=False, default="chat", server_default="chat",
        comment="模型类型：chat/text/image/video/audio",
    )
    # 异步任务模式（image/video 模型专用）：True=需创建任务+轮询，False=同步返回
    async_mode: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="0",
        comment="是否异步任务模式（图像/视频生成需轮询）",
    )
    poll_interval: Mapped[int] = mapped_column(
        Integer, nullable=False, default=3, server_default="3",
        comment="异步任务轮询间隔（秒）",
    )
    max_poll_duration: Mapped[int] = mapped_column(
        Integer, nullable=False, default=600, server_default="600",
        comment="异步任务最大轮询时长（秒）",
    )
    # 能力矩阵（image/video 模型专用）：声明该模型支持的参数枚举，供前端节点
    # 动态渲染选项。null/空=使用前端默认枚举（兼容存量配置）。
    # 结构：{"aspect_ratios":["16:9","9:16"],"resolutions":["720p","1080p"],
    #        "durations":["5","10"],"support_audio":false}
    capabilities: Mapped[dict | None] = mapped_column(
        JSON, nullable=True, default=None,
        comment="能力矩阵：比例/清晰度/时长枚举，null=前端默认枚举",
    )
    # 附加参数（text/image/video/audio 生成模型专用）：发送请求时浅合并进
    # 请求体（用户值优先于产品默认值），用于透传各家网关的非标参数
    # （如 quality/negative_prompt/seed/speed）。model 字段受保护不可覆盖。
    # 对标 OpenAI SDK extra_body / Cherry Studio 自定义参数。
    # 示例：{"quality":"high","negative_prompt":"模糊,多手指"}
    extra_params: Mapped[dict | None] = mapped_column(
        JSON, nullable=True, default=None,
        comment="附加参数 JSON：浅合并进生成请求体（透传非标参数），model 不可覆盖",
    )
    is_default: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="0",
        comment="是否为默认模型（全局唯一）",
    )
    is_system_default: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="0",
        comment="是否为系统默认模型（未登录用户的降级配置，全局唯一）",
    )
    max_tokens: Mapped[int] = mapped_column(
        Integer, nullable=False, default=16384, server_default="16384",
        comment="单次生成最大 token 数（输出上限）",
    )
    context_window: Mapped[int] = mapped_column(
        Integer, nullable=False, default=128000, server_default="128000",
        comment="模型上下文窗口大小（如 GPT-4o=128000, Claude=200000），用于前端上下文占用率展示",
    )
    temperature: Mapped[float] = mapped_column(
        Float, nullable=False, default=0.7, server_default="0.7", comment="温度参数",
    )
    credit_multiplier: Mapped[float] = mapped_column(
        Float, nullable=False, default=1.0, server_default="1.0",
        comment="积分消耗倍率（1.0=基础，2.0=双倍）",
    )
    # 单次调用价格（画板生成节点计费）：image/video/audio 每执行一次扣多少积分。
    # 0=不计费。与 credit_multiplier（聊天按 token 的倍率）互不相干：
    # 聊天链路只读 credit_multiplier，画板 node-execute 只读 credits_per_call。
    credits_per_call: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0",
        comment="单次调用积分价格（画板生成节点用，0=不计费）",
    )
    supports_fc: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default="1",
        comment="是否支持原生 Function Calling（不支持时前端走 Text 标签模式）",
    )
    allowed_modes: Mapped[list[str] | None] = mapped_column(
        JSON, nullable=True, default=None,
        comment="允许使用的模式列表：null=全部模式，['work','code']=仅 work+code 可用",
    )
    status: Mapped[str] = mapped_column(
        String(10), nullable=False, default="active", server_default="active",
        comment="状态：active/disabled",
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), comment="创建时间",
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), onupdate=func.now(), comment="更新时间",
    )
