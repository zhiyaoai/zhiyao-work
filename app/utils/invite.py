"""邀请码生成与解析工具。

邀请码基于用户 ID 双向生成，无需独立存储：
- encode: user_id → 6 位短码
- decode: 6 位短码 → user_id

编码表：去除易混淆字符（0/O/I/1/L），32 个字符的 base32 变体。
为避免 user_id=1 对应极短码，编码时加上偏移量 1000。
"""

# 32 个字符的编码表（去除 0/O/I/1/L 等易混淆字符）
_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
_BASE = len(_ALPHABET)  # 32
_CODE_LENGTH = 6  # 邀请码固定长度
# 偏移量：避免 user_id=1 生成极短码
_OFFSET = 1000


def encode_invite_code(user_id: int) -> str:
    """将用户 ID 编码为 6 位邀请码。

    Args:
        user_id: 用户 ID

    Returns:
        6 位大写字母+数字的邀请码
    """
    n = user_id + _OFFSET
    chars = []
    while n > 0:
        chars.append(_ALPHABET[n % _BASE])
        n //= _BASE
    # 补齐到 6 位（左侧用首字符填充）
    while len(chars) < _CODE_LENGTH:
        chars.append(_ALPHABET[0])
    return "".join(reversed(chars))


def decode_invite_code(code: str) -> int | None:
    """将 6 位邀请码解码为用户 ID。

    Args:
        code: 邀请码字符串

    Returns:
        用户 ID；若码格式非法返回 None
    """
    if not code or len(code) != _CODE_LENGTH:
        return None
    code = code.upper().strip()
    n = 0
    for ch in code:
        idx = _ALPHABET.find(ch)
        if idx < 0:
            return None
        n = n * _BASE + idx
    # 减去偏移量
    user_id = n - _OFFSET
    if user_id <= 0:
        return None
    return user_id
