---
type: note
title: KestrelPay v2 支付回调验签细节与 401 排查
summary: 验签必须使用原始请求字节与 X-Kestrel-Timestamp 拼接做 HMAC-SHA256，不能先 JSON 解析再重序列化
workspace: ws/shop
sources:
  - https://pay.kestrel-pay.example/docs/v2/webhooks
  - 用户确认（2026-10-15）
verified_on: 2026-10-15
aliases:
  - 支付回调验签失败 401
  - KestrelPay webhook 怎么验签
  - invalid_signature 怎么查
---
商店在 `/api/webhooks/kestrel` 接收 KestrelPay v2 的支付成功、退款完成与拒付通知。验签逻辑：

1. 取请求头 `X-Kestrel-Timestamp`（秒级时间戳）和 `X-Kestrel-Signature`（`v2=<hex>`），若时间戳与服务器当前时间相差超过 **300 秒**直接拒收，防重放。
2. 拼接 `"{timestamp}.{raw_body}"`，用 `secret://shop/kestrel-webhook-secret` 计算 HMAC-SHA256，并使用 `crypto.timingSafeEqual` 比较摘要。
3. 验签通过后再 `JSON.parse`，并按事件 `event_id` 做幂等去重（写 `webhook_events` 唯一索引）。

## 常见 401 `invalid_signature` 原因

- Fastify 路由漏加 `rawBody: true`，代码拿 `JSON.stringify(req.body)` 去算签名——字段顺序或空格差一个字节就会 401。
- 密钥轮换双写期只校验了新密钥没兼容旧密钥（双密钥过渡窗口为 48 小时）。
- 本地调试请走 `staging-shop.bozhou-tea.example` 的沙箱回调，不要手改签名校验开关。
