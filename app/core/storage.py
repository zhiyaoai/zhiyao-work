"""模板资产文件存储。

管理端上传模板缩略图 / 模板文件（docx/xlsx/pptx 等），落盘到
data/template_assets/ 目录；客户端通过 /api/client/templates/{id}/asset
经鉴权下载（不做公开静态挂载，避免未授权抓取）。

路径约定：
  - 库内存相对路径（如 "template_assets/tpl_a1b2c3d4.docx"）
  - 磁盘上以 uuid 前缀重命名，防止同名覆盖与路径注入
"""

import uuid
from pathlib import Path

# 资产根目录（相对服务启动目录，与 design/assets/ 同级的运行时数据目录约定）
TEMPLATE_ASSETS_DIR = Path("data") / "template_assets"

# 相对路径前缀（库内存储的统一前缀）
_TEMPLATE_ASSETS_PREFIX = "template_assets/"

# 允许上传的扩展名白名单
ALLOWED_TEMPLATE_EXTS = {
    # 缩略图
    ".png", ".jpg", ".jpeg", ".webp", ".gif",
    # work_doc 模板文件
    ".docx", ".xlsx", ".pptx", ".md",
    # 通用文档兜底
    ".doc", ".xls", ".ppt", ".txt", ".csv",
}

# 单文件大小上限（50MB，覆盖带内嵌媒体的 pptx）
MAX_TEMPLATE_ASSET_SIZE = 50 * 1024 * 1024


def save_template_asset(content: bytes, orig_filename: str) -> str:
    """保存模板资产文件，返回库内相对路径。

    Args:
        content: 文件二进制内容
        orig_filename: 原始文件名（仅用于取扩展名）

    Returns:
        相对路径（如 "template_assets/tpl_a1b2c3d4.docx"）
    """
    ext = Path(orig_filename).suffix.lower()
    filename = f"tpl_{uuid.uuid4().hex[:12]}{ext}"
    TEMPLATE_ASSETS_DIR.mkdir(parents=True, exist_ok=True)
    (TEMPLATE_ASSETS_DIR / filename).write_bytes(content)
    return f"{_TEMPLATE_ASSETS_PREFIX}{filename}"


def resolve_template_asset(rel_path: str | None) -> Path | None:
    """把库内相对路径解析为磁盘绝对路径（含路径遍历防护）。

    Args:
        rel_path: 库内相对路径（save_template_asset 的返回值）

    Returns:
       合法且存在的文件绝对路径；非法路径 / 越界路径 / 不存在时返回 None
    """
    if not rel_path or not isinstance(rel_path, str):
        return None
    if not rel_path.startswith(_TEMPLATE_ASSETS_PREFIX):
        return None
    # 仅允许相对前缀 + 单段文件名（拒绝 ../ 与子目录穿越）
    name = rel_path[len(_TEMPLATE_ASSETS_PREFIX):]
    if not name or "/" in name or "\\" in name or ".." in name:
        return None
    root = TEMPLATE_ASSETS_DIR.resolve()
    target = (root / name).resolve()
    try:
        target.relative_to(root)
    except ValueError:
        return None
    return target if target.is_file() else None


# ---------- Agent 头像资产（第六十八轮：后台智能体管理支持上传头像） ----------

AGENT_AVATARS_DIR = Path("data") / "agent_avatars"
_AGENT_AVATARS_PREFIX = "agent_avatars/"

# 头像仅允许图片格式
ALLOWED_AGENT_AVATAR_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"}

# 头像单文件上限 2MB（128px 展示尺寸绰绰有余，防止滥用存储）
MAX_AGENT_AVATAR_SIZE = 2 * 1024 * 1024


def save_agent_avatar(content: bytes, orig_filename: str) -> str:
    """保存 Agent 头像，返回库内相对路径（如 "agent_avatars/av_a1b2c3d4.png"）。"""
    ext = Path(orig_filename).suffix.lower()
    filename = f"av_{uuid.uuid4().hex[:12]}{ext}"
    AGENT_AVATARS_DIR.mkdir(parents=True, exist_ok=True)
    (AGENT_AVATARS_DIR / filename).write_bytes(content)
    return f"{_AGENT_AVATARS_PREFIX}{filename}"


def resolve_agent_avatar(rel_path: str | None) -> Path | None:
    """把头像相对路径解析为磁盘绝对路径（含路径遍历防护，规则同模板资产）。"""
    if not rel_path or not isinstance(rel_path, str):
        return None
    if not rel_path.startswith(_AGENT_AVATARS_PREFIX):
        return None
    name = rel_path[len(_AGENT_AVATARS_PREFIX):]
    if not name or "/" in name or "\\" in name or ".." in name:
        return None
    root = AGENT_AVATARS_DIR.resolve()
    target = (root / name).resolve()
    try:
        target.relative_to(root)
    except ValueError:
        return None
    return target if target.is_file() else None
