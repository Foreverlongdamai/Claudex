# 在 Claudex 中使用会议录音和办公文档

[返回主教程](../README.md) · [转写源码](../tools/audio-transcribe/transcribe.py) · [文档转换源码](../tools/doc2md/doc2md.py)

这两个工具是独立的 Python 命令，既能由 Claude Code 调用，也可以在终端单独运行。它们不依赖 Claudex 的安装目录。下面的命令在仓库根目录运行，示例采用 Windows PowerShell 和 Python 3.11。

## 1. 准备独立环境

使用已有的专用 Python 3.10+ 环境，或用 Conda 创建一个。已按 README 装好工具的用户可以直接到第 3 步。

```powershell
conda create -n claudex-tools python=3.11 -y
conda activate claudex-tools
python -m pip install ./tools/audio-transcribe ./tools/doc2md
Get-Command audio-transcribe, doc2md
```

只需要一个命令时，只安装对应目录。开发工具本身时可使用 `python -m pip install -e ./tools/audio-transcribe -e ./tools/doc2md`。Python 依赖声明见各自的 `pyproject.toml`。桌面应用的 `npm ci` 和安装包不会安装 Python 工具。

## 2. 预先下载语音模型

只做文档转换可跳过此步。首次下载时确保网络能访问 Hugging Face。默认模型是 [large-v3](https://huggingface.co/Systran/faster-whisper-large-v3)，如需节省资源，可以只下载 [small](https://huggingface.co/Systran/faster-whisper-small)。

```powershell
python -c "from huggingface_hub import snapshot_download; snapshot_download('Systran/faster-whisper-large-v3')"
```

选择 small 时改用以下命令，并在每次转写中加 `--model small`。

```powershell
python -c "from huggingface_hub import snapshot_download; snapshot_download('Systran/faster-whisper-small')"
audio-transcribe --model small --language zh "./tests/e2e/fixtures/录音.wav"
```

转写脚本从 `HF_HUB_CACHE`、`HF_HOME/hub` 或默认的 `~/.cache/huggingface/hub` 查找已下载的模型。自定义缓存目录时，请让下载进程和启动 Claudex 的进程使用相同环境变量。

## 3. 用仓库自带的样本自检

```powershell
audio-transcribe --probe "./tests/e2e/fixtures/录音.wav"
audio-transcribe --language zh "./tests/e2e/fixtures/录音.wav"
doc2md "./tests/e2e/fixtures/周报.docx"
```

`--probe` 解码音轨，报告时长和基于参考设备的粗略估算。第二条命令会实际加载模型并转写。以下是样本的 CPU 转写示例。

```text
[00:00] 这是一段测试录音。
[00:02] 今天的暗号是长江九号。
```

第三条命令应打印含「青松-DOCX-7731」的 Markdown。旧版 `.doc` 和 `.ppt` 等格式还需 [LibreOffice](https://www.libreoffice.org/)，工具会在 PATH 和 Windows 默认安装目录查找 soffice。用 `doc2md "./tests/e2e/fixtures/汇报.ppt"` 验证。PDF 可以先尝试 Claude Code 的 Read 工具，扫描件可能还需要 OCR。

## 4. 让 Claudex 找到工具

从托盘退出 Claudex。在刚才激活环境的窗口里启动已构建的应用，或在项目输入框下指定 `claudex-tools` 环境。打开新的内置 PowerShell，执行 `Get-Command audio-transcribe, doc2md`，确认两个命令均来自预期环境。

在新对话里附上仓库里的测试录音和周报，发送「用 audio-transcribe 转写录音，用 doc2md 读取周报，分别给出暗号和标记词」。若只想先验证本机转写，停在第 3 步即可。

**可选的自动识别**　把 [SKILL.md](../tools/audio-transcribe/SKILL.md) 安装到希望使用该功能的项目。以下命令提示输入目标项目路径，只创建该项目的 Skill，遇到同名文件就停止。它不会安装 Python 包、下载模型或更改全局权限。

```powershell
$project = (Resolve-Path -LiteralPath (Read-Host "目标项目文件夹") -ErrorAction Stop).Path
$skill = Join-Path $project ".claude\skills\audio-transcribe"
New-Item -ItemType Directory -Force -Path $skill | Out-Null
$target = Join-Path $skill "SKILL.md"
if (Test-Path -LiteralPath $target) { throw "目标已有 SKILL.md，请先检查现有版本" }
Copy-Item -LiteralPath ./tools/audio-transcribe/SKILL.md -Destination $target
```

重新开启会话，在 Skills 列表中检查 `audio-transcribe`。也可以把下列约定按需合并到目标项目已有的 `CLAUDE.md`，不要覆盖原来的指令。

> 用户指定会议录音或视频时，先用 audio-transcribe --probe 查看时长，再用 audio-transcribe 获取带时间戳的文字。用户指定 Office 文件时用 doc2md 提取 Markdown。只处理用户明确提供的文件。未安装工具时先说明，不要自动安装。

## 5. 用真实材料时的选择

| 需求 | 用法和限制 |
| --- | --- |
| 录音里有英文术语 | `audio-transcribe --language zh --prompt "Claudex、Claude Code、Electron" "评审.m4a"`。提示词会影响识别，也会写入缓存。 |
| 视频会议 | `audio-transcribe "评审.mp4"` 提取音轨。需要分析屏幕内容时请另附获准分享的截图。 |
| 加速 | `--device auto` 尝试 CUDA，失败时改用 CPU。`--device cuda` 强制使用 GPU，需要兼容的驱动和运行库。默认 CPU。 |
| 输出纯文本 | `--plain` 去掉时间戳。做会议纪要建议保留时间戳。 |
| 重跑或长会议 | `--force` 跳过已有缓存。超过 15,000 字符时命令只打印开头，按输出中的路径分段读取全文。 |

**保存位置与隐私**　转写文件写到 `~/.claude/skill-cache/transcripts/`，可能含原路径、提示词和全文。旧文档的中间格式缓存在 `~/.claude/skill-cache/convert/`。这些文件不会随应用卸载自动清理。转写命令本身使用本地模型，Claude 读取工具输出后，文字可能进入本地会话历史并发送到所配置的服务。请先确认材料可用于该服务。

**开发入口**　[拖放处理](../src/renderer/src/drop.ts) 收集路径，[附件协议](../src/shared/attachments.ts) 编解码路径，[会话层](../src/main/claude/session.ts) 处理读取权限。新增命令应审查其实际行为，避免给任意 shell 命令开通宽泛的自动授权。
