// Claudex 主进程：窗口、IPC、对话进程管理。
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, Notification, shell, type Tray } from 'electron';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { API_METHODS, channel, EVENT_CHANNEL, GIT_CHANNEL, TERM_CHANNEL } from '../shared/ipc';
import type { ClaudexApi, ConvEvent, EnvInfo } from '../shared/types';
import { SessionManager } from './claude/manager';
import { writeCommitMessage } from './commitMessage';
import { detectGitBash, relayHost, sessionEnv } from './environment';
import * as git from './git';
import { log } from './log';
import { checkProject, gitBranch, listFiles, projectMcpServers } from './projects';
import { ReviewManager } from './review';
import * as worktree from './worktree';
import { convCwd, inWorktree } from '../shared/conv';
import { createSdkMcpServer, tool, type McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import * as conda from './conda';
import { TeamManager } from './team';
import type { CondaInfo, ConversationMeta } from '../shared/types';
import { Store, samePath } from './store';
import { TerminalManager, listShells } from './terminal';
import { AutomationManager } from './automation';
import { appIcon, createTray } from './tray';
import { HistoryManager } from './history';
import * as manage from './manage';
import { applySkillPlan, describeApplied } from './skillPlan';
import type { SkillPlan } from '../shared/skillPlan';

// 自动化测试用独立的数据目录，不碰用户真实的数据
if (process.env.CLAUDEX_USER_DATA) app.setPath('userData', process.env.CLAUDEX_USER_DATA);

const here = path.dirname(fileURLToPath(import.meta.url));
const TITLE_BAR = {
  dark: { color: '#1b1b1b', symbolColor: '#ececec' },
  light: { color: '#ffffff', symbolColor: '#0d0d0d' }
} as const;

let win: BrowserWindow | null = null;
let store: Store;
let manager: SessionManager;
let terminals: TerminalManager;
let review: ReviewManager;
let team: TeamManager;
let automation: AutomationManager;
let history: HistoryManager;
let tray: Tray | null = null;
/** 真的要退出了（托盘菜单的退出、系统关机）：关窗口不再缩到托盘 */
let quitting = false;

const emit = (ev: ConvEvent) => {
  win?.webContents.send(EVENT_CHANNEL, ev);
  review?.onConvEvent(ev); // 一轮结束时给“上一轮”拍结束快照
  team?.onConvEvent(ev); // 员工的一轮结束：任务完成，结果送回派活的主对话
  automation?.onConvEvent(ev); // 自动化的运行：跑完、暂停等审批
};

/** 显示窗口（从托盘、系统通知回来）；可以顺便打开某个页面 */
function showWindow(nav?: Extract<ConvEvent, { kind: 'navigate' }>): void {
  if (!win) createWindow();
  if (win!.isMinimized()) win!.restore();
  win!.show();
  win!.focus();
  if (nav) {
    const send = () => win?.webContents.send(EVENT_CHANNEL, nav);
    if (win!.webContents.isLoading()) win!.webContents.once('did-finish-load', send);
    else send();
  }
}

/** 系统通知（窗口在前台时不弹；自动化测试设 CLAUDEX_NO_NOTIFY 不弹） */
function notify(title: string, body: string, convId: string): void {
  if (process.env.CLAUDEX_NO_NOTIFY || !Notification.isSupported()) return;
  if (win?.isVisible() && win.isFocused()) return;
  const n = new Notification({ title, body, icon: appIcon(64, 1) });
  n.on('click', () => showWindow({ kind: 'navigate', to: 'conversation', convId }));
  n.show();
}
const gitBash = () => detectGitBash(store.state.prefs.gitBashPath);
/** 撤销新文件：移到回收站，不直接删（自动化测试设 CLAUDEX_TRASH_DIR，移到那个目录，不碰系统回收站） */
const trash = async (p: string) => {
  const dir = process.env.CLAUDEX_TRASH_DIR;
  if (!dir) return shell.trashItem(p);
  fs.mkdirSync(dir, { recursive: true });
  fs.renameSync(p, path.join(dir, `${Date.now()}-${path.basename(p)}`));
};

// ---------------- 项目环境（conda） ----------------

/** 启动时查一次，之后在登记、切换环境时刷新（会话启动时要同步拿到） */
let condaState: (CondaInfo & { install: conda.CondaInstall | null }) | null = null;
const refreshConda = async (force = false) => (condaState = await conda.condaInfo(force));

/** 某个目录属于哪个项目（worktree 对话的目录也算它的项目） */
function projectOf(dir: string) {
  const conv = store.state.conversations.find(c => c.worktree && samePath(c.worktree.cwd, dir));
  if (conv) return store.project(conv.projectPath);
  const d = path.resolve(dir).toLowerCase();
  return store.state.projects.find(p => { const pp = path.resolve(p.path).toLowerCase(); return d === pp || d.startsWith(pp + path.sep); });
}

/** Claude Code 子进程的环境变量：项目指定了 conda 环境就像 conda activate 一样带上 */
function envFor(projectPath?: string): Record<string, string | undefined> {
  const env = sessionEnv(gitBash().path, app.getVersion());
  const p = projectPath ? store.project(projectPath) : undefined;
  return p?.condaEnv ? conda.activate(env, p.condaEnv, condaState?.install ?? null) : env;
}

/** 加在 Claude Code 默认系统提示后面的：项目环境的说明 + 团队（主对话是负责人，员工有自己的协作规矩） */
function systemAppend(meta: ConversationMeta): string | null {
  const p = store.project(meta.projectPath);
  const env = !condaState && !p?.condaEnv ? null
    : conda.envPrompt(p?.name ?? path.basename(meta.projectPath), p?.condaEnv, condaState ?? { available: true, root: null, envs: [] });
  const teamPart = meta.employee ? team.employeePrompt(meta) : team.bossPrompt(meta);
  return [env, teamPart].filter(Boolean).join('\n\n') || null;
}

/** Claudex 提供给 Claude 的工具：主对话有团队工具和登记项目环境；员工有同事、交接、自己的 Skills */
function claudexMcp(meta: ConversationMeta): Record<string, McpServerConfig> | null {
  const tools = meta.employee ? team.employeeTools(meta) : [...team.bossTools(meta), ...(condaState?.available ? envTools(meta) : []), ...skillPlanTools(meta)];
  return { claudex: createSdkMcpServer({ name: 'claudex', version: app.getVersion(), tools }) };
}

/** Skills 配置模式的推荐清单：Claude 交上来，界面显示成可勾选的卡片，用户勾选后由 Claudex 执行 */
function skillPlanTools(meta: ConversationMeta) {
  const mcpShape = z.object({
    type: z.enum(['stdio', 'http', 'sse']),
    command: z.string().optional(), args: z.array(z.string()).optional(), url: z.string().optional(),
    env: z.record(z.string(), z.string()).optional().describe('需要的环境变量；密钥留空让用户自己填')
  });
  const itemShape = z.object({
    name: z.string().describe('Skill 的名字（装到 .claude/skills/<名字>/）或 MCP 服务器的名字'),
    kind: z.enum(['skill', 'mcp']),
    repo: z.string().describe('GitHub 仓库 owner/name（也可以是 git 地址）'),
    path: z.string().optional().describe('Skill 在仓库里的文件夹（SKILL.md 所在的）；在根目录就不填'),
    description: z.string().describe('一句话：做什么、为什么推荐给这个项目'),
    stars: z.number().optional(), license: z.string().optional().describe('许可证，比如 MIT；没有就不填'),
    updated: z.string().optional().describe('多久前更新，比如“3 天前”'),
    scripts: z.number().optional().describe('Skill 里有几个可执行脚本（.sh .py .js .ps1 等）'),
    official: z.boolean().optional().describe('官方出品'),
    mcp: mcpShape.optional().describe('kind 是 mcp 时：怎么启动')
  });
  return [
    tool(
      'propose_skill_plan',
      'Skills 配置模式的最后一步：把推荐清单交给用户勾选（界面会显示成可勾选的卡片）。用户勾选后由 Claudex 执行：新 Skill 装到项目的 .claude/skills/，MCP 加到项目的 .mcp.json，要关闭的写进项目 .claude/settings.json 的 skillOverrides，再写进 CLAUDE.md。你自己不要安装、不要改这些文件。',
      {
        summary: z.string().optional().describe('一两句话：这个项目需要哪几类能力'),
        keep: z.array(z.string()).describe('已安装、本项目要用的 Skill 名字'),
        install: z.array(itemShape).describe('新发现、建议安装的 Skill 或 MCP 服务器'),
        close: z.array(z.string()).describe('已安装、但和本项目无关、建议在本项目关闭的 Skill 名字'),
        filtered: z.number().optional().describe('按筛选标准过滤掉了几个候选'),
        note: z.string().optional()
      },
      async input => {
        const d = await manager.confirm(meta.id, 'mcp__claudex__propose_skill_plan', input as Record<string, unknown>);
        if (d.behavior !== 'allow') return { content: [{ type: 'text', text: `用户没有应用推荐清单：${d.message || '没有说原因'}。什么都没改，不要自己安装。` }], isError: true };
        const plan = { ...input, ...(d.updatedInput ?? {}) } as SkillPlan;
        const r = await applySkillPlan(meta.projectPath, plan, {
          addMcp: async (p, item) => {
            if (!item.mcp) throw new Error('没写怎么启动');
            await manage.saveServer({ name: item.name, scope: 'project', type: item.mcp.type, command: item.mcp.command, args: item.mcp.args, env: item.mcp.env, url: item.mcp.url }, p, mcpEnv());
            store.setMcpApproval(p, item.name, true);
          },
          log
        });
        manager.forgetSkills();
        manager.markProjectStale(meta.projectPath);
        emit({
          kind: 'notice', convId: meta.id, tone: r.failed.length ? 'error' : 'ok',
          text: `推荐清单已应用：装了 ${r.installed.length} 个 Skill、加了 ${r.mcp.length} 个 MCP 服务器、在本项目关闭了 ${r.closed.length} 个 Skills${r.failed.length ? `，${r.failed.length} 项没做成` : ''}`,
          detail: [...r.installed.map(i => `.claude/skills/${i.name}/（来自 ${i.repo}${i.scripts ? `，含 ${i.scripts} 个脚本，没有运行` : ''}）`), ...r.failed.map(f => `没做成：${f.name}（${f.why}）`), '已写进 CLAUDE.md'].join('\n')
        });
        return { content: [{ type: 'text', text: describeApplied(r) }] };
      }
    )
  ];
}

function envTools(meta: ConversationMeta) {
  return [
      tool(
        'set_project_env',
        '把一个 conda 环境登记为本项目的 Python 环境。登记以后，本项目所有的对话（包括 worktree 里的）和终端都会自动用它（放在 PATH 最前面）。参数是 conda env list 里的环境名，或者环境的完整路径。',
        { env: z.string().describe('conda 环境名（比如 myproj）或完整路径') },
        async ({ env }) => {
          const info = await refreshConda(true); // 可能刚新建了环境
          const hit = conda.findEnv(info, env);
          if (!hit) {
            const list = info.envs.map(e => `${e.name}（${e.prefix}）`).join('、') || '（没有）';
            return { content: [{ type: 'text', text: `找不到 conda 环境「${env}」。现有的环境：${list}。先用 conda create 建好再登记。` }], isError: true };
          }
          store.setProjectEnv(meta.projectPath, hit);
          manager.markProjectStale(meta.projectPath);
          emit({ kind: 'project-env', convId: meta.id, projectPath: meta.projectPath, env: hit });
          log(`项目环境：${meta.projectPath} → ${hit.prefix}（Claude 登记）`);
          return {
            content: [{
              type: 'text',
              text: `已登记：本项目的 Python 环境是 conda 环境「${hit.name}」（${hit.prefix}）。本项目所有对话（包括 worktree 里的）从下一条消息开始自动用它。这一轮里如果还要运行 Python，请直接用 "${path.join(hit.prefix, 'python.exe')}"。`
            }]
          };
        }
      )
  ];
}

/** Claudex 替用户往对话里发消息（派给员工的任务、员工交回的结果）：界面上也显示出来。uuid：这条消息的编号（团队记账用） */
async function sendInternal(convId: string, text: string, uuid?: string): Promise<void> {
  const meta = store.conversation(convId);
  if (!meta) throw new Error('对话不存在');
  emit({ kind: 'injected', convId, text });
  await review.turnStart(convId, convCwd(meta));
  await manager.send(convId, text, undefined, undefined, uuid);
}

/** 删 worktree 之前：关掉这个对话的 Claude 进程和终端、停止监视（Windows 上有程序占着文件夹就删不掉） */
async function releaseWorktree(convId: string, dir: string): Promise<void> {
  review.suspend(dir); // 删除期间界面再要求监视它也不监视
  manager.delete(convId);
  terminals.closeKeys(k => k === convId);
  await review.watch(null);
  await new Promise(r => setTimeout(r, 300)); // 等进程退出
}

/** 没批准过的项目 MCP 服务器一律不启动 */
function disabledMcp(projectPath: string): string[] {
  const approvals = store.mcpApprovals(projectPath);
  return projectMcpServers(projectPath).filter(s => approvals[s.name] !== true).map(s => s.name);
}

/** 现在实际是深色还是浅色（“跟随系统”时看 Windows 的设置） */
const effectiveTheme = (): 'dark' | 'light' => (nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
/** 标题栏右上角的窗口按钮跟着深浅色变 */
function paintTitleBar(): void {
  const t = effectiveTheme();
  win?.setTitleBarOverlay({ ...TITLE_BAR[t], height: 52 });
  win?.setBackgroundColor(TITLE_BAR[t].color);
}

function createWindow(): void {
  nativeTheme.themeSource = store.state.prefs.theme; // 界面里的 prefers-color-scheme 也跟着它
  const theme = effectiveTheme();
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    show: false,
    title: 'Claudex',
    icon: appIcon(64, 1),
    backgroundColor: TITLE_BAR[theme].color,
    // 隐藏系统标题栏，用自己的顶栏；右上角的最小化/最大化/关闭仍由 Windows 绘制
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...TITLE_BAR[theme], height: 52 },
    webPreferences: {
      preload: path.join(here, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  win.once('ready-to-show', () => win?.show());
  // 链接一律用系统浏览器打开，App 窗口里不跳转
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url === win?.webContents.getURL()) return;
    e.preventDefault();
    if (/^https?:/i.test(url)) void shell.openExternal(url);
  });
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  else void win.loadFile(path.join(here, '../renderer/index.html'));
  // 关窗口：缩到托盘，在后台运行（自动化要按时跑）；第一次缩的时候提示一下
  win.on('close', e => {
    if (quitting || !store.state.prefs.closeToTray) return;
    e.preventDefault();
    win?.hide();
    if (!trayHinted && tray && !process.env.CLAUDEX_NO_NOTIFY) {
      trayHinted = true;
      tray.displayBalloon?.({ title: 'Claudex 还在后台运行', content: '自动化会按时执行。点托盘图标打开，右键菜单里可以退出。', iconType: 'info' });
    }
  });
  win.on('closed', () => { win = null; });
}

let trayHinted = false;

/** 删掉一个对话：worktree 里的改动先存到它的分支上，再删 worktree */
async function removeConversation(id: string): Promise<void> {
  const meta = store.conversation(id);
  if (meta?.worktree && inWorktree(meta)) {
    await releaseWorktree(id, meta.worktree.path);
    try {
      const leftover = await worktree.discard(meta.projectPath, meta.worktree);
      if (leftover) log(`删除对话时 worktree 文件夹没删干净：${leftover}`);
    } finally {
      review.resume(meta.worktree.path);
    }
  }
  manager.delete(id);
  review.forget(id);
  team.forget(id);
  terminals.closeKeys(k => k === id);
  store.removeConversation(id);
}

const projectPaths = () => store.state.projects.map(p => p.path);
/** 运行 claude mcp 命令用的环境 */
const mcpEnv = () => sessionEnv(gitBash().path, app.getVersion());

function registerIpc(): void {
  const api: Omit<ClaudexApi, 'onEvent' | 'onTerm' | 'onGit' | 'termWrite' | 'termResize' | 'pathForFile'> = {
    getState: async () => store.state,
    getEnv: async (): Promise<EnvInfo> => {
      const gb = gitBash();
      const relay = relayHost();
      return {
        appVersion: app.getVersion(),
        gitBashPath: gb.path,
        gitBashSource: gb.source,
        relayHost: relay,
        fastUnavailableReason: relay ? '走中转 API 时不可用（快速模式只在直连 Anthropic API 时可用）' : null
      };
    },
    listModels: () => manager.listModels(),
    pickProject: async () => {
      const r = await dialog.showOpenDialog(win!, { title: '选择项目文件夹', properties: ['openDirectory'] });
      return r.canceled || !r.filePaths[0] ? null : checkProject(r.filePaths[0]);
    },
    checkProject: async p => checkProject(p),
    addProject: async p => { store.addProject(p); return store.state; },
    removeProject: async p => {
      const convIds = new Set(store.state.conversations.filter(c => samePath(c.projectPath, p)).map(c => c.id));
      for (const id of convIds) { manager.delete(id); review.forget(id); }
      terminals.closeKeys(k => convIds.has(k) || (k.startsWith('project:') && samePath(k.slice(8), p)));
      store.removeProject(p);
      return store.state;
    },
    newConversation: async (p, opts) => store.newConversation(p, opts?.worktree ? await worktree.createWorktree(p) : undefined),
    worktreeCheck: p => worktree.worktreeCheck(p),
    handoff: async id => {
      const meta = store.conversation(id);
      if (!meta?.worktree || !inWorktree(meta)) throw new Error('这个对话不在 worktree 里');
      if (manager.isBusy(id)) throw new Error('Claude 正在回复或者在等你审批，等这一轮结束再接手');
      await releaseWorktree(id, meta.worktree.path);
      let r: Awaited<ReturnType<typeof worktree.handoff>>;
      try {
        r = await worktree.handoff(meta.projectPath, meta.worktree);
      } finally {
        review.resume(meta.worktree.path);
      }
      if (r.leftover) log(`接手后 worktree 文件夹没删干净：${r.leftover}`);
      // 对话改在本地继续：会话 ID 不变（Claude Code 能跨同一仓库的 worktree 找到会话，见 spikes/c3）
      const next = { ...meta, worktree: { ...meta.worktree, handedOff: { at: Date.now(), files: r.files } } };
      store.updateConversation(next);
      const root = await git.repoRoot(meta.projectPath);
      if (root) review.moveConv(id, root);
      emit({ kind: 'meta', convId: id, meta: next });
      return { ...r, branch: meta.worktree.branch, meta: next };
    },
    openConversation: id => manager.open(id),
    deleteConversation: async id => {
      await removeConversation(id);
      automation.forgetConversation(id);
      return store.state;
    },
    send: async (id, text, images, files) => {
      // 先给“上一轮”拍开始快照
      const meta = store.conversation(id);
      if (meta) await review.turnStart(id, convCwd(meta));
      // 用户直接在员工对话里发的消息，不算任务；带上编号，员工一轮结束时才分得清这一轮处理了哪几条消息
      const uuid = randomUUID();
      team.onUserSend(id, uuid);
      try {
        return await manager.send(id, text, images, files, uuid);
      } catch (e) {
        team.dropTurn(id, uuid);
        throw e;
      }
    },
    interrupt: async id => { await manager.interrupt(id); },
    setMode: (id, mode) => manager.setMode(id, mode),
    setModel: (id, model, effort) => manager.setModel(id, model, effort),
    respondPermission: async (id, decision) => { await manager.respond(id, decision); automation.onRespond(id); },
    pendingMcp: async p => {
      const approvals = store.mcpApprovals(p);
      return projectMcpServers(p).filter(s => !(s.name in approvals));
    },
    setMcpApproval: async (p, name, approved) => store.setMcpApproval(p, name, approved),
    listCommands: p => manager.listCommands(p),
    listFiles: (p, q) => listFiles(p, q),
    gitBranch: p => gitBranch(p),
    setPrefs: async patch => { store.setPrefs(patch); return store.state; },
    setTheme: async theme => {
      store.setPrefs({ theme });
      nativeTheme.themeSource = theme;
      paintTitleBar();
    },
    openExternal: async url => { if (/^https?:/i.test(url)) await shell.openExternal(url); },
    listShells: async () => listShells(gitBash().path),
    termOpen: async (key, cwd, sh, size) => terminals.open(key, cwd, sh, size),
    termRestart: async (id, sh, size) => terminals.restart(id, sh, size),
    termKill: async id => terminals.close(id),
    termRekey: async (from, to) => terminals.rekey(from, to),
    // ---- Git 审查和提交（C2） ----
    gitStatus: cwd => git.status(cwd),
    gitDiff: (cwd, scope, convId) => (scope === 'turn' ? review.diff(convId, cwd) : git.scopeDiff(cwd, scope)),
    gitStage: (cwd, paths) => git.stage(cwd, paths),
    gitUnstage: (cwd, paths) => git.unstage(cwd, paths),
    gitRevert: async (cwd, scope, paths, convId) => {
      if (scope === 'turn') await review.revert(convId, paths, trash);
      else if (scope === 'unstaged') await git.revertUnstaged(cwd, paths, trash);
      else throw new Error('这个范围里不能撤销');
    },
    gitCommit: (cwd, req) => git.commit(cwd, req, root => writeCommitMessage(root, sessionEnv(gitBash().path, app.getVersion()))),
    gitInit: cwd => git.init(cwd),
    gitCheckBranch: (cwd, name) => git.checkBranchName(cwd, name),
    gitWatch: cwd => review.watch(cwd),
    // ---- 项目环境（conda） ----
    condaInfo: async force => {
      const { install: _install, ...info } = await refreshConda(!!force);
      return info;
    },
    setProjectEnv: async (p, prefix) => {
      if (prefix === null) store.setProjectEnv(p, null);
      else {
        const hit = conda.findEnv(await refreshConda(), prefix) ?? conda.findEnv(await refreshConda(true), prefix);
        if (!hit) throw new Error(`找不到这个 conda 环境：${prefix}`);
        store.setProjectEnv(p, hit);
      }
      manager.markProjectStale(p);
      return store.state;
    },
    // ---- 团队 ----
    listEmployees: async p => team.listProfiles(p),
    saveEmployee: async (p, profile, isNew) => { team.saveProfile(p, profile, isNew); return team.listProfiles(p); },
    deleteEmployee: async (p, id) => { team.deleteProfile(p, id); return team.listProfiles(p); },
    listTasks: async p => team.listTasks(p),
    newEmployeeConversation: async (p, id) => {
      const profile = team.findProfile(p, id);
      if (!profile) throw new Error(`找不到员工「${id}」`);
      return team.newEmployeeConversation(p, profile);
    },
    listSkills: p => manager.listSkills(p),
    stopTask: id => team.stopTask(id),
    // ---- 自动化（C4） ----
    listAutomations: async () => automation.state(),
    saveAutomation: a => automation.save(a),
    deleteAutomation: async id => automation.delete(id),
    setAutomationEnabled: async (id, enabled) => automation.setEnabled(id, enabled),
    runAutomation: id => automation.run(id, 'manual'),
    markRunRead: async id => automation.markRead(id),
    deleteRun: id => automation.deleteRun(id),
    // ---- 对话历史（M2） ----
    searchHistory: (q, p) => history.search(q, p),
    openSession: (sid, p) => history.open(sid, p),
    forkConversation: id => history.fork(id),
    renameConversation: (id, title) => history.rename(id, title),
    pinConversation: async (id, pinned) => history.pin(id, pinned),
    exportConversation: async (id, format) => {
      const { name, content } = await history.export(id, format);
      // 自动化测试设 CLAUDEX_EXPORT_DIR：直接存到那里，不弹保存框
      let target: string | null = null;
      if (process.env.CLAUDEX_EXPORT_DIR) {
        fs.mkdirSync(process.env.CLAUDEX_EXPORT_DIR, { recursive: true });
        target = path.join(process.env.CLAUDEX_EXPORT_DIR, name);
      } else {
        const r = await dialog.showSaveDialog(win!, {
          title: '导出对话', defaultPath: path.join(app.getPath('documents'), name),
          filters: format === 'md' ? [{ name: 'Markdown', extensions: ['md'] }] : [{ name: '网页', extensions: ['html'] }]
        });
        if (r.canceled || !r.filePath) return null;
        target = r.filePath;
      }
      fs.writeFileSync(target, content, 'utf8');
      log(`导出对话：${target}`);
      return target;
    },
    // ---- 管理（M3） ----
    listSkillFiles: async p => manage.listSkillFiles(p),
    readSkillFile: async file => manage.readSkill(file, projectPaths()),
    saveSkillFile: async (file, content) => { const d = manage.saveSkill(file, content, projectPaths()); manager.forgetSkills(); return d; },
    createSkill: async (scope, p, name, desc) => { const d = manage.createSkill(scope, p, name, desc); manager.forgetSkills(); log(`新建 Skill：${d.entry.path}`); return d; },
    deleteSkill: async file => { await manage.deleteSkill(file, projectPaths(), trash); manager.forgetSkills(); log(`删除 Skill：${file}`); },
    listMcpServers: async p => {
      const disabled = disabledMcp(p);
      return manage.toServerViews(await manager.mcpStatus(p, disabled), new Set(disabled), manage.projectServerConfigs(p));
    },
    saveMcpServer: async (p, input, old) => {
      await manage.saveServer(input, p, mcpEnv(), old ?? undefined);
      // 用户自己在 Claudex 里加的项目服务器：算批准过
      if (input.scope === 'project') store.setMcpApproval(p, input.name, true);
      if (input.scope === 'user' || old?.scope === 'user') manager.markAllStale(); else manager.markProjectStale(p);
      log(`${old ? '修改' : '添加'} MCP 服务器：${input.name}（${input.scope}）`);
    },
    removeMcpServer: async (p, name, scope) => {
      await manage.removeServer(name, scope, p, mcpEnv());
      if (scope === 'user') manager.markAllStale(); else manager.markProjectStale(p);
      log(`删除 MCP 服务器：${name}（${scope}）`);
    },
    readClaudeSettings: async (scope, p) => manage.readSettings(scope, p),
    saveClaudeSettings: async (scope, p, before, after) => {
      const v = manage.saveSettings(scope, p, before, after);
      if (scope === 'user') manager.markAllStale(); else if (p) manager.markProjectStale(p);
      log(`保存 Claude Code 设置：${v.path}`);
      return v;
    }
  };
  for (const m of API_METHODS) {
    ipcMain.handle(channel(m), (_e, ...args: unknown[]) => (api[m] as (...a: unknown[]) => unknown)(...args));
  }
  // 终端输入和调整大小很频繁，不需要返回值，用 send
  ipcMain.on(channel('termWrite'), (_e, id: string, data: string) => terminals.write(id, data));
  ipcMain.on(channel('termResize'), (_e, id: string, cols: number, rows: number) => terminals.resize(id, cols, rows));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  void app.whenReady().then(() => {
    store = new Store();
    manager = new SessionManager(store, {
      env: meta => envFor(meta?.projectPath),
      systemAppend,
      extraMcp: claudexMcp,
      agentOptions: meta => team.agentOptions(meta),
      blacklist: () => store.state.prefs.blacklist,
      disabledMcp,
      emit,
      log
    });
    terminals = new TerminalManager(ev => win?.webContents.send(TERM_CHANNEL, ev), () => gitBash().path, log, cwd => {
      const p = projectOf(cwd); // 终端也用项目指定的 conda 环境
      return p?.condaEnv ? conda.activate({ ...process.env } as Record<string, string | undefined>, p.condaEnv, condaState?.install ?? null) : null;
    });
    void refreshConda().catch(e => log(`查 conda 失败：${e instanceof Error ? e.message : e}`));
    review = new ReviewManager(app.getPath('userData'), ev => win?.webContents.send(GIT_CHANNEL, ev), log);
    team = new TeamManager(app.getPath('userData'), {
      store, send: sendInternal, emit, env: p => envFor(p), isBusy: id => manager.isBusy(id), log,
      listSkills: p => manager.listSkills(p), interrupt: id => manager.interrupt(id), cancelQueued: (id, uuid) => manager.cancelQueued(id, uuid),
      markStale: ids => manager.markStale(ids),
      confirm: (convId, toolName, input) => manager.confirm(convId, toolName, input)
    });
    automation = new AutomationManager(app.getPath('userData'), {
      newConversation: async (a, run) => {
        const wt = a.place === 'worktree' ? await worktree.createWorktree(a.projectPath) : undefined;
        const meta = store.newConversation(a.projectPath, wt);
        const next: ConversationMeta = {
          ...meta, title: run.title, mode: a.mode, model: a.model || meta.model, effort: a.effort || meta.effort,
          automation: { id: a.id, runId: run.id, name: a.name }
        };
        store.updateConversation(next);
        emit({ kind: 'meta', convId: next.id, meta: next });
        return next;
      },
      send: sendInternal,
      pendingCount: id => manager.pendingCount(id),
      activeTasks: id => team.activeFrom(id),
      projectExists: p => !!store.project(p),
      worktreeCheck: p => worktree.worktreeCheck(p),
      deleteConversation: removeConversation,
      emit, notify, log
    }, Number(process.env.CLAUDEX_AUTOMATION_TICK_MS) || 30_000);
    history = new HistoryManager({ store, emit, log });
    registerIpc();
    createWindow();
    nativeTheme.on('updated', paintTitleBar); // 跟随系统时，Windows 切深浅色
    tray = createTray({
      open: () => showWindow(),
      automation: () => showWindow({ kind: 'navigate', to: 'automation' }),
      quit: () => { quitting = true; app.quit(); },
      status: () => { const n = automation.state().runs.filter(r => r.status === 'running').length; return n ? `${n} 个自动化在跑` : ''; }
    });
    // 自动化测试从这里模拟点托盘菜单
    (globalThis as Record<string, unknown>).claudexTray = { open: () => showWindow(), automation: () => showWindow({ kind: 'navigate', to: 'automation' }) };
    automation.start();
    log(`Claudex ${app.getVersion()} 启动；Git Bash：${gitBash().path ?? '没找到'}`);
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    quitting = true;
    automation?.stop();
    automation?.saveNow();
    manager?.closeAll();
    terminals?.closeAll();
    review?.close();
    team?.saveNow();
    store?.saveNow();
  });
}
