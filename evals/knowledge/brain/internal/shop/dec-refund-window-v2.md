---
type: decision
title: 商店退货与退款时限调整为 15 天无理由
summary: 常规茶器支持签收后 15 天无理由退货，仓库验收后 24 小时内经 KestrelPay 原路发起退款，定制刻字款除外
workspace: ws/shop
sources:
  - task:T-2026-318
  - 用户确认（2026-09-10）
verified_on: 2026-11-15
status: approved
decided_on: 2026-09-10
expected_outcome: 退货退款超时未处理比例从 9.5% 降至 2% 以内，且整体退货率不高于 4.5%
measure:
  metric: fail_rate
  source: shop-refund-sla
  baseline: 9.5
  target: 2
  observe_days: 30
  min_samples: 100
judge_on: 2026-11-01
aliases:
  - 商店几天无理由退货
  - 茶具退货退款多久到账
  - 定制茶具能不能退
  - 商店退款规则
---
2026-09 起将商店常规茶器无理由退货期限从原来的 7 天放宽至 **签收后 15 天内**（取代 [[internal/shop/dec-refund-window-v1]]），同时把仓库签收退回件后的退款发起时限由 3 个工作日压缩至 **24 小时内**。

## 具体口径

1. **适用范围**：未泡养、无茶渍、原礼盒与内衬完整的常规茶器均可 15 天无理由退货；非质量问题退回运费由买家承担（建议保价寄回）。
2. **不适用 15 天无理由**：按客户要求落款刻字的定制壶、已拆封的茶叶伴手礼、以及明确标注"孤品窑变特价尾单"的清仓品（质量破损仍全额退换）。
3. **退款路径**：仓库扫码确认完好后，系统自动向 KestrelPay 发起原路退回；手工补差或特殊退款按 [[norms/shop-refund-ledger-check]] 执行。

*注：本决策仅适用商店实物订单，内容站付费专栏退款看 [[internal/journal/dec-paid-column-refund]]，客服退款审批额度看 [[internal/desk/dec-refund-authority-v2]]。*
