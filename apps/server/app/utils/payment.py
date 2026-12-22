"""支付工具模块。

提供易支付（epay）签名生成与支付链接构建功能。
支持标准易支付协议的跳转支付流程。

P0 修复：
- 签名验证改用 hmac.compare_digest 常量时间比较，防时序攻击
- 签名算法从 MD5 升级为 HMAC-SHA256（向后兼容：先验 HMAC-SHA256，失败再 fallback MD5）
- 增加订单金额白名单校验（接收金额 vs 数据库订单金额）
"""

import hashlib
import hmac
import logging
from typing import Any, Dict, Optional
from urllib.parse import urlencode

from app.config import settings

_logger = logging.getLogger(__name__)


def _filter_params(params: Dict[str, Any]) -> str:
    """过滤 sign/sign_type 与空值参数，按参数名升序拼接为 key1=value1&key2=value2。"""
    filtered = {
        k: v for k, v in params.items()
        if k not in ("sign", "sign_type") and v is not None and v != ""
    }
    sorted_items = sorted(filtered.items())
    return "&".join(f"{k}={v}" for k, v in sorted_items)


def _build_sign(params: Dict[str, Any], key: str) -> str:
    """生成易支付 MD5 签名（旧算法，保留向后兼容）。

    签名规则：
    1. 过滤掉 sign、sign_type 和空值参数
    2. 按参数名升序排列
    3. 拼接为 key1=value1&key2=value2 格式
    4. 末尾拼接 &key=商户密钥
    5. 取 MD5（32 位小写）
    """
    query = _filter_params(params)
    # 拼接商户密钥
    sign_str = f"{query}{key}"
    return hashlib.md5(sign_str.encode("utf-8")).hexdigest()


def _build_sign_hmac_sha256(params: Dict[str, Any], key: str) -> str:
    """生成易支付 HMAC-SHA256 签名（新算法，P0 升级）。

    与 MD5 的区别：使用 HMAC 标准构造（key 作为密钥而非简单拼接），
    抗碰撞强度更高，且符合现代支付网关安全要求。
    """
    query = _filter_params(params)
    return hmac.new(key.encode("utf-8"), query.encode("utf-8"), hashlib.sha256).hexdigest()


def build_epay_pay_url(
    config: Dict[str, Any],
    order_no: str,
    amount: float,
    product_name: str,
    payment_type: str = "",
) -> str:
    """构建易支付跳转链接。

    Args:
        config: 支付配置（含 api_url、pid、key）
        order_no: 商户订单号
        amount: 支付金额（元）
        product_name: 商品名称
        payment_type: 支付渠道（alipay/wxpay/qqpay），留空则由网关选择

    Returns:
        完整的支付跳转 URL
    """
    api_url = config.get("api_url", "").rstrip("/")
    pid = config.get("pid", "")
    key = config.get("key", "")

    notify_url = f"{settings.SERVER_URL}/api/client/payments/notify"
    return_url = f"{settings.SERVER_URL}/api/client/payments/return"

    params: Dict[str, Any] = {
        "pid": pid,
        "out_trade_no": order_no,
        "notify_url": notify_url,
        "return_url": return_url,
        "name": product_name,
        "money": f"{amount:.2f}",
    }
    if payment_type:
        params["type"] = payment_type

    # 生成签名
    sign = _build_sign(params, key)
    params["sign"] = sign
    params["sign_type"] = "MD5"

    return f"{api_url}/submit.php?{urlencode(params)}"


def verify_epay_notify(
    params: Dict[str, Any],
    key: str,
    expected_amount: Optional[float] = None,
) -> bool:
    """验证易支付异步通知签名（P0 修复）。

    安全增强：
    1. 常量时间比较：使用 hmac.compare_digest 替代 == 比较签名，防时序攻击。
    2. HMAC-SHA256 优先：先验 HMAC-SHA256（新算法），失败再 fallback MD5（旧算法），
       并记录迁移日志便于运营追踪尚未升级的支付渠道。
    3. 金额白名单校验：若传入 expected_amount（数据库订单金额），则校验通知金额
       与订单金额一致（容差 0.01 元，防金额篡改）。

    Args:
        params: 通知参数（含 sign）
        key: 商户密钥
        expected_amount: 预期订单金额（数据库订单金额），None 则跳过金额校验

    Returns:
        签名是否合法（含金额校验）
    """
    received_sign = params.get("sign", "")
    if not received_sign:
        return False

    received_lower = received_sign.lower()

    # 1. 先验 HMAC-SHA256（新算法）
    expected_hmac = _build_sign_hmac_sha256(params, key)
    if hmac.compare_digest(received_lower, expected_hmac):
        return _validate_notify_amount(params, expected_amount)

    # 2. fallback MD5（旧算法，记录迁移日志）
    expected_md5 = _build_sign(params, key)
    if hmac.compare_digest(received_lower, expected_md5.lower()):
        _logger.warning(
            "支付签名仍使用旧 MD5 算法，建议升级为 HMAC-SHA256；"
            "params out_trade_no=%s",
            params.get("out_trade_no"),
        )
        return _validate_notify_amount(params, expected_amount)

    # 签名均不匹配
    return False


def _validate_notify_amount(
    params: Dict[str, Any],
    expected_amount: Optional[float],
) -> bool:
    """校验通知金额与数据库订单金额一致（金额白名单）。

    Args:
        params: 通知参数（含 money 字段）
        expected_amount: 预期订单金额；None 则跳过校验（向后兼容）

    Returns:
        金额是否一致（容差 0.01 元）
    """
    if expected_amount is None:
        # 未提供预期金额，跳过校验（向后兼容，调用方未传时）
        return True
    try:
        notify_money = float(params.get("money", ""))
    except (ValueError, TypeError):
        return False
    # 容差 0.01 元，避免浮点精度问题
    return abs(notify_money - float(expected_amount)) < 0.01
