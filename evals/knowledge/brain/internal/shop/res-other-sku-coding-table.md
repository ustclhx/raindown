---
type: resource
resource_kind: other
title: 茶器 SKU 四段编码对照表
summary: 柏舟茶器商店商品编码规则：产区-器型-泥料釉色-容量四段定长编码，供仓库与 ERP 通用
workspace: ws/shop
sources:
  - https://docs.bozhou-tea.example/merch/sku-spec-v3
  - 用户确认（2026-04-08）
verified_on: 2026-04-08
aliases:
  - 商品货号怎么编
  - 茶器 SKU 编码规则
  - 仓库货号含义
---
商店与雪松仓储、财务成本核算共用同一套四段 SKU 编码，格式为 `<产区2位>-<器型2位>-<泥料/釉色3位>-<容量3位>`，例如 `JY-ZB-YDI-110` 表示"建阳-主人杯-油滴釉-110ml"。

- **产区**：`JD` 景德镇、`JY` 建阳、`YX` 宜兴、`DH` 德化、`LQ` 龙泉。
- **器型**：`GW` 盖碗、`SH` 手工壶、`ZB` 主人杯、`GD` 公道杯、`CP` 茶盘、`LH` 礼盒套装。
- **泥料/釉色**：`YDI` 油滴、`THO` 兔毫、`ZNI` 紫泥、`JNI` 朱泥、`TBC` 甜白瓷、`QCI` 梅子青。
- **容量**：三位毫升数（如 `130`、`150`）；礼盒或茶盘无容量概念时填 `000` 并加后缀 `-S1` 区分套装批次。

新建 SKU 后禁止复旧号，停产款式在系统标 `archived` 保留历史订单关联。
