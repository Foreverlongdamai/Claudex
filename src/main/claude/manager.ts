// 管理所有对话的进程：按需启动、限制同时运行的数量（每个约 250 MB，M0 实测）、回收闲置的。
// 被回收的对话下次发消息时会用 resume 续接，上下文不会丢（M0 验证过）。
import { getSessionMessages, query, type McpServerStatus, type PermissionResult, type Query } from '@anthropic-ai/claude-agent-sdk';
import os from 'node:os';
import type { CommandInfo, ConvEvent, FileAttachment, ImageAttachment, ModelOption, OpenedConversation, SdkMessageLike } from '../../shared/types';
import { convCwd } from '../../shared/conv';
import type { Store } from '../store';
import { ConvSession, type SessionDeps } from './session';
import { sdkExecutable } from '../environment';

/** 起一个空闲的 Claude Code 进程，只发控制请求（查模型、查命令），不花 token */
async function withProbe<T>(cwd: string, env: Record<string, string | undefined>, fn: (q: Query) => Promise<T>): Promise<T> {
  const idle = { async *[Symbol.asyncIterator]() { await new Promise(() => {}); } };
  const q = query({ prompt: idle as AsyncIterable<never>, options: { ...sdkExecutable(), cwd, env, permissionMode: 'default', persistSession: false } });
  try {
    return await fn(q);
  } finally {
    q.close();
  }
}

export class SessionManager {
  private sessions = new Map<string, ConvSession>();
  private models: Promise<ModelOption[]> | null = null;
  private commands = new Map<string, { at: number; list: CommandInfo[] }>();

  constructor(private store: Store, private deps: Omit<SessionDeps, 'saveMeta'>) {}

  private session(convId: string): ConvSession {
    let s = this.sessions.get(convId);
    if (!s) {
      const meta = this.store.conversation(convId);
      if (!meta) throw new Error(`找不到对话 ${convId}`);
      s = new ConvSession({ ...meta }, { ...this.deps, saveMeta: m => this.store.updateConversation(m) });
      this.sessions.set(convId, s);
    }
    return s;
  }

  /** 要启动新进程前，超出上限就回收最久没用、而且没在忙的对话 */
  private makeRoom(except: ConvSession): void {
    const max = Math.max(1, this.store.state.prefs.maxLiveSessions);
    const live = [...this.sessions.values()].filter(s => s.live && s !== except);
    if (live.length < max) return;
    const idle = live.filter(s => !s.busy).sort((a, b) => a.lastActive - b.lastActive);
    for (const s of idle.slice(0, live.length - max + 1)) {
      this.deps.log(`回收闲置对话进程：${s.meta.title}`);
      s.close();
    }
  }

  async open(convId: string): Promise<OpenedConversation> {
    const s = this.session(convId);
    let history: SdkMessageLike[] = [];
    if (s.meta.sessionId) {
      try {
        const msgs = await getSessionMessages(s.meta.sessionId, { dir: convCwd(s.meta) });
        history = msgs.map(m => ({ type: m.type, uuid: m.uuid, message: m.message, parent_tool_use_id: m.parent_tool_use_id }));
      } catch (e) {
        this.deps.log(`读取历史失败（${s.meta.title}）：${e instanceof Error ? e.message : e}`);
      }
    }
    return { meta: { ...s.meta }, status: s.status, history, pending: s.pendingRequests(), usage: s.usage };
  }

  /** uuid：这条消息的编号（团队按它认出一轮处理了哪几条消息），不给就新生成 */
  async send(convId: string, text: string, images?: ImageAttachment[], files?: FileAttachment[], uuid?: string): Promise<void> {
    const s = this.session(convId);
    if (!s.live) this.makeRoom(s);
    await s.send(text, images, files, uuid);
  }

  /** 这些对话下次发消息时重启进程（员工档案改了） */
  markStale(convIds: string[]): void {
    for (const id of convIds) this.sessions.get(id)?.markStale();
  }

  /** 项目环境改了：这个项目的对话下次发消息时重启进程 */
  markProjectStale(projectPath: string): void {
    const norm = (p: string) => p.replace(/\//g, '\\').replace(/\\$/, '').toLowerCase();
    for (const s of this.sessions.values()) if (norm(s.meta.projectPath) === norm(projectPath)) s.markStale();
  }

  /** 在对话里弹卡片请用户确认（Claudex 工具里用，不受权限模式影响） */
  confirm(convId: string, toolName: string, input: Record<string, unknown>): Promise<PermissionResult> {
    const s = this.sessions.get(convId);
    return s ? s.confirm(toolName, input) : Promise.resolve({ behavior: 'deny', message: '对话进程不在了' });
  }

  /** 正在回复或者在等审批 */
  isBusy(convId: string): boolean { return this.sessions.get(convId)?.busy ?? false; }
  /** 还没回答的审批、提问 */
  pendingCount(convId: string): number { return this.sessions.get(convId)?.pendingRequests().length ?? 0; }
  /** 停止正在做的这一轮；返回停止后还会接着做的排队消息的编号 */
  interrupt(convId: string): Promise<string[] | undefined> { return this.sessions.get(convId)?.interrupt() ?? Promise.resolve(undefined); }
  /** 撤回还在排队、没被 Claude Code 接走的消息 */
  cancelQueued(convId: string, uuid: string): Promise<boolean> { return this.sessions.get(convId)?.cancelQueued(uuid) ?? Promise.resolve(false); }
  setMode(convId: string, mode: Parameters<ConvSession['setMode']>[0]) { return this.session(convId).setMode(mode); }
  setModel(convId: string, model: string, effort: Parameters<ConvSession['setModel']>[1]) { return this.session(convId).setModel(model, effort); }
  respond(convId: string, decision: Parameters<ConvSession['respond']>[0]) { return this.sessions.get(convId)?.respond(decision); }

  delete(convId: string): void {
    this.sessions.get(convId)?.close();
    this.sessions.delete(convId);
  }

  closeAll(): void {
    for (const s of this.sessions.values()) s.close();
  }

  listModels(): Promise<ModelOption[]> {
    this.models ??= withProbe(os.homedir(), this.deps.env(), q => q.supportedModels())
      .then(list => list
        .filter(m => m.value !== 'default')
        .map(m => ({
          value: m.value,
          displayName: m.displayName,
          description: m.description,
          efforts: m.supportedEffortLevels ?? [],
          supportsFast: !!m.supportsFastMode
        })))
      .catch(e => {
        this.models = null; // 失败了下次再试
        throw e;
      });
    return this.models;
  }

  private skills = new Map<string, { at: number; list: CommandInfo[] }>();

  /** 项目里能用的 Skills（全局、项目、插件里的；按项目缓存 5 分钟）。员工档案从这里面挑 */
  async listSkills(projectPath: string): Promise<CommandInfo[]> {
    const cached = this.skills.get(projectPath);
    if (cached && Date.now() - cached.at < 5 * 60_000) return cached.list;
    const list = (await withProbe(projectPath, this.deps.env(), q => q.reloadSkills())).skills
      .map(s => ({ name: s.name, description: s.description ?? '' }))
      .sort((a, b) => a.name.localeCompare(b.name));
    this.skills.set(projectPath, { at: Date.now(), list });
    return list;
  }

  /** Skill 改了：下次重新读（M3） */
  forgetSkills(): void {
    this.skills.clear();
    this.commands.clear();
  }

  /** Claude Code 的设置改了：所有对话下一条消息起重启进程（M3） */
  markAllStale(): void {
    for (const s of this.sessions.values()) s.markStale();
  }

  /**
   * 项目里 MCP 服务器的状态（M3）：起一个空闲进程，等服务器都连上（或失败）再返回。
   * 没批准的项目服务器（disabled）不会启动。
   */
  async mcpStatus(projectPath: string, disabled: string[]): Promise<McpServerStatus[]> {
    const idle = { async *[Symbol.asyncIterator]() { await new Promise(() => {}); } };
    const q = query({
      prompt: idle as AsyncIterable<never>,
      options: { ...sdkExecutable(), cwd: projectPath, env: this.deps.env(), permissionMode: 'default', persistSession: false, settings: { disabledMcpjsonServers: disabled } }
    });
    try {
      let list = await q.mcpServerStatus();
      for (let i = 0; i < 30 && list.some(s => s.status === 'pending'); i++) {
        await new Promise(r => setTimeout(r, 500));
        list = await q.mcpServerStatus();
      }
      return list;
    } finally {
      q.close();
    }
  }

  /** 项目里能用的斜杠命令和 Skills（按项目缓存 5 分钟） */
  async listCommands(projectPath: string): Promise<CommandInfo[]> {
    const cached = this.commands.get(projectPath);
    if (cached && Date.now() - cached.at < 5 * 60_000) return cached.list;
    const list = (await withProbe(projectPath, this.deps.env(), q => q.supportedCommands()))
      .map(c => ({ name: c.name, description: c.description ?? '' }));
    this.commands.set(projectPath, { at: Date.now(), list });
    return list;
  }
}

export type { ConvEvent };
