---
type: decision
title: 客服入站 Webhook 限流与退信防循环规则
summary: 同一外部发件人 10 分钟最多建 5 张新单；带 Auto-Submitted 或休假自动回复头的邮件不发回执、不建新单（匹配已有工单仅追加内部备注）
workspace: ws/desk
sources:
  - task:T-2026-236
  - 用户确认（2026-07-08）
verified_on: 2026-10-10
status: approved
decided_on: 2026-07-08
expected_outcome: 彻底杜绝客户邮箱自动回复与客服回执互发造成的工单刷屏事故
aliases:
  - 客服邮箱防循环规则
  - 入站邮件限流怎么配的
  - Auto-Submitted 过滤
---
2026-06 曾因一位企业采购客户的邮箱开了"外出自动回复"，与客服台的"已收到您的来信"回执互相往返，半小时刷出 480 张重复工单。现行入站防护规则：

1. **自动信头过滤**：入站邮件含 `Auto-Submitted: auto-replied` / `auto-generated`、`Precedence: bulk/junk/list` 或 `X-Autoreply: yes` 时，**不再触发系统自动回执**；若匹配已有工单仅以内部备注追加，不新建工单。
2. **发件人频控**：同一个外部发件邮箱在 **10 分钟内最多新建 5 张工单**（同一工单的正常跟帖不计入）；超出后入站接口返回 `202` 写入隔离表 `inbound_quarantine` 并提醒值班主管人工放行，防止上游邮局因 429 疯狂重试。
3. **全局入口上限**：`/api/webhooks/inbound-mail` 每分钟最多受理 120 次请求，其余交邮局退避重试。
