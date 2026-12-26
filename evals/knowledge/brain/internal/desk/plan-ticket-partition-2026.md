---
type: plan
title: 工单消息表按季度分区改造计划
summary: 将 820 万行的 ticket_messages 单表按 created_at 改造为 PostgreSQL 季度声明式分区，支撑 3 年留存与快速归档
workspace: ws/desk
sources:
  - task:T-2026-344
  - 用户确认（2026-10-20）
verified_on: 2026-10-20
---
`bozhou-desk` 的 `ticket_messages` 单表已涨到 820 万行（含邮件 HTML 正文约 38GB），近期打开老工单历史对话与每日归档清理越来越慢，且不利于执行 [[internal/desk/dec-ticket-retention-v2]] 的 3 年滚动保留。

## 改造步骤（遵循向后兼容迁移规范）

1. 新建按季度分区的 `ticket_messages_part`（`PARTITION BY RANGE (created_at)`），提前建好至 `2027_q4` 的分区表，所有 DDL 遵守 [[norms/db-migration-backward-compat]]。
2. 应用开启双写，同时用限速后台任务按月回填历史数据（每秒不超 2,000 行，避免主从复制延迟超过 5 秒）。
3. 在 [[internal/desk/res-svc-desk-sandbox]] 核对行数与校验和一致后，于周三上午窗口切换读流量，保留旧表 14 天再清理。

季度新分区预建与旧分区摘除的日常运维步骤见 [[internal/desk/note-ticket-partition-ops]]。
