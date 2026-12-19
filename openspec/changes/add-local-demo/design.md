# Design

## Context

- 数据目录由 `RAINDOWN_HOME` 决定，缺省 `~/raindown-home`（`packages/core/src/home.ts`）；中枢端口写在 `config/hub.yaml`，缺省 7477，只监听 127.0.0.1（`packages/core/src/daemon/config.ts`）。
- `raindown init` 会装上默认角色（含主管模板），项目配置里 `supervisor.enabled` 缺省为 true（`packages/core/src/init.ts`、`packages/core/src/schema/supervisor.ts`）。
- 客户端解析中枢凭据时会读环境变量 `RAINDOWN_HUB_TOKEN`、`RAINDOWN_HUB_TOKEN_FILE`、`RAINDOWN_LEASE_TOKEN_FILE` 以及同后缀的 `FLOW_*`（`packages/core/src/daemon/client.ts`、`env.ts`）。
- 这台开发机上另有一套旧的常驻中枢，使用者已不再使用；本变更不需要和它协同，但也不去停它、不动它的数据目录。

## Goals / Non-Goals

**Goals**
- 新克隆仓库的人三条命令内看到一个能登录的演示中枢。
- 演示环境可以反复清空重建，结果一致。
- 脚本不可能误删或误写默认数据目录。
- 拿到三种本机工具接入 MCP 的实测记录，作为 `add-role-claims` 的输入。

**Non-Goals**
- 不做"实例"这个产品概念，不改 `packages/*`。
- 不装常驻服务，不做全局命令。
- 不验证角色权限（现在的 MCP 会话仍是绑定令牌或使用者令牌，摸底只看连得上、列得出、调得通）。

## Decisions

**D1 脚本而不是产品命令。** 演示环境是开发和验收用的工具，不是给最终使用者的功能，放在 `scripts/demo.ts`，用 `bun run demo` 调用，内部直接调用 `@raindown/core`、`@raindown/hub` 的现有函数或以子进程运行 `packages/cli/src/main.ts`。不新增 `raindown demo` 命令。

**D2 演示目录与标记。** 演示目录取 `RAINDOWN_DEMO_HOME`，缺省 `~/raindown-demo`。`init` 在 `state/` 下写一个标记文件 `demo-instance.json`（内容：创建时间、脚本版本）。除 `init` 外的子命令都要求标记存在。以下情况一律拒绝并以退出码 2 结束：演示目录解析后（`realpath`）等于 `~/raindown-home` 或 `~/flow-home`；演示目录是这两者的上级或下级；演示目录是符号链接且目标落在上述位置。比较用解析后的完整路径相等或真正的路径包含关系，不用字符串前缀。

**D3 端口。** `init` 把 `config/hub.yaml` 的 `port` 写成 `RAINDOWN_DEMO_PORT`，缺省 7487。`start` 前先探测该端口：被占用则报错退出，不尝试结束对方进程。

**D4 干净的环境变量。** 脚本启动任何子进程前，从环境里去掉 `RAINDOWN_*` 和 `FLOW_*` 中与数据目录、中枢地址、令牌有关的变量，再只注入 `RAINDOWN_HOME=<演示目录>`。这样使用者终端里残留的令牌或地址不会让演示进程连到别的中枢。

**D5 初始内容。** `init` 之后演示目录里有：一个项目 `ws/demo`，`supervisor.enabled: false`；一个已 `git init`、没有任何提交的模拟仓库 `<演示目录>/sandbox-repo`，登记为该项目的仓库；不写 `config/channels.yaml`；不创建任何密钥文件。默认角色文件保持 `raindown init` 的结果（主管模板存在但项目里关着）。

**D6 只在前台运行。** `start` 以前台子进程运行中枢，转发信号，子进程退出码即脚本退出码。没有后台模式和进程号文件——进程号会被复用，凭它停服务可能误伤。

**D7 重置。** `reset --yes`：标记存在、路径检查通过、中枢锁未被持有（`packages/hub/src/server/lock.ts` 的排他锁拿得到）三项都满足才删除演示目录并重新 `init`；任一不满足就退出且不删任何东西。没有 `--yes` 时只打印将要删除的路径。

**D8 `env` 子命令。** 打印把一个本机 agent 工具接到演示中枢所需的最小信息：数据目录、端口、`raindown mcp` 的完整启动命令（指向本工作树的 `packages/cli/src/main.ts`）。供摸底和后续变更使用。

**D9 接入摸底的做法。** 对 Claude Code、Codex、Antigravity 各做同一组动作并记录：在该工具里登记一个名为 `raindown-demo` 的本机 MCP 服务（用 D8 的命令）；让它列出工具；调用一次 `kb_search`；调用一次会失败的操作看错误怎么呈现；同时保留一个名为 `raindown` 的假服务条目，确认两个条目不串。记录内容：配置文件位置与格式、环境变量传递方式、工具名与说明的长度或字符限制、非交互调用方式、每步耗时、工具版本。只写实测到的，测不了的写明原因。摸底使用各工具自己的项目级或临时配置，做完恢复原状，不改使用者的全局配置。

## Risks / Trade-offs

- 某种工具在这台机器上没登录或版本过旧，摸底做不完 → 如实记录，不阻塞本变更合并；`add-role-claims` 以实测过的工具为准。
- 脚本直接依赖 `packages/*` 的内部入口，后续变更改动初始化流程时要一起改 → 用测试守住 `init` 之后的目录内容。
