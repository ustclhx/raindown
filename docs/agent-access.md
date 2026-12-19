# 本机 agent 工具接入 Raindown MCP：实测记录

这份文档记录 Claude Code、Codex、Antigravity 三种本机工具接入 `raindown mcp`（标准输入输出方式）的实测结果，供 `add-role-claims` 的接入向导生成配置片段时参考。除"网络方式"一节标明"文档所述，未实测"的内容外，每条结论都对应下面摘录的一条实际执行过的命令和输出。

测试日期：2026-12-19。路径一律写成占位符：

- `<工作树>`：本仓库的检出目录；
- `<临时目录>`：本次测试用的临时目录，其下 `home/` 是临时 `RAINDOWN_HOME`；`nonexistent-home/` 是故意不存在的目录；
- `<项目目录>`：每种工具各自用的临时项目目录（`git init` 过的空目录）。

## 准备

```sh
RAINDOWN_HOME=<临时目录>/home bun <工作树>/packages/cli/src/main.ts init
echo "port: <空闲端口>" > <临时目录>/home/config/hub.yaml
RAINDOWN_HOME=<临时目录>/home bun <工作树>/packages/cli/src/main.ts hub start   # 前台运行
```

`init` 不生成 `config/hub.yaml`，需要手工写端口。随后放进两条知识条目（`brain/notes/demo-deploy.md`，正文含"紫藤萝"；`brain/notes/demo-coffee.md`），命令行检索确认可查到：

```text
$ RAINDOWN_HOME=<临时目录>/home bun .../main.ts kb search 紫藤萝
notes/demo-deploy — 演示站部署流程：演示站每次发布前先跑检查再部署
  …布前要先跑全部检查，通过后再部署到预览环境，核对无误后切到正式环境。暗号：紫藤萝。
```

每个工具都登记同样两个条目：

- `raindown-demo`：`bun <工作树>/packages/cli/src/main.ts mcp --actor <工具名>`，`RAINDOWN_HOME=<临时目录>/home`；
- `raindown`：同一命令，`RAINDOWN_HOME=<临时目录>/nonexistent-home`。

每个工具都做同一组调用：列出工具；`raindown-demo` 的 `kb_search("紫藤萝")`；`raindown-demo` 的 `kb_get("notes/does-not-exist")`（一定失败）；`raindown` 的 `kb_search("紫藤萝")`（应得到"未初始化"，用来确认两个条目不串）。

另外写了一个探针服务 `probe`（几十行，基于 `@modelcontextprotocol/sdk`），专门测限制：工具名长度 60、64、80 的三个工具，名字带点（`probe.dot`）和带中文（`中文名`）的工具，说明 4012 个字符、末尾带 `TAILMARK_END` 标记的工具，服务说明（instructions）为 `PROBE_INSTRUCTIONS_MARK`，以及一个 `echo_env` 工具，返回 MCP 进程看到的工作目录和几个环境变量（`RAINDOWN_HOME`、`PROBE_TOKEN`、`PROBE_TOKEN_FILE`、只在启动工具的外层 shell 里设置的 `PARENT_ONLY_VAR`、环境变量总数）。

作为基准，直接用标准输入输出和 `raindown mcp` 对话（不经任何工具）：

```text
initialize → serverInfo {name: raindown, version: 0.0.0}，约 0.12–0.15 秒
tools/list → 30 个工具，最长工具名 19 个字符，最长说明 255 个字符，整份工具清单约 66 KB
tools/call kb_get {"id":"notes/does-not-exist"} →
  {"content":[{"type":"text","text":"{\"ok\":false,\"error\":{\"kind\":\"failure\",\"code\":\"not_found\",\"message\":\"未找到条目：notes/does-not-exist\",\"retryable\":false}}"}],"isError":true}
```

## Claude Code（2.1.340）

### 配置位置与格式

- 三个范围：`local`（默认，存在使用者的 Claude 配置文件里、只对当前目录生效）、`project`（项目根目录的 `.mcp.json`，适合提交进仓库）、`user`（使用者全局）。命令 `claude mcp add -s <范围> <名字> -e KEY=VALUE -- <命令> <参数…>`。
- 临时方式：`claude -p --mcp-config <文件> --strict-mcp-config`，只用这份文件里的服务、忽略其他所有范围，不写任何配置。本次主测用的就是它。
- `.mcp.json` 格式（`claude mcp add -s project` 实际写出的内容）：

```json
{
  "mcpServers": {
    "raindown-demo": {
      "type": "stdio",
      "command": "bun",
      "args": ["<工作树>/packages/cli/src/main.ts", "mcp", "--actor", "claude"],
      "env": { "RAINDOWN_HOME": "<临时目录>/home" }
    }
  }
}
```

### 项目级和全局的区别（实测）

- 项目级 `.mcp.json` 在交互模式下要使用者先批准：`claude mcp list` 显示 `raindown-demo: … ⏸ Pending approval (run \`claude\` to approve)`。
- 但 `claude -p`（非交互）直接连上项目级服务，不要批准：启动事件里 `{'name': 'raindown-demo', 'status': 'connected', 'source': 'project'}`。
- **同名时项目级覆盖全局**：这台机器的全局配置里已有一个叫 `raindown` 的服务。项目里再登记 `raindown` 后，`claude mcp list` 报 `Server "raindown" is defined in multiple scopes with different endpoints: user (…), project (…)`，`-p` 运行时只加载了项目那份（`{'name': 'raindown', 'status': 'connected', 'source': 'project'}`）。

### 非交互调用与结果

```sh
claude -p --model haiku --mcp-config <临时目录>/claude-mcp.json --strict-mcp-config \
  --allowedTools 'mcp__raindown-demo__kb_search,mcp__raindown-demo__kb_get,mcp__raindown__kb_search' \
  --output-format stream-json --verbose '<提示词>'
```

注意：`--allowedTools` 是可变参数，放在提示词前面会把提示词吞掉（实测报错 `was read as a value of --allowedTools, not as a prompt`），提示词要放在它前面或用 `--` 隔开。

- 两个服务都连上：`mcp_servers: [{'name': 'raindown-demo', 'status': 'connected', 'source': 'dynamic'}, {'name': 'raindown', 'status': 'connected', 'source': 'dynamic'}]`，各 30 个工具。
- 模型侧工具名：`mcp__<服务名>__<工具名>`，服务名里的连字符保留，例如 `mcp__raindown-demo__kb_search`。
- MCP 工具默认延迟加载：模型先调 `ToolSearch`（`select:mcp__raindown-demo__kb_search,…`）把工具调进来再用。
- `kb_search`：成功，结果原样交给模型（`{"ok":true,"data":{"results":[{"id":"notes/demo-deploy",…"snippet":"…暗号：紫藤萝。"}]}}`）。
- `kb_get` 失败：`is_error=True`，模型看到的是服务返回的 JSON 原文 `{"ok":false,"error":{"kind":"failure","code":"not_found","message":"未找到条目：notes/does-not-exist","retryable":false}}`，没有额外前缀。
- `raindown`（目录不存在）：服务照常启动并列出工具，调用时才失败：`{"ok":false,"error":{"kind":"failure","code":"not_initialized","message":"未找到 brain，请先运行 raindown init","retryable":false}}`。两个条目互不影响。

### 环境变量（探针实测）

项目级 `.mcp.json` 里写 `"PROBE_TOKEN_FILE": "${PROBE_TOKEN_FILE}"`、`"PROBE_TOKEN": "${PROBE_TOKEN:-unset-default}"`，外层 shell 设置 `PROBE_TOKEN_FILE` 和 `PARENT_ONLY_VAR`：

```text
{"cwd":"<项目目录>","PROBE_TOKEN":"unset-default","PROBE_TOKEN_FILE":"<临时目录>/x.token","PARENT_ONLY_VAR":"from-parent","env_count":71}
```

- 支持 `${VAR}` 和 `${VAR:-默认值}` 展开；引用的变量没设置时 `claude mcp list` 会警告（`Missing environment variables: PROBE_TOKEN_FILE`）。
- MCP 进程继承启动 Claude Code 的外层环境（`PARENT_ONLY_VAR` 传进去了）。
- 工作目录是启动 Claude Code 时的目录。

### 工具名与说明的限制（探针实测）

- 名字含点或中文：被改写成下划线后仍可调用，`probe.dot` → `mcp__probe__probe_dot`，`中文名` → `mcp__probe_____`；调用时服务端收到的仍是原名（`"tool":"中文名"`）。
- 名字长 60、64、80：都出现在工具列表里，也都能调用（加前缀后最长 92 个字符）。
- 4012 字符的说明：模型看到了末尾的 `TAILMARK_END`，没有截断。
- 服务说明：模型能看到 `PROBE_INSTRUCTIONS_MARK`。

### 耗时

`claude mcp add` 约 1 秒；`claude mcp list` 约 11 秒（会逐个连接全部服务，包括使用者已有的远程服务）；一次 `-p` 运行（4 次工具调用）14–19 秒。

## Codex（codex-cli 0.177.4）

### 配置位置与格式

- 全局：`~/.codex/config.toml`。`codex mcp add <名字> --env KEY=VALUE -- <命令> <参数…>` 只写这一处，没有范围参数。
- 项目级：`<项目目录>/.codex/config.toml`，**只在受信任的项目里生效**（见下）。
- 临时方式：`codex exec -c 'mcp_servers.<名字>.<键>=<值>'`（帮助里标为"Deprecated"，但当前版本可用）。本次主测用它，加 `--ignore-user-config` 不读使用者的全局配置，加 `--ephemeral` 不留会话记录。

```toml
[mcp_servers.raindown-demo]
command = "bun"
args = ["<工作树>/packages/cli/src/main.ts", "mcp", "--actor", "codex"]
env = { RAINDOWN_HOME = "<临时目录>/home" }
default_tools_approval_mode = "approve"
```

### 非交互调用：必须放行工具审批

第一次运行没有设置审批方式，三次 MCP 调用全部被拒：

```text
{"type":"mcp_tool_call","server":"raindown-demo","tool":"kb_search",…,"error":{"message":"MCP tool call cancelled: interactive approval is unavailable in exec mode"},"status":"failed"}
```

给每个服务加上 `default_tools_approval_mode = "approve"` 后正常（`codex mcp add` 没有对应参数，只能写进配置）：

```sh
codex exec --ephemeral --ignore-user-config --json -C <项目目录> -c 'model_reasoning_effort="low"' \
  -c 'mcp_servers.raindown-demo.command="bun"' \
  -c 'mcp_servers.raindown-demo.args=["<工作树>/packages/cli/src/main.ts","mcp","--actor","codex"]' \
  -c 'mcp_servers.raindown-demo.env={RAINDOWN_HOME="<临时目录>/home"}' \
  -c 'mcp_servers.raindown-demo.default_tools_approval_mode="approve"' \
  -c 'mcp_servers.raindown.…'   # 同上，RAINDOWN_HOME 指向不存在的目录
  '<提示词>'
```

- 模型侧工具名：`mcp__<服务名>__<工具名>`，**服务名里的连字符被换成下划线**：`mcp__raindown_demo__kb_search`。所以 `raindown-demo` 和 `raindown_demo` 两个条目在模型侧会撞名。
- `kb_search`：`status=completed`，结果原样。
- `kb_get` 失败：`status=failed`，模型看到 `{"content":[{"type":"text","text":"{\"ok\":false,\"error\":{…\"code\":\"not_found\"…}}"}],"isError":true}`。
- `raindown`（目录不存在）：`status=failed`，`code: not_initialized`。两个条目互不影响。

### 项目级配置与信任（实测）

在 `<项目目录>/.codex/config.toml` 写好 `raindown-demo` 后：

- 未信任：`codex exec` 打印 `warning: Untrusted project-local configuration is disabled. Run \`codex exec --trust\` to allow project configuration and MCP servers…`，模型回答 `NO_RAINDOWN_DEMO`。
- 用 `-c 'projects."<项目目录>".trust_level="trusted"'` 临时声明信任：**不算数**，警告和结果同上。另外，路径里含点（例如临时目录名 `rd-spike.xxxx`）时 `-c` 的点号路径直接解析失败（`unknown configuration field`）。
- 只有 `codex exec --trust` 能信任，它会往全局 `~/.codex/config.toml` 追加 `[projects."<项目目录>"] trust_level = "trusted"`。本次先备份全局配置、跑完立即恢复（`diff` 确认只多了这三行，恢复后与备份一致）。信任后项目级服务可用，`kb_search` 成功、`kb_get` 失败表现同上。
- `codex mcp list` 只列全局配置里的服务，看不到项目级的。

### 环境变量（探针实测）

```text
-c 'mcp_servers.probe.env_vars=["PROBE_TOKEN_FILE"]'，外层设置 PROBE_TOKEN_FILE、PARENT_ONLY_VAR：
{"cwd":"<项目目录>","PROBE_TOKEN":null,"PROBE_TOKEN_FILE":"<临时目录>/x.token","PARENT_ONLY_VAR":null,"env_count":9}

-c 'mcp_servers.probe.env={PROBE_TOKEN="${PROBE_TOKEN_FILE}"}'：
{"PROBE_TOKEN":"${PROBE_TOKEN_FILE}", …}
```

- **不继承外层环境**：MCP 进程只拿到 9 个变量（`HOME`、`PATH` 等基础变量），外层的 `PARENT_ONLY_VAR` 没传进去。
- 要转发外层变量，用 `env_vars = ["变量名"]` 白名单。
- `env` 里的值原样传递，**不做 `${VAR}` 展开**。
- 工作目录是 `-C` 指定的项目目录。

### 工具名与说明的限制（探针实测）

- 名字含点：`mcp__probe__probe_dot`；中文名被压成一个下划线：`mcp__probe___`。都能调用，服务端收到原名。
- 名字长 60、64、80：都能调用。
- 4012 字符的说明：模型看到了 `TAILMARK_END`，没有截断。
- 服务说明：**被追加到这个服务每一个工具的说明后面**（模型原话："它出现在 probe 命名空间说明及全部 7 个 probe 工具的描述中"）。说明越长，Codex 里的重复开销越大。

### 耗时

第一次 `codex exec`（三次调用全被拒）161 秒；放行审批后一次运行（11 次工具调用）61 秒；只调一两次工具的运行 16–26 秒。时间主要花在模型上；`raindown mcp` 自身启动约 0.1 秒。

## Antigravity（agy 1.6.1）

### `agy -p` 跑不通

测试机上 `agy -p` 一启动就报账号资格检查未通过（`agy usage`、`agy models` 也一样），和 Raindown 无关。所以 `agy -p` 这条非交互路径**没测成**。

### 改用 `agy acp` 实测

`agy acp` 是 Antigravity 给编辑器用的 Agent Client Protocol 标准输入输出服务。它在同一账号、同一网络下**能正常建会话和跑提示词**。会话里的 MCP 服务可以由客户端在 `session/new` 时临时传入（不写任何配置文件）。本次写了一个几十行的 Python 客户端：`initialize` → `session/new`（带 `mcpServers`）→ `session/prompt`；遇到 `session/request_permission` 一律选 `allow`（允许一次）。

```json
{"method":"session/new","params":{"cwd":"<项目目录>","mcpServers":[
  {"name":"raindown-demo","command":"bun","args":["<工作树>/packages/cli/src/main.ts","mcp","--actor","agy"],
   "env":[{"name":"RAINDOWN_HOME","value":"<临时目录>/home"}]},
  {"name":"raindown","command":"bun","args":["…同上…"],"env":[{"name":"RAINDOWN_HOME","value":"<临时目录>/nonexistent-home"}]}]}}
```

结果（一次运行 37 秒）：

- 工具按需加载：模型看到的工具**没有前缀**，通过一个统一的 `call_mcp_tool` 调用，参数是 `{"ServerName":"raindown-demo","ToolName":"kb_search","Arguments":{…}}`。调用前模型先读 `~/.gemini/antigravity-cli/mcp/<服务名>/<工具名>.json`（Antigravity 把每个工具的结构缓存成文件，服务说明存为同目录的 `instructions.md`）。
- 每次 MCP 调用都会发 `session/request_permission`（选项 `allow`、`deny` 等），客户端不回答就卡住。
- `kb_search`：`status=completed`，结果原样。
- `kb_get` 失败：`status=failed`，模型看到 `Encountered error in tool execution: {"ok":false,"error":{…"code":"not_found"…}}`，即在原文前加了一句固定前缀。
- `raindown`（目录不存在）：`status=failed`，`code: not_initialized`。两个条目互不影响。

### 配置位置与格式

- 全局：`~/.gemini/config/mcp_config.json`，`agy mcp add -e KEY=VALUE <名字> <命令> <参数…>` 写这里，没有范围参数（帮助原文："managing MCP servers in your user-level `mcp_config.json`"）。为了确认格式，本次在备份后执行了一次 `agy mcp add`，写出的条目是 `{"command":"bun","args":[…],"env":{"RAINDOWN_HOME":"…"},"disabled":false}`，随即恢复备份，校验和与原文件一致。
- 工作区：`<项目目录>/.agents/mcp_config.json`，格式同上。实测在 `agy acp` 会话里生效（`call_mcp_tool` 调用工作区里的服务成功），而且**这个临时目录并不在信任列表里**。官方文档说工作区配置在受限模式下会被挡住、要先信任工作区；ACP 路径下没有观察到这一点，`agy -p` 下的行为没测成。
- 新登记的工作区服务，在它第一次被连接的那次会话里模型可能看不到：两次都是第一次运行模型回答"没有这个服务"，同样的提示词第二次运行就能调用。

### 环境变量（探针实测，ACP 路径）

```text
工作区配置 "env":{"PROBE_TOKEN":"${PROBE_TOKEN_FILE}"}，外层设置 PROBE_TOKEN_FILE、PARENT_ONLY_VAR：
{"cwd":"<项目目录>","PROBE_TOKEN":"${PROBE_TOKEN_FILE}","PROBE_TOKEN_FILE":"<临时目录>/x.token","PARENT_ONLY_VAR":"from-parent","env_count":72}
```

- 继承外层环境（`PARENT_ONLY_VAR` 传进去了）。
- `env` 里的值原样传递，**不做 `${VAR}` 展开**。

### 工具名与说明的限制（探针实测）

Antigravity 的日志里明确写着它的规则：

```text
encountered invalid tool nnnn…(60个n): tool name mcp_probe_nnnn… violates ^[a-zA-Z0-9_-]{1,64}$
encountered invalid tool probe.dot: tool name mcp_probe_probe.dot violates ^[a-zA-Z0-9_-]{1,64}$
encountered invalid tool 中文名: tool name mcp_probe_中文名 violates ^[a-zA-Z0-9_-]{1,64}$
```

- 内部名字是 `mcp_<服务名>_<工具名>`，必须只含字母、数字、下划线、连字符，总长不超过 64。不合规的工具**直接丢掉**，模型侧完全看不到，只在日志里留一行。探针的 7 个工具最后只剩 `echo_env`、`long_desc` 两个。
- 换算到 Raindown：服务名加工具名不能超过 59 个字符。服务名叫 `raindown` 时工具名上限 51；叫 `raindown-demo` 时上限 46。现在最长的工具名 19 个字符，没有问题。
- 4012 字符的说明：缓存文件里完整保留（4012 个字符，末尾是 `TAILMARK_END`）。
- 服务说明：存成 `instructions.md`，内容就是 `PROBE_INSTRUCTIONS_MARK`。

### 耗时

`agy -p` 6 秒内报错退出；ACP 会话建好约 4 秒，一次提示词（1–4 次工具调用）10–37 秒；`agy mcp add` 不到 1 秒。

### 留下的痕迹与清理

ACP 会话会在 `~/.gemini/antigravity-cli/` 下留下会话记录（`conversations/`、`brain/`、`annotations/`）和工具结构缓存（`mcp/<服务名>/`）。本次按会话编号删掉了这 6 次测试会话的记录和测试服务的缓存目录。`conversation_summaries.db` 里可能还有这几次会话的摘要行，没有动它。

## 三家对照

| | Claude Code 2.1.340 | Codex 0.177.4 | Antigravity 1.6.1 |
|---|---|---|---|
| 非交互方式 | `claude -p`，实测可用 | `codex exec`，实测可用 | `agy -p` 因测试机的账号资格检查未通过没测成；`agy acp` 实测可用 |
| 全局配置 | 使用者的 Claude 配置（`-s user`） | `~/.codex/config.toml` | `~/.gemini/config/mcp_config.json` |
| 项目级配置 | `.mcp.json`；交互模式要批准一次，`-p` 不用 | `.codex/config.toml`；只在受信任项目生效，信任要写进全局配置 | `.agents/mcp_config.json`；ACP 下未信任也生效（文档说要信任） |
| 临时方式 | `--mcp-config <文件> --strict-mcp-config` | `-c mcp_servers.<名>.<键>=…`（标为弃用） | ACP `session/new` 的 `mcpServers` |
| 命令行登记 | `claude mcp add -s <范围> 名 -e K=V -- 命令…` | `codex mcp add 名 --env K=V -- 命令…`（只写全局） | `agy mcp add -e K=V 名 命令…`（只写全局） |
| 工具放行 | `-p` 需要 `--allowedTools` 或权限模式 | 必须 `default_tools_approval_mode="approve"`，否则一律被拒 | 每次调用都问，ACP 客户端要回答 |
| 外层环境继承 | 继承 | **不继承**，用 `env_vars` 白名单转发 | 继承 |
| `env` 里的 `${VAR}` | 展开，支持 `:-默认值` | 不展开 | 不展开 |
| 模型侧工具名 | `mcp__raindown-demo__kb_search` | `mcp__raindown_demo__kb_search`（连字符变下划线） | 无前缀，`call_mcp_tool(ServerName, ToolName)` |
| 不合规工具名 | 非法字符换成下划线，照常可用 | 非法字符换成下划线，照常可用 | 整个工具丢掉，只写日志 |
| 名字长度 | 80 也可用 | 80 也可用 | `mcp_<服务>_<工具>` 不超过 64 |
| 4000 字说明 | 完整 | 完整 | 完整 |
| 服务说明 | 单独给模型 | 追加到每个工具的说明后 | 存为 `instructions.md`，按需读 |
| 失败结果 | `is_error=true`，原文 | `isError:true`，原文 | 原文前加 `Encountered error in tool execution: ` |
| 同名条目 | 项目级覆盖全局，`mcp list` 警告 | — | — |
| 一次运行耗时 | 14–19 秒 | 16–61 秒（首次 161 秒） | ACP 10–37 秒 |

三家都正确区分了 `raindown-demo` 和 `raindown` 两个条目：同一次运行里一个返回检索结果，一个返回 `not_initialized`。

## 网络方式（Streamable HTTP）：文档所述，未实测

三家都支持网络方式的 MCP 服务，并都能在请求头里带令牌。以下来自官方文档和各工具自带的帮助，**没有实测**：

- Claude Code（[文档](https://code.claude.com/docs/en/mcp)）：`claude mcp add --transport http <名字> <地址> --header "Authorization: Bearer …"`；`.mcp.json` 里写 `"type":"http","url":…,"headers":{…}`，`headers` 里同样支持 `${VAR}` 展开；也可以用 `headersHelper` 在连接时运行一条本机命令生成请求头。
- Codex（[文档](https://developers.openai.com/codex/mcp)）：`codex mcp add <名字> --url <地址> --bearer-token-env-var <变量名>`；配置键 `url`、`bearer_token_env_var`（从环境变量取令牌放进 `Authorization`）、`http_headers`（固定值）、`env_http_headers`（请求头名 → 环境变量名）、`http_headers_helper`（本机命令生成请求头）。
- Antigravity（[文档](https://antigravity.google/docs/mcp)）：`mcp_config.json` 里写 `"serverUrl"`（`url` 也行）和 `"headers":{"Authorization":"Bearer …"}`；`agy mcp add --header "Authorization: Bearer TOKEN" <名字> <地址>`。文档写明远程服务必须用 Streamable HTTP。ACP 的 `initialize` 返回里也声明了 `"mcpCapabilities":{"http":true}`（这一条是实测看到的）。

## 给接入向导的建议

### 名字

- **服务名只用小写字母、数字和下划线**。不用连字符：Codex 会把它换成下划线，`raindown-demo` 和 `raindown_demo` 在模型侧会撞名。
- 服务名要短。Antigravity 要求 `mcp_<服务名>_<工具名>` 不超过 64 个字符，不合规的工具会被静默丢掉。建议服务名不超过 16 个字符，工具名不超过 32 个字符，这样还留有余量。
- 默认服务名用 `raindown`，但**向导要先检查使用者是否已有同名条目**：Claude Code 里项目级的同名条目会盖住全局那个，`claude mcp list` 只给一条警告。如果已经有了、指向别的数据目录，就换一个带区分的名字（例如 `raindown_<角色>`），不要静默覆盖。

### 工具名和说明

- 工具名只用 `[a-z0-9_]`。点、中文和其他字符在 Claude Code、Codex 里会被改写，在 Antigravity 里会让整个工具消失。建议加一条检查：所有操作名必须匹配 `^[a-z][a-z0-9_]{0,31}$`。现在的 30 个工具都满足。
- 说明长度三家都没截断（4012 个字符完整传到）。但工具清单整体已有约 66 KB。Claude Code 和 Antigravity 按需加载，Codex 会把服务说明追加到每个工具后面，所以服务说明要短，工具说明保持一两句话。
- 失败时三家都把服务返回的文字原样交给模型（Antigravity 加一句固定前缀）。现在 `{"ok":false,"error":{"code":…,"message":…}}` 的写法在三家里都能读懂，不用改。

### 每家的配置片段

- **Claude Code**：生成一行 `claude mcp add -s user raindown -e RAINDOWN_HOME=<数据目录> -e <凭据变量>=<凭据文件路径> -- <raindown 命令> mcp --actor <角色>`，同时提供等价的 `.mcp.json` 片段，供想按项目接入的人用。使用者在交互模式第一次打开项目时要批准一次项目级服务。
- **Codex**：生成要粘贴进 `~/.codex/config.toml` 的 TOML 片段，而不是 `codex mcp add` 命令，因为必须带上 `default_tools_approval_mode = "approve"`，否则非交互运行里每次调用都会被拒，而 `codex mcp add` 没有这个参数。项目级 `.codex/config.toml` 要求项目已被信任，向导不要默认走这条路。
- **Antigravity**：生成 `agy mcp add -e … raindown <命令> …` 命令，或要粘贴进 `~/.gemini/config/mcp_config.json` 的 JSON 片段。提醒使用者：新加的服务第一次会话可能还看不到，重开一次即可。`agy -p` 能否用取决于账号资格，测试机上不可用；需要无人值守时，走 `agy acp` 并由调用方自己回答权限请求。

### 凭据怎么传

现在的客户端按 `RAINDOWN_LEASE_TOKEN_FILE` → `RAINDOWN_HUB_TOKEN_FILE` → `RAINDOWN_HUB_TOKEN` → 使用者令牌文件（`state/hub.token`）的顺序取凭据。实测：

```text
不设任何凭据变量   → task_list 成功 {"ok":true,"data":{"tasks":[]}}（悄悄退回了使用者令牌）
RAINDOWN_HUB_TOKEN_FILE=<不存在的文件> → {"code":"token_file_missing","message":"中枢 token 文件不存在（派工可能已结束）"}
RAINDOWN_HUB_TOKEN=bogus → {"code":"unauthorized","message":"未授权"}
```

建议：

1. **把凭据写进一个权限为 0600 的文件，配置里只放这个文件的绝对路径，用 `env` 字段直接写成字面值**（例如 `RAINDOWN_HUB_TOKEN_FILE=<数据目录>/state/roles/<角色>.token`）。这是三家唯一表现一致的方式：
   - 不依赖外层环境继承（Codex 不继承）；
   - 不依赖 `${VAR}` 展开（只有 Claude Code 展开，Codex 和 Antigravity 原样传字面值）；
   - 令牌本身不进配置文件。Claude 的 `.mcp.json` 本来就是要提交进仓库的，Antigravity 的 `mcp_config.json` 也只是靠文件权限保护。
2. 不建议把令牌值直接写进 `env`（`RAINDOWN_HUB_TOKEN=…`），也不建议靠外层环境变量传：前者会让令牌留在配置文件里，后者在 Codex 里要额外配置 `env_vars` 白名单、在另两家里会被同一 shell 启动的所有 MCP 服务一起看到。
3. 将来按角色发凭据时，`raindown mcp` 应该在"声明了角色、却找不到或读不了凭据文件"时直接失败（返回类似现在 `token_file_missing` 的错误），**不再退回使用者令牌**。上面第一行实测说明，现在什么都不设也能用使用者令牌调通，这正是要堵上的地方。三家都会把这条错误原文交给模型，使用者能看懂该去重新接入。
4. 将来换成网络方式时，三家都支持在请求头里带令牌。Codex 的 `bearer_token_env_var`、Claude Code 的 `headersHelper`、Antigravity 的 `headers` 写法各不相同，到 `add-bot-access` 时再实测。
