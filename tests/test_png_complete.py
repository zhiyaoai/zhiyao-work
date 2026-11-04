"""_png_complete PNG 完整性校验测试。

历史事故（2026-09 网关抽帧竞态，静默截断变体）：网关抽帧与 ffmpeg 写入
存在竞态——httpx 下载尾帧时 PNG 仍在写入中途，流被"成功"收满但存的是
半张图（魔数在、IEND 未落盘）——下游把截断图当首帧注入，画面撕裂。
防护：_png_complete 校验文件尾 12 字节 IEND 块（尾 8 字节的 "IEND"+CRC）。

被测：app/services/canvas_executor.py::_png_complete
运行：python -m pytest tests/test_png_complete.py -v
      或 python tests/test_png_complete.py（直跑打印 PASS）
"""

from __future__ import annotations

import sys
import zlib
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.services.canvas_executor import _png_complete


def _chunk(ctype: bytes, data: bytes) -> bytes:
    """构造 PNG 块：4 字节长度 + 类型 + 数据 + CRC32。"""
    return (len(data).to_bytes(4, "big") + ctype + data
            + (zlib.crc32(ctype + data) & 0xFFFFFFFF).to_bytes(4, "big"))


def _make_png() -> bytes:
    """构造真实结构的最小 PNG：8 字节签名 + IHDR 最小块 + IEND 块。

    与真实文件落盘形态一致（非手拼魔数），确保校验走真实解析路径。
    """
    sig = b"\x89PNG\r\n\x1a\n"
    # IHDR：宽1 × 高1，8bit RGBA，无压缩/滤波/隔行
    ihdr = _chunk(b"IHDR",
                  (1).to_bytes(4, "big") + (1).to_bytes(4, "big")
                  + b"\x08\x06\x00\x00\x00")
    iend = _chunk(b"IEND", b"")
    return sig + ihdr + iend


def test_complete_png_with_real_iend_returns_true(tmp_path: Path) -> None:
    """完整 PNG（签名 + IHDR + 真实 CRC 的 IEND 结尾）→ True。"""
    p = tmp_path / "complete.png"
    p.write_bytes(_make_png())
    assert _png_complete(p) is True


def test_truncated_png_missing_tail_returns_false(tmp_path: Path) -> None:
    """截断 PNG（同文件去掉末尾 5 字节，IEND CRC 残缺）→ False。

    事故形态：下载流按偏小 Content-Length"成功"收满，尾部字节缺失。
    """
    data = _make_png()
    p = tmp_path / "truncated.png"
    p.write_bytes(data[:-5])
    assert _png_complete(p) is False


def test_half_written_png_without_iend_returns_false(tmp_path: Path) -> None:
    """写入中途的半张 PNG（魔数 + IHDR 在、IEND 未落盘）→ False。

    事故形态：ffmpeg 仍在写入，读到首部完整的半图（RemoteProtocolError
    的静默变体——Content-Length 按写入中途 stat，流收满但缺 IEND）。
    """
    data = _make_png()
    p = tmp_path / "half_written.png"
    p.write_bytes(data[:-12])  # 去掉整个 IEND 块
    assert _png_complete(p) is False


def test_missing_file_returns_false(tmp_path: Path) -> None:
    """文件不存在 → False（不抛异常）。"""
    assert _png_complete(tmp_path / "not_exist.png") is False


def test_empty_file_returns_false(tmp_path: Path) -> None:
    """空文件（0 字节，< 最小 IEND 块尺寸）→ False。"""
    p = tmp_path / "empty.png"
    p.write_bytes(b"")
    assert _png_complete(p) is False


# ─────────── 直跑入口（python tests/test_png_complete.py） ───────────

if __name__ == "__main__":
    import tempfile

    for fn in [
        test_complete_png_with_real_iend_returns_true,
        test_truncated_png_missing_tail_returns_false,
        test_half_written_png_without_iend_returns_false,
        test_missing_file_returns_false,
        test_empty_file_returns_false,
    ]:
        fn(Path(tempfile.mkdtemp()))
        print(f"PASS {fn.__name__}")
