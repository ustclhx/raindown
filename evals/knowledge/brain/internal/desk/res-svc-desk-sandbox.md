---
type: resource
resource_kind: service
title: 客服测试沙箱环境 sandbox-desk.bozhou-tea.example
summary: 供开发与新入职坐席演练分诊、破损补发、退款审批流与模拟入站邮件的隔离测试环境
workspace: ws/desk
sources:
  - https://infra.bozhou-tea.example/envs/sandbox-desk
  - 用户确认（2026-05-03）
verified_on: 2026-05-03
url: https://sandbox-desk.bozhou-tea.example
---
`sandbox-desk.bozhou-tea.example` 仅限内网访问，对接 [[internal/shop/res-svc-shop-staging]] 的脱敏订单接口，所有坐席回信统一落进本地邮件捕获箱，不会真的发给外部邮箱。

- **用途**：研发回归测试派单算法、分区迁移与 Webhook 验签；新客服入职前在沙箱里演练 20 道模拟工单（含破损、超 300 元退款审批、重复扣款升级）合格后才开生产账号。
- **造数据脚本**：`pnpm --filter @bozhou/desk-api seed:sandbox` 会生成 500 张涵盖 P1–P4 的模拟工单，随时可重置。
