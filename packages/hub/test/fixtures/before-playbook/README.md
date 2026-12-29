# 升级到有做法页之前的数据（测试夹具）

用上一次部署的那版代码（提交 d31ae79c）真实启动中枢、经命令行、接口和网页造出来，再由
`bun scripts/upgrade-check.ts --freeze <这个目录>` 原样固化，不要手改。内容全是虚构的，停在 2026-12-21T01:00:00Z，不含令牌和凭据。

- `ledger.db`：账本；`brain.bundle`：知识库的提交历史；`config/`：角色、交付约定、数据源、工作流；
- `before.json`：每张任务的编号、状态和领取编号，待批的知识修改和任务建议，运行、日报，以及每个角色当时那份凭据的编号。

任务按状态起名：`queued`、`assigned` 待领，`running`、`returned`（退回重做）、`global_skill`（只能进一个项目的角色领着带全局技能的）、
`no_kb`（读不到知识库时建的）进行中，`asking`、`blocked` 停下来等人，`verifying` 等签收，`evidence` 等取证，另有 `done`、`failed`、
`cancelled`，和工作流的 `flow_make`（已完成）、`flow_check`（领着）。

`playbook-upgrade.test.ts` 用它验证升级后逐条不变、旧任务照旧交得成，每次都在临时副本上打开。
