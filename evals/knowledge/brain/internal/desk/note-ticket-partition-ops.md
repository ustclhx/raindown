---
type: note
title: 工单消息表季度分区日常运维笔记
summary: 每季末 20 号预建下两季 ticket_messages 分区，摘除满 3 年旧分区前必须核验不含 legal-hold 涉诉工单
workspace: ws/desk
sources:
  - https://git.bozhou-tea.example/bozhou/bozhou-desk/blob/main/scripts/partition-maint.sql
verified_on: 2026-10-24
---
配合 [[internal/desk/plan-ticket-partition-2026]]，工单消息表 `ticket_messages_part` 按 `created_at` 做季度范围分区，运维组每季度执行两项例行动作：

1. **预建新分区**：每年 3/6/9/12 月的 **20 号** 运行 `pnpm --filter @bozhou/desk-api db:ensure-partitions`，提前建好未来两个季度的子表与局部索引，防止跨季 00:00 插入时报 `no partition of relation found`（同时监控会检查未来 15 天内分区是否已存在）。
2. **满 3 年分区摘除**：先执行查询确认目标旧分区里 `tickets.legal_hold = true` 的行数为 `0`；如有涉诉单，先把涉诉工单的消息拷贝进长期表 `ticket_messages_legal_hold`，再用 `ALTER TABLE ... DETACH PARTITION CONCURRENTLY` 安全摘除并导出冷备，严禁直接 `DROP`。
