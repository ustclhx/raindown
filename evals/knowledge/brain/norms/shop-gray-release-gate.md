---
title: 商店结账与库存接口须分三阶段灰度放量
summary: 修改下单、锁库存、优惠券计算或支付回调代码时，按 5%、30%、100% 三步放量并观察指标
version: 1
effective_on: 2026-07-01
owner: user
workspace: ws/shop
deliverables:
  - release
---
涉及 `checkout`、`inventory_reserve`、`coupon_eval` 和支付回调路径的发版，不允许一次性全量切流，须按三步推进：

- 5% 流量观察至少 20 分钟：确认结账 5xx 为 0、锁库存耗时 P95 小于 180ms。
- 30% 流量观察至少 30 分钟：核对实际成交单与 KestrelPay 回调一一入账，无重复扣减库存。
- 两段均无异常后再推 100%，保留上一版镜像 72 小时以便随时回切。
