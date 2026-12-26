---
type: resource
resource_kind: service
title: 客服工单与历史回复检索引擎
summary: 供客服坐席按工单号、关联订单号、手机号后四位与正文关键词快速检索近 3 年工单的内部搜索服务
workspace: ws/desk
sources:
  - https://infra.bozhou-tea.example/search/desk-tickets
  - 用户确认（2026-07-12）
verified_on: 2026-07-12
endpoint: https://desk-search.internal.bozhou-tea.example
aliases:
  - 客服搜工单引擎
  - desk 搜索服务配置
---
客服检索服务部署在公司内网，只索引 `tickets` 与近 3 年的 `ticket_messages_part` 文本摘要（不索引附件原图和垃圾信），帮助坐席 1 秒内调出同一顾客的历史破损记录。

- **隐私脱敏索引**：索引里**不存完整手机号与详细门牌地址**，仅存脱敏手机号后 4 位（`phone_last4`）与订单号精确字段，避免搜索日志泄漏隐私（遵循 [[norms/secret-never-in-logs]]）。
- **常用筛选**：支持按 `status`、`priority`（P1–P4）、`tag`、`assignee`、`has_refund` 组合过滤。
- **同步方式**：工单新建或新增回复后异步消费队列写入，延迟一般小于 5 秒；管理密钥见 `secret://desk/search-admin-key`。
