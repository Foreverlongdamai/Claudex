# 老板-员工两层会话：可行性验证（2026-11-17）

`boss-employee.mjs`：老板会话 + Claudex 提供的团队工具（查看员工、招人、派活），员工是各自独立、长期存在的 Claude Code 会话。

用到的 SDK 能力（都在 @anthropic-ai/claude-agent-sdk 0.3.321 的类型定义里确认过）：
- `createSdkMcpServer` + `tool()`：在 Claudex 进程里给老板会话加自定义工具（`mcp__team__assign_task` 等）
- `agents` + `agent`：让整个会话以某个“员工”的身份运行。员工档案直接对应 AgentDefinition：
  `prompt`（角色、职责）、`skills`（预装技能）、`tools`、`model`、`effort`、`permissionMode`、`memory: 'project'`（员工自己的长期记忆目录 `.claude/agent-memory/<员工>/`）
- `resume`：同一个员工每次派活都接着他自己的会话，记得以前做过的事

实测（Opus 当老板，员工用 Haiku / Sonnet）：
1. 老板先查员工，翻译交给现有的翻译“小李”；没有写邮件文案的人，就自己招了“小周”（存成 JSON 档案，模型老板选的 Sonnet），再派活，最后把两人的结果整理好回复用户
2. 第二轮让小李复述上次的译文再翻成日语：逐字复述正确 → 员工会话是延续的
3. 两个员工各自有了长期记忆目录
4. 每轮老板花费约 $0.25–0.29

还没解决、要在设计里考虑的：派活是同步的（老板干等）；多个员工同时改文件会冲突；员工要审批时谁来批；员工档案里哪些该进 git（档案）、哪些是本机状态（会话 ID）。
