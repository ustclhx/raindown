---
type: decision
title: 下单未支付锁库存时长缩短为 15 分钟
summary: 日常订单未支付预占库存由 30 分钟缩至 15 分钟，窑口限量上新场次进一步缩至 10 分钟
workspace: ws/shop
sources:
  - task:T-2026-295
  - 用户确认（2026-08-22）
verified_on: 2026-10-18
status: approved
decided_on: 2026-08-22
expected_outcome: 限量上新开售前 30 分钟真实成交率提升 20%，黄牛恶意占位投诉下降
aliases:
  - 下单不付款多久释放库存
  - 订单超时关闭时间
  - 抢购锁库存几分钟
---
为解决孤品建盏和限量盖碗上新时被大量恶意锁单占坑半小时的问题，决定将未支付订单的库存预占时间调整为：

- **日常商品**：创建订单后锁定库存 **15 分钟**，超时未收到 KestrelPay 支付成功回调则自动关单并回滚 `inventory_ledger`。
- **限量上新场次**（标记 `flash_sale = true`）：锁定 **10 分钟**，开售 10 分钟后自动释放第一波回流库存供候补用户购买。

统计显示真实买家的支付完成 P95 耗时仅 3 分 40 秒，缩短至 15/10 分钟不会伤害正常付款体验。旧的 30 分钟规则见 [[internal/shop/dec-inventory-reserve-ttl-v1]]（已废止）。
