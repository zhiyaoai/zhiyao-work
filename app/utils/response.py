"""统一响应工具函数。

提供成功与失败响应的快捷构造方法，统一 API 输出格式。
"""

from typing import Any, Optional

from fastapi.responses import JSONResponse


def success(data: Any = None, message: str = "success", code: int = 200) -> dict:
    """构造成功响应字典。

    Args:
        data: 响应数据。
        message: 提示信息。
        code: 业务状态码。

    Returns:
        统一格式的响应字典。
    """
    return {"code": code, "message": message, "data": data}


def error(message: str = "error", code: int = 400, data: Optional[Any] = None,
          http_status: int = 400) -> JSONResponse:
    """构造失败响应（返回 JSONResponse 以便设置 HTTP 状态码）。

    Args:
        message: 错误信息。
        code: 业务状态码。
        data: 附加数据。
        http_status: HTTP 状态码。

    Returns:
        JSONResponse 实例。
    """
    return JSONResponse(
        status_code=http_status,
        content={"code": code, "message": message, "data": data},
    )
