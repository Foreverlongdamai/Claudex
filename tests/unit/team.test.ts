// 团队的任务记账（src/main/team.ts）：员工正忙时追加的活，Claude Code 会并进正在做的这一轮，这一轮只有一个 result。
// 用假的对话进程驱动 TeamManager：每条消息带编号（uuid），一轮结束时按 result 的 user_message_uuids 记账。
// 事件的样子按真实的 Claude Code 2.1.321 实测（spikes/team/fold-mid-turn.mjs）：
//   并进同一轮：一个 result，user_message_uuids = [A, B]；单独开一轮：各一个 result；
//   停止：中断那一轮的 result 是 error_during_execution，列出这一轮处理过的消息；还在排队的消息停止后接着做（interrupt 返回 still_queued），
//   排队的消息能用 cancelAsyncMessage 撤回，已经并进来的撤不回。
// 运行：npm run test:unit
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TeamManager } from '../../src/main/team.ts';
import { parseTeamMessage, resultTaskIds, wrapResult } from '../../src/shared/conv.ts';
import { serializeProfile } from '../../src/shared/profile.ts';

let failed = 0;
let total = 0;
const check = (label: string, ok: boolean, detail?: unknown) => {
  total++;
  if (!ok) { failed++; console.log(`FAIL  ${label}${detail !== undefined ? '  ' + JSON.stringify(detail, null, 1).slice(0, 1500) : ''}`); }
};
const flush = () => new Promise(r => setTimeout(r, 0));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claudex-team-'));
const project = path.join(tmp, 'project');
fs.mkdirSync(path.join(project, '.claude', 'agents'), { recursive: true });
for (const [id, name] of [['xiaofang', '小方'], ['xiaoli', '小李']]) {
  fs.writeFileSync(path.join(project, '.claude', 'agents', `${id}.md`), serializeProfile({ id, displayName: name, description: `${name}负责的活`, prompt: `你是${name}。`, memory: 'project' }));
}

let world = 0;
/** 一套新的 TeamManager 和假的对话进程 */
function setup(opts: { sendFails?: (convId: string) => boolean } = {}) {
  const dataDir = fs.mkdtempSync(path.join(tmp, 'data-'));
  const conversations: any[] = [];
  let n = 0;
  const w = ++world;
  const store = {
    state: { conversations },
    conversation: (id: string) => conversations.find(c => c.id === id),
    newConversation: (projectPath: string) => {
      const meta = { id: `w${w}-conv${++n}`, projectPath, title: '新对话', createdAt: Date.now(), updatedAt: Date.now(), mode: 'default', model: 'opus', effort: 'high' };
      conversations.push(meta);
      return meta;
    },
    updateConversation: (meta: any) => { const i = conversations.findIndex(c => c.id === meta.id); if (i >= 0) conversations[i] = { ...meta }; }
  };
  const sent: Array<{ convId: string; text: string; uuid?: string }> = [];
  const busy = new Set<string>();
  const interrupts: string[] = [];
  const cancellable = new Set<string>();
  const cancelTried: string[] = [];
  let stillQueued: string[] | undefined;
  const team = new TeamManager(dataDir, {
    store: store as any,
    send: async (convId, text, uuid) => {
      if (opts.sendFails?.(convId)) throw new Error('进程起不来');
      sent.push({ convId, text, uuid });
      busy.add(convId);
    },
    emit: () => {},
    env: () => ({}),
    isBusy: id => busy.has(id),
    listSkills: async () => [],
    interrupt: async id => { interrupts.push(id); return stillQueued; },
    cancelQueued: async (_id, uuid) => { cancelTried.push(uuid); if (!cancellable.has(uuid)) return false; cancellable.delete(uuid); return true; },
    markStale: () => {},
    confirm: async () => ({ behavior: 'allow' as const }),
    log: () => {}
  });
  const boss = store.newConversation(project);
  const w0 = {
    team, boss, sent, busy, interrupts, cancellable, cancelTried,
    setStillQueued: (v: string[] | undefined) => { stillQueued = v; },
    conv: (taskId: string) => store.conversation(w0.task(taskId)!.convId),
    task: (id: string) => team.listTasks(project).find(t => t.id === id),
    /** 发给员工的某个任务那条消息的编号 */
    uuidOf: (taskId: string) => sent.find(s => s.text.startsWith(`<claudex-task id="${taskId}"`))?.uuid ?? '',
    /** 某个对话收到的结果消息 */
    results: (convId = boss.id) => sent.filter(s => s.convId === convId && s.text.startsWith('<claudex-task-result')).map(s => ({ ...s, msg: parseTeamMessage(s.text)! })),
    async assign(title: string, cont?: string, employee = 'xiaofang') {
      const r = await team.assign(boss, { employee, title, task: `做${title}`, ...(cont ? { continue_task: cont } : {}) });
      return /任务 #(\d+)/.exec(r.text)?.[1] ?? `（没派出去：${r.text}）`;
    },
    /** 员工对话的一轮结束：uuids 是 Claude Code 带回的这一轮处理过的消息 */
    async turnEnd(convId: string, uuids: string[] | null, extra: Record<string, unknown> = {}) {
      busy.delete(convId);
      team.onConvEvent({
        kind: 'sdk', convId,
        msg: { type: 'result', subtype: 'success', is_error: false, result: '## 结果：做完了', ...(uuids ? { user_message_uuid: uuids[0], user_message_uuids: uuids } : {}), ...extra }
      });
      await flush();
    },
    done() { team.saveNow(); }
  };
  return w0;
}
const stoppedTurn = { subtype: 'error_during_execution', is_error: true, result: undefined, errors: ['[ede_diagnostic] result_type=user'] };

// ---------------- 1. 一轮并进两个任务 ----------------
{
  const w = setup();
  const t1 = await w.assign('改方案第一节');
  const t2 = await w.assign('顺便改第二节', t1); // 员工正忙时追加
  const conv = w.task(t1)!.convId;
  check('追加的任务回到原来那个对话', w.task(t2)!.convId === conv);
  check('派活时告诉负责人：会并进正在做的这一轮', /并进他正在做的这一轮/.test((await w.team.assign(w.boss, { employee: 'xiaofang', title: 'x', task: 'x', continue_task: t1 })).text));
  const t3 = String(Number(t2) + 1);
  await w.turnEnd(conv, [w.uuidOf(t1), w.uuidOf(t2), w.uuidOf(t3)]); // 三条都并进了这一轮
  check('一轮处理了三个任务：都记为已交回', [t1, t2, t3].every(id => w.task(id)!.status === 'done'), [t1, t2, t3].map(id => w.task(id)));
  check('后面并进来的记在这一轮第一个任务名下', w.task(t2)!.mergedInto === t1 && w.task(t3)!.mergedInto === t1 && JSON.stringify(w.task(t1)!.merged) === JSON.stringify([t2, t3]), w.task(t1));
  const rs = w.results();
  check('只交回一条结果', rs.length === 1, rs.map(r => r.text));
  const r = rs[0];
  check('结果以最后追加的任务为编号，tasks 列出这一轮的全部任务', r.msg.attrs.id === t3 && JSON.stringify(resultTaskIds(r.msg.attrs)) === JSON.stringify([t1, t2, t3]), r.msg.attrs);
  check('开头的说明写明这一轮完成了哪几个任务（负责人一看就知道）', r.text.includes(`这一轮一起完成了 #${t1}「改方案第一节」、#${t2}「顺便改第二节」、#${t3}「x」`) && r.text.includes('它们都已交回'), r.text);
  check('界面上去掉说明后，正文注明和哪几个任务合并在一轮完成', r.msg.body.startsWith(`（与 #${t1}、#${t2} 合并在一轮完成）`) && r.msg.body.includes('## 结果：做完了'), r.msg.body);
  check('每个任务的记录都注明合并', w.task(t1)!.result!.startsWith(`（与 #${t2}、#${t3} 合并在一轮完成）`), w.task(t1)!.result);
  check('排队的消息都处理完了', w.team.activeTask(conv) === null);
  // 下一轮不再错位
  const t4 = await w.assign('再改第三节', t1);
  await w.turnEnd(conv, [w.uuidOf(t4)]);
  const r2 = w.results()[1];
  check('下一轮的结果记在下一轮的任务上（不错位）', w.task(t4)!.status === 'done' && r2?.msg.attrs.id === t4 && !r2.msg.attrs.tasks && !w.task(t4)!.mergedInto, r2?.msg.attrs);
  w.done();
}

// ---------------- 2. 追加的消息正好赶上单独开一轮 ----------------
{
  const w = setup();
  const t1 = await w.assign('写周报');
  const t2 = await w.assign('周报加一段', t1);
  const conv = w.task(t1)!.convId;
  await w.turnEnd(conv, [w.uuidOf(t1)]); // 追加的那条在这一轮结束后才被接走
  check('单独开一轮：这一轮只结束第一个任务', w.task(t1)!.status === 'done' && w.task(t2)!.status === 'running', [w.task(t1)!.status, w.task(t2)!.status]);
  check('第一个任务单独交回', w.results().length === 1 && w.results()[0].msg.attrs.id === t1 && !w.results()[0].msg.attrs.tasks);
  check('追加的任务接着排队，现在做的是它', w.team.activeTask(conv)?.id === t2);
  await w.turnEnd(conv, [w.uuidOf(t2)]);
  check('下一轮结束追加的任务，编号对得上', w.task(t2)!.status === 'done' && w.results()[1]?.msg.attrs.id === t2 && !w.task(t2)!.mergedInto, w.results().map(r => r.msg.attrs));
  check('两个任务各自的结果里没有“合并”的说明', !w.task(t1)!.result!.includes('合并') && !w.task(t2)!.result!.includes('合并'));
  w.done();
}

// ---------------- 3. 合并后又追加 ----------------
{
  // 并进一个以后，再追加的那个赶上了下一轮
  const w = setup();
  const t1 = await w.assign('第一件');
  const t2 = await w.assign('第二件', t1);
  const conv = w.task(t1)!.convId;
  const t3 = await w.assign('第三件', t1);
  await w.turnEnd(conv, [w.uuidOf(t1), w.uuidOf(t2)]);
  check('合并后又追加：前两个一起交回，第三个还在排队', w.task(t1)!.status === 'done' && w.task(t2)!.status === 'done' && w.task(t3)!.status === 'running');
  check('合并的那条结果交回前两个', w.results().length === 1 && JSON.stringify(resultTaskIds(w.results()[0].msg.attrs)) === JSON.stringify([t1, t2]));
  await w.turnEnd(conv, [w.uuidOf(t3)]);
  check('第三个单独交回', w.task(t3)!.status === 'done' && w.results()[1]?.msg.attrs.id === t3 && !w.results()[1]?.msg.attrs.tasks);
  w.done();
}
{
  // 回归用例：#22+#23 并进一轮、#25+#26 并进一轮、#32 单独、#33+#34 并进一轮。
  // 原来按 result 个数取任务号：#23 一直“在做”，后面整体错位（#33、#34 的结果按 #25 交回）
  const w = setup();
  const a = await w.assign('第 22 号');
  const conv = w.task(a)!.convId;
  const b = await w.assign('第 23 号', a);
  await w.turnEnd(conv, [w.uuidOf(a), w.uuidOf(b)]);
  const c = await w.assign('第 25 号', a);
  const d = await w.assign('第 26 号', a);
  await w.turnEnd(conv, [w.uuidOf(c), w.uuidOf(d)]);
  const e = await w.assign('第 32 号', a);
  await w.turnEnd(conv, [w.uuidOf(e)]);
  const f = await w.assign('第 33 号', a);
  const g = await w.assign('第 34 号', a);
  await w.turnEnd(conv, [w.uuidOf(f), w.uuidOf(g)]);
  const got = w.results().map(r => resultTaskIds(r.msg.attrs).join('+'));
  check('真实顺序：每一轮交回的任务号都对', JSON.stringify(got) === JSON.stringify([`${a}+${b}`, `${c}+${d}`, e, `${f}+${g}`]), got);
  check('真实顺序：没有任务停在“在做”', w.team.listTasks(project).every(t => t.status === 'done'), w.team.listTasks(project).map(t => `${t.id}:${t.status}`));
  w.done();
}

// ---------------- 4. 中途停止 ----------------
{
  // 停止一个已经并进这一轮的任务：撤不回，只能停下这一轮；这一轮的任务一起记为没做完
  const w = setup();
  const t1 = await w.assign('大活');
  const t2 = await w.assign('追加的小活', t1);
  const conv = w.task(t1)!.convId;
  await w.team.stopTask(t2);
  check('先试着撤回排队的消息', w.cancelTried.includes(w.uuidOf(t2)), w.cancelTried);
  check('撤不回（已经并进来了）：停下这一轮', w.interrupts.length === 1 && w.interrupts[0] === conv);
  check('停下来之前还算在做', w.task(t2)!.status === 'running');
  await w.turnEnd(conv, [w.uuidOf(t1), w.uuidOf(t2)], stoppedTurn);
  check('停止的那个：用户停止了这个任务', w.task(t2)!.status === 'failed' && w.task(t2)!.result!.endsWith('用户停止了这个任务'), w.task(t2));
  check('同一轮的另一个：一起停下了，写明原因', w.task(t1)!.status === 'failed' && w.task(t1)!.result!.includes(`用户停止了 #${t2}，同一轮里的这个任务也一起停下了`), w.task(t1)!.result);
  const rs = w.results();
  check('合成一条“没做完”交回，列出两个任务', rs.length === 1 && rs[0].msg.attrs.status === 'failed' && JSON.stringify(resultTaskIds(rs[0].msg.attrs)) === JSON.stringify([t1, t2]) && rs[0].text.includes('都没做完'), rs.map(r => r.text));
  check('不显示 SDK 的诊断信息', !rs[0].text.includes('ede_diagnostic'));
  w.done();
}
{
  // 停止一个还在排队、没被接走的任务：撤回它，不打断正在做的那个
  const w = setup();
  const t1 = await w.assign('大活');
  const t2 = await w.assign('排着的小活', t1);
  const conv = w.task(t1)!.convId;
  w.cancellable.add(w.uuidOf(t2));
  await w.team.stopTask(t2);
  await flush();
  check('撤回了，没有打断这一轮', w.interrupts.length === 0);
  check('撤回的任务马上记为没做完、交回', w.task(t2)!.status === 'failed' && w.results().length === 1 && w.results()[0].msg.attrs.id === t2 && w.results()[0].msg.attrs.status === 'failed');
  check('正在做的那个不受影响', w.task(t1)!.status === 'running');
  await w.turnEnd(conv, [w.uuidOf(t1)]);
  check('这一轮结束，正在做的那个照常交回', w.task(t1)!.status === 'done' && w.results()[1]?.msg.attrs.id === t1 && !w.task(t1)!.mergedInto);
  w.done();
}
{
  // 停止排着的任务，但撤不回（比如 Claude Code 太老）：只能停下这一轮；停止后它还会接着做，那一轮结束时记为没做完
  const w = setup();
  const t1 = await w.assign('大活');
  const t2 = await w.assign('排着的小活', t1);
  const conv = w.task(t1)!.convId;
  w.setStillQueued([w.uuidOf(t2)]);
  await w.team.stopTask(t2);
  check('撤不回：停下这一轮，停止后再试一次撤回', w.interrupts.length === 1 && w.cancelTried.filter(u => u === w.uuidOf(t2)).length === 2, w.cancelTried);
  await w.turnEnd(conv, [w.uuidOf(t1)], stoppedTurn);
  check('被打断的那个：写明是停止排着的任务时打断的', w.task(t1)!.status === 'failed' && w.task(t1)!.result!.includes(`用户停止 #${t2} 时打断了这一轮`), w.task(t1)!.result);
  check('排着的那个还没结束（停止后 Claude Code 还会做它）', w.task(t2)!.status === 'running');
  await w.turnEnd(conv, [w.uuidOf(t2)]);
  check('它那一轮结束：记为用户停止了', w.task(t2)!.status === 'failed' && w.task(t2)!.result === '用户停止了这个任务', w.task(t2));
  check('两个各自交回，编号对得上', JSON.stringify(w.results().map(r => r.msg.attrs.id)) === JSON.stringify([t1, t2]));
  w.done();
}
{
  // 只有一个任务时停止：和原来一样
  const w = setup();
  const t1 = await w.assign('大活');
  const conv = w.task(t1)!.convId;
  await w.team.stopTask(t1);
  check('一个任务：停下这一轮', w.interrupts.length === 1);
  await w.turnEnd(conv, [w.uuidOf(t1)], stoppedTurn);
  check('一个任务：用户停止了这个任务', w.task(t1)!.status === 'failed' && w.task(t1)!.result === '用户停止了这个任务' && w.results()[0]?.msg.attrs.status === 'failed', w.task(t1));
  w.done();
}

// ---------------- 5. 等同事（ask_colleague）和并进来的任务 ----------------
{
  const w = setup();
  const t1 = await w.assign('写方案');
  const conv = w.conv(t1)!;
  const r = await (w.team as any).askColleague(conv, { colleague: 'xiaoli', title: '查资料', task: '帮忙查一下' });
  const sub = /任务 #(\d+)/.exec(r.text)?.[1] ?? '';
  check('请同事帮忙：记在正在做的任务上', w.task(t1)!.waitingFor?.includes(sub) === true, r);
  const t3 = await w.assign('方案再加一节', t1); // 正在等同事时追加，并进了这一轮
  await w.turnEnd(conv.id, [w.uuidOf(t1), w.uuidOf(t3)]);
  check('这一轮结束但还在等同事：两个任务都在等，没有交回', w.task(t1)!.status === 'waiting' && w.task(t3)!.status === 'waiting' && w.task(t3)!.mergedInto === t1 && w.results().length === 0, [w.task(t1), w.task(t3)]);
  check('负责人那边，等同事的两个任务都还算没交回', w.team.activeFrom(w.boss.id) === 2);
  await w.turnEnd(w.task(sub)!.convId, [w.uuidOf(sub)]);
  const back = w.results(conv.id);
  check('同事的结果发回员工的对话', w.task(sub)!.status === 'done' && back.length === 1 && back[0].msg.attrs.id === sub);
  check('结果回来，那一组接着做', w.task(t1)!.status === 'running' && w.task(t3)!.status === 'running' && w.team.activeTask(conv.id)?.id === t1);
  await w.turnEnd(conv.id, [back[0].uuid!]);
  const rs = w.results();
  check('接着做完：两个任务一起交回负责人', w.task(t1)!.status === 'done' && w.task(t3)!.status === 'done' && rs.length === 1 && JSON.stringify(resultTaskIds(rs[0].msg.attrs)) === JSON.stringify([t1, t3]), rs.map(x => x.msg.attrs));
  w.done();
}
{
  // 在等同事时停止（他没在做）：直接记为没做完，并进来的一起
  const w = setup();
  const t1 = await w.assign('写方案');
  const conv = w.conv(t1)!;
  await (w.team as any).askColleague(conv, { colleague: 'xiaoli', title: '查资料', task: '帮忙查一下' });
  const t3 = await w.assign('方案再加一节', t1);
  await w.turnEnd(conv.id, [w.uuidOf(t1), w.uuidOf(t3)]);
  await w.team.stopTask(t3);
  await flush();
  check('在等同事时停止：不打断，直接一起记为没做完', w.interrupts.length === 0 && w.task(t1)!.status === 'failed' && w.task(t3)!.status === 'failed' && w.task(t3)!.result!.endsWith('用户停止了这个任务'));
  check('合成一条交回', w.results().length === 1 && JSON.stringify(resultTaskIds(w.results()[0].msg.attrs)) === JSON.stringify([t1, t3]));
  w.done();
}

// ---------------- 6. 转交（handoff_task）和并进来的任务 ----------------
{
  const w = setup();
  const t1 = await w.assign('写代码');
  const conv = w.conv(t1)!;
  const t2 = await w.assign('顺便写测试', t1);
  const r = await (w.team as any).handoff(conv, { colleague: 'xiaoli', note: '写完了，请你审一下' });
  const next = /任务 #(\d+)/.exec(r.text)?.[1] ?? '';
  check('转交：记在正在做的任务上', w.task(t1)!.handedTo === next, r);
  await w.turnEnd(conv.id, [w.uuidOf(t1), w.uuidOf(t2)]);
  check('这一轮并进来的也算一起转交了，不交回负责人', w.task(t1)!.status === 'handed' && w.task(t2)!.status === 'handed' && w.task(t2)!.handedTo === next && w.results().length === 0, [w.task(t1), w.task(t2)]);
  await w.turnEnd(w.task(next)!.convId, [w.uuidOf(next)]);
  const rs = w.results();
  check('接手的人做完，结果交回负责人，交接链写明并进来的任务', rs.length === 1 && rs[0].msg.attrs.id === next && rs[0].msg.attrs.chain === `#${t1}（含 #${t2}） 小方 → #${next} 小李`, rs.map(x => x.msg.attrs));
  w.done();
}

// ---------------- 7. 进程出错 ----------------
{
  const w = setup();
  const t1 = await w.assign('大活');
  const t2 = await w.assign('排着的', t1);
  const conv = w.task(t1)!.convId;
  w.team.onConvEvent({ kind: 'status', convId: conv, status: 'error', error: '进程退出了' });
  await flush();
  check('进程出错：排着的任务都记为没做完', w.task(t1)!.status === 'failed' && w.task(t2)!.status === 'failed' && w.task(t2)!.result!.includes('进程出错了'));
  check('各自交回（没有并进同一轮）', JSON.stringify(w.results().map(r => r.msg.attrs.id)) === JSON.stringify([t1, t2]));
  w.done();
}
{
  const w = setup();
  const t1 = await w.assign('写方案');
  const conv = w.conv(t1)!;
  await (w.team as any).askColleague(conv, { colleague: 'xiaoli', title: '查资料', task: '帮忙查一下' });
  const t3 = await w.assign('再加一节', t1);
  await w.turnEnd(conv.id, [w.uuidOf(t1), w.uuidOf(t3)]);
  const sub = w.task(t1)!.waitingFor![0];
  await w.turnEnd(w.task(sub)!.convId, [w.uuidOf(sub)]); // 同事的结果发回来了
  w.team.onConvEvent({ kind: 'status', convId: conv.id, status: 'error', error: '进程退出了' });
  await flush();
  check('进程出错：并进同一轮的任务一起记为没做完，合成一条交回', w.task(t1)!.status === 'failed' && w.task(t3)!.status === 'failed' && w.results().length === 1 && JSON.stringify(resultTaskIds(w.results()[0].msg.attrs)) === JSON.stringify([t1, t3]));
  w.done();
}

// ---------------- 8. Claude Code 不带消息编号时 ----------------
{
  const w = setup();
  const t1 = await w.assign('第一件');
  const t2 = await w.assign('第二件', t1);
  const conv = w.task(t1)!.convId;
  await w.turnEnd(conv, null);
  check('老版本（不带编号）：按原来的办法，一个 result 算最早的一条', w.task(t1)!.status === 'done' && w.task(t2)!.status === 'running');
  await w.turnEnd(conv, null);
  check('老版本：下一个 result 算下一条', w.task(t2)!.status === 'done');
  w.done();
}
{
  const w = setup();
  const t1 = await w.assign('第一件');
  const conv = w.task(t1)!.convId;
  await w.turnEnd(conv, [w.uuidOf(t1)]);
  const t2 = await w.assign('第二件', t1);
  await w.turnEnd(conv, null); // 比如后台命令跑完，Claude Code 自己接着做了一轮
  check('带过编号以后：不带编号的一轮不是 Claudex 发的消息开的，不算任何任务', w.task(t2)!.status === 'running' && w.results().length === 1);
  await w.turnEnd(conv, [w.uuidOf(t2)]);
  check('之后的一轮照常记账', w.task(t2)!.status === 'done' && w.results()[1]?.msg.attrs.id === t2);
  w.done();
}

// ---------------- 9. 用户直接在员工的对话里发消息 ----------------
{
  const w = setup();
  const t1 = await w.assign('大活');
  const conv = w.task(t1)!.convId;
  w.team.onUserSend(conv, 'user-msg-1');
  await w.turnEnd(conv, [w.uuidOf(t1), 'user-msg-1']);
  check('用户的消息并进了任务这一轮：任务照常交回', w.task(t1)!.status === 'done' && w.results().length === 1 && !w.results()[0].msg.attrs.tasks);
  w.team.onUserSend(conv, 'user-msg-2');
  await w.turnEnd(conv, ['user-msg-2']);
  check('用户自己的一轮：不算任务，不交回', w.results().length === 1 && w.team.activeTask(conv) === null);
  w.team.onUserSend(w.boss.id, 'boss-msg');
  check('主对话里用户发的消息不记账', w.team.activeTask(w.boss.id) === null);
  w.done();
}

// ---------------- 10. 没发出去 ----------------
{
  let fail = false;
  const w = setup({ sendFails: () => fail });
  const t1 = await w.assign('大活');
  const conv = w.task(t1)!.convId;
  fail = true;
  const r = await w.team.assign(w.boss, { employee: 'xiaofang', title: '追加', task: '追加', continue_task: t1 });
  fail = false;
  check('没发出去：派活失败', /派活失败/.test(r.text), r);
  await w.turnEnd(conv, [w.uuidOf(t1)]);
  check('没发出去的那条不留在排队里，不影响记账', w.task(t1)!.status === 'done' && w.team.activeTask(conv) === null && w.results().length === 1);
  w.done();
}

// ---------------- 11. 结果消息的格式 ----------------
{
  const one = parseTeamMessage(wrapResult({ id: '3', employee: 'xiaofang', name: '小方', status: 'done', title: '写周报' }, 'Hello'))!;
  check('一个任务：没有 tasks 属性，交回的就是 id 那个', !one.attrs.tasks && JSON.stringify(resultTaskIds(one.attrs)) === '["3"]' && one.body === 'Hello', one);
  const text = wrapResult({ id: '34', employee: 'xiaofang', name: '小方', status: 'done', title: '加一节', tasks: [{ id: '33', title: '写方案' }, { id: '34', title: '加一节' }] }, '## 结果：都做完了');
  const many = parseTeamMessage(text)!;
  check('几个任务：tasks 属性列出全部', many.attrs.tasks === '33,34' && JSON.stringify(resultTaskIds(many.attrs)) === '["33","34"]', many.attrs);
  check('几个任务：说明写在开头，界面上去掉说明只留汇报', text.includes('这一轮一起完成了 #33「写方案」、#34「加一节」') && many.body === '## 结果：都做完了', { text, body: many.body });
  const toEmp = parseTeamMessage(wrapResult({ id: '5', employee: 'xiaoli', name: '小李', status: 'done', title: 'x', toEmployee: true, tasks: [{ id: '4', title: 'y' }, { id: '5', title: 'x' }] }, 'ok'))!;
  check('交回给请同事帮忙的员工：说明同样去掉', toEmp.body === 'ok' && toEmp.attrs.tasks === '4,5', toEmp);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`--- 团队任务记账：${total - failed}/${total} 通过`);
if (failed) process.exit(1);
