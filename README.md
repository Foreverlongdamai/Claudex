# Claudex

**给 Claude Code 用的 Windows 桌面 Harness。** 打开一个项目，就能在同一扇窗口里和 Claude 讨论需求、分派任务、运行终端命令、逐行审查改动，最后提交代码。

工作里的需求经常散落在会议录音、周报和代码里。比如评审会上有人说「名字只有空格时也得显示访客」，会后我想查清原话、找到对应的实现、确认测试有没有覆盖。装好仓库附带的两个工具，就可以把录音和文档一起拖进项目，让 Claude 对照代码回答，自己在右侧检查差异。

[获取全部源码](#获取全部源码) · [启动应用](#启动应用) · [会议录音与文档](#会议录音与文档) · [打包安装](#打包安装) · [继续开发](#继续开发) · [MIT 许可](LICENSE)

![Claudex 实际运行界面，左侧选择项目，中间附上周报和录音，右侧检查代码与测试的差异](docs/claudex.png)

*截图来自 Windows 打包版。画面中是演示项目和一条尚未发送的提问。*

## Claudex 负责什么

[Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) 启动 Claude Code，负责模型调用和工具执行。Claudex 管理工作目录、会话、权限交互、任务分配和结果展示。应用在本机运行，无需部署额外的 Web 服务或数据库。调用 Claude 需要自己的模型访问权限，可能产生费用。

| 工作场景 | 在 Claudex 里怎么做 |
| --- | --- |
| 读懂一个项目 | 打开文件夹，输入 `@` 引用文件，输入 `/` 查命令和 Skills。对话中能展开工具调用，查看读写记录和代码差异。 |
| 让 Claude 修改代码 | 用 `Shift+Tab` 切换询问、自动接受编辑、计划、完全访问或 Skills 配置模式。用 `Esc` 停止当前回复。 |
| 并行尝试两种方案 | 新建对话时选「新 worktree」。每份工作区从已提交的版本开始，完成后可用「接手到本地」把改动带回。 |
| 把工作分给团队 | 在项目下创建不同职责的员工，设置模型、技能和记忆。主对话分派任务并收回结果，任务看板显示进度、转交和合并处理的任务。 |
| 验证并交付 | 打开内置 PowerShell、Git Bash 或命令提示符，运行测试。在「改动」里查看上一轮、未暂存、已暂存或整个分支，逐行评论、暂存、提交、推送或创建 PR。 |
| 接着上次的工作 | `Ctrl+K` 搜索桌面和命令行会话，续聊、分叉、置顶或导出 Markdown / HTML。设置定时任务后可在审查队列查看结果。 |
| 管理项目环境 | 选择 Conda 环境，管理 Skills、MCP 服务器与 Claude Code 设置。Skills 配置模式允许先检查推荐清单，再勾选安装。 |

> **权限提示**　第一次使用建议选一个可信的测试仓库，保留默认「询问」。团队员工按完全访问模式工作，可以直接改文件和执行命令。附件读取和部分命令可能自动放行。项目中的 hooks、MCP 服务及第三方 Skills 可能运行代码，请先检查。Git worktree 只用于隔离改动，不能隔离机器权限。

## 获取全部源码

在 Windows x64 上准备 [Git for Windows](https://git-scm.com/downloads/win)（含 Git Bash）和 [Node.js](https://nodejs.org/) 24 x64（含 npm）。以下命令使用 PowerShell，在希望存放项目的父目录执行。验证环境为 Node.js 24.14.0 和 npm 11.9.0。

```powershell
git --version
node --version
npm.cmd --version

git clone https://github.com/Foreverlongdamai/Claudex.git
cd Claudex
npm.cmd ci
```

也可以[下载 main 的 ZIP](https://github.com/Foreverlongdamai/Claudex/archive/refs/heads/main.zip)，解压后进入含 `package.json` 的目录运行 `npm.cmd ci`。要持续开发建议用 Git 克隆，ZIP 不含 Git 历史。

**一次克隆就包含全部 Claudex 源码。** 主进程、界面、权限规则、团队调度、测试、安装包脚本和 [Python 附件工具](tools/) 都在 `main`，无需另外合并开发分支。npm 按锁文件安装依赖，包括 SDK 对应的 Claude Code 程序和终端原生模块。请保留可选依赖和安装脚本。第三方软件、语音模型、个人设置及访问凭据不随源码分发。

## 启动应用

### 1. 配置自己的模型访问

已有可用于 Agent SDK 的本机 Claude Code 配置时，先沿用现有设置。Claudex 会继承启动进程的环境，并读取用户和项目的 Claude Code 配置。无需把 `~/.claude/settings.json` 复制到仓库。

第一次使用 [Anthropic API Key](https://code.claude.com/docs/en/agent-sdk/quickstart) 时，可在刚才的 PowerShell 窗口执行下面的命令，在隐藏输入提示中粘贴自己的密钥。命令历史中只会出现读取命令。只在受信任的环境中使用，子进程也能读取环境变量。

```powershell
$credential = Read-Host "Anthropic API key" -AsSecureString
$env:ANTHROPIC_API_KEY = [Net.NetworkCredential]::new('', $credential).Password
Remove-Variable credential
```

该设置只对本窗口和之后从它启动的程序生效。若使用组织提供的网关，请按组织要求配置自己的地址和认证方式，参见 [Claude Code 网关配置](https://code.claude.com/docs/en/llm-gateway-connect)。不要把网关地址、密钥或令牌放进项目、截图或 Issue。SDK 不自动读取仓库根目录的 `.env` 作为 Claude 凭据。

### 2. 构建并运行

```powershell
npm.cmd run build
npm.cmd start
```

`start` 预览已经构建的版本。改过源码要重新构建，开发时可直接运行 `npm.cmd run dev`。已有本机持久配置时也可以双击 [Claudex.cmd](Claudex.cmd)，脚本会在缺少依赖时安装，然后构建并启动。

### 3. 验证第一次对话

1. 欢迎页会显示 Claude Code 的模型列表、Git Bash 路径和 API 连接方式。看到模型列表仅说明本地程序能启动。
2. 点「打开一个项目文件夹」，选择一个含 README 的测试仓库。检查项目配置后，在「默认：询问」模式发送「只读 README，用三句话介绍这个项目，不要修改文件」。
3. 确认收到与项目相符的回复。按 `Ctrl+Shift+D` 查看改动，用顶栏「终端」运行 `git status -sb`。这一步能分别验证模型访问、Git 和终端。

默认关闭窗口后应用可能留在系统托盘，自动化仍可运行。要彻底退出或更换启动环境，请从托盘退出。若使用了临时密钥，可在退出后运行 `Remove-Item Env:ANTHROPIC_API_KEY` 清除当前窗口里的变量。

## 会议录音与文档

**音频理解分两步。** [audio-transcribe](tools/audio-transcribe/) 用 faster-whisper 在本机把录音或视频音轨转为带时间戳的文字，Claude 再结合转写、文档和项目代码分析讨论内容。[doc2md](tools/doc2md/) 把 Word、PowerPoint、Excel 等文档转成 Markdown。只使用编程功能可以跳过本节。

下面用独立 Conda 环境安装。在仓库根目录、已支持 `conda activate` 的 PowerShell 中操作。首次下载语音模型需要网络和足够的磁盘空间。

```powershell
conda create -n claudex-tools python=3.11 -y
conda activate claudex-tools
python -m pip install ./tools/audio-transcribe ./tools/doc2md
python -c "from huggingface_hub import snapshot_download; snapshot_download('Systran/faster-whisper-large-v3')"

audio-transcribe --probe "./tests/e2e/fixtures/录音.wav"
audio-transcribe --language zh "./tests/e2e/fixtures/录音.wav"
doc2md "./tests/e2e/fixtures/周报.docx"
npm.cmd start
```

请先退出托盘中的旧进程。在激活环境的窗口里启动，或在 Claudex 输入框下为项目选中 `claudex-tools`。测试录音中能听到「长江九号」，周报中应能读到「青松-DOCX-7731」。使用旧版 `.doc` / `.ppt` 还需要 LibreOffice。[完整工具指南](docs/file-reading.md) 包含独立安装、Skill 配置、小模型、GPU、缓存和故障排查。

**一次需求评审结束后**，把获准处理的 `评审录音.m4a` 和 `需求说明.docx` 一起拖到对话区，试试下面这段话。

> 用 audio-transcribe 转写录音，保留时间戳，用 doc2md 读取需求说明。先列出已经定下来的决定和仍有分歧的问题，再按「原话时间、涉及文件、下一步、负责人、截止日」整理待办。没有明确提到的内容标为待确认。对照当前分支指出缺少的测试，先不要改代码。

拿到纪要后，先回听关键时间点，再挑一项让 Claude 补测试。可以在「改动」里逐行检查实现是否符合会议决定。转写不会自动识别每位发言人的身份，视频工具只处理音轨。

> **数据边界**　语音识别在本机执行，转写会缓存到 `~/.claude/skill-cache/transcripts/`。非图片附件先以完整路径加入消息，随后工具读取的文本和转写可能随对话发给配置的模型服务。图片可能直接随消息发送。仅处理获准录制、转写并交给该服务的材料。只需本地转写时，单独运行命令行工具即可。

## 打包安装

在已执行 `npm.cmd ci` 的 Windows x64 开发机上运行以下命令。

```powershell
npm.cmd run dist
Get-ChildItem .\dist\Claudex-Setup-*.exe
```

- `dist/Claudex-Setup-0.1.0.exe` 是当前版本的 NSIS 安装包。双击后选择安装位置，可从开始菜单或桌面启动。构建产物默认未签名，请核实源码和构建来源后再运行。
- `dist/win-unpacked/Claudex.exe` 可以直接试运行。移动时保留整个 `win-unpacked` 目录。
- 目标机无需安装 Node.js 来运行打包版。请另行准备 Git for Windows、自己的模型访问配置和需要的外部工具。通过开始菜单启动不会继承另一个 PowerShell 窗口临时设置的密钥。
- 打包配置见 [electron-builder.yml](electron-builder.yml)。独立发布自己的版本时检查应用 ID、版本、图标、签名和第三方组件的分发条款。

## 继续开发

建议先 Fork，然后克隆自己的仓库。在项目目录新建分支，用开发模式观察改动。

```powershell
git switch -c feature/my-change
npm.cmd run dev
```

一次消息从 [Composer.tsx](src/renderer/src/components/Composer.tsx) 进入 [界面状态](src/renderer/src/store.ts)，经 [preload](src/preload/index.ts) 和 [IPC](src/shared/ipc.ts) 到达 [主进程](src/main/index.ts)。[SessionManager](src/main/claude/manager.ts) 选择会话，[ConvSession](src/main/claude/session.ts) 调用 SDK，返回的事件由 [timeline.ts](src/renderer/src/timeline.ts) 整理成界面上的消息和工具记录。

| 想改什么 | 建议从这里读起 |
| --- | --- |
| 新增模式或审批规则 | [主进程权限规则](src/main/guard/)、[界面模式](src/renderer/src/modes.ts) 和 [共享类型](src/shared/types.ts) |
| 调整团队分工和并行任务 | [team.ts](src/main/team.ts)、[消息封装](src/shared/conv.ts)、[任务看板](src/renderer/src/components/Board.tsx)、[团队测试](tests/unit/team.test.ts) |
| 新增文件类型或读取工具 | [附件协议](src/shared/attachments.ts)、[拖放](src/renderer/src/drop.ts)、[读取命令规则](src/main/guard/readCommands.ts)、[工具源码](tools/) |
| 调整代码审查和执行环境 | [Git](src/main/git.ts)、[差异快照](src/main/review.ts)、[worktree](src/main/worktree.ts)、[终端](src/main/terminal.ts)、[Conda](src/main/conda.ts) |
| 调整历史、定时任务或设置 | [历史](src/main/history.ts)、[自动化](src/main/automation.ts)、[配置管理](src/main/manage.ts)、[持久化](src/main/store.ts) |

**示例改动**　给附件增加一种文档扩展名时，先在 [附件测试](tests/unit/attachments.test.ts) 写出预期分类，再改 `fileKind` 对应的扩展名表。拖入示例文件检查卡片，确认读取工具真的支持该格式。界面识别文件类型和解析文件内容是两个独立步骤。

### 验证改动

```powershell
npm.cmd run typecheck
npm.cmd run test:unit
npm.cmd run build
node tests/e2e/run.mjs 01,02,17,18,19,20,21
```

最后一行启动真实桌面窗口，检查欢迎页、项目、终端和对话切换，不发送模型推理请求。运行器会重建 `tests/e2e/.tmp/` 和 `tests/e2e/.out/`。以下测试只适合专用测试环境。

- `npm.cmd run test:e2e` 会真实调用模型、执行命令和修改测试项目，部分用例依赖额外工具和服务。请预留 API 预算。
- `npm.cmd run test:installer` 会静默安装、调用模型并卸载应用。建议在没有现有 Claudex 安装的独立测试机上运行。
- [spikes/](spikes/) 保存专项实验，有些脚本会读取本机配置或访问模型。正常构建不需要运行。另有[设计记录](PROJECT_STATUS.md)和[静态界面原型](prototype/)，当前行为以 `src/` 和测试为准。

### 常见问题

| 现象 | 处理方法 |
| --- | --- |
| 找不到 Electron 或下载失败 | [安装脚本](scripts/install-electron.mjs) 默认使用 npmmirror 下载 Electron。需要换源时设置 `ELECTRON_MIRROR` 后重新运行 `npm.cmd ci`。如只缺 Electron 本体，可运行 `npm.cmd run postinstall`。 |
| 模型能列出来，发消息却失败 | 确认密钥、账户额度、网关和所选模型匹配。退出托盘后从配置好环境的窗口重新启动。 |
| 找不到 Git Bash 或无法创建 PR | 在设置里指定 Git 安装目录下的 `bin\bash.exe`。创建 PR 还需要 [GitHub CLI](https://cli.github.com/) 和 `gh auth login`。 |
| 缺少 Claude Code 程序或终端原生模块 | 用 x64 Node.js，检查是否禁用了可选依赖，再运行 `npm.cmd ci --include=optional`。打包版检查 `resources/app.asar.unpacked` 下的 SDK 和 node-pty。 |
| 项目没有带上之前的配置 | 新 worktree 不带未提交文件。用户级配置由本机 Claude Code 管理。Claudex 项目列表和偏好保存在 Electron 用户数据目录的 `claudex-state.json`。 |

## 许可

Claudex 原创代码及随附工具使用 [MIT 许可证](LICENSE)。欢迎 Fork、修改、分发和提交 Pull Request，请保留版权及许可声明。Claude Code、Claude Agent SDK、语音模型及其他第三方组件遵循各自的许可与服务条款。Claudex 是独立社区项目。
