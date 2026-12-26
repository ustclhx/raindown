---
type: note
title: 溪流物流电子面单晚间限流 429 与批量重试规则
summary: 每天 20:00–21:00 溪流物流打单接口容易返回 429，批量并发压到 5 路以内，优先按 Retry-After 等待，无响应头时按 2/4/8/16 秒退避最多 4 次
workspace: ws/shop
sources:
  - task:T-2026-309
verified_on: 2026-10-10
aliases:
  - 快递打单 429 怎么办
  - 溪流物流接口限流重试
---
杭州仓和景德镇仓在每日 16:30 截单后的集中回传、以及晚上 20:00–21:00 大促补单时段，调 [[internal/shop/res-svc-creek-express]] 的 `/waybills/create` 经常收到 `429 Too Many Requests`（响应体 `code: RATE_EXCEEDED`）。

调整后的批量取号作业参数：

1. 并发度硬限制为 **5**（以前开 20 并发几乎必触发限流）；
2. 遇到 `429` 或 `503` 时优先尊重响应头 `Retry-After`，没有该头则按 **2s → 4s → 8s → 16s** 指数退避，加 0–500ms 随机抖动，最多重试 4 次；
3. 超过 4 次仍失败的订单写入 `waybill_retry_queue`，每 10 分钟扫一次；若 22:00 前仍有未取号的次日加急补发单，自动给仓配组发告警。
