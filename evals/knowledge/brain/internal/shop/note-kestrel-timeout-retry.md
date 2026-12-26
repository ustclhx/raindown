---
type: note
title: KestrelPay 超时重试与幂等键避坑记录
summary: 支付与退款请求上游超时或报 ECONNRESET 时，必须复用同一个 X-Idempotency-Key 重试，严禁换单号重发
workspace: ws/shop
sources:
  - task:T-2026-332
verified_on: 2026-10-22
aliases:
  - 支付接口超时怎么重试
  - ECONNRESET 重复扣款避坑
  - X-Idempotency-Key 怎么生成
---
2026-09-14 KestrelPay 华东出口偶发 8 秒 `ECONNRESET`，当时商店的退款重试任务在 catch 里重新生成了新的 `refund_req_id`，结果第一次其实已在网关入账，重试又退了一遍，造成 3 笔双倍退款。

## 现行重试规则

- 每次创建支付意图或退款单，先把幂等键持久化到数据库（`pay:<order_id>:v<n>` 或 `ref:<refund_id>`），再发 HTTP 请求；同笔请求超时重试时严格复用同一把 `X-Idempotency-Key`（仅在用户重新发起新一轮支付意图时才递增 `v<n>`）。
- 客户端超时设为 **10 秒**，仅对网络错误、`ECONNRESET`、HTTP `408`/`502`/`503`/`504` 自动退避重试，最多 **3 次**（间隔 1s / 3s / 7s）。
- 3 次仍不确定结果时，**不要直接标失败**，转入 `pending_verify` 状态，由定时任务 2 分钟后调 `GET /v2/transactions?idempotency_key=...` 主动反查最终状态。
