"""对话历史模型定义。"""

from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Integer, JSON, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base


class Conversation(Base):
    """对话表：一个对话包含多条消息。"""

    __tablename__ = "conversations"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False, index=True, comment="用户 ID")
    title: Mapped[str] = mapped_column(String(200), nullable=False, default="新对话", comment="对话标题")
    model_name: Mapped[str | None] = mapped_column(String(100), nullable=True, comment="使用的模型名")
    mode: Mapped[str] = mapped_column(
        String(20), nullable=False, default="code", server_default="code", index=True,
        comment="应用模式：work/code/design（对标 Trae Work，任务与历史按模式隔离）",
    )
    # 对标 Trae：已读文件上下文（独立于 messages 流，避免被消息级老化压缩）
    # 结构：{"files": {"src/App.tsx": {"content": "...", "read_at": "iter_1", "modified": false}}}
    context: Mapped[dict | None] = mapped_column(JSON, nullable=True, comment="已读文件上下文（对标 Trae context 字段）")
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, server_default=func.now(), comment="创建时间")
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), onupdate=func.now(), comment="更新时间",
    )

    # P1-4 消息树：当前激活分支的叶子消息 ID（客户端沿 parent_id 链回溯即当前分支）。
    # regenerate/edit 建新分支不改历史——切换分支仅更新此指针（逻辑切换，零删除）
    active_leaf_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("messages.id", use_alter=True), nullable=True,
        comment="当前激活分支叶子消息 ID（消息树切换分支的指针）",
    )

    # P1-4 修复（2026-11-02）：active_leaf_id（→messages）与 conversation_id（→conversations）
    # 构成双向 FK 环，SQLAlchemy 无法推断本 relationship 的 join 路径（AmbiguousForeignKeysError，
    # mapper 初始化即抛——P1-4 加列时引入，任何 ORM 查询都会触发）。显式指定 foreign_keys。
    messages: Mapped[list["Message"]] = relationship(
        "Message",
        back_populates="conversation",
        cascade="all, delete-orphan",
        order_by="Message.id",
        foreign_keys="Message.conversation_id",
    )


class Message(Base):
    """消息表：对话中的单条消息。"""

    __tablename__ = "messages"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    conversation_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("conversations.id", ondelete="CASCADE"), nullable=False, index=True, comment="对话 ID",
    )
    role: Mapped[str] = mapped_column(String(20), nullable=False, comment="角色：system/user/assistant/tool")
    content: Mapped[str] = mapped_column(Text, nullable=False, comment="消息内容")
    # P1-4 消息树：父消息 ID（同会话内）。NULL=会话首条（根节点）。
    # regenerate/edit 不断尾重写——新回复作为兄弟节点挂在同一 parent 下，
    # 旧分支完整保留，切换分支 = 换一条回溯链
    parent_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("messages.id", use_alter=True), nullable=True, index=True,
        comment="父消息 ID（消息树）；NULL=根节点",
    )
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, server_default=func.now(), comment="创建时间")
    # metadata：存储 AI 回复的元数据（thinking 思考过程、tool_calls 工具调用、credits_consumed 积分消耗）
    # 仅 assistant 消息使用；user 消息可为空
    metadata_: Mapped[dict | None] = mapped_column("metadata", JSON, nullable=True, comment="消息元数据：thinking/tool_calls/credits_consumed")

    # P1-4 修复（2026-11-02）：双向 FK 环下必须显式 foreign_keys（同上 messages 注释）
    conversation: Mapped["Conversation"] = relationship(
        "Conversation", back_populates="messages", foreign_keys=[conversation_id],
    )
    # P1-4 消息树：父消息（工作内存中按需查询，不做 ORM 级联）
    parent: Mapped["Message | None"] = relationship("Message", remote_side="Message.id", foreign_keys=[parent_id])
