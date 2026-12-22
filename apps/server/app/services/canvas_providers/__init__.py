"""工作流画板执行层 —— Provider 适配器包。

支持 6 类节点（text/image/video/audio/note/stitch）的多协议生成调用：
- text/audio：同步返回
- image/video：异步任务 + 轮询（Cyberbara / Replicate / Agnes / Seedance）
- stitch：本地 ffmpeg 串接成片（不调远程模型）
"""

from .base import NodeExecutor, ExecutionResult
from .cyberbara import CyberbaraProvider
from .replicate import ReplicateProvider
from .agnes import AgnesProvider
from .openai_compat import OpenAICompatProvider
from .seedance import SeedanceProvider
from .stitch import StitchProvider

__all__ = [
    "NodeExecutor",
    "ExecutionResult",
    "CyberbaraProvider",
    "ReplicateProvider",
    "AgnesProvider",
    "OpenAICompatProvider",
    "SeedanceProvider",
    "StitchProvider",
]
