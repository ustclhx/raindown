# 升级到有对话之前的账本（测试夹具）

这里的文件是用上一次部署的那版代码（提交 6309c72b，add-task-sharing-rules 之前）真实启动中枢、经接口操作建出来的，
之后原样固化，不要手改。那一版没有对话、点头、补话、总入口，也没有任务来源和工作流；会话协议是第 2 版。内容全是虚构的，
起点是 2026-12-21T02:00:00Z，最后停在 16 分钟以后。

- 角色 `demo-bot`（开了建任务，收通知）、`aa`（收通知）、`bb`（自己来），都在 `ws/demo`；
- `queued`：指给 aa，通知过，满 15 分钟没来领；`unassigned`：没指派；`running`、`asking`、`verifying`、`auto`、`failed`：
  aa 领过，依次在做、在问、等签收、自动完成、没做成；`cancelled`：使用者取消；
- `role_made`：demo-bot 自己建、指给 aa 的，那一版不通知；
- `suggestion`、`kb_suggestion`：待批的任务建议和知识修改。

`before.json` 的 `ids` 是上面这些的编号，`read` 是那一版对每个读接口的返回；`wake-state.json` 是它记的通知过哪几轮。
`chat-upgrade.test.ts` 用它们验证升级后逐条不变，每次都在临时副本上打开。
