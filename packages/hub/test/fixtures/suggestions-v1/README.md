# 升级前的账本：建议投影没有知识演进的几列（测试夹具）

`ledger.db` 是用上一版代码（提交 c5763e78，add-knowledge-evolution 第 1 节之前）的 `openLedger` 与当时的测试夹具
真实写出来的，之后原样固化，不要手改。那一版的 `suggestions` 没有 `lane` 等五列，建议、结果单、自动化来源与日报
都没有这次新增的可选字段。内容全是虚构的。

- 知识修改：`sg-…1` 待批、`sg-…2` 已批、`sg-…3` 已驳、`sg-…4` 被 `sg-…5` 取代、`sg-…5` 待批；
- 任务建议：`sg-…6` 待批、`sg-…7` 已批并建出 `t-from-suggestion`；
- `t-done` 交过结果单并签收，`t-scheduled` 由定时规则开出，另有一份带知识一节的日报。

`pending.json` 是那一版代码给 `sg-…1` 算出的内容摘要与批准指纹。`ledger-knowledge.test.ts` 用它们验证升级后
旧列逐行相同、旧指纹不变。
