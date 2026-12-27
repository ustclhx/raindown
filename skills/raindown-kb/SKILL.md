---
name: raindown-kb
description: >-
  Read the user's Raindown knowledge base (raindown-home brain: norms, internal knowledge such
  as projects / plans / resources / decisions / notes, skills, daily journal) and log work
  through the `raindown` CLI. Use before answering questions about the user's projects,
  workspaces, infrastructure, accounts or past decisions; when you need facts you would
  otherwise guess; to log what you did (journal); or to jot down an idea or a correction
  for the user to review (capture). Always call with --json --actor pi.
compatibility: Requires the `raindown` CLI on PATH (Raindown monorepo, packages/cli).
metadata:
  author: raindown
  version: "0.1"
---

# Raindown 知识库（CLI 用法）

Raindown 把用户的长期知识放在 raindown-home 里：`brain/` 分四级——`norms/`（规范）、`internal/`（内部知识：项目、计划、资源、决策、笔记）、`skills/`（技能）、`research/`（外部调研）；`raw/` 是原始资料，`state/` 是索引等运行状态。前三级只有用户本人能改；外部调研默认不出现在检索里。
你通过 `raindown` CLI 访问它；MCP 工具（`raindown mcp`）与这些命令一一对应、输入输出完全相同，但在 pi 里请用 CLI。

## 每次调用都要遵守

- **总是加 `--json --actor pi`**。`--actor pi` 让写入记在你名下，并按 AI 写入边界检查；不加就会被当成用户本人，越过边界，这是不允许的。
- stdout 只有一个 JSON 文档：成功是 `{"ok":true,"data":...}`，失败是 `{"ok":false,"error":{"kind","code","message","details"?,"retryable"}}`。看 `error.code` 判断原因，不要解析 `message`。
- 退出码：
  - `0` 成功；
  - `1` 操作失败或校验未通过（例如写入边界拒绝、条目不存在）——不要原样重试，按 `code` 调整；
  - `2` 用法错误（参数不合法、未知命令）——先跑 `raindown <命令> --help` 修正参数；
  - `3` 可重试（例如写锁超时 `lock_timeout`，`retryable: true`）——稍等几秒后重试，最多 3 次。
- 参数以 `raindown --help` 与 `raindown <命令> --help` 的输出为准（下表的选项名可能随版本调整）。选项名是 kebab-case，例如 `--max-items`。

## 什么时候查

- 用户提到某个产品、workspace（`ws/<id>`）、域名、服务器、数据源、账号、部署方式，或问"我们之前怎么定的"——先查，再回答。
- 准备做会影响共享资源的操作（改 DNS、迁移服务器、换数据源）之前，先查该资源条目和相关计划（plan）、决策（decision）。
- 开始在某个 workspace 里干活时，先要一份简报：`raindown ws brief <ws> --json --actor pi`。
- 查不到就如实说查不到，不要编造；可以用 `capture` 记下"缺少这条知识"。

## 命令清单

读取（随便用，不改任何东西）：

| 命令 | MCP 工具 | 用途 |
|---|---|---|
| `raindown kb search <查询词> --json --actor pi` | `kb_search` | 全文检索 brain，按相关度返回条目 id、标题、摘要、片段；中文子串可直接搜 |
| `raindown kb get <id> --json --actor pi` | `kb_get` | 读取一个条目（id 形如 `internal/domains/forest-example`）；你读到的是标题、摘要和正文 |
| `raindown kb query key=value... --json --actor pi` | `kb_query` | 按 frontmatter 字段过滤，例如 `type=resource workspace=ws/website-saas` |
| `raindown ws list --json --actor pi` | `ws_list` | 列出全部 workspace |
| `raindown ws resources <ws> [--type <类型>] --json --actor pi` | `ws_resources` | 某个 workspace 拥有的资源，可按类型过滤（如 `--type domain`） |
| `raindown ws brief <ws> [--budget <字符数>] --json --actor pi` | `ws_brief` | workspace 简报：描述、项目说明、资源、最近 journal、可能过时的事实；超出预算会截断并注明省略了什么 |

写入（按下面的写入规则）：

| 命令 | MCP 工具 | 用途 |
|---|---|---|
| `raindown kb journal <正文> [--workspace ws/<id>] --json --actor pi` | `kb_journal` | 追加一条工作日志，直接写入、无需确认 |
| `raindown capture <内容> --json --actor pi` | `capture` | 随手记，写进 `raw/inbox/`，不进 brain |

只有用户能做的（MCP 里没有这个工具，你也不要用命令行代跑，需要时请用户自己跑）：`raindown resource transfer <资源> <目标 workspace>`（改资源归属）。

## 写入规则（AI 写入边界）

1. **journal 直接写**：做完一件有意义的事（部署、排查结论、改了配置）就记一条，带上 `--workspace`。一条一件事，写清楚做了什么、结果如何。
2. **随手记**：想法、待核实的线索、用户顺口提的事，用 `raindown capture`。它只追加到 `raw/inbox/`，不会改动 brain。
3. **规范、内部知识、技能你不能写**：`norms/`、`internal/`、`skills/` 下的文件只有用户本人能改（`ai_forbidden_file`）。发现条目过时或有错，用 `capture` 记下你看到的事实和出处（链接、命令输出、文件路径），请用户自己改。
4. 不要修改 `brain/log.md`、`brain/index.md`、`brain/AGENTS.md`，也不要改 `raw/` 里已有的文件；不要绕过 `raindown` 直接编辑 raindown-home 下的文件。

## 示例

```sh
raindown kb search 发货单 --json --actor pi
raindown kb get internal/domains/forest-example --json --actor pi
raindown kb query type=resource workspace=ws/website-saas --json --actor pi
raindown ws brief ws/website-saas --budget 4000 --json --actor pi
raindown kb journal "北边站日语版部署完成，CDN 缓存已刷新" --workspace ws/product-app --json --actor pi
raindown capture "用户提到想给北边站加日语" --json --actor pi
raindown capture "internal/domains/forest-example 的注册商写的是旧的，whois 显示已转到新注册商" --json --actor pi
```

写锁超时时的输出（退出码 3，可重试）：

```json
{"ok":false,"error":{"kind":"retryable","code":"lock_timeout","message":"...","retryable":true}}
```
