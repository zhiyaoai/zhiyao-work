"""短信验证码服务：生成、存储、发送、校验。

验证码存储在进程内存中（5 分钟过期），适用于单实例部署。
多实例部署应替换为 Redis 等共享存储。

短信发送支持阿里云（完整实现）；其他服务商暂返回未实现。
若未配置有效的 API Key（开发环境），则不真正发送，验证码直接返回给调用方用于测试。
"""

import hashlib
import hmac
import json
import secrets
import time
from datetime import datetime, timezone
from typing import Any, Dict
from urllib.parse import quote

import httpx
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.settings import get_auth_methods

# 手机号 -> {code, expire_at}
_SMS_CODES: Dict[str, Dict[str, Any]] = {}
_SMS_TTL = 300  # 5 分钟


def _generate_code() -> str:
    """生成 6 位数字验证码。"""
    return f"{secrets.randbelow(1000000):06d}"


def _now() -> float:
    return time.time()


async def send_sms_code(db: AsyncSession, phone: str) -> Dict[str, Any]:
    """生成并发送短信验证码。

    Args:
        db: 异步数据库会话（读取短信服务商配置）
        phone: 手机号

    Returns:
        {"sent": bool, "dev_code": str | None}
        - sent: 是否真实发送短信
        - dev_code: 开发模式下返回的验证码（仅供测试，生产为 None）
    """
    # 生成并存储验证码
    code = _generate_code()
    _SMS_CODES[phone] = {"code": code, "expire_at": _now() + _SMS_TTL}

    config = await get_auth_methods(db)
    phone_cfg = config.phone

    # 开发模式：未配置服务商或 API Key，直接返回验证码（不真正发送）
    if not phone_cfg.sms_provider or not phone_cfg.sms_api_key:
        return {"sent": False, "dev_code": code}

    # 按服务商发送
    provider = phone_cfg.sms_provider.lower()
    try:
        if provider == "aliyun":
            await _send_aliyun(
                phone_cfg.sms_api_key,
                phone_cfg.sms_api_secret,
                phone_cfg.sms_sign_name,
                phone_cfg.sms_template_code,
                phone,
                code,
            )
            return {"sent": True, "dev_code": None}
        # 其他服务商暂未实现，回退到开发模式
        return {"sent": False, "dev_code": code}
    except Exception:
        # 发送失败：清除验证码，避免验证码存在但用户未收到
        _SMS_CODES.pop(phone, None)
        raise


def verify_sms_code(phone: str, code: str) -> bool:
    """校验验证码（成功后自动删除，一次性使用）。

    Args:
        phone: 手机号
        code: 用户输入的验证码

    Returns:
        是否校验通过
    """
    record = _SMS_CODES.get(phone)
    if not record:
        return False
    if _now() > record["expire_at"]:
        _SMS_CODES.pop(phone, None)
        return False
    if record["code"] != code:
        return False
    # 校验通过，删除验证码
    _SMS_CODES.pop(phone, None)
    return True


async def _send_aliyun(
    access_key_id: str,
    access_key_secret: str,
    sign_name: str,
    template_code: str,
    phone: str,
    code: str,
) -> Dict[str, Any]:
    """调用阿里云短信 SendSms 接口发送验证码。

    采用 RPC V1 签名（HMAC-SHA1）。
    """
    params = {
        "AccessKeyId": access_key_id,
        "Format": "JSON",
        "Version": "2017-05-25",
        "SignatureMethod": "HMAC-SHA1",
        "SignatureVersion": "1.0",
        "SignatureNonce": secrets.token_hex(16),
        "Timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "Action": "SendSms",
        "PhoneNumbers": phone,
        "SignName": sign_name,
        "TemplateCode": template_code,
        "TemplateParam": json.dumps({"code": code}, ensure_ascii=False),
    }

    # 构造待签名字符串：参数按 key 排序后 RFC3986 编码
    sorted_items = sorted(params.items())
    canonicalized = "&".join(f"{quote(k, safe='')}={quote(str(v), safe='')}" for k, v in sorted_items)
    string_to_sign = "GET&" + quote("/", safe="") + "&" + quote(canonicalized, safe="")

    # HMAC-SHA1 签名
    hmac_key = (access_key_secret + "&").encode("utf-8")
    signature = hmac.new(
        hmac_key, string_to_sign.encode("utf-8"), hashlib.sha1
    ).digest()
    import base64
    params["Signature"] = base64.b64encode(signature).decode("utf-8")

    async with httpx.AsyncClient(timeout=10) as client:
        resp = await client.get("https://dysmsapi.aliyuncs.com/", params=params)
        data = resp.json()
        if data.get("Code") != "OK":
            raise RuntimeError(f"阿里云短信发送失败: {data.get('Message', data)}")
        return data
