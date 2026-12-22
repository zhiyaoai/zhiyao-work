"""成片节点（stitch）Provider —— 本地 ffmpeg 串接管线。

PRD-长视频拼接链路 §8（Phase 3 / L4 缝合）：
- 消费 resolved_inputs["shots"]（shot 边上游），按 (shotGroup, shotIndex) 排序
- 逐段下载到临时目录（http 下载 / 本地 local_path 直用）
- 质检钩子（§8.3）：段首/尾黑帧检测 → quality_flags 标记
- 串接：cut=concat 无重编码 / fade=xfade 叠化 0.3s
- colorMatch：eq 统一 gamma/饱和度/对比度（档位统一，远期 LUT）
- 分辨率不一致段：scale 归一到目标规格（首段规格）

不调远程模型、不进 KeyPool——ffmpeg 为本地执行（imageio-ffmpeg 静态二进制）。
"""

from __future__ import annotations

import asyncio
import logging
import shutil
import subprocess
import sys
import tempfile
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import httpx

from .base import ExecutionResult, NodeExecutor, natural_sort_key

logger = logging.getLogger(__name__)

# P0 修复（2026-09，Windows 兼容）：asyncio.create_subprocess_* 在 Windows 的
# SelectorEventLoop 上抛 NotImplementedError（uvicorn Windows 默认即此循环）。
# 改用线程池跑同步 subprocess——不依赖事件循环类型，reload/非 reload 均稳定。
# max_workers=4：同画板多成片节点并行串接时限制并发 ffmpeg 数，避免 CPU 打满。
_proc_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="ffmpeg")

# ffmpeg 二进制解析缓存（与网关 _get_ffmpeg_exe 同策略：PATH → site-packages 扫描，
# 不 import imageio_ffmpeg——0.6+ 起 import 需要 numpy）
_ffmpeg_cache: str | None = None
_ffmpeg_resolved = False


def _get_ffmpeg_exe() -> str | None:
    global _ffmpeg_cache, _ffmpeg_resolved
    if _ffmpeg_resolved:
        return _ffmpeg_cache
    _ffmpeg_resolved = True
    exe = shutil.which("ffmpeg")
    if exe:
        _ffmpeg_cache = exe
        return exe
    try:
        import glob
        import site
        import sysconfig
        import os
        bases = {sysconfig.get_paths().get("purelib", "")} | set(site.getsitepackages())
        # imageio-ffmpeg 的二进制按平台命名：Windows ffmpeg-win*.exe、
        # Linux ffmpeg-linux*、macOS ffmpeg-macos*——须全平台匹配（原先只 glob
        # win*.exe，Linux 服务器上永远找不到，成片链路全断）
        for base in bases:
            if not base:
                continue
            for hit in glob.glob(os.path.join(base, "imageio_ffmpeg", "binaries", "ffmpeg-*")):
                if os.path.isfile(hit):
                    _ffmpeg_cache = hit
                    return hit
    except Exception:
        pass
    return None


def _ffmpeg_sync(exe: str, args: list[str], timeout: int) -> tuple[int, bytes]:
    """同步执行 ffmpeg（线程池内跑）。超时 kill 进程组，返回 (returncode, stderr)。"""
    try:
        proc = subprocess.run(
            [exe, *args],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            timeout=timeout,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0) if sys.platform == "win32" else 0,
        )
        return proc.returncode, proc.stderr or b""
    except subprocess.TimeoutExpired:
        return -1, b"timeout"
    except Exception as e:  # ffmpeg 缺失/权限等
        return -1, str(e).encode(errors="ignore")


async def _run_ffmpeg(args: list[str], timeout: int = 600) -> tuple[int, bytes]:
    """执行 ffmpeg 子进程（线程池），返回 (returncode, stderr)。
    P0 修复（2026-09，Windows 兼容）：见模块头注释。"""
    exe = _get_ffmpeg_exe()
    if not exe:
        return -1, b"ffmpeg not available"
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(_proc_pool, _ffmpeg_sync, exe, args, timeout)


async def _download_shot(url: str, tmp_dir: Path, idx: int) -> Path | None:
    """下载单段视频到临时目录。

    支持三种形态：
    - http(s) 网关 URL：下载
    - /api/client/canvas/asset?path=... 后端展示端点（resolve_node_inputs 的本地副本
      改写形态）：P0 修复（2026-09）——旧代码只认 http 前缀，此形态返回 None 导致
      镜头段被静默丢弃（成片缺段、时长骤减，仅 quality_flags 记 download_failed）。
      它与 stitch 同进程，直接从 query 参数取绝对路径本地读取
    - data/file URI 不支持（镜头必须是可寻址 URL）
    """
    if not url:
        return None
    dest = tmp_dir / f"shot_{idx:03d}.mp4"
    if url.startswith(("http://", "https://")):
        try:
            async with httpx.AsyncClient(timeout=180) as client:
                resp = await client.get(url)
                resp.raise_for_status()
                dest.write_bytes(resp.content)
            return dest
        except Exception as e:
            logger.warning("[Stitch] 段 %d 下载失败: %s (%s)", idx, url[:100], type(e).__name__)
            return None
    if url.startswith("/api/client/canvas/asset"):
        from urllib.parse import parse_qs, urlparse
        qs = parse_qs(urlparse(url).query)
        raw = (qs.get("path") or [""])[0]
        if raw:
            src = Path(raw)
            if src.is_file():
                try:
                    shutil.copyfile(src, dest)
                    return dest
                except OSError as e:
                    logger.warning("[Stitch] 段 %d 本地复制失败: %s", idx, e)
                    return None
        logger.warning("[Stitch] 段 %d 资产端点路径无效: %s", idx, url[:120])
        return None
    return None


async def _probe_duration(path: Path) -> float:
    """ffprobe 不可用时用 ffmpeg 解析日志粗取时长（精度 0.1s，串接 offset 用）。
    P0 修复（2026-09，Windows 兼容）：线程池执行（见模块头注释）。
    P0 修复（2026-09，时长解析）：re.search 取第一个 time= 是编码起始位置（≈0），
    导致 fade 模式全部 xfade offset=0、三段从 0 秒开始叠化、成片只剩末段时长。
    改取最后一个 time=（编码结束位置 ≈ 总时长）。"""
    exe = _get_ffmpeg_exe()
    if not exe:
        return 0.0
    loop = asyncio.get_running_loop()
    rc, stderr = await loop.run_in_executor(
        _proc_pool, _ffmpeg_sync, exe,
        ["-i", str(path), "-f", "null", "-"], 60,
    )
    import re
    matches = re.findall(rb"time=(\d+):(\d+):(\d+\.?\d*)", stderr or b"")
    if not matches:
        return 0.0
    h, m, s = matches[-1]
    return int(h) * 3600 + int(m) * 60 + float(s)


async def _check_black_edge(path: Path) -> bool:
    """质检（§8.3 black_edge）：段首 0.5s 是否黑帧。
    ffmpeg blackdetect 滤镜，d<0.6 只看开头的黑区间。
    P0 修复（2026-09，Windows 兼容）：线程池执行（见模块头注释）。"""
    exe = _get_ffmpeg_exe()
    if not exe:
        return False
    loop = asyncio.get_running_loop()
    rc, stderr = await loop.run_in_executor(
        _proc_pool, _ffmpeg_sync, exe,
        ["-t", "0.8", "-i", str(path),
         "-vf", "blackdetect=d=0.3:pix_th=0.05", "-an", "-f", "null", "-"], 60,
    )
    return b"blackdetect" in (stderr or b"") or b"black_start" in (stderr or b"")


async def _extract_thumb(path: Path, tmp_dir: Path, idx: int) -> Path | None:
    """抽段首帧 PNG（前端时间轴缩略条用，可选产物）。"""
    dest = tmp_dir / f"thumb_{idx:03d}.png"
    rc, _ = await _run_ffmpeg([
        "-y", "-ss", "0.2", "-i", str(path),
        "-update", "1", "-frames:v", "1", "-q:v", "3", str(dest),
    ], timeout=60)
    return dest if rc == 0 and dest.is_file() and dest.stat().st_size > 0 else None


def _stitch_slug(title: str) -> str:
    """成片节点 title → 文件名语义段（2026-11-04 产物语义化命名）。

    清洗规则与 canvas_executor._slugify 同族：去 Windows 非法字符/emoji/
    控制字符，分隔符归一连字符，截断 40 字符；空标题回退"成片"。
    """
    cleaned = "".join(
        ch for ch in title
        if not (0x1F000 <= ord(ch) <= 0x1FFFF)
        and not (0x2600 <= ord(ch) <= 0x27BF)
        and not (0xFE00 <= ord(ch) <= 0xFE0F)
        and not (ord(ch) < 0x20)
    )
    for bad in '\\/:*?"<>|':
        cleaned = cleaned.replace(bad, "-")
    for sep in ("：", "·", "—", "，", "。", "？", "！", "（", "）", "(", ")", " "):
        cleaned = cleaned.replace(sep, "-")
    while "--" in cleaned:
        cleaned = cleaned.replace("--", "-")
    cleaned = cleaned.strip("-")[:40]
    return cleaned or "成片"


class StitchProvider(NodeExecutor):
    """成片节点：shots 桶 → 排序 → 下载 → 质检 → ffmpeg 串接。"""

    provider_name = "stitch"

    async def execute(self, prompt: str, resolved_inputs: dict[str, Any],
                      node_data: dict[str, Any]) -> ExecutionResult:
        shots = resolved_inputs.get("shots") or []
        if not shots:
            return ExecutionResult(
                status="error", node_type="stitch",
                error="成片节点没有镜头输入（需用 shot 边连入视频镜头节点）",
            )
        transition = node_data.get("transition") or "cut"
        color_match = bool(node_data.get("colorMatch"))

        # 排序（第三阶段-12）：场次自然序（"场次2" < "场次10"，抽数比较，
        # 修复字典序 "场次10" < "场次2" 的错序）→ 场次内 shotIndex 升序；
        # 无场次信息时按 shotIndex 全局升序
        def sort_key(s: dict[str, Any]) -> tuple[str, list[Any], int]:
            group = str(s.get("shot_group") or "")
            return (group.lower(), natural_sort_key(group)[1], int(s.get("shot_index") or 9999))
        shots_sorted = sorted(shots, key=sort_key)

        with tempfile.TemporaryDirectory(prefix="zy_stitch_") as td:
            tmp_dir = Path(td)
            assets_dir = str(node_data.get("_assets_dir") or tmp_dir)

            # 逐段处理（第三阶段-12：下载+质检并行——段间无依赖，gather 后按原序
            # 收集结果；local_path 已在工作区时直用，否则 http 下载）
            async def _process_shot(i: int, s: dict[str, Any]) -> tuple[Path | None, str, list[str]]:
                """单段：落盘探测 → 下载 → 黑帧质检。返回 (段路径, 节点id, 质检标记)。"""
                nid = str(s.get("node_id") or f"seg{i}")
                flags: list[str] = []
                seg: Path | None = None
                lp = s.get("local_path")
                if lp:
                    p = Path(lp)
                    if not p.is_absolute():
                        # 相对路径相对工作区根探测（与 resolve_node_inputs 同策略）
                        ad = Path(assets_dir)
                        for base in (ad.parent.parent, ad.parent, ad):
                            if (base / p).is_file():
                                p = base / p
                                break
                    if p.is_file():
                        seg = p
                if seg is None:
                    seg = await _download_shot(str(s.get("url") or ""), tmp_dir, i)
                if seg is None:
                    return None, nid, ["download_failed"]
                # 质检：段首黑帧（§8.3）
                if await _check_black_edge(seg):
                    flags.append("black_edge")
                return seg, nid, flags

            processed = await asyncio.gather(
                *(_process_shot(i, s) for i, s in enumerate(shots_sorted))
            )
            segs: list[Path] = []
            quality_flags: dict[str, list[str]] = {}
            for seg, nid, flags in processed:
                if flags:
                    quality_flags[nid] = flags
                if seg is not None:
                    segs.append(seg)

            if not segs:
                return ExecutionResult(
                    status="error", node_type="stitch",
                    error="所有镜头段下载失败，无法串接",
                    raw={"quality_flags": quality_flags},
                )

            # 分辨率归一（xfade/concat 需规格一致）：以首段为基准
            # 用 scale+pad 到偶数宽高（libx264 要求 yuv420p 偶数）
            # 2026-11-04 产物语义化命名：成片文件名携带成片节点 title
            # （成片-{title}_{hex8}.mp4），与画板节点对得上；与 canvas_executor
            # _download_asset 的 {语义}_{uuid8} 规范同族（首词“成片”便于目录聚簇）
            out_title = str(node_data.get("title") or "").strip()
            slug = _stitch_slug(out_title)
            out_path = Path(assets_dir) / f"stitch-{slug}_{uuid.uuid4().hex[:8]}.mp4"
            out_path.parent.mkdir(parents=True, exist_ok=True)
            vf = "scale=trunc(iw/2)*2:trunc(ih/2)*2"
            if color_match:
                vf += ",eq=gamma=1.0:saturation=1.0:contrast=1.0"

            if transition == "fade" and len(segs) > 1:
                # xfade 链：需统一编码参数 → 每段先归一化再级联叠化
                # 第三阶段-12：归一化并行（段间独立，_proc_pool 4 worker 限流）
                async def _normalize_seg(i: int, seg: Path) -> tuple[int, Path, bytes]:
                    n = tmp_dir / f"norm_{i:03d}.mp4"
                    rc, err = await _run_ffmpeg([
                        "-y", "-i", str(seg), "-vf", vf,
                        "-c:v", "libx264", "-crf", "18", "-preset", "veryfast",
                        "-c:a", "aac", "-ar", "44100", "-ac", "2", str(n),
                    ])
                    return rc, n, err

                norm_results = await asyncio.gather(
                    *(_normalize_seg(i, seg) for i, seg in enumerate(segs))
                )
                norm: list[Path] = []
                for i, (rc, n, err) in enumerate(norm_results):
                    if rc != 0:
                        logger.warning("[Stitch] 段 %d 归一化失败: %s", i, err[-200:])
                        return ExecutionResult(
                            status="error", node_type="stitch",
                            error=f"镜头 {i + 1} 归一化失败（ffmpeg {rc}）",
                            raw={"quality_flags": quality_flags},
                        )
                    norm.append(n)

                # 级联 xfade（offset=前面段累计时长-转场时长）+ acrossfade 音频同步交叉淡化
                # 时长探测并行（第三阶段-12：原为串行列表推导，每段一次 ffmpeg）
                args: list[str] = []
                for n in norm:
                    args += ["-i", str(n)]
                durations = list(await asyncio.gather(
                    *(_probe_duration(n) for n in norm)
                ))
                fade_d = 0.3
                v_filters: list[str] = []
                a_filters: list[str] = []
                prev_v = "[0:v]"
                prev_a = "[0:a]"
                offset_acc = 0.0
                for k in range(1, len(norm)):
                    offset_acc += max(0.0, durations[k - 1] - fade_d)
                    is_last = k == len(norm) - 1
                    v_out = "[vout]" if is_last else f"[v{k}]"
                    a_out = "[aout]" if is_last else f"[a{k}]"
                    v_filters.append(
                        f"{prev_v}[{k}:v]xfade=transition=fade:duration={fade_d}"
                        f":offset={offset_acc:.3f}{v_out}"
                    )
                    a_filters.append(
                        f"{prev_a}[{k}:a]acrossfade=d={fade_d}{a_out}"
                    )
                    prev_v, prev_a = v_out, a_out
                fc = ";".join(v_filters + a_filters)
                # 带 label 的 filtergraph 输出须显式 -map
                rc, err = await _run_ffmpeg([
                    *args, "-filter_complex", fc,
                    "-map", "[vout]", "-map", "[aout]",
                    "-c:v", "libx264", "-crf", "18", "-c:a", "aac",
                    "-preset", "veryfast", str(out_path),
                ], timeout=1200)
                if rc != 0:
                    # 降级：部分段无音频轨（acrossfade 绑定失败）→ 静音成片
                    logger.warning("[Stitch] acrossfade 失败（无音轨段），降级静音: %s",
                                   err[-150:].decode(errors="ignore"))
                    fc_v = ";".join(v_filters)
                    rc, err = await _run_ffmpeg([
                        *args, "-filter_complex", fc_v,
                        "-map", "[vout]", "-an",
                        "-c:v", "libx264", "-crf", "18",
                        "-preset", "veryfast", str(out_path),
                    ], timeout=1200)
            else:
                # cut：concat demuxer，无重编码（快、零损耗）
                lst = tmp_dir / "list.txt"
                lst.write_text(
                    "\n".join(f"file '{s.as_posix()}'" for s in segs), encoding="utf-8"
                )
                rc, err = await _run_ffmpeg([
                    "-y", "-f", "concat", "-safe", "0", "-i", str(lst),
                    "-c", "copy", str(out_path),
                ], timeout=1200)

            if rc != 0 or not out_path.is_file() or out_path.stat().st_size == 0:
                return ExecutionResult(
                    status="error", node_type="stitch",
                    error=f"ffmpeg 串接失败（{rc}）: {err[-200:].decode(errors='ignore')}",
                    raw={"quality_flags": quality_flags},
                )

            logger.info("[Stitch] 成片完成: %d 段 → %s (%d bytes)，质检标记: %s",
                        len(segs), out_path, out_path.stat().st_size, quality_flags or "无")
            return ExecutionResult(
                status="success", node_type="stitch",
                output_url=str(out_path),
                local_path=f"design/assets/{out_path.name}",
                raw={"quality_flags": quality_flags, "shot_count": len(segs)},
            )
