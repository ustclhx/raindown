---
type: resource
resource_kind: service
title: 溪流物流（CreekExpress）电子面单与轨迹服务
summary: 商店易碎茶器承运商接口，负责取号打单、保价申报、轨迹推送和破损理赔通道
workspace: ws/shop
sources:
  - https://ship.creek-express.example/open/v3
  - 用户确认（2026-10-12）
verified_on: 2026-10-12
endpoint: https://api.creek-express.example/v3
aliases:
  - 快递面单接口
  - 溪流物流 API
  - 茶器保价承运商
---
商店 95% 以上包裹走溪流物流"易碎品专配"线路，默认对实付 ≥ 200 元订单按订单金额足额投保（保价费率 0.4%，最低 2 元）。

- **对接功能**：出库取电子面单（`/waybills/create`）、接收揽收/签收回调（`/api/webhooks/creek`）、上传破损理赔资料。API 凭据存在 `secret://shop/creek-express-secret`。
- **已知限制**：每日 20:00–21:00 华东分拨中心高峰期接口限频明显，批量打单触发 429 时的退避策略见 [[internal/shop/note-creek-express-retry]]。
- **偏远加价**：新疆、西藏、青海等地区每单加收 12 元保价与空运差额，见 [[internal/shop/dec-free-shipping-threshold-v2]]。
