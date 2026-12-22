"""办公工具执行接口（Work 模式工具集）。

2026-10 架构下沉后的云端定位：仅保留两类端点——
  - web_search: 联网搜索（搜索出口 Key/IP 池在服务端，符合"需要服务端
    资产的搜索保留云端"的行业共识）
  - catalog-report: 客户端工具目录上报（数据同步，admin 工具管理页数据源）

以下端点已删除（能力下沉客户端本地执行，云端 Linux 部署形态下原实现失效）：
  - parse_document   → 客户端 SheetJS/jszip/pdfjs-dist 本地解析（用户文档
    不再经过服务器，隐私与延迟双改善；云端缺 pandas 的 500 不可复现）
  - generate_chart   → 客户端 Canvas 2D 本地渲染（纯计算无 Key，原云端
    matplotlib 的中文字体问题随之消失）
  - edit_document    → 客户端 SheetJS/jszip XML 本地编辑（原链路整文件
    base64 上云改完再传回，隐私与带宽双浪费）
  - convert_document → 客户端 xls 走 SheetJS；doc/ppt 走 Electron 主进程
    调用户本机 Office COM（云端 Linux 无 Office，原实现部署即死；
    COM 的正确宿主是装了 Office 的用户桌面端）
"""

import json
import logging
from datetime import datetime, timezone
from pathlib import Path

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from app.api.deps import get_current_user
from app.models.user import User
from app.utils.response import success

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/tools", tags=["办公工具"])


# ============================================================
# 1. 联网搜索（DuckDuckGo HTML 解析，无需 API Key）
# ============================================================

class WebSearchRequest(BaseModel):
    """联网搜索请求。"""
    query: str = Field(..., description="搜索关键词")
    max_results: int = Field(8, description="最大返回结果数", ge=1, le=20)


# DuckDuckGo HTML 搜索端点（无需 API Key，稳定可用）
_DDG_SEARCH_URL = "https://html.duckduckgo.com/html/"
# 模拟浏览器 UA，避免被搜索引擎拒绝
_SEARCH_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)


def _parse_ddg_results(html: str, max_results: int) -> list[dict]:
    """解析 DuckDuckGo HTML 结果页：提取标题、URL、摘要。"""
    import re as _re

    results: list[dict] = []
    # 结果块：<a rel="nofollow" class="result__a" href="...">标题</a>
    # 摘要：<a class="result__snippet" ...>摘要</a>
    links = _re.findall(
        r'class="result__a"[^>]*href="([^"]+)"[^>]*>(.*?)</a>', html, _re.S
    )
    snippets = _re.findall(
        r'class="result__snippet"[^>]*>(.*?)</a>', html, _re.S
    )

    def _strip_tags(s: str) -> str:
        return _re.sub(r"<[^>]+>", "", s).strip()

    def _decode_url(u: str) -> str:
        # DDG 的跳转链接: //duckduckgo.com/l/?uddg=<urlencoded>&rut=...
        from urllib.parse import unquote, parse_qs, urlparse
        if "uddg=" in u:
            qs = parse_qs(urlparse(u).query)
            return unquote(qs.get("uddg", [u])[0])
        return u

    for i, (url, title) in enumerate(links[:max_results]):
        snippet = _strip_tags(snippets[i]) if i < len(snippets) else ""
        results.append({
            "title": _strip_tags(title),
            "url": _decode_url(url),
            "snippet": snippet[:300],
        })
    return results


@router.post("/web_search", summary="联网搜索")
async def web_search(
    payload: WebSearchRequest,
    user: User = Depends(get_current_user),
) -> dict:
    """联网搜索（DuckDuckGo HTML 版，无需 API Key）。

    使用 DuckDuckGo HTML 版搜索端点，解析结果页提取标题、URL 和摘要。
    无需配置 API Key，开箱即用。若 DuckDuckGo 不可达或解析失败，
    返回空结果并附带错误信息，AI 会据此告知用户。

    返回结构：
      {
        "query": "搜索关键词",
        "results": [{"title": "...", "url": "...", "snippet": "..."}],
        "result_count": 5
      }
    """
    query = payload.query.strip()
    if not query:
        raise HTTPException(status_code=400, detail="搜索关键词不能为空")

    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.post(
                _DDG_SEARCH_URL,
                data={"q": query, "b": ""},  # POST 方式提交搜索
                headers={
                    "User-Agent": _SEARCH_UA,
                    "Accept": "text/html,application/xhtml+xml",
                    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
                },
                follow_redirects=True,
            )

        if resp.status_code != 200:
            logger.warning(
                "[web_search] DuckDuckGo 返回非 200: status=%s user=%s query=%s",
                resp.status_code, user.id, query,
            )
            return success({
                "query": query,
                "results": [],
                "result_count": 0,
                "error": f"搜索引擎返回状态码 {resp.status_code}，请稍后重试",
            })

        results = _parse_ddg_results(resp.text, payload.max_results)

        logger.info(
            "[web_search] user=%s query=%s results=%d",
            user.id, query, len(results),
        )

        return success({
            "query": query,
            "results": results,
            "result_count": len(results),
        })

    except httpx.ConnectError:
        logger.warning("[web_search] 无法连接 DuckDuckGo user=%s query=%s", user.id, query)
        return success({
            "query": query,
            "results": [],
            "result_count": 0,
            "error": "无法连接搜索引擎，请检查网络连接",
        })
    except Exception as e:
        logger.exception("[web_search] 搜索异常 user=%s query=%s", user.id, query)
        return success({
            "query": query,
            "results": [],
            "result_count": 0,
            "error": f"搜索失败: {type(e).__name__}",
        })


# ============================================================
# 2. 工具目录上报：客户端 → 后端（admin 工具管理页数据源）
# ============================================================

TOOL_CATALOG_FILE = Path("data") / "tool_catalog.json"


class ToolCatalogReport(BaseModel):
    """客户端工具目录上报。登录后 fire-and-forget POST 一次（App 启动流程），
    内容为 definitions.ts getToolCatalog() 的输出（分组 + 名称/标签/描述）。"""
    client_version: str = Field("unknown", description="客户端版本号")
    groups: list[dict] = Field(..., description="工具目录分组列表 [{group, tools: [{name, label, description}]}]")


@router.post("/catalog-report", summary="上报客户端工具目录")
async def report_tool_catalog(
    payload: ToolCatalogReport,
    user: User = Depends(get_current_user),
) -> dict:
    """接收客户端上报的工具目录快照，覆盖写入 data/tool_catalog.json。

    幂等：每次登录全量覆盖（目录随客户端版本演化，后端只存最新快照）。
    admin 工具管理页经 GET /api/admin/tools/catalog 读取此文件。
    """
    total = sum(len(g.get("tools") or []) for g in payload.groups)
    if total == 0:
        raise HTTPException(status_code=400, detail="工具目录为空，拒绝覆盖")

    data = {
        "client_version": payload.client_version,
        "reported_by": user.id,
        "reported_at": datetime.now(timezone.utc).isoformat(),
        "total_tools": total,
        "groups": payload.groups,
    }
    try:
        TOOL_CATALOG_FILE.parent.mkdir(parents=True, exist_ok=True)
        TOOL_CATALOG_FILE.write_text(
            json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    except Exception as e:
        logger.exception("[catalog-report] 写入失败")
        raise HTTPException(status_code=500, detail=f"工具目录保存失败: {e}")

    logger.info(
        "[catalog-report] user=%s version=%s groups=%d tools=%d",
        user.id, payload.client_version, len(payload.groups), total,
    )
    return success({"total_tools": total})
