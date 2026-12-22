"""模板相关 Pydantic schema。

模板类型（kind）与 payload 结构：
  - prompt        prompt 字段承载内容，payload 为空
  - work_doc      payload = {file_name, file_type, fill_prompt, variables?, content?|asset_url?}
                    - file_name   落盘文件名（含扩展名，支持 {var} 占位符）
                    - file_type   文档类型：md/docx/xlsx/pptx
                    - variables   变量表单 [{key,label,type,required,placeholder,default,options}]
                    - content     内联文本内容（md 模板直接存内容，做同款直接落盘）
                    - asset_url   模板文件下载相对路径（docx 等二进制模板，POST /{id}/asset 下载；
                                   与 content 二选一）
                    - fill_prompt AI 填充指令（{var} 占位符替换表单值，{file_path} 注入落盘路径）
  - code_repo     payload = {git_url, default_branch?, install_command, run_command, verified}
                    - git_url     白名单 git 仓库地址
                    - install_command / run_command  引导执行的安装/启动命令
                    - verified    管理端验证标记（白名单可信度）
  - design_graph  payload = {graph: {nodes: [...], edges: [...]}}（画板工作流）
"""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field, model_validator

TemplateKind = Literal["prompt", "work_doc", "code_repo", "design_graph"]

_KIND_REQUIRED_KEYS: dict[str, tuple[str, ...]] = {
    "work_doc": ("file_name", "file_type", "fill_prompt"),
    "code_repo": ("git_url",),
    "design_graph": ("graph",),
}


class TemplateBase(BaseModel):
    """模板基础字段（写入类 schema 公共部分，含 kind/payload 交叉校验）。"""

    name: str = Field(..., max_length=60, description="模板名称")
    description: str | None = Field(None, max_length=255, description="模板描述")
    mode: str | None = Field(None, description="适用模式：work/code/design；为空表示通用")
    category: str | None = Field(None, max_length=40, description="分类标签")
    icon: str | None = Field(None, max_length=20, description="图标 emoji")
    kind: TemplateKind = Field("prompt", description="模板类型")
    prompt: str | None = Field(None, description="模板的首条用户消息（仅 prompt 类型）")
    # M1 Agent 模板标签：AI 用法说明——模板标签展开时随正文注入，告知 LLM 套用场景
    usage_hint: str | None = Field(None, max_length=255, description="AI 用法说明（模板标签展开时随正文注入）")
    payload: dict | None = Field(None, description="内容模板包 JSON（结构按 kind 区分，见模块 docstring）")
    thumb_url: str | None = Field(None, max_length=255, description="卡片缩略图相对路径")
    # 工具链 JSON：兼容两种格式
    #   - 简单字符串列表（系统预置模板）：["read_file", "run_command"]
    #   - 完整对象列表（带参数的工具链）：[{"tool": "read_file", "args": {"path": "README.md"}}]
    initial_tools: list[str | dict] | None = Field(None, description="自动执行的工具链 JSON")

    @model_validator(mode="after")
    def _check_kind_payload(self) -> "TemplateBase":
        """按 kind 校验内容载体：prompt 走 prompt 字段，内容模板走 payload。"""
        if self.kind == "prompt":
            if not (self.prompt and self.prompt.strip()):
                raise ValueError("prompt 类型模板必须填写 prompt 字段")
            return self
        if self.kind not in _KIND_REQUIRED_KEYS:
            raise ValueError(f"未知模板类型: {self.kind}")
        if not self.payload:
            raise ValueError(f"{self.kind} 类型模板必须提供 payload")
        missing = [k for k in _KIND_REQUIRED_KEYS[self.kind] if k not in self.payload]
        if missing:
            raise ValueError(f"{self.kind} 模板 payload 缺少字段: {', '.join(missing)}")
        if self.kind == "work_doc":
            # 内容载体二选一：内联文本 content（md）或模板文件 asset_url（docx/xlsx/pptx）
            if not (self.payload.get("content") or self.payload.get("asset_url")):
                raise ValueError("work_doc 模板必须提供 content（内联文本）或 asset_url（模板文件）")
        return self


class TemplateCreate(TemplateBase):
    """创建模板（用户自定义，is_system 自动为 False；用户侧仅允许 prompt 类型）。"""


class TemplateUpdate(BaseModel):
    """更新模板（部分更新，全字段可选，交叉校验由 API 层按最终状态执行）。"""

    name: str | None = None
    description: str | None = None
    mode: str | None = None
    category: str | None = None
    icon: str | None = None
    kind: TemplateKind | None = None
    prompt: str | None = None
    usage_hint: str | None = None
    payload: dict | None = None
    thumb_url: str | None = None
    # 工具链 JSON：兼容字符串列表与对象列表两种格式（详见 TemplateBase 注释）
    initial_tools: list[str | dict] | None = None
    enabled: bool | None = None
    sort_order: int | None = None


class TemplateOut(BaseModel):
    """模板输出（独立结构不继承 Base，避免读取历史数据触发写入校验）。"""

    id: int
    user_id: int | None
    name: str
    description: str | None
    mode: str | None
    category: str | None
    icon: str | None
    kind: str
    prompt: str | None
    usage_hint: str | None
    payload: dict | None
    thumb_url: str | None
    initial_tools: list | None
    is_system: bool
    enabled: bool
    use_count: int
    sort_order: int
    created_at: datetime
    updated_at: datetime

    class Config:
        from_attributes = True


class TemplateAdminOut(TemplateOut):
    """管理后台输出：附带创建者信息便于审计（系统预置模板 user_id=None，username/email 为 None）。"""

    username: str | None = Field(None, description="创建者用户名")
    email: str | None = Field(None, description="创建者邮箱")
