---
type: resource
resource_kind: domain
title: 客服系统域名 desk.bozhou-tea.example
summary: 内部客服工作台域名配置，坐席界面限公司 VPN 访问，仅入站邮件 Webhook 路径对白名单 IP 开放
workspace: ws/desk
sources:
  - https://dns.registrar-mock.example/zones/bozhou-tea.example
  - 用户确认（2026-11-15）
verified_on: 2026-11-15
domain: desk.bozhou-tea.example
access_policy: vpn-only-except-webhooks
aliases:
  - 客服台域名配置
  - desk 域名访问限制
---
`desk.bozhou-tea.example` 承载坐席网页端与外部邮件/工单回调，网络访问分两层控制：

- **坐席工作台与管理 API（`/`、`/api/agent/*`）**：入口网关校验公司 VPN 出口 IP 并叠加 [[internal/desk/res-acct-sso-idp]] 登录态，公网直接访问返回 `403`。
- **入站回调路径（`/api/webhooks/inbound-mail`）**：对邮局服务商固定出口网段开放，并强制走 HMAC-SHA256 验签（[[internal/desk/note-inbound-webhook-signature]]）与频率限制（[[internal/desk/dec-webhook-rate-limit]]）。
- **TLS 证书**：ACME DNS-01 自动续签（因不暴露公网 80 端口给 HTTP-01），到期巡检见 [[skills/tls-cert-renewal-check]]。
