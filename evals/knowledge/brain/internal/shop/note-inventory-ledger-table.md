---
type: note
title: 库存流水表 inventory_ledger 与乐观锁并发扣减要点
summary: 商店所有库存增减一律记流水并靠 version 乐观锁加 CHECK(available >= 0) 防止抢购超卖
workspace: ws/shop
sources:
  - https://git.bozhou-tea.example/bozhou/bozhou-shop/blob/main/packages/db/migrations/014_inventory_ledger.sql
verified_on: 2026-10-25
---
商店不用 `UPDATE sku SET stock = stock - 1` 这种无审计写法，而是维护 `sku_stock`（当前快照，含 `available`、`reserved`、`version`）和追加写入的 `inventory_ledger`（变动明细：`reserve`、`release`、`commit`、`wms_sync`、`breakage_out`）。

## 并发防超卖要点

1. 锁库存语句带条件 `WHERE sku_id = $1 AND version = $2 AND available >= $3`，更新返回 0 行时在应用层最多重试 3 次，避免 `SELECT ... FOR UPDATE` 在热点孤品上堆积行锁拖死连接池。
2. 表级硬约束 `CHECK (available >= 0 AND reserved >= 0)` 兜底，即使应用层出现逻辑 bug 也绝不产生负库存。
3. 每次 CedarWMS 全量对账调整库存时，必须写一条 `reason = 'wms_sync'` 的流水记录，方便追查哪天盘亏或盘盈。
