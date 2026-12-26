---
type: decision
title: 早期下单锁库存 30 分钟政策（已被取代）
summary: 商店早期对所有未支付订单统一锁定库存 30 分钟，导致限量上新被批量占位，现已缩短
workspace: ws/shop
sources:
  - task:T-2025-441
  - 用户确认（2025-12-05）
verified_on: 2025-12-05
status: superseded
decided_on: 2025-12-05
expected_outcome: 给习惯比价或找家人代付的顾客留出充足支付时间
superseded_by: internal/shop/dec-inventory-reserve-ttl-v2
---
商店 2025 年上线初期参照通用电商习惯，把未支付订单超时关闭和库存占用时间设为 30 分钟，且不区分常规款与限量款。

2026 年夏季两次建盏上新均出现脚本账号在 20:00:05 锁走 60% 库存、半小时内不付款导致正常买家反复刷出"已售罄"的情况。2026-08 已改为常规 15 分钟、限量 10 分钟，见 [[internal/shop/dec-inventory-reserve-ttl-v2]]。
