"""敏感字段对称加密工具。

使用 cryptography.fernet（AES-128-CBC + HMAC-SHA256）对存储在数据库中的
敏感配置（如 MCP 服务器 env 中的 API Key/Token）进行加密。
主密钥从环境变量 MCP_ENCRYPTION_KEY 读取；未配置时启动阶段生成一次并打印，
但每次重启会变更换密钥导致旧密文无法解密，因此生产环境必须在 .env 显式设置。
"""

from __future__ import annotations

import os
import sys

from cryptography.fernet import Fernet, InvalidToken

# 模块级单例：首次访问时按需初始化
_fernet: Fernet | None = None
# 是否已向控制台打印过密钥提示（避免重复刷屏）
_hint_printed: bool = False


def _load_or_generate_key() -> str:
    """读取 MCP_ENCRYPTION_KEY；未配置则生成并打印一次性提示。

    Returns:
        Fernet 可识别的 url-safe base64 密钥字符串。
    """
    global _hint_printed
    key = os.environ.get("MCP_ENCRYPTION_KEY", "").strip()
    if key:
        return key
    # 未配置：进程内生成一把临时密钥（重启后会变，无法解密旧密文）
    key = Fernet.generate_key().decode("ascii")
    if not _hint_printed:
        _hint_printed = True
        # 打印到 stderr，醒目提示运维写入 .env
        print(
            "\n" + "!" * 64
            + "\n[安全提示] 未配置 MCP_ENCRYPTION_KEY，已临时生成密钥："
            f"\n  MCP_ENCRYPTION_KEY={key}"
            + "\n请将上面这行写入 .env 并重启，否则重启后已加密的 MCP env 将无法解密。"
            + "\n" + "!" * 64 + "\n",
            file=sys.stderr,
            flush=True,
        )
    return key


def get_fernet() -> Fernet:
    """获取 Fernet 单例（惰性初始化）。"""
    global _fernet
    if _fernet is None:
        _fernet = Fernet(_load_or_generate_key().encode("ascii"))
    return _fernet


def init_crypto() -> None:
    """启动期初始化校验：提前触发密钥加载与 Fernet 构造。

    在 main.py lifespan 中调用，使密钥缺失/格式错误在启动阶段即暴露，
    而不是延迟到首个加解密请求。
    """
    get_fernet()


def encrypt(plaintext: str) -> str:
    """加密明文，返回 Fernet token 字符串。

    Args:
        plaintext: 待加密的明文（如 JSON 字符串）。

    Returns:
        加密后的 token 字符串，可直接写入数据库 Text 字段。
    """
    if plaintext is None or plaintext == "":
        return plaintext
    token = get_fernet().encrypt(plaintext.encode("utf-8"))
    return token.decode("ascii")


def decrypt(ciphertext: str) -> str:
    """解密 Fernet token，返回明文。

    Args:
        ciphertext: encrypt() 产出的 token 字符串。

    Returns:
        原始明文。

    Raises:
        ValueError: 密文无效或密钥不匹配。
    """
    if ciphertext is None or ciphertext == "":
        return ciphertext
    try:
        return get_fernet().decrypt(ciphertext.encode("ascii")).decode("utf-8")
    except InvalidToken as exc:
        # 转为统一 ValueError，便于上层按业务异常处理
        raise ValueError("MCP env 密文无效或主密钥不匹配") from exc
