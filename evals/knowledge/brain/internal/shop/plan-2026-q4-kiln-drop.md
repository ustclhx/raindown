---
type: plan
title: 2026 Q4 景德镇冬窑限量上新保障计划
summary: 12 月 12 日 20:00 发售 500 套柴烧手工盖碗的容量压测、独立库存池与限流值班方案
workspace: ws/shop
sources:
  - task:T-2026-412
  - 用户确认（2026-11-10）
verified_on: 2026-11-10
aliases:
  - 冬窑上新计划
  - 12月限量盖碗抢购保障
  - Q4 抢购压测排期
---
本次冬窑联名共 500 套（3 个釉色 SKU，每款限量 150–200 套，单价 580 元），预计预约人数 1.4 万，开售首分钟峰值下单请求按 300 QPS 准备。

## 里程碑

1. **12-03**：雪松仓储完成 500 套质检入库，划入独立活动池 `pool_winter_kiln_2026`，避免日常订单误占。
2. **12-08**：在 [[internal/shop/res-svc-shop-staging]] 完成 300 QPS 持续 15 分钟压测，验证 [[internal/shop/note-inventory-ledger-table]] 乐观锁在高冲突下无死锁、无负库存。
3. **12-11 20:00**：商店进入 24 小时封版（见 [[norms/release-freeze-window]]），执行 Redis 缓存预热并将本次场次预占库存 TTL 调至 10 分钟（按 [[internal/shop/dec-inventory-reserve-ttl-v2]]）。
4. **12-12 20:00**：开启结账排队令牌桶（每账号限购 2 套），20:10 观察未支付回流库存；当晚执行清单见 [[skills/shop-flash-sale-prep]]。

## 回退预案

若 KestrelPay 支付创建接口 1 分钟失败率超 8%，运营立即在后台切换活动页为"候补登记模式"，已锁库存订单保留 20 分钟补付窗口，避免用户反复刷新导致重复扣款。
