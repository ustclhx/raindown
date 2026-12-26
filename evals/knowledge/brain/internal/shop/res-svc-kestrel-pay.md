---
type: resource
resource_kind: service
title: KestrelPay v2 支付网关服务
summary: 商店现行唯一支付渠道，支持主流电子钱包与银行卡收单，T+1 自动清算与异步回调通知
workspace: ws/shop
sources:
  - https://pay.kestrel-pay.example/docs/v2/api
  - 用户确认（2026-11-18）
verified_on: 2026-11-18
endpoint: https://api.kestrel-pay.example/v2
settlement: T+1
aliases:
  - 现行支付网关
  - KestrelPay 接口配置
  - 商店收单渠道
  - 支付结算周期
---
KestrelPay v2 自 2026-08-15 起全面承接柏舟茶器商店新建订单收单与原路退款（旧网关历史订单的退款收口已于 2026-09-25 结束，见 [[internal/shop/plan-payment-v2-migration]]），费率 0.55%，T+1 上午 09:00 生成前一日清算单供 [[skills/shop-reconcile-daily]] 拉取。

- **凭据**：商户 API 密钥与回调验签密钥分别存在 `secret://shop/kestrel-api-key`、`secret://shop/kestrel-webhook-secret`。
- **回调地址**：`https://shop.bozhou-tea.example/api/webhooks/kestrel`，验签使用请求头 `X-Kestrel-Signature` 与 `X-Kestrel-Timestamp`，详细排查见 [[internal/shop/note-payment-webhook-signature]]。
- **幂等与超时**：创建支付与发起退款必须传 `X-Idempotency-Key`（格式 `pay:<order_id>:v<n>` 或 `ref:<refund_id>`，同笔请求超时重试时保持不变，仅发起新一轮支付意图时递增 `v<n>`），客户端超时设 10 秒，重试规则见 [[internal/shop/note-kestrel-timeout-retry]]。
- **退款到账**：网关受理后电子钱包余额通常 5–30 分钟到账，银行卡与信用卡 1–3 个工作日。
