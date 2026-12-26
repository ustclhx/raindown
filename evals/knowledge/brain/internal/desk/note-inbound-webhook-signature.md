---
type: note
title: 客服入站邮件 Webhook 验签与防重放说明
summary: /api/webhooks/inbound-mail 校验 X-Mail-Sig 与 5 分钟时间戳窗口，并以 Message-ID 在 Redis 去重 24 小时
workspace: ws/desk
sources:
  - https://mail.postmark-mock.example/docs/inbound-security
verified_on: 2026-10-18
aliases:
  - 客服入站邮件怎么验签
  - inbound-mail webhook 403 排查
---
[[internal/desk/res-svc-inbound-mail]] 推送客户来信到 `https://desk.bozhou-tea.example/api/webhooks/inbound-mail` 时，应用层执行三步校验（注意与商店支付回调的 `X-Kestrel-Signature` 区分）：

1. **时间戳窗口**：读取 `X-Mail-Timestamp`（Unix 秒），与服务器当前时间偏差超过 **300 秒** 拒绝（返回 `401 timestamp_expired`）。
2. **HMAC-SHA256 验签**：使用 `secret://desk/inbound-webhook-secret` 对 `"{timestamp}:{raw_body}"` 计算摘要并与 `X-Mail-Sig` 常量时间比对，不通过返回 `403`。
3. **幂等去重**：取邮件 `Message-ID` 写 Redis `desk:inbound:dedup:<hash>`（24 小时 TTL）；若已存在直接返回 `200 OK`，避免邮局重试建出重复工单。

若线上突然大面积 `403`，优先核对是否刚做过密钥轮换且忘记在邮局后台同步更新签名串。
