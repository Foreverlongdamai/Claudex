"""录音 / 视频转文字：用本机的 faster-whisper 在 CPU 上转写（可选用 GPU），不联网、不上传。

命令行（安装后是 audio-transcribe 命令）：
    audio-transcribe --probe "<文件>"     只看时长和预计耗时
    audio-transcribe "<文件>"             转写；结果存到缓存文件，并打印出来
可选参数：--language zh|en|...  --plain（不带时间戳）  --model large-v3|small  --force（不用缓存）
         --device cpu|cuda|auto（默认 cpu；cuda 只用 GPU；auto 先试 GPU，不行改用 CPU）  --prompt "领域词"（帮助识别专有名词）

同一个文件（路径、大小、修改时间都没变）用同样的参数转写过，直接返回缓存的结果。
缓存只看模型、语言、--plain 和 --prompt，不看用的是 GPU 还是 CPU；不加 --prompt 时和加这个参数以前的缓存通用。
"""
from __future__ import annotations

import argparse
import glob
import hashlib
import os
import sys
import time
from datetime import datetime

os.environ.setdefault('HF_HUB_OFFLINE', '1')  # 只用本机已经下载好的模型

CACHE_DIR = os.path.join(os.path.expanduser('~'), '.claude', 'skill-cache', 'transcripts')
# 参考速度（音频时长 / 转写耗时），仅供估算。
SPEED = {('large-v3', 'cpu'): 0.7, ('small', 'cpu'): 3.2,
         ('large-v3', 'cuda'): 10, ('small', 'cuda'): 8}
LOAD_SECONDS = {('large-v3', 'cpu'): 10, ('small', 'cpu'): 2,
                ('large-v3', 'cuda'): 8, ('small', 'cuda'): 5}
DEVICE_NAME = {'cuda': 'GPU', 'cpu': 'CPU'}
PRINT_LIMIT = 15000  # 超过这么多字就只打印开头，全文看缓存文件
ZH_PROMPT = '以下是普通话的句子，使用简体中文和标点。'


def out(text: str = '') -> None:
    sys.stdout.write(text + '\n')
    sys.stdout.flush()


def progress(text: str) -> None:
    sys.stderr.write(text + '\n')
    sys.stderr.flush()


def find_model(name: str) -> str:
    """在几个 Hugging Face 缓存目录里找已经下载好的模型"""
    roots = [os.environ['HF_HUB_CACHE']] if os.environ.get('HF_HUB_CACHE') else []
    if os.environ.get('HF_HOME'):
        roots.append(os.path.join(os.environ['HF_HOME'], 'hub'))
    roots += [os.path.join(os.path.expanduser('~'), '.cache', 'huggingface', 'hub')]
    for root in roots:
        for path in glob.glob(os.path.join(root, f'models--Systran--faster-whisper-{name}', 'snapshots', '*', 'model.bin')):
            return os.path.dirname(path)
    raise SystemExit(f'没找到 faster-whisper-{name} 模型（找过：{"；".join(roots)}）。'
                     f'需要先联网下载：python -c "from huggingface_hub import snapshot_download; snapshot_download(\'Systran/faster-whisper-{name}\')"（设 HF_HUB_OFFLINE=0）')


def clock(seconds: float) -> str:
    s = int(seconds)
    return f'{s // 3600:d}:{s % 3600 // 60:02d}:{s % 60:02d}' if s >= 3600 else f'{s // 60:02d}:{s % 60:02d}'


def estimate(duration: float, model: str, device: str) -> float:
    return duration / SPEED[(model, device)] + LOAD_SECONDS[(model, device)]


def cuda_count() -> int:
    try:
        import ctranslate2
        return ctranslate2.get_cuda_device_count()
    except Exception:
        return 0


def first_line(e: BaseException) -> str:
    return (str(e).strip().splitlines() or [type(e).__name__])[0][:200]


def load_model(name: str, device: str):
    """按 --device 加载模型，返回 (model, 实际设备)。auto：先试 GPU，失败改用 CPU，并在 stderr 说明"""
    from faster_whisper import WhisperModel
    path = find_model(name)
    if device in ('auto', 'cuda'):
        reason = None
        if cuda_count() == 0:
            reason = '没有检测到可用的 NVIDIA GPU（CUDA）'
        else:
            try:
                model = WhisperModel(path, device='cuda', compute_type='float16')
                progress('使用设备：GPU（cuda，float16）')
                return model, 'cuda'
            except Exception as e:  # 驱动、CUDA 库或显存的问题
                reason = f'GPU 加载模型失败：{first_line(e)}'
        if device == 'cuda':
            raise SystemExit(f'指定了 --device cuda，但{reason}。去掉 --device 参数就用 CPU 转写。')
        progress(f'{reason}，改用 CPU')
    threads = min(16, os.cpu_count() or 4)
    model = WhisperModel(path, device='cpu', compute_type='int8', cpu_threads=threads)
    progress(f'使用设备：CPU（int8，{threads} 线程）')
    return model, 'cpu'


def build_prompt(language: str, prompt: str | None) -> str | None:
    """不传 --prompt 时和原来一样：中文用通用提示，其他语言不加提示"""
    if not prompt:
        return ZH_PROMPT if language == 'zh' else None
    words = prompt.strip().rstrip('。.')
    return f'{ZH_PROMPT}内容涉及：{words}。' if language == 'zh' else words


def transcribe(model, audio, duration: float, args) -> tuple[str, list[str]]:
    language = args.language
    if not language:
        language, prob, _ = model.detect_language(audio)
        progress(f'识别出的语言：{language}（{prob:.2f}）')
    segments, info = model.transcribe(audio, language=language, vad_filter=True, beam_size=5,
                                      initial_prompt=build_prompt(language, args.prompt))
    lines = []
    next_report = 60.0
    for seg in segments:
        text = seg.text.strip()
        if text:
            lines.append(text if args.plain else f'[{clock(seg.start)}] {text}')
        if seg.end >= next_report:
            progress(f'进度 {clock(seg.end)} / {clock(duration)}（{seg.end / duration:.0%}）')
            next_report = seg.end + 60
    return language, lines


def main() -> None:
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
    ap = argparse.ArgumentParser(prog='audio-transcribe', description='录音 / 视频转文字（本机 faster-whisper）')
    ap.add_argument('file')
    ap.add_argument('--model', default='large-v3', choices=sorted({m for m, _ in SPEED}))
    ap.add_argument('--language', default=None, help='zh、en 等；默认自动识别')
    ap.add_argument('--plain', action='store_true', help='不带时间戳')
    ap.add_argument('--probe', action='store_true', help='只看时长和预计耗时，不转写')
    ap.add_argument('--force', action='store_true', help='不用缓存，重新转写')
    ap.add_argument('--device', default='cpu', choices=['cpu', 'cuda', 'auto'],
                    help='cpu（默认）：只用 CPU；cuda：只用 GPU，用不了就报错；auto：先试 GPU，不行自动改用 CPU')
    ap.add_argument('--prompt', default=None,
                    help='领域词，帮助识别专有名词，例如 "Claudex、Claude Code、Electron"；默认不加')
    args = ap.parse_args()

    path = os.path.abspath(args.file)
    if not os.path.isfile(path):
        raise SystemExit(f'文件不存在：{path}')

    from faster_whisper.audio import decode_audio

    st = os.stat(path)
    key = f'{path}|{st.st_size}|{int(st.st_mtime)}|{args.model}|{args.language}|{args.plain}'
    if args.prompt:  # 不加 --prompt 时缓存键和以前完全一样，旧缓存照样能用
        key += f'|prompt={args.prompt}'
    cache_file = os.path.join(CACHE_DIR, f'{os.path.splitext(os.path.basename(path))[0][:40]}-{hashlib.sha1(key.encode()).hexdigest()[:10]}.txt')

    if not args.force and not args.probe and os.path.exists(cache_file):
        with open(cache_file, encoding='utf-8') as f:
            text = f.read()
        out(f'转写结果（缓存，之前转写过）：{cache_file}')
        print_result(text, cache_file)
        return

    t0 = time.time()
    audio = decode_audio(path, sampling_rate=16000)  # 视频也行，内置的 PyAV 会把音轨解出来
    duration = len(audio) / 16000
    if args.probe:
        cpu_eta = clock(estimate(duration, args.model, 'cpu'))
        if args.device == 'cpu':  # 默认：和加 --device 参数以前的输出一样
            out(f'时长 {clock(duration)}，用 {args.model} 预计需要 {cpu_eta}（本机 CPU）')
        elif cuda_count() == 0:
            tail = '转写会报错退出' if args.device == 'cuda' else f'会改用 CPU，预计 {cpu_eta}'
            out(f'时长 {clock(duration)}，没有检测到可用的 GPU，{tail}')
        else:
            gpu_eta = clock(estimate(duration, args.model, 'cuda'))
            tail = '' if args.device == 'cuda' else f'；GPU 用不了时改用 CPU，预计 {cpu_eta}'
            out(f'时长 {clock(duration)}，用 {args.model} 在 GPU 上预计需要 {gpu_eta}（正常状态下的估算，笔记本降频时会慢几倍{tail}）')
        if os.path.exists(cache_file):
            out(f'这个文件已经转写过，直接运行会用缓存：{cache_file}')
        return

    model, device = load_model(args.model, args.device)
    try:
        language, lines = transcribe(model, audio, duration, args)
    except Exception as e:
        if device != 'cuda' or args.device != 'auto':
            raise
        # GPU 的库有问题时，常常到真正计算时才报错
        progress(f'GPU 转写出错：{first_line(e)}，改用 CPU 重新转写')
        del model
        model, device = load_model(args.model, 'cpu')
        language, lines = transcribe(model, audio, duration, args)
    body = '\n'.join(lines)  # 一段一行；--plain 只是不带时间戳

    header = (f'# 转写：{os.path.basename(path)}\n'
              f'- 源文件：{path}\n- 时长：{clock(duration)}，语言：{language}，模型：{args.model}（{DEVICE_NAME[device]}）\n'
              + (f'- 领域词提示：{args.prompt}\n' if args.prompt else '')
              + f'- 转写于 {datetime.now():%Y-%m-%d %H:%M}，用时 {clock(time.time() - t0)}\n'
              f'- 说明：本机语音识别，人名、产品名等专有名词可能听错\n\n')
    os.makedirs(CACHE_DIR, exist_ok=True)
    with open(cache_file, 'w', encoding='utf-8') as f:
        f.write(header + body + '\n')
    out(f'转写结果已保存：{cache_file}')
    print_result(header + body, cache_file)


def print_result(text: str, cache_file: str) -> None:
    if len(text) <= PRINT_LIMIT:
        out(text)
    else:
        out(text[:PRINT_LIMIT])
        out(f'\n……（全文共 {len(text)} 字，这里只打印了开头；用 Read 工具分段读：{cache_file}）')


if __name__ == '__main__':
    main()
