"""把各种办公文档转成 Markdown 打印出来，给 Claude Code 读文件用（只读：不改原文件）。

命令行（安装后是 doc2md 命令）：doc2md "<文件>"
- .docx .pptx .xlsx .xls .csv .html .epub .json .xml 等：直接用 markitdown 转
- 老格式 .doc .ppt .rtf .odt .odp .ods .wps .dps .et：先用 LibreOffice 转成新格式（存在 ~/.claude/skill-cache/convert/，
  同一个文件转过就直接用），再用 markitdown 转
"""
from __future__ import annotations

import hashlib
import os
import shutil
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path

CACHE_ROOT = os.path.join(os.path.expanduser('~'), '.claude', 'skill-cache')
CACHE_DIR = os.path.join(CACHE_ROOT, 'convert')
PROFILE = os.path.join(CACHE_ROOT, 'libreoffice-profile')
LOCK = os.path.join(CACHE_ROOT, 'libreoffice.lock')
LEGACY = {'.doc': 'docx', '.rtf': 'docx', '.odt': 'docx', '.wps': 'docx',
          '.ppt': 'pptx', '.odp': 'pptx', '.dps': 'pptx',
          '.ods': 'xlsx', '.et': 'xlsx'}


def soffice() -> str:
    for p in (shutil.which('soffice'), r'C:\Program Files\LibreOffice\program\soffice.com', r'C:\Program Files (x86)\LibreOffice\program\soffice.com'):
        if p and os.path.exists(p):
            return p
    raise SystemExit('没找到 LibreOffice（soffice），没法转换老格式文档')


@contextmanager
def lo_lock(timeout: float = 600):
    """同一时间只让一个 LibreOffice 转换在跑：同时跑两个，其中一个必定失败（C1 之后实测）。用一个锁文件排队"""
    os.makedirs(os.path.dirname(LOCK), exist_ok=True)
    t0 = time.time()
    while True:
        try:
            fd = os.open(LOCK, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.write(fd, str(os.getpid()).encode())
            os.close(fd)
            break
        except FileExistsError:
            try:
                if time.time() - os.path.getmtime(LOCK) > 300:  # 上一个转换异常退出留下的锁
                    os.remove(LOCK)
                    continue
            except FileNotFoundError:
                continue
            if time.time() - t0 > timeout:
                raise SystemExit('等其他文档转换完成超时')
            time.sleep(0.3)
    try:
        yield
    finally:
        try:
            os.remove(LOCK)
        except FileNotFoundError:
            pass


def convert_legacy(path: str, fmt: str) -> str:
    st = os.stat(path)
    key = hashlib.sha1(f'{path}|{st.st_size}|{int(st.st_mtime)}'.encode()).hexdigest()[:12]
    out_dir = os.path.join(CACHE_DIR, key)
    target = os.path.join(out_dir, os.path.splitext(os.path.basename(path))[0] + '.' + fmt)
    if os.path.exists(target):
        return target
    with lo_lock():
        if os.path.exists(target):  # 排队期间别人刚好转过同一个文件
            return target
        os.makedirs(out_dir, exist_ok=True)
        # 用专门的 LibreOffice 配置目录：不受用户自己开着的 LibreOffice 窗口影响
        cmd = [soffice(), f'-env:UserInstallation={Path(PROFILE).as_uri()}', '--headless', '--norestore',
               '--convert-to', fmt, '--outdir', out_dir, path]
        r = subprocess.run(cmd, capture_output=True, timeout=300)
    if not os.path.exists(target):
        detail = (r.stderr or r.stdout).decode(errors='replace').strip()[:500]
        raise SystemExit(f'LibreOffice 转换失败（退出码 {r.returncode}）：{detail or "没有输出"}')
    return target


def main() -> None:
    sys.stdout.reconfigure(encoding='utf-8')
    if len(sys.argv) != 2 or sys.argv[1] in ('-h', '--help'):
        raise SystemExit('用法：doc2md "<文件>"')
    path = os.path.abspath(sys.argv[1])
    if not os.path.isfile(path):
        raise SystemExit(f'文件不存在：{path}')
    ext = os.path.splitext(path)[1].lower()
    src = convert_legacy(path, LEGACY[ext]) if ext in LEGACY else path
    if src != path:
        sys.stderr.reconfigure(encoding='utf-8')
        sys.stderr.write(f'（老格式，已用 LibreOffice 转成 {os.path.basename(src)} 再读）\n')
    from markitdown import MarkItDown
    sys.stdout.write(MarkItDown().convert(src).text_content.strip() + '\n')


if __name__ == '__main__':
    main()
