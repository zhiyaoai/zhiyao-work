"""HTTP 共享基础设施：跨层复用的 httpx 连接池与浏览器伪装头。

P2-11 依赖倒置修复：BROWSER_UA / _extract_origin / _get_httpx_client 原定义在
app.api.client.chat，被 app.services.script_to_storyboard 反向导入（service 层
依赖 api 层）。搬到本中性模块后，api 与 service 双方均从此处 import，
依赖方向恢复为 api → services。代码逐字搬运，零行为变更。
"""

import asyncio
from urllib.parse import urlparse

import httpx

# 模拟浏览器的 User-Agent，避免 API 提供商拒绝非浏览器请求
BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/120.0.0.0 Safari/537.36"
)


def _extract_origin(base_url: str) -> str:
    """从 base_url 中提取 origin（协议+域名+端口），不含路径。

    例如：https://tokenrhythm.studio/v1 → https://tokenrhythm.studio
    """
    parsed = urlparse(base_url)
    return f"{parsed.scheme}://{parsed.netloc}"


# httpx 连接池：按 origin 分组复用 AsyncClient，复用 TLS 连接，降低握手开销
# 每个请求新建 AsyncClient 会重复 TCP/TLS 握手，流式高并发下显著拖慢首 token 时延
_httpx_client_pool: dict[str, httpx.AsyncClient] = {}
# 创建客户端的并发锁，避免高并发下重复实例化（多个协程同时 miss 缓存）
_httpx_client_pool_lock = asyncio.Lock()


async def _get_httpx_client(base_url: str) -> httpx.AsyncClient:
    """获取或创建按 origin 分组的复用型 httpx.AsyncClient。

    复用 TLS 连接，降低握手开销。客户端在模块退出时统一清理，
    不在每次请求结束时 aclose（由 _get_httpx_client 创建的客户端生命周期受池管理）。
    limits 配置：max_connections=100 控制总并发上限，max_keepalive_connections=20 维持空闲连接。
    """
    origin = _extract_origin(base_url)
    async with _httpx_client_pool_lock:
        client = _httpx_client_pool.get(origin)
        if client is None:
            client = httpx.AsyncClient(
                timeout=httpx.Timeout(300.0),
                limits=httpx.Limits(max_connections=100, max_keepalive_connections=20),
            )
            _httpx_client_pool[origin] = client
        return client
