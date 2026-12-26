---
type: resource
resource_kind: service
title: 客服工单数据库 PostgreSQL 16
summary: 存储工单主表、分区消息表、满意度评分与退款审批流水的独立 PostgreSQL 16 主从集群
workspace: ws/desk
sources:
  - https://infra.bozhou-tea.example/db/desk-pg-prod
  - 用户确认（2026-11-11）
verified_on: 2026-11-11
engine: PostgreSQL 16.4
region: cn-east-1
---
客服库与商店订单库物理隔离，主从双节点（4C16G）外加一台只读副本专跑每周 CSAT 报表和客服导出任务。

- **连接串**：应用写库凭据 `secret://desk/pg-app-dsn`，报表只读凭据 `secret://desk/pg-ro-dsn`。
- **核心大表**：`tickets`（约 62 万行）、`ticket_messages_part`（按季度分区，运维见 [[internal/desk/note-ticket-partition-ops]]）、`refund_approvals`、`csat_surveys`。
- **备份与慢查**：纳入全局 WAL 持续归档与季度恢复演练（[[internal/pg-backup-and-restore-drill]]）；慢查询阈值 `250ms`，排查走 [[skills/sql-slow-query-triage]]。
- **数据留存**：普通工单文本保留 3 年，带 `legal_hold = true` 的涉诉工单跳过自动清理。
