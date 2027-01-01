// “老板-员工”两层会话的可行性验证：
//   - 员工 = 一个独立的、长期存在的 Claude Code 会话，按员工档案（JSON）用 SDK 的 agents + agent 选项启动：
//     角色/职责 → 系统提示，技能 → skills，工具、模型、思考强度、权限模式、项目级长期记忆（memory: 'project'）
//   - 老板 = 和用户沟通的会话；Claudex 用 createSdkMcpServer 给它几个工具：查看员工、招人、派活
//   - 派活：Claudex 把任务发给员工会话（第一次新建，之后 resume 接着同一个会话），等员工做完，把结果交回给老板
// 用法：node spikes/team/boss-employee.mjs
import { createSdkMcpServer, query, tool } from '@anthropic-ai/claude-agent-sdk';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));
const proj = path.join(here, 'proj');
const teamDir = path.join(proj, '.claudex', 'employees');
fs.rmSync(proj, { recursive: true, force: true });
fs.mkdirSync(teamDir, { recursive: true });
const env = { ...process.env, CLAUDE_CODE_GIT_BASH_PATH: (process.env.CLAUDE_CODE_GIT_BASH_PATH || 'C:/Program Files/Git/bin/bash.exe') };
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(3)}s]`, ...a);

// ---------- 员工档案：项目资产，存成 JSON ----------
const save = e => fs.writeFileSync(path.join(teamDir, `${e.id}.json`), JSON.stringify(e, null, 2));
const load = id => JSON.parse(fs.readFileSync(path.join(teamDir, `${id}.json`), 'utf8'));
const all = () => fs.readdirSync(teamDir).filter(f => f.endsWith('.json')).map(f => load(f.slice(0, -5)));

/** 员工档案 → SDK 的 AgentDefinition */
const toAgent = e => ({
  description: `${e.role}：${e.responsibilities.join('；')}`,
  prompt: `你是本项目团队里的员工「${e.name}」，角色：${e.role}。\n职责：\n${e.responsibilities.map(r => `- ${r}`).join('\n')}\n` +
    `工作方式：任务来自老板（主对话）。只做职责范围内的事，做完用简洁的中文汇报结果；做不了或超出职责时直接说明。\n` +
    `你有长期记忆（memory 目录），把以后还用得上的经验、约定记进去。`,
  skills: e.skills, tools: e.tools, model: e.model, effort: e.effort, permissionMode: e.permissionMode, memory: 'project'
});

/** 派活：把任务发到员工自己的会话里（有 sessionId 就接着原来的会话），等它做完，返回最终汇报 */
async function runEmployee(id, task) {
  const e = load(id);
  log(`→ 派给「${e.name}」：${task}`);
  let result = '', sessionId = e.sessionId;
  for await (const m of query({
    prompt: `【老板派的任务】${task}`,
    options: {
      cwd: proj, env, agents: { [e.id]: toAgent(e) }, agent: e.id,
      ...(e.sessionId ? { resume: e.sessionId } : {}),
      permissionMode: e.permissionMode ?? 'default',
      canUseTool: async (name, input) => { log(`  （员工「${e.name}」要用 ${name}，测试里直接放行）`); return { behavior: 'allow', updatedInput: input }; }
    }
  })) {
    if (m.type === 'system' && m.subtype === 'init') sessionId = m.session_id;
    if (m.type === 'result') result = String(m.result ?? m.subtype);
  }
  save({ ...load(id), sessionId, tasksDone: (e.tasksDone ?? 0) + 1 });
  log(`← 「${e.name}」交回：${result.replace(/\s+/g, ' ').slice(0, 120)}`);
  return result;
}

// ---------- 给老板的工具 ----------
const ok = text => ({ content: [{ type: 'text', text }] });
const team = createSdkMcpServer({
  name: 'team',
  tools: [
    tool('list_employees', '查看本项目现有的员工：编号、名字、角色、职责、技能', {}, async () =>
      ok(JSON.stringify(all().map(({ sessionId, ...e }) => e), null, 2) || '还没有员工')),
    tool('hire_employee', '招一个新员工（没有合适职责的员工时用）。会保存成项目里的员工档案',
      {
        id: z.string().regex(/^[a-z][a-z0-9-]*$/).describe('英文编号，如 translator'),
        name: z.string().describe('中文名字'),
        role: z.string(),
        responsibilities: z.array(z.string()).describe('负责做什么，一条一件事'),
        skills: z.array(z.string()).optional().describe('预装的 skill 名字'),
        tools: z.array(z.string()).optional().describe('允许用的工具；不填表示和老板一样'),
        model: z.enum(['opus', 'sonnet', 'haiku']).optional()
      },
      async a => { save({ ...a, effort: 'medium', permissionMode: 'default', hiredAt: new Date().toISOString(), tasksDone: 0 }); log(`招了新员工「${a.name}」（${a.role}）`); return ok(`已招聘「${a.name}」，编号 ${a.id}`); }),
    tool('assign_task', '把任务派给某个员工，等他做完，返回他的汇报。员工会记得之前做过的任务',
      { employee: z.string().describe('员工编号'), task: z.string().describe('任务描述，写清楚要交付什么') },
      async ({ employee, task }) => ok(await runEmployee(employee, task)))
  ]
});

// 项目初始化时自带一个员工
save({ id: 'translator', name: '小李', role: '翻译', responsibilities: ['中英互译', '保持术语一致'], skills: [], tools: ['Read'], model: 'haiku', effort: 'low', permissionMode: 'default', hiredAt: new Date().toISOString(), tasksDone: 0 });

// ---------- 老板会话 ----------
async function boss(prompt, resume) {
  log(`老板收到：${prompt}`);
  let sid, result;
  for await (const m of query({
    prompt,
    options: {
      cwd: proj, env, model: 'opus', permissionMode: 'default', ...(resume ? { resume } : {}),
      mcpServers: { team },
      allowedTools: ['mcp__team__list_employees', 'mcp__team__hire_employee', 'mcp__team__assign_task'],
      systemPrompt: { type: 'preset', preset: 'claude_code', append: '你是这个项目的负责人（老板），和用户商量方案。具体的活交给团队里的员工去做：先用 list_employees 看有谁，职责对得上就用 assign_task 派活，没有合适的人就用 hire_employee 招一个，再派活。最后把员工交回的结果整理好告诉用户。' }
    }
  })) {
    if (m.type === 'system' && m.subtype === 'init') sid = m.session_id;
    if (m.type === 'assistant') for (const b of m.message.content) if (b.type === 'tool_use') log(`  老板调用 ${b.name} ${JSON.stringify(b.input).slice(0, 100)}`);
    if (m.type === 'result') result = m;
  }
  log(`老板回复：${String(result?.result).replace(/\s+/g, ' ').slice(0, 300)}（$${result?.total_cost_usd?.toFixed(3)}）`);
  return sid;
}

const sid = await boss('帮我把这句话翻译成英文：“今晚八点上线新版本，请大家提前十分钟到会议室。”另外给它起一个合适的英文邮件标题——标题这件事找一个专门负责写邮件文案的员工来做。');
await boss('刚才翻译那句话的员工，请让他再把同一句话翻成日语，并说出他上次翻译的英文是什么（用来确认他记得）。', sid);

console.log('\n员工档案：');
for (const e of all()) console.log(`  ${e.id}: ${e.name}（${e.role}）技能=${JSON.stringify(e.skills ?? [])} 模型=${e.model} 完成任务 ${e.tasksDone} 个 会话=${e.sessionId?.slice(0, 8)}`);
const mem = path.join(proj, '.claude', 'agent-memory');
console.log('长期记忆目录：', fs.existsSync(mem) ? fs.readdirSync(mem, { recursive: true }).join(', ') : '（还没写）');
