"""对话历史相关的 Pydantic 数据验证模型。"""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field


class MessageOut(BaseModel):
    """消息输出。"""
    id: int
    role: str
    content: str
    created_at: datetime
    # P1-4 消息树：父消息 ID（NULL=根节点）。前端沿链重建当前分支
    parent_id: int | None = None
    # P1-4 消息树：同父兄弟数（含自身）。>1 时前端渲染 ‹k/n› 分支切换器
    sibling_count: int = 1
    # P1-4 消息树：本条在兄弟中的序号（1-based，按 id 升序）。‹k/n› 的 k
    sibling_index: int = 1
    # 消息元数据：thinking 思考过程、fcToolCalls 工具调用、creditsConsumed 积分消耗
    # 字段名 metadata_ 与 ORM 属性名一致（metadata 是 SQLAlchemy 保留属性）
    # serialization_alias 让 JSON 输出 key 为 "metadata"
    metadata_: dict | None = Field(None, serialization_alias="metadata")

    class Config:
        from_attributes = True


class ConversationOut(BaseModel):
    """对话输出。"""
    id: int
    title: str
    model_name: str | None = None
    mode: str = "code"
    message_count: int = 0
    created_at: datetime
    updated_at: datetime

    class Config:
        from_attributes = True


class ConversationDetail(ConversationOut):
    """对话详情（含消息列表）。"""
    messages: list[MessageOut] = []
    # 对标 Trae：已读文件上下文（恢复对话时前端用于重建 context state）
    context: dict | None = None


class CreateConversationRequest(BaseModel):
    """创建对话请求。"""
    title: str = Field("新对话", max_length=200)
    model_name: str | None = Field(None, max_length=100)
    mode: str = Field("code", description="应用模式：work/code/design")


class UpdateConversationRequest(BaseModel):
    """更新对话请求。"""
    title: str | None = Field(None, max_length=200)


class ToolCallFunction(BaseModel):
    """工具调用函数（OpenAI function calling 格式）。"""
    name: str
    arguments: str  # JSON 字符串，由前端解析


class ToolCallInfo(BaseModel):
    """单次工具调用（OpenAI tool_calls 元素）。"""
    id: str
    type: str = "function"
    function: ToolCallFunction


class ToolDefinition(BaseModel):
    """工具定义（OpenAI tools 数组元素）。"""
    type: str = "function"
    function: dict  # {name, description, parameters(JSON schema)}


class CustomModelDirect(BaseModel):
    """用户自定义模型直连配置（设置页配置的 OpenAI 兼容模型）。

    传入 chat_stream 时后端用该配置直连转发（解决 Electron 前端 CORS），
    不查 model_id、不进 KeyPool、倍率恒 0——不消耗积分。
    max_tokens/context_window 仅供后端 cap 生成上限；上下文预算在前端。
    """
    model: str = Field(..., description="实际模型名，如 gpt-4o")
    base_url: str = Field(..., description="API 基础地址（OpenAI 兼容）")
    api_key: str = Field("", description="API Key（本地模型可为空）")
    max_tokens: int | None = Field(None, description="单次生成上限（输出），None=16384")


class ChatMessage(BaseModel):
    """聊天消息。

    支持原生 function calling：
    - assistant 消息可携带 tool_calls（模型发起的工具调用）
    - tool 消息携带 tool_call_id（工具执行结果回传）
    """
    role: Literal["system", "user", "assistant", "tool"]
    content: str | None = None  # assistant 带 tool_calls 时 content 可为 null
    tool_calls: list[ToolCallInfo] | None = None  # 仅 assistant + 原生 FC
    tool_call_id: str | None = None  # 仅 role=tool
    name: str | None = None  # 仅 role=tool，工具名
    # w3-3 多模态：图片输入（dataUrl 数组，仅 user 消息携带）。
    # 设计原则：content 保持纯文本不动——system 注入/计费估算/DB 存储全链路
    # 均按 string 假定，图片走独立旁路，仅在协议序列化出口组装为多模态 content
    images: list[str] | None = None


class ChatStreamRequest(BaseModel):
    """流式聊天请求。"""
    model_id: int = Field(..., description="模型配置 ID")
    messages: list[ChatMessage] = Field(..., description="消息列表")
    conversation_id: int | None = Field(None, description="对话 ID，为空则创建新对话")
    # P1-4 消息树：本轮 user 消息挂载的父消息 ID（分支锚点）。
    # regenerate/edit 时传被替换消息的 parent（新回复成兄弟分支）；
    # 普通追加时可不传——服务端默认取 conversation.active_leaf_id（线性追加）
    parent_message_id: int | None = Field(
        None, description="父消息 ID（消息树分支锚点）；None=取会话当前 active_leaf_id 线性追加",
    )
    temperature: float = Field(0.7, description="温度参数")
    save: bool = Field(True, description="是否保存消息到对话历史（工具调用循环中设为False）")
    skip_user_save: bool = Field(False, description="跳过保存用户消息（ReAct 循环后续轮次已保存过用户问题，避免重复）")
    tools: list[ToolDefinition] | None = Field(None, description="原生 function calling 工具定义（OpenAI 格式）；为空时走文本标签协议")
    enable_thinking: bool = Field(False, description="是否启用思考模式（GLM/Claude 等模型的 reasoning_content）")
    mode: str = Field("code", description="应用模式：work/code/design，用于后端注入模式专属系统提示词和工具白名单过滤")
    # P1-5 Agent：用户输入 @Agent 时，前端把 agent_id 一并提交
    agent_id: int | None = Field(None, description="激活的 Agent ID（@Agent 语法触发）")
    # P1-8 Memory：当前项目路径（用于注入项目级 rules.md）
    project_path: str | None = Field(None, description="当前项目路径，用于注入项目级规则")
    # Plan/Spec 双档工作流：chat=普通对话，plan=规划模式，spec=规格模式
    # 后端据此在 system prompt 中追加 Plan/Spec 专属指令
    workflow_mode: Literal["chat", "plan", "spec"] = Field("chat", description="工作流模式：chat=普通对话/plan=规划/spec=规格，控制后端注入的提示词")
    # 对标 Trae：已读文件上下文（前端维护，后端持久化到 conversation.context）
    # 结构：{"files": {"src/App.tsx": {"content": "...", "read_at": "iter_1", "modified": false}}}
    context: dict | None = Field(None, description="已读文件上下文（前端维护，后端持久化）")
    # 对标 Trae：前端可控的 max_tokens（None 时用后端默认值）
    # OpenAI 默认 16384（API 自动 cap 到模型上限），Anthropic/Google 默认 8192（模型上限）
    max_tokens: int | None = Field(None, description="单次生成最大 token 数，None 时用后端默认")
    # FC 调用控制透传（第四十七轮）：前端检测到并行批次参数骨架化（多调用+整批空参）后
    # 动态降级自愈——传 tool_choice={type:function,function:{name}} 强制单调用。
    # 此前后端硬编码 tool_choice="auto"，前端的降级参数被静默丢弃（模型继续并行发射丢参批次）
    tool_choice: dict | str | None = Field(
        None,
        description="原生 FC 工具选择（OpenAI tool_choice 协议）；None=auto 保持默认。前端动态降级时传 {type:function,function:{name}} 强制单调用",
    )
    parallel_tool_calls: bool | None = Field(
        None,
        description="是否允许并行工具调用；None=不传（跟随上游默认并行开启）。前端仅在检测到并行丢参时显式传 False",
    )
    # 用户自定义模型直连（设置页配置的 OpenAI 兼容模型）：
    # 传入时后端用该配置直连转发，不查 model_id；倍率恒 0 → 不消耗积分
    custom_model: "CustomModelDirect | None" = Field(
        None,
        description="用户自定义模型直连配置（baseUrl/apiKey/model）；传入时绕过后台模型库，不计费",
    )
    # M1 模板标签持久化断层修复（2026-09）：前端发送前会把 user 消息中的
    # {{tpl:id}} 标记展开为模板全文（AI 需要全文）。此字段携带未展开的标记版
    # 原文——后端保存与标题截断优先用它，历史加载后前端可重新渲染为胶囊标签；
    # 不传（旧客户端/无模板）时回落到 messages 内的展开版，行为不变
    raw_user_content: str | None = Field(
        None,
        description="用户消息的原始标记版（{{tpl:id}} 未展开）；保存历史与对话标题优先用此版本",
    )


class SwitchBranchRequest(BaseModel):
    """P1-4 消息树：切换分支请求。

    仅更新 conversations.active_leaf_id（逻辑切换，零删除零改写）。
    leaf_message_id 必须属于该会话；前端随后按新链重新拉取详情。
    """
    leaf_message_id: int = Field(..., description="目标分支的叶子消息 ID（消息树切换锚点）")


class CodeCompletionRequest(BaseModel):
    """AI 代码补全请求（CUE · 对标 Trae / Cursor Tab）。

    前端编辑器在光标停顿时发送光标前后的代码片段，
    后端调用 LLM 生成补全文本返回（非流式，低延迟优先）。
    """
    model_id: int = Field(..., description="模型配置 ID")
    prefix: str = Field(..., description="光标前的代码（最多 4000 字符）")
    suffix: str = Field("", description="光标后的代码（最多 2000 字符）")
    file_path: str = Field("", description="当前文件路径（用于语言识别）")
    language: str = Field("", description="编程语言（如 typescript/python）")
    # P0 跨文件上下文（gap-roadmap）：前端 codeIndex BM25 检索的相关文件片段，
    # 每条 {path, snippet}，总量 6K 封顶；后端以 <related_files> 块注入 prompt
    related: list[dict] | None = Field(None, description="跨文件相关上下文片段（可选）")
