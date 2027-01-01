// 把 SDK 消息流整理成界面上的时间线（纯函数，不依赖 React，方便测试）。
// 实时对话：先收到逐字的 stream_event，再收到完整的 assistant 消息（每个内容块一条）；
// 打开历史对话：只有完整消息（来自 getSessionMessages）。两种来源走同一套逻辑。
import { splitAttachments } from '../../shared/attachments.ts'; // 相对路径：单元测试直接用 node 跑这个文件，不认 @shared 别名
import { parseTeamMessage, resultTaskIds } from '../../shared/conv.ts';
import type { PermissionRequest, SdkMessageLike } from '@shared/types';

export type ToolStatus = 'running' | 'done' | 'error' | 'denied';
/** ok：App 自己做完的事（比如提交、推送） */
export type NoticeTone = 'info' | 'ok' | 'error' | 'blocked';
export interface NoticeLink { label: string; url: string }

/** 子代理里面的一步：用了什么工具，或者说了什么 */
export type SubStep =
  | { kind: 'tool'; id: string; name: string; input: Record<string, unknown>; status: ToolStatus }
  | { kind: 'text'; id: string; text: string };

/**
 * 子代理交回的结果里，Claude Code 包了一层给模型看的说明（用过的工具、“这是子代理的汇报”的提示、agentId 和用量），
 * 界面上只显示汇报本身
 */
export function cleanAgentOutput(text: string): string {
  let s = text.replace(/<tools-used-before-summary>[\s\S]*?<\/tools-used-before-summary>\s*/g, '');
  s = s.replace(/^\s*\[Subagent hand-back\][\s\S]*?The report follows:\s*/, '');
  s = s.replace(/<usage>[\s\S]*?<\/usage>/g, '');
  s = s.replace(/\n?\s*agentId:\s*\S+[^\n]*\s*$/, '');
  return s.trim();
}

/** API 出错的原因（SDK 的 error 字段）→ 给人看的说法和怎么办 */
export const API_ERRORS: Record<string, [string, string]> = {
  authentication_failed: ['认证失败（令牌无效或过期）', '检查 Claude Code 设置里的 ANTHROPIC_AUTH_TOKEN（左栏“设置” → 打开 Claude Code 设置 → 环境变量），或者在命令行里重新登录'],
  oauth_org_not_allowed: ['这个账号所在的组织不允许使用', '换一个账号登录'],
  account_on_hold: ['账号被暂停了', '到 Anthropic 账号页面看看原因'],
  verification_required: ['账号需要先验证', '到 Anthropic 账号页面完成验证'],
  billing_error: ['计费出错（余额不足或者没有付款方式）', '充值或者检查付款方式；走中转的话联系中转服务'],
  rate_limit: ['请求太频繁，或者额度用完了', '等一会儿再试；额度用完的话要等额度恢复'],
  overloaded: ['API 服务繁忙', '一般过一会儿就好'],
  invalid_request: ['请求不合法', '可能是对话太长或者附件太大，试试新开一个对话'],
  model_not_found: ['找不到这个模型', '中转可能不支持这个模型，在输入框右下角换一个'],
  server_error: ['API 服务器出错', '一般过一会儿就好'],
  cloud_credential_error: ['云服务的凭证有问题', '检查 Claude Code 里配置的云服务凭证'],
  max_output_tokens: ['回复超过了长度上限', '让 Claude 分几次写'],
  unknown: ['未知错误', '看看 Claudex 的日志（userData/logs/main.log）']
};

export type Item =
  | { kind: 'user'; id: string; text: string; images: number; skillsMode: boolean; files: string[] }
  | { kind: 'text'; id: string; msgId: string; text: string; streaming: boolean }
  | { kind: 'thinking'; id: string; msgId: string; text: string; startedAt: number; endedAt?: number }
  | {
      kind: 'tool'; id: string; name: string; input: Record<string, unknown>; status: ToolStatus;
      output?: string; extra?: unknown; startedAt: number; endedAt?: number; subSteps: number;
      /** 子代理（Agent / Task 工具）里面做了什么 */
      sub?: SubStep[];
    }
  | { kind: 'approval'; id: string; request: PermissionRequest; resolved?: 'allow' | 'always' | 'deny' | 'cancelled'; note?: string }
  | { kind: 'notice'; id: string; tone: NoticeTone; text: string; detail?: string; link?: NoticeLink; retry?: boolean }
  | { kind: 'turn-end'; id: string; durationMs: number; costUsd?: number; isError: boolean }
  /** 团队：负责人派来的任务（员工的对话里） */
  | { kind: 'task'; id: string; taskId: string; from: string; title: string; text: string }
  /** 团队：员工交回的结果（主对话里） */
  /** taskIds：这一条交回的全部任务（员工正忙时追加的活并进同一轮，一起交回）；只有一个时就是 taskId */
  | { kind: 'task-result'; id: string; taskId: string; taskIds: string[]; employee: string; name: string; status: string; title: string; text: string; chain?: string };

export interface InitInfo {
  model: string;
  permissionMode: string;
  claudeVersion: string;
  tools: string[];
  slashCommands: string[];
  skills: number;
  mcp: { name: string; status: string }[];
  fastState?: string;
}

export interface Timeline {
  items: Item[];
  /** 正在流式输出的消息：content block 下标 → 时间线条目 ID */
  stream: { msgId: string | null; blocks: Record<number, string> };
  init?: InitInfo;
}

export const emptyTimeline = (): Timeline => ({ items: [], stream: { msgId: null, blocks: {} } });

let seq = 0;
const uid = (p: string) => `${p}:${Date.now().toString(36)}:${(seq++).toString(36)}`;

/** Skills 配置模式会在消息前附加流程说明，显示时去掉 */
const MODE_WRAPPER = /^<claudex-mode name="([^"]+)">[\s\S]*?<\/claudex-mode>\s*/;

export function stripModeWrapper(text: string): { text: string; skillsMode: boolean } {
  const m = MODE_WRAPPER.exec(text);
  return m ? { text: text.slice(m[0].length), skillsMode: m[1] === 'skills' } : { text, skillsMode: false };
}

// ---------------- 小工具：不可变地改时间线 ----------------

function findIndex(items: Item[], id: string): number {
  for (let i = items.length - 1; i >= 0; i--) if (items[i].id === id) return i;
  return -1;
}

function update<K extends Item['kind']>(t: Timeline, id: string, kind: K, fn: (it: Extract<Item, { kind: K }>) => Partial<Extract<Item, { kind: K }>>): Timeline {
  const i = findIndex(t.items, id);
  if (i < 0 || t.items[i].kind !== kind) return t;
  const items = t.items.slice();
  const cur = items[i] as Extract<Item, { kind: K }>;
  items[i] = { ...cur, ...fn(cur) };
  return { ...t, items };
}

const push = (t: Timeline, ...items: Item[]): Timeline => ({ ...t, items: [...t.items, ...items] });

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(c => (c?.type === 'text' ? c.text : c?.type === 'image' ? '[图片]' : '')).filter(Boolean).join('\n');
}

const DENIED = /doesn't want to proceed|user rejected|用户拒绝|已取消|denied|Claudex 保底黑名单|blocked by|permission/i;

// ---------------- 本地事件 ----------------

export function addUser(t: Timeline, text: string, images: number, skillsMode: boolean, files: string[] = []): Timeline {
  return push(t, { kind: 'user', id: uid('user'), text, images, skillsMode, files });
}

/** 团队消息（任务、结果）变成卡片；不是团队消息返回 null */
function teamItem(text: string): Item | null {
  const m = parseTeamMessage(text);
  if (!m) return null;
  const a = m.attrs;
  return m.kind === 'task'
    ? { kind: 'task', id: uid('task'), taskId: a.id ?? '', from: a.from ?? '', title: a.title ?? '', text: m.body }
    : { kind: 'task-result', id: uid('result'), taskId: a.id ?? '', taskIds: resultTaskIds(a), employee: a.employee ?? '', name: a.name ?? '', status: a.status ?? 'done', title: a.title ?? '', text: m.body, ...(a.chain ? { chain: a.chain } : {}) };
}

/** Claudex 替用户发进对话的消息（派给员工的任务、员工交回的结果） */
export function addInjected(t: Timeline, text: string): Timeline {
  return push(t, teamItem(text) ?? { kind: 'user', id: uid('user'), text, images: 0, skillsMode: false, files: [] });
}

export function addApproval(t: Timeline, request: PermissionRequest): Timeline {
  if (findIndex(t.items, request.requestId) >= 0) return t;
  return push(t, { kind: 'approval', id: request.requestId, request });
}

export function resolveApproval(t: Timeline, requestId: string, resolved: 'allow' | 'always' | 'deny' | 'cancelled', note?: string): Timeline {
  return update(t, requestId, 'approval', () => ({ resolved, note }));
}

export function addNotice(t: Timeline, tone: NoticeTone, text: string, detail?: string, link?: NoticeLink): Timeline {
  return push(t, { kind: 'notice', id: uid('notice'), tone, text, detail, link });
}

/** 有没有还在等回答的审批 */
export const pendingApprovals = (t: Timeline) => t.items.filter(i => i.kind === 'approval' && !i.resolved).length;

// ---------------- SDK 消息 ----------------

export function applySdk(t: Timeline, msg: SdkMessageLike, live: boolean): Timeline {
  const m = msg as Record<string, any>;
  // 子代理内部的消息不单独显示，记在对应的子代理那一行下面（展开能看到每一步）
  if (m.parent_tool_use_id) return applySub(t, m);
  switch (m.type) {
    case 'system': return applySystem(t, m);
    case 'stream_event': return live ? applyStream(t, m.event) : t;
    case 'assistant': return applyAssistant(t, m);
    case 'user': return applyUser(t, m, live);
    case 'result': return applyResult(t, m);
    default: return t;
  }
}

function applySub(t: Timeline, m: Record<string, any>): Timeline {
  const pid = m.parent_tool_use_id as string;
  if (m.type === 'assistant') {
    const steps: SubStep[] = [];
    for (const b of m.message?.content ?? []) {
      if (b.type === 'tool_use' || b.type === 'server_tool_use') steps.push({ kind: 'tool', id: b.id, name: b.name, input: b.input ?? {}, status: 'running' });
      else if (b.type === 'text' && b.text?.trim()) steps.push({ kind: 'text', id: uid('sub'), text: b.text.trim().slice(0, 600) });
    }
    if (!steps.length) return t;
    return update(t, pid, 'tool', it => {
      const fresh = steps.filter(s => s.kind === 'text' || !(it.sub ?? []).some(x => x.id === s.id));
      return { subSteps: it.subSteps + fresh.filter(s => s.kind === 'tool').length, sub: [...(it.sub ?? []), ...fresh].slice(-200) };
    });
  }
  if (m.type === 'user') {
    const results = (Array.isArray(m.message?.content) ? m.message.content : []).filter((b: any) => b?.type === 'tool_result');
    if (!results.length) return t;
    return update(t, pid, 'tool', it => ({
      sub: (it.sub ?? []).map(s => {
        const r = s.kind === 'tool' ? results.find((x: any) => x.tool_use_id === s.id) : undefined;
        return r && s.kind === 'tool' ? { ...s, status: r.is_error ? ('error' as const) : ('done' as const) } : s;
      })
    }));
  }
  return t;
}

/** API 请求失败、Claude Code 在重试：一条提示，后面的重试更新同一条（不刷屏） */
function applyRetry(t: Timeline, m: Record<string, any>): Timeline {
  const [why, hint] = API_ERRORS[m.error] ?? (m.error_status ? [`HTTP ${m.error_status}`, ''] : ['连不上 API', '检查网络、代理，或者 Claude Code 设置里的 ANTHROPIC_BASE_URL（中转地址）']);
  const secs = Math.max(1, Math.round((m.retry_delay_ms ?? 0) / 1000));
  const text = `API 请求失败：${why}${m.error_status ? `（${m.error_status}）` : ''}。${secs} 秒后第 ${m.attempt} 次重试，最多 ${m.max_retries} 次`;
  const i = t.items.length - 1;
  const last = t.items[i];
  if (last?.kind === 'notice' && last.retry) {
    const items = t.items.slice();
    items[i] = { ...last, text, detail: hint || undefined };
    return { ...t, items };
  }
  return push(t, { kind: 'notice', id: uid('retry'), tone: 'error', text, detail: hint || undefined, retry: true });
}

/** 重试后连上了：那条提示改成“重试后连上了” */
function settleRetry(t: Timeline): Timeline {
  const i = t.items.findIndex(it => it.kind === 'notice' && it.retry);
  if (i < 0) return t;
  const items = t.items.slice();
  const n = items[i] as Extract<Item, { kind: 'notice' }>;
  const attempt = /第 (\d+) 次重试/.exec(n.text)?.[1];
  items[i] = { ...n, tone: 'info', retry: false, text: `API 请求失败过，${attempt ? `第 ${attempt} 次` : ''}重试后连上了`, detail: n.text };
  return { ...t, items };
}

function applySystem(t: Timeline, m: Record<string, any>): Timeline {
  if (m.subtype === 'api_retry') return applyRetry(t, m);
  if (m.subtype === 'init') {
    return {
      ...t,
      init: {
        model: m.model, permissionMode: m.permissionMode, claudeVersion: m.claude_code_version,
        tools: m.tools ?? [], slashCommands: m.slash_commands ?? [], skills: (m.skills ?? []).length,
        mcp: (m.mcp_servers ?? []).map((s: any) => ({ name: s.name, status: s.status })),
        fastState: m.fast_mode_state
      }
    };
  }
  if (m.subtype === 'compact_boundary') return addNotice(t, 'info', '上下文快满了，已自动压缩较早的对话');
  return t;
}

function applyStream(t: Timeline, ev: Record<string, any>): Timeline {
  if (!ev) return t;
  switch (ev.type) {
    case 'message_start':
      return { ...settleRetry(t), stream: { msgId: ev.message?.id ?? null, blocks: {} } };
    case 'content_block_start': {
      const msgId = t.stream.msgId ?? 'msg';
      const cb = ev.content_block ?? {};
      let item: Item | null = null;
      if (cb.type === 'text') item = { kind: 'text', id: `${msgId}:t${ev.index}`, msgId, text: cb.text ?? '', streaming: true };
      else if (cb.type === 'thinking' || cb.type === 'redacted_thinking') item = { kind: 'thinking', id: `${msgId}:k${ev.index}`, msgId, text: '', startedAt: Date.now() };
      else if ((cb.type === 'tool_use' || cb.type === 'server_tool_use') && findIndex(t.items, cb.id) < 0) {
        item = { kind: 'tool', id: cb.id, name: cb.name, input: {}, status: 'running', startedAt: Date.now(), subSteps: 0 };
      }
      const next = item ? push(t, item) : t;
      const id = item?.id ?? cb.id;
      return id ? { ...next, stream: { ...next.stream, blocks: { ...next.stream.blocks, [ev.index]: id } } } : next;
    }
    case 'content_block_delta': {
      const id = t.stream.blocks[ev.index];
      const d = ev.delta ?? {};
      if (!id) return t;
      if (d.type === 'text_delta') return update(t, id, 'text', it => ({ text: it.text + d.text }));
      if (d.type === 'thinking_delta') return update(t, id, 'thinking', it => ({ text: it.text + (d.thinking ?? '') }));
      return t;
    }
    case 'content_block_stop': {
      const id = t.stream.blocks[ev.index];
      return id ? update(t, id, 'thinking', it => ({ endedAt: it.endedAt ?? Date.now() })) : t;
    }
    default:
      return t;
  }
}

function applyAssistant(t: Timeline, m: Record<string, any>): Timeline {
  const msgId: string = m.message?.id ?? uid('msg');
  let next = m.error ? t : settleRetry(t);
  for (const block of m.message?.content ?? []) {
    if (block.type === 'text') {
      // 先找同一条消息里还在流式输出的文字，用完整内容收尾；找不到就新加一条
      const live = next.items.find(i => i.kind === 'text' && i.msgId === msgId && i.streaming);
      if (live) next = update(next, live.id, 'text', () => ({ text: block.text, streaming: false }));
      else if (block.text?.trim()) {
        const n = next.items.filter(i => i.kind === 'text' && i.msgId === msgId).length;
        next = push(next, { kind: 'text', id: `${msgId}:t#${n}`, msgId, text: block.text, streaming: false });
      }
    } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
      const existing = next.items.find(i => i.kind === 'thinking' && i.msgId === msgId);
      if (existing) next = update(next, existing.id, 'thinking', it => ({ endedAt: it.endedAt ?? Date.now(), text: block.thinking || it.text }));
      else next = push(next, { kind: 'thinking', id: `${msgId}:k#`, msgId, text: block.thinking ?? '', startedAt: Date.now(), endedAt: Date.now() });
    } else if (block.type === 'tool_use' || block.type === 'server_tool_use') {
      if (findIndex(next.items, block.id) >= 0) next = update(next, block.id, 'tool', () => ({ input: block.input ?? {}, name: block.name }));
      else next = push(next, { kind: 'tool', id: block.id, name: block.name, input: block.input ?? {}, status: 'running', startedAt: Date.now(), subSteps: 0 });
    }
  }
  if (m.error) {
    const [why, hint] = API_ERRORS[m.error] ?? [String(m.error), ''];
    // 重试到最后还是失败：把正在重试的那条提示换成最终的错误
    const i = next.items.findIndex(it => it.kind === 'notice' && it.retry);
    if (i >= 0) next = { ...next, items: next.items.filter((_, j) => j !== i) };
    next = addNotice(next, 'error', `API 请求失败：${why}`, hint || undefined);
  }
  return next;
}

function applyUser(t: Timeline, m: Record<string, any>, live: boolean): Timeline {
  const content = m.message?.content;
  const results = Array.isArray(content) ? content.filter((b: any) => b?.type === 'tool_result') : [];
  if (results.length) {
    let next = t;
    results.forEach((b: any, i: number) => {
      const output = contentText(b.content);
      const denied = !!b.is_error && (DENIED.test(output) || hasDeniedApproval(next, b.tool_use_id));
      next = update(next, b.tool_use_id, 'tool', () => ({
        status: b.is_error ? (denied ? 'denied' : 'error') : 'done',
        output,
        extra: i === 0 ? m.tool_use_result : undefined,
        endedAt: Date.now()
      }));
    });
    return next;
  }
  // 实时对话里，用户自己的消息在发送时就已经加到时间线了
  if (live || m.isSynthetic || m.isReplay) return t;
  const raw = contentText(content);
  if (/^\[Request interrupted/i.test(raw)) return addNotice(t, 'info', '已停止');
  const team = teamItem(raw);
  if (team) return push(t, team);
  const unwrapped = stripModeWrapper(raw);
  const { text, files } = splitAttachments(unwrapped.text);
  if ((!text.trim() && !files.length) || /^<(local-command|command-name|system-reminder)/.test(text.trim())) return t;
  const images = Array.isArray(content) ? content.filter((c: any) => c?.type === 'image').length : 0;
  return addUser(t, text.replace(/\[图片\]\n?/g, ''), images, unwrapped.skillsMode, files);
}

function hasDeniedApproval(t: Timeline, toolUseId: string): boolean {
  return t.items.some(i => i.kind === 'approval' && i.request.toolUseId === toolUseId && i.resolved === 'deny');
}

function applyResult(t: Timeline, m: Record<string, any>): Timeline {
  // 收尾：还在流式的文字、没结束的思考、没有结果的工具
  const now = Date.now();
  const items = t.items.map(it => {
    if (it.kind === 'text' && it.streaming) return { ...it, streaming: false };
    if (it.kind === 'thinking' && !it.endedAt) return { ...it, endedAt: now };
    if (it.kind === 'tool' && it.status === 'running' && m.subtype !== 'success') return { ...it, status: 'error' as const, endedAt: now };
    return it;
  });
  let next: Timeline = { ...t, items, stream: { msgId: null, blocks: {} } };
  if (m.subtype !== 'success') {
    const why = Array.isArray(m.errors) && m.errors.length ? m.errors.join('；') : m.result || m.subtype;
    const text = m.subtype === 'error_max_turns' ? '达到了单次对话的最大轮数' : m.subtype === 'error_max_budget_usd' ? '达到了花费上限' : '这一轮没有正常完成';
    next = addNotice(next, 'error', text, String(why ?? ''));
  } else if (m.is_error && m.result) {
    next = addNotice(next, 'error', String(m.result));
  }
  return push(next, { kind: 'turn-end', id: uid('end'), durationMs: m.duration_ms ?? 0, costUsd: m.total_cost_usd, isError: !!m.is_error });
}
