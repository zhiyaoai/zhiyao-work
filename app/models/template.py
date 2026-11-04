"""模板库 / 内容模板表。

模板类型（kind）：
  - prompt        旧版对话模板：prompt 注入输入框（仅保留在设置页自定义模板入口）
  - work_doc      Work 模式内容模板：文档结构 + 变量表单 + AI 填充指令（做同款=生成同款文档）
  - code_repo     Code 模式项目模板：git 仓库白名单（做同款=clone+打开项目+引导安装）
  - design_graph  Design 模式工作流模板：画板 graph（做同款=一键铺画板）

来源：
  - 系统预置（is_system=True）：admin 后台上传/管理 + 启动种子注入
  - 用户自定义（is_system=False）：用户从"保存为模板"按钮创建（仅 prompt 类型）
"""

from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, String, Text, func
from sqlalchemy.dialects.mysql import JSON
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base


class Template(Base):
    """一条记录 = 一个可复用的模板（prompt / work_doc / code_repo / design_graph）。"""

    __tablename__ = "templates"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    # 用户 ID：系统预置模板为 NULL，用户自定义模板为创建者 ID
    user_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=True, index=True,
        comment="所属用户 ID（NULL 表示系统预置）",
    )
    name: Mapped[str] = mapped_column(String(60), nullable=False, comment="模板名称")
    description: Mapped[str | None] = mapped_column(String(255), nullable=True, comment="模板描述")
    # 适用模式：work/code/design；为空表示通用
    mode: Mapped[str | None] = mapped_column(String(20), nullable=True, index=True, comment="适用模式")
    # 分类标签（如"周报"、"中后台脚手架"、"漫画"）
    category: Mapped[str | None] = mapped_column(String(40), nullable=True, index=True, comment="分类标签")
    # 图标 emoji
    icon: Mapped[str | None] = mapped_column(String(20), nullable=True, comment="图标 emoji")
    # 模板类型：prompt / work_doc / code_repo / design_graph（详见模块 docstring）
    kind: Mapped[str] = mapped_column(
        String(20), nullable=False, default="prompt", server_default="prompt", index=True,
        comment="模板类型：prompt/work_doc/code_repo/design_graph",
    )
    # 模板内容：prompt 类型为首条用户消息；内容类型为空（填充指令在 payload 中）
    prompt: Mapped[str | None] = mapped_column(Text, nullable=True, comment="模板的首条用户消息（仅 prompt 类型）")
    # Agent 模板标签（M1 模板功能）：AI 用法说明，随正文展开注入——
    # 告诉 LLM 该模板套在什么场景（如"生成定妆图节点 prompt 时以本模板为骨架填空"）。
    # 消费者是 AI 不是 UI；用户在界面上只看到模板名称标签
    usage_hint: Mapped[str | None] = mapped_column(
        String(255), nullable=True, comment="AI 用法说明（模板标签展开时随正文注入）",
    )
    # 内容模板包 JSON（按 kind 有不同 schema，详见 schemas/template.py）
    payload: Mapped[dict | None] = mapped_column(JSON, nullable=True, comment="内容模板包 JSON")
    # 卡片缩略图 URL（管理端上传，存相对路径由 /api/client/templates/{id}/asset 服务）
    thumb_url: Mapped[str | None] = mapped_column(String(255), nullable=True, comment="卡片缩略图相对路径")
    # 第一步工具链 JSON（可选）：[{"tool":"read_file","args":{"path":"README.md"}}]
    initial_tools: Mapped[list | None] = mapped_column(JSON, nullable=True, comment="自动执行的工具链 JSON")
    # 系统预置标志
    is_system: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="0",
        comment="是否系统预置（True 不可被用户修改/删除）",
    )
    # 启用状态
    enabled: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default="1",
        comment="是否启用",
    )
    # 使用次数（用于排序热度模板）
    use_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0", comment="使用次数")
    # 排序权重
    sort_order: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0", comment="排序权重")
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), comment="创建时间",
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), onupdate=func.now(), comment="更新时间",
    )
