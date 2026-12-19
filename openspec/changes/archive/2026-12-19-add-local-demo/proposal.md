# Proposal

## Why

产品方向调整为"任何能讲 MCP 的 agent 或 bot 都能进来领活、交结果"（`docs/prd.md` v0.8）。后面六个变更都要在一套随时能起、能清空、不含真实资料的环境里开发和验收，也要先知道各家本机 agent 工具到底怎么接 Raindown 的 MCP。现在两样都没有：起一套环境要手工初始化、改端口、建项目；三种工具的接入方式只查过文档，没有实测。

不做这一步会坏什么：后面每个变更各自临时搭环境，验收结果不可比；`add-role-claims` 的接入向导会按猜测的配置格式写，做完才发现某家接不上。

## What Changes

- 新增一个仓库内的开发脚本 `bun run demo <子命令>`，起一套**演示环境**：独立的数据目录、独立的端口、一个样例项目和一个空的模拟仓库。子命令：`init`、`start`、`status`、`ui`、`reset`、`env`。
- 演示环境不启用主管、不配置通知渠道、不带任何真实密钥。
- 演示脚本拒绝把默认数据目录（`~/raindown-home`、`~/flow-home`）当作演示目录；`reset` 只删除带有演示标记的目录。
- 用现有的 `raindown mcp` 本机接入方式，在 Claude Code、Codex、Antigravity 三种工具里各实测一次，把每家的配置写法、环境变量怎么传、工具名和说明的限制、失败时的表现记进 `docs/agent-access.md`。
- 不在本变更内：角色凭据、接入向导、试单（`add-role-claims`）；网络方式的 MCP 入口（`add-bot-access`）；把演示环境装成常驻服务。

## Capabilities

### New Capabilities
- `demo-environment`：一条命令创建、启动、查看和重置一套不含真实资料的演示环境，并保证它不会误用默认数据目录。

### Modified Capabilities

（无）

## Impact

- 代码：新增 `scripts/demo.ts` 与对应测试；`package.json` 增加 `demo` 脚本。不改 `packages/*` 的运行时代码。
- 文档：新增 `docs/demo.md`（怎么起、怎么清）、`docs/agent-access.md`（三种工具的实测记录）；`README.md` 增加一行指向。
- 依赖：无新增。
