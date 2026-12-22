# Harness 接入

各 harness 访问 Raindown 知识库的方式。MCP 服务通过 `raindown mcp --actor <name>` 以 stdio 启动；
actor 用于提交记录和写入规则判断，MCP 下不允许使用 `user`。

想让某个 harness 领任务、交结果，要把它接成一个**角色**（本机用 `raindown mcp --role`，网络用 `/v1/mcp`），见下面的"接成角色"一节和 [roles.md](roles.md)。

本页的注册方式只针对你自己打开的 harness 会话，不用于 Raindown 派出的 worker：Codex worker 使用 Raindown 管理的 `CODEX_HOME`，不读这里的注册；
Claude worker 的设置来源由执行配置的 `setting_sources` 决定（默认模板为 `[]`，只读、审查与 supervisor 会话另设 `strictMcpConfig`）。
各执行器另行注入只绑定当前任务的 Raindown MCP，见 [executors.md 的适配器契约](executors.md#适配器契约)。

下表是未绑定会话（知识库读写等）的注册方式，写在工具的用户级配置里；带角色凭据的配置不要这样注册，见下面"接成角色"。

| Harness | 方式 | 注册命令 / 配置位置 | actor |
|---|---|---|---|
| Claude Code | MCP | `claude mcp add --scope user raindown -- raindown mcp --actor claude`（写入 `~/.claude.json`） | `claude` |
| Codex | MCP | `codex mcp add raindown -- raindown mcp --actor codex`（写入 `~/.codex/config.toml`） | `codex` |
| oh-my-pi | MCP | `~/.omp/agent/mcp.json`（见下） | `omp` |
| pi | CLI + skill | 把 `skills/raindown-kb/` 复制到 `~/.pi/agent/skills/raindown-kb/` | `pi` |

oh-my-pi 的用户级 MCP 配置（`~/.omp/agent/mcp.json`）：

```json
{
  "mcpServers": {
    "raindown": { "type": "stdio", "command": "raindown", "args": ["mcp", "--actor", "omp"] }
  }
}
```

## 接成角色（领任务、交结果）

上面的 `--actor` 方式是未绑定会话：用你本人的令牌、降级成一个 AI 身份，做知识库读写，也能列任务、建托管任务等（完整工具以 `mcp/src/server.ts` 里注册的为准）。要让 harness 像一个有名有姓的同事那样**领任务、交结果**，改用角色会话：

以下为本机方式：

- 启动方式 `raindown mcp --role <标识>`，凭据只从环境变量 `RAINDOWN_HUB_TOKEN_FILE` 指向的角色凭据文件读取；缺了不会改用你本人的令牌，每次调用都会说明没有配置凭据。不能和 `--actor`、`--workspace`、`--task`、`--reply-only` 一起用。
- 中枢地址只取数据目录的 `config/hub.yaml`，继承来的身份、令牌、派工和唤醒变量都不起作用。
- 它只有六个工具：`task_list`、`task_claim`、`task_show`、`raindown_report`、`kb_search`、`kb_get`；角色开了建任务的能力时多一个 `task_create`。能力收回立即生效，但已经打开的会话里的工具清单要重开 harness 会话才更新。
- 配置不要手写：先建角色、签发凭据，再运行 `raindown role config <标识> --tool claude|codex|agy --credential-file <凭据文件>`，把输出的片段放进**项目目录**里的配置文件。**不要写进 harness 的全局配置**（`~/.claude.json`、`~/.codex/config.toml`、`~/.gemini/`），否则这个 harness 在所有项目里都带着这个角色的凭据。

网络方式：

- harness 不在这台电脑上起进程（常驻 bot、托管在别处的 agent）时，加 `--network` 生成经中枢网络入口（`/v1/mcp`）连接的配置，其他 bot 用 `--tool generic` 的通用说明。入口只在这台电脑上监听，别的电脑要连进来按 [private-network.md](private-network.md) 在私有网络里转发；有活时想让中枢通知它，见 [roles.md](roles.md) 的"叫醒方式"。

两种方式都一样：一个 harness 同时接多个角色时，给每个角色用不同的服务名（`--service`）。要把两个 harness 隔开，就给它们各建一个角色（同一个角色的不同凭据共享领取）。

完整步骤、权限和边界见 [roles.md](roles.md)，三种工具的实测写法见 [agent-access.md](agent-access.md)。

## 验证（2026-10-24）

每个 harness 以非交互模式调用一次 `ws_list`，都返回 `ws/global, ws/product-res, ws/xuanxue-saas`：

```bash
echo "Call the mcp__raindown__ws_list tool once ..." | claude -p --allowedTools mcp__raindown__ws_list
codex exec --skip-git-repo-check "Call the ws_list tool from the MCP server named raindown ..."
omp -p --no-session "Call ws_list from the raindown MCP server ..."
pi -p --no-session --model gemini-2.5-flash "Using the raindown-kb skill: search 域名, append a journal entry ..."
```

pi 的默认模型（gemini-3.1-pro 免费档）当天额度已用尽，验证时改用 `gemini-2.5-flash`。

## 卸载

```bash
claude mcp remove --scope user raindown
codex mcp remove raindown
rm -r ~/.pi/agent/skills/raindown-kb
```

oh-my-pi 请打开 `~/.omp/agent/mcp.json`，只移除 `mcpServers` 下的 `raindown` 一项，保留其他配置。
