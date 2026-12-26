---
type: resource
resource_kind: domain
title: 商店主域名 shop.bozhou-tea.example
summary: 线上商店生产域名配置，包含 DNS 解析、Apex 跳转、HSTS 与 TLS 自动续签信息
workspace: ws/shop
sources:
  - https://dns.registrar-mock.example/zones/bozhou-tea.example
  - 用户确认（2026-11-15）
verified_on: 2026-11-15
domain: shop.bozhou-tea.example
registrar: registrar-mock.example
owner_team: 运维组
aliases:
  - 商店域名配置
  - shop 域名解析
  - 主站跳商店怎么配的
---
`shop.bozhou-tea.example` 指向商店前端与 API 反向代理集群（华东双可用区负载均衡），TTL 设为 300 秒以便故障时快速切流。

- **Apex 跳转**：访问裸域 `bozhou-tea.example` 或 `www.bozhou-tea.example` 默认 301 重定向至 `https://shop.bozhou-tea.example/`（带保留 UTM 参数）。
- **HTTPS 与安全头**：启用 HSTS（`max-age=31536000; includeSubDomains`），TLS 证书由 ACME 自动续签，剩余 21 天触发告警，巡检步骤见 [[skills/tls-cert-renewal-check]]。
- **Webhook 专用路径**：`/api/webhooks/kestrel` 绕过前端静态缓存直连应用层，但仍经过边缘基础防 DDoS 过滤。
- **域名续费**：主域名 `bozhou-tea.example` 已开启自动续费，当前到期日 `2029-04-18`，管理账号凭据存放在 `secret://global/registrar-dns-token`。
