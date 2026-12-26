---
type: note
title: 商店 Redis 购物车与库存缓存不一致事故复盘
summary: 2026-07 因在 Postgres 事务提交前就 DEL 了 shop:stock 缓存，导致并发请求把旧库存重新回填进 Redis
workspace: ws/shop
sources:
  - task:T-2026-261
  - https://sentry.bozhou-tea.example/issues/SHOP-1482
verified_on: 2026-09-01
aliases:
  - 商店库存缓存不一致怎么回事
  - Redis 显示有货下单报售罄
  - shop:stock 脏缓存踩坑
---
2026-07-19 晚一场 80 套德化白瓷盖碗上新中，售罄后仍有 14 分钟商品详情页一直显示"剩 3 件"，用户点进结账才报 `OUT_OF_STOCK`。

## 根因

扣减库存的函数在 `BEGIN ... UPDATE inventory_ledger ...` 之后、`COMMIT` 之前就执行了 `redis.del("shop:stock:" + sku)`。高并发下另一条详情页请求刚好在 `DEL` 后、`COMMIT` 前查到未提交前的旧库存 `3`，顺手又写回缓存（TTL 60 秒，且活动预热期被拉长到 2 小时）。

## 修复做法

1. 缓存失效全部移到 `tx.commit()` 成功之后的回调里，再执行一次延迟 500ms 的二次删除兜底。
2. `shop:stock:<sku>` 在非压测期 TTL 固定为 60 秒；当实际库存 ≤ 5 件时，详情页前端改为直接读库不走缓存。
3. 购物车快照 `shop:cart:<uid>` 同样改为只存 SKU 与数量，价格与库存状态在进入结算页时强制实时查库。
