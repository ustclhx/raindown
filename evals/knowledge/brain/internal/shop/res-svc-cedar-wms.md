---
type: resource
resource_kind: service
title: 雪松仓储（CedarWMS）库存同步服务
summary: 景德镇与杭州两处茶器仓的 WMS 对接服务，每 5 分钟拉取实盘库存并下发发货/补发指令
workspace: ws/shop
sources:
  - https://erp.cedar-wms.example/api/docs
  - 用户确认（2026-05-11）
verified_on: 2026-05-11
endpoint: https://api.cedar-wms.example/v2
warehouses:
  - WH-JDZ-01
  - WH-HZ-02
aliases:
  - 仓库系统接口
  - CedarWMS 同步
  - 库存多久同步一次
---
柏舟茶器在景德镇（`WH-JDZ-01`，主放窑口手工建盏与高价孤品）和杭州（`WH-HZ-02`，主放常规品茗杯与礼盒）两地租用雪松仓储托管，统一通过 CedarWMS v2 接口收发指令。

- **同步频率**：`shop-jobs` 每 5 分钟拉一次库存变动增量，每天 03:30 做一次全量 SKU 盘点校对；当实盘比商店可用库存少超过 3 件时自动下架该 SKU 并告警。
- **截单时间**：工作日 16:30 前推送至 WMS 的订单当日发出，之后顺延至次日；破损补发单带 `priority=urgent` 标记。
- **鉴权**：使用短期 OAuth 客户端凭据，配置在 `secret://shop/cedar-wms-client`。
