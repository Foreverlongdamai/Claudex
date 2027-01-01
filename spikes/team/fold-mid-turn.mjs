// 员工正忙时追加的消息会被 Claude Code 并进正在做的这一轮（2026-11-19 排查任务号错位）：
// 用和 Claudex 一样的流式输入，给每条消息带上 uuid，看一轮结束时 result 里的 user_message_uuid(s)、queued_turn_count，
// 以及中途还发出哪些事件。
// 运行：node spikes/team/fold-mid-turn.mjs [场景，逗号分隔：fold,batch,separate,fold2,stop-queued,stop-folded,cancel-queued,cancel-folded] [模型，默认 haiku]
import { query } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectGitBash } from '../../src/main/environment.ts';

const only = (process.argv[2] ?? 'fold,batch,separate,fold2,stop-queued,stop-folded').split(',');
const model = process.argv[3] ?? 'haiku';
const bash = detectGitBash(null).path;

class InputQueue {
  buf = []; wake = null; closed = false;
  push(m) { this.buf.push(m); this.wake?.(); }
  close() { this.closed = true; this.wake?.(); }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      if (this.buf.length) { yield this.buf.shift(); continue; }
      if (this.closed) return;
      await new Promise(r => { this.wake = r; });
      this.wake = null;
    }
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 起一个会话；send(名字, 文字) 推一条带 uuid 的消息；results 收集每一轮的 result */
function session(label) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'claudex-fold-'));
  const input = new InputQueue();
  const q = query({
    prompt: input,
    options: {
      cwd, model, permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true, persistSession: false,
      includePartialMessages: true,
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      env: { ...process.env, ...(bash ? { CLAUDE_CODE_GIT_BASH_PATH: bash } : {}) }
    }
  });
  const names = new Map();
  const t0 = Date.now();
  const log = s => console.log(`[${label} ${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`);
  const results = [];
  let toolUses = 0;
  const waiters = [];
  const pump = (async () => {
    for await (const m of q) {
      if (m.type === 'stream_event') continue;
      if (m.type === 'result') {
        const r = { subtype: m.subtype, is_error: m.is_error, uuid: names.get(m.user_message_uuid) ?? m.user_message_uuid, uuids: (m.user_message_uuids ?? []).map(u => names.get(u) ?? u), queued: m.queued_turn_count, text: String(m.result ?? (m.errors ?? []).join('；')).slice(0, 80) };
        results.push(r);
        log(`RESULT ${JSON.stringify(r)}`);
        waiters.splice(0).forEach(w => w());
      } else if (m.type === 'assistant') {
        const parts = m.message.content.map(c => (c.type === 'tool_use' ? `tool_use(${c.name})` : c.type === 'text' ? `text(${c.text.slice(0, 40).replace(/\n/g, ' ')})` : c.type));
        if (parts.some(p => p.startsWith('tool_use'))) toolUses++;
        log(`assistant ${parts.join(' ')}${m.user_message_uuid ? ` user_message_uuid=${names.get(m.user_message_uuid) ?? m.user_message_uuid}` : ''}`);
      } else if (m.type === 'user') {
        const c = m.message.content;
        const desc = typeof c === 'string' ? `text(${c.slice(0, 40)})` : c.map(b => b.type === 'text' ? `text(${b.text.slice(0, 60).replace(/\n/g, ' ')})` : b.type).join(' ');
        log(`user ${m.isReplay ? 'REPLAY ' : ''}${m.isSynthetic ? 'synthetic ' : ''}uuid=${names.get(m.uuid) ?? m.uuid ?? '-'} ${desc}`);
      } else if (m.type === 'command_lifecycle') {
        const { type: _t, session_id: _s, uuid: _u, ...rest } = m;
        if (rest.uuid !== undefined || rest.command_uuid !== undefined) rest.name = names.get(rest.command_uuid ?? rest.uuid);
        log(`command_lifecycle ${JSON.stringify(rest).replace(/"([0-9a-f-]{36})"/g, (x, u) => (names.has(u) ? `"${names.get(u)}"` : x))}`);
      } else if (m.type === 'system') {
        if (m.subtype === 'status') log(`system/status ${m.status} user_message_uuids=${JSON.stringify((m.user_message_uuids ?? []).map(u => names.get(u) ?? u))}`);
        else if (m.subtype !== 'init') log(`system/${m.subtype} ${JSON.stringify(m).slice(0, 160)}`);
        else log(`system/init capabilities=${JSON.stringify(m.capabilities ?? null)} claude_code_version=${m.claude_code_version}`);
      } else {
        log(`${m.type}${m.subtype ? '/' + m.subtype : ''}`);
      }
    }
  })();
  return {
    send(name, text) {
      const uuid = randomUUID();
      names.set(uuid, name);
      input.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, uuid });
      log(`>>> send ${name}`);
    },
    results,
    toolUses: () => toolUses,
    nextResult: () => new Promise(r => waiters.push(r)),
    async until(cond, ms = 180_000) {
      const end = Date.now() + ms;
      while (!cond() && Date.now() < end) await sleep(200);
    },
    interrupt: () => q.interrupt(),
    async close() { input.close(); q.close(); await pump.catch(() => {}); await sleep(500); try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* 进程还占着目录，留给系统清理 */ } },
    cancel: name => q.cancelAsyncMessage([...names].find(([, n]) => n === name)[0]),
    log
  };
}

const SLOW = n => `用 Bash 工具依次运行 ${n} 条命令，每条单独调用一次工具：${Array.from({ length: n }, (_, i) => `\`sleep 4 && echo step${i + 1}\``).join('、')}。全部跑完后只回复一行：TASK-A 完成。`;

const scenarios = {
  // 正在做 A（有工具调用）时追加 B：期望并进同一轮，result 里两个 uuid
  async fold() {
    const s = session('fold');
    s.send('A', SLOW(3));
    await s.until(() => s.toolUses() >= 1);
    await sleep(1000);
    s.send('B', '另外：再回复一行 TASK-B 完成。');
    await s.until(() => s.results.length >= 1);
    await sleep(8000); // 看看会不会还有一轮
    await s.close();
  },
  // 两条几乎同时发（A 还没开始）：期望合成一批
  async batch() {
    const s = session('batch');
    s.send('A', '只回复一行：TASK-A 完成。');
    s.send('B', '只回复一行：TASK-B 完成。');
    await s.until(() => s.results.length >= 1);
    await sleep(8000);
    await s.close();
  },
  // A 没有工具调用（没有“轮中”的空档），A 开始回复后再发 B：期望 B 单独一轮
  async separate() {
    const s = session('separate');
    s.send('A', '用三四句话介绍一下 TCP 三次握手，不要用任何工具。');
    await s.until(() => s.results.length >= 1);
    s.send('B', '只回复一行：TASK-B 完成。');
    await s.until(() => s.results.length >= 2);
    await s.close();
  },
  // 并进去之后再追加：A 做着，B 并进来，再追加 C
  async fold2() {
    const s = session('fold2');
    s.send('A', SLOW(5));
    await s.until(() => s.toolUses() >= 1);
    await sleep(1000);
    s.send('B', '另外：做完后再回复一行 TASK-B 完成。');
    await s.until(() => s.toolUses() >= 3);
    await sleep(1000);
    s.send('C', '另外：做完后再回复一行 TASK-C 完成。');
    await s.until(() => s.results.length >= 1);
    await sleep(8000);
    if (s.results.length < 2) s.log('（只有一轮）');
    await s.until(() => false, 1);
    await s.close();
  },
  // A 在跑一条长命令时追加 B（B 还在排队，没有工具轮的空档），马上停止：B 会不会接着单独跑
  async 'stop-queued'() {
    const s = session('stop-queued');
    s.send('A', '用 Bash 工具运行一条命令：`sleep 30 && echo done`。跑完后只回复一行：TASK-A 完成。');
    await s.until(() => s.toolUses() >= 1);
    await sleep(1500);
    s.send('B', '只回复一行：TASK-B 完成。');
    await sleep(1000);
    const receipt = await s.interrupt();
    s.log(`interrupt receipt ${JSON.stringify(receipt)}`);
    await s.until(() => s.results.length >= 2, 60_000);
    await sleep(3000);
    await s.close();
  },
  // A 在跑一条长命令时追加 B（还在排队），用 cancelAsyncMessage 撤回 B：A 不受影响，B 不会被做
  async 'cancel-queued'() {
    const s = session('cancel-queued');
    s.send('A', '用 Bash 工具运行一条命令：`sleep 12 && echo done`。跑完后只回复一行：TASK-A 完成。');
    await s.until(() => s.toolUses() >= 1);
    await sleep(1500);
    s.send('B', '只回复一行：TASK-B 完成。');
    await sleep(1000);
    s.log(`cancelAsyncMessage(B) => ${await s.cancel('B')}`);
    await s.until(() => s.results.length >= 1, 120_000);
    await sleep(8000);
    s.log(`一共 ${s.results.length} 轮`);
    await s.close();
  },
  // B 已经并进这一轮以后再撤回：撤不回（false），只能停止整轮
  async 'cancel-folded'() {
    const s = session('cancel-folded');
    s.send('A', SLOW(3));
    await s.until(() => s.toolUses() >= 1);
    await sleep(1000);
    s.send('B', '另外：做完后再回复一行 TASK-B 完成。');
    await s.until(() => s.toolUses() >= 2);
    s.log(`cancelAsyncMessage(B) => ${await s.cancel('B')}`);
    await s.until(() => s.results.length >= 1, 120_000);
    await sleep(5000);
    await s.close();
  },
  // B 已经并进这一轮以后再停止
  async 'stop-folded'() {
    const s = session('stop-folded');
    s.send('A', SLOW(5));
    await s.until(() => s.toolUses() >= 1);
    await sleep(1000);
    s.send('B', '另外：做完后再回复一行 TASK-B 完成。');
    await s.until(() => s.toolUses() >= 3);
    const receipt = await s.interrupt();
    s.log(`interrupt receipt ${JSON.stringify(receipt)}`);
    await s.until(() => s.results.length >= 1, 60_000);
    await sleep(8000);
    await s.close();
  }
};

for (const name of only) {
  console.log(`\n===== ${name} =====`);
  try { await scenarios[name](); } catch (e) { console.log(`出错：${e instanceof Error ? e.stack : e}`); }
}
