---
type: resource
resource_kind: service
title: 客服邮箱入站 Webhook 与回信网关 support@bozhou-tea.example
summary: 接收客户发往 support@bozhou-tea.example 的售后邮件并实时推送至客服台建单，同时承接坐席回信发信
workspace: ws/desk
sources:
  - https://mail.postmark-mock.example/streams/bozhou-support
  - 用户确认（2026-10-18）
verified_on: 2026-10-18
address: support@bozhou-tea.example
aliases:
  - 客服邮箱网关配置
  - support 邮箱怎么进工单
  - 客服回信发信账号
---
客户发送至 `support@bozhou-tea.example` 的邮件经邮局服务商实时解析后，在 2–5 秒内通过 Webhook 推至 `https://desk.bozhou-tea.example/api/webhooks/inbound-mail`，取代了早期的 3 分钟 IMAP 轮询（[[internal/desk/res-svc-old-imap-poller]]）。

- **串单逻辑**：按 `In-Reply-To`、`References` 头以及主题里的 `[DK-2026-xxxxx]` 工单号自动归并到原工单，不再重复建单。
- **附件上限**：单封入站邮件最多接收 8 个附件、总大小上限 25MB，破损照片自动走 [[internal/desk/note-attachment-compression]] 压缩入桶。
- **安全与隔离**：发信独立使用 DKIM 选择器 `s2026support`（不与商店订单信或茶志周刊混用），API 凭据与 Webhook 密钥存在 `secret://desk/mail-gateway-token` 与 `secret://desk/inbound-webhook-secret`。
