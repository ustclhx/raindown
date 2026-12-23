# Proposal

## Why

照现在的说明接工具，会在三处走不下去：

- 只给了一条"试用"命令。Codex 用它领真任务时目录是只读的，改不了文件；Claude Code 也只放行 Raindown 的工具。说明里没写干活要另加什么。
- 工具没接上时，模型会转而运行终端命令，试单看不出是没接上。Antigravity 的命令行接法不稳定，说明没有写。
- 角色看到的工具清单里有它用不了的参数：`task_list` 的 `stage`、`parent`、`pr`、`trial`，`task_show` 的 `offset`、`limit` 和六种 `section`，`raindown_report` 的 `deliverables`、`handback` 和两种状态。照清单调用会被中枢拒绝。

另外，生成的配置文件里有本机路径和凭据文件的位置，没有提醒不要提交。

## What Changes

- Claude Code 与 Codex 的接入说明分成"先试一单"和"平时干活"两条命令，本机方式和网络方式都一样，网页与命令行同一来源。干活那条只给最小够用的权限，不给绕过全部权限的写法。
- 试单提示词加一句：只用 Raindown 的工具，看不到就停下来说明，不要改用终端命令。"先试一单"的提示词直接做试单，不再只是列任务。
- Antigravity 的说明如实写实测到的情况，建议先接另外两种。
- 配置说明里提醒不要提交到 Git，并给出要加进忽略清单的那一行。
- 角色的工具清单只列中枢对角色接受的参数和取值，从同一份定义派生；加一条检查，用真实中枢逐个核对。

## Impact

- 规格：`role-onboarding`、`role-session`。
- 代码：`core/principals/agent-config.ts`、`core/principals/trial.ts`、`core/ops`（`roleInput` 取代 `userOnlyFields`）。
- 不改中枢接受什么：直接带清单外的参数，仍照原样拒绝。
