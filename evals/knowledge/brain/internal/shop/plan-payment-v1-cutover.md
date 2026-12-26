---
type: plan
title: 旧版支付通道双跑 30 天切换计划（已废止）
summary: 原拟同时保持 OldPay 与 KestrelPay 各 50% 流量双跑 30 天，因对账复杂度过高已改为按品类一次性切换
workspace: ws/shop
sources:
  - task:T-2026-140
  - 用户确认（2026-04-12）
verified_on: 2026-04-12
superseded_by: internal/shop/plan-payment-v2-migration
aliases:
  - 支付双跑切换旧方案
  - OldPay 50% 分流计划
---
早期规划在 2026-06 启动支付网关迁移时，打算按订单号哈希奇偶把 50% 流量留在 OldPay、50% 切给 KestrelPay，连续双跑 30 天再全切。

试跑第一周就暴露出两个问题：同一客户连下两单拆成两个支付渠道，合并退款与客服查单极易搞混；每日对账需要同时拉两套不同格式账单并手工合并手续费。后来改为先低价品类试跑 7 天再全量切流，本计划作废，以 [[internal/shop/plan-payment-v2-migration]] 为准。
