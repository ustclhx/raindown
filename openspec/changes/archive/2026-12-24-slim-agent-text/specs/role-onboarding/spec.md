# role-onboarding Specification Delta

## MODIFIED Requirements

### Requirement: 生成三种本机工具的配置
系统 SHALL 为 Claude Code、Codex、Antigravity 各生成一份可直接粘贴的配置：以 `raindown mcp --role <标识>` 启动；`env` 用字面路径写数据目录与凭据文件（`RAINDOWN_HOME`、`RAINDOWN_HUB_TOKEN_FILE`）；Claude Code 与 Antigravity 的配置把 `RAINDOWN_LEASE_TOKEN_FILE`、`FLOW_LEASE_TOKEN_FILE` 写成空串；只放行这个角色会用到的工具，逐个列出，不整服务放行。Claude Code 与 Codex MUST 各给两条命令："先试一单"只放行 Raindown 的工具，提示词让工具找到指给它的试单并做完；"平时干活"的提示词让工具照领取返回的任务说明做、不让它再读一遍，另给最小够用的权限——Claude Code 放行读、改当前文件夹里的文件（`Read(./**)`、`Edit(./**)`），运行命令由使用者按项目自己加，说明里写明怎么加；Codex 加 `--sandbox workspace-write`。生成的内容 MUST NOT 出现绕过全部权限的写法。Antigravity 的说明 MUST 写明要先登录、`agy acp` 实测没有读项目里的配置文件、命令行接法目前不稳定，并建议先接另外两种。每种工具的说明 MUST 提醒配置文件里有本机路径和凭据文件的位置、不要提交到 Git，并给出要加进忽略清单的那一行。服务名缺省 `raindown`，可以改，MUST 匹配 `^[a-z][a-z0-9_]{0,15}$`。系统 MUST NOT 替使用者写入任何工具的全局配置或项目配置文件。`docs/agent-access.md` 里的配置片段 MUST 与生成结果一致。

#### Scenario: Claude Code 的配置
- **WHEN** 为没开能力的角色 `helper`、服务名 `raindown` 生成 Claude Code 配置
- **THEN** 输出 `.mcp.json` 片段（`args` 以 `mcp --role helper` 结尾、`env` 含两个空串）、`.claude/settings.json` 的放行片段（恰好六条 `mcp__raindown__<工具>`）和两条带 `--strict-mcp-config`、`--allowedTools` 与 `--` 的命令：试单那条只有这六条放行，干活那条多 `Read(./**)`、`Edit(./**)` 两条；使用者的 `~/.claude.json` 与项目目录都没有被写入

#### Scenario: Codex 的配置
- **WHEN** 为同一角色生成 Codex 配置
- **THEN** 输出 `[mcp_servers.raindown]` 片段：`command`、`args` 以 `mcp --role helper` 结尾，`env` 用字面路径写 `RAINDOWN_HOME` 与 `RAINDOWN_HUB_TOKEN_FILE`，六个工具各一行 `approval_mode = "approve"`，没有 `default_tools_approval_mode`；另给两条带 `--ignore-user-config` 和 `--ephemeral` 的 `codex exec -c …` 命令，干活那条多 `--sandbox workspace-write`；生成过程不写 `~/.codex` 和项目目录下的任何文件

#### Scenario: Antigravity 的配置
- **WHEN** 为同一角色生成 Antigravity 配置
- **THEN** 输出工作区 `.agents/mcp_config.json` 片段（写明放在哪个工作区目录、`args` 以 `mcp --role helper` 结尾、`env` 用字面路径并含两个空串），说明第一次调用逐个允许、只允许这六个工具，以及先登录、命令行接法不稳定、建议先接另外两种；生成过程不写 `~/.gemini`、`~/.antigravity` 和工作区里的任何文件

#### Scenario: 开了能力的角色
- **WHEN** 为开了建任务能力的角色生成 Claude Code 配置
- **THEN** 放行片段恰好七条，多出的是 `task_create`；工具清单由调用方加载已校验的角色文件后传给生成函数

#### Scenario: 服务名不合规
- **WHEN** 使用者把服务名改成 `raindown-helper.v2`
- **THEN** 提示服务名只能用小写字母、数字和下划线、不超过 16 个字符，不生成配置

#### Scenario: 文档与生成一致
- **WHEN** 改了配置生成但没有更新 `docs/agent-access.md`
- **THEN** 守卫测试失败，提示运行重新生成文档片段的命令

#### Scenario: 提醒不要提交配置文件
- **WHEN** 为三种工具各生成一份本机方式的配置
- **THEN** 说明里分别给出 `/.mcp.json`、`/.codex/config.toml`、`/.agents/mcp_config.json` 作为要加进 `.gitignore` 的那一行
