---
type: resource
resource_kind: service
title: 商店商品搜索引擎
summary: 基于独立搜索节点的商品全文与分面检索服务，支持按器型、泥料、容量区间与价位筛选
workspace: ws/shop
sources:
  - https://infra.bozhou-tea.example/search/shop-catalog
  - 用户确认（2026-10-08）
verified_on: 2026-10-08
endpoint: https://shop-search.internal.bozhou-tea.example
aliases:
  - 商店搜商品怎么实现的
  - 商品分面筛选引擎
  - shop 搜索服务
---
商店商品搜索服务只索引在售及预售 SKU（当前约 1,400 个），与内容站的 Meili 实例分开部署，避免文章词频干扰商品排序。

- **分面字段**：`category`（盖碗/茶壶/主人杯/公道杯/茶盘）、`clay_type`（紫泥/朱泥/段泥/德化白瓷/建阳铁胎）、`capacity_ml`（按 `<100`、`100–160`、`>160` 分桶）、`price_fen`、`in_stock`。
- **更新机制**：商品上架、改价或售罄时通过事件队列近实时更新单条文档（通常 3 秒内可见）；每天凌晨 04:15 做一次全量重建兜底。
- **排序加权**：有货 SKU 强制排在售罄 SKU 之前；标题与 SKU 型号完全命中优先于描述命中。管理密钥存放在 `secret://shop/search-admin-key`。
